// 문서 단위 규칙: 문체(합쇼체/해요체/평어체) 혼용 검사.
// 줄 단위 정규식으로는 못 잡는, 문서 전체를 봐야 하는 검사다.

export const styleRule = {
  id: "style-consistency",
  severity: "warning",
  message: "문체 혼용",
  suggestion: "문서 전체를 한 문체로 통일",
};

const LABEL = {
  formal: "합쇼체(-습니다)",
  polite: "해요체(-어요)",
  plain: "평어체(-다)",
};

function classify(word) {
  // '아니다/아닙니까'가 아닌 '-니다/-니까'만 합쇼체다 ('과언이 아니다'는 평어체).
  if (/(니다|니까|십시오)$/.test(word) && !/아니[다까]$/.test(word)) return "formal";
  if (/(요|죠)$/.test(word)) return "polite";
  if (/다$/.test(word)) return "plain";
  return null;
}

// 따옴표 안(인용문)은 문체가 달라도 정상이므로 같은 길이의 공백으로 가려서
// 위치(column)를 유지한 채 검사에서 제외한다.
function maskQuotes(line) {
  return line.replace(/"[^"]*"|“[^”]*”|'[^']*'|‘[^’]*’/g, (m) => " ".repeat(m.length));
}

function forEachEnding(lines, isCode, visit) {
  lines.forEach((lineText, i) => {
    if (isCode[i]) return;
    const masked = maskQuotes(lineText);
    for (const m of masked.matchAll(/([가-힣]+)(?=[.!?…])/g)) {
      // 줄 머리의 한 글자 + 마침표는 개조식 항목 기호(가. 나. 다.)이지 문장이 아니다.
      if (m[1].length === 1 && masked.slice(0, m.index).trim() === "") continue;
      const style = classify(m[1]);
      if (style) visit({ line: i + 1, column: m.index + 1, word: m[1], style });
    }
  });
}

/**
 * 문체 혼용 항목을 하나씩 전달한다. 두 번 순회해 다수 문체를 먼저 확정하므로,
 * 원격 호출자는 결과 배열을 전부 메모리에 쌓지 않고도 발견 항목 상한을 적용할 수 있다.
 */
export function forEachStyleConsistencyFinding(lines, isCode, severity, visit) {
  const counts = { formal: 0, polite: 0, plain: 0 };
  forEachEnding(lines, isCode, (ending) => {
    counts[ending.style] += 1;
  });

  const present = Object.keys(counts).filter((s) => counts[s] > 0);
  if (present.length < 2) return;

  const majority = present.reduce((a, b) => (counts[b] > counts[a] ? b : a));
  // 다수 문체가 확실하지 않으면(2문장 미만이거나 동률) 판단을 보류한다.
  if (counts[majority] < 2 || present.some((s) => s !== majority && counts[s] === counts[majority])) {
    return;
  }

  forEachEnding(lines, isCode, (ending) => {
    if (ending.style === majority) return;
    visit({
      ruleId: styleRule.id,
      severity,
      line: ending.line,
      column: ending.column,
      match: ending.word,
      message: `문체 혼용 — 문서는 주로 ${LABEL[majority]}인데 이 문장은 ${LABEL[ending.style]}`,
      suggestion: `${LABEL[majority]}로 통일`,
      fixable: false,
    });
  });
}

export function checkStyleConsistency(lines, isCode, severity) {
  const findings = [];
  forEachStyleConsistencyFinding(lines, isCode, severity, (finding) => findings.push(finding));
  return findings;
}
