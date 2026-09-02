import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { allRules } from "../../../src/config.js";
import { PRESET_NAMES } from "../../../src/mcp-service.js";

const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SHA256_RE = /^[a-f0-9]{64}$/i;
const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
const VALID_SCOPES = new Set(["tools:check", "tools:fix", "tools:rules", "tools:*"]);
const VALID_SEVERITIES = new Set(["off", "error", "warning", "info"]);
const VALID_TERM_SEVERITIES = new Set(["error", "warning", "info"]);
const VALID_PRESETS = new Set(PRESET_NAMES);
const VALID_RULE_IDS = new Set(allRules.map((rule) => rule.id));
// 파일럿에서 팀 용어는 수동 관리 대상이다. 무제한 term 목록이 문서 길이와 곱해져
// 원격 검사 CPU·rules 응답을 증폭시키지 않도록 상한을 둔다.
export const MAX_TEAM_POLICY_TERMS = 100;

export class PilotConfigError extends Error {
  constructor(message, { cause } = {}) {
    super(message, cause ? { cause } : undefined);
    this.name = "PilotConfigError";
  }
}

/**
 * Hash an invite token at the process boundary. Callers must never put the
 * returned token's plaintext into the pilot configuration or a usage event.
 */
export function hashInviteToken(token) {
  if (typeof token !== "string" || token.length === 0 || token.length > 4096) {
    throw new TypeError("초대 토큰은 1~4,096자 문자열이어야 합니다.");
  }
  return createHash("sha256").update(token, "utf8").digest("hex");
}

/**
 * Read and validate an invite-only pilot configuration. The normalized result
 * is immutable so a request cannot change another organization's policy.
 */
export async function loadPilotConfig(path) {
  if (typeof path !== "string" || path.length === 0) {
    throw new PilotConfigError("파일럿 설정 경로가 필요합니다.");
  }

  let source;
  try {
    source = await readFile(path, "utf8");
  } catch (cause) {
    throw new PilotConfigError(`파일럿 설정을 읽을 수 없습니다: ${path}`, { cause });
  }

  let input;
  try {
    input = JSON.parse(source);
  } catch (cause) {
    throw new PilotConfigError("파일럿 설정이 유효한 JSON이 아닙니다.", { cause });
  }
  return normalizePilotConfig(input);
}

/**
 * This is exported for dependency injection in tests and local pilot setup.
 * The accepted schema deliberately has no plaintext token field.
 */
export function normalizePilotConfig(input) {
  const root = requireObject(input, "설정");
  assertAllowedKeys(root, "설정", ["version", "organizations", "tokens"]);

  if (root.version !== 1) {
    throw configError("설정.version은 현재 1이어야 합니다.");
  }
  if (!Array.isArray(root.organizations) || root.organizations.length === 0) {
    throw configError("설정.organizations에는 하나 이상의 조직이 필요합니다.");
  }
  if (!Array.isArray(root.tokens) || root.tokens.length === 0) {
    throw configError("설정.tokens에는 하나 이상의 초대 토큰이 필요합니다.");
  }

  const organizationIds = new Set();
  const organizationIncarnationIds = new Set();
  const organizations = root.organizations.map((organization, index) => {
    const normalized = normalizeOrganization(organization, `organizations[${index}]`);
    if (organizationIds.has(normalized.id)) {
      throw configError(`중복된 조직 ID: ${normalized.id}`);
    }
    if (organizationIncarnationIds.has(normalized.incarnationId)) {
      throw configError(`중복된 조직 incarnation ID: ${normalized.incarnationId}`);
    }
    organizationIds.add(normalized.id);
    organizationIncarnationIds.add(normalized.incarnationId);
    return normalized;
  });

  const tokenIds = new Set();
  const tokenHashes = new Set();
  const tokens = root.tokens.map((token, index) => {
    const normalized = normalizeToken(token, `tokens[${index}]`, organizationIds);
    if (tokenIds.has(normalized.id)) {
      throw configError(`중복된 토큰 ID: ${normalized.id}`);
    }
    if (tokenHashes.has(normalized.tokenHash)) {
      throw configError("같은 SHA-256 토큰 해시를 둘 이상의 초대 토큰에 사용할 수 없습니다.");
    }
    tokenIds.add(normalized.id);
    tokenHashes.add(normalized.tokenHash);
    return normalized;
  });

  return deepFreeze({ version: 1, organizations, tokens });
}

