import { test } from "node:test";
import assert from "node:assert/strict";
import { lint, fixText, resolveConfig } from "../src/index.js";

test("tech 프리셋은 기술 관용 표현을 허용한다", () => {
  const text = "이 기능은 API를 통해 사용 가능합니다.";
  const base = lint(text);
  const tech = lint(text, resolveConfig({ preset: "tech" }));
  assert.ok(base.some((f) => f.ruleId === "available"));
  assert.ok(base.some((f) => f.ruleId === "through"));
  assert.equal(tech.filter((f) => ["available", "through"].includes(f.ruleId)).length, 0);
});

test("webzine 프리셋은 AI 상투 문형을 격상하고 서사 관습은 기본 등급을 유지한다", () => {
  const config = resolveConfig({ preset: "webzine" });
  const findings = lint("함께 살펴보겠습니다. 그녀는 무대에 올랐다.", config);
  assert.equal(findings.find((f) => f.ruleId === "lets-explore").severity, "warning");
  assert.equal(findings.find((f) => f.ruleId === "she").severity, "info");
});

test("설정 overrides가 프리셋보다 우선한다", () => {
  const config = resolveConfig({ preset: "news", overrides: { you: "off" } });
  const findings = lint("당신의 이야기.", config);
  assert.equal(findings.filter((f) => f.ruleId === "you").length, 0);
});

test("official 프리셋은 일본어투 법률 문어를 오류로 올리고 문체 검사를 끈다", () => {
  const config = resolveConfig({ preset: "official" });
  const findings = lint("제7조에 의거함.\n세심한 주의를 요한다.", config);
  assert.equal(findings.find((f) => f.ruleId === "pursuant-to").severity, "error");
  assert.equal(findings.find((f) => f.ruleId === "yo-hada").severity, "error");
  assert.equal(config.severities["style-consistency"], "off");
});

test("literary 프리셋은 따옴표 안 대화를 검사하지 않는다", () => {
  const text = '그가 말했다. "이 도구는 기능을 가지고 있다."';
  assert.ok(lint(text).some((f) => f.ruleId === "have"));
  assert.equal(lint(text, resolveConfig({ preset: "literary" })).filter((f) => f.ruleId === "have").length, 0);
});

test("literary 프리셋의 --fix는 따옴표 안을 고치지 않는다", () => {
  const text = '설치를 필요로 한다. "설치를 필요로 한다."';
  const { fixed } = fixText(text, resolveConfig({ preset: "literary" }));
  assert.equal(fixed, '설치가 필요하다. "설치를 필요로 한다."');
});

test("academic 프리셋은 보도·헤징 문형을 허용한다", () => {
  const text = "유의한 차이가 있는 것으로 나타났다.";
  assert.ok(lint(text).some((f) => f.ruleId === "found-that"));
  assert.equal(lint(text, resolveConfig({ preset: "academic" })).filter((f) => f.ruleId === "found-that").length, 0);
});

test("개조식 항목 기호 '다.'와 '아니다'를 문체 혼용으로 잡지 않는다", () => {
  const 개조식 = "행사를 준비합니다.\n계획을 확정합니다.\n  다. 점검 방법 안내\n과언이 아니다.";
  const 개조식혼용 = lint(개조식).filter((f) => f.ruleId === "style-consistency");
  assert.equal(개조식혼용.length, 1);
  assert.equal(개조식혼용[0].match, "아니다");
  const 대구 = "이것은 속도가 아니다. 방향이 문제입니다. 준비가 필요합니다. 실행이 중요합니다.";
  const 혼용 = lint(대구).filter((f) => f.ruleId === "style-consistency");
  assert.equal(혼용.length, 1);
  assert.equal(혼용[0].match, "아니다");
});

test("알 수 없는 프리셋은 오류를 던진다", () => {
  assert.throws(() => resolveConfig({ preset: "novel" }), /알 수 없는 프리셋/);
});

test("알 수 없는 규칙 이름은 unknown으로 보고된다", () => {
  const config = resolveConfig({ overrides: { "no-such-rule": "off" } });
  assert.deepEqual(config.unknown, ["no-such-rule"]);
});

test("문체 혼용을 잡는다", () => {
  const text = [
    "이 제품은 성능이 뛰어납니다.",
    "설치도 간단합니다.",
    "사용법은 아래와 같습니다.",
    "자세한 내용은 문서를 참고하면 된다.",
  ].join("\n");
  const findings = lint(text);
  const f = findings.find((x) => x.ruleId === "style-consistency");
  assert.ok(f);
  assert.equal(f.line, 4);
  assert.match(f.message, /합쇼체/);
});

test("문체가 통일된 문서는 통과한다", () => {
  const text = "성능이 뛰어납니다. 설치도 간단합니다.";
  assert.equal(lint(text).filter((f) => f.ruleId === "style-consistency").length, 0);
});

test("인용문 안의 문체는 혼용으로 치지 않는다", () => {
  const text = [
    "그는 \"이게 최고다.\"라고 말했습니다.",
    "우리는 동의했습니다.",
    "회의는 끝났습니다.",
  ].join("\n");
  assert.equal(lint(text).filter((f) => f.ruleId === "style-consistency").length, 0);
});

test("코드 펜스 안은 검사하지 않는다", () => {
  const text = [
    "설명입니다.",
    "```js",
    'console.log("기능을 가지고 있다");',
    "```",
    "끝입니다.",
  ].join("\n");
  assert.equal(lint(text).filter((f) => f.ruleId === "have").length, 0);
});

test("코드 펜스 안은 수정하지 않는다", () => {
  const code = 'const s = "설치를 필요로 한다";';
  const text = ["설치가 필요하다.", "```", code, "```"].join("\n");
  const { fixed } = fixText(text);
  assert.ok(fixed.includes(code));
});

test("kostsen-disable-line 지시어는 그 줄을 제외한다", () => {
  const text = "기능을 가지고 있다. <!-- kostsen-disable-line -->";
  assert.equal(lint(text).length, 0);
  assert.equal(fixText(text).count, 0);
});

test("kostsen-disable-next-line 지시어는 다음 줄을 제외한다", () => {
  const text = "<!-- kostsen-disable-next-line -->\n기능을 가지고 있다.\n설치를 필요로 한다.";
  const findings = lint(text);
  assert.equal(findings.filter((f) => f.ruleId === "have").length, 0);
  assert.equal(findings.filter((f) => f.ruleId === "require").length, 1);
});
