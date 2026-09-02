import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, writeSync } from "node:fs";
import { dirname } from "node:path";
import {
  hashInviteToken,
  isQuotaMonth,
  isSha256Hash,
  normalizePilotConfig,
} from "./pilot-config.js";

export { loadPilotConfig } from "./pilot-config.js";

const TOOL_SCOPES = Object.freeze({
  kostsen_check: "tools:check",
  kostsen_fix: "tools:fix",
  kostsen_rules: "tools:rules",
});
// organization incarnation을 usage identity에 포함한 첫 형식이다. 이전 prototype
// JSONL은 tenant를 안전하게 귀속할 수 없으므로 파일럿 시작 전 archive/reset한다.
const USAGE_EVENT_VERSION = 2;
const RESERVATION_TTL_MS = 5 * 60 * 1_000;
// 재시도 보호는 짧은 창으로 한정한다. 월 내내 같은 키를 재사용해 quota를
// 우회하는 것을 막으면서 네트워크 재시도는 중복 차감하지 않는다.
const IDEMPOTENCY_WINDOW_MS = 5 * 60 * 1_000;

export class PilotStoreError extends Error {
  constructor(code, message, { statusCode = 500, retryAfterSeconds, cause } = {}) {
    super(message, cause ? { cause } : undefined);
    this.name = "PilotStoreError";
    this.code = code;
    this.statusCode = statusCode;
    if (retryAfterSeconds !== undefined) this.retryAfterSeconds = retryAfterSeconds;
  }
}

/**
 * Create the deliberately small storage layer for an invite-only hosted pilot.
 * `now` may be a clock function, Date-compatible value, or omitted for wall clock time.
 */
