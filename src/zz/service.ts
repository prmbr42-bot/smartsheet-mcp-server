// ZZ go-live dashboard on the EPO App Service.
// Two sources, chosen by ZZ_SOURCE:
//   d365 (default)  this server pulls D365 itself with its managed identity (needs the D365 admin registration)
//   agent           the scheduled ZZ refresh agent in Copilot Studio builds the page on its maker's credentials
//                   and saves it to SharePoint; agentfile.ts reads and serves it. Its settings are listed there.
// The rest of this header describes d365.
//   GET  /zz-dashboard      the page, with the latest snapshot in it (same file as the skill's output, data filled in)
//   GET  /zz-data           the snapshot as JSON, plus build time, D365 record counts, notes and the last refresh error
//   POST /zz-data/refresh   start a rebuild now (202; the page keeps the old snapshot until the new one is complete)
// The snapshot is rebuilt once a day after ZZ_REFRESH_HOUR_CT (Central) and saved to disk, so a restart
// doesn't lose it. A failed rebuild keeps the previous snapshot and the page says the refresh failed.
//
// App Settings (all optional):
//   ZZ_FNO_URL          default https://mizkan-prod.operations.dynamics.com
//   ZZ_COMPANY          default mai
//   ZZ_START            default 2026-12-01T00:00:00  (order creation date, inclusive)
//   ZZ_REFRESH_HOUR_CT  default 5
//   ZZ_SNAPSHOT_PATH    default /home/data/zz/snapshot.json
//   ZZ_TEMPLATE_PATH    default /home/site/wwwroot/zz_dashboard_template.html
//   ZZ_AZ_CLI           1 = use the Azure CLI sign-in instead of the managed identity (local testing only)
//   ZZ_STAGING          default mcp: read the 945 staging and 850 journal screens through the D365 ERP MCP server
//                       (mcp.ts). off = don't read them; the page says those parts are not available.
import type { Express, Request, Response } from "express";
import { promises as fs } from "fs";
import path from "path";
import { azCliToken, FnoClient, FnoError, managedIdentityToken, TokenFn } from "./fno.js";
import { pullAll, StagingSource } from "./source.js";
import { McpStagingSource } from "./mcp.js";
import { buildDashboard, Dashboard, summary } from "./rules.js";
import { registerAgentRoutes } from "./agentfile.js";

export interface ZzConfig { fnoUrl: string; company: string; start: string; refreshHourCt: number; snapshotPath: string; templatePath: string }

export function zzConfig(): ZzConfig {
    const e = process.env;
    return {
        fnoUrl: (e.ZZ_FNO_URL || "https://mizkan-prod.operations.dynamics.com").replace(/\/$/, ""),
        company: (e.ZZ_COMPANY || "mai").toLowerCase(),
        start: e.ZZ_START || "2026-12-01T00:00:00",
        refreshHourCt: Number(e.ZZ_REFRESH_HOUR_CT ?? 5),
        snapshotPath: e.ZZ_SNAPSHOT_PATH || "/home/data/zz/snapshot.json",
        templatePath: e.ZZ_TEMPLATE_PATH || "/home/site/wwwroot/zz_dashboard_template.html",
    };
}

// ---------------------------------------------------------------- Central time
const TZ = "America/Chicago";
function ct(d: Date) {
    const p: Record<string, string> = {};
    for (const x of new Intl.DateTimeFormat("en-US", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit",
        hour: "2-digit", minute: "2-digit", hourCycle: "h23", weekday: "short" }).formatToParts(d)) p[x.type] = x.value;
    return { date: `${p.year}-${p.month}-${p.day}`, hour: Number(p.hour), minute: p.minute, weekday: p.weekday };
}
/** as_of, now and as_of_text exactly as zz_pipeline.py build makes them, e.g. "Mon Dec 14, 2026 10:07 PM CT". */
export function asOfNow(d = new Date()) {
    const c = ct(d), mon = new Intl.DateTimeFormat("en-US", { timeZone: TZ, month: "short" }).format(d);
    const h12 = c.hour % 12 || 12, ampm = c.hour < 12 ? "AM" : "PM";
    return { asOf: c.date, now: `${c.date}T${String(c.hour).padStart(2, "0")}:${c.minute}`,
             asOfTxt: `${c.weekday} ${mon} ${Number(c.date.slice(8))}, ${c.date.slice(0, 4)} ${h12}:${c.minute} ${ampm} CT` };
}
const mdy = (d: string) => `${Number(d.slice(5, 7))}/${Number(d.slice(8, 10))}/${d.slice(0, 4)}`;
/** The Central date of the refresh slot a moment belongs to: today once the refresh hour has passed, otherwise yesterday. */
function slot(d: Date, hour: number): string {
    const c = ct(d);
    if (c.hour >= hour) return c.date;
    const y = new Date(c.date + "T12:00:00Z"); y.setUTCDate(y.getUTCDate() - 1);
    return y.toISOString().slice(0, 10);
}

// ---------------------------------------------------------------- build
export interface Snapshot { D: Dashboard; builtAt: string; counts: Record<string, number>; notes: string[] }

