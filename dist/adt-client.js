"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.AdtClient = exports.WriteBlockedError = void 0;
exports.isReadOnlyRequest = isReadOnlyRequest;
const node_fetch_1 = __importDefault(require("node-fetch"));
const https_1 = __importDefault(require("https"));
const tls_1 = __importDefault(require("tls"));
/** Thrown before any network call when a write is attempted while writes are disabled. */
class WriteBlockedError extends Error {
    constructor(method, path) {
        super(`Write blocked: ${method} ${path.split("?")[0]} is not permitted while SAP_ALLOW_WRITES is not "true" (default deny).`);
        this.name = "WriteBlockedError";
    }
}
exports.WriteBlockedError = WriteBlockedError;
/**
 * Pure allowlist of requests that cannot change anything on the SAP system.
 * Everything else counts as a write (PUT, DELETE, PATCH, lock/unlock, activation, create).
 */
function isReadOnlyRequest(method, path, headers) {
    const m = method.toUpperCase();
    // Decode twice so %5Faction / %252e%252e cannot hide from the checks; undecodable input is denied.
    let p;
    try {
        p = decodeURIComponent(decodeURIComponent(path)).toLowerCase();
    }
    catch {
        return false;
    }
    if (p.includes("..") || p.includes("\\") || p.includes("//") || p.includes("\0"))
        return false;
    if (!p.startsWith("/sap/bc/adt/"))
        return false; // unknown services are never treated as read-only
    if (/[?&;]_action=/.test(p) || /accessmode=modify/.test(p))
        return false;
    // A method-override header could turn a "read" into a write on the server side.
    if (headers) {
        for (const k of Object.keys(headers)) {
            if (/^x-(http-)?method(-override)?$/i.test(k) || /^x-http-method-override$/i.test(k))
                return false;
        }
    }
    if (m === "GET" || m === "HEAD" || m === "OPTIONS")
        return true;
    // listPackage uses POST on nodestructure, which is a read-only query. Exact path only.
    if (m === "POST" && p.split("?")[0] === "/sap/bc/adt/repository/nodestructure")
        return true;
    return false; // PUT, DELETE, PATCH, any other POST, and every unknown or future method
}
const LOOPBACK = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
/** TLS agent: verification is always on. No option exists to turn it off. */
function buildAgent(ca) {
    if (process.env.NODE_TLS_REJECT_UNAUTHORIZED === "0") {
        throw new Error("Refusing to run with NODE_TLS_REJECT_UNAUTHORIZED=0 (TLS verification must stay enabled).");
    }
    if (!ca)
        return new https_1.default.Agent(); // default store, plus NODE_EXTRA_CA_CERTS / NODE_USE_SYSTEM_CA if set
    const extra = Array.isArray(ca) ? ca : [ca];
    return new https_1.default.Agent({ ca: [...tls_1.default.rootCertificates, ...extra] }); // add, do not replace, public roots
}
/**
 * SAP ADT REST API Client
 * Handles session management, CSRF tokens, cookie persistence, and object locking.
 */
