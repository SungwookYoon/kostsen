import { test } from "node:test";
import assert from "node:assert/strict";
import { lint, fixText } from "../src/index.js";

test("이중 피동을 잡는다", () => {
  const findings = lint("이 문제는 곧 해결되어질 것으로 보여진다.");
  const ids = findings.map((f) => f.ruleId);
  assert.equal(ids.filter((id) => id === "double-passive").length, 2);
});

test("have 번역체를 잡고 고친다", () => {
  const text = "이 도구는 강력한 기능을 가지고 있다.";
  assert.ok(lint(text).some((f) => f.ruleId === "have"));
  assert.equal(fixText(text).fixed, "이 도구는 강력한 기능이 있다.");
});

test("require 번역체를 어미별로 고친다", () => {
  assert.equal(fixText("설치를 필요로 한다.").fixed, "설치가 필요하다.");
  assert.equal(fixText("주의를 필요로 하는 작업").fixed, "주의가 필요한 작업");
  assert.equal(fixText("승인을 필요로 합니다.").fixed, "승인이 필요합니다.");
});

test("불구하고/함으로써/의하면을 고친다", () => {
  assert.equal(fixText("노력에도 불구하고 실패했다.").fixed, "노력에도 실패했다.");
  assert.equal(fixText("반복함으로써 익힌다.").fixed, "반복해서 익힌다.");
  assert.equal(fixText("보고서에 의하면 증가했다.").fixed, "보고서에 따르면 증가했다.");
});

test("위치하다를 고친다", () => {
  assert.equal(fixText("서울에 위치한 본사").fixed, "서울에 있는 본사");
  assert.equal(fixText("공원은 강북에 위치하고 있다.").fixed, "공원은 강북에 있다.");
});

test("진행형 중복을 고친다", () => {
  assert.equal(fixText("지금 검토하고 있는 중입니다.").fixed, "지금 검토하고 있습니다.");
});

test("요구된다를 고친다", () => {
  assert.equal(fixText("동의가 요구된다.").fixed, "동의가 필요하다.");
});

test("자연스러운 문장은 통과한다", () => {
  const findings = lint("오늘은 날씨가 맑다. 우리는 공원에서 산책했다.");
  assert.equal(findings.length, 0);
});

test("행과 열 위치를 보고한다", () => {
  const findings = lint("첫 줄은 괜찮다.\n둘째 줄은 기능을 가지고 있다.");
  const f = findings.find((x) => x.ruleId === "have");
  assert.equal(f.line, 2);
  assert.ok(f.column > 1);
});
