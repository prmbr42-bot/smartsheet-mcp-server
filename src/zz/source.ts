// The skill's stage-1 SQL pulls (config/queries.json) and follow-ups, as F&O OData reads.
// The SQL joins become in-memory joins; filters and fields are the same as the skill's.
// Differences from the skill, all forced by OData:
//  * Invoices: OData does not expose RecId, so the skill's rsmMA_SalesInvoice-to-SalesInvoiceV4Lines join on RecId
//    can't be done. Each invoice's LineAmount is summed from SalesInvoiceV4Lines by invoice number, and the invoice is
//    tied to its order through rsmMA_SalesInvoice. Same result when an invoice covers one order; an invoice that
//    covers several orders is reported in `notes`, because its amount would be counted against each of them.
//  * Status fields arrive as enum names (Backorder) and are mapped to the D365 labels the skill shows (Open order).
//  * The two staging screens (945 staging, BisEdi 850 journals) have no data entity, so they come from a
//    StagingSource: mcp.ts reads them through the D365 ERP MCP server's form tools. When a screen can't be read the
//    dashboard says that part is not available, with the reason; it never shows it as zero.
import { FnoClient } from "./fno.js";
import { Inputs, Order, Line, Staging945Raw, J850Raw, WH, old945Orders } from "./rules.js";

const SALES_STATUS: Record<string, string> = {
    None: "None", Backorder: "Open order", Delivered: "Delivered", Invoiced: "Invoiced", Canceled: "Canceled",
};
const PROCESSING_STATUS: Record<string, string> = {
    Active: "Active", Confirmed: "Confirmed", Picked: "Picked", PartiallyDelivered: "Partially delivered", Delivered: "Delivered",
    Invoiced: "Invoiced", PartiallyInvoiced: "Partially invoiced", Canceled: "Canceled", DeliveredPartiallyInvoiced: "Delivered partially invoiced",
};

const HDR = ["SalesOrderNumber", "OrderingCustomerAccountNumber", "SalesOrderName", "CustomerRequisitionNumber", "SalesOrderStatus",
             "SalesOrderProcessingStatus", "SalesOrderOriginCode", "OrderCreationDateTime", "RequestedShippingDate", "DefaultShippingWarehouseId"];

const toOrder = (h: any): Order => ({
    so: h.SalesOrderNumber, acct: h.OrderingCustomerAccountNumber, cust: h.SalesOrderName ?? "", po: h.CustomerRequisitionNumber ?? "",
    st: SALES_STATUS[h.SalesOrderStatus] ?? h.SalesOrderStatus, pst: PROCESSING_STATUS[h.SalesOrderProcessingStatus] ?? h.SalesOrderProcessingStatus,
    origin: h.SalesOrderOriginCode ?? "", created: h.OrderCreationDateTime, rsd: h.RequestedShippingDate, wh: h.DefaultShippingWarehouseId ?? "",
});
const toLine = (l: any): Line => ({ so: l.SalesOrderNumber, item: l.ItemNumber, amt: l.LineAmount });

/** The 945 staging table and the BisEdi 850 journals. Read-only. */
export interface StagingSource {
    /** Every 945 staging row: all Error rows (every warehouse) and the Closed rows for `shippedSOs`. */
    read945(shippedSOs: string[]): Promise<Staging945Raw[]>;
    /** ZZ-origin 850 journals in Error or Cancelled, approved on or after `startIso`, with their PO and requested ship date. */
    read850(startIso: string): Promise<J850Raw[]>;
}

export interface PullResult { inputs: Inputs; notes: string[]; counts: Record<string, number> }

