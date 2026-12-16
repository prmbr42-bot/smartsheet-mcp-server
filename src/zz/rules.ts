// Zing Zang go-live dashboard: business rules.
// A line-for-line port of the zz-golive-dashboard skill (v2.0, 2026-12-14, owner Aidan Harper):
//   scripts/build_dashboard.py  build()      -> buildDashboard()
//   scripts/zz_pipeline.py      finalize()   -> finalize945() / finalize850()
//   scripts/zz_pipeline.py      iso(), short_msg()
// Pure functions: no I/O. Change a rule here only when the skill changes.

export const GL = "2027-01-01";
export const WH: Record<string, string> = { W1003: "Fusion", W1017: "RJW" };   // only these two 3PL warehouses are in scope

// ---------------------------------------------------------------- inputs (already cleaned by source.ts)
export interface Order {
    so: string; acct: string; cust: string; po: string;
    st: string; pst: string;            // SalesOrderStatus / SalesOrderProcessingStatus, as D365 labels
    origin: string;                     // SalesOrderOriginCode (= SalesTable.SalesOriginId)
    created: string;                    // OrderCreationDateTime, ISO UTC
    rsd: string;                        // RequestedShippingDate, ISO
    wh: string;                         // DefaultShippingWarehouseId
}
export interface Line { so: string; item: string; amt: number | null }
export interface Confirm { so: string; date: string }
export interface PackingSlip { so: string; ps: string; date: string }            // one row per SO and packing slip, earliest DeliveryDate
export interface InvoiceRow { so: string; inv: string; date: string; amt: number } // one row per SO and invoice
export interface Staging945Raw { so: string; warehouse?: string; partner?: string; po?: string; status: string; date: string; msg?: string }
export interface J850Raw { jid: string; acct: string; cust?: string; po?: string; status: string; approved: string; rsd850?: string }
export interface PoMatch { so: string; po: string; acct: string; created: string; rsd: string }

export interface Inputs {
    orders: Order[];                    // ZZ orders created >= START, every warehouse
    lines: Line[]; confirms: Confirm[]; packingSlips: PackingSlip[]; invoices: InvoiceRow[];
    alcoholItems: string[];             // ReleasedProductsV2 items with SalesSalesTaxItemGroupCode = AlcExcise
    // null = that staging source could not be read (no data entity yet). [] = read, and empty.
    staging945: Staging945Raw[] | null;
    j850: J850Raw[] | null;
    old945Headers: Order[]; old945Lines: Line[];   // follow-ups: 945 Error orders not in `orders`
    poLookup: PoMatch[];                           // follow-up: every 850 journal PO against all sales orders
}

// ---------------------------------------------------------------- helpers (zz_pipeline.py)
const d10 = (s: string | null | undefined) => (s || "").slice(0, 10);
const round2 = (n: number) => Math.round(n * 100) / 100;

/** '12/4/2026' or '12/14/2026 6:35:53 PM' or ISO -> 'YYYY-MM-DD' / 'YYYY-MM-DDTHH:MM' (form values are M/d/yyyy). */
export function iso(d: string | null | undefined): string {
    d = (d || "").trim();
    if (!d || /^\d{4}-\d{2}-\d{2}/.test(d)) return d.includes("T") ? d.slice(0, 16) : d.slice(0, 10);
    const m = d.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})(?:\s+(\d{1,2}):(\d{2})(?::(\d{2}))?\s*([AP]M))?$/i);
    if (!m) throw new Error(`unrecognised date ${JSON.stringify(d)}`);
    const date = `${m[3]}-${m[1].padStart(2, "0")}-${m[2].padStart(2, "0")}`;
    if (!m[4]) return date;
    let h = Number(m[4]) % 12;
    if (m[7].toUpperCase() === "PM") h += 12;
    return `${date}T${String(h).padStart(2, "0")}:${m[5]}`;
}

/** Shorten 945 staging error text for executives. */
export function shortMsg(m: string | null | undefined): string {
    m = (m || "").trim();
    let r = m.match(/Insufficient Stock.*Item:\s*(\S+)\s+and Batch:\s*(\S+)/i);
    if (r) return `Insufficient stock: item ${r[1]}, batch ${r[2]}`;
    r = m.match(/pick for Item:\s*(\S+)/i);
    if (r) return `Pick error for item ${r[1]}`;
    r = m.match(/Lot number\s+(\S+)\s+for Item\s+(\S+)\s+does not exist/i);
    if (r) return `Lot ${r[1]} for item ${r[2]} does not exist in D365`;
    return m;
}

