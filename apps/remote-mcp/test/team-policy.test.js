import assert from "node:assert/strict";
import test from "node:test";
import {
  DEFAULT_MAX_TEAM_TERM_FINDINGS,
  executeTeamPolicyTool,
  findBoundedTeamTermFindings,
  findTeamTermFindings,
} from "../src/team-policy.js";

const POLICY = {
  id: "policy-agency-v1",
  version: 3,
  name: "에이전시 브랜드 문체",
  preset: "base",
  overrides: { require: "off" },
  options: { maskQuotes: true },
  terms: [
    {
      id: "brand-name",
      term: "우리서비스",
      severity: "warning",
      message: "상표 표기 정책: '우리 서비스'로 띄어 씁니다.",
      suggestion: "우리 서비스",
    },
  ],
};

test("팀 용어 정책은 리터럴 매칭만 하고 정책 정보를 제한적으로 공개한다", () => {
  const result = executeTeamPolicyTool(
    "kostsen_check",
    { text: "우리서비스는 설치를 필요로 한다." },
    POLICY,
  );

  assert.equal(result.policy.id, "policy-agency-v1");
  assert.equal(result.policy.version, 3);
  assert.equal(result.findings.some((finding) => finding.ruleId === "team-term:brand-name"), true);
  // 조직 서버 정책이 클라이언트보다 우선한다. require는 off이므로 남지 않는다.
  assert.equal(result.findings.some((finding) => finding.ruleId === "require"), false);
});

const SUPPRESSION_TEXT = [
  "'우리서비스'는 인용문 안에 있다.",
  "```js",
  "const product = '우리서비스';",
  "```",
  "우리서비스 <!-- kostsen-disable-line -->",
  "<!-- kostsen-disable-next-line -->",
  "우리서비스",
  "우리서비스는 검사 대상이다.",
].join("\n");

test("팀 용어 정책의 예외는 서버 정책이 명시적으로 허용할 때만 적용된다", () => {
  const advisoryPolicy = {
    ...POLICY,
    options: { maskQuotes: true, ignoreCodeBlocks: true, allowInlineDisables: true },
  };
  const findings = findTeamTermFindings(SUPPRESSION_TEXT, advisoryPolicy);

  assert.equal(findings.length, 1);
  assert.equal(findings[0].line, 8);
  assert.equal(findings[0].column, 1);

  const result = executeTeamPolicyTool("kostsen_check", { text: SUPPRESSION_TEXT }, advisoryPolicy);
  assert.deepEqual(result.suppressions, {
    teamTermFindings: { codeBlock: 1, inlineDirective: 2, quote: 1, total: 4 },
  });
});

test("호스팅된 팀 정책 게이트는 코드 펜스와 inline disable로 우회할 수 없다", () => {
  const policy = { ...POLICY, options: { maskQuotes: false } };
  const result = executeTeamPolicyTool("kostsen_check", { text: SUPPRESSION_TEXT }, policy);
  const teamLines = result.findings
    .filter((finding) => finding.ruleId === "team-term:brand-name")
    .map((finding) => finding.line);

  assert.deepEqual(teamLines, [1, 3, 5, 7, 8]);
  assert.equal(result.suppressions, undefined);
});

test("팀 정책 수정은 기본 자동 수정 뒤 남은 팀 정책 위반을 돌려준다", () => {
  const policy = { ...POLICY, overrides: {}, options: { maskQuotes: false } };
  const result = executeTeamPolicyTool(
    "kostsen_fix",
    { text: "우리서비스는 설치를 필요로 한다." },
    policy,
  );

  assert.equal(result.fixedText, "우리서비스는 설치가 필요하다.");
  assert.equal(result.remainingFindings.some((finding) => finding.ruleId === "team-term:brand-name"), true);
});

test("팀 정책 규칙 목록에는 조직 용어 규칙이 합쳐진다", () => {
  const result = executeTeamPolicyTool("kostsen_rules", {}, POLICY);

  assert.equal(result.rules.some((rule) => rule.id === "team-term:brand-name"), true);
  assert.deepEqual(result.policy, {
    id: "policy-agency-v1",
    version: 3,
    name: "에이전시 브랜드 문체",
    preset: "base",
  });
});

