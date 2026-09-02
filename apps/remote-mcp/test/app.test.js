import assert from "node:assert/strict";
import { request as httpRequest } from "node:http";
import test from "node:test";
import { createPilotApp } from "../src/app.js";

function listen(app) {
  return new Promise((resolve, reject) => {
    const server = app.listen(0, "127.0.0.1");
    server.once("listening", () => resolve(server));
    server.once("error", reject);
  });
}

function close(server) {
  return new Promise((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
}

function requestWithHost(port, host) {
  return new Promise((resolve, reject) => {
    const request = httpRequest({
      host: "127.0.0.1",
      port,
      path: "/healthz",
      headers: { Host: host },
    }, (response) => {
      let body = "";
      response.setEncoding("utf8");
      response.on("data", (chunk) => { body += chunk; });
      response.on("end", () => resolve({ status: response.statusCode, body }));
    });
    request.once("error", reject);
    request.end();
  });
}

test("잘못된 JSON 원문은 응답이나 앱 로그에 노출하지 않는다", async (t) => {
  const logs = [];
  const app = createPilotApp({
    handler: { fetch: async () => Response.json({ ok: true }) },
    host: "127.0.0.1",
    logger: (event) => logs.push(event),
  });
  const server = await listen(app);
  t.after(() => close(server));
  const { port } = server.address();
  const sentinel = "RAW_DOCUMENT_MUST_NOT_APPEAR_7f6e";

  const response = await fetch(`http://127.0.0.1:${port}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    // Closing brace를 의도적으로 빼 JSON parser 오류를 만든다.
    body: `{"text":"${sentinel}"`,
  });
  const body = await response.text();

  assert.equal(response.status, 400);
  assert.deepEqual(JSON.parse(body), { error: "INVALID_REQUEST_BODY" });
  assert.equal(body.includes(sentinel), false);
  assert.equal(JSON.stringify(logs).includes(sentinel), false);
  assert.deepEqual(logs, [{ event: "invalid_request_body" }]);
});

test("본문 한도 초과도 안전한 413만 돌려준다", async (t) => {
  const logs = [];
  const app = createPilotApp({
    handler: { fetch: async () => Response.json({ ok: true }) },
    host: "127.0.0.1",
    jsonLimit: "16b",
    logger: (event) => logs.push(event),
  });
  const server = await listen(app);
  t.after(() => close(server));
  const { port } = server.address();
  const sentinel = "BODY_LIMIT_SENTINEL_31b2";

  const response = await fetch(`http://127.0.0.1:${port}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ text: sentinel }),
  });
  const body = await response.text();

  assert.equal(response.status, 413);
  assert.deepEqual(JSON.parse(body), { error: "PAYLOAD_TOO_LARGE" });
  assert.equal(body.includes(sentinel), false);
  assert.equal(JSON.stringify(logs).includes(sentinel), false);
  assert.deepEqual(logs, [{ event: "invalid_request_body_too_large" }]);
});

test("제한된 Host 구성의 health probe는 공개 Host를 명시해야 한다", async (t) => {
  const app = createPilotApp({
    handler: { fetch: async () => Response.json({ ok: true }) },
    host: "0.0.0.0",
    allowedHosts: ["mcp.example.com"],
    allowedOrigins: ["mcp.example.com"],
  });
  const server = await listen(app);
  t.after(() => close(server));
  const { port } = server.address();

  const rejected = await fetch(`http://127.0.0.1:${port}/healthz`);
  assert.equal(rejected.status, 403);

  // undici fetch는 forbidden Host header를 URL Host로 정규화하므로, 실제
  // orchestrator probe처럼 node:http로 Host를 명시한다.
  const accepted = await requestWithHost(port, "mcp.example.com");
  assert.equal(accepted.status, 200);
  assert.deepEqual(JSON.parse(accepted.body), { status: "ok" });
});

test("앱 경계는 quota 단위를 우회하는 JSON-RPC batch를 거절한다", async (t) => {
  const logs = [];
  let handlerCalled = false;
  const app = createPilotApp({
    handler: {
      fetch: async () => {
        handlerCalled = true;
        return Response.json({ unexpected: true });
      },
    },
    host: "127.0.0.1",
    logger: (event) => logs.push(event),
  });
  const server = await listen(app);
  t.after(() => close(server));
  const { port } = server.address();

  const response = await fetch(`http://127.0.0.1:${port}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify([{ jsonrpc: "2.0", id: 1, method: "tools/list" }]),
  });

  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { error: "BATCH_NOT_SUPPORTED" });
  assert.equal(handlerCalled, false);
  assert.deepEqual(logs, [{ event: "mcp_batch_rejected" }]);
});