class AdtClient {
    constructor(config) {
        this.csrfToken = "";
        this.cookies = new Map();
        this.config = config;
        this.allowWrites = config.allowWrites === true;
        // Credentials are sent with every request, so the transport must be https (plain http only to loopback).
        const u = new URL(config.url);
        if (u.protocol !== "https:" && !(u.protocol === "http:" && LOOPBACK.has(u.hostname))) {
            throw new Error("SAP_URL must use https (http is accepted only for loopback test servers).");
        }
        this.agent = buildAgent(config.ca);
    }
    // ── Cookie Management ──────────────────────────────────────────────
    parseCookies(response) {
        const setCookies = response.headers.raw()["set-cookie"];
        if (!setCookies)
            return;
        for (const cookie of setCookies) {
            const [nameValue] = cookie.split(";");
            const eqIdx = nameValue.indexOf("=");
            if (eqIdx > 0) {
                const name = nameValue.substring(0, eqIdx).trim();
                const value = nameValue.substring(eqIdx + 1).trim();
                this.cookies.set(name, value);
            }
        }
    }
    getCookieHeader() {
        return Array.from(this.cookies.entries())
            .map(([k, v]) => `${k}=${v}`)
            .join("; ");
    }
    // ── HTTP Helpers ───────────────────────────────────────────────────
    getAuthHeader() {
        const creds = Buffer.from(`${this.config.username}:${this.config.password}`).toString("base64");
        return `Basic ${creds}`;
    }
    baseHeaders() {
        const headers = {
            Authorization: this.getAuthHeader(),
            "sap-client": this.config.client,
            "X-sap-adt-sessiontype": "stateful",
        };
        if (this.config.language) {
            headers["sap-language"] = this.config.language;
        }
        const cookieStr = this.getCookieHeader();
        if (cookieStr) {
            headers["Cookie"] = cookieStr;
        }
        return headers;
    }
    async request(method, path, extraHeaders, body) {
        // Single choke point: every network call passes here, so no write path can bypass the guard.
        if (!this.allowWrites && !isReadOnlyRequest(method, path, extraHeaders)) {
            throw new WriteBlockedError(method, path);
        }
        const origin = new URL(this.config.url).origin;
        let url = `${this.config.url}${path}`;
        let currentMethod = method;
        let currentBody = body;
        // Redirects are followed by hand: same origin only, and the write guard re-runs on every hop,
        // so credentials never travel to another host and a redirect cannot smuggle in a write.
        for (let hop = 0; hop < 5; hop++) {
            const headers = { ...this.baseHeaders(), ...extraHeaders };
            const opts = {
                method: currentMethod,
                headers,
                redirect: "manual",
                // https agent only for https URLs (also lets tests use a local http mock).
                agent: (u) => (u.protocol === "https:" ? this.agent : undefined),
            };
            if (currentBody) {
                opts.body = currentBody;
            }
            const resp = await (0, node_fetch_1.default)(url, opts);
            this.parseCookies(resp);
            const loc = resp.headers.get("location");
            if (![301, 302, 303, 307, 308].includes(resp.status) || !loc) {
                return resp;
            }
            const next = new URL(loc, url);
            if (next.origin !== origin) {
                throw new Error(`Blocked redirect to a different origin (${next.origin}); credentials were not sent there.`);
            }
            if (resp.status === 303) {
                currentMethod = "GET";
                currentBody = undefined;
            }
            const nextPath = next.pathname + next.search;
            if (!this.allowWrites && !isReadOnlyRequest(currentMethod, nextPath, extraHeaders)) {
                throw new WriteBlockedError(currentMethod, nextPath);
            }
            url = next.toString();
        }
        throw new Error("Too many redirects.");
    }
    // ── CSRF Token ─────────────────────────────────────────────────────
    async fetchCsrfToken() {
        const resp = await this.request("GET", "/sap/bc/adt/discovery", {
            "X-CSRF-Token": "Fetch",
            Accept: "application/atomsvc+xml",
        });
        this.csrfToken = resp.headers.get("x-csrf-token") || "";
        return this.csrfToken;
    }
    async ensureCsrf() {
        if (!this.csrfToken) {
            await this.fetchCsrfToken();
        }
        return this.csrfToken;
    }
    // ── Lock / Unlock ──────────────────────────────────────────────────
    async lock(objectPath) {
        const csrf = await this.ensureCsrf();
        const resp = await this.request("POST", `${objectPath}?_action=LOCK&accessMode=MODIFY`, {
            "X-CSRF-Token": csrf,
            Accept: "application/vnd.sap.as+xml",
        });
        if (resp.status === 403) {
            // CSRF might have expired — refresh and retry once
            await this.fetchCsrfToken();
            const retryResp = await this.request("POST", `${objectPath}?_action=LOCK&accessMode=MODIFY`, {
                "X-CSRF-Token": this.csrfToken,
                Accept: "application/vnd.sap.as+xml",
            });
            if (!retryResp.ok) {
                const text = await retryResp.text();
                throw new Error(`Lock failed (${retryResp.status}): ${extractMessage(text)}`);
            }
            return parseLockResponse(await retryResp.text());
        }
        if (!resp.ok) {
            const text = await resp.text();
            throw new Error(`Lock failed (${resp.status}): ${extractMessage(text)}`);
        }
        return parseLockResponse(await resp.text());
    }
    async unlock(objectPath) {
        const csrf = await this.ensureCsrf();
        await this.request("POST", `${objectPath}?_action=UNLOCK`, {
            "X-CSRF-Token": csrf,
            Accept: "application/vnd.sap.as+xml",
        });
    }
    // ── Source Code Operations ─────────────────────────────────────────
    async readSource(programName) {
        const name = programName.toLowerCase();
        const resp = await this.request("GET", `/sap/bc/adt/programs/programs/${name}/source/main`, { Accept: "text/plain" });
        if (!resp.ok) {
            const text = await resp.text();
            throw new Error(`Read failed (${resp.status}): ${extractMessage(text)}`);
        }
        return resp.text();
    }
    async writeSource(programName, source) {
        const name = programName.toLowerCase();
        const objectPath = `/sap/bc/adt/programs/programs/${name}`;
        // 1. Ensure CSRF
        await this.fetchCsrfToken();
        // 2. Lock
        const lockResult = await this.lock(objectPath);
        try {
            // 3. PUT source
            const resp = await this.request("PUT", `/sap/bc/adt/programs/programs/${name}/source/main?lockHandle=${encodeURIComponent(lockResult.lockHandle)}`, {
                "X-CSRF-Token": this.csrfToken,
                "Content-Type": "text/plain; charset=utf-8",
            }, Buffer.from(source, "utf-8"));
            if (!resp.ok) {
                const text = await resp.text();
                throw new Error(`Write failed (${resp.status}): ${extractMessage(text)}`);
            }
            return `Source code written successfully (${source.split("\n").length} lines)`;
        }
        finally {
            // 4. Always unlock
            try {
                await this.unlock(objectPath);
            }
            catch {
                // Ignore unlock errors
            }
        }
    }
    // ── Activation ─────────────────────────────────────────────────────
    async activate(objectUri, objectName) {
        const csrf = await this.ensureCsrf();
        const body = `<?xml version="1.0" encoding="UTF-8"?>
<adtcore:objectReferences xmlns:adtcore="http://www.sap.com/adt/core">
<adtcore:objectReference adtcore:uri="${objectUri}" adtcore:name="${objectName.toUpperCase()}"/>
</adtcore:objectReferences>`;
        const resp = await this.request("POST", "/sap/bc/adt/activation?method=activate&preauditRequested=true", {
            "X-CSRF-Token": csrf,
            "Content-Type": "application/xml",
            Accept: "application/xml",
        }, body);
        if (resp.status === 403) {
            // CSRF refresh + retry
            await this.fetchCsrfToken();
            const retryResp = await this.request("POST", "/sap/bc/adt/activation?method=activate&preauditRequested=true", {
                "X-CSRF-Token": this.csrfToken,
                "Content-Type": "application/xml",
                Accept: "application/xml",
            }, body);
            if (!retryResp.ok) {
                const text = await retryResp.text();
                throw new Error(`Activation failed (${retryResp.status}): ${extractMessage(text)}`);
            }
            return `${objectName.toUpperCase()} activated successfully`;
        }
        if (!resp.ok) {
            const text = await resp.text();
            throw new Error(`Activation failed (${resp.status}): ${extractMessage(text)}`);
        }
        return `${objectName.toUpperCase()} activated successfully`;
    }
    async activateProgram(programName) {
        const name = programName.toLowerCase();
        const objectPath = `/sap/bc/adt/programs/programs/${name}`;
        // Force-unlock before activation in case a stale lock exists
        try {
            await this.unlock(objectPath);
        }
        catch {
            // Ignore — no lock to release
        }
        return this.activate(objectPath, programName);
    }
    // ── Create Program ─────────────────────────────────────────────────
    async createProgram(programName, description, packageName) {
        const name = programName.toLowerCase();
        const csrf = await this.ensureCsrf();
        const body = `<?xml version="1.0" encoding="UTF-8"?>
<program:abapProgram xmlns:program="http://www.sap.com/adt/programs/programs"
  xmlns:adtcore="http://www.sap.com/adt/core"
  adtcore:description="${escapeXml(description)}"
  adtcore:language="EN"
  adtcore:name="${name.toUpperCase()}"
  adtcore:type="PROG/P"
  adtcore:masterLanguage="EN"
  adtcore:masterSystem="LOCAL"
  adtcore:responsible="${this.config.username.toUpperCase()}">
  <adtcore:packageRef adtcore:name="${packageName.toUpperCase()}"/>
</program:abapProgram>`;
        const resp = await this.request("POST", "/sap/bc/adt/programs/programs", {
            "X-CSRF-Token": csrf,
            "Content-Type": "application/vnd.sap.adt.programs.programs.v2+xml",
            Accept: "application/vnd.sap.adt.programs.programs.v2+xml",
        }, body);
        if (resp.status === 403) {
            await this.fetchCsrfToken();
            const retryResp = await this.request("POST", "/sap/bc/adt/programs/programs", {
                "X-CSRF-Token": this.csrfToken,
                "Content-Type": "application/vnd.sap.adt.programs.programs.v2+xml",
                Accept: "application/vnd.sap.adt.programs.programs.v2+xml",
            }, body);
            if (!retryResp.ok) {
                const text = await retryResp.text();
                throw new Error(`Create failed (${retryResp.status}): ${extractMessage(text)}`);
            }
            return `Program ${name.toUpperCase()} created in package ${packageName.toUpperCase()}`;
        }
        if (!resp.ok) {
            const text = await resp.text();
            throw new Error(`Create failed (${resp.status}): ${extractMessage(text)}`);
        }
        return `Program ${name.toUpperCase()} created in package ${packageName.toUpperCase()}`;
    }
    // ── Search ─────────────────────────────────────────────────────────
    async searchObject(query, maxResults = 20) {
        const resp = await this.request("GET", `/sap/bc/adt/repository/informationsystem/search?operation=quickSearch&query=${encodeURIComponent(query)}&maxResults=${maxResults}`, { Accept: "application/xml" });
        if (!resp.ok) {
            const text = await resp.text();
            throw new Error(`Search failed (${resp.status}): ${extractMessage(text)}`);
        }
        const xml = await resp.text();
        const parsed = parseSearchResults(xml);
        if (parsed === "No objects found.") {
            return `No objects found.\n\n[DEBUG] Raw response (first 800 chars):\n${xml.substring(0, 800)}`;
        }
        return parsed;
    }
    // ── List Package Contents ──────────────────────────────────────────
    async listPackage(packageName) {
        const csrf = await this.ensureCsrf();
        const path = `/sap/bc/adt/repository/nodestructure?parent_name=${encodeURIComponent(packageName.toUpperCase())}&parent_type=DEVC%2FK&withShortDescriptions=true`;
        const resp = await this.request("POST", path, {
            "X-CSRF-Token": csrf,
            Accept: "application/vnd.sap.as+xml",
            "Content-Type": "application/vnd.sap.as+xml",
        });
        if (resp.status === 403) {
            await this.fetchCsrfToken();
            const retryResp = await this.request("POST", path, {
                "X-CSRF-Token": this.csrfToken,
                Accept: "application/vnd.sap.as+xml",
                "Content-Type": "application/vnd.sap.as+xml",
            });
            if (!retryResp.ok) {
                const text = await retryResp.text();
                throw new Error(`List package failed (${retryResp.status}): ${extractMessage(text)}`);
            }
            return parsePackageContents(await retryResp.text());
        }
        if (!resp.ok) {
            const text = await resp.text();
            throw new Error(`List package failed (${resp.status}): ${extractMessage(text)}`);
        }
        const xml = await resp.text();
        return parsePackageContents(xml);
    }
    // ── Connection Test ────────────────────────────────────────────────
    async testConnection() {
        try {
            const resp = await this.request("GET", "/sap/bc/adt/discovery", { Accept: "application/atomsvc+xml" });
            if (resp.ok) {
                return `Connected to ${this.config.url} as ${this.config.username} (client ${this.config.client})`;
            }
            return `Connection failed: HTTP ${resp.status}`;
        }
        catch (err) {
            return `Connection error: ${err.message}`;
        }
    }
}
exports.AdtClient = AdtClient;
// ── XML Helpers ────────────────────────────────────────────────────────
function extractMessage(xml) {
    const match = xml.match(/<message[^>]*>([^<]+)<\/message>/);
    return match ? match[1] : xml.substring(0, 200);
}
function escapeXml(str) {
    return str
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&apos;");
}
function parseLockResponse(xml) {
    const handleMatch = xml.match(/<LOCK_HANDLE>([^<]+)<\/LOCK_HANDLE>/);
    const corrMatch = xml.match(/<CORRNR>([^<]*)<\/CORRNR>/);
    const localMatch = xml.match(/<IS_LOCAL>([^<]*)<\/IS_LOCAL>/);
    if (!handleMatch) {
        throw new Error(`No lock handle in response: ${xml.substring(0, 200)}`);
    }
    return {
        lockHandle: handleMatch[1],
        corrNr: corrMatch?.[1] || undefined,
        isLocal: localMatch?.[1] === "X",
    };
}
function parseSearchResults(xml) {
    const results = [];
    // Extract each objectReference element first, then pick attributes in any order
    const elementRegex = /<adtcore:objectReference\b([^>]*?)\/?>/g;
    let elementMatch;
    while ((elementMatch = elementRegex.exec(xml)) !== null) {
        const attrs = elementMatch[1];
        const name = attrs.match(/adtcore:name="([^"]*)"/)?.[1] ?? "";
        const type = attrs.match(/adtcore:type="([^"]*)"/)?.[1] ?? "";
        const uri = attrs.match(/adtcore:uri="([^"]*)"/)?.[1] ?? "";
        if (name && type) {
            results.push(`${type} | ${name} | ${uri}`);
        }
    }
    if (results.length === 0) {
        // Fallback: older systems use OBJECT_NAME/OBJECT_TYPE element content
        const altRegex = /OBJECT_NAME>([^<]+)<.*?OBJECT_TYPE>([^<]+)<.*?ADT_URI>([^<]+)</gs;
        let match;
        while ((match = altRegex.exec(xml)) !== null) {
            results.push(`${match[2]} | ${match[1]} | ${match[3]}`);
        }
    }
    return results.length > 0
        ? `Found ${results.length} objects:\nType | Name | URI\n${results.join("\n")}`
        : "No objects found.";
}
function parsePackageContents(xml) {
    const results = [];
    // Standard ADT format: adtcore namespace attributes in any order
    const elementRegex = /<adtcore:objectReference\b([^>]*?)\/?>/g;
    let elementMatch;
    while ((elementMatch = elementRegex.exec(xml)) !== null) {
        const attrs = elementMatch[1];
        const name = attrs.match(/adtcore:name="([^"]*)"/)?.[1] ?? "";
        const type = attrs.match(/adtcore:type="([^"]*)"/)?.[1] ?? "";
        const desc = attrs.match(/adtcore:description="([^"]*)"/)?.[1] ?? "";
        if (name && type) {
            results.push(`${type} | ${name} | ${desc}`);
        }
    }
    if (results.length === 0) {
        // Fallback: older format with unqualified attribute names
        const oldRegex = /OBJECT_TYPE="([^"]*)"[^>]*OBJECT_NAME="([^"]*)"[^>]*(?:DESCRIPTION="([^"]*)")?/g;
        let match;
        while ((match = oldRegex.exec(xml)) !== null) {
            if (match[1] && match[2]) {
                results.push(`${match[1]} | ${match[2]} | ${match[3] ?? ""}`);
            }
        }
    }
    return results.length > 0
        ? `Package contents (${results.length} objects):\nType | Name | Description\n${results.join("\n")}`
        : "Package is empty or not found.";
}
//# sourceMappingURL=adt-client.js.map