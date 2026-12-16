// The 945 staging screen and the BisEdi 850 journals, read through the Dynamics 365 ERP MCP server's form tools.
// Neither has a data entity, so this reads the same screens the D365 Support agent reads, the way the
// zz-golive-dashboard skill tells it to (SKILL.md 3a and 3b), but from fixed code with no AI in between.
//
// Read only. The only tools called are: form_open_menu_item, form_filter_grid, form_click_control (grid paging,
// and the Journal ID link, which only opens the journal), form_find_controls and form_close_form. Never Save,
// New, Delete, Process, Approve, Reject, Split, and never form_set_control_values.
// Calls are made one at a time: parallel form calls drop the form session.
//
// Needs, for the identity: the client ID in D365 "Allowed MCP clients", and view access to the menu items
// mizkanMA_EDI945SOMenuItem and BisEdiSalesOrder on the role of the user it is linked to.
import { FnoError, TokenFn } from "./fno.js";
import type { StagingSource } from "./source.js";
import type { J850Raw, Staging945Raw } from "./rules.js";

const CALL_TIMEOUT_MS = 120_000;
const MAX_CALLS = 2000;      // runaway guard for one refresh
const CHUNK = 40;            // order IDs per grid filter, as for OData

type Json = any;

/** Turn a D365 display date ("dd/MM/yyyy", "M/d/yyyy h:mm:ss tt", ...) into "YYYY-MM-DD" or "YYYY-MM-DDTHH:MM". */
export function toIso(value: string, format: string): string {
    value = (value || "").trim();
    if (!value) return "";
    const tokens: string[] = [];
    const re = format.replace(/yyyy|MM|M|dd|d|HH|H|hh|h|mm|ss|tt|[.*+?^${}()|[\]\\]/g, t => {
        const g: Record<string, string> = { yyyy: "(\\d{4})", MM: "(\\d{2})", M: "(\\d{1,2})", dd: "(\\d{2})", d: "(\\d{1,2})",
            HH: "(\\d{2})", H: "(\\d{1,2})", hh: "(\\d{2})", h: "(\\d{1,2})", mm: "(\\d{2})", ss: "(\\d{2})", tt: "([AaPp][Mm])" };
        if (g[t]) { tokens.push(t); return g[t]; }
        return "\\" + t;
    });
    const m = value.match(new RegExp(`^${re.replace(/\s+/g, "\\s+")}$`));
    if (!m) throw new FnoError("UPSTREAM", 502, `D365 form value ${JSON.stringify(value)} doesn't match its date format ${format}`);
    const v: Record<string, string> = {};
    tokens.forEach((t, i) => { v[t] = m[i + 1]; });
    const day = `${v.yyyy}-${(v.MM ?? v.M).padStart(2, "0")}-${(v.dd ?? v.d).padStart(2, "0")}`;
    let hour = v.HH ?? v.H, h12 = v.hh ?? v.h;
    if (hour === undefined && h12 === undefined) return day;
    if (h12 !== undefined) hour = String((Number(h12) % 12) + (/^p/i.test(v.tt || "") ? 12 : 0));
    return `${day}T${hour!.padStart(2, "0")}:${v.mm ?? "00"}`;
}

/** One MCP session against the F&O environment's /mcp endpoint. */
class McpSession {
    private session: string | null = null;
    private id = 0;
    calls = 0;
    dateFormat = "";
    dateTimeFormat = "";

    constructor(private base: string, private token: TokenFn, private company: string) {}

