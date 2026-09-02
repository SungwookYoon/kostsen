import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { PilotConfigError, hashInviteToken, loadPilotConfig, normalizePilotConfig } from "../src/pilot-config.js";
import { createPilotStore, PilotStoreError } from "../src/pilot-store.js";

const ACTIVE_TOKEN = "pilot-test-token-please-do-not-use";
const DISABLED_TOKEN = "pilot-disabled-token";
const EXPIRED_TOKEN = "pilot-expired-token";

function idempotencyHash(value) {
  return createHash("sha256").update(value).digest("hex");
}

function makeConfig({ quota = 3, maxRequests = 10, windowSeconds = 60 } = {}) {
  return {
    version: 1,
    organizations: [
      {
        id: "agency-a",
        incarnationId: "11111111-1111-4111-8111-111111111111",
        name: "에이전시 A",
        monthlyQuota: quota,
        rateLimit: { maxRequests, windowSeconds },
        policy: {
          id: "agency-a-report",
          version: 3,
          name: "A사 보고서 정책",
          preset: "report",
          overrides: { "style-consistency": "error" },
          options: { maskQuotes: false },
          terms: [
            {
              id: "brand-spacing",
              term: "우리서비스",
              severity: "warning",
              message: "상표 표기 정책",
              suggestion: "우리 서비스",
            },
          ],
        },
      },
    ],
    tokens: [
      {
        id: "active-invite",
        organizationId: "agency-a",
        tokenHash: hashInviteToken(ACTIVE_TOKEN),
        enabled: true,
        expiresAt: "2030-01-01T00:00:00.000Z",
        scopes: ["tools:check", "tools:rules"],
      },
      {
        id: "disabled-invite",
        organizationId: "agency-a",
        tokenHash: hashInviteToken(DISABLED_TOKEN),
        enabled: false,
        expiresAt: "2030-01-01T00:00:00.000Z",
        scopes: ["tools:*"],
      },
      {
        id: "expired-invite",
        organizationId: "agency-a",
        tokenHash: hashInviteToken(EXPIRED_TOKEN),
        enabled: true,
        expiresAt: "2020-01-01T00:00:00.000Z",
        scopes: ["tools:*"],
      },
    ],
  };
}

function createClock(initial = "2026-09-02T00:00:00.000Z") {
  let current = new Date(initial);
  return {
    now: () => new Date(current),
    set(value) {
      current = new Date(value);
    },
  };
}

function assertStoreError(code) {
  return (error) => error instanceof PilotStoreError && error.code === code;
}

async function makeTempDirectory(t) {
  const directory = await mkdtemp(join(tmpdir(), "kostsen-pilot-store-"));
  t.after(async () => rm(directory, { recursive: true, force: true }));
  return directory;
}

test("설정은 SHA-256 토큰 해시만 허용하고 파일에서 불러온다", async (t) => {
  const directory = await makeTempDirectory(t);
  const path = join(directory, "pilot.json");
  await writeFile(path, JSON.stringify(makeConfig()), "utf8");

  const config = await loadPilotConfig(path);
  assert.equal(config.tokens[0].tokenHash, hashInviteToken(ACTIVE_TOKEN));
  assert.equal(Object.isFrozen(config), true);
  assert.equal(config.organizations[0].policy.terms[0].term, "우리서비스");

  const withPlaintext = makeConfig();
  withPlaintext.tokens[0].token = ACTIVE_TOKEN;
  assert.throws(() => normalizePilotConfig(withPlaintext), PilotConfigError);

  const withTooManyTerms = makeConfig();
  withTooManyTerms.organizations[0].policy.terms = Array.from({ length: 101 }, (_, index) => ({
    id: `term-${index}`,
    term: `용어${index}`,
    severity: "warning",
    message: "팀 용어 정책",
  }));
  assert.throws(() => normalizePilotConfig(withTooManyTerms), PilotConfigError);
});

