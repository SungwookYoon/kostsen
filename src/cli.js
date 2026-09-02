import { parseArgs } from "node:util";
import { readFile, writeFile, cp } from "node:fs/promises";
import { existsSync } from "node:fs";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { lint, fixText } from "./lint.js";
import { presets } from "./presets.js";
import { resolveConfig, findRcFile, readRcFile, allRules } from "./config.js";

const require = createRequire(import.meta.url);
const pkg = require("../package.json");

const HELP = `kostsen — 한국어 영어 번역체 검사기

사용법:
  kostsen check [파일...]      파일(또는 stdin)에서 번역체 표현을 찾습니다
  kostsen <파일...>            check 생략 가능 (파일 경로가 존재하면 검사로 간주)
  kostsen init                 .kostsenrc.json을 만들어 프로젝트를 초기화합니다
  kostsen rules                전체 검사 규칙을 보여줍니다
  kostsen presets              문서 종류별 프리셋을 보여줍니다

옵션:
  --preset <이름>    문서 종류 프리셋: base | tech | webzine | report |
                     official(공문) | literary(에세이·소설) | academic(학술) | news(기사)
  --config <경로>    설정 파일 경로 (기본: 현재 위치에서 위로 .kostsenrc.json 탐색)
  --fix              자동 수정이 가능한 규칙을 적용해 파일을 고칩니다
                     (stdin 입력이면 고친 텍스트를 stdout으로 출력)
  --skill            init 시 클로드 코드 스킬(.claude/skills/kostsen)도 설치합니다
  --format <형식>    출력 형식: pretty(기본) | json
  -h, --help         도움말
  -v, --version      버전

설정 파일(.kostsenrc.json) 예시:
  { "preset": "webzine", "rules": { "manyak": "off", "you": "error" } }

종료 코드:
  0  문제 없음(또는 참고 수준만 발견)
  1  경고 이상 발견
  2  사용법·설정·파일 오류

예시:
  kostsen check webzine.md
  kostsen check --preset tech --fix docs/설치.md
  kostsen init --preset tech --skill
  cat article.txt | kostsen check --format json
`;

const USAGE_HINT = `사용법: kostsen check [파일...] | init | rules | presets  ('kostsen --help' 참고)`;

const tty = process.stdout.isTTY;
const color = (code, s) => (tty ? `\x1b[${code}m${s}\x1b[0m` : s);
const SEV_LABEL = {
  error: () => color("31", "오류"),
  warning: () => color("33", "경고"),
  info: () => color("36", "참고"),
  off: () => color("2", "해제"),
};

async function readStdin() {
  let data = "";
  for await (const chunk of process.stdin) data += chunk;
  return data;
}

function printPretty(file, findings) {
  if (findings.length === 0) return;
  console.log(color("1", file));
  for (const f of findings) {
    const loc = `${f.line}:${f.column}`.padEnd(7);
    console.log(
      `  ${loc} ${SEV_LABEL[f.severity]()}  '${f.match}' — ${f.message} → ${f.suggestion}  ${color("2", `[${f.ruleId}]`)}`,
    );
  }
  console.log();
}

async function runInit(values) {
  const preset = values.preset ?? "base";
  if (!presets[preset]) {
    console.error(`알 수 없는 프리셋: ${preset} (사용 가능: ${Object.keys(presets).join(", ")})`);
    process.exitCode = 2;
    return;
  }

  const rcTarget = join(process.cwd(), ".kostsenrc.json");
  if (existsSync(rcTarget)) {
    console.log(".kostsenrc.json이 이미 있어 그대로 두었습니다.");
  } else {
    await writeFile(rcTarget, `${JSON.stringify({ preset, rules: {} }, null, 2)}\n`);
    console.log(`생성: .kostsenrc.json (preset: ${preset})`);
  }

  if (values.skill) {
    const skillSrc = fileURLToPath(new URL("../skills/kostsen", import.meta.url));
    const skillDest = join(process.cwd(), ".claude", "skills", "kostsen");
    await cp(skillSrc, skillDest, { recursive: true });
    console.log("설치: .claude/skills/kostsen (클로드 코드 스킬)");
  }
}

