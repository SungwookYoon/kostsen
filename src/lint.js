import { rules } from "./rules.js";
import { styleRule, forEachStyleConsistencyFinding } from "./style.js";
import { resolveConfig } from "./config.js";

// 검사에서 제외할 줄의 마스크.
// 로컬 CLI/MCP의 기존 동작은 코드 펜스와 inline disable 지시어를 존중한다.
// 반면 원격 팀 정책 게이트는 config에서 둘 다 명시적으로 켜기 전까지
// 문서 작성자가 임의의 주석·펜스로 정책을 끌 수 없도록 한다.
function skipMask(lines, { ignoreCodeBlocks = true, allowInlineDisables = true } = {}) {
  const mask = new Array(lines.length).fill(false);
  if (ignoreCodeBlocks) {
    let inFence = false;
    lines.forEach((line, i) => {
      if (/^\s*(```|~~~)/.test(line)) {
        mask[i] = true;
        inFence = !inFence;
        return;
      }
      mask[i] = inFence;
    });
  }
  if (allowInlineDisables) {
    lines.forEach((line, i) => {
      if (line.includes("kostsen-disable-line")) mask[i] = true;
      if (line.includes("kostsen-disable-next-line") && i + 1 < lines.length) mask[i + 1] = true;
    });
  }
  return mask;
}

// 따옴표 안(대화·인용)은 발화자의 문체이므로, maskQuotes 옵션이 켜진 프리셋
// (소설·에세이 등)에서는 같은 길이의 공백으로 가려 검사에서 제외한다.
const QUOTE_RE = /"[^"]*"|“[^”]*”|'[^']*'|‘[^’]*’/g;
const maskQuotedSpans = (line) => line.replace(QUOTE_RE, (m) => " ".repeat(m.length));

function compareEntries(a, b) {
  return a.finding.line - b.finding.line
    || a.finding.column - b.finding.column
    // 기존 Array#sort의 stable 순서를 보존한다. 같은 위치의 기본 규칙은
    // rules 선언 순서, 문체 규칙은 그 뒤 순서로 유지된다.
    || a.order - b.order;
}

function compareBoundedEntries(a, b) {
  return a.finding.line - b.finding.line
    || a.finding.column - b.finding.column
    // 원격 base/team 병합과 같은 우선순위를 써야 각 source의 상위 N개만으로
    // 전체 상위 N개를 정확히 만들 수 있다.
    || a.finding.ruleId.localeCompare(b.finding.ruleId)
    || a.order - b.order;
}

function insertionIndex(entries, entry) {
  let low = 0;
  let high = entries.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (compareBoundedEntries(entries[middle], entry) <= 0) low = middle + 1;
    else high = middle;
  }
  return low;
}

function validateMaxFindings(maxFindings) {
  if (maxFindings === undefined) return;
  if (!Number.isSafeInteger(maxFindings) || maxFindings < 0) {
    throw new RangeError("maxFindings는 0 이상의 안전한 정수여야 합니다.");
  }
  return maxFindings;
}

function createFindingCollector(maxFindings) {
  const bounded = maxFindings !== undefined;
  const entries = [];
  const counts = { error: 0, warning: 0, info: 0 };
  let total = 0;
  let order = 0;

  const add = (finding) => {
    counts[finding.severity] += 1;
    total += 1;
    const entry = { finding, order };
    order += 1;

    if (!bounded) {
      entries.push(entry);
      return;
    }

    // entries는 항상 정렬된 상위 maxFindings개만 보관한다. 순서상 뒤에 있는
    // 후보는 바로 버리므로 반복 규칙이 메모리를 선형으로 늘리지 않는다.
    const index = insertionIndex(entries, entry);
    if (index >= maxFindings) return;
    entries.splice(index, 0, entry);
    if (entries.length > maxFindings) entries.pop();
  };

  const summary = () => {
    if (!bounded) entries.sort(compareEntries);
    const findings = entries.map((entry) => entry.finding);
    const returnedCounts = { error: 0, warning: 0, info: 0 };
    for (const finding of findings) returnedCounts[finding.severity] += 1;
    return {
      findings,
      counts: { ...counts },
      returnedCounts,
      total,
      clean: counts.error + counts.warning === 0,
      truncated: total > findings.length,
      ...(bounded ? { limit: maxFindings } : {}),
    };
  };

  return { add, summary };
}

function collectLint(text, config, maxFindings) {
  const collector = createFindingCollector(maxFindings);
  const lines = text.split("\n");
  const isCode = skipMask(lines, config.options);
  const maskQuotes = Boolean(config.options?.maskQuotes);

  lines.forEach((rawLine, i) => {
    if (isCode[i]) return;
    const lineText = maskQuotes ? maskQuotedSpans(rawLine) : rawLine;
    for (const rule of rules) {
      const severity = config.severities[rule.id];
      if (severity === "off") continue;
      for (const m of lineText.matchAll(rule.pattern)) {
        collector.add({
          ruleId: rule.id,
          severity,
          line: i + 1,
          column: m.index + 1,
          match: m[0],
          message: rule.message,
          suggestion: rule.suggestion,
          fixable: Boolean(rule.fix),
        });
      }
    }
  });

  const styleSeverity = config.severities[styleRule.id];
  if (styleSeverity !== "off") {
    forEachStyleConsistencyFinding(lines, isCode, styleSeverity, (finding) => collector.add(finding));
  }

  return collector.summary();
}

/**
 * 원격 호출처럼 결과 상세 수를 제한해야 할 때 쓴다. 모든 규칙을 끝까지
 * 검사해 severity별 count와 clean 판정은 정확히 유지하되, findings 배열에는
 * 정렬 순서상 앞선 maxFindings개만 저장한다.
 */
export function lintBounded(text, config = resolveConfig(), { maxFindings } = {}) {
  return collectLint(text, config, validateMaxFindings(maxFindings));
}

// 텍스트를 검사해서 발견 항목 목록을 돌려준다. line/column은 1부터 시작.
// 기존 로컬 API는 제한 없는 목록을 그대로 유지한다.
export function lint(text, config = resolveConfig()) {
  return lintBounded(text, config).findings;
}

// fix가 정의되고 꺼지지 않은 규칙만 적용해서 고친 텍스트를 돌려준다.
// 코드 펜스 안은 건드리지 않는다.
export function fixText(text, config = resolveConfig()) {
  const lines = text.split("\n");
  const isCode = skipMask(lines, config.options);
  let count = 0;

  const maskQuotes = Boolean(config.options?.maskQuotes);
  const applyRules = (segment) => {
    let out = segment;
    for (const rule of rules) {
      if (!rule.fix || config.severities[rule.id] === "off") continue;
      out = out.replace(rule.pattern, (...args) => {
        count += 1;
        return rule.fix(...args.slice(0, -2));
      });
    }
    return out;
  };

  const fixed = lines.map((lineText, i) => {
    if (isCode[i]) return lineText;
    if (!maskQuotes) return applyRules(lineText);
    // 따옴표 구간은 그대로 두고 바깥 구간만 고친다.
    const parts = [];
    let last = 0;
    for (const m of lineText.matchAll(QUOTE_RE)) {
      parts.push(applyRules(lineText.slice(last, m.index)), m[0]);
      last = m.index + m[0].length;
    }
    parts.push(applyRules(lineText.slice(last)));
    return parts.join("");
  });

  return { fixed: fixed.join("\n"), count };
}
