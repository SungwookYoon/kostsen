// kostsen VSCode 확장.
// kostsen 본체는 ESM이므로 CJS 확장 호스트에서 동적 import로 불러온다.
const vscode = require("vscode");
const path = require("path");

let lib = null;
async function kostsen() {
  if (!lib) lib = await import("kostsen");
  return lib;
}

const SEVERITY = () => ({
  error: vscode.DiagnosticSeverity.Error,
  warning: vscode.DiagnosticSeverity.Warning,
  info: vscode.DiagnosticSeverity.Information,
});

function enabledFor(doc) {
  const langs = vscode.workspace.getConfiguration("kostsen").get("languages") ?? [];
  return langs.includes(doc.languageId);
}

// 설정 우선순위: VSCode 설정의 preset > .kostsenrc.json의 preset > base.
// rules 항목은 .kostsenrc.json 것을 항상 반영한다.
async function buildConfig(doc) {
  const { resolveConfig, findRcFile, readRcFile } = await kostsen();
  let preset = vscode.workspace.getConfiguration("kostsen").get("preset") || "";
  let overrides = {};
  try {
    const startDir = doc.uri.scheme === "file"
      ? path.dirname(doc.uri.fsPath)
      : vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    const rcPath = startDir ? findRcFile(startDir) : null;
    if (rcPath) {
      const data = readRcFile(rcPath);
      overrides = data.rules ?? {};
      if (!preset) preset = data.preset ?? "";
    }
  } catch {
    // 설정 파일이 깨져 있으면 기본값으로 검사한다.
  }
  try {
    return resolveConfig({ preset: preset || "base", overrides });
  } catch {
    return resolveConfig();
  }
}

async function refresh(doc, collection) {
  if (!enabledFor(doc)) return;
  const { lint } = await kostsen();
  const config = await buildConfig(doc);
  const severity = SEVERITY();
  const diagnostics = lint(doc.getText(), config).map((f) => {
    const start = new vscode.Position(f.line - 1, f.column - 1);
    const end = new vscode.Position(f.line - 1, f.column - 1 + f.match.length);
    const d = new vscode.Diagnostic(
      new vscode.Range(start, end),
      `'${f.match}' — ${f.message} → ${f.suggestion}`,
      severity[f.severity],
    );
    d.source = "kostsen";
    d.code = f.ruleId;
    return d;
  });
  collection.set(doc.uri, diagnostics);
}

function activate(context) {
  const collection = vscode.languages.createDiagnosticCollection("kostsen");
  context.subscriptions.push(collection);

  const timers = new Map();
  const schedule = (doc) => {
    const key = doc.uri.toString();
    clearTimeout(timers.get(key));
    timers.set(key, setTimeout(() => {
      refresh(doc, collection).catch((err) => console.error("kostsen:", err));
    }, 300));
  };

  context.subscriptions.push(
    vscode.workspace.onDidOpenTextDocument(schedule),
    vscode.workspace.onDidChangeTextDocument((e) => schedule(e.document)),
    vscode.workspace.onDidCloseTextDocument((doc) => collection.delete(doc.uri)),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration("kostsen")) {
        for (const doc of vscode.workspace.textDocuments) schedule(doc);
      }
    }),
    vscode.commands.registerCommand("kostsen.fix", async () => {
      const editor = vscode.window.activeTextEditor;
      if (!editor) return;
      const { fixText } = await kostsen();
      const doc = editor.document;
      const config = await buildConfig(doc);
      const { fixed, count } = fixText(doc.getText(), config);
      if (count === 0) {
        vscode.window.showInformationMessage("kostsen: 자동 수정할 항목이 없습니다.");
        return;
      }
      // 문서 전체 치환 대신 바뀐 줄만 교체해 커서·스크롤 위치를 지킨다.
      // fixText는 줄 단위로 동작하므로 줄 수는 변하지 않는다.
      const oldLines = doc.getText().split("\n");
      const newLines = fixed.split("\n");
      await editor.edit((eb) => {
        for (let i = 0; i < oldLines.length; i++) {
          if (oldLines[i] !== newLines[i]) {
            eb.replace(new vscode.Range(i, 0, i, oldLines[i].length), newLines[i]);
          }
        }
      });
      vscode.window.showInformationMessage(`kostsen: ${count}건을 자동으로 고쳤습니다.`);
    }),
  );

  // .kostsenrc.json이 바뀌면 열린 문서를 전부 다시 검사한다.
  const watcher = vscode.workspace.createFileSystemWatcher("**/.kostsenrc.json");
  const relintAll = () => {
    for (const doc of vscode.workspace.textDocuments) schedule(doc);
  };
  watcher.onDidChange(relintAll);
  watcher.onDidCreate(relintAll);
  watcher.onDidDelete(relintAll);
  context.subscriptions.push(watcher);

  for (const doc of vscode.workspace.textDocuments) schedule(doc);
}

function deactivate() {}

module.exports = { activate, deactivate };