test("인증된 principal에서만 조직 정책을 읽고, 만료·비활성 토큰은 거절한다", () => {
  const clock = createClock();
  const store = createPilotStore(makeConfig(), { now: clock.now });
  const principal = store.authenticate(`Bearer ${ACTIVE_TOKEN}`);

  assert.deepEqual(store.getPolicy(principal), {
    id: "agency-a-report",
    version: 3,
    name: "A사 보고서 정책",
    preset: "report",
    overrides: { "style-consistency": "error" },
    options: { maskQuotes: false, ignoreCodeBlocks: false, allowInlineDisables: false },
    terms: [
      {
        id: "brand-spacing",
        term: "우리서비스",
        severity: "warning",
        message: "상표 표기 정책",
        suggestion: "우리 서비스",
      },
    ],
  });
  assert.throws(() => store.getPolicy({ ...principal }), assertStoreError("UNAUTHORIZED"));
  assert.throws(() => store.authenticate("Bearer not-a-real-token"), assertStoreError("UNAUTHORIZED"));
  assert.throws(() => store.authenticate(`Bearer ${DISABLED_TOKEN}`), assertStoreError("TOKEN_DISABLED"));
  assert.throws(() => store.authenticate(`Bearer ${EXPIRED_TOKEN}`), assertStoreError("TOKEN_EXPIRED"));
});

test("조직별 요청률 제한은 메모리에서 윈도우가 지나면 해제된다", () => {
  const clock = createClock();
  const store = createPilotStore(makeConfig({ maxRequests: 2, windowSeconds: 60 }), { now: clock.now });
  const principal = store.authenticate(`Bearer ${ACTIVE_TOKEN}`);

  assert.equal(store.checkRateLimit(principal).remaining, 1);
  assert.equal(store.checkRateLimit(principal).remaining, 0);
  assert.throws(() => store.checkRateLimit(principal), assertStoreError("RATE_LIMITED"));

  clock.set("2026-09-02T00:01:00.001Z");
  assert.equal(store.checkRateLimit(principal).remaining, 1);
});

test("예약·커밋은 조직 월 한도를 지키고 같은 멱등성 키를 중복 청구하지 않는다", () => {
  const clock = createClock();
  const store = createPilotStore(makeConfig({ quota: 1 }), { now: clock.now });
  const principal = store.authenticate(`Bearer ${ACTIVE_TOKEN}`);
  const idempotencyKeyHash = idempotencyHash("request-1");

  const reservation = store.reserveUsage(principal, { toolName: "kostsen_check", idempotencyKeyHash });
  const committed = store.commitUsage(reservation, {
    toolName: "kostsen_check",
    inputLength: 32,
    durationMs: 4,
    policyId: "agency-a-report",
    policyVersion: 3,
    findingCounts: { error: 1, warning: 1, info: 0 },
  });
  assert.equal(committed.replayed, false);
  assert.equal(store.getUsageSummary(principal).committed, 1);

  const replay = store.reserveUsage(principal, { toolName: "kostsen_check", idempotencyKeyHash });
  assert.equal(replay.replayed, true);
  assert.equal(store.commitUsage(replay, { inputLength: 32 }).replayed, true);
  assert.equal(store.getUsageSummary(principal).committed, 1);

  assert.throws(
    () => store.reserveUsage(principal, { toolName: "kostsen_check", idempotencyKeyHash: idempotencyHash("request-2") }),
    assertStoreError("QUOTA_EXCEEDED"),
  );

  clock.set("2026-10-01T00:00:00.000Z");
  const nextMonthReservation = store.reserveUsage(principal, {
    toolName: "kostsen_check",
    idempotencyKeyHash: idempotencyHash("october-request"),
  });
  assert.equal(nextMonthReservation.billingMonth, "2026-10");
  assert.deepEqual(store.releaseUsage(nextMonthReservation), { released: true });
});