export function createPilotStore(rawConfig, {
  usageLogPath,
  now,
  reservationTtlMs = RESERVATION_TTL_MS,
} = {}) {
  const config = normalizePilotConfig(rawConfig);
  const clock = createClock(now);
  if (!Number.isSafeInteger(reservationTtlMs) || reservationTtlMs <= 0) {
    throw new RangeError("reservationTtlMs는 0보다 큰 안전한 정수여야 합니다.");
  }
  if (usageLogPath !== undefined && (typeof usageLogPath !== "string" || usageLogPath.length === 0)) {
    throw new TypeError("usageLogPath는 비어 있지 않은 문자열이어야 합니다.");
  }
  if (usageLogPath) assertUsageLogWritable(usageLogPath);

  const organizationsById = new Map(config.organizations.map((organization) => [organization.id, organization]));
  const tokensById = new Map(config.tokens.map((token) => [token.id, token]));
  const tokensByHash = new Map(config.tokens.map((token) => [token.tokenHash, token]));
  const principalTokens = new WeakMap();
  // Reservation identity is held weakly so a completed/released request cannot
  // accumulate forever. Only active reservations need a strong reference for
  // idempotency and TTL expiry, via activeByIdempotency below.
  const reservationReferences = new WeakMap();
  const activeByIdempotency = new Map();
  const committedByIdempotency = new Map();
  const committedByOrganizationMonth = new Map();
  const reservedByOrganizationMonth = new Map();
  const rateWindows = new Map();
  let usageLogHealthy = true;

  function currentDate() {
    return clock();
  }

  for (const event of readUsageEvents(usageLogPath)) {
    const organization = organizationsById.get(event.organizationId);
    // 퇴역 tenant의 event는 audit log에는 남기되, 같은 display id를 쓴 새 tenant의
    // 이번 달 quota나 replay 상태에는 절대 섞지 않는다.
    if (!organization || organization.incarnationId !== event.organizationIncarnationId) continue;
    const idempotencyKey = usageIdempotencyKey(event.organizationIncarnationId, event.billingMonth, event.toolName, event.idempotencyKeyHash);
    if (committedByIdempotency.has(idempotencyKey)) {
      throw new PilotStoreError("USAGE_LOG_INVALID", "사용량 로그에 중복된 멱등성 키가 있습니다.");
    }
    committedByIdempotency.set(idempotencyKey, event);
    increment(committedByOrganizationMonth, organizationMonthKey(event.organizationIncarnationId, event.billingMonth));
  }

  function authenticate(authorizationHeader) {
    const plaintextToken = parseBearerToken(authorizationHeader);
    const tokenHash = hashInviteToken(plaintextToken);
    const token = tokensByHash.get(tokenHash);
    if (!token || !hashesEqual(token.tokenHash, tokenHash)) {
      throw unauthorized("인증 토큰이 올바르지 않습니다.");
    }
    assertTokenActive(token, currentDate());

    const principal = deepFreeze({
      tokenId: token.id,
      organizationId: token.organizationId,
      organizationIncarnationId: organizationsById.get(token.organizationId).incarnationId,
      scopes: [...token.scopes],
      expiresAt: token.expiresAt,
    });
    principalTokens.set(principal, token.id);
    return principal;
  }

  function getPolicy(principal) {
    const { organization } = assertPrincipal(principal);
    return organization.policy;
  }

  function checkRateLimit(principal) {
    const { organization } = assertPrincipal(principal);
    const nowDate = currentDate();
    const nowMs = nowDate.getTime();
    const { maxRequests, windowSeconds } = organization.rateLimit;
    const key = organization.incarnationId;
    const cutoff = nowMs - windowSeconds * 1_000;
    const timestamps = rateWindows.get(key) ?? [];
    while (timestamps.length > 0 && timestamps[0] <= cutoff) timestamps.shift();

    if (timestamps.length >= maxRequests) {
      const retryAfterSeconds = Math.max(1, Math.ceil((timestamps[0] + windowSeconds * 1_000 - nowMs) / 1_000));
      rateWindows.set(key, timestamps);
      throw new PilotStoreError(
        "RATE_LIMITED",
        "조직의 요청률 한도를 초과했습니다.",
        { statusCode: 429, retryAfterSeconds },
      );
    }

    timestamps.push(nowMs);
    rateWindows.set(key, timestamps);
    return deepFreeze({
      allowed: true,
      limit: maxRequests,
      remaining: maxRequests - timestamps.length,
      resetAt: new Date(timestamps[0] + windowSeconds * 1_000).toISOString(),
    });
  }

  function reserveUsage(principal, input) {
    assertUsageLogHealthy();
    const { token, organization } = assertPrincipal(principal);
    const { toolName, idempotencyKeyHash } = normalizeReservationInput(input);
    assertToolScope(principal, toolName);

    const nowDate = currentDate();
    const nowMs = nowDate.getTime();
    expireReservations(nowMs);
    const billingMonth = quotaMonth(nowDate);
    const idempotencyKey = usageIdempotencyKey(organization.incarnationId, billingMonth, toolName, idempotencyKeyHash);
    const committedEvent = committedByIdempotency.get(idempotencyKey);
    if (committedEvent) return createReplayReservation(committedEvent);

    const activeRecord = activeByIdempotency.get(idempotencyKey);
    if (activeRecord) return activeRecord.reservation;

    const usageKey = organizationMonthKey(organization.incarnationId, billingMonth);
    const committed = committedByOrganizationMonth.get(usageKey) ?? 0;
    const reserved = reservedByOrganizationMonth.get(usageKey) ?? 0;
    if (committed + reserved >= organization.monthlyQuota) {
      throw new PilotStoreError(
        "QUOTA_EXCEEDED",
        "조직의 이번 달 사용량 한도를 초과했습니다.",
        { statusCode: 429, retryAfterSeconds: secondsUntilNextMonth(nowDate) },
      );
    }

    const reservation = deepFreeze({
      id: randomUUID(),
      organizationId: organization.id,
      organizationIncarnationId: organization.incarnationId,
      tokenId: token.id,
      policyId: organization.policy.id,
      policyVersion: organization.policy.version,
      billingMonth,
      toolName,
      idempotencyKeyHash,
      replayed: false,
    });
    const record = {
      reservation,
      idempotencyKey,
      usageKey,
      reservedAtMs: nowMs,
      state: "reserved",
    };
    reservationReferences.set(reservation, record);
    activeByIdempotency.set(idempotencyKey, record);
    increment(reservedByOrganizationMonth, usageKey);
    return reservation;
  }

  /**
   * `Idempotency-Key`의 원문이나 문서를 usage log에 남기지 않고, token별 HMAC으로
   * 도구·입력·5분 창을 함께 묶는다. 같은 key로 다른 문서를 보내면 다른 hash가 되어
   * 별도 quota를 소비한다.
   */
  function createUsageIdempotencyKeyHash(principal, input) {
    const { token, organization } = assertPrincipal(principal);
    const { toolName, idempotencyKey, text } = normalizeIdempotencyInput(input);
    const window = Math.floor(currentDate().getTime() / IDEMPOTENCY_WINDOW_MS);
    return createHmac("sha256", Buffer.from(token.tokenHash, "hex"))
      .update(toolName, "utf8")
      .update("\u0000", "utf8")
      .update(organization.incarnationId, "utf8")
      .update("\u0000", "utf8")
      .update(organization.policy.id, "utf8")
      .update("\u0000", "utf8")
      .update(String(organization.policy.version), "utf8")
      .update("\u0000", "utf8")
      .update(String(window), "utf8")
      .update("\u0000", "utf8")
      .update(idempotencyKey, "utf8")
      .update("\u0000", "utf8")
      .update(text, "utf8")
      .digest("hex");
  }

  function commitUsage(reservation, metadata) {
    const record = assertReservation(reservation);
    const normalizedMetadata = normalizeUsageMetadata(metadata, reservation);
    if (record.state === "replayed") {
      return deepFreeze({ event: record.event, replayed: true });
    }
    if (record.state === "committed") {
      return deepFreeze({ event: record.event, replayed: true });
    }
    if (record.state !== "reserved") {
      throw new PilotStoreError("RESERVATION_RELEASED", "해제되었거나 만료된 사용량 예약입니다.");
    }

    const event = deepFreeze({
      eventType: "usage",
      eventVersion: USAGE_EVENT_VERSION,
      eventId: randomUUID(),
      occurredAt: currentDate().toISOString(),
      organizationId: reservation.organizationId,
      organizationIncarnationId: reservation.organizationIncarnationId,
      tokenId: reservation.tokenId,
      policyId: reservation.policyId,
      policyVersion: reservation.policyVersion,
      billingMonth: reservation.billingMonth,
      toolName: reservation.toolName,
      idempotencyKeyHash: reservation.idempotencyKeyHash,
      ...normalizedMetadata,
    });

    try {
      appendUsageEvent(usageLogPath, event);
    } catch (error) {
      // write/fsync 오류 뒤에는 event가 완전히 기록됐는지 알 수 없다. 예약을
      // 해제하거나 다음 write를 허용하면 같은 idempotency event를 중복 기록할
      // 수 있으므로, 이 프로세스는 재조정 전까지 fail closed한다.
      record.state = "uncertain";
      usageLogHealthy = false;
      throw error;
    }
    record.state = "committed";
    record.event = event;
    activeByIdempotency.delete(record.idempotencyKey);
    decrement(reservedByOrganizationMonth, record.usageKey);
    increment(committedByOrganizationMonth, record.usageKey);
    committedByIdempotency.set(record.idempotencyKey, event);
    return deepFreeze({ event, replayed: false });
  }

  function releaseUsage(reservation) {
    const record = assertReservation(reservation);
    if (record.state === "replayed" || record.state === "committed") {
      return deepFreeze({ released: false, replayed: record.state === "replayed", committed: record.state === "committed" });
    }
    if (record.state === "uncertain") return deepFreeze({ released: false, uncertain: true });
    if (record.state !== "reserved") return deepFreeze({ released: false, expired: true });

    releaseRecord(record);
    return deepFreeze({ released: true });
  }

  function getUsageSummary(principal) {
    const { organization } = assertPrincipal(principal);
    const nowDate = currentDate();
    expireReservations(nowDate.getTime());
    const billingMonth = quotaMonth(nowDate);
    const usageKey = organizationMonthKey(organization.incarnationId, billingMonth);
    const committed = committedByOrganizationMonth.get(usageKey) ?? 0;
    const reserved = reservedByOrganizationMonth.get(usageKey) ?? 0;
    return deepFreeze({
      organizationId: organization.id,
      organizationIncarnationId: organization.incarnationId,
      billingMonth,
      quota: organization.monthlyQuota,
      committed,
      reserved,
      remaining: Math.max(0, organization.monthlyQuota - committed - reserved),
    });
  }

  return Object.freeze({
    authenticate,
    createUsageIdempotencyKeyHash,
    getPolicy,
    checkRateLimit,
    reserveUsage,
    commitUsage,
    releaseUsage,
    getUsageSummary,
  });

  function assertPrincipal(principal) {
    const tokenId = principalTokens.get(principal);
    if (!tokenId) throw unauthorized("검증된 인증 주체가 필요합니다.");
    const token = tokensById.get(tokenId);
    if (
      !token
      || token.organizationId !== principal.organizationId
      || organizationsById.get(token.organizationId)?.incarnationId !== principal.organizationIncarnationId
    ) {
      throw unauthorized("인증 토큰이 올바르지 않습니다.");
    }
    assertTokenActive(token, currentDate());
    const organization = organizationsById.get(token.organizationId);
    if (!organization) throw unauthorized("인증 토큰의 조직을 찾을 수 없습니다.");
    return { token, organization };
  }

  function assertUsageLogHealthy() {
    if (!usageLogHealthy) {
      throw new PilotStoreError(
        "USAGE_LOG_UNAVAILABLE",
        "사용량 로그의 이전 기록 상태를 확인할 때까지 요청을 처리할 수 없습니다.",
        { statusCode: 503 },
      );
    }
  }

  function assertReservation(reservation) {
    const record = reservationReferences.get(reservation);
    if (!record) {
      throw new PilotStoreError("INVALID_RESERVATION", "이 저장소에서 만든 사용량 예약이 필요합니다.");
    }
    return record;
  }

  function createReplayReservation(event) {
    const reservation = deepFreeze({
      id: randomUUID(),
      organizationId: event.organizationId,
      organizationIncarnationId: event.organizationIncarnationId,
      tokenId: event.tokenId,
      policyId: event.policyId,
      policyVersion: event.policyVersion,
      billingMonth: event.billingMonth,
      toolName: event.toolName,
      idempotencyKeyHash: event.idempotencyKeyHash,
      replayed: true,
    });
    reservationReferences.set(reservation, { state: "replayed", event });
    return reservation;
  }

  function expireReservations(nowMs) {
    // Copy first because releaseRecord removes the active idempotency entry.
    for (const record of [...activeByIdempotency.values()]) {
      if (record.state === "reserved" && nowMs - record.reservedAtMs >= reservationTtlMs) {
        releaseRecord(record);
      }
    }
  }

  function releaseRecord(record) {
    record.state = "released";
    activeByIdempotency.delete(record.idempotencyKey);
    decrement(reservedByOrganizationMonth, record.usageKey);
  }
}