test("반복된 팀 용어는 저장 전에 상한을 적용하고 잘림을 알린다", () => {
  const repeatedText = "우리서비스 ".repeat(DEFAULT_MAX_TEAM_TERM_FINDINGS + 2);

  // 기존의 2-인자 호출은 여전히 배열을 반환한다.
  const legacyFindings = findTeamTermFindings(repeatedText, POLICY);
  assert.equal(Array.isArray(legacyFindings), true);
  assert.equal(legacyFindings.length, DEFAULT_MAX_TEAM_TERM_FINDINGS);

  const bounded = findBoundedTeamTermFindings(repeatedText, POLICY);
  assert.equal(bounded.findings.length, DEFAULT_MAX_TEAM_TERM_FINDINGS);
  assert.equal(bounded.truncated, true);
  assert.equal(bounded.limit, DEFAULT_MAX_TEAM_TERM_FINDINGS);
  assert.equal(bounded.total, DEFAULT_MAX_TEAM_TERM_FINDINGS + 2);
  assert.deepEqual(bounded.counts, { error: 0, warning: DEFAULT_MAX_TEAM_TERM_FINDINGS + 2, info: 0 });

  const result = executeTeamPolicyTool(
    "kostsen_check",
    { text: repeatedText },
    POLICY,
    { maxFindings: 3 },
  );
  const teamFindings = result.findings.filter((finding) => finding.ruleId === "team-term:brand-name");

  assert.equal(teamFindings.length, 3);
  assert.deepEqual(result.truncation, {
    teamTermFindings: {
      truncated: true,
      limit: 3,
      returned: 3,
      total: DEFAULT_MAX_TEAM_TERM_FINDINGS + 2,
      omitted: DEFAULT_MAX_TEAM_TERM_FINDINGS - 1,
      omittedCounts: { error: 0, warning: DEFAULT_MAX_TEAM_TERM_FINDINGS - 1, info: 0 },
    },
  });

  const fixed = executeTeamPolicyTool(
    "kostsen_fix",
    { text: repeatedText },
    POLICY,
    { maxFindings: 2 },
  );
  assert.deepEqual(fixed.truncation, {
    teamTermFindings: {
      truncated: true,
      limit: 2,
      returned: 2,
      total: DEFAULT_MAX_TEAM_TERM_FINDINGS + 2,
      omitted: DEFAULT_MAX_TEAM_TERM_FINDINGS,
      omittedCounts: { error: 0, warning: DEFAULT_MAX_TEAM_TERM_FINDINGS, info: 0 },
    },
  });
});

test("잘린 info 항목 뒤의 error도 전체 건수와 통과 여부에 반영한다", () => {
  const policy = {
    ...POLICY,
    options: { maskQuotes: false },
    terms: [
      {
        id: "filler-info",
        term: "filler",
        severity: "info",
        message: "표시용 정보",
      },
      {
        id: "blocked-error",
        term: "BLOCKED",
        severity: "error",
        message: "허용되지 않는 용어",
      },
    ],
  };
  const text = `${"filler ".repeat(4)}BLOCKED`;

  const checked = executeTeamPolicyTool("kostsen_check", { text }, policy, { maxFindings: 3 });
  assert.equal(checked.findings.length, 3);
  assert.deepEqual(checked.counts, { error: 1, warning: 0, info: 4 });
  assert.equal(checked.clean, false);
  assert.deepEqual(checked.truncation.teamTermFindings.omittedCounts, {
    error: 1,
    warning: 0,
    info: 1,
  });

  const fixed = executeTeamPolicyTool("kostsen_fix", { text }, policy, { maxFindings: 3 });
  assert.deepEqual(fixed.counts, { error: 1, warning: 0, info: 4 });
  assert.equal(fixed.clean, false);
  assert.equal(fixed.remainingIssues, 1);
  assert.equal(fixed.remainingFindings.length, 0);
  assert.equal(fixed.remainingFindingsTruncated, true);
});

test("기본 규칙과 팀 용어 규칙은 하나의 상세 예산을 공유한다", () => {
  const policy = {
    ...POLICY,
    overrides: {},
    options: { maskQuotes: false },
  };
  const text = `${"만약 ".repeat(4)}우리서비스는 설치를 필요로 한다.`;

  const result = executeTeamPolicyTool("kostsen_check", { text }, policy, { maxFindings: 3 });

  assert.equal(result.findings.length, 3);
  assert.deepEqual(result.counts, { error: 1, warning: 1, info: 4 });
  assert.equal(result.clean, false);
  assert.equal(result.findingsTruncated, true);
  assert.deepEqual(result.truncation, {
    baseFindings: {
      truncated: true,
      limit: 3,
      returned: 3,
      total: 5,
      omitted: 2,
      omittedCounts: { error: 1, warning: 0, info: 1 },
    },
    teamTermFindings: {
      truncated: true,
      limit: 3,
      returned: 0,
      total: 1,
      omitted: 1,
      omittedCounts: { error: 0, warning: 1, info: 0 },
    },
  });
});
