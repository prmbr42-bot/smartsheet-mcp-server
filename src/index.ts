import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import express, { Request, Response } from "express";
import { randomUUID } from "crypto";
import { registerSheetTools } from "./tools/sheets.js";
import { registerReportWorkspaceTools } from "./tools/reports-workspaces.js";
import { registerDiscussionAttachmentTools } from "./tools/discussions-attachments.js";
import { registerSearchTools } from "./tools/search.js";
import { initSmartsheetClient } from "./services/smartsheet.js";
import { registerZzRoutes } from "./zz/service.js";

// ── Types ─────────────────────────────────────────────────────────────────────

interface ProjectInfo {
    projectSheetId: string | null;
    projectSheetPermalink: string | null;
    raidSheetId: string | null;
    raidSheetPermalink: string | null;
}

interface SmartsheetSheet {
    id: number;
    name: string;
    permalink: string;
}

interface SmartsheetFolder {
    id: number;
    name: string;
    sheets?: SmartsheetSheet[];
    folders?: SmartsheetFolder[];
}

// 9/17/26: shape of the /project-info index (unchanged; now named so the cache helpers can use it).
type ProjIndex = { comm: Record<string, ProjectInfo>; bs: Record<string, ProjectInfo>; bsByName: Record<string, ProjectInfo> };

interface SmartsheetWorkspace {
    id: number;
    name: string;
    folders?: SmartsheetFolder[];
}

// ── Server Factory ────────────────────────────────────────────────────────────
function createServer(): McpServer {
    const server = new McpServer({
        name: "smartsheet-mcp-server",
        version: "1.0.0",
    });
    registerSheetTools(server);
    registerReportWorkspaceTools(server);
    registerDiscussionAttachmentTools(server);
    registerSearchTools(server);
    return server;
}

// ── Initialize API client from env at startup ─────────────────────────────────
const envToken = process.env.SMARTSHEET_API_TOKEN;
if (envToken) {
    initSmartsheetClient(envToken);
}