function parseBearerToken(authorizationHeader) {
  if (typeof authorizationHeader !== "string" || authorizationHeader.length === 0 || authorizationHeader.length > 4_096) {
    throw unauthorized("Bearer 인증 토큰이 필요합니다.");
  }
  const match = /^Bearer\s+([^\s]+)$/i.exec(authorizationHeader);
  if (!match) throw unauthorized("Bearer 인증 토큰이 필요합니다.");
  return match[1];
}

function assertTokenActive(token, nowDate) {
  if (!token.enabled) {
    throw new PilotStoreError("TOKEN_DISABLED", "이 초대 토큰은 비활성화되었습니다.", { statusCode: 401 });
  }
  if (new Date(token.expiresAt).getTime() <= nowDate.getTime()) {
    throw new PilotStoreError("TOKEN_EXPIRED", "이 초대 토큰은 만료되었습니다.", { statusCode: 401 });
  }
}

function assertToolScope(principal, toolName) {
  const requiredScope = TOOL_SCOPES[toolName];
  if (!requiredScope) {
    throw new PilotStoreError("INVALID_TOOL", "사용량 예약을 지원하지 않는 도구입니다.", { statusCode: 400 });
  }
  if (!principal.scopes.includes("tools:*") && !principal.scopes.includes(requiredScope)) {
    throw new PilotStoreError("SCOPE_FORBIDDEN", "이 초대 토큰에는 해당 도구 권한이 없습니다.", { statusCode: 403 });
  }
}

