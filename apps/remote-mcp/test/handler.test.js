import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { createKostsenPilotHandler } from "../src/handler.js";

const POLICY = {
  id: "policy-test-v1",
  version: 1,
  name: "테스트 팀 정책",
  preset: "base",
  overrides: { require: "off" },
  options: { maskQuotes: false },
  terms: [
    {
      id: "brand",
      term: "우리서비스",
      severity: "warning",
      message: "상표를 띄어 씁니다.",
      suggestion: "우리 서비스",
    },
  ],
};

function storeError(code, statusCode = 400, extra = {}) {
  return Object.assign(new Error(code), { code, statusCode, ...extra });
}

class MemoryPilotStore {
  constructor({ quota = 50, scopes = ["tools:*"] } = {}) {
    this.quota = quota;
    this.scopes = scopes;
    this.events = [];
    this.reserved = new Set();
    this.rateLimited = false;
    this.rateChecks = 0;
  }

  authenticate(header) {
    if (header !== "Bearer valid-token") throw storeError("UNAUTHORIZED", 401);
    return {
      tokenId: "token-test",
      organizationId: "org-test",
      organizationIncarnationId: "44444444-4444-4444-8444-444444444444",
      scopes: this.scopes,
      expiresAt: Math.floor(Date.now() / 1000) + 3600,
    };
  }

  getPolicy() {
    return POLICY;
  }

  checkRateLimit() {
    this.rateChecks += 1;
    if (this.rateLimited) throw storeError("RATE_LIMITED", 429, { retryAfterSeconds: 30 });
    return { allowed: true };
  }

  createUsageIdempotencyKeyHash(_principal, { toolName, idempotencyKey, text }) {
    return createHash("sha256")
      .update(`${toolName}\u0000${idempotencyKey}\u0000${text}`)
      .digest("hex");
  }

  reserveUsage(principal, { toolName, idempotencyKeyHash }) {
    const scope = `tools:${toolName.replace("kostsen_", "")}`;
    if (!principal.scopes.includes("tools:*") && !principal.scopes.includes(scope)) {
      throw storeError("SCOPE_FORBIDDEN", 403);
    }
    if (this.events.length + this.reserved.size >= this.quota) throw storeError("QUOTA_EXCEEDED", 429);
    assert.match(idempotencyKeyHash, /^[a-f0-9]{64}$/);
    const reservation = { id: `reservation-${this.reserved.size + 1}`, principal, toolName };
    this.reserved.add(reservation);
    return reservation;
  }

  commitUsage(reservation, metadata) {
    this.reserved.delete(reservation);
    this.events.push(metadata);
  }

  releaseUsage(reservation) {
    this.reserved.delete(reservation);
  }
}

async function connectClient(t, handler) {
  const client = new Client(
    { name: "kostsen-handler-test", version: "0.1.0" },
    { versionNegotiation: { mode: "auto" } },
  );
  const transport = new StreamableHTTPClientTransport(
    new URL("http://test.local/mcp"),
    {
      requestInit: { headers: { Authorization: "Bearer valid-token" } },
      fetch: (url, init) => handler.fetch(new Request(url, init)),
    },
  );
  t.after(async () => {
    await client.close();
    await handler.close();
  });
  await client.connect(transport);
  return client;
}

test("원격 MCP는 인증 없이는 요청을 넘기지 않는다", async () => {
  const handler = createKostsenPilotHandler({ store: new MemoryPilotStore() });
  const response = await handler.fetch(
    new Request("http://test.local/mcp", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    }),
  );

  assert.equal(response.status, 401);
  assert.match(response.headers.get("www-authenticate"), /^Bearer /);
  assert.deepEqual(await response.json(), { error: "UNAUTHORIZED" });
  await handler.close();
});

test("원격 MCP는 서버 쪽 팀 정책만 적용하고 원문 없는 사용량만 기록한다", async (t) => {
  const store = new MemoryPilotStore();
  const handler = createKostsenPilotHandler({ store });
  const client = await connectClient(t, handler);

  const listed = await client.listTools();
  const checkTool = listed.tools.find((tool) => tool.name === "kostsen_check");
  assert.ok(checkTool);
  assert.equal(Object.hasOwn(checkTool.inputSchema.properties, "preset"), false);
  assert.equal(checkTool.inputSchema.additionalProperties, false);

  const rawText = "우리서비스는 설치를 필요로 한다.";
  const result = await client.callTool({
    name: "kostsen_check",
    arguments: { text: rawText },
  });
  assert.notEqual(result.isError, true);
  const output = JSON.parse(result.content[0].text);
  assert.equal(output.findings.some((finding) => finding.ruleId === "require"), false);
  assert.equal(output.findings.some((finding) => finding.ruleId === "team-term:brand"), true);
  assert.deepEqual(output.policy, {
    id: "policy-test-v1",
    version: 1,
    name: "테스트 팀 정책",
    preset: "base",
  });

  assert.equal(store.events.length, 1);
  assert.equal(JSON.stringify(store.events).includes(rawText), false);
  assert.deepEqual(store.events[0].findingCounts, { error: 0, warning: 1, info: 0 });
});

test("월 사용 한도는 MCP 도구 오류로, 요청률은 HTTP 429로 처리한다", async (t) => {
  const quotaStore = new MemoryPilotStore({ quota: 1 });
  const handler = createKostsenPilotHandler({ store: quotaStore });
  const client = await connectClient(t, handler);

  const first = await client.callTool({ name: "kostsen_check", arguments: { text: "문장입니다." } });
  assert.notEqual(first.isError, true);
  const second = await client.callTool({ name: "kostsen_check", arguments: { text: "다른 문장입니다." } });
  assert.equal(second.isError, true);
  assert.equal(JSON.parse(second.content[0].text).error.code, "QUOTA_EXCEEDED");

  const rateStore = new MemoryPilotStore();
  rateStore.rateLimited = true;
  const rateHandler = createKostsenPilotHandler({ store: rateStore });
  const response = await rateHandler.fetch(
    new Request("http://test.local/mcp", {
      method: "POST",
      headers: { authorization: "Bearer valid-token", "content-type": "application/json" },
      body: "{}",
    }),
  );
  assert.equal(response.status, 429);
  assert.equal(response.headers.get("retry-after"), "30");
  await rateHandler.close();
});

test("권한에 없는 도구는 목록에서 숨긴다", async (t) => {
  const handler = createKostsenPilotHandler({
    store: new MemoryPilotStore({ scopes: ["tools:check"] }),
  });
  const client = await connectClient(t, handler);
  const listed = await client.listTools();

  assert.deepEqual(listed.tools.map((tool) => tool.name), ["kostsen_check"]);
});

test("핸들러 직접 호출도 JSON-RPC batch를 quota/rate 검사 전에 거절한다", async () => {
  const store = new MemoryPilotStore({ quota: 1 });
  const handler = createKostsenPilotHandler({ store });
  const batch = Array.from({ length: 4 }, (_, index) => ({
    jsonrpc: "2.0",
    id: index + 1,
    method: "tools/call",
    params: { name: "kostsen_check", arguments: { text: "문장입니다." } },
  }));

  const response = await handler.fetch(new Request("http://test.local/mcp", {
    method: "POST",
    headers: { authorization: "Bearer valid-token", "content-type": "application/json" },
    body: JSON.stringify(batch),
  }));

  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { error: "BATCH_NOT_SUPPORTED" });
  assert.equal(store.events.length, 0);
  assert.equal(store.rateChecks, 0);
  await handler.close();
});
