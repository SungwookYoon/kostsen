// MCP 도구의 순수 실행 계층.
//
// 전송 계층(stdio, Streamable HTTP 등)은 이 모듈에 의존해 같은 도구 계약과
// 실행 결과를 재사용한다. executeTool은 원격 서버용 안전한 기본값이고,
// executeLegacyTool은 기존 stdio MCP의 입력 관용성을 보존하기 위한 호환 경로다.
import { lintBounded, fixText } from "./lint.js";
import { presets } from "./presets.js";
import { resolveConfig, allRules } from "./config.js";

// 공개 Remote MCP의 기본 상한. 배포 환경은 executeTool의 maxTextLength 옵션으로
// 더 낮추거나(예: 파일럿) 충분한 성능 검증 뒤 높일 수 있다.
export const DEFAULT_MAX_TEXT_LENGTH = 10_000;
export const PRESET_NAMES = Object.freeze(Object.keys(presets));

export const TOOLS = [
  {
    name: "kostsen_check",
    description:
      "한국어 텍스트에서 영어 번역체(번역투) 표현을 검사한다. 발견 항목마다 위치(행:열), 심각도(error/warning/info), 이유, 자연스러운 대안을 돌려준다. AI가 생성한 한국어 문서의 품질 게이트로 사용: error/warning이 있으면 해당 문장을 고친 뒤 재검사할 것.",
    inputSchema: {
      type: "object",
      properties: {
        text: { type: "string", description: "검사할 한국어 텍스트" },
        preset: {
          type: "string",
          enum: PRESET_NAMES,
          description: "문서 종류 프리셋 (기본 base). tech=기술문서, webzine=웹진, report=보고서, official=공문서, literary=에세이·소설, academic=학술, news=기사",
        },
      },
      required: ["text"],
      additionalProperties: false,
    },
  },
  {
    name: "kostsen_fix",
    description:
      "한국어 텍스트의 번역체 표현 중 자동 수정이 안전한 것들을 고쳐서 돌려준다(예: '설치를 필요로 한다'→'설치가 필요하다'). 문장 재구성이 필요한 항목은 고치지 않으므로, 이 도구 실행 후 kostsen_check로 남은 항목을 확인해 직접 고칠 것.",
    inputSchema: {
      type: "object",
      properties: {
        text: { type: "string", description: "수정할 한국어 텍스트" },
        preset: { type: "string", enum: PRESET_NAMES },
      },
      required: ["text"],
      additionalProperties: false,
    },
  },
  {
    name: "kostsen_rules",
    description: "kostsen의 전체 번역체 검사 규칙 목록(id, 심각도, 설명, 대안)을 돌려준다.",
    inputSchema: {
      type: "object",
      properties: {
        preset: { type: "string", enum: PRESET_NAMES, description: "프리셋 적용 후의 유효 심각도로 표시" },
      },
      additionalProperties: false,
    },
  },
];

const TOOL_NAMES = new Set(TOOLS.map((tool) => tool.name));
const TEXT_TOOLS = new Set(["kostsen_check", "kostsen_fix"]);
const ALLOWED_ARGUMENTS = {
  kostsen_check: new Set(["text", "preset"]),
  kostsen_fix: new Set(["text", "preset"]),
  kostsen_rules: new Set(["preset"]),
};

/**
 * Remote MCP/HTTP layers can use this error to distinguish invalid caller input
 * from an unexpected execution failure.
 */
export class ToolInputError extends Error {
  constructor(message, code = "INVALID_INPUT") {
    super(message);
    this.name = "ToolInputError";
    this.code = code;
  }
}

function configFor(preset, policy = {}) {
  return resolveConfig({
    preset: preset ?? policy.preset ?? "base",
    overrides: policy.overrides ?? {},
    options: policy.options ?? {},
  });
}

function validateMaxTextLength(maxTextLength) {
  if (!Number.isSafeInteger(maxTextLength) || maxTextLength < 0) {
    throw new RangeError("maxTextLength는 0 이상의 안전한 정수여야 합니다.");
  }
  return maxTextLength;
}

function validateMaxFindings(maxFindings) {
  if (maxFindings === undefined) return;
  if (!Number.isSafeInteger(maxFindings) || maxFindings < 0) {
    throw new RangeError("maxFindings는 0 이상의 안전한 정수여야 합니다.");
  }
  return maxFindings;
}

function validateToolName(name) {
  if (!TOOL_NAMES.has(name)) {
    throw new ToolInputError(`알 수 없는 도구: ${name}`, "UNKNOWN_TOOL");
  }
}

function validateArgumentsObject(args) {
  if (args === null || typeof args !== "object" || Array.isArray(args)) {
    throw new ToolInputError("도구 인자는 객체여야 합니다.", "INVALID_ARGUMENTS");
  }
}