function normalizeReservationInput(input) {
  if (!isPlainObject(input)) {
    throw new PilotStoreError("INVALID_USAGE_REQUEST", "사용량 예약 정보는 객체여야 합니다.", { statusCode: 400 });
  }
  const { toolName, idempotencyKeyHash } = input;
  if (typeof toolName !== "string" || !Object.hasOwn(TOOL_SCOPES, toolName)) {
    throw new PilotStoreError("INVALID_TOOL", "지원하지 않는 도구입니다.", { statusCode: 400 });
  }
  if (!isSha256Hash(idempotencyKeyHash)) {
    throw new PilotStoreError(
      "INVALID_IDEMPOTENCY_KEY",
      "idempotencyKeyHash는 SHA-256 해시여야 합니다.",
      { statusCode: 400 },
    );
  }
  return { toolName, idempotencyKeyHash: idempotencyKeyHash.toLowerCase() };
}

function normalizeIdempotencyInput(input) {
  if (!isPlainObject(input)) {
    throw new PilotStoreError("INVALID_IDEMPOTENCY_KEY", "멱등성 입력은 객체여야 합니다.", { statusCode: 400 });
  }
  const { toolName, idempotencyKey, text } = input;
  if (typeof toolName !== "string" || !Object.hasOwn(TOOL_SCOPES, toolName)) {
    throw new PilotStoreError("INVALID_TOOL", "지원하지 않는 도구입니다.", { statusCode: 400 });
  }
  if (typeof idempotencyKey !== "string" || idempotencyKey.length === 0 || idempotencyKey.length > 512) {
    throw new PilotStoreError("INVALID_IDEMPOTENCY_KEY", "멱등성 키가 올바르지 않습니다.", { statusCode: 400 });
  }
  if (typeof text !== "string" || text.length > 10_000) {
    throw new PilotStoreError("INVALID_IDEMPOTENCY_KEY", "멱등성 입력 텍스트가 올바르지 않습니다.", { statusCode: 400 });
  }
  return { toolName, idempotencyKey, text };
}

