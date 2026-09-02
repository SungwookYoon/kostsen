import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, writeFile, readFile, access } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const exec = promisify(execFile);
const BIN = join(dirname(fileURLToPath(import.meta.url)), "..", "bin", "kostsen.js");

async function run(args, opts = {}) {
  try {
    const r = await exec(process.execPath, [BIN, ...args], opts);
    return { code: 0, ...r };
  } catch (err) {
    return { code: err.code, stdout: err.stdout, stderr: err.stderr };
  }
}

test("없는 파일은 한국어 메시지와 종료 코드 2", async () => {
  const r = await run(["check", "no-such-file.md"]);
  assert.equal(r.code, 2);
  assert.match(r.stderr, /파일이 없습니다/);
});

test("여러 파일 중 하나가 없어도 나머지는 검사한다", async () => {
  const dir = await mkdtemp(join(tmpdir(), "kostsen-"));
  await writeFile(join(dir, "a.md"), "기능을 가지고 있다.");
  const r = await run(["check", join(dir, "a.md"), join(dir, "no.md")]);
  assert.equal(r.code, 2);
  assert.match(r.stdout, /have/);
  assert.match(r.stderr, /no\.md/);
});

test("check를 생략해도 존재하는 파일이면 검사한다", async () => {
  const dir = await mkdtemp(join(tmpdir(), "kostsen-"));
  const file = join(dir, "b.md");
  await writeFile(file, "설치를 필요로 한다.");
  const r = await run([file]);
  assert.equal(r.code, 1);
  assert.match(r.stdout, /require/);
});

test("init은 설정 파일과 스킬을 만든다", async () => {
  const dir = await mkdtemp(join(tmpdir(), "kostsen-"));
  const r = await run(["init", "--preset", "tech", "--skill"], { cwd: dir });
  assert.equal(r.code, 0);
  const rc = JSON.parse(await readFile(join(dir, ".kostsenrc.json"), "utf8"));
  assert.equal(rc.preset, "tech");
  await access(join(dir, ".claude", "skills", "kostsen", "SKILL.md"));
});

test("stdin + --fix + json은 고친 텍스트를 JSON 안에 담는다", () => {
  const r = spawnSync(process.execPath, [BIN, "check", "--fix", "--format", "json"], {
    input: "설치를 필요로 한다.",
    encoding: "utf8",
  });
  const out = JSON.parse(r.stdout);
  assert.equal(out.results[0].fixedText, "설치가 필요하다.");
});