export async function pullAll(c: FnoClient, startIso: string, staging: StagingSource | null): Promise<PullResult> {
    const notes: string[] = [], counts: Record<string, number> = {};
    const start = startIso.endsWith("Z") ? startIso : startIso + "Z";

    // orders: SalesOrderHeadersV4 ⋈ CustomersV3 (mizkanMA_EDIBusinessOrigin = 'ZZ'), created >= START
    const zzCust = await c.getAll("CustomersV3", ["CustomerAccount"],
        "mizkanMA_EDIBusinessOrigin eq Microsoft.Dynamics.DataEntities.mizkanMA_EDIBusinessOrigin'ZZ'");
    const accts = new Set(zzCust.map(r => r.CustomerAccount));
    const hdrs = await c.getAll("SalesOrderHeadersV4", HDR, `OrderCreationDateTime ge ${start}`);
    const orders = hdrs.filter(h => accts.has(h.OrderingCustomerAccountNumber)).map(toOrder);
    counts.zz_customers = accts.size; counts.orders = orders.length;
    const scope = orders.filter(o => o.wh in WH).map(o => o.so);

    const lines = (await c.getByKeys("SalesOrderLinesV3", ["SalesOrderNumber", "ItemNumber", "LineAmount"], "SalesOrderNumber", scope)).map(toLine);
    const confirms = (await c.getByKeys("SalesOrderConfirmationHeaders", ["SalesOrderNumber", "ConfirmationDate"], "SalesOrderNumber", scope))
        .map(r => ({ so: r.SalesOrderNumber, date: r.ConfirmationDate }));

    // packing slips, grouped by SO and slip with the earliest DeliveryDate (the skill's GROUP BY)
    const psRaw = await c.getByKeys("rsmCustPackingSlipJournalExport", ["SalesId", "PackingSlipId", "DeliveryDate"], "SalesId", scope);
    const psMap = new Map<string, { so: string; ps: string; date: string }>();
    for (const p of psRaw) {
        const k = p.SalesId + "\u0000" + p.PackingSlipId, cur = psMap.get(k);
        if (!cur || p.DeliveryDate < cur.date) psMap.set(k, { so: p.SalesId, ps: p.PackingSlipId, date: p.DeliveryDate });
    }
    const packingSlips = [...psMap.values()];

    // invoices: rsmMA_SalesInvoice ties invoice to order; SalesInvoiceV4Lines gives the line amounts
    const ri = await c.getByKeys("rsmMA_SalesInvoice", ["SalesOrderId", "SalesInvoiceId", "InvoiceDate"], "SalesOrderId", scope);
    const invSo = new Map<string, { so: string; inv: string; date: string }>();
    const sosPerInv = new Map<string, Set<string>>();
    for (const r of ri) {
        const k = r.SalesOrderId + "\u0000" + r.SalesInvoiceId, cur = invSo.get(k);
        if (!cur || r.InvoiceDate < cur.date) invSo.set(k, { so: r.SalesOrderId, inv: r.SalesInvoiceId, date: r.InvoiceDate });
        (sosPerInv.get(r.SalesInvoiceId) ?? sosPerInv.set(r.SalesInvoiceId, new Set()).get(r.SalesInvoiceId)!).add(r.SalesOrderId);
    }
    const v4 = await c.getByKeys("SalesInvoiceV4Lines", ["InvoiceNumber", "LineAmount"], "InvoiceNumber", [...sosPerInv.keys()]);
    const invAmt = new Map<string, number>();
    for (const l of v4) invAmt.set(l.InvoiceNumber, (invAmt.get(l.InvoiceNumber) || 0) + (l.LineAmount || 0));
    for (const [inv, sos] of sosPerInv) if (sos.size > 1) notes.push(`Invoice ${inv} covers ${sos.size} orders (${[...sos].join(", ")}); its amount is shown on each`);
    const invoices = [...invSo.values()].sort((a, b) => a.date < b.date ? -1 : a.date > b.date ? 1 : a.inv < b.inv ? -1 : 1)
        .map(r => ({ ...r, amt: invAmt.get(r.inv) || 0 }));

    const alcoholItems = (await c.getAll("ReleasedProductsV2", ["ItemNumber"], "SalesSalesTaxItemGroupCode eq 'AlcExcise'")).map(r => r.ItemNumber);
    Object.assign(counts, { lines: lines.length, confirms: confirms.length, packing_slips: packingSlips.length,
                            invoice_rows: ri.length, invoice_lines: v4.length, alcohol_items: alcoholItems.length });

    // staging screens and their follow-ups
    let staging945: Staging945Raw[] | null = null, j850: J850Raw[] | null = null;
    let old945Headers: Order[] = [], old945Lines: Line[] = [], poLookup: Inputs["poLookup"] = [];
    // Each screen is read on its own. If one can't be read, that part of the page says "not available" with the
    // reason, and the rest of the dashboard is still built. Nothing is ever filled in.
    if (!staging) {
        notes.push("945 staging and 850 journal data are not available: reading those D365 screens is switched off (ZZ_STAGING=off)");
    } else {
        const shipped = [...new Set(packingSlips.map(p => p.so))];
        try {
            staging945 = await staging.read945(shipped);
        } catch (e) {
            notes.push(`945 staging data is not available: ${(e as Error).message}`);
            console.error("[zz] 945 read failed:", (e as Error).message);
        }
        try {
            j850 = await staging.read850(startIso);
        } catch (e) {
            notes.push(`850 journal data is not available: ${(e as Error).message}`);
            console.error("[zz] 850 read failed:", (e as Error).message);
        }
        if (staging945) {
            const old = old945Orders(staging945, orders);
            old945Headers = (await c.getByKeys("SalesOrderHeadersV4", HDR, "SalesOrderNumber", old)).map(toOrder);
            old945Lines = (await c.getByKeys("SalesOrderLinesV3", ["SalesOrderNumber", "ItemNumber", "LineAmount"], "SalesOrderNumber", old)).map(toLine);
            Object.assign(counts, { staging_945: staging945.length, old945: old945Headers.length });
        }
        if (j850) {
            poLookup = (await c.getByKeys("SalesOrderHeadersV4",
                ["SalesOrderNumber", "CustomerRequisitionNumber", "OrderingCustomerAccountNumber", "OrderCreationDateTime", "RequestedShippingDate"],
                "CustomerRequisitionNumber", j850.map(j => j.po || "")))
                .map(h => ({ so: h.SalesOrderNumber, po: h.CustomerRequisitionNumber, acct: h.OrderingCustomerAccountNumber,
                             created: h.OrderCreationDateTime, rsd: h.RequestedShippingDate }));
            Object.assign(counts, { j850: j850.length, po_lookup: poLookup.length });
        }
    }
    return { inputs: { orders, lines, confirms, packingSlips, invoices, alcoholItems, staging945, j850, old945Headers, old945Lines, poLookup }, notes, counts };
}