function normalizeUsageMetadata(input = {}, reservation) {
  if (!isPlainObject(input)) {
    throw new PilotStoreError("INVALID_USAGE_METADATA", "사용량 메타데이터는 객체여야 합니다.", { statusCode: 400 });
  }
  const allowed = new Set([
    "toolName",
    "inputLength",
    "durationMs",
    "policyId",
    "policyVersion",
    "findingCounts",
    "fixedCount",
    "remainingIssueCount",
  ]);
  for (const key of Object.keys(input)) {
    if (!allowed.has(key)) {
      throw new PilotStoreError(
        "INVALID_USAGE_METADATA",
        "사용량 로그에는 허용된 비식별 메타데이터만 기록할 수 있습니다.",
        { statusCode: 400 },
      );
    }
  }
  if (reservation) {
    if (input.toolName !== undefined && input.toolName !== reservation.toolName) {
      throw new PilotStoreError("INVALID_USAGE_METADATA", "사용량 메타데이터의 toolName이 예약과 다릅니다.", { statusCode: 400 });
    }
    if (input.policyId !== undefined && input.policyId !== reservation.policyId) {
      throw new PilotStoreError("INVALID_USAGE_METADATA", "사용량 메타데이터의 policyId가 예약과 다릅니다.", { statusCode: 400 });
    }
    if (input.policyVersion !== undefined && input.policyVersion !== reservation.policyVersion) {
      throw new PilotStoreError("INVALID_USAGE_METADATA", "사용량 메타데이터의 policyVersion이 예약과 다릅니다.", { statusCode: 400 });
    }
  }
  return {
    inputLength: normalizeMetadataInteger(input.inputLength ?? 0, "inputLength"),
    durationMs: normalizeMetadataInteger(input.durationMs ?? 0, "durationMs"),
    findingCounts: normalizeFindingCounts(input.findingCounts),
    fixedCount: normalizeMetadataInteger(input.fixedCount ?? 0, "fixedCount"),
    remainingIssueCount: normalizeMetadataInteger(input.remainingIssueCount ?? 0, "remainingIssueCount"),
  };
}