// ---------------------------------------------------------------- finalize (zz_pipeline.py cmd_finalize)
interface S945 { so: string; status: string; date: string; msg: string }
export interface E945Old { so: string; cust: string; acct: string; po: string; tpl: string; created: string; rsd: string; st: string; pst: string; amt: number; msg: string }
export interface J850 { jid: string; acct: string; cust: string; po: string; status: string; approved: string; rsd850: string; so: string; socreated: string }

export function finalize945(raw: Staging945Raw[], scope: Set<string>, oldHdr: Order[], oldLines: Line[]) {
    const st945 = raw.map(e => ({ ...e, date: iso(e.date), msg: shortMsg(e.msg) }));
    // 945 in scope: latest row per SO; on the same date an Error row wins
    const best = new Map<string, { k: [string, boolean]; e: typeof st945[number] }>();
    const gt = (a: [string, boolean], b: [string, boolean]) => a[0] > b[0] || (a[0] === b[0] && a[1] && !b[1]);
    for (const e of st945) {
        if (!scope.has(e.so)) continue;
        const k: [string, boolean] = [e.date.slice(0, 10), e.status === "Error"];
        const cur = best.get(e.so);
        if (!cur || gt(k, cur.k)) best.set(e.so, { k, e });
    }
    const staging945: S945[] = [...best.values()].map(({ e }) => ({ so: e.so, status: e.status, date: e.date.slice(0, 10), msg: e.msg || "" }));
    // 945 Error rows for orders created before START (shown so the total matches the staging Error view)
    const hdr = new Map(oldHdr.map(h => [h.so, h]));
    const amt = new Map<string, number>();
    for (const l of oldLines) amt.set(l.so, (amt.get(l.so) || 0) + (l.amt || 0));
    const old: E945Old[] = [], seen = new Set<string>();
    for (const e of st945) {
        const h = hdr.get(e.so);
        if (e.status !== "Error" || !h || seen.has(e.so) || !(h.wh in WH)) continue;
        seen.add(e.so);
        old.push({ so: e.so, cust: h.cust, acct: h.acct, po: h.po, tpl: WH[h.wh], created: d10(h.created), rsd: d10(h.rsd),
                   st: h.st, pst: h.pst, amt: round2(amt.get(e.so) || 0), msg: e.msg || "" });
    }
    return { staging945, old };
}

/** 850: match each Error/Cancelled journal to a sales order by customer PO (requisition), same customer preferred. */
export function finalize850(raw: J850Raw[], lookup: PoMatch[]): J850[] {
    const lk = new Map<string, PoMatch[]>();
    for (const h of lookup) { const a = lk.get(h.po) || []; a.push(h); lk.set(h.po, a); }
    return raw.map(j => {
        const m = [...(lk.get(j.po || "") || [])].sort((a, b) =>
            (Number(a.acct !== j.acct) - Number(b.acct !== j.acct)) || (a.created < b.created ? -1 : a.created > b.created ? 1 : 0));
        const so = m[0];
        return { jid: j.jid, acct: j.acct, cust: j.cust || "", po: j.po || "", status: j.status,
                 approved: iso(j.approved), rsd850: iso(j.rsd850 || ""), so: so ? so.so : "", socreated: so ? d10(so.created) : "" };
    });
}

/** SOs that need the pre-START 945 follow-up lookup (zz_pipeline.py cmd_followups). */
export function old945Orders(raw: Staging945Raw[], orders: Order[]): string[] {
    const all = new Set(orders.map(o => o.so));
    return [...new Set(raw.filter(e => e.status === "Error" && !all.has(e.so)).map(e => e.so))].sort();
}

// ---------------------------------------------------------------- build (build_dashboard.py build)
export interface Row {
    so: string; po: string; cust: string; acct: string; ch: string; tpl: string; created: string; rsd: string; st: string; pst: string;
    amt: number; lines: number; alc: boolean; conf: string; ship: string; ps: string; e945: string; e945msg: string;
    inv: string; invdate: string; invamt: number; flags: string[];
}
export interface Dashboard {
    e945old: E945Old[]; now: string; asof: string; asoftxt: string; rows: Row[];
    j850: Array<{ jid: string; acct: string; cust: string; po: string; status: string; approved: string; rsd850: string; so: string; sorsd: string; socreated: string }>;
    // Server additions (not in the skill's data object). The page uses them to say what could not be read.
    src: { s945: boolean; s850: boolean; notes: string[] };
}

const addDays = (isoDate: string, n: number) => {
    const d = new Date(isoDate + "T00:00:00Z"); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10);
};

