import { createMcpExpressApp } from "@modelcontextprotocol/express";
import { toNodeHandler } from "@modelcontextprotocol/node";

function safeLog(logger, event) {
  // request body, Authorization, exception message를 로그로 넘기지 않는다.
  logger({ event });
}

function sendSafeBodyError(res, status, code) {
  res.set({
    "Cache-Control": "no-store, private",
    "Content-Type": "application/json; charset=utf-8",
    "X-Content-Type-Options": "nosniff",
  });
  res.status(status).json({ error: code });
}

/**
 * MCP용 Express 앱을 만든다. createMcpExpressApp가 JSON body 파서와 Host/Origin
 * 검증을 설치하므로, 이 모듈에서 별도의 일반 body parser나 CORS 허용을 추가하지 않는다.
 */
export function createPilotApp({
  handler,
  host = "127.0.0.1",
  allowedHosts,
  allowedOrigins,
  jsonLimit = "64kb",
  logger = () => {},
} = {}) {
  if (!handler?.fetch) throw new TypeError("MCP handler가 필요합니다.");

  const app = createMcpExpressApp({
    host,
    allowedHosts,
    allowedOrigins,
    jsonLimit,
  });
  app.disable("x-powered-by");

  // Liveness probe에는 조직·정책·사용량 정보를 절대 포함하지 않는다.
  app.get("/healthz", (_req, res) => {
    res.set({
      "Cache-Control": "no-store",
      "Content-Type": "application/json; charset=utf-8",
      "X-Content-Type-Options": "nosniff",
    });
    res.status(200).json({ status: "ok" });
  });

  const nodeHandler = toNodeHandler(handler, {
    onerror: () => safeLog(logger, "node_mcp_adapter_error"),
  });

  // Express의 JSON parser가 이미 request stream을 소비한다. 그래서 parsed body를
  // 세 번째 인자로 넘겨야 MCP Node adapter가 본문을 다시 읽으려 하지 않는다.
  app.all("/mcp", (req, res, next) => {
    // Hosted pilot의 quota/rate/idempotency는 operation 단위다. 배열 batch를
    // 허용하면 여러 tools/call이 한 HTTP 요청 경계를 공유할 수 있으므로 이
    // 전송 경계에서 먼저 거절한다.
    if (Array.isArray(req.body)) {
      safeLog(logger, "mcp_batch_rejected");
      sendSafeBodyError(res, 400, "BATCH_NOT_SUPPORTED");
      return;
    }
    // Adapter rejection도 Express의 마지막 안전 오류 경계로 보낸다. 에러 객체에는
    // 요청 원문이 들어 있을 수 있으므로 이 모듈 어디에서도 message/body를 기록하지 않는다.
    void Promise.resolve(nodeHandler(req, res, req.body)).catch(next);
  });

  // createMcpExpressApp가 설치한 express.json()은 malformed body를 Error로
  // 전달한다. Express 기본 오류 처리기는 stack을 stderr에 쓸 수 있으므로, 원문을
  // 절대 관측하지 않는 이 마지막 경계가 필요하다.
  app.use((error, _req, res, _next) => {
    const status = error?.status === 413 || error?.type === "entity.too.large" ? 413 : 400;
    safeLog(logger, status === 413 ? "invalid_request_body_too_large" : "invalid_request_body");
    if (res.headersSent) {
      res.end();
      return;
    }
    sendSafeBodyError(res, status, status === 413 ? "PAYLOAD_TOO_LARGE" : "INVALID_REQUEST_BODY");
  });
  return app;
}