function normalizeFindingCounts(input) {
  if (input === undefined) return { error: 0, warning: 0, info: 0 };
  if (!isPlainObject(input)) {
    throw new PilotStoreError("INVALID_USAGE_METADATA", "findingCounts는 객체여야 합니다.", { statusCode: 400 });
  }
  const allowed = new Set(["error", "warning", "info"]);
  for (const key of Object.keys(input)) {
    if (!allowed.has(key)) {
      throw new PilotStoreError("INVALID_USAGE_METADATA", "findingCounts에는 error/warning/info만 기록할 수 있습니다.", { statusCode: 400 });
    }
  }
  return {
    error: normalizeMetadataInteger(input.error ?? 0, "findingCounts.error"),
    warning: normalizeMetadataInteger(input.warning ?? 0, "findingCounts.warning"),
    info: normalizeMetadataInteger(input.info ?? 0, "findingCounts.info"),
  };
}

function normalizeMetadataInteger(value, name) {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new PilotStoreError("INVALID_USAGE_METADATA", `${name}는 0 이상의 안전한 정수여야 합니다.`, { statusCode: 400 });
  }
  return value;
}

function readUsageEvents(path) {
  if (!path || !existsSync(path)) return [];
  let source;
  try {
    source = readFileSync(path, "utf8");
  } catch (cause) {
    throw new PilotStoreError("USAGE_LOG_UNAVAILABLE", "사용량 로그를 읽을 수 없습니다.", { cause });
  }
  const events = [];
  for (const [index, line] of source.split(/\r?\n/).entries()) {
    if (!line.trim()) continue;
    if (line.length > 16_384) {
      throw new PilotStoreError("USAGE_LOG_INVALID", `사용량 로그 ${index + 1}번째 줄이 너무 큽니다.`);
    }
    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch (cause) {
      throw new PilotStoreError("USAGE_LOG_INVALID", `사용량 로그 ${index + 1}번째 줄이 JSON이 아닙니다.`, { cause });
    }
    events.push(normalizePersistedUsageEvent(parsed, index + 1));
  }
  return events;
}