// ── Transport: Streamable HTTP with session management ────────────────────────
async function runHTTP(): Promise<void> {
    const app = express();
    app.use(express.json());

    // Session store: maps session ID → transport
    const sessions = new Map<string, StreamableHTTPServerTransport>();

    // ── Project info: workspace folder traversal ──────────────────────────────
    // Walks both EPO workspaces recursively. Finds every project folder by name
    // (P-0077, COM-00086 etc.) and collects the project sheet + RAID log inside.
    // Cache resets on server restart → new projects are auto-discovered.
    let _projCache: ProjIndex | null = null;
    // 9/17/26: the index used to be cached until restart (or POST /refresh), so project folders
    // created after a restart stayed invisible (e.g. P-0121). Now it goes stale after
    // PROJ_CACHE_TTL_MS: the next request still gets the cached index instantly, and a rebuild
    // runs in the background for the request after. Only one walk runs at a time, and a failed
    // walk never replaces a good index.
    const PROJ_CACHE_TTL_MS = 15 * 60 * 1000;
    let _projCacheAt = 0;                                  // epoch ms when _projCache was built
    let _projBuild: Promise<ProjIndex> | null = null;      // in-flight walk, shared by concurrent callers
    let _projRetryAfter = 0;                               // after a failed rebuild, wait before trying again

    // 9/17/26: every index read goes through this. Node's fetch has no practical timeout (a hung
    // connection can wait ~5 minutes), which is the likely cause of the empty index built on
    // 9/17. Headers AND body are covered by one 30s abort. Non-OK bodies are drained, not parsed.
    const SS_FETCH_TIMEOUT_MS = 30 * 1000;
    async function ssGetWithTimeout(url: string, token: string): Promise<{ status: number; body: unknown }> {
        const ac = new AbortController();
        const timer = setTimeout(() => ac.abort(), SS_FETCH_TIMEOUT_MS);
        try {
            const r = await fetch(url, { headers: { Authorization: `Bearer ${token}`, Accept: "application/json" }, signal: ac.signal });
            if (!r.ok) { await r.text(); return { status: r.status, body: null }; }
            return { status: r.status, body: await r.json() };
        } catch (e) {
            if (ac.signal.aborted) throw new Error(`timed out after ${SS_FETCH_TIMEOUT_MS / 1000}s: ${url}`);
            throw e;
        } finally {
            clearTimeout(timer);
        }
    }

    async function walkFolder(
        token: string,
        folderId: number,
        out: Record<string, ProjectInfo>,
        outByName?: Record<string, ProjectInfo>   // BS: name-keyed index (folder name → project info)
    ): Promise<void> {
        try {
            const r = await ssGetWithTimeout(`https://api.smartsheet.com/2.0/folders/${folderId}`, token);
            // 9/17/26: 403/404 = folder not visible to this token (or deleted mid-walk): skip, but say so.
            // Anything else (429, 5xx, timeout, network) fails the WHOLE walk so a partial index is never cached.
            if (r.status === 403 || r.status === 404) {
                console.warn(`[EPO] index: skipping folder ${folderId} (HTTP ${r.status})`);
                return;
            }
            if (r.status !== 200) throw new Error(`folder ${folderId} fetch failed: HTTP ${r.status}`);

            const folder = r.body as SmartsheetFolder;
            // 9/17/26: archive folders hold removed or completed projects (Jerry). Verified against
            // the master: every ID folder under one was CANCELED or COMPLETE. Skip the folder AND its
            // whole subtree. Catches "z. ARCHIVE", "ARCHIVE", "X ARCHIVE FORMULA/ING".
            if (/archive/i.test(folder.name ?? "")) return;
            const sheets: SmartsheetSheet[] = folder.sheets ?? [];

            // Project folder = name starts with a project ID like P-0077 or COM-00086
            // 9/17/26: compound folders ("P-107/108 Better ACV & RWV") index under EVERY id;
            // the lookahead rejects placeholders ("P-0xxx Leprino...") that produced a junk "P-0" key.
            const folderName = (folder.name ?? "").replace(/^_+/, "");
            const pidMatch = folderName.match(/^([A-Z]+)-(\d+(?:\/\d+)*)(?![A-Za-z0-9])/i);

            if (pidMatch && sheets.length) {
                // ── Comm-style: P-XXXX folder — index by project ID ──────────────
                const prefix = pidMatch[1].toUpperCase();
                const pids = pidMatch[2].split("/").map(n => `${prefix}-${n}`);

                // Prefer sheets whose name starts with "_" as the project sheet
                // (e.g. _P-0077 Nakano Drinking Concentrates), fall back to
                // first non-RAID sheet for folders with extra sheets.
                const raidSheet = sheets.find(s => /raid/i.test(s.name ?? ""));
                const projSheet =
                    sheets.find(s => /^_/.test(s.name ?? "")) ??
                    sheets.find(s => !/raid/i.test(s.name ?? ""));

                const info: ProjectInfo = {
                    projectSheetId: projSheet ? String(projSheet.id) : null,
                    projectSheetPermalink: projSheet ? projSheet.permalink : null,
                    raidSheetId: raidSheet ? String(raidSheet.id) : null,
                    raidSheetPermalink: raidSheet ? raidSheet.permalink : null,
                };
                for (const pid of pids) out[pid] = info;

            } else if (outByName) {
                // ── BS-style: name-indexed folder ─────────────────────────────────
                // A project folder is identified by the presence of a sheet named
                // exactly "RAID Log" (confirmed consistent across all BS projects).
                // Dept folders (Analytics, App Dev…) never contain a RAID Log directly.
                const raidSheet = sheets.find(s => s.name === "RAID Log");
                if (raidSheet) {
                    // Project sheet = sheet whose name starts with the folder name
                    // (e.g. "DDS Report Timeline" for folder "DDS Report"),
                    // falling back to first non-RAID, non-report/dashboard sheet.
                    const projSheet =
                        sheets.find(s => s.name !== "RAID Log" && (s.name ?? "").startsWith(folderName)) ??
                        sheets.find(s => s.name !== "RAID Log" && !/deliverable|dashboard|status/i.test(s.name ?? ""));

                    const key = folderName.toLowerCase().trim();
                    outByName[key] = {
                        projectSheetId: projSheet ? String(projSheet.id) : null,
                        projectSheetPermalink: projSheet ? projSheet.permalink : null,
                        raidSheetId: raidSheet ? String(raidSheet.id) : null,
                        raidSheetPermalink: raidSheet ? raidSheet.permalink : null,
                    };
                }
            }

            // Recurse into sub-folders in parallel (pass outByName through)
            if (folder.folders?.length) {
                await Promise.all(folder.folders.map(sf => walkFolder(token, sf.id, out, outByName)));
            }
        } catch (e) {
            // 9/17/26: was "skip silently", which let a failed top-level folder erase a whole tree
            // and still count as a successful walk. Now the failure propagates to buildProjectIndex.
            throw e;
        }
    }

    // Returns project sheet + RAID log info for every project in both EPO
    // workspaces. Result is cached in memory; resets on server restart.
    // 9/17/26: walk body moved out of the route unchanged, except that a failed workspace fetch
    // now THROWS instead of returning a partial index (a partial index must never be cached).
    async function buildProjectIndex(token: string): Promise<ProjIndex> {
        // Traverse each workspace into its OWN map — prevents ID collisions.
        // Both Comm and BS use independent P-XXXX sequences that overlap.
        const commOut: Record<string, ProjectInfo> = {};
        const bsOut: Record<string, ProjectInfo> = {};
        const bsByName: Record<string, ProjectInfo> = {};   // BS name-indexed (folder name → info)

        const workspaces: Array<{
            wsId: string;
            out: Record<string, ProjectInfo>;
            byName?: Record<string, ProjectInfo>;
            label: string;
        }> = [
                { wsId: "8580344233387908", out: commOut, label: "Comm" },
                { wsId: "8144071119136644", out: bsOut, byName: bsByName, label: "BS" },
            ];

        await Promise.all(workspaces.map(async ({ wsId, out, byName, label }) => {
            const r = await ssGetWithTimeout(`https://api.smartsheet.com/2.0/workspaces/${wsId}`, token);
            if (r.status !== 200) {
                console.error(`[EPO] ${label} workspace fetch failed:`, wsId, r.status);
                throw new Error(`${label} workspace fetch failed: HTTP ${r.status}`);
            }
            const ws = r.body as SmartsheetWorkspace;
            console.log(`[EPO] Traversing ${label} workspace:`, ws.name, "— top folders:", ws.folders?.length ?? 0);
            if (ws.folders?.length) {
                await Promise.all(ws.folders.map(f => walkFolder(token, f.id, out, byName)));
            }
            const byNameCount = byName ? Object.keys(byName).length : 0;
            console.log(`[EPO] ${label} index:`, Object.keys(out).length, "P-XXXX",
                byNameCount ? `| ${byNameCount} by-name` : "");
        }));

        console.log("[EPO] /project-info index built — Comm:", Object.keys(commOut).length,
            "| BS P-XXXX:", Object.keys(bsOut).length,
            "| BS by-name:", Object.keys(bsByName).length);
        return { comm: commOut, bs: bsOut, bsByName };
    }

    // Starts a walk, or joins the one already running. Success replaces the cache; failure leaves it alone.
    function startProjectIndexBuild(token: string): Promise<ProjIndex> {
        if (_projBuild) return _projBuild;
        _projBuild = buildProjectIndex(token).then(
            (idx) => { _projCache = idx; _projCacheAt = Date.now(); _projBuild = null; return idx; },
            (err) => { _projBuild = null; _projRetryAfter = Date.now() + 60 * 1000; throw err; }
        );
        return _projBuild;
    }

    // Returns project sheet + RAID log info for every project in both EPO workspaces.
    // X-Index-Built-At / X-Index-Age-Sec headers show how fresh the served index is.
    app.get("/project-info", async (_req: Request, res: Response) => {
        const token = process.env.SMARTSHEET_API_TOKEN;
        if (!token) { res.status(500).json({ error: "SMARTSHEET_API_TOKEN not set" }); return; }
        const send = (idx: ProjIndex) => {
            res.setHeader("X-Index-Built-At", new Date(_projCacheAt).toISOString());
            res.setHeader("X-Index-Age-Sec", String(Math.round((Date.now() - _projCacheAt) / 1000)));
            res.json(idx);
        };
        if (_projCache) {
            if (Date.now() - _projCacheAt > PROJ_CACHE_TTL_MS && Date.now() > _projRetryAfter) {
                startProjectIndexBuild(token).catch((e) =>
                    console.error("[EPO] background index rebuild failed, keeping previous index:",
                        e instanceof Error ? e.message : String(e)));
            }
            send(_projCache);
            return;
        }
        try {
            send(await startProjectIndexBuild(token));
        } catch (e) {
            const msg = e instanceof Error ? e.message : String(e);
            console.error("[EPO] /project-info error:", msg);
            res.status(500).json({ error: msg });
        }
    });

    // Clear the project-info cache to force a fresh workspace traversal.
    // Call via:  POST /project-info/refresh
    // Or from DevTools console:
    //   fetch('/project-info/refresh', {method:'POST'}).then(r=>r.json()).then(console.log)
    app.post("/project-info/refresh", (_req: Request, res: Response) => {
        _projCache = null;
        _projCacheAt = 0;   // 9/17/26
        res.json({ ok: true, message: "Cache cleared — next GET /project-info will re-scan" });
    });

    // ── Enterprise Portfolio Roadmap (SharePoint, read-only) ──────────────────
    // 10/21/26: feeds the dashboard's Enterprise tab. Reads every page of one SharePoint list through
    // Microsoft Graph using the App Service's system-assigned managed identity (no secret stored).
    // Access is Graph Sites.Selected + a "read" grant on the RiseBIProject site only. GET only:
    // this route never writes to SharePoint. Items are returned as Graph sends them; the dashboard
    // does all display formatting. No server cache: the dashboard's Refresh must see manual edits.
    // App Settings required: ENT_SP_SITE_ID, ENT_SP_LIST_ID.
    const GRAPH = "https://graph.microsoft.com/v1.0";
    const ENT_FIELDS = [
        "Title", "PortfolioType", "ExecutiveSponsor", "PortfolioLead", "Health", "ChildProjectCount",
        "CurrentStatus", "KeyAccomplishments", "KeyRisks", "StartDate", "EndDate",
        "PortfolioAreaRoadmap", "Modified", "SourceLink",   // 11/02/26: row-level source link (Aidan drawer addendum D2)
    ];
    const ENT_MAX_PAGES = 50;                       // 50 x 200 = 10,000 items; a runaway-loop guard, not a cap on a real list
    let _graphTok: { token: string; exp: number } | null = null;
    let _entInFlight: Promise<unknown> | null = null;

    class EntError extends Error {
        constructor(public code: string, public httpStatus: number, message: string) { super(message); }
    }

    async function graphToken(): Promise<string> {
        if (_graphTok && Date.now() < _graphTok.exp - 5 * 60 * 1000) return _graphTok.token;
        const ep = process.env.IDENTITY_ENDPOINT, hdr = process.env.IDENTITY_HEADER;
        if (!ep || !hdr) throw new EntError("NO_IDENTITY", 503, "Managed identity is not enabled on this App Service");
        const url = `${ep}?resource=${encodeURIComponent("https://graph.microsoft.com")}&api-version=2019-08-01`;
        const ac = new AbortController();
        const timer = setTimeout(() => ac.abort(), SS_FETCH_TIMEOUT_MS);
        try {
            const r = await fetch(url, { headers: { "X-IDENTITY-HEADER": hdr }, signal: ac.signal });
            if (!r.ok) { await r.text(); throw new EntError("TOKEN_FAILED", 503, `Managed identity token request failed (${r.status})`); }
            const j = await r.json() as { access_token: string; expires_on: string };
            _graphTok = { token: j.access_token, exp: Number(j.expires_on) * 1000 };
            return j.access_token;
        } catch (e) {
            if (ac.signal.aborted) throw new EntError("TOKEN_FAILED", 504, "Managed identity token request timed out");
            throw e;
        } finally {
            clearTimeout(timer);
        }
    }

    async function graphGet(url: string, token: string): Promise<any> {
        const { status, body } = await ssGetWithTimeout(url, token);   // same 30s abort as the Smartsheet reads
        if (status === 401 || status === 403) throw new EntError("ACCESS_DENIED", 502, `SharePoint denied access (${status}). Check the Sites.Selected grant on the site`);
        if (status === 404) throw new EntError("NOT_FOUND", 502, "SharePoint site or list not found. Check ENT_SP_SITE_ID / ENT_SP_LIST_ID");
        if (status === 429 || status === 503) throw new EntError("THROTTLED", 503, `SharePoint is throttling requests (${status}). Try again shortly`);
        if (status < 200 || status >= 300) throw new EntError("UPSTREAM", 502, `SharePoint returned ${status}`);
        return body;
    }

    async function loadEnterpriseRoadmap() {
        const siteId = process.env.ENT_SP_SITE_ID, listId = process.env.ENT_SP_LIST_ID;
        if (!siteId || !listId) throw new EntError("NOT_CONFIGURED", 500, "ENT_SP_SITE_ID / ENT_SP_LIST_ID are not set");
        const token = await graphToken();
        const base = `${GRAPH}/sites/${siteId}/lists/${encodeURIComponent(listId)}`;
        const list = await graphGet(`${base}?$select=id,displayName,webUrl`, token);
        const items: unknown[] = [];
        let next: string | null = `${base}/items?$top=200&$select=id,webUrl,lastModifiedDateTime&expand=fields(select=${ENT_FIELDS.join(",")})`;
        let pages = 0;
        while (next) {
            if (++pages > ENT_MAX_PAGES) throw new EntError("UPSTREAM", 502, `List paging exceeded ${ENT_MAX_PAGES} pages`);
            const page: any = await graphGet(next, token);
            for (const it of page.value ?? []) items.push(it);
            next = page["@odata.nextLink"] ?? null;   // follow every page; a first page is never treated as the full list
        }
        return {
            source: { name: list.displayName, listUrl: list.webUrl, siteId, listId },
            loadedAt: new Date().toISOString(),
            pages,
            count: items.length,
            items,
        };
    }

    app.get("/enterprise-roadmap", async (_req: Request, res: Response) => {
        res.setHeader("Cache-Control", "no-store");
        try {
            // Concurrent viewers share one in-flight read instead of each hitting Graph.
            if (!_entInFlight) _entInFlight = loadEnterpriseRoadmap().finally(() => { _entInFlight = null; });
            res.json(await _entInFlight);
        } catch (e) {
            const code = e instanceof EntError ? e.code : "UPSTREAM";
            const status = e instanceof EntError ? e.httpStatus : 502;
            const msg = e instanceof Error ? e.message : String(e);
            if (code === "ACCESS_DENIED" || code === "NO_IDENTITY") _graphTok = null;   // re-request after a grant change
            console.error(`[EPO] /enterprise-roadmap ${code}:`, msg);
            res.status(status).json({ error: msg, code });
        }
    });

    // ── MizAI Initiatives (SharePoint, read-only) ─────────────────────────────
    // 11/04/26: Business Support source migration, Phase 1. Same site, same managed identity and
    // Sites.Selected read grant as /enterprise-roadmap (the grant covers the whole RiseBIProject
    // site). GET only, no cache, every page. Only the agreed fields are returned (Aidan's
    // 03-11-2026 requirements, section 7.1), so no extra employee data leaves the server.
    // Single-person columns come back from Graph as <Name>LookupId only; those are resolved to
    // display names through the site's hidden User Information List, best effort.
    // App Setting required: MIZAI_SP_LIST_ID (site comes from ENT_SP_SITE_ID).
    const MZ_FIELDS = [
        "Title", "InitiativeID", "Journey", "Origin", "Stage", "CurrentStatus",
        "BusinessOwner", "MizAIOwner", "OwningTeam", "DeliveryTeam", "CrossTeam", "CrossJourney",
        "SolutionShape", "InitiativePackage", "AppChannel", "DeliveryPriority", "DoDComplete",
        "HandoffValid", "PackageVersion", "EstHoursLow", "EstHoursHigh", "EstByTeam",
        "EstimateAccuracy", "Created", "Modified",
    ];
    const MZ_KEEP = new Set<string>([...MZ_FIELDS, ...MZ_FIELDS.map((f) => f + "LookupId")]);
    let _mzInFlight: Promise<unknown> | null = null;
    let _uil: { listId: string | null; at: number } | null = null;           // User Information List id
    const _users = new Map<string, { name: string | null; email: string | null; at: number }>();
    const USER_TTL_MS = 60 * 60 * 1000;

    async function mzGetAll(first: string, token: string): Promise<{ items: any[]; pages: number }> {
        const items: any[] = [];
        let next: string | null = first, pages = 0;
        while (next) {
            if (++pages > ENT_MAX_PAGES) throw new EntError("UPSTREAM", 502, `List paging exceeded ${ENT_MAX_PAGES} pages`);
            const page: any = await graphGet(next, token);
            for (const it of page.value ?? []) items.push(it);
            next = page["@odata.nextLink"] ?? null;
        }
        return { items, pages };
    }

    async function resolveUsers(siteId: string, ids: string[], token: string): Promise<Record<string, { name: string | null; email: string | null }>> {
        const out: Record<string, { name: string | null; email: string | null }> = {};
        const want = ids.filter((id) => {
            const c = _users.get(id);
            if (c && Date.now() - c.at < USER_TTL_MS) { out[id] = { name: c.name, email: c.email }; return false; }
            return true;
        });
        if (!want.length) return out;
        try {
            if (!_uil || Date.now() - _uil.at > USER_TTL_MS) {
                const lists: any = await graphGet(`${GRAPH}/sites/${siteId}/lists?$select=id,displayName,system&$top=999`, token);
                const u = (lists.value ?? []).find((l: any) => l.displayName === "User Information List");
                _uil = { listId: u ? u.id : null, at: Date.now() };
            }
            if (!_uil.listId) return out;
            for (const id of want.slice(0, 200)) {
                try {
                    const it: any = await graphGet(`${GRAPH}/sites/${siteId}/lists/${_uil.listId}/items/${encodeURIComponent(id)}?expand=fields(select=Title,EMail)`, token);
                    const v = { name: it?.fields?.Title ?? null, email: it?.fields?.EMail ?? null };
                    _users.set(id, { ...v, at: Date.now() });
                    out[id] = v;
                } catch { /* one unresolved person never fails the whole read */ }
            }
        } catch (e) {
            console.error("[EPO] /mizai-initiatives user lookup skipped:", e instanceof Error ? e.message : String(e));
        }
        return out;
    }

    async function loadMizaiInitiatives() {
        const siteId = process.env.ENT_SP_SITE_ID, listId = process.env.MIZAI_SP_LIST_ID;
        if (!siteId || !listId) throw new EntError("NOT_CONFIGURED", 500, "ENT_SP_SITE_ID / MIZAI_SP_LIST_ID are not set");
        const token = await graphToken();
        const base = `${GRAPH}/sites/${siteId}/lists/${encodeURIComponent(listId)}`;
        const list = await graphGet(`${base}?$select=id,displayName,webUrl`, token);
        const sel = [...MZ_FIELDS, "BusinessOwnerLookupId"].join(",");
        let mode = "select", got: { items: any[]; pages: number };
        try {
            got = await mzGetAll(`${base}/items?$top=200&$select=id,webUrl,lastModifiedDateTime&expand=fields(select=${sel})`, token);
        } catch (e) {
            // A field-name mismatch in $select fails the whole read with a 400. Fall back once to the
            // unfiltered read; the whitelist below still limits what is returned.
            if (!(e instanceof EntError && e.code === "UPSTREAM" && /\b400\b/.test(e.message))) throw e;
            mode = "unfiltered";
            got = await mzGetAll(`${base}/items?$top=200&$select=id,webUrl,lastModifiedDateTime&expand=fields`, token);
        }
        const ids = new Set<string>();
        const items = got.items.map((it: any) => {
            const f: Record<string, unknown> = {};
            for (const [k, v] of Object.entries(it.fields ?? {})) {
                if (!MZ_KEEP.has(k)) continue;
                // 11/04/26 live check: person arrays carry Email; keep only the id and display name.
                f[k] = Array.isArray(v)
                    ? v.map((p: any) => (p && typeof p === "object") ? { LookupId: p.LookupId ?? null, LookupValue: p.LookupValue ?? null } : p)
                    : v;
            }
            for (const [k, v] of Object.entries(f)) {
                // Look a person up only when Graph did not already return the name
                // (live check: BusinessOwner arrives as the display name beside BusinessOwnerLookupId).
                const base = k.endsWith("LookupId") ? k.slice(0, -8) : null;
                if (base && v != null && v !== "" && !(typeof f[base] === "string" && (f[base] as string).trim())) ids.add(String(v));
                if (Array.isArray(v)) for (const p of v) if (p && typeof p === "object" && (p as any).LookupId != null && !(p as any).LookupValue) ids.add(String((p as any).LookupId));
            }
            return { id: it.id, webUrl: it.webUrl, lastModifiedDateTime: it.lastModifiedDateTime, fields: f };
        });
        const resolved = await resolveUsers(siteId, [...ids], token);
        const users: Record<string, { name: string | null }> = {};          // names only: emails are not needed on screen
        for (const [k, v] of Object.entries(resolved)) users[k] = { name: v.name };
        return {
            source: { name: list.displayName, listUrl: list.webUrl, siteId, listId },
            loadedAt: new Date().toISOString(),
            pages: got.pages, count: items.length, mode,
            users, items,
        };
    }

    app.get("/mizai-initiatives", async (_req: Request, res: Response) => {
        res.setHeader("Cache-Control", "no-store");
        try {
            if (!_mzInFlight) _mzInFlight = loadMizaiInitiatives().finally(() => { _mzInFlight = null; });
            res.json(await _mzInFlight);
        } catch (e) {
            const code = e instanceof EntError ? e.code : "UPSTREAM";
            const status = e instanceof EntError ? e.httpStatus : 502;
            const msg = e instanceof Error ? e.message : String(e);
            if (code === "ACCESS_DENIED" || code === "NO_IDENTITY") _graphTok = null;
            console.error(`[EPO] /mizai-initiatives ${code}:`, msg);
            res.status(status).json({ error: msg, code });
        }
    });

    // ── Dashboard static file ─────────────────────────────────────────────────
    app.get("/dashboard", (_req: Request, res: Response) => {
        res.sendFile("/home/site/wwwroot/epo_utilization_standalone.html");
    });

    // ── Zing Zang go-live dashboard (/zz-dashboard, /zz-data, /zz-data/refresh) ──
    // Read-only D365 F&O pull, rebuilt daily; see src/zz/service.ts.
    registerZzRoutes(app);

    // ── Generic Smartsheet API proxy ──────────────────────────────────────────
    // Forwards any /api/* request to https://api.smartsheet.com/2.0{path}
    // using the server-side SMARTSHEET_API_TOKEN (never exposed to the browser).
    // Note: Smartsheet /search returns 404 for this service-account token
    // (search scope not granted). All dashboard features avoid the search API.
    app.use("/api", async (req: Request, res: Response) => {
        const token = process.env.SMARTSHEET_API_TOKEN;
        if (!token) { res.status(500).json({ error: "no token" }); return; }
        try {
            const qs = Object.keys(req.query).length
                ? "?" + new URLSearchParams(req.query as Record<string, string>).toString()
                : "";
            const r = await fetch(`https://api.smartsheet.com/2.0${req.path}${qs}`, {
                headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
            });
            res.json(await r.json());
        } catch (e) {
            const msg = e instanceof Error ? e.message : String(e);
            res.status(500).json({ error: msg });
        }
    });

    // ── Health check ──────────────────────────────────────────────────────────
    app.get("/health", (_req: Request, res: Response) => {
        res.json({
            status: "ok",
            server: "smartsheet-mcp-server",
            version: "1.0.0",
            activeSessions: sessions.size,
        });
    });

    // ── MCP endpoint ──────────────────────────────────────────────────────────
    app.post("/mcp", async (req: Request, res: Response) => {
        const requestToken = req.headers["x-smartsheet-token"];
        if (requestToken) {
            initSmartsheetClient(requestToken as string);
        }
        const sessionId = req.headers["mcp-session-id"] as string | undefined;

        if (!sessionId) {
            if (!isInitializeRequest(req.body)) {
                res.status(400).json({
                    jsonrpc: "2.0",
                    error: {
                        code: -32600,
                        message: "Bad Request: expected initialize request to start a session",
                    },
                    id: req.body?.id ?? null,
                });
                return;
            }
            const newSessionId = randomUUID();
            const transport = new StreamableHTTPServerTransport({
                sessionIdGenerator: () => newSessionId,
                enableJsonResponse: true,
                onsessioninitialized: (sid: string) => {
                    sessions.set(sid, transport);
                },
            });
            transport.onclose = () => {
                sessions.delete(newSessionId);
            };
            const server = createServer();
            await server.connect(transport);
            await transport.handleRequest(req, res, req.body);
            return;
        }

        const transport = sessions.get(sessionId);
        if (!transport) {
            res.status(404).json({
                jsonrpc: "2.0",
                error: {
                    code: -32001,
                    message: `Session not found: ${sessionId}. Start a new session by sending an initialize request without Mcp-Session-Id.`,
                },
                id: req.body?.id ?? null,
            });
            return;
        }
        await transport.handleRequest(req, res, req.body);
    });

    app.delete("/mcp", async (req: Request, res: Response) => {
        const sessionId = req.headers["mcp-session-id"] as string | undefined;
        if (sessionId && sessions.has(sessionId)) {
            const transport = sessions.get(sessionId)!;
            await transport.close();
            sessions.delete(sessionId);
            res.status(200).json({ message: "Session terminated" });
        } else {
            res.status(404).json({ message: "Session not found" });
        }
    });

    const port = parseInt(process.env.PORT ?? "3000", 10);
    app.listen(port, () => {
        process.stderr.write(`Smartsheet MCP Server (HTTP) running on http://localhost:${port}/mcp\n`);
    });
}

// ── Transport: stdio ──────────────────────────────────────────────────────────
async function runStdio(): Promise<void> {
    const server = createServer();
    const transport = new StdioServerTransport();
    await server.connect(transport);
    process.stderr.write("Smartsheet MCP Server (stdio) running\n");
}

// ── Entry Point ───────────────────────────────────────────────────────────────
const transport = process.env.TRANSPORT ?? "stdio";
if (transport === "http") {
    runHTTP().catch(err => {
        process.stderr.write(`Fatal: ${err}\n`);
        process.exit(1);
    });
} else {
    runStdio().catch(err => {
        process.stderr.write(`Fatal: ${err}\n`);
        process.exit(1);
    });
}
