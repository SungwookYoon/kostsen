// 초대 전용 원격 MCP의 인증·정책·사용량 경계.
//
// 이 모듈은 토큰을 검증한 뒤에만 MCP SDK에 요청을 넘긴다. 클라이언트가 preset,
// rule override, 조직 id를 인자로 전달할 길은 없고, 모두 인증 principal의 팀 정책에서
// 결정된다. 원문·발견 문구는 메모리에서만 처리하고 usage store에는 통계만 보낸다.
import { randomUUID } from "node:crypto";
import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import { DEFAULT_MAX_TEXT_LENGTH, ToolInputError } from "../../../src/mcp-service.js";
import { executeTeamPolicyTool } from "./team-policy.js";

export const DEFAULT_REMOTE_MAX_FINDINGS = 500;

const TOOL_SCOPE = {
  kostsen_check: "tools:check",
  kostsen_fix: "tools:fix",
  kostsen_rules: "tools:rules",
};

const TOOL_DETAILS = {
  kostsen_check: {
    description: "인증된 조직의 한국어 문체 정책으로 텍스트를 검사합니다.",
    title: "팀 정책 문체 검사",
    readOnlyHint: true,
  },
  kostsen_fix: {
    description: "인증된 조직의 한국어 문체 정책으로 안전한 자동 수정을 제안합니다.",
    title: "팀 정책 문체 자동 수정",
    readOnlyHint: true,
  },
  kostsen_rules: {
    description: "인증된 조직에 적용되는 기본 및 팀 문체 정책 규칙을 보여 줍니다.",
    title: "팀 정책 규칙 목록",
    readOnlyHint: true,
  },
};

const TOOL_ERROR_MESSAGES = {
  INVALID_INPUT: "도구 입력이 올바르지 않습니다.",
  INVALID_ARGUMENTS: "도구 입력이 올바르지 않습니다.",
  INVALID_TEXT: "text는 문자열이어야 합니다.",
  MISSING_TEXT: "text 인자가 필요합니다.",
  TEXT_TOO_LONG: "입력 텍스트가 파일럿 최대 길이를 초과했습니다.",
  UNKNOWN_ARGUMENT: "지원하지 않는 인자가 포함되어 있습니다.",
  UNKNOWN_TOOL: "지원하지 않는 도구입니다.",
  SCOPE_FORBIDDEN: "이 초대 토큰에는 해당 도구 권한이 없습니다.",
  QUOTA_EXCEEDED: "이번 달 조직 사용 한도를 모두 사용했습니다.",
  RATE_LIMITED: "요청 속도 한도를 초과했습니다. 잠시 뒤 다시 시도하세요.",
  INVALID_IDEMPOTENCY_KEY: "멱등성 키가 올바르지 않습니다.",
};

function assertPositiveSafeInteger(value, name) {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new RangeError(`${name}은(는) 1 이상의 안전한 정수여야 합니다.`);
  }
}

function hasToolScope(principal, toolName) {
  return principal.scopes.includes("tools:*") || principal.scopes.includes(TOOL_SCOPE[toolName]);
}

function toErrorCode(error) {
  if (error instanceof ToolInputError) return error.code;
  if (error && typeof error === "object" && typeof error.code === "string") return error.code;
  return "INTERNAL_ERROR";
}

function toolError(error) {
  const code = toErrorCode(error);
  const message = TOOL_ERROR_MESSAGES[code] ?? "요청을 처리하지 못했습니다. 잠시 뒤 다시 시도하세요.";
  const output = { error: { code, message } };
  return {
    content: [{ type: "text", text: JSON.stringify(output) }],
    structuredContent: output,
    isError: true,
  };
}

