// ZZ dashboard from the ZZ refresh agent (ZZ_SOURCE=agent).
// The agent is a Copilot Studio agent with a Recurrence trigger, so it runs on its maker's credentials.
// It runs the zz-golive-dashboard skill and saves the skill's output, ZZ_GoLive_Dashboard.html, to one
// fixed path in a SharePoint document library. This module reads that file through Microsoft Graph
// with the App Service's managed identity (Graph Sites.Selected, the same "read" grant on the
// RiseBIProject site that /enterprise-roadmap uses) and serves it at /zz-dashboard. GET only: it never
// writes to SharePoint and never calls D365.
//
// Every 10 minutes it checks the file's eTag and downloads the file only when it has changed. A new
// file is used only if it holds a complete dashboard data object (rows, as-of date). Otherwise the
// last good copy stays up. The last good copy is saved to disk so a restart doesn't lose it.
// The page gets a red warning line when the file is older than ZZ_AGENT_MAX_AGE_HOURS, or when the
// latest file or the SharePoint read failed.
//
// App Settings:
//   ZZ_AGENT_SITE_ID        default ENT_SP_SITE_ID (the RiseBIProject site)
//   ZZ_AGENT_DRIVE_ID       optional: a document library other than the site's default one
//   ZZ_AGENT_FILE           default "ZZ Dashboard/ZZ_GoLive_Dashboard.html" (path inside the library)
//   ZZ_AGENT_MAX_AGE_HOURS  default 26
//   ZZ_AGENT_CACHE_DIR      default /home/data/zz
import type { Express, Request, Response } from "express";
import { promises as fs } from "fs";
import path from "path";
import { managedIdentityToken, TokenFn } from "./fno.js";

const MAX_BYTES = 5 * 1024 * 1024;       // the skill's file is about 0.25 MB
const CHECK_EVERY_MS = 10 * 60_000;
const TZ = "America/Chicago";

export interface AgentConfig { graph: string; siteId: string; driveId: string; file: string; maxAgeHours: number; cacheDir: string }

export function agentConfig(): AgentConfig {
    const e = process.env;
    return {
        graph: (e.ZZ_GRAPH_URL || "https://graph.microsoft.com/v1.0").replace(/\/$/, ""),   // ZZ_GRAPH_URL: tests only
        siteId: e.ZZ_AGENT_SITE_ID || e.ENT_SP_SITE_ID || "",
        driveId: e.ZZ_AGENT_DRIVE_ID || "",
        file: (e.ZZ_AGENT_FILE || "ZZ Dashboard/ZZ_GoLive_Dashboard.html").replace(/^\/+/, ""),
        maxAgeHours: Number(e.ZZ_AGENT_MAX_AGE_HOURS ?? 26),
        cacheDir: e.ZZ_AGENT_CACHE_DIR || "/home/data/zz",
    };
}

export interface AgentFile {
    html: string;
    modified: string;          // SharePoint lastModifiedDateTime (ISO, UTC)
    modifiedBy: string;
    eTag: string;
    webUrl: string;
    asOf: string;              // D.asof (yyyy-mm-dd, Central)
    asOfTxt: string;           // D.asoftxt, as the skill writes it
    orders: number;
    value: number;
    j850: number;
}