export function buildDashboard(inp: Inputs, asOf: string, now: string, asOfTxt: string, notes: string[] = []): Dashboard {
    const orders = inp.orders.filter(o => o.wh in WH);
    const scope = new Set(orders.map(o => o.so));
    const lines = inp.lines.filter(l => scope.has(l.so));
    const alcItems = new Set(inp.alcoholItems);

    const cf = new Map<string, string>();                          // earliest confirmation date per SO
    for (const c of inp.confirms) {
        const d = d10(c.date);
        if (scope.has(c.so) && (!cf.has(c.so) || d < cf.get(c.so)!)) cf.set(c.so, d);
    }
    const ps = new Map<string, [string, string]>();                // first packing slip per SO = shipped
    for (const p of inp.packingSlips) {
        if (scope.has(p.so) && (!ps.has(p.so) || d10(p.date) < ps.get(p.so)![1])) ps.set(p.so, [p.ps, d10(p.date)]);
    }
    const inv = new Map<string, { id: string; date: string; amt: number }>();
    for (const i of inp.invoices) {
        if (!scope.has(i.so)) continue;
        if (!inv.has(i.so)) inv.set(i.so, { id: i.inv, date: d10(i.date), amt: 0 });
        inv.get(i.so)!.amt += i.amt || 0;
    }

    const has945 = inp.staging945 !== null, has850 = inp.j850 !== null;
    const f945 = has945 ? finalize945(inp.staging945!, scope, inp.old945Headers, inp.old945Lines) : { staging945: [], old: [] };
    const e945 = new Map(f945.staging945.filter(e => scope.has(e.so)).map(e => [e.so, e]));

    const amt = new Map<string, number>(), nl = new Map<string, number>(), alcs = new Set<string>();
    for (const l of lines) {
        amt.set(l.so, (amt.get(l.so) || 0) + (l.amt || 0)); nl.set(l.so, (nl.get(l.so) || 0) + 1);
        if (alcItems.has(l.item)) alcs.add(l.so);
    }

    const wk = addDays(asOf, 7);
    const rows: Row[] = orders.map(o => {
        const s = o.so, rsd = d10(o.rsd), shipped = ps.has(s), e = e945.get(s), flags: string[] = [];
        if (!cf.has(s)) {
            if (rsd < asOf) flags.push("Unconfirmed – past ship date");
            else if (rsd <= wk) flags.push("Unconfirmed – ships ≤7 days");
        }
        if (e && e.status === "Error" && !shipped) flags.push("945 received – not delivered");
        if (!shipped && rsd < asOf) flags.push("Not shipped – past ship date");
        if (shipped && !inv.has(s)) flags.push("Shipped – not invoiced");
        if (has945 && shipped && !e) flags.push("Shipped without 945");   // only when the 945 staging data was read
        if (alcs.has(s) && rsd >= GL) flags.push("Alcohol – ships on/after 1/1");
        const iv = inv.get(s);
        return { so: s, po: o.po, cust: o.cust, acct: o.acct, ch: o.origin, tpl: WH[o.wh], created: d10(o.created),
                 rsd, st: o.st, pst: o.pst, amt: round2(amt.get(s) || 0), lines: nl.get(s) || 0, alc: alcs.has(s),
                 conf: cf.get(s) || "", ship: shipped ? ps.get(s)![1] : "", ps: shipped ? ps.get(s)![0] : "",
                 e945: e ? e.status : "", e945msg: e ? e.msg : "", inv: iv ? iv.id : "", invdate: iv ? iv.date : "",
                 invamt: iv ? round2(iv.amt) : 0, flags };
    });

    const byso = new Map(rows.map(r => [r.so, r]));
    const j850 = (has850 ? finalize850(inp.j850!, inp.poLookup) : []).map(j => {
        const r = byso.get(j.so || "");
        return { jid: j.jid, acct: j.acct, cust: j.cust || (r ? r.cust : ""), po: j.po, status: j.status, approved: j.approved,
                 rsd850: j.rsd850, so: j.so, sorsd: r ? r.rsd : "", socreated: j.socreated };
    });
    return { e945old: f945.old, now, asof: asOf, asoftxt: asOfTxt, rows, j850, src: { s945: has945, s850: has850, notes } };
}

/** Same headline as build_dashboard.py summary(), as lines of text. */
export function summary(D: Dashboard): string[] {
    const R = D.rows, edi = R.filter(r => r.ch === "EDI").length, val = R.reduce((a, r) => a + r.amt, 0);
    const flags: Record<string, number> = {};
    for (const r of R) for (const f of r.flags) flags[f] = (flags[f] || 0) + 1;
    return [
        `orders ${R.length} | Sales origin EDI ${edi} / Manual ${R.length - edi} | value $${Math.round(val).toLocaleString("en-US")}`,
        `flags ${JSON.stringify(flags)}`,
        `on/after 1/1: ${JSON.stringify(R.filter(r => r.rsd >= GL).map(r => r.so))}`,
    ];
}