    private async post(method: string, params: Json, notify = false): Promise<Json> {
        const body: Json = { jsonrpc: "2.0", method, ...(params ? { params } : {}), ...(notify ? {} : { id: ++this.id }) };
        const headers: Record<string, string> = { Authorization: `Bearer ${await this.token()}`, "Content-Type": "application/json",
                                                   Accept: "application/json, text/event-stream" };
        if (this.session) headers["Mcp-Session-Id"] = this.session;
        let r: Response;
        try {
            r = await fetch(`${this.base}/mcp`, { method: "POST", headers, body: JSON.stringify(body), signal: AbortSignal.timeout(CALL_TIMEOUT_MS) });
        } catch (e) {
            throw new FnoError("UPSTREAM", 504, `D365 MCP server did not answer ${method} (${(e as Error).name === "TimeoutError" ? "timed out" : (e as Error).message})`);
        }
        const sid = r.headers.get("mcp-session-id");
        if (sid) this.session = sid;
        const text = await r.text();
        if (r.status === 401 || r.status === 403) {
            const notAllowed = /not allowed to access the MCP endpoint/i.test(text);
            throw new FnoError("ACCESS_DENIED", 502, notAllowed
                ? "D365 MCP server refused this identity: its client ID isn't in System administration > Setup > Allowed MCP clients"
                : `D365 MCP server denied access (${r.status}). Check the identity is registered under Microsoft Entra applications in D365`);
        }
        if (r.status === 429 || r.status === 503) throw new FnoError("THROTTLED", 503, `D365 MCP server is throttling requests (${r.status})`);
        if (!r.ok) throw new FnoError("UPSTREAM", 502, `D365 MCP server returned ${r.status} to ${method}: ${text.slice(0, 300)}`);
        if (notify) return null;
        let msg: Json;
        if ((r.headers.get("content-type") || "").includes("text/event-stream")) {
            const msgs = text.split(/\r?\n/).filter(l => l.startsWith("data:")).map(l => JSON.parse(l.slice(5)));
            msg = msgs.find(m => m.id === body.id);
        } else msg = text ? JSON.parse(text) : null;
        if (!msg) throw new FnoError("UPSTREAM", 502, `D365 MCP server gave no answer to ${method}`);
        if (msg.error) throw new FnoError("UPSTREAM", 502, `D365 MCP server: ${method} failed: ${msg.error.message ?? JSON.stringify(msg.error)}`);
        return msg.result;
    }