test("멱등성 hash는 같은 키라도 도구·문서·짧은 재시도 창을 함께 묶는다", () => {
  const clock = createClock();
  const store = createPilotStore(makeConfig({ quota: 1 }), { now: clock.now });
  const principal = store.authenticate(`Bearer ${ACTIVE_TOKEN}`);

  const firstHash = store.createUsageIdempotencyKeyHash(principal, {
    toolName: "kostsen_check",
    idempotencyKey: "stable-retry-key",
    text: "첫 문서",
  });
  const sameHash = store.createUsageIdempotencyKeyHash(principal, {
    toolName: "kostsen_check",
    idempotencyKey: "stable-retry-key",
    text: "첫 문서",
  });
  const changedTextHash = store.createUsageIdempotencyKeyHash(principal, {
    toolName: "kostsen_check",
    idempotencyKey: "stable-retry-key",
    text: "다른 문서",
  });
  assert.equal(firstHash, sameHash);
  assert.notEqual(firstHash, changedTextHash);
  assert.match(firstHash, /^[a-f0-9]{64}$/);

  const reservation = store.reserveUsage(principal, {
    toolName: "kostsen_check",
    idempotencyKeyHash: firstHash,
  });
  store.commitUsage(reservation, { inputLength: 3 });
  assert.throws(
    () => store.reserveUsage(principal, { toolName: "kostsen_check", idempotencyKeyHash: changedTextHash }),
    assertStoreError("QUOTA_EXCEEDED"),
  );

  clock.set("2026-09-02T00:06:00.000Z");
  const afterWindowHash = store.createUsageIdempotencyKeyHash(principal, {
    toolName: "kostsen_check",
    idempotencyKey: "stable-retry-key",
    text: "첫 문서",
  });
  assert.notEqual(firstHash, afterWindowHash);
});

test("권한 없는 도구와 원문을 담은 사용량 메타데이터를 거절하며 예약은 해제할 수 있다", () => {
  const clock = createClock();
  const store = createPilotStore(makeConfig(), { now: clock.now });
  const principal = store.authenticate(`Bearer ${ACTIVE_TOKEN}`);

  assert.throws(
    () => store.reserveUsage(principal, { toolName: "kostsen_fix", idempotencyKeyHash: idempotencyHash("fix-1") }),
    assertStoreError("SCOPE_FORBIDDEN"),
  );

  const reservation = store.reserveUsage(principal, {
    toolName: "kostsen_check",
    idempotencyKeyHash: idempotencyHash("check-1"),
  });
  assert.throws(
    () => store.commitUsage(reservation, { text: "고객 문서 원문은 절대 로그에 남지 않는다." }),
    assertStoreError("INVALID_USAGE_METADATA"),
  );
  assert.throws(
    () => store.commitUsage(reservation, { policyId: "other-policy" }),
    assertStoreError("INVALID_USAGE_METADATA"),
  );
  assert.deepEqual(store.releaseUsage(reservation), { released: true });
  assert.equal(store.getUsageSummary(principal).remaining, 3);
});

test("append/fsync 상태가 불명확해지면 예약을 풀지 않고 이후 사용량을 fail closed한다", async (t) => {
  const directory = await makeTempDirectory(t);
  const stateDirectory = join(directory, "state");
  const usageLogPath = join(stateDirectory, "usage.ndjson");
  const store = createPilotStore(makeConfig(), { usageLogPath });
  const principal = store.authenticate(`Bearer ${ACTIVE_TOKEN}`);
  const reservation = store.reserveUsage(principal, {
    toolName: "kostsen_check",
    idempotencyKeyHash: idempotencyHash("uncertain-append"),
  });

  // 저장소 기동 뒤 mount가 사라지거나 잘못 바뀐 상황을, 권한 우회 가능한
  // root 테스트 환경에서도 재현한다.
  await rm(usageLogPath);
  await rm(stateDirectory, { recursive: true, force: true });
  await writeFile(stateDirectory, "not a directory", "utf8");

  assert.throws(
    () => store.commitUsage(reservation, { inputLength: 4 }),
    assertStoreError("USAGE_LOG_UNAVAILABLE"),
  );
  assert.deepEqual(store.releaseUsage(reservation), { released: false, uncertain: true });
  assert.throws(
    () => store.reserveUsage(principal, {
      toolName: "kostsen_check",
      idempotencyKeyHash: idempotencyHash("after-uncertain-append"),
    }),
    assertStoreError("USAGE_LOG_UNAVAILABLE"),
  );
});