function normalizePersistedUsageEvent(input, lineNumber) {
  if (!isPlainObject(input)) {
    throw new PilotStoreError("USAGE_LOG_INVALID", `사용량 로그 ${lineNumber}번째 줄은 객체여야 합니다.`);
  }
  const requiredKeys = [
    "eventType",
    "eventVersion",
    "eventId",
    "occurredAt",
    "organizationId",
    "organizationIncarnationId",
    "tokenId",
    "policyId",
    "policyVersion",
    "billingMonth",
    "toolName",
    "idempotencyKeyHash",
    "inputLength",
    "durationMs",
    "findingCounts",
    "fixedCount",
    "remainingIssueCount",
  ];
  if (Object.keys(input).length !== requiredKeys.length || requiredKeys.some((key) => !Object.hasOwn(input, key))) {
    throw new PilotStoreError("USAGE_LOG_INVALID", `사용량 로그 ${lineNumber}번째 줄에 허용되지 않은 데이터가 있습니다.`);
  }
  if (input.eventType !== "usage" || input.eventVersion !== USAGE_EVENT_VERSION) {
    throw new PilotStoreError("USAGE_LOG_INVALID", `사용량 로그 ${lineNumber}번째 줄의 이벤트 형식이 다릅니다.`);
  }
  if (typeof input.eventId !== "string" || !isUuid(input.eventId)) {
    throw new PilotStoreError("USAGE_LOG_INVALID", `사용량 로그 ${lineNumber}번째 줄의 eventId가 올바르지 않습니다.`);
  }
  const occurredAt = parsePersistedTimestamp(input.occurredAt, lineNumber);
  if (
    !isIdentifier(input.organizationId)
    || !isUuid(input.organizationIncarnationId)
    || !isIdentifier(input.tokenId)
    || !isIdentifier(input.policyId)
  ) {
    throw new PilotStoreError("USAGE_LOG_INVALID", `사용량 로그 ${lineNumber}번째 줄의 식별자가 올바르지 않습니다.`);
  }
  if (!(typeof input.policyVersion === "string" || (Number.isSafeInteger(input.policyVersion) && input.policyVersion >= 0))) {
    throw new PilotStoreError("USAGE_LOG_INVALID", `사용량 로그 ${lineNumber}번째 줄의 정책 버전이 올바르지 않습니다.`);
  }
  if (!isQuotaMonth(input.billingMonth) || !Object.hasOwn(TOOL_SCOPES, input.toolName) || !isSha256Hash(input.idempotencyKeyHash)) {
    throw new PilotStoreError("USAGE_LOG_INVALID", `사용량 로그 ${lineNumber}번째 줄의 사용량 키가 올바르지 않습니다.`);
  }
  const metadata = normalizePersistedMetadata(input, lineNumber);
  return deepFreeze({
    eventType: "usage",
    eventVersion: USAGE_EVENT_VERSION,
    eventId: input.eventId.toLowerCase(),
    occurredAt,
    organizationId: input.organizationId,
    organizationIncarnationId: input.organizationIncarnationId.toLowerCase(),
    tokenId: input.tokenId,
    policyId: input.policyId,
    policyVersion: input.policyVersion,
    billingMonth: input.billingMonth,
    toolName: input.toolName,
    idempotencyKeyHash: input.idempotencyKeyHash.toLowerCase(),
    ...metadata,
  });
}

function normalizePersistedMetadata(event, lineNumber) {
  const metadata = {};
  for (const key of ["inputLength", "durationMs", "fixedCount", "remainingIssueCount"]) {
    if (!Number.isSafeInteger(event[key]) || event[key] < 0) {
      throw new PilotStoreError("USAGE_LOG_INVALID", `사용량 로그 ${lineNumber}번째 줄의 ${key}가 올바르지 않습니다.`);
    }
    metadata[key] = event[key];
  }
  if (!isPlainObject(event.findingCounts)) {
    throw new PilotStoreError("USAGE_LOG_INVALID", `사용량 로그 ${lineNumber}번째 줄의 findingCounts가 올바르지 않습니다.`);
  }
  const countKeys = ["error", "warning", "info"];
  if (Object.keys(event.findingCounts).length !== countKeys.length || countKeys.some((key) => !Object.hasOwn(event.findingCounts, key))) {
    throw new PilotStoreError("USAGE_LOG_INVALID", `사용량 로그 ${lineNumber}번째 줄의 findingCounts가 올바르지 않습니다.`);
  }
  metadata.findingCounts = {};
  for (const key of countKeys) {
    if (!Number.isSafeInteger(event.findingCounts[key]) || event.findingCounts[key] < 0) {
      throw new PilotStoreError("USAGE_LOG_INVALID", `사용량 로그 ${lineNumber}번째 줄의 findingCounts가 올바르지 않습니다.`);
    }
    metadata.findingCounts[key] = event.findingCounts[key];
  }
  return metadata;
}

