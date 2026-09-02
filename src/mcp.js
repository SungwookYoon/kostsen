// kostsen MCP 서버 — stdio 전송(개행 구분 JSON-RPC 2.0)을 의존성 없이 직접 구현한다.
// 지원 메서드: initialize, notifications/initialized, ping, tools/list, tools/call
import { createRequire } from "node:module";
import { TOOLS, executeLegacyTool } from "./mcp-service.js";

const require = createRequire(import.meta.url);
const pkg = require("../package.json");

const PROTOCOL_VERSION = "2025-06-18";

function handle(msg) {
  const { id, method, params } = msg;
  const notification = id === undefined || id === null;

  if (method === "initialize") {
    const requested = params?.protocolVersion;
    return {
      result: {
        protocolVersion: typeof requested === "string" ? requested : PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: { name: "kostsen", version: pkg.version },
      },
    };
  }
  if (method === "ping") return { result: {} };
  if (method === "tools/list") return { result: { tools: TOOLS } };
  if (method === "tools/call") {
    const name = params?.name;
    if (!TOOLS.some((t) => t.name === name)) {
      return { error: { code: -32602, message: `알 수 없는 도구: ${name}` } };
    }
    try {
      const result = executeLegacyTool(name, params?.arguments ?? {});
      return { result: { content: [{ type: "text", text: JSON.stringify(result, null, 2) }], isError: false } };
    } catch (err) {
      return { result: { content: [{ type: "text", text: `도구 실행 오류: ${err.message}` }], isError: true } };
    }
  }
  if (notification || method?.startsWith("notifications/")) return null;
  return { error: { code: -32601, message: `지원하지 않는 메서드: ${method}` } };
}

export function serve(input = process.stdin, output = process.stdout) {
  let buffer = "";
  input.setEncoding("utf8");
  input.on("data", (chunk) => {
    buffer += chunk;
    let nl;
    while ((nl = buffer.indexOf("\n")) !== -1) {
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      if (!line) continue;

      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        output.write(`${JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "JSON 파싱 실패" } })}\n`);
        continue;
      }

      const reply = handle(msg);
      if (reply && msg.id !== undefined && msg.id !== null) {
        output.write(`${JSON.stringify({ jsonrpc: "2.0", id: msg.id, ...reply })}\n`);
      }
    }
  });
}