export async function buildSnapshot(cfg: ZzConfig, token: TokenFn, staging: StagingSource | null, at = new Date()): Promise<Snapshot> {
    const c = new FnoClient(cfg.fnoUrl, token, cfg.company);
    const { inputs, notes, counts } = await pullAll(c, cfg.start, staging);
    const t = asOfNow(at);
    return { D: buildDashboard(inputs, t.asOf, t.now, t.asOfTxt, notes), builtAt: at.toISOString(), counts, notes };
}

const safeJson = (o: unknown) => JSON.stringify(o).replace(/[<\u2028\u2029]/g, c => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"));

/** The page: the template with the data object put in at its placeholder. */
export function renderPage(template: string, D: unknown): string {
    if (template.split("/*__DATA__*/null").length !== 2) throw new Error("template data placeholder missing");
    return template.replace("/*__DATA__*/null", () => safeJson(D));
}

// ---------------------------------------------------------------- routes
/** The 945 / 850 screen reader for this config: the D365 ERP MCP server unless ZZ_STAGING=off. */
export function stagingSource(cfg: ZzConfig, token: TokenFn): StagingSource | null {
    return (process.env.ZZ_STAGING || "mcp").toLowerCase() === "off" ? null : new McpStagingSource(cfg.fnoUrl, token, cfg.company);
}

export function registerZzRoutes(app: Express): void {
    const source = (process.env.ZZ_SOURCE || "d365").toLowerCase();
    if (source === "agent") { console.log("[zz] source: ZZ refresh agent file in SharePoint"); registerAgentRoutes(app); return; }
    if (source !== "d365") {   // don't throw: that would take the EPO routes down with it
        const msg = `ZZ dashboard: the ZZ_SOURCE app setting must be d365 or agent, not "${source}"`;
        console.error(`[zz] ${msg}`);
        app.get(["/zz-dashboard", "/zz-data"], (_req: Request, res: Response) => { res.status(500).type("text/plain").send(msg); });
        return;
    }
    const cfg = zzConfig();
    // ZZ_AZ_CLI=1 is for running the server on a workstation only: it uses the signed-in Azure CLI instead of the managed identity
    const token = process.env.ZZ_AZ_CLI === "1" ? azCliToken(cfg.fnoUrl) : managedIdentityToken(cfg.fnoUrl);
    const staging = stagingSource(cfg, token);
    let snap: Snapshot | null = null;
    let building: Promise<void> | null = null;
    let lastError: { at: string; message: string } | null = null;

    const rebuild = (why: string) => {
        if (building) return building;
        console.log(`[zz] rebuild (${why})`);
        building = (async () => {
            try {
                const s = await buildSnapshot(cfg, token, staging);
                await fs.mkdir(path.dirname(cfg.snapshotPath), { recursive: true });
                const tmp = cfg.snapshotPath + ".tmp";
                await fs.writeFile(tmp, JSON.stringify(s));
                await fs.rename(tmp, cfg.snapshotPath);
                snap = s; lastError = null;
                console.log(`[zz] built ${s.builtAt}: ${summary(s.D).join(" | ")}`);
            } catch (e) {
                lastError = { at: new Date().toISOString(), message: (e as Error).message };
                console.error(`[zz] rebuild failed: ${lastError.message}`);
            } finally { building = null; }
        })();
        return building;
    };
    const due = () => !snap || slot(new Date(snap.builtAt), cfg.refreshHourCt) < slot(new Date(), cfg.refreshHourCt);

    // load the saved snapshot, then rebuild if it is from an earlier slot; check every 10 minutes after that
    (async () => {
        try { snap = JSON.parse(await fs.readFile(cfg.snapshotPath, "utf8")); } catch { /* first run */ }
        if (due()) rebuild("startup");
    })();
    setInterval(() => { if (due() && !lastErrorThisSlot()) rebuild("daily"); }, 10 * 60_000).unref();
    // after a failure, retry once an hour rather than every 10 minutes
    function lastErrorThisSlot() { return !!lastError && Date.now() - Date.parse(lastError.at) < 60 * 60_000; }

    const withStatus = (D: Dashboard) => ({ ...D, refreshError: lastError ? `The ${mdy(ct(new Date(lastError.at)).date)} refresh failed, so this is the last good data: ${lastError.message}` : "" });

    app.get("/zz-dashboard", async (_req: Request, res: Response) => {
        if (!snap) {
            res.status(503).type("text/plain").send(lastError ? `ZZ dashboard: the first data pull failed: ${lastError.message}` : "ZZ dashboard: the first data pull is running. Try again in a few minutes.");
            return;
        }
        try {
            const tpl = await fs.readFile(cfg.templatePath, "utf8");
            res.set("Cache-Control", "no-store").type("html").send(renderPage(tpl, withStatus(snap.D)));
        } catch (e) {
            res.status(500).type("text/plain").send(`ZZ dashboard: ${(e as Error).message}`);
        }
    });

    app.get("/zz-data", (_req: Request, res: Response) => {
        if (!snap) { res.status(503).json({ error: lastError?.message ?? "first data pull is running", building: !!building }); return; }
        res.set("Cache-Control", "no-store").json({ builtAt: snap.builtAt, building: !!building, lastError, counts: snap.counts, notes: snap.notes, D: withStatus(snap.D) });
    });

    app.post("/zz-data/refresh", (_req: Request, res: Response) => {
        const already = !!building;
        rebuild("manual");
        res.status(202).json({ started: !already, building: true });
    });
}

export { FnoError };
