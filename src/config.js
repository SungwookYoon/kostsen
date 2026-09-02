import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { rules } from "./rules.js";
import { styleRule } from "./style.js";
import { presets } from "./presets.js";

const VALID_SEVERITIES = new Set(["off", "error", "warning", "info"]);

export const allRules = [...rules, styleRule];

// 프리셋과 사용자 설정을 병합해 규칙별 최종 심각도를 만든다.
// 우선순위: 기본값 < 프리셋 < .kostsenrc.json의 rules
export function resolveConfig({ preset = "base", overrides = {}, options = {} } = {}) {
  if (!presets[preset]) {
    throw new Error(`알 수 없는 프리셋: ${preset} (사용 가능: ${Object.keys(presets).join(", ")})`);
  }

  const severities = {};
  for (const r of allRules) severities[r.id] = r.severity;

  const unknown = [];
  const apply = (map) => {
    for (const [id, value] of Object.entries(map)) {
      if (!(id in severities) || !VALID_SEVERITIES.has(value)) {
        unknown.push(id);
        continue;
      }
      severities[id] = value;
    }
  };
  apply(presets[preset].rules);
  apply(overrides);

  return {
    preset,
    severities,
    unknown,
    options: { ...(presets[preset].options ?? {}), ...options },
  };
}

// 시작 디렉터리에서 위로 올라가며 .kostsenrc.json을 찾는다.
export function findRcFile(startDir) {
  let dir = resolve(startDir);
  for (;;) {
    const candidate = join(dir, ".kostsenrc.json");
    if (existsSync(candidate)) return candidate;
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

export function readRcFile(path) {
  const raw = readFileSync(path, "utf8");
  try {
    return JSON.parse(raw);
  } catch {
    throw new Error(`설정 파일이 올바른 JSON이 아닙니다: ${path}`);
  }
}
