// 팀 정책은 원격 서버에서만 해석한다. 클라이언트가 policy id, preset,
// severity를 전달해 우회할 수 없도록 모든 설정은 인증된 principal에 연결된다.
import { executeTool } from "../../../src/mcp-service.js";

const QUOTE_RE = /"[^"]*"|“[^”]*”|'[^']*'|‘[^’]*’/g;
export const DEFAULT_MAX_TEAM_TERM_FINDINGS = 500;

function resolveMaxFindings(maxFindings) {
  return Number.isSafeInteger(maxFindings) && maxFindings >= 0
    ? maxFindings
    : DEFAULT_MAX_TEAM_TERM_FINDINGS;
}

function suppressionMask(lines, { ignoreCodeBlocks = false, allowInlineDisables = false } = {}) {
  const mask = new Array(lines.length).fill(null);
  if (ignoreCodeBlocks) {
    let inFence = false;
    lines.forEach((line, index) => {
      if (/^\s*(```|~~~)/.test(line)) {
        mask[index] = "codeBlock";
        inFence = !inFence;
        return;
      }
      if (inFence) mask[index] = "codeBlock";
    });
  }

  if (allowInlineDisables) {
    lines.forEach((line, index) => {
      if (line.includes("kostsen-disable-line")) mask[index] = "inlineDirective";
      if (line.includes("kostsen-disable-next-line") && index + 1 < lines.length) {
        mask[index + 1] = "inlineDirective";
      }
    });
  }

  return mask;
}

function quotedCharacterMask(line) {
  const mask = new Array(line.length).fill(false);
  for (const match of line.matchAll(QUOTE_RE)) {
    const start = match.index;
    for (let index = start; index < start + match[0].length; index += 1) mask[index] = true;
  }
  return mask;
}

function intersectsMask(mask, start, length) {
  for (let index = start; index < start + length; index += 1) {
    if (mask[index]) return true;
  }
  return false;
}

function publicPolicy(policy) {
  return {
    id: policy.id,
    version: policy.version,
    name: policy.name,
    preset: policy.preset,
  };
}

function countFindings(findings) {
  const counts = { error: 0, warning: 0, info: 0 };
  for (const finding of findings) counts[finding.severity] += 1;
  return counts;
}

function addCounts(...countSets) {
  const counts = { error: 0, warning: 0, info: 0 };
  for (const countSet of countSets) {
    for (const severity of Object.keys(counts)) counts[severity] += countSet[severity] ?? 0;
  }
  return counts;
}

function subtractCounts(totalCounts, reportedCounts) {
  const counts = { error: 0, warning: 0, info: 0 };
  for (const severity of Object.keys(counts)) {
    counts[severity] = Math.max(0, totalCounts[severity] - reportedCounts[severity]);
  }
  return counts;
}

function summarizeCounts(counts) {
  return {
    counts,
    clean: counts.error + counts.warning === 0,
  };
}

function compareFindings(a, b) {
  return a.line - b.line || a.column - b.column || a.ruleId.localeCompare(b.ruleId);
}

function insertBoundedFinding(findings, finding, limit) {
  let low = 0;
  let high = findings.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (compareFindings(findings[middle], finding) <= 0) low = middle + 1;
    else high = middle;
  }
  if (low >= limit) return;
  findings.splice(low, 0, finding);
  if (findings.length > limit) findings.pop();
}

/**
 * Team term policies are literal matches, not regular expressions. This keeps
 * per-tenant policy input from becoming a regex DoS or code-injection path.
 *
 * The limit is enforced while matching with a sorted top-N buffer, so a
 * repeated literal cannot create an unbounded in-memory findings array.
 * `truncated` means that at least one additional literal finding was omitted.
 */
export function findBoundedTeamTermFindings(text, policy, { maxFindings } = {}) {
  const limit = resolveMaxFindings(maxFindings);
  if (!policy.terms?.length) {
    return {
      findings: [],
      truncated: false,
      limit,
      total: 0,
      counts: { error: 0, warning: 0, info: 0 },
      suppressed: { codeBlock: 0, inlineDirective: 0, quote: 0 },
    };
  }

  const findings = [];
  const counts = { error: 0, warning: 0, info: 0 };
  const suppressed = { codeBlock: 0, inlineDirective: 0, quote: 0 };
  let total = 0;
  const lines = text.split("\n");
  const maskQuotes = Boolean(policy.options?.maskQuotes);
  const lineSuppression = suppressionMask(lines, policy.options);

  for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
    const rawLine = lines[lineIndex];
    const suppressionReason = lineSuppression[lineIndex];
    const quoteMask = maskQuotes ? quotedCharacterMask(rawLine) : null;

    for (const term of policy.terms) {
      let offset = 0;
      while (offset < rawLine.length) {
        const index = rawLine.indexOf(term.term, offset);
        if (index === -1) break;
        if (suppressionReason) {
          suppressed[suppressionReason] += 1;
          offset = index + term.term.length;
          continue;
        }
        if (quoteMask && intersectsMask(quoteMask, index, term.term.length)) {
          suppressed.quote += 1;
          offset = index + term.term.length;
          continue;
        }
        total += 1;
        counts[term.severity] += 1;
        insertBoundedFinding(findings, {
          ruleId: `team-term:${term.id}`,
          severity: term.severity,
          line: lineIndex + 1,
          column: index + 1,
          match: rawLine.slice(index, index + term.term.length),
          message: term.message,
          suggestion: term.suggestion,
          fixable: false,
          policySource: "team",
        }, limit);
        offset = index + term.term.length;
      }
    }
  }

  return { findings, truncated: total > findings.length, limit, total, counts, suppressed };
}

/**
 * Compatibility wrapper for callers that expect only an array of findings.
 * An optional third argument lets local callers request the same bound used by
 * the hosted pilot without changing the established two-argument API.
 */
export function findTeamTermFindings(text, policy, options) {
  return findBoundedTeamTermFindings(text, policy, options).findings;
}

function baseFindingTotal(base) {
  return base.truncation?.baseFindings?.total ?? base.findings.length;
}

function sourceTruncationMetadata(total, counts, findings, maxFindings) {
  if (total <= findings.length) return null;
  const returnedCounts = countFindings(findings);
  return {
    truncated: true,
    limit: maxFindings,
    returned: findings.length,
    total,
    omitted: total - findings.length,
    omittedCounts: subtractCounts(counts, returnedCounts),
  };
}

/**
 * Base rules and team terms each keep at most `maxFindings` candidates. An
 * overall top-N merge is sufficient: a finding outside a source's own top N
 * cannot be in the combined top N. This keeps temporary memory bounded while
 * making source-level `returned` metadata agree with the actual response.
 */
function mergeBoundedFindings(base, teamTermFindings, maxFindings) {
  const candidates = [...base.findings, ...teamTermFindings.findings].sort(compareFindings);
  const findings = candidates.slice(0, maxFindings);
  const baseFindings = findings.filter((finding) => finding.policySource !== "team");
  const teamFindings = findings.filter((finding) => finding.policySource === "team");
  const baseTotal = baseFindingTotal(base);
  const total = baseTotal + teamTermFindings.total;
  const truncation = {};
  const baseMetadata = sourceTruncationMetadata(baseTotal, base.counts, baseFindings, maxFindings);
  const teamMetadata = sourceTruncationMetadata(
    teamTermFindings.total,
    teamTermFindings.counts,
    teamFindings,
    maxFindings,
  );
  if (baseMetadata) truncation.baseFindings = baseMetadata;
  if (teamMetadata) truncation.teamTermFindings = teamMetadata;

  return {
    findings,
    ...(total > findings.length
      ? {
          findingsTruncated: true,
          displayedFindingCount: findings.length,
          truncation,
        }
      : {}),
  };
}

function suppressionMetadata(teamTermFindings) {
  const suppressed = teamTermFindings.suppressed;
  const total = suppressed.codeBlock + suppressed.inlineDirective + suppressed.quote;
  if (total === 0) return {};
  return {
    suppressions: {
      teamTermFindings: { ...suppressed, total },
    },
  };
}

function hostedPolicyOptions(options = {}) {
  // Direct unit callers receive the same safe defaults as normalized invite
  // config. The local stdio MCP keeps its legacy opt-out behavior separately.
  return {
    maskQuotes: Boolean(options.maskQuotes),
    ignoreCodeBlocks: Boolean(options.ignoreCodeBlocks),
    allowInlineDisables: Boolean(options.allowInlineDisables),
  };
}

function executeBaseTool(name, args, policy, maxTextLength, maxFindings) {
  const toolArgs = name === "kostsen_rules"
    ? { preset: policy.preset }
    : { text: args.text, preset: policy.preset };

  return executeTool(name, toolArgs, {
    maxTextLength,
    maxFindings,
    policy: {
      overrides: policy.overrides,
      options: hostedPolicyOptions(policy.options),
    },
  });
}

function executeCheck(args, policy, maxTextLength, maxFindings) {
  const limit = resolveMaxFindings(maxFindings);
  const base = executeBaseTool("kostsen_check", args, policy, maxTextLength, limit);
  const teamTermFindings = findBoundedTeamTermFindings(args.text, policy, { maxFindings: limit });
  const counts = addCounts(base.counts ?? countFindings(base.findings), teamTermFindings.counts);
  const merged = mergeBoundedFindings(base, teamTermFindings, limit);
  const {
    truncation: _baseTruncation,
    findingsTruncated: _baseFindingsTruncated,
    displayedFindingCount: _baseDisplayedFindingCount,
    ...baseResult
  } = base;

  return {
    ...baseResult,
    ...summarizeCounts(counts),
    findings: merged.findings,
    policy: publicPolicy(policy),
    ...merged,
    ...suppressionMetadata(teamTermFindings),
  };
}

function executeFix(args, policy, maxTextLength, maxFindings) {
  const limit = resolveMaxFindings(maxFindings);
  const base = executeBaseTool("kostsen_fix", args, policy, maxTextLength, limit);
  const checked = executeCheck({ text: base.fixedText }, policy, maxTextLength, maxFindings);
  const remainingFindings = checked.findings.filter((finding) => finding.severity !== "info");
  const remainingIssues = checked.counts.error + checked.counts.warning;
  const remainingFindingsTruncated = remainingIssues > remainingFindings.length;

  return {
    ...base,
    policy: publicPolicy(policy),
    ...summarizeCounts(checked.counts),
    remainingIssues,
    remainingFindings,
    ...(remainingFindingsTruncated ? { remainingFindingsTruncated: true } : {}),
    ...(checked.truncation ? { truncation: checked.truncation } : {}),
    ...(checked.suppressions ? { suppressions: checked.suppressions } : {}),
  };
}

function executeRules(policy, maxTextLength) {
  const base = executeBaseTool("kostsen_rules", {}, policy, maxTextLength);
  const terms = policy.terms.map((term) => ({
    id: `team-term:${term.id}`,
    severity: term.severity,
    message: term.message,
    suggestion: term.suggestion,
    fixable: false,
    policySource: "team",
  }));

  return {
    ...base,
    policy: publicPolicy(policy),
    rules: [...base.rules, ...terms],
  };
}

export function executeTeamPolicyTool(name, args, policy, { maxTextLength, maxFindings } = {}) {
  if (name === "kostsen_check") return executeCheck(args, policy, maxTextLength, maxFindings);
  if (name === "kostsen_fix") return executeFix(args, policy, maxTextLength, maxFindings);
  if (name === "kostsen_rules") return executeRules(policy, maxTextLength);
  throw new Error(`지원하지 않는 팀 정책 도구: ${name}`);
}