// ---------------------------------------------------------------- the file's data object
/** The dashboard data object the skill's build step writes into the page, found by its first key. */
export function extractData(html: string): any {
    const m = /\{\s*"e945old"\s*:/.exec(html);
    if (!m) throw new Error("no dashboard data object in the file");
    let depth = 0, inStr = false, esc = false;
    for (let i = m.index; i < html.length; i++) {
        const c = html[i];
        if (inStr) {
            if (esc) esc = false;
            else if (c === "\\") esc = true;
            else if (c === '"') inStr = false;
        } else if (c === '"') inStr = true;
        else if (c === "{" || c === "[") depth++;
        else if (c === "}" || c === "]") {
            if (--depth === 0) return JSON.parse(html.slice(m.index, i + 1));
        }
    }
    throw new Error("the dashboard data object is cut off");
}

/** Checks the file is a complete dashboard and returns its headline figures. Throws with the reason if not. */
export function checkDashboard(html: string): Pick<AgentFile, "asOf" | "asOfTxt" | "orders" | "value" | "j850"> {
    if (!html.includes("Go-Live Order Flow")) throw new Error("the file isn't the ZZ go-live dashboard");
    const D = extractData(html);
    if (!Array.isArray(D.rows) || !D.rows.length) throw new Error("the file has no orders in it");
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(D.asof))) throw new Error("the file has no as-of date");
    if (!Array.isArray(D.j850) || !Array.isArray(D.e945old)) throw new Error("the file's 850 or 945 data is missing");
    return { asOf: D.asof, asOfTxt: String(D.asoftxt || D.asof), orders: D.rows.length,
             value: Math.round(D.rows.reduce((s: number, r: any) => s + (Number(r.amt) || 0), 0) * 100) / 100, j850: D.j850.length };
}

// ---------------------------------------------------------------- Graph reads
class GraphError extends Error {}

async function graphGet(url: string, token: TokenFn, as: "json" | "text"): Promise<any> {
    const r = await fetch(url, { headers: { Authorization: `Bearer ${await token()}` }, signal: AbortSignal.timeout(60_000) });
    if (r.status === 401 || r.status === 403) { await r.text(); throw new GraphError(`SharePoint denied access (${r.status}). Check the Sites.Selected grant on the site`); }
    if (r.status === 404) { await r.text(); throw new GraphError("the dashboard file isn't in SharePoint yet. Check ZZ_AGENT_FILE and that the agent has saved it"); }
    if (!r.ok) { await r.text(); throw new GraphError(`SharePoint returned ${r.status}`); }
    return as === "json" ? r.json() : r.text();
}

function itemUrl(cfg: AgentConfig): string {
    if (!cfg.siteId && !cfg.driveId) throw new GraphError("ZZ_AGENT_SITE_ID (or ENT_SP_SITE_ID) is not set");
    const root = cfg.driveId ? `${cfg.graph}/drives/${encodeURIComponent(cfg.driveId)}` : `${cfg.graph}/sites/${cfg.siteId}/drive`;
    return `${root}/root:/${cfg.file.split("/").map(encodeURIComponent).join("/")}`;
}

// ---------------------------------------------------------------- time text
function ctText(iso: string): string {
    const p: Record<string, string> = {};
    for (const x of new Intl.DateTimeFormat("en-US", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit",
        hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(new Date(iso))) p[x.type] = x.value;
    return `${p.month}-${p.day}-${p.year} ${p.hour}${p.minute} CT`; // MM-DD-YYYY, 24-hour
}
const escHtml = (s: string) => s.replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);

/** The page with a red warning line put in at the top of the body. */
export function withWarning(html: string, warning: string): string {
    if (!warning) return html;
    const div = `<div id="zz-refresh-warning" role="alert" style="margin:12px auto 0;max-width:1500px;padding:10px 14px;border-radius:8px;` +
        `background:#fef2f2;color:#b91c1c;border:1px solid #fecaca;font:600 14px 'Segoe UI',Arial,sans-serif">&#9888; ${escHtml(warning)}</div>`;
    const m = /<body[^>]*>/i.exec(html);
    return m ? html.slice(0, m.index + m[0].length) + div + html.slice(m.index + m[0].length) : div + html;
}

// ---------------------------------------------------------------- the reader
export class AgentFileSource {
    current: AgentFile | null = null;
    lastError: { at: string; message: string } | null = null;
    checkedAt = "";
    private checking: Promise<void> | null = null;

    constructor(private cfg: AgentConfig, private token: TokenFn) {}

    private get cachePath() { return path.join(this.cfg.cacheDir, "agent-dashboard.json"); }

    async loadCache(): Promise<void> {
        try { this.current = JSON.parse(await fs.readFile(this.cachePath, "utf8")); } catch { /* first run */ }
    }

    /** Checks SharePoint once; concurrent callers share one check. */
    check(): Promise<void> {
        if (!this.checking) this.checking = this.checkOnce().finally(() => { this.checking = null; });
        return this.checking;
    }

