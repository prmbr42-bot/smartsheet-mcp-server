// Run the ZZ pull on a workstation with the signed-in Azure CLI (read-only), to test before deploying.
//   node dist/zz/cli.js --out zz.html [--json zz.json] [--py-dir dir] [--raw-dir dir] [--template file]
//   --raw-dir writes what was read from the 945 and 850 screens (staging_945_raw.json, j850_raw.json).
// --py-dir also writes the cleaned tables from the same pull in the skill's in/*.json format, so
// scripts/build_dashboard.py can be run on identical data to check this port gives the same result.
import { promises as fs } from "fs";
import path from "path";
import { azCliToken, FnoClient } from "./fno.js";
import { asOfNow, renderPage, stagingSource, zzConfig } from "./service.js";
import { buildDashboard, summary } from "./rules.js";
import { pullAll } from "./source.js";

const arg = (k: string) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : undefined; };

const cfg = zzConfig();
const token = azCliToken(cfg.fnoUrl);
// The 945 / 850 screens are read through the D365 ERP MCP server unless ZZ_STAGING=off. With the Azure CLI sign-in,
// D365 only allows that if the Azure CLI's client ID is in Allowed MCP clients.
const { inputs: I, notes, counts } = await pullAll(new FnoClient(cfg.fnoUrl, token, cfg.company), cfg.start, stagingSource(cfg, token));
const t = asOfNow();
const D = buildDashboard(I, t.asOf, t.now, t.asOfTxt, notes);
console.log(`as of ${t.asOfTxt}`);
console.log(summary(D).join("\n"));
console.log("counts", JSON.stringify(counts));
for (const n of notes) console.log("note:", n);

const dir = arg("--py-dir");
if (dir) {
    await fs.mkdir(dir, { recursive: true });
    const w = (n: string, rows: unknown) => fs.writeFile(path.join(dir, n), JSON.stringify(rows));
    await w("orders.json", I.orders.map(o => ({ SalesOrderNumber: o.so, OrderingCustomerAccountNumber: o.acct, SalesOrderName: o.cust,
        CustomerRequisitionNumber: o.po, SalesOrderStatus_Label: o.st, SalesOrderProcessingStatus_Label: o.pst, SalesOrderOriginCode: o.origin,
        OrderCreationDateTime: o.created, RequestedShippingDate: o.rsd, DefaultShippingWarehouseId: o.wh })));
    await w("lines.json", I.lines.map(l => ({ SalesOrderNumber: l.so, ItemNumber: l.item, LineAmount: l.amt })));
    await w("confirms.json", I.confirms.map(c => ({ SalesOrderNumber: c.so, ConfirmationDate: c.date })));
    await w("packing_slips.json", I.packingSlips.map(p => ({ SalesId: p.so, PackingSlipId: p.ps, DeliveryDate: p.date })));
    await w("invoices.json", I.invoices.map(i => ({ SalesOrderId: i.so, SalesInvoiceId: i.inv, InvoiceDate: i.date, LineAmount: i.amt })));
    await w("alcohol_items.json", I.alcoholItems.map(i => ({ ItemNumber: i })));
    await w("staging_945.json", []); await w("e945_old.json", []); await w("j850.json", []);
    await w("_asof.json", t);
    console.log(`skill-format inputs written to ${dir}`);
}
const raw = arg("--raw-dir");
if (raw) {
    await fs.mkdir(raw, { recursive: true });
    await fs.writeFile(path.join(raw, "staging_945_raw.json"), JSON.stringify(I.staging945));
    await fs.writeFile(path.join(raw, "j850_raw.json"), JSON.stringify(I.j850));
}
if (arg("--json")) await fs.writeFile(arg("--json")!, JSON.stringify(D));
const out = arg("--out");
if (out) {
    const tpl = arg("--template") || path.join(process.cwd(), "zz_dashboard_template.html");
    await fs.writeFile(out, renderPage(await fs.readFile(tpl, "utf8"), D));
    console.log("written", out);
}
