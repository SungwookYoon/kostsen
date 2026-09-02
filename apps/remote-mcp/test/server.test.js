import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { hashInviteToken } from "../src/pilot-config.js";
import { startPilotServer } from "../src/server.js";

async function makePilotConfig(t) {
  const directory = await mkdtemp(join(tmpdir(), "kostsen-server-test-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, "pilot.json");
  await writeFile(path, JSON.stringify({
    version: 1,
    organizations: [{
      id: "server-test-org",
      incarnationId: "99999999-9999-4999-8999-999999999999",
      name: "서버 테스트 조직",
      monthlyQuota: 1,
      policy: {
        id: "server-test-policy",
        version: 1,
        name: "서버 테스트 정책",
        preset: "base",
      },
    }],
    tokens: [{
      id: "server-test-token",
      organizationId: "server-test-org",
      tokenHash: hashInviteToken("server-test-token-never-use"),
      enabled: true,
      expiresAt: "2030-01-01T00:00:00.000Z",
      scopes: ["tools:check"],
    }],
  }), "utf8");
  return { directory, path };
}

test("비로컬 bind는 명시적 공개 바인딩 승인 없이는 시작하지 않는다", async () => {
  await assert.rejects(
    () => startPilotServer({
      env: {
        HOST: "0.0.0.0",
        PORT: "3000",
        PILOT_ALLOWED_HOSTS: "mcp.example.com",
        PILOT_CONFIG_PATH: "/not-read-before-public-bind-check.json",
      },
      logger: () => {},
    }),
    /PILOT_ALLOW_PUBLIC_BINDING=true/,
  );
});

test("JSON body 한도는 64kb를 넘길 수 없다", async () => {
  await assert.rejects(
    () => startPilotServer({
      env: {
        HOST: "127.0.0.1",
        PORT: "3000",
        PILOT_CONFIG_PATH: "/not-read-before-json-limit-check.json",
        PILOT_JSON_LIMIT: "65kb",
      },
      logger: () => {},
    }),
    /PILOT_JSON_LIMIT/,
  );
});

test("사용량 로그 mount가 준비되지 않으면 listener를 열지 않고 실패한다", async (t) => {
  const { directory, path } = await makePilotConfig(t);
  const blockedParent = join(directory, "not-a-directory");
  await writeFile(blockedParent, "file blocks usage log directory", "utf8");

  await assert.rejects(
    () => startPilotServer({
      env: {
        HOST: "127.0.0.1",
        PORT: "3000",
        PILOT_CONFIG_PATH: path,
        PILOT_USAGE_LOG_PATH: join(blockedParent, "usage.ndjson"),
      },
      logger: () => {},
    }),
    (error) => error?.code === "USAGE_LOG_UNAVAILABLE",
  );
});

test("잘린 사용량 JSONL tail은 자동 삭제하지 않고 listener를 열지 않는다", async (t) => {
  const { directory, path } = await makePilotConfig(t);
  const usageLogPath = join(directory, "usage.ndjson");
  await writeFile(usageLogPath, "{\"eventType\":\"usage\"", "utf8");

  await assert.rejects(
    () => startPilotServer({
      env: {
        HOST: "127.0.0.1",
        PORT: "3000",
        PILOT_CONFIG_PATH: path,
        PILOT_USAGE_LOG_PATH: usageLogPath,
      },
      logger: () => {},
    }),
    (error) => error?.code === "USAGE_LOG_INVALID",
  );
});
