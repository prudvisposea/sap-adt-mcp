// TLS tests: trusted, untrusted and hostname-mismatched certificates.
// Throwaway certificates are generated into a temp dir with openssl at test time (nothing is committed).
// Servers are local and use dummy credentials. A request counts as "transmitted" only if the server saw it.
import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import https from "node:https";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { AdtClient } from "../dist/adt-client.js";

const OPENSSL = [process.env.OPENSSL_BIN, "C:\\Program Files\\Git\\usr\\bin\\openssl.exe", "openssl"].filter(Boolean)
  .find((p) => { try { execFileSync(p, ["version"], { stdio: "ignore" }); return true; } catch { return false; } });
assert.ok(OPENSSL, "openssl is required for the TLS tests (Git for Windows ships one)");

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "adt-tls-"));
const f = (n) => path.join(dir, n);
const sh = (...a) => execFileSync(OPENSSL, a, { stdio: "ignore" });

function makeLeaf(name, san, caName) {
  sh("req", "-newkey", "rsa:2048", "-nodes", "-keyout", f(`${name}.key`), "-out", f(`${name}.csr`), "-subj", `/CN=${name}`);
  fs.writeFileSync(f(`${name}.ext`), `subjectAltName=${san}\n`);
  sh("x509", "-req", "-in", f(`${name}.csr`), "-CA", f(`${caName}.pem`), "-CAkey", f(`${caName}.key`), "-CAcreateserial",
     "-out", f(`${name}.pem`), "-days", "2", "-extfile", f(`${name}.ext`));
}

let corpCa, otherCa;
before(() => {
  for (const ca of ["corpca", "othercA"]) {
    sh("req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", f(`${ca}.key`), "-out", f(`${ca}.pem`), "-days", "2", "-subj", `/CN=${ca}`,
       "-addext", "basicConstraints=critical,CA:TRUE", "-addext", "keyUsage=critical,keyCertSign,cRLSign");
  }
  makeLeaf("good", "DNS:localhost,IP:127.0.0.1", "corpca"); // signed by the corporate CA, correct host
  makeLeaf("wronghost", "DNS:wrong.example", "corpca"); // signed by the corporate CA, wrong host
  makeLeaf("untrusted", "DNS:localhost,IP:127.0.0.1", "othercA"); // correct host, CA nobody trusts
  corpCa = fs.readFileSync(f("corpca.pem"), "utf8");
});
after(() => fs.rmSync(dir, { recursive: true, force: true }));

function startTls(leaf) {
  const seen = [];
  const server = https.createServer({ key: fs.readFileSync(f(`${leaf}.key`)), cert: fs.readFileSync(f(`${leaf}.pem`)) }, (req, res) => {
    seen.push({ url: req.url, auth: !!req.headers.authorization });
    res.setHeader("x-csrf-token", "t"); res.statusCode = 200; res.end("<x/>");
  });
  return new Promise((r) => server.listen(0, "127.0.0.1", () => r({ server, seen, url: `https://127.0.0.1:${server.address().port}` })));
}
const cfg = (url, extra = {}) => ({ url, username: "dummy", password: "dummy", client: "000", ...extra });

test("trusted: corporate-CA certificate with matching host connects and sends the request", async () => {
  const s = await startTls("good");
  try {
    const c = new AdtClient(cfg(s.url, { ca: corpCa }));
    await c.readSource("ZX");
    assert.ok(s.seen.length >= 1 && s.seen[0].auth, "request with credentials should reach the trusted server");
  } finally { s.server.close(); }
});

test("untrusted: a CA that is not configured is rejected and NO credentials are transmitted", async () => {
  const s = await startTls("untrusted");
  try {
    const c = new AdtClient(cfg(s.url, { ca: corpCa })); // corp CA trusted, but this cert is from another CA
    await assert.rejects(c.readSource("ZX"), /certificate|self.signed|unable to verify|SELF_SIGNED|UNABLE_TO/i);
    assert.equal(s.seen.length, 0, "server must not receive any HTTP request (so no Authorization header)");
  } finally { s.server.close(); }
});

test("untrusted: with no corporate CA configured, even a corp-signed cert is rejected", async () => {
  const s = await startTls("good");
  try {
    const c = new AdtClient(cfg(s.url)); // default trust store only
    await assert.rejects(c.readSource("ZX"), /certificate|unable to verify|UNABLE_TO|SELF_SIGNED/i);
    assert.equal(s.seen.length, 0);
  } finally { s.server.close(); }
});

test("hostname mismatch: trusted CA but wrong host name is rejected and NO credentials are transmitted", async () => {
  const s = await startTls("wronghost");
  try {
    const c = new AdtClient(cfg(s.url, { ca: corpCa }));
    await assert.rejects(c.readSource("ZX"), /altnames|hostname|does not match|ERR_TLS_CERT_ALTNAME/i);
    assert.equal(s.seen.length, 0, "server must not receive any HTTP request");
  } finally { s.server.close(); }
});

test("adding a corporate CA does not weaken other checks (public roots stay, bad hosts still fail)", async () => {
  const s = await startTls("untrusted");
  try {
    const c = new AdtClient(cfg(s.url, { ca: [corpCa] }));
    await assert.rejects(c.searchObject("Z*"));
    await assert.rejects(c.listPackage("$TMP"));
    assert.equal(s.seen.length, 0);
  } finally { s.server.close(); }
});