function appendUsageEvent(path, event) {
  if (!path) return;
  try {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    const descriptor = openSync(path, "a", 0o600);
    try {
      writeAll(descriptor, `${JSON.stringify(event)}\n`);
      // 수동 과금 파일럿에서는 응답 전에 event bytes가 OS page cache를 넘어
      // 내려가도록 한다. 저장 실패는 성공 호출로 계산하지 않고 fail closed한다.
      fsyncSync(descriptor);
    } finally {
      closeSync(descriptor);
    }
  } catch (cause) {
    throw new PilotStoreError("USAGE_LOG_UNAVAILABLE", "사용량 로그를 기록할 수 없습니다.", { cause });
  }
}

function writeAll(descriptor, source) {
  const bytes = Buffer.from(source, "utf8");
  let offset = 0;
  while (offset < bytes.length) {
    const written = writeSync(descriptor, bytes, offset, bytes.length - offset, null);
    if (!Number.isSafeInteger(written) || written <= 0) {
      throw new Error("사용량 로그에 모든 bytes를 기록하지 못했습니다.");
    }
    offset += written;
  }
}

// The hosted server must fail before it listens when its persistent usage
// destination is unavailable. Opening in append mode both creates a new empty
// log securely and verifies the mount allows writes without adding an event.
export function assertUsageLogWritable(path) {
  if (typeof path !== "string" || path.length === 0) {
    throw new TypeError("usage log 경로는 비어 있지 않은 문자열이어야 합니다.");
  }
  try {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    const descriptor = openSync(path, "a", 0o600);
    closeSync(descriptor);
  } catch (cause) {
    throw new PilotStoreError("USAGE_LOG_UNAVAILABLE", "사용량 로그를 준비할 수 없습니다.", { cause });
  }
}

// Pilot limitation: in-memory rate limits and reservations require one application process.

function createClock(now) {
  if (now === undefined) return () => new Date();
  if (typeof now === "function") {
    return () => toDate(now());
  }
  return () => toDate(now);
}

function toDate(value) {
  const date = value instanceof Date ? new Date(value.getTime()) : new Date(value);
  if (Number.isNaN(date.getTime())) throw new RangeError("now은 유효한 Date 호환 값이어야 합니다.");
  return date;
}

function quotaMonth(date) {
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, "0")}`;
}

function secondsUntilNextMonth(date) {
  const nextMonth = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1));
  return Math.max(1, Math.ceil((nextMonth.getTime() - date.getTime()) / 1_000));
}

function organizationMonthKey(organizationIncarnationId, billingMonth) {
  return `${organizationIncarnationId}\u0000${billingMonth}`;
}

function usageIdempotencyKey(organizationIncarnationId, billingMonth, toolName, hash) {
  return `${organizationIncarnationId}\u0000${billingMonth}\u0000${toolName}\u0000${hash}`;
}

function increment(map, key) {
  map.set(key, (map.get(key) ?? 0) + 1);
}

function decrement(map, key) {
  const next = (map.get(key) ?? 0) - 1;
  if (next <= 0) map.delete(key);
  else map.set(key, next);
}

function hashesEqual(left, right) {
  const leftBuffer = Buffer.from(left, "hex");
  const rightBuffer = Buffer.from(right, "hex");
  return leftBuffer.length === rightBuffer.length && timingSafeEqual(leftBuffer, rightBuffer);
}

function unauthorized(message) {
  return new PilotStoreError("UNAUTHORIZED", message, { statusCode: 401 });
}

function parsePersistedTimestamp(value, lineNumber) {
  if (typeof value !== "string") {
    throw new PilotStoreError("USAGE_LOG_INVALID", `사용량 로그 ${lineNumber}번째 줄의 occurredAt이 올바르지 않습니다.`);
  }
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    throw new PilotStoreError("USAGE_LOG_INVALID", `사용량 로그 ${lineNumber}번째 줄의 occurredAt이 올바르지 않습니다.`);
  }
  return date.toISOString();
}

function isPlainObject(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function isIdentifier(value) {
  return typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value);
}

function isUuid(value) {
  return typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
}

function deepFreeze(value) {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}
