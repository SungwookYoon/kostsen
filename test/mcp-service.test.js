import { test } from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_MAX_TEXT_LENGTH,
  TOOLS,
  ToolInputError,
  executeLegacyTool,
  executeTool,
  validateToolInput,
} from "../src/mcp-service.js";

test("공유 MCP 서비스는 검사·수정·규칙 도구를 실행한다", () => {
  assert.deepEqual(TOOLS.map((tool) => tool.name), ["kostsen_check", "kostsen_fix", "kostsen_rules"]);

  const checked = executeTool("kostsen_check", { text: "설치를 필요로 한다." });
  assert.equal(checked.clean, false);
  assert.ok(checked.findings.some((finding) => finding.ruleId === "require"));

  const fixed = executeTool("kostsen_fix", { text: "설치를 필요로 한다." });
  assert.equal(fixed.fixedText, "설치가 필요하다.");

  const rules = executeTool("kostsen_rules", { preset: "official" });
  assert.equal(rules.preset, "official");
  assert.ok(rules.rules.length > 0);
});

test("공유 MCP 서비스는 원격 호출의 입력 스키마를 검증한다", () => {
  assert.throws(
    () => executeTool("kostsen_check", { text: 123 }),
    (error) => error instanceof ToolInputError && error.code === "INVALID_TEXT",
  );
  assert.throws(
    () => executeTool("kostsen_check", { text: "문장", extra: true }),
    (error) => error instanceof ToolInputError && error.code === "UNKNOWN_ARGUMENT",
  );
  assert.throws(
    () => executeTool("kostsen_check", {}),
    (error) => error instanceof ToolInputError && error.code === "MISSING_TEXT",
  );
  assert.throws(
    () => executeTool("kostsen_rules", { preset: "unknown" }),
    (error) => error instanceof ToolInputError && error.code === "INVALID_PRESET",
  );
});

test("공유 MCP 서비스는 배포별 최대 텍스트 길이를 적용한다", () => {
  assert.deepEqual(
    validateToolInput("kostsen_check", { text: "가나다" }, { maxTextLength: 3 }),
    { text: "가나다" },
  );
  assert.throws(
    () => executeTool("kostsen_fix", { text: "가나다" }, { maxTextLength: 2 }),
    (error) => error instanceof ToolInputError && error.code === "TEXT_TOO_LONG",
  );
  assert.equal(DEFAULT_MAX_TEXT_LENGTH, 10_000);
  assert.throws(() => executeTool("kostsen_check", { text: "문장" }, { maxTextLength: -1 }), RangeError);
});

test("기존 stdio MCP용 호환 실행 경로는 기존 입력 관용성을 유지한다", () => {
  const result = executeLegacyTool("kostsen_check", { text: 123 });
  assert.equal(result.preset, "base");
  assert.equal(result.clean, true);
});

test("원격 도구 실행은 신뢰된 팀 정책의 규칙 override를 적용한다", () => {
  const result = executeTool(
    "kostsen_check",
    { text: "설치를 필요로 한다.", preset: "base" },
    { policy: { overrides: { require: "off" } } },
  );
  assert.equal(result.findings.some((finding) => finding.ruleId === "require"), false);
});

test("원격 검사는 기본 규칙 상세를 상한 전에 저장하고 정확한 집계를 보존한다", () => {
  const text = `${"만약 ".repeat(4)}설치를 필요로 한다.`;
  const remote = executeTool("kostsen_check", { text }, { maxFindings: 3 });

  assert.equal(remote.findings.length, 3);
  assert.deepEqual(remote.counts, { error: 1, warning: 0, info: 4 });
  assert.equal(remote.clean, false);
  assert.equal(remote.findingsTruncated, true);
  assert.deepEqual(remote.truncation, {
    baseFindings: {
      truncated: true,
      limit: 3,
      returned: 3,
      total: 5,
      omitted: 2,
      omittedCounts: { error: 1, warning: 0, info: 1 },
    },
  });

  // 기존 stdio 호환 경로는 결과 배열을 자르지 않는다.
  assert.equal(executeLegacyTool("kostsen_check", { text }).findings.length, 5);
});