function normalizeOrganization(input, path) {
  const organization = requireObject(input, path);
  assertAllowedKeys(organization, path, ["id", "incarnationId", "name", "monthlyQuota", "rateLimit", "policy"]);

  return {
    id: normalizeId(organization.id, `${path}.id`),
    // 고객 display id가 나중에 재사용되어도 과거 tenant의 quota/audit event가
    // 섞이지 않도록, 새 계약마다 절대 재사용하지 않는 UUID를 둔다.
    incarnationId: normalizeUuid(organization.incarnationId, `${path}.incarnationId`),
    name: normalizeText(organization.name, `${path}.name`, { maxLength: 256 }),
    monthlyQuota: normalizeNonNegativeInteger(organization.monthlyQuota, `${path}.monthlyQuota`),
    rateLimit: normalizeRateLimit(organization.rateLimit, `${path}.rateLimit`),
    policy: normalizePolicy(organization.policy, `${path}.policy`),
  };
}

function normalizeRateLimit(input, path) {
  if (input === undefined) {
    return { maxRequests: 60, windowSeconds: 60 };
  }
  const rateLimit = requireObject(input, path);
  assertAllowedKeys(rateLimit, path, ["maxRequests", "windowSeconds"]);
  const maxRequests = normalizePositiveInteger(rateLimit.maxRequests, `${path}.maxRequests`);
  const windowSeconds = normalizePositiveInteger(rateLimit.windowSeconds, `${path}.windowSeconds`);
  if (windowSeconds > 86_400) {
    throw configError(`${path}.windowSeconds는 86,400초 이하여야 합니다.`);
  }
  return { maxRequests, windowSeconds };
}

function normalizePolicy(input, path) {
  const policy = requireObject(input, path);
  assertAllowedKeys(policy, path, ["id", "version", "name", "preset", "overrides", "options", "terms"]);

  const preset = normalizeText(policy.preset, `${path}.preset`, { maxLength: 64 });
  if (!VALID_PRESETS.has(preset)) {
    throw configError(`${path}.preset이 알려진 kostsen 프리셋이 아닙니다.`);
  }

  const termsInput = policy.terms === undefined ? [] : policy.terms;
  if (!Array.isArray(termsInput)) {
    throw configError(`${path}.terms는 배열이어야 합니다.`);
  }
  if (termsInput.length > MAX_TEAM_POLICY_TERMS) {
    throw configError(`${path}.terms는 최대 ${MAX_TEAM_POLICY_TERMS}개까지 허용됩니다.`);
  }
  const termIds = new Set();
  const termValues = new Set();
  const terms = termsInput.map((term, index) => {
    const normalized = normalizeTerm(term, `${path}.terms[${index}]`);
    if (termIds.has(normalized.id)) {
      throw configError(`중복된 팀 용어 ID: ${normalized.id}`);
    }
    if (termValues.has(normalized.term)) {
      throw configError("같은 팀 용어를 둘 이상의 정책 항목에 사용할 수 없습니다.");
    }
    termIds.add(normalized.id);
    termValues.add(normalized.term);
    return normalized;
  });

  return {
    id: normalizeId(policy.id, `${path}.id`),
    version: normalizePolicyVersion(policy.version, `${path}.version`),
    name: normalizeText(policy.name, `${path}.name`, { maxLength: 256 }),
    preset,
    overrides: normalizeOverrides(policy.overrides, `${path}.overrides`),
    options: normalizeOptions(policy.options, `${path}.options`),
    terms,
  };
}

function normalizePolicyVersion(value, path) {
  if (typeof value === "string") return normalizeText(value, path, { maxLength: 128 });
  if (Number.isSafeInteger(value) && value >= 0) return value;
  throw configError(`${path}은 0 이상의 정수 또는 비어 있지 않은 문자열이어야 합니다.`);
}

function normalizeOverrides(input, path) {
  if (input === undefined) return {};
  const overrides = requireObject(input, path);
  const normalized = {};
  for (const [ruleId, severity] of Object.entries(overrides)) {
    if (!VALID_RULE_IDS.has(ruleId)) {
      throw configError(`${path}.${ruleId}은 알려진 kostsen 규칙 ID가 아닙니다.`);
    }
    if (!VALID_SEVERITIES.has(severity)) {
      throw configError(`${path}.${ruleId}의 심각도는 off/error/warning/info 중 하나여야 합니다.`);
    }
    normalized[ruleId] = severity;
  }
  return normalized;
}

function normalizeOptions(input, path) {
  const options = input === undefined ? {} : requireObject(input, path);
  assertAllowedKeys(options, path, ["maskQuotes", "ignoreCodeBlocks", "allowInlineDisables"]);
  for (const key of ["maskQuotes", "ignoreCodeBlocks", "allowInlineDisables"]) {
    if (options[key] !== undefined && typeof options[key] !== "boolean") {
      throw configError(`${path}.${key}는 boolean이어야 합니다.`);
    }
  }

  // Hosted team policy is a quality gate, not a document-local preference.
  // These choices are set only by the server-side invite configuration; a
  // submitted document cannot hide a violation in a quote, code fence, or
  // kostsen-disable-* comment. Advisory policies may opt in explicitly.
  return {
    maskQuotes: options.maskQuotes ?? false,
    ignoreCodeBlocks: options.ignoreCodeBlocks ?? false,
    allowInlineDisables: options.allowInlineDisables ?? false,
  };
}

