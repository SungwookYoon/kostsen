import { fileURLToPath } from "node:url";
import { createKostsenPilotHandler, DEFAULT_REMOTE_MAX_FINDINGS } from "./handler.js";
import { createPilotApp } from "./app.js";
import { createPilotStore, loadPilotConfig } from "./pilot-store.js";
import { DEFAULT_MAX_TEXT_LENGTH } from "../../../src/mcp-service.js";

const LOCALHOSTS = new Set(["127.0.0.1", "localhost", "::1"]);
const DEFAULT_USAGE_LOG_PATH = fileURLToPath(new URL("../data/pilot-usage.jsonl", import.meta.url));
const MAX_JSON_BODY_BYTES = 64 * 1024;

function readPort(value) {
  const port = Number(value ?? 3000);
  if (!Number.isSafeInteger(port) || port < 1 || port > 65_535) {
    throw new Error("PORT는 1~65535 정수여야 합니다.");
  }
  return port;
}

function readPositiveInteger(value, fallback, name, maximum = Number.MAX_SAFE_INTEGER) {
  if (value === undefined || value === "") return fallback;
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < 1 || number > maximum) {
    throw new Error(`${name}은(는) 1~${maximum} 정수여야 합니다.`);
  }
  return number;
}

function readJsonLimit(value) {
  if (value === undefined || value === "") return "64kb";
  if (typeof value !== "string") throw new Error("PILOT_JSON_LIMIT은 bytes 또는 kb 문자열이어야 합니다.");
  const match = /^(\d+)(b|kb)$/i.exec(value.trim());
  if (!match) throw new Error("PILOT_JSON_LIMIT은 예: 64kb 형식이어야 합니다.");
  const amount = Number(match[1]);
  const multiplier = match[2].toLowerCase() === "kb" ? 1024 : 1;
  const bytes = amount * multiplier;
  if (!Number.isSafeInteger(bytes) || bytes < 1 || bytes > MAX_JSON_BODY_BYTES) {
    throw new Error(`PILOT_JSON_LIMIT은 1b~${MAX_JSON_BODY_BYTES}b 이하여야 합니다.`);
  }
  return `${bytes}b`;
}

function splitHosts(value) {
  if (!value) return [];
  return [...new Set(value.split(",").map((host) => host.trim()).filter(Boolean))];
}

function isLocalhost(host) {
  return LOCALHOSTS.has(host);
}

function permitsPublicBinding(value) {
  return value === "true";
}

function listen(app, port, host) {
  return new Promise((resolve, reject) => {
    const server = app.listen(port, host);
    server.once("listening", () => resolve(server));
    server.once("error", reject);
  });
}

function closeServer(server) {
  return new Promise((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
}

function consoleLogger(event) {
  // handler/app은 원문, bearer token, exception message를 여기에 넘기지 않는다.
  console.error(JSON.stringify(event));
}

/**
 * 환경 변수에서 파일럿 서버를 시작한다. 실제 서비스는 TLS 종료·네트워크 ACL을
 * 리버스 프록시에서 담당하고, 이 프로세스에는 초대 토큰 hash만 든 config를 넣는다.
 */
export async function startPilotServer({ env = process.env, logger = consoleLogger } = {}) {
  const configPath = env.PILOT_CONFIG_PATH;
  if (!configPath) throw new Error("PILOT_CONFIG_PATH가 필요합니다.");

  const host = env.HOST || "127.0.0.1";
  const port = readPort(env.PORT);
  const allowedHosts = splitHosts(env.PILOT_ALLOWED_HOSTS);
  const explicitOrigins = splitHosts(env.PILOT_ALLOWED_ORIGINS);
  const allowedOrigins = explicitOrigins.length ? explicitOrigins : allowedHosts;
  if (!isLocalhost(host) && allowedHosts.length === 0) {
    throw new Error("공개 바인딩에는 PILOT_ALLOWED_HOSTS가 필요합니다.");
  }
  if (!isLocalhost(host) && !permitsPublicBinding(env.PILOT_ALLOW_PUBLIC_BINDING)) {
    throw new Error("공개 바인딩에는 PILOT_ALLOW_PUBLIC_BINDING=true가 필요합니다.");
  }

  const maxTextLength = readPositiveInteger(
    env.PILOT_MAX_TEXT_LENGTH,
    DEFAULT_MAX_TEXT_LENGTH,
    "PILOT_MAX_TEXT_LENGTH",
    DEFAULT_MAX_TEXT_LENGTH,
  );
  const maxFindings = readPositiveInteger(
    env.PILOT_MAX_FINDINGS,
    DEFAULT_REMOTE_MAX_FINDINGS,
    "PILOT_MAX_FINDINGS",
    DEFAULT_REMOTE_MAX_FINDINGS,
  );
  const jsonLimit = readJsonLimit(env.PILOT_JSON_LIMIT);
  const config = await loadPilotConfig(configPath);
  const store = createPilotStore(config, {
    // 파일럿의 월 한도·감사 메타데이터는 재시작 뒤에도 유지해야 한다. 특별히
    // 메모리 전용 모드를 노출하지 않고 안전한 패키지 상대 기본 경로를 사용한다.
    usageLogPath: env.PILOT_USAGE_LOG_PATH || DEFAULT_USAGE_LOG_PATH,
  });
  const handler = createKostsenPilotHandler({ store, maxTextLength, maxFindings, logger });
  const app = createPilotApp({
    handler,
    host,
    allowedHosts: allowedHosts.length ? allowedHosts : undefined,
    allowedOrigins: allowedOrigins.length ? allowedOrigins : undefined,
    jsonLimit,
    logger,
  });
  const httpServer = await listen(app, port, host);

  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    await Promise.allSettled([
      handler.close(),
      typeof store.close === "function" ? store.close() : undefined,
      closeServer(httpServer),
    ]);
  };

  logger({ event: "remote_mcp_started", host, port });
  return { app, close, config, handler, httpServer, store };
}

async function main() {
  let service;
  try {
    service = await startPilotServer();
  } catch {
    // 시작 실패 시 config path, token hash, 내부 예외를 표준 출력에 노출하지 않는다.
    console.error(JSON.stringify({ event: "remote_mcp_start_failed" }));
    process.exitCode = 1;
    return;
  }

  const stop = async (signal) => {
    console.error(JSON.stringify({ event: "remote_mcp_stopping", signal }));
    try {
      await service.close();
    } finally {
      process.exit(0);
    }
  };
  process.once("SIGINT", () => void stop("SIGINT"));
  process.once("SIGTERM", () => void stop("SIGTERM"));
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  await main();
}
