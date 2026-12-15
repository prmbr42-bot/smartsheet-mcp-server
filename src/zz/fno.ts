// Read-only D365 F&O OData client for the ZZ dashboard. GET only; never writes.
// Every pull asks for $count and fails if the rows returned differ from D365's own count
// (the skill's "Found N records" guard). Paging follows @odata.nextLink.
import { execFile } from "child_process";

export class FnoError extends Error {
    constructor(public code: string, public httpStatus: number, message: string) { super(message); }
}

export type TokenFn = () => Promise<string>;

const FETCH_TIMEOUT_MS = 120_000;   // F&O entities such as ReleasedProductsV2 can be slow
const MAX_PAGES = 200;              // runaway-loop guard
const CHUNK = 40;                   // keys per OR filter, as in zz_pipeline.py chunks()

/** Token from the App Service managed identity (IDENTITY_ENDPOINT / IDENTITY_HEADER). */
export function managedIdentityToken(resource: string): TokenFn {
    let cached: { token: string; exp: number } | null = null;
    return async () => {
        if (cached && Date.now() < cached.exp - 5 * 60_000) return cached.token;
        const ep = process.env.IDENTITY_ENDPOINT, hdr = process.env.IDENTITY_HEADER;
        if (!ep || !hdr) throw new FnoError("NO_IDENTITY", 503, "Managed identity is not enabled on this App Service");
        const r = await fetch(`${ep}?resource=${encodeURIComponent(resource)}&api-version=2019-08-01`,
            { headers: { "X-IDENTITY-HEADER": hdr }, signal: AbortSignal.timeout(30_000) });
        if (!r.ok) { await r.text(); throw new FnoError("TOKEN_FAILED", 503, `Managed identity token request failed (${r.status})`); }
        const j = await r.json() as { access_token: string; expires_on: string };
        cached = { token: j.access_token, exp: Number(j.expires_on) * 1000 };
        return j.access_token;
    };
}

/** Token from the signed-in Azure CLI, for running the pull on a workstation (cli.ts). */
export function azCliToken(resource: string): TokenFn {
    return () => new Promise((resolve, reject) =>
        execFile("az", ["account", "get-access-token", "--resource", resource, "--query", "accessToken", "-o", "tsv"],
            { shell: process.platform === "win32" }, (err, out) => err ? reject(new FnoError("TOKEN_FAILED", 503, `az: ${err.message}`)) : resolve(out.trim())));
}

const q = (v: string) => `'${v.replace(/'/g, "''")}'`;

export class FnoClient {
    constructor(private base: string, private token: TokenFn, private company: string) {}

    private async get(url: string, label: string): Promise<any> {
        const tok = await this.token();
        let r: Response;
        try {
            r = await fetch(url, { headers: { Authorization: `Bearer ${tok}`, Accept: "application/json", Prefer: "odata.maxpagesize=5000" },
                                   signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
        } catch (e) {
            throw new FnoError("UPSTREAM", 504, `${label}: D365 did not answer (${(e as Error).name === "TimeoutError" ? "timed out" : (e as Error).message})`);
        }
        const text = await r.text();
        if (r.status === 401 || r.status === 403)
            throw new FnoError("ACCESS_DENIED", 502, `${label}: D365 denied access (${r.status}). Check the identity is registered under Microsoft Entra applications in D365 with a read role`);
        if (r.status === 429 || r.status === 503) throw new FnoError("THROTTLED", 503, `${label}: D365 is throttling requests (${r.status})`);
        if (!r.ok) throw new FnoError("UPSTREAM", 502, `${label}: D365 returned ${r.status} ${text.slice(0, 300)}`);
        return JSON.parse(text);
    }

    /** All rows of an entity in the company, with an optional extra filter. */
    async getAll(entity: string, select: string[], filter = ""): Promise<any[]> {
        const f = `dataAreaId eq ${q(this.company)}` + (filter ? ` and (${filter})` : "");
        let url: string | undefined = `${this.base}/data/${entity}?cross-company=true&$count=true`
            + `&$select=${select.join(",")}&$filter=${encodeURIComponent(f)}`;
        const rows: any[] = [];
        let count: number | undefined;
        for (let page = 0; url; page++) {
            if (page >= MAX_PAGES) throw new FnoError("UPSTREAM", 502, `${entity}: more than ${MAX_PAGES} pages`);
            const j = await this.get(url, entity);
            if (count === undefined && typeof j["@odata.count"] === "number") count = j["@odata.count"];
            rows.push(...j.value);
            url = j["@odata.nextLink"];
        }
        if (count === undefined) throw new FnoError("UPSTREAM", 502, `${entity}: D365 gave no record count to check against`);
        if (count !== rows.length) throw new FnoError("COUNT_MISMATCH", 502, `${entity}: D365 counted ${count} records but returned ${rows.length}`);
        return rows;
    }

    /** Rows whose `field` equals any of `values`, in chunks of 40 (one OR filter per chunk). */
    async getByKeys(entity: string, select: string[], field: string, values: string[], filter = ""): Promise<any[]> {
        const uniq = [...new Set(values.filter(Boolean))].sort();
        const out: any[] = [];
        for (let i = 0; i < uniq.length; i += CHUNK) {
            const ors = uniq.slice(i, i + CHUNK).map(v => `${field} eq ${q(v)}`).join(" or ");
            out.push(...await this.getAll(entity, select, filter ? `(${ors}) and (${filter})` : ors));
        }
        return out;
    }
}