function normalizeTerm(input, path) {
  const term = requireObject(input, path);
  assertAllowedKeys(term, path, ["id", "term", "severity", "message", "suggestion"]);
  if (!VALID_TERM_SEVERITIES.has(term.severity)) {
    throw configError(`${path}.severity는 error/warning/info 중 하나여야 합니다.`);
  }
  const normalized = {
    id: normalizeId(term.id, `${path}.id`),
    term: normalizeText(term.term, `${path}.term`, { maxLength: 1_024 }),
    severity: term.severity,
    message: normalizeText(term.message, `${path}.message`, { maxLength: 2_048 }),
  };
  if (term.suggestion !== undefined) {
    normalized.suggestion = normalizeText(term.suggestion, `${path}.suggestion`, { maxLength: 2_048 });
  }
  return normalized;
}

function normalizeToken(input, path, organizationIds) {
  const token = requireObject(input, path);
  assertAllowedKeys(token, path, ["id", "organizationId", "tokenHash", "enabled", "expiresAt", "scopes"]);

  const organizationId = normalizeId(token.organizationId, `${path}.organizationId`);
  if (!organizationIds.has(organizationId)) {
    throw configError(`${path}.organizationId가 존재하는 조직을 가리켜야 합니다.`);
  }
  if (typeof token.tokenHash !== "string" || !SHA256_RE.test(token.tokenHash)) {
    throw configError(`${path}.tokenHash는 64자리 SHA-256 16진수여야 합니다.`);
  }
  if (typeof token.enabled !== "boolean") {
    throw configError(`${path}.enabled는 boolean이어야 합니다.`);
  }
  if (!Array.isArray(token.scopes) || token.scopes.length === 0) {
    throw configError(`${path}.scopes에는 하나 이상의 권한이 필요합니다.`);
  }

  const scopes = [];
  const scopeSet = new Set();
  for (const scope of token.scopes) {
    if (!VALID_SCOPES.has(scope)) {
      throw configError(`${path}.scopes에는 지원하지 않는 권한이 있습니다.`);
    }
    if (!scopeSet.has(scope)) {
      scopeSet.add(scope);
      scopes.push(scope);
    }
  }

  return {
    id: normalizeId(token.id, `${path}.id`),
    organizationId,
    tokenHash: token.tokenHash.toLowerCase(),
    enabled: token.enabled,
    expiresAt: normalizeTimestamp(token.expiresAt, `${path}.expiresAt`),
    scopes,
  };
}

function normalizeTimestamp(value, path) {
  if (typeof value !== "string" || value.length === 0 || value.length > 128) {
    throw configError(`${path}은 ISO 8601 시각 문자열이어야 합니다.`);
  }
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    throw configError(`${path}은 유효한 시각이어야 합니다.`);
  }
  return date.toISOString();
}

function normalizeId(value, path) {
  if (typeof value !== "string" || !ID_RE.test(value)) {
    throw configError(`${path}은 영숫자·점·밑줄·하이픈·콜론으로 된 ID여야 합니다.`);
  }
  return value;
}

function normalizeUuid(value, path) {
  if (typeof value !== "string" || !UUID_RE.test(value)) {
    throw configError(`${path}은 재사용하지 않는 UUID여야 합니다.`);
  }
  return value.toLowerCase();
}

function normalizeText(value, path, { maxLength }) {
  if (typeof value !== "string" || value.trim().length === 0 || value.length > maxLength) {
    throw configError(`${path}은 비어 있지 않은 ${maxLength}자 이하 문자열이어야 합니다.`);
  }
  return value;
}

function normalizeNonNegativeInteger(value, path) {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw configError(`${path}은 0 이상의 안전한 정수여야 합니다.`);
  }
  return value;
}

function normalizePositiveInteger(value, path) {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw configError(`${path}은 0보다 큰 안전한 정수여야 합니다.`);
  }
  return value;
}

function requireObject(value, path) {
  if (!isPlainObject(value)) {
    throw configError(`${path}은 객체여야 합니다.`);
  }
  return value;
}

function isPlainObject(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function assertAllowedKeys(object, path, allowedKeys) {
  const allowed = new Set(allowedKeys);
  for (const key of Object.keys(object)) {
    if (!allowed.has(key)) {
      throw configError(`${path}에 허용되지 않은 필드가 있습니다: ${key}`);
    }
  }
}

function configError(message) {
  return new PilotConfigError(message);
}

function deepFreeze(value) {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

// Kept here to make malformed externally supplied config fail before it reaches a store.
export function isSha256Hash(value) {
  return typeof value === "string" && SHA256_RE.test(value);
}

export function isQuotaMonth(value) {
  return typeof value === "string" && MONTH_RE.test(value);
}