    async open(): Promise<void> {
        await this.post("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "zz-dashboard", version: "1.0" } });
        await this.post("notifications/initialized", null, true);
    }

    /** Call a form tool and return its JSON result. A tool error stops the pull. */
    async tool(name: string, args: Json): Promise<Json> {
        if (++this.calls > MAX_CALLS) throw new FnoError("UPSTREAM", 502, `D365 MCP: more than ${MAX_CALLS} calls in one refresh`);
        const res = await this.post("tools/call", { name, arguments: args });
        const text = (res?.content ?? []).map((c: Json) => c.text ?? "").join("");
        if (process.env.ZZ_MCP_DEBUG === "1") {
            let fs: Json; try { fs = JSON.parse(text)?.FormState; } catch { /* not JSON */ }
            console.log(`[zz mcp] #${this.calls} ${name} ${JSON.stringify(args)} -> ${res?.isError ? "ERROR " : ""}${fs ? `${fs.Name} company=${fs.Company} tabs=${Object.keys(fs.Form?.Tab ?? {}).join(",")}` : text.slice(0, 120)}`);
        }
        if (res?.isError) throw new FnoError("UPSTREAM", 502, `D365 MCP ${name} failed: ${text.slice(0, 400)}`);
        let j: Json;
        try { j = JSON.parse(text); } catch { throw new FnoError("UPSTREAM", 502, `D365 MCP ${name} returned something other than JSON: ${text.slice(0, 200)}`); }
        const f = j?.Context?.controlValueFormatSettings;
        if (f?.DateFormat) { this.dateFormat = f.DateFormat; this.dateTimeFormat = f.DateTimeFormat || ""; }
        return j;
    }

    /** Open a screen. D365 sometimes answers an open with an empty screen (no company, no tabs: seen on Prod
     *  12-15-2026, about one open in four on the 850 screen). Then close it, wait and open again, up to 3 tries. */
    async openForm(menuItem: string): Promise<Json> {
        for (let attempt = 1; ; attempt++) {
            const r = await this.tool("form_open_menu_item", { name: menuItem, type: "Display", companyId: this.company });
            if (r?.FormState?.Company && Object.keys(r.FormState.Form?.Tab ?? {}).length) return r;
            await this.close();
            if (attempt >= 3) throw new FnoError("UPSTREAM", 502, `D365 MCP: ${menuItem} opened empty ${attempt} times in a row`);
            await new Promise(res => setTimeout(res, attempt * 2000));
        }
    }
    async close() { try { await this.tool("form_close_form", {}); } catch { /* closing is best effort */ } }

    date(v: string) { if (!this.dateFormat) throw new FnoError("UPSTREAM", 502, "D365 MCP gave no date format"); return toIso(v, this.dateFormat); }
    dateTime(v: string) { if (!this.dateTimeFormat) throw new FnoError("UPSTREAM", 502, "D365 MCP gave no date and time format"); return toIso(v, this.dateTimeFormat); }
}

/** Find a node by key anywhere in a form state. */
function find(node: Json, key: string): Json {
    if (!node || typeof node !== "object") return undefined;
    if (key in node) return node[key];
    for (const v of Object.values(node)) { const r = find(v, key); if (r !== undefined) return r; }
    return undefined;
}

interface Grid { Columns: { Name: string; Label: string }[]; Rows: { RowId: string; Values: Record<string, string> }[]; Pagination?: { HasNextPage?: string; HasPrevPage?: string } }

function gridOf(result: Json, gridName: string, formName: string): Grid {
    if (result?.FormState?.Name !== formName) throw new FnoError("UPSTREAM", 502, `D365 MCP: expected form ${formName}, got ${result?.FormState?.Name ?? "none"}`);
    const g = find(result.FormState.Form, gridName);
    if (!g?.Columns || !g?.Rows) throw new FnoError("UPSTREAM", 502, `D365 MCP: grid ${gridName} not found on ${formName}`);
    return g;
}

/** Every row of the grid as it is filtered now, first page to last, keyed by column Name (not the label). */
async function allRows(s: McpSession, first: Json, gridName: string, formName: string): Promise<Record<string, string>[]> {
    let g = gridOf(first, gridName, formName);
    while (g.Pagination?.HasPrevPage === "True")   // the 850 screen opens on its last page
        g = gridOf(await s.tool("form_click_control", { controlName: gridName, actionId: "LoadPrevPage" }), gridName, formName);
    const out: Record<string, string>[] = [], seen = new Set<string>();
    for (;;) {
        const byLabel = new Map(g.Columns.map(c => [c.Label, c.Name]));
        for (const r of g.Rows) {
            if (seen.has(r.RowId)) throw new FnoError("UPSTREAM", 502, `D365 MCP: ${formName} returned row ${r.RowId} twice while paging`);
            seen.add(r.RowId);
            const row: Record<string, string> = {};
            for (const [label, v] of Object.entries(r.Values)) { const n = byLabel.get(label); if (n) row[n] = v; }
            out.push(row);
        }
        if (g.Pagination?.HasNextPage !== "True") return out;
        g = gridOf(await s.tool("form_click_control", { controlName: gridName, actionId: "LoadNextPage" }), gridName, formName);
    }
}

const F945 = { menu: "mizkanMA_EDI945SOMenuItem", form: "mizkanMA_EDI945SOOrders", grid: "GridHeader" };
const F850 = { menu: "BisEdiSalesOrder", form: "BisEdiSalesOrderdetails", grid: "HeaderGrid" };

export class McpStagingSource implements StagingSource {
    constructor(private base: string, private token: TokenFn, private company: string) {}

    private async session() { const s = new McpSession(this.base, this.token, this.company.toUpperCase()); await s.open(); return s; }

    /** SKILL.md 3a: every Error row (all warehouses), then the Closed rows of the shipped in-scope orders. */
    async read945(shippedSOs: string[]): Promise<Staging945Raw[]> {
        const s = await this.session();
        const filter = (col: string, value: string) => s.tool("form_filter_grid", { gridName: F945.grid, gridColumnName: col, gridColumnValue: value });
        const rows: Record<string, string>[] = [];
        try {
            await s.openForm(F945.menu);
            const pass = async (status: string, first: Json) => {
                const r = await allRows(s, first, F945.grid, F945.form);
                const odd = r.find(x => x.GridHeader_Status !== status);
                if (odd) throw new FnoError("UPSTREAM", 502, `D365 MCP: 945 filter on ${status} returned a ${odd.GridHeader_Status} row`);
                rows.push(...r);
            };
            await pass("Error", await filter("GridHeader_Status", "Error"));
            const so = [...new Set(shippedSOs.filter(Boolean))].sort();
            if (so.length) {
                await filter("GridHeader_Status", "Closed");
                for (let i = 0; i < so.length; i += CHUNK) await pass("Closed", await filter("GridHeader_OrderId", so.slice(i, i + CHUNK).join(",")));
            }
        } finally { await s.close(); }
        return rows.map(r => ({
            so: r.GridHeader_OrderId, warehouse: r.GridHeader_Warehouse, partner: r.GridHeader_PartnerId, po: r.GridHeader_POnumber,
            status: r.GridHeader_Status, date: s.date(r.GridHeader_ShipmentDate), msg: r.GridHeader_rsmMA_ErrMessage ?? "",
        }));
    }