function validatePreset(args) {
  if (args.preset === undefined) return;
  if (typeof args.preset !== "string") {
    throw new ToolInputError("preset은 문자열이어야 합니다.", "INVALID_PRESET");
  }
  if (!presets[args.preset]) {
    throw new ToolInputError(
      `알 수 없는 프리셋: ${args.preset} (사용 가능: ${PRESET_NAMES.join(", ")})`,
      "INVALID_PRESET",
    );
  }
}

/**
 * MCP JSON schema와 같은 입력 제약을 적용해 새 객체를 돌려준다.
 * maxTextLength는 JavaScript 문자열 길이(UTF-16 code unit) 기준이다.
 */
export function validateToolInput(name, args, { maxTextLength = DEFAULT_MAX_TEXT_LENGTH } = {}) {
  validateToolName(name);
  validateArgumentsObject(args);
  const maxLength = validateMaxTextLength(maxTextLength);

  for (const key of Object.keys(args)) {
    if (!ALLOWED_ARGUMENTS[name].has(key)) {
      throw new ToolInputError(`지원하지 않는 인자: ${key}`, "UNKNOWN_ARGUMENT");
    }
  }

  validatePreset(args);
  const validated = args.preset === undefined ? {} : { preset: args.preset };

  if (TEXT_TOOLS.has(name)) {
    if (!Object.hasOwn(args, "text")) {
      throw new ToolInputError("text 인자가 필요합니다.", "MISSING_TEXT");
    }
    if (typeof args.text !== "string") {
      throw new ToolInputError("text는 문자열이어야 합니다.", "INVALID_TEXT");
    }
    if (args.text.length > maxLength) {
      throw new ToolInputError(
        `text가 최대 길이 ${maxLength}자를 초과했습니다.`,
        "TEXT_TOO_LONG",
      );
    }
    validated.text = args.text;
  }

  return validated;
}

function omittedCounts(totalCounts, returnedCounts) {
  const counts = { error: 0, warning: 0, info: 0 };
  for (const severity of Object.keys(counts)) {
    counts[severity] = Math.max(0, totalCounts[severity] - returnedCounts[severity]);
  }
  return counts;
}

function boundedBaseMetadata(summary) {
  if (!summary.truncated) return {};
  return {
    findingsTruncated: true,
    displayedFindingCount: summary.findings.length,
    truncation: {
      baseFindings: {
        truncated: true,
        limit: summary.limit,
        returned: summary.findings.length,
        total: summary.total,
        omitted: summary.total - summary.findings.length,
        omittedCounts: omittedCounts(summary.counts, summary.returnedCounts),
      },
    },
  };
}

function executeNormalizedTool(name, args, policy, { maxFindings } = {}) {
  if (name === "kostsen_check") {
    const config = configFor(args.preset, policy);
    const lintResult = lintBounded(String(args.text ?? ""), config, { maxFindings });
    return {
      preset: config.preset,
      clean: lintResult.clean,
      counts: lintResult.counts,
      findings: lintResult.findings,
      ...boundedBaseMetadata(lintResult),
    };
  }
  if (name === "kostsen_fix") {
    const config = configFor(args.preset, policy);
    const { fixed, count } = fixText(String(args.text ?? ""), config);
    // 수정 결과에는 발견 상세를 돌려주지 않으므로 0개만 저장한다. error/warning
    // 집계는 끝까지 검사해 기존 remainingIssues 의미를 정확히 유지한다.
    const remainingSummary = lintBounded(fixed, config, { maxFindings: 0 });
    const remaining = remainingSummary.counts.error + remainingSummary.counts.warning;
    return { preset: config.preset, fixedCount: count, remainingIssues: remaining, fixedText: fixed };
  }
  if (name === "kostsen_rules") {
    const config = configFor(args.preset, policy);
    return {
      preset: config.preset,
      rules: allRules.map((r) => ({
        id: r.id,
        severity: config.severities[r.id],
        message: r.message,
        suggestion: r.suggestion,
        fixable: Boolean(r.fix),
      })),
    };
  }
  return null;
}

/**
 * 원격 서버에서 사용할 안전한 실행 API.
 * 기본 최대 길이는 10,000자이며, 배포 환경에 맞춰 maxTextLength를 조정할 수 있다.
 */
export function executeTool(name, args, { maxTextLength, maxFindings, policy } = {}) {
  return executeNormalizedTool(
    name,
    validateToolInput(name, args, { maxTextLength }),
    policy,
    { maxFindings: validateMaxFindings(maxFindings) },
  );
}

/**
 * 기존 stdio MCP의 관대한 입력 처리를 보존한다. 새 원격 전송 계층에서는
 * executeTool을 사용해 타입·길이·알 수 없는 인자를 검증해야 한다.
 */
export function executeLegacyTool(name, args) {
  return executeNormalizedTool(name, args ?? {});
}
