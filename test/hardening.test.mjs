// Hardening tests for the write guard: unknown endpoints, evasion tricks, redirects, transport rules.
// Local mock servers and dummy credentials only. No real SAP system is contacted.
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import fs from "node:fs";
import path from "node:path";
import { AdtClient, WriteBlockedError, isReadOnlyRequest } from "../dist/adt-client.js";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const BASE = "/sap/bc/adt";

test("every write-like request is denied, including unknown and future endpoints", () => {
  const writes = [
    ["PUT", `${BASE}/programs/programs/zx/source/main`],
    ["DELETE", `${BASE}/programs/programs/zx`],
    ["PATCH", `${BASE}/anything`],
    ["POST", `${BASE}/some/brand/new/endpoint`], // unknown future POST
    ["POST", `${BASE}/activation?method=activate`],
    ["POST", `${BASE}/cts/transportrequests`],
    ["POST", `${BASE}/repository/nodestructure/extra`], // not the exact path
    ["POST", `${BASE}/repository/nodestructureX`],
    ["MKCOL", `${BASE}/x`], ["PROPFIND", `${BASE}/x`], ["TRACE", `${BASE}/x`], ["", `${BASE}/x`], // unknown methods
    ["GET", `${BASE}/programs/programs/zx?_action=LOCK`],
    ["GET", `${BASE}/programs/programs/zx?foo=1&_action=DELETE`],
    ["GET", `${BASE}/x?%5Faction=LOCK`], // percent-encoded
    ["GET", `${BASE}/x?%255Faction=LOCK`], // double-encoded
    ["POST", `${BASE}/repository/nodestructure?parent_name=A&_ACTION=LOCK`],
    ["POST", `${BASE}/repository/nodestructure/../programs/programs/zx?_action=LOCK`], // traversal
    ["POST", `${BASE}/repository/nodestructure/%2e%2e/activation`],
    ["POST", `${BASE}//repository/nodestructure`],
    ["GET", "/sap/bc/other/service"], // outside ADT, never assumed read-only
    ["GET", "/sap/opu/odata/sap/ZSVC/Entity('1')"],
    ["GET", `${BASE}/x%`], // undecodable
  ];
  for (const [m, p] of writes) assert.equal(isReadOnlyRequest(m, p), false, `${m} ${p} must be denied`);
});

test("method override headers turn a read into a write and are denied", () => {
  for (const h of ["X-HTTP-Method-Override", "x-http-method", "X-Method-Override", "X-HTTP-Method"]) {
    assert.equal(isReadOnlyRequest("POST", `${BASE}/repository/nodestructure`, { [h]: "PUT" }), false, h);
  }
});

test("legitimate read requests are still allowed", () => {
  assert.equal(isReadOnlyRequest("GET", `${BASE}/discovery`), true);
  assert.equal(isReadOnlyRequest("get", `${BASE}/repository/informationsystem/search?operation=quickSearch&query=Z%2A`), true);
  assert.equal(isReadOnlyRequest("POST", `${BASE}/repository/nodestructure?parent_name=%24TMP&parent_type=DEVC%2FK`), true);
  assert.equal(isReadOnlyRequest("HEAD", `${BASE}/discovery`), true);
});

function startMock(handler) {
  const seen = [];
  const server = http.createServer((req, res) => {
    seen.push({ method: req.method, url: req.url, auth: !!req.headers.authorization });
    handler(req, res);
  });
  return new Promise((r) => server.listen(0, "127.0.0.1", () => r({ server, seen, url: `http://127.0.0.1:${server.address().port}` })));
}
const cfg = (url, extra = {}) => ({ url, username: "dummy", password: "dummy", client: "000", ...extra });

test("a redirect to another origin is blocked and credentials are not sent there", async () => {
  const target = await startMock((q, s) => { s.statusCode = 200; s.end("<x/>"); });
  const origin = await startMock((q, s) => { s.statusCode = 302; s.setHeader("location", `${target.url}/sap/bc/adt/stolen`); s.end(); });
  try {
    const c = new AdtClient(cfg(origin.url));
    await assert.rejects(c.readSource("ZX"), /different origin/);
    assert.equal(target.seen.length, 0, "the other origin must receive nothing");
  } finally { origin.server.close(); target.server.close(); }
});

test("a same-origin redirect cannot smuggle in a write while writes are denied", async () => {
  const m = await startMock((q, s) => {
    if (q.url.startsWith(`${BASE}/discovery`)) { s.statusCode = 200; s.end("<x/>"); return; }
    s.statusCode = 307; s.setHeader("location", `${BASE}/programs/programs/zx?_action=LOCK&accessMode=MODIFY`); s.end();
  });
  try {
    const c = new AdtClient(cfg(m.url));
    await assert.rejects(c.readSource("ZX"), WriteBlockedError);
    assert.ok(!m.seen.some((r) => r.url.includes("_action=LOCK")), "lock URL must never be requested");
  } finally { m.server.close(); }
});

test("plain http to a non-loopback host is refused (credentials need TLS)", () => {
  assert.throws(() => new AdtClient(cfg("http://sap.example.com")), /https/);
  assert.throws(() => new AdtClient(cfg("http://10.0.0.5:8000")), /https/);
  assert.throws(() => new AdtClient(cfg("not a url")));
  assert.doesNotThrow(() => new AdtClient(cfg("https://sap.example.com")));
  assert.doesNotThrow(() => new AdtClient(cfg("http://127.0.0.1:9")));
});

test("source contains no TLS verification bypass", () => {
  const src = fs.readFileSync(path.join(root, "src", "adt-client.ts"), "utf8") + fs.readFileSync(path.join(root, "src", "index.ts"), "utf8");
  assert.ok(!/rejectUnauthorized\s*:\s*false/.test(src));
  // Assignments (process.env.X = ...) would disable verification; comparisons and the refusal message are fine.
  assert.ok(!/process\.env\.NODE_TLS_REJECT_UNAUTHORIZED\s*=[^=]/.test(src));
});

test("NODE_TLS_REJECT_UNAUTHORIZED=0 makes the client and the server refuse to run", async () => {
  const old = process.env.NODE_TLS_REJECT_UNAUTHORIZED;
  process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";
  try { assert.throws(() => new AdtClient(cfg("https://sap.example.com")), /NODE_TLS_REJECT_UNAUTHORIZED/); }
  finally { if (old === undefined) delete process.env.NODE_TLS_REJECT_UNAUTHORIZED; else process.env.NODE_TLS_REJECT_UNAUTHORIZED = old; }

  const code = await new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(root, "dist", "index.js")], {
      env: { ...process.env, NODE_TLS_REJECT_UNAUTHORIZED: "0", SAP_URL: "https://sap.example.com", SAP_USER: "d", SAP_PASSWORD: "d" },
      stdio: ["ignore", "ignore", "ignore"],
    });
    child.on("exit", resolve);
    setTimeout(() => { child.kill(); resolve("timeout"); }, 8000);
  });
  assert.equal(code, 1, "server must exit with code 1");
});
