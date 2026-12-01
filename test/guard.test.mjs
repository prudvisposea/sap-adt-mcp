// Mocked-connection tests for the default-deny write guard.
// A local HTTP server stands in for SAP. Credentials are dummy values. No real SAP system is contacted.
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { AdtClient, WriteBlockedError, isReadOnlyRequest } from "../dist/adt-client.js";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

function startMock() {
  const seen = [];
  const server = http.createServer((req, res) => {
    seen.push(`${req.method} ${req.url}`);
    res.setHeader("x-csrf-token", "mock-token");
    res.statusCode = req.method === "GET" || req.url.startsWith("/sap/bc/adt/repository/nodestructure") ? 200 : 500;
    res.end("<mock/>");
  });
  return new Promise((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve({ server, seen, url: `http://127.0.0.1:${server.address().port}` }))
  );
}

const cfg = (url, extra = {}) => ({ url, username: "dummy", password: "dummy", client: "000", ...extra });
const mutating = (seen) => seen.filter((r) => !r.startsWith("GET ") && !r.includes("/repository/nodestructure"));

test("isReadOnlyRequest classification", () => {
  assert.equal(isReadOnlyRequest("GET", "/sap/bc/adt/discovery"), true);
  assert.equal(isReadOnlyRequest("POST", "/sap/bc/adt/repository/nodestructure?parent_name=ZX"), true);
  assert.equal(isReadOnlyRequest("PUT", "/sap/bc/adt/programs/programs/zx/source/main"), false);
  assert.equal(isReadOnlyRequest("DELETE", "/sap/bc/adt/programs/programs/zx"), false);
  assert.equal(isReadOnlyRequest("POST", "/sap/bc/adt/programs/programs/zx?_action=LOCK&accessMode=MODIFY"), false);
  assert.equal(isReadOnlyRequest("POST", "/sap/bc/adt/activation?method=activate"), false);
  assert.equal(isReadOnlyRequest("GET", "/sap/bc/adt/programs/programs/zx?_action=LOCK"), false);
  assert.equal(isReadOnlyRequest("POST", "/sap/bc/adt/repository/nodestructure?_action=LOCK"), false);
});

test("default (no flag) blocks every write path and sends no mutating request", async () => {
  const { server, seen, url } = await startMock();
  try {
    const c = new AdtClient(cfg(url)); // allowWrites omitted -> denied
    await assert.rejects(c.writeSource("ZX", "x"), WriteBlockedError);
    await assert.rejects(c.createProgram("ZX", "d", "$TMP"), WriteBlockedError);
    await assert.rejects(c.activateProgram("ZX"), WriteBlockedError);
    await assert.rejects(c.lock("/sap/bc/adt/programs/programs/zx"), WriteBlockedError);
    await assert.rejects(c.unlock("/sap/bc/adt/programs/programs/zx"), WriteBlockedError);
    assert.deepEqual(mutating(seen), [], `unexpected mutating requests: ${seen.join(", ")}`);
  } finally {
    server.close();
  }
});

test("allowWrites false and truthy-but-not-true values are denied", async () => {
  const { server, seen, url } = await startMock();
  try {
    for (const v of [false, "true", 1, undefined, null]) {
      const c = new AdtClient(cfg(url, { allowWrites: v }));
      await assert.rejects(c.createProgram("ZX", "d", "$TMP"), WriteBlockedError);
    }
    assert.deepEqual(mutating(seen), []);
  } finally {
    server.close();
  }
});

test("read operations still work while writes are denied", async () => {
  const { server, seen, url } = await startMock();
  try {
    const c = new AdtClient(cfg(url));
    await c.searchObject("Z*");
    await c.readSource("ZX");
    await c.listPackage("$TMP");
    assert.ok(seen.some((r) => r.startsWith("GET /sap/bc/adt/repository/informationsystem/search")));
    assert.ok(seen.some((r) => r.startsWith("POST /sap/bc/adt/repository/nodestructure")));
    assert.deepEqual(mutating(seen), []);
  } finally {
    server.close();
  }
});

test("explicit allowWrites true lets the request reach the (mock) server", async () => {
  const { server, seen, url } = await startMock();
  try {
    const c = new AdtClient(cfg(url, { allowWrites: true }));
    await assert.rejects(c.writeSource("ZX", "x"), (e) => !(e instanceof WriteBlockedError));
    assert.ok(seen.some((r) => r.includes("_action=LOCK")), "lock request should reach the mock");
  } finally {
    server.close();
  }
});

function listTools(env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(root, "dist", "index.js")], {
      env: { ...process.env, SAP_URL: "http://127.0.0.1:9", SAP_USER: "dummy", SAP_PASSWORD: "dummy", SAP_CLIENT: "000", ...env },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let out = "";
    const timer = setTimeout(() => { child.kill(); reject(new Error("timeout")); }, 8000);
    child.stdout.on("data", (d) => {
      out += d;
      const lines = out.split("\n").filter(Boolean);
      for (const l of lines) {
        try {
          const m = JSON.parse(l);
          if (m.id === 2) { clearTimeout(timer); child.kill(); resolve(m.result.tools.map((t) => t.name)); return; }
        } catch {}
      }
    });
    const send = (o) => child.stdin.write(JSON.stringify(o) + "\n");
    send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "t", version: "0" } } });
    setTimeout(() => { send({ jsonrpc: "2.0", method: "notifications/initialized" }); send({ jsonrpc: "2.0", id: 2, method: "tools/list" }); }, 500);
  });
}

const WRITE_TOOLS = ["sap_write_source", "sap_activate", "sap_create_program", "sap_deploy_program"];

test("server exposes no write tools by default", async () => {
  const tools = await listTools({});
  for (const t of WRITE_TOOLS) assert.ok(!tools.includes(t), `${t} must not be registered`);
  assert.ok(tools.includes("sap_search") && tools.includes("sap_read_source"));
});

test("server exposes no write tools when SAP_ALLOW_WRITES=false or 1", async () => {
  for (const v of ["false", "1", "TRUE", ""]) {
    const tools = await listTools({ SAP_ALLOW_WRITES: v });
    for (const t of WRITE_TOOLS) assert.ok(!tools.includes(t), `${t} registered with SAP_ALLOW_WRITES=${v}`);
  }
});

test("server exposes write tools only with exactly SAP_ALLOW_WRITES=true", async () => {
  const tools = await listTools({ SAP_ALLOW_WRITES: "true" });
  for (const t of WRITE_TOOLS) assert.ok(tools.includes(t), `${t} missing`);
});