export async function run(argv) {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      options: {
        help: { type: "boolean", short: "h" },
        version: { type: "boolean", short: "v" },
        fix: { type: "boolean" },
        skill: { type: "boolean" },
        format: { type: "string", default: "pretty" },
        preset: { type: "string" },
        config: { type: "string" },
      },
      allowPositionals: true,
    });
  } catch (err) {
    console.error(err.message);
    process.exitCode = 2;
    return;
  }

  const { values, positionals } = parsed;

  if (values.version) {
    console.log(pkg.version);
    return;
  }
  if (values.help || positionals.length === 0) {
    console.log(HELP);
    return;
  }

  // 명령 판별: 첫 인자가 명령어가 아니어도 존재하는 파일이면 check로 간주한다.
  let command;
  let files;
  if (["check", "rules", "presets", "init"].includes(positionals[0])) {
    [command, ...files] = positionals;
  } else if (positionals.every((p) => existsSync(p))) {
    command = "check";
    files = positionals;
  } else {
    console.error(`알 수 없는 명령 또는 파일: ${positionals[0]}\n${USAGE_HINT}`);
    process.exitCode = 2;
    return;
  }

  if (command === "init") {
    await runInit(values);
    return;
  }

  if (command === "presets") {
    for (const [name, p] of Object.entries(presets)) {
      const overridden = Object.entries(p.rules).map(([id, v]) => `${id}=${v}`).join(", ");
      console.log(`${name.padEnd(10)} ${p.description}${overridden ? color("2", `  (${overridden})`) : ""}`);
    }
    return;
  }

  // 설정 로드: --config 지정 > 상위 디렉터리 .kostsenrc.json 탐색 > 없음
  let rcPath = null;
  let rcData = {};
  let config;
  try {
    rcPath = values.config ?? findRcFile(process.cwd());
    if (rcPath) rcData = readRcFile(rcPath);
    const presetName = values.preset ?? rcData.preset ?? "base";
    config = resolveConfig({ preset: presetName, overrides: rcData.rules ?? {}, options: rcData.options ?? {} });
  } catch (err) {
    console.error(err.message);
    process.exitCode = 2;
    return;
  }
  for (const id of config.unknown) {
    console.error(color("33", `경고: 설정의 알 수 없는 규칙 또는 값을 무시합니다: ${id}`));
  }

  if (command === "rules") {
    for (const r of allRules) {
      const sev = config.severities[r.id];
      console.log(
        `${SEV_LABEL[sev]()}  ${r.id.padEnd(22)} ${r.message} → ${r.suggestion}${r.fix ? color("2", "  (자동 수정 가능)") : ""}`,
      );
    }
    if (config.preset !== "base") console.log(color("2", `\n프리셋 '${config.preset}' 적용 기준`));
    return;
  }

  if (!["pretty", "json"].includes(values.format)) {
    console.error(`지원하지 않는 형식: ${values.format} (pretty 또는 json)`);
    process.exitCode = 2;
    return;
  }

  // 입력 소스 구성: 파일 목록이 없으면 stdin.
  // 읽지 못한 파일은 건너뛰고 보고만 한 뒤 나머지를 계속 검사한다.
  const sources = [];
  const readErrors = [];
  if (files.length > 0) {
    for (const f of files) {
      try {
        sources.push({ file: f, text: await readFile(f, "utf8") });
      } catch (err) {
        readErrors.push({ file: f, reason: err.code === "ENOENT" ? "파일이 없습니다" : err.message });
      }
    }
  } else {
    if (process.stdin.isTTY) {
      console.error(`검사할 파일이 없습니다. 파일을 넘기거나 파이프로 텍스트를 입력하세요.\n${USAGE_HINT}`);
      process.exitCode = 2;
      return;
    }
    sources.push({ file: "(stdin)", text: await readStdin() });
  }
  for (const e of readErrors) console.error(`오류: ${e.file} — ${e.reason}`);

  const results = [];
  let fixedTotal = 0;

  for (const src of sources) {
    let text = src.text;
    let fixedText = null;

    if (values.fix) {
      const { fixed, count } = fixText(text, config);
      if (count > 0) {
        fixedTotal += count;
        text = fixed;
        if (src.file === "(stdin)") {
          // JSON 출력과 섞이지 않도록, JSON 모드에서는 결과 객체에 담아 준다.
          if (values.format === "json") fixedText = fixed;
          else process.stdout.write(fixed);
        } else {
          await writeFile(src.file, fixed);
        }
      }
    }

    const entry = { file: src.file, findings: lint(text, config) };
    if (fixedText !== null) entry.fixedText = fixedText;
    results.push(entry);
  }

  const all = results.flatMap((r) => r.findings);
  const counts = { error: 0, warning: 0, info: 0 };
  for (const f of all) counts[f.severity] += 1;

  if (values.format === "json") {
    console.log(JSON.stringify(
      { preset: config.preset, configFile: rcPath, results, errors: readErrors, counts, fixed: fixedTotal },
      null,
      2,
    ));
  } else {
    if (config.preset !== "base" || rcPath) {
      console.log(color("2", `프리셋: ${config.preset}${rcPath ? ` · 설정: ${basename(rcPath)}` : ""}`));
      console.log();
    }
    for (const r of results) printPretty(r.file, r.findings);
    if (values.fix && fixedTotal > 0) console.log(`${fixedTotal}건을 자동으로 고쳤습니다.`);
    if (all.length === 0) {
      console.log("번역체 표현이 발견되지 않았습니다.");
    } else {
      console.log(`총 ${all.length}건 (오류 ${counts.error}, 경고 ${counts.warning}, 참고 ${counts.info})`);
    }
  }

  if (readErrors.length > 0) process.exitCode = 2;
  else if (counts.error + counts.warning > 0) process.exitCode = 1;
}
