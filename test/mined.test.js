import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { lint } from "../src/index.js";

// 규칙 발굴 워크플로에서 실행 검증을 통과한 양성/음성 예문.
// 양성: 해당 규칙이 반드시 잡아야 하는 문장. 음성: 잡으면 오탐인 자연스러운 문장.
const cases = JSON.parse(
  readFileSync(join(dirname(fileURLToPath(import.meta.url)), "fixtures-mined.json"), "utf8"),
);

for (const [ruleId, { positives, negatives }] of Object.entries(cases)) {
  test(`검증 예문 회귀: ${ruleId}`, () => {
    for (const s of positives) {
      assert.ok(
        lint(s).some((f) => f.ruleId === ruleId),
        `양성 미검출 [${ruleId}]: ${s}`,
      );
    }
    for (const s of negatives) {
      assert.ok(
        !lint(s).some((f) => f.ruleId === ruleId),
        `음성 오탐 [${ruleId}]: ${s}`,
      );
    }
  });
}