function noStore(response) {
  const headers = new Headers(response.headers);
  headers.set("Cache-Control", "no-store, private");
  headers.set("Vary", "Authorization");
  headers.set("X-Content-Type-Options", "nosniff");
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function httpError(status, code, { retryAfterSeconds } = {}) {
  const headers = new Headers({
    "Cache-Control": "no-store, private",
    "Content-Type": "application/json; charset=utf-8",
    "Vary": "Authorization",
    "X-Content-Type-Options": "nosniff",
  });
  if (status === 401) headers.set("WWW-Authenticate", 'Bearer realm="kostsen-pilot"');
  if (retryAfterSeconds) headers.set("Retry-After", String(Math.max(1, Math.ceil(retryAfterSeconds))));
  return Response.json({ error: code }, { status, headers });
}

function idempotencyKeySource(requestInfo) {
  const key = requestInfo?.headers.get("idempotency-key");
  // 일반 MCP 클라이언트는 Idempotency-Key를 보내지 않을 수 있다. 그런 호출도
  // 요청 전용 난수 키를 만든다. 재시도 중복 차감 방지는 클라이언트가 안정된 헤더
  // 키를 보낼 때만 가능하다. 원문과 키를 포함한 실제 opaque HMAC은 store가 만든다.
  return key || randomUUID();
}

async function isJsonRpcBatch(request) {
  if (request.method !== "POST") return false;
  try {
    // clone()만 읽으므로 SDK가 아래에서 원래 request body를 계속 처리할 수 있다.
    // 원문이나 parse error는 어느 로그에도 넣지 않는다.
    return Array.isArray(await request.clone().json());
  } catch {
    return false;
  }
}

function asToolResult(result) {
  return {
    content: [{ type: "text", text: JSON.stringify(result) }],
    structuredContent: result,
  };
}

function safeLog(logger, event, fields = {}) {
  // error.message, Authorization, text, findings는 의도적으로 관측 로그에 넣지 않는다.
  logger({ event, ...fields });
}

function findingCounts(result) {
  if (result.counts && ["error", "warning", "info"].every((key) => Number.isSafeInteger(result.counts[key]))) {
    return result.counts;
  }
  const counts = { error: 0, warning: 0, info: 0 };
  for (const finding of result.remainingFindings ?? []) counts[finding.severity] += 1;
  return counts;
}

function requestMetadata(toolName, text, policy, startedAt, result) {
  const durationMs = Math.max(0, Math.round(performance.now() - startedAt));
  const metadata = {
    toolName,
    inputLength: typeof text === "string" ? text.length : 0,
    durationMs,
    policyId: policy.id,
    policyVersion: policy.version,
    findingCounts: findingCounts(result),
  };
  if (Number.isSafeInteger(result.fixedCount)) metadata.fixedCount = result.fixedCount;
  if (Number.isSafeInteger(result.remainingIssues)) metadata.remainingIssueCount = result.remainingIssues;
  return metadata;
}

function principalFromAuthInfo(authInfo) {
  const principal = authInfo?.extra?.principal;
  if (
    !principal
    || typeof principal !== "object"
    || typeof principal.organizationId !== "string"
    || typeof principal.organizationIncarnationId !== "string"
  ) {
    throw new Error("Authenticated principal missing");
  }
  return principal;
}

function authInfoExpiresAt(isoTimestamp) {
  const milliseconds = Date.parse(isoTimestamp);
  return Number.isFinite(milliseconds) ? Math.floor(milliseconds / 1_000) : undefined;
}

/**
 * Builds an authenticated, stateless HTTP MCP handler. The store is deliberately
 * injected: a JSON config store is sufficient for one pilot process, while a
 * future PostgreSQL/Redis implementation can keep this transport unchanged.
 */
export function createKostsenPilotHandler({
  store,
  maxTextLength = DEFAULT_MAX_TEXT_LENGTH,
  maxFindings = DEFAULT_REMOTE_MAX_FINDINGS,
  logger = () => {},
} = {}) {
  if (!store) throw new TypeError("store가 필요합니다.");
  assertPositiveSafeInteger(maxTextLength, "maxTextLength");
  assertPositiveSafeInteger(maxFindings, "maxFindings");
  if (maxTextLength > DEFAULT_MAX_TEXT_LENGTH) {
    throw new RangeError(`파일럿 maxTextLength는 ${DEFAULT_MAX_TEXT_LENGTH}자를 초과할 수 없습니다.`);
  }

  const textSchema = z.object({ text: z.string().max(maxTextLength) }).strict();
  const emptySchema = z.object({}).strict();

  const inner = createMcpHandler(
    async ({ authInfo, requestInfo }) => {
      const principal = principalFromAuthInfo(authInfo);
      const policy = await store.getPolicy(principal);
      const server = new McpServer({
        name: "kostsen-remote-pilot",
        version: "0.1.0",
      });

      const registerTool = (toolName, inputSchema) => {
        if (!hasToolScope(principal, toolName)) return;
        const detail = TOOL_DETAILS[toolName];
        server.registerTool(
          toolName,
          {
            title: detail.title,
            description: detail.description,
            inputSchema,
            annotations: { readOnlyHint: detail.readOnlyHint },
          },
          async (args) => {
            let reservation;
            let committed = false;
            const startedAt = performance.now();
            try {
              const usageIdempotencyKeyHash = await store.createUsageIdempotencyKeyHash(principal, {
                toolName,
                idempotencyKey: idempotencyKeySource(requestInfo),
                text: args.text ?? "",
              });
              reservation = await store.reserveUsage(principal, {
                toolName,
                idempotencyKeyHash: usageIdempotencyKeyHash,
              });
              const result = executeTeamPolicyTool(toolName, args, policy, { maxTextLength, maxFindings });
              await store.commitUsage(
                reservation,
                requestMetadata(toolName, args.text, policy, startedAt, result),
              );
              committed = true;
              return asToolResult(result);
            } catch (error) {
              if (reservation && !committed) {
                try {
                  await store.releaseUsage(reservation);
                } catch {
                  safeLog(logger, "usage_reservation_release_failed", { code: toErrorCode(error) });
                }
              }
              const code = toErrorCode(error);
              if (code === "INTERNAL_ERROR") safeLog(logger, "tool_execution_failed", { toolName });
              return toolError(error);
            }
          },
        );
      };

      registerTool("kostsen_check", textSchema);
      registerTool("kostsen_fix", textSchema);
      registerTool("kostsen_rules", emptySchema);
      return server;
    },
    {
      legacy: "stateless",
      // 일반 lint/fix는 단일 JSON 응답이지만, SDK 기본 auto 모드는 향후 서버
      // 알림이 필요해질 때만 SSE로 승격한다. 강제 json 모드의 알림 유실 경고도 피한다.
      responseMode: "auto",
      onerror: () => safeLog(logger, "mcp_handler_error"),
    },
  );

  return {
    ...inner,
    async fetch(request, options = {}) {
      let principal;
      try {
        principal = await store.authenticate(request.headers.get("authorization"));
      } catch (error) {
        safeLog(logger, "authentication_rejected", { code: toErrorCode(error) });
        return httpError(401, "UNAUTHORIZED");
      }

      // 한 HTTP 요청은 한 MCP operation만 지원한다. JSON-RPC batch에 request
      // 단위 Idempotency-Key·rate limit·quota를 공유시키면 여러 tool call이 한
      // 사용량으로 합쳐질 수 있으므로, 파일럿에서는 명시적으로 거절한다.
      if (await isJsonRpcBatch(request)) {
        safeLog(logger, "mcp_batch_rejected");
        return httpError(400, "BATCH_NOT_SUPPORTED");
      }

      try {
        const rate = await store.checkRateLimit(principal);
        if (rate?.allowed === false) {
          return httpError(429, "RATE_LIMITED", { retryAfterSeconds: rate.retryAfterSeconds });
        }
      } catch (error) {
        const code = toErrorCode(error);
        if (code === "RATE_LIMITED") {
          return httpError(429, "RATE_LIMITED", { retryAfterSeconds: error.retryAfterSeconds });
        }
        safeLog(logger, "rate_limit_check_failed", { code });
        return httpError(500, "SERVICE_UNAVAILABLE");
      }

      try {
        const response = await inner.fetch(request, {
          ...options,
          authInfo: {
            // 이 앱은 authInfo.token을 사용하지 않는다. SDK factory에 원본 bearer
            // token을 다시 보관하지 않아 사고 시 노출 표면을 줄인다.
            token: "[redacted]",
            clientId: `pilot:${principal.tokenId}`,
            scopes: principal.scopes,
            // MCP AuthInfo는 ISO 문자열이 아니라 Unix 초 단위를 요구한다.
            expiresAt: authInfoExpiresAt(principal.expiresAt),
            extra: { principal },
          },
        });
        return noStore(response);
      } catch {
        safeLog(logger, "mcp_request_failed");
        return httpError(500, "SERVICE_UNAVAILABLE");
      }
    },
  };
}
