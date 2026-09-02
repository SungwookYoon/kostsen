import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { once } from "node:events";

const BIN = join(dirname(fileURLToPath(import.meta.url)), "..", "bin", "kostsen-mcp.js");

// MCP 서버에 JSON-RPC 요청들을 보내고 id별 응답을 모아 돌려준다.
async function rpc(requests) {
  const proc = spawn(process.execPath, [BIN], { stdio: ["pipe", "pipe", "inherit"] });
  const expected = requests.filter((r) => r.id !== undefined).length;
  const responses = {};
  let buffer = "";

  const done = new Promise((resolve) => {
    proc.stdout.setEncoding("utf8");
    proc.stdout.on("data", (chunk) => {
      buffer += chunk;
      let nl;
      while ((nl = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 1);
        if (!line.trim()) continue;
        const msg = JSON.parse(line);
        responses[msg.id] = msg;
        if (Object.keys(responses).length === expected) resolve();
      }
    });
  });

  for (const r of requests) proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...r })}\n`);
  await done;
  proc.kill();
  await once(proc, "exit");
  return responses;
}

test("MCP 핸드셰이크와 도구 목록", async () => {
  const res = await rpc([
    { id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "0" } } },
    { method: "notifications/initialized" },
    { id: 2, method: "tools/list" },
  ]);
  assert.equal(res[1].result.serverInfo.name, "kostsen");
  assert.equal(res[1].result.protocolVersion, "2025-06-18");
  const names = res[2].result.tools.map((t) => t.name);
  assert.deepEqual(names.sort(), ["kostsen_check", "kostsen_fix", "kostsen_rules"]);
});

test("MCP kostsen_check 도구 호출", async () => {
  const res = await rpc([
    { id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } },
    { id: 2, method: "tools/call", params: { name: "kostsen_check", arguments: { text: "설치를 필요로 한다." } } },
  ]);
  const payload = JSON.parse(res[2].result.content[0].text);
  assert.equal(payload.clean, false);
  assert.ok(payload.findings.some((f) => f.ruleId === "require"));
});

test("MCP kostsen_fix는 프리셋을 반영한다", async () => {
  const res = await rpc([
    { id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } },
    { id: 2, method: "tools/call", params: { name: "kostsen_fix", arguments: { text: '그가 말했다. "설치를 필요로 한다."', preset: "literary" } } },
  ]);
  const payload = JSON.parse(res[2].result.content[0].text);
  assert.equal(payload.fixedText, '그가 말했다. "설치를 필요로 한다."');
  assert.equal(payload.fixedCount, 0);
});

test("MCP 알 수 없는 도구와 메서드 처리", async () => {
  const res = await rpc([
    { id: 1, method: "tools/call", params: { name: "no_such_tool", arguments: {} } },
    { id: 2, method: "unknown/method" },
  ]);
  assert.equal(res[1].error.code, -32602);
  assert.equal(res[2].error.code, -32601);
});