test("NDJSON 사용량 로그는 원문 없이 기록되고 새 프로세스에서도 월 한도를 복원한다", async (t) => {
  const directory = await makeTempDirectory(t);
  const usageLogPath = join(directory, "state", "usage.ndjson");
  const clock = createClock();
  const config = makeConfig({ quota: 1 });
  const firstStore = createPilotStore(config, { now: clock.now, usageLogPath });
  const firstPrincipal = firstStore.authenticate(`Bearer ${ACTIVE_TOKEN}`);
  const reservation = firstStore.reserveUsage(firstPrincipal, {
    toolName: "kostsen_check",
    idempotencyKeyHash: idempotencyHash("persisted-request"),
  });
  firstStore.commitUsage(reservation, {
    toolName: "kostsen_check",
    inputLength: 41,
    durationMs: 8,
    policyId: "agency-a-report",
    policyVersion: 3,
    findingCounts: { error: 2, warning: 1, info: 0 },
  });

  const log = await readFile(usageLogPath, "utf8");
  const event = JSON.parse(log.trim());
  assert.deepEqual(Object.keys(event).sort(), [
    "billingMonth",
    "durationMs",
    "eventId",
    "eventType",
    "eventVersion",
    "findingCounts",
    "fixedCount",
    "idempotencyKeyHash",
    "inputLength",
    "occurredAt",
    "organizationId",
    "organizationIncarnationId",
    "policyId",
    "policyVersion",
    "remainingIssueCount",
    "tokenId",
    "toolName",
  ]);
  assert.equal(log.includes("고객 문서 원문"), false);
  assert.equal(Object.hasOwn(event, "text"), false);

  const secondStore = createPilotStore(config, { now: clock.now, usageLogPath });
  const secondPrincipal = secondStore.authenticate(`Bearer ${ACTIVE_TOKEN}`);
  assert.equal(secondStore.getUsageSummary(secondPrincipal).committed, 1);
  assert.throws(
    () => secondStore.reserveUsage(secondPrincipal, {
      toolName: "kostsen_check",
      idempotencyKeyHash: idempotencyHash("new-request"),
    }),
    assertStoreError("QUOTA_EXCEEDED"),
  );
});

test("새 조직 incarnation은 같은 display ID의 과거 quota event를 상속하지 않는다", async (t) => {
  const directory = await makeTempDirectory(t);
  const usageLogPath = join(directory, "usage.ndjson");
  const clock = createClock();
  const previousConfig = makeConfig({ quota: 1 });
  const previousStore = createPilotStore(previousConfig, { now: clock.now, usageLogPath });
  const previousPrincipal = previousStore.authenticate(`Bearer ${ACTIVE_TOKEN}`);
  const reservation = previousStore.reserveUsage(previousPrincipal, {
    toolName: "kostsen_check",
    idempotencyKeyHash: idempotencyHash("old-tenant-call"),
  });
  previousStore.commitUsage(reservation, { inputLength: 10 });

  const replacementConfig = makeConfig({ quota: 1 });
  replacementConfig.organizations[0].incarnationId = "33333333-3333-4333-8333-333333333333";
  replacementConfig.organizations[0].policy.id = "agency-a-replacement";
  const replacementStore = createPilotStore(replacementConfig, { now: clock.now, usageLogPath });
  const replacementPrincipal = replacementStore.authenticate(`Bearer ${ACTIVE_TOKEN}`);

  assert.equal(replacementStore.getUsageSummary(replacementPrincipal).committed, 0);
  assert.doesNotThrow(() => replacementStore.reserveUsage(replacementPrincipal, {
    toolName: "kostsen_check",
    idempotencyKeyHash: idempotencyHash("new-tenant-call"),
  }));
});