    private async checkOnce(): Promise<void> {
        try {
            const meta = await graphGet(`${itemUrl(this.cfg)}:?$select=id,name,size,eTag,lastModifiedDateTime,lastModifiedBy,webUrl,file`, this.token, "json");
            this.checkedAt = new Date().toISOString();
            if (!meta.file) throw new GraphError(`${this.cfg.file} is a folder, not a file`);
            if (this.current && meta.eTag === this.current.eTag) { this.lastError = null; return; }
            if (Number(meta.size) > MAX_BYTES) throw new GraphError(`the file is ${meta.size} bytes; the limit is ${MAX_BYTES}`);
            const html: string = await graphGet(`${itemUrl(this.cfg)}:/content`, this.token, "text");
            let figures;
            try { figures = checkDashboard(html); }
            catch (e) { throw new GraphError(`the agent's file from ${ctText(meta.lastModifiedDateTime)} wasn't used: ${(e as Error).message}`); }
            this.current = { html, modified: meta.lastModifiedDateTime, eTag: meta.eTag, webUrl: meta.webUrl ?? "",
                             modifiedBy: meta.lastModifiedBy?.user?.displayName ?? meta.lastModifiedBy?.application?.displayName ?? "", ...figures };
            this.lastError = null;
            await fs.mkdir(this.cfg.cacheDir, { recursive: true });
            await fs.writeFile(this.cachePath + ".tmp", JSON.stringify(this.current));
            await fs.rename(this.cachePath + ".tmp", this.cachePath);
            console.log(`[zz] agent file ${ctText(this.current.modified)}: ${this.current.orders} orders, $${this.current.value}, as of ${this.current.asOfTxt}`);
        } catch (e) {
            this.lastError = { at: new Date().toISOString(), message: (e as Error).message };
            console.error(`[zz] agent file check failed: ${this.lastError.message}`);
        }
    }

    /** The warning line for the page: empty when the file is current and the last check worked. */
    warning(now = Date.now()): string {
        const f = this.current;
        const parts: string[] = [];
        if (f && now - Date.parse(f.modified) > this.cfg.maxAgeHours * 3600_000)
            parts.push(`No new refresh since ${ctText(f.modified)}, so this is the last good data. Check the ZZ refresh agent's activity in Copilot Studio.`);
        if (this.lastError) parts.push(`${f ? "Showing the last good data. " : ""}The ${ctText(this.lastError.at)} check failed: ${this.lastError.message}.`);
        return parts.join(" ");
    }
}

// ---------------------------------------------------------------- routes
export function registerAgentRoutes(app: Express, src = new AgentFileSource(agentConfig(), managedIdentityToken("https://graph.microsoft.com"))): AgentFileSource {
    (async () => { await src.loadCache(); await src.check(); })();
    setInterval(() => { src.check(); }, CHECK_EVERY_MS).unref();

    app.get("/zz-dashboard", (_req: Request, res: Response) => {
        if (!src.current) {
            res.status(503).type("text/plain").send(src.lastError
                ? `ZZ dashboard: the dashboard file can't be read yet: ${src.lastError.message}`
                : "ZZ dashboard: reading the dashboard file. Try again in a minute.");
            return;
        }
        res.set("Cache-Control", "no-store").type("html").send(withWarning(src.current.html, src.warning()));
    });

    app.get("/zz-data", (_req: Request, res: Response) => {
        const f = src.current;
        res.set("Cache-Control", "no-store").status(f ? 200 : 503).json({
            source: "agent",
            checkedAt: src.checkedAt || null,
            lastError: src.lastError,
            warning: src.warning() || null,
            file: f ? { modified: f.modified, modifiedBy: f.modifiedBy, webUrl: f.webUrl, asOf: f.asOf, asOfTxt: f.asOfTxt,
                        orders: f.orders, value: f.value, j850: f.j850 } : null,
        });
    });

    // Checks SharePoint now, e.g. right after the agent has run. Never starts the agent.
    app.post("/zz-data/refresh", (_req: Request, res: Response) => {
        src.check();
        res.status(202).json({ checking: true });
    });
    return src;
}