    /** SKILL.md 3b: ZZ journals in the "Show errors" view, then PO and ship date from each journal approved on or after START. */
    async read850(startIso: string): Promise<J850Raw[]> {
        const s = await this.session();
        const from = startIso.slice(0, 16);
        let list: { jid: string; acct: string; cust: string; status: string; approved: string }[];
        try {
            const opened = await s.openForm(F850.menu);
            const show = find(opened?.FormState?.Form, "StatusFilter");
            if (show?.IsChecked !== "yes")
                throw new FnoError("UPSTREAM", 502, "D365 MCP: \"Show errors\" is off on the EDI sales order screen for this user; the dashboard doesn't change screen settings");
            const rows = await allRows(s, await s.tool("form_filter_grid", { gridName: F850.grid, gridColumnName: "BisEdiSalesTable_OriginId", gridColumnValue: "ZZ" }), F850.grid, F850.form);
            const odd = rows.find(r => r.BisEdiSalesTable_OriginId !== "ZZ");
            if (odd) throw new FnoError("UPSTREAM", 502, `D365 MCP: 850 filter on origin ZZ returned origin ${odd.BisEdiSalesTable_OriginId}`);
            list = rows.map(r => ({ jid: r.BisEdiStagingSalesOrder_JournalId, acct: r.BisEdiSalesTable_CustAccount ?? "", cust: r.BisediSalesTable_CustName ?? "",
                                    status: r.BisEdiStagingSalesOrder_MessageStatus ?? "", approved: r.BisEdiStagingSalesOrder_ApprovedDate ? s.dateTime(r.BisEdiStagingSalesOrder_ApprovedDate) : "" }))
                .filter(j => (j.status === "Error" || j.status === "Cancelled") && j.approved >= from);
        } finally { await s.close(); }

        // One MCP session per journal: once a journal has been opened, reopening the screen in the same session
        // lands in the detail view (no grid), so each journal starts from a fresh session on the grid view.
        const out: J850Raw[] = [];
        for (const j of list) {
            const s = await this.session();
            try {
                await s.openForm(F850.menu);
                const g = gridOf(await s.tool("form_filter_grid", { gridName: F850.grid, gridColumnName: "BisEdiStagingSalesOrder_JournalId", gridColumnValue: j.jid }), F850.grid, F850.form);
                if (g.Rows.length !== 1) throw new FnoError("UPSTREAM", 502, `D365 MCP: journal ${j.jid} matched ${g.Rows.length} rows`);
                await s.tool("form_click_control", { controlName: "BisEdiStagingSalesOrder_JournalId" });   // opens the journal; changes nothing
                const ctl = async (term: string, name: string) => {
                    const c = (await s.tool("form_find_controls", { controlSearchTerm: term }))?.Controls?.find((x: Json) => x.Name === name);
                    if (!c) throw new FnoError("UPSTREAM", 502, `D365 MCP: ${name} not found on journal ${j.jid}`);
                    return (c.Properties?.Value ?? "") as string;
                };
                const shown = await ctl("Journal", "HeadBisEdiStagingSalesOrder_JournalId");   // the detail view's own Journal ID field
                if (shown !== j.jid) throw new FnoError("UPSTREAM", 502, `D365 MCP: opened journal ${shown}, expected ${j.jid}`);
                const po = await ctl("PurchOrderFormNum", "BisEdiSalesTable_PurchOrderFormNum");
                const ship = await ctl("ship date", "BisEdiSalesTable_DeliveryDate");
                out.push({ ...j, po, rsd850: ship ? s.date(ship) : "" });
            } finally { await s.close(); }
        }
        return out;
    }
}
