// Flagsweep for VS Code: live Flagsmith values above every flag read, and
// the code/Flagsmith mismatches underlined where they happen.
'use strict';

const vscode = require('vscode');
const path = require('node:path');
const { exec } = require('node:child_process');
const { fromAudit } = require('./lib.js');

const SECRET = 'flagsweep.apiKey';

/** @param {vscode.ExtensionContext} context */
function activate(context) {
  const diagnostics = vscode.languages.createDiagnosticCollection('flagsweep');
  const status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 10);
  status.command = 'flagsweep.refresh';
  context.subscriptions.push(diagnostics, status);

  /** folder path → { lenses, hovers } keyed by absolute file path */
  let byFile = new Map();
  const changed = new vscode.EventEmitter();

  async function run(folder) {
    const config = vscode.workspace.getConfiguration('flagsweep', folder.uri);
    const apiKey = (await context.secrets.get(SECRET)) || process.env.FLAGSMITH_API_KEY;
    const env = {
      ...process.env,
      FLAGSMITH_API_URL: config.get('apiUrl') || process.env.FLAGSMITH_API_URL || '',
      FLAGSMITH_PROJECT_ID: String(config.get('projectId') || process.env.FLAGSMITH_PROJECT_ID || ''),
      FLAGSMITH_API_KEY: apiKey || '',
      NO_COLOR: '1',
    };
    if (!env.FLAGSMITH_API_URL || !env.FLAGSMITH_PROJECT_ID || !env.FLAGSMITH_API_KEY) {
      throw new Error('Set flagsweep.apiUrl and flagsweep.projectId in settings, and the key with "Flagsweep: Set API key".');
    }
    const command = `${config.get('command') || 'npx -y flagsweep'} audit "${folder.uri.fsPath}" --json`;
    const stdout = await new Promise((resolve, reject) => {
      exec(command, { env, cwd: folder.uri.fsPath, maxBuffer: 64 * 1024 * 1024, windowsHide: true }, (error, out, err) => {
        // Exit 1 means flags at the fail level; the JSON is still there.
        if (error && !out) reject(new Error((err || error.message).toString().trim().split('\n').pop()));
        else resolve(out);
      });
    });
    return fromAudit(JSON.parse(stdout));
  }

  async function refresh() {
    const folders = vscode.workspace.workspaceFolders ?? [];
    if (folders.length === 0) return;
    status.text = '$(sync~spin) Flagsweep';
    status.show();
    const next = new Map();
    diagnostics.clear();
    const summaries = [];
    for (const folder of folders) {
      try {
        const view = await run(folder);
        summaries.push(view.summary);
        const at = (file) => path.join(folder.uri.fsPath, file);
        const perFile = new Map();
        for (const d of view.diagnostics) {
          const list = perFile.get(at(d.file)) ?? [];
          const range = new vscode.Range(d.line - 1, 0, d.line - 1, Number.MAX_SAFE_INTEGER);
          const severity = d.severity === 'error' ? vscode.DiagnosticSeverity.Error : d.severity === 'warning' ? vscode.DiagnosticSeverity.Warning : vscode.DiagnosticSeverity.Information;
          const item = new vscode.Diagnostic(range, d.message, severity);
          item.source = 'flagsweep';
          list.push(item);
          perFile.set(at(d.file), list);
        }
        for (const [file, list] of perFile) diagnostics.set(vscode.Uri.file(file), list);
        for (const lens of view.lenses) {
          const entry = next.get(at(lens.file)) ?? { lenses: [], hovers: [] };
          entry.lenses.push(lens);
          next.set(at(lens.file), entry);
        }
        for (const hover of view.hovers) {
          const entry = next.get(at(hover.file)) ?? { lenses: [], hovers: [] };
          entry.hovers.push(hover);
          next.set(at(hover.file), entry);
        }
      } catch (error) {
        summaries.push('$(warning) Flagsweep');
        vscode.window.showWarningMessage(`Flagsweep: ${error.message}`);
      }
    }
    byFile = next;
    changed.fire();
    status.text = summaries.join('  ');
    status.tooltip = 'Flagsweep: click to refresh';
  }

  const selector = [{ scheme: 'file' }];
  context.subscriptions.push(
    vscode.languages.registerCodeLensProvider(selector, {
      onDidChangeCodeLenses: changed.event,
      provideCodeLenses(document) {
        const entry = byFile.get(document.uri.fsPath);
        if (!entry) return [];
        return entry.lenses.map((l) => new vscode.CodeLens(new vscode.Range(l.line - 1, 0, l.line - 1, 0), { title: l.text, command: 'flagsweep.refresh' }));
      },
    }),
    vscode.languages.registerHoverProvider(selector, {
      provideHover(document, position) {
        const entry = byFile.get(document.uri.fsPath);
        const hover = entry?.hovers.find((h) => h.line - 1 === position.line);
        return hover ? new vscode.Hover(new vscode.MarkdownString(hover.markdown)) : undefined;
      },
    }),
    vscode.commands.registerCommand('flagsweep.refresh', refresh),
    vscode.commands.registerCommand('flagsweep.setApiKey', async () => {
      const key = await vscode.window.showInputBox({ prompt: 'Flagsmith organisation API key (stored in VS Code\'s secret storage)', password: true, ignoreFocusOut: true });
      if (key) {
        await context.secrets.store(SECRET, key);
        await refresh();
      }
    }),
  );

  let timer;
  context.subscriptions.push(vscode.workspace.onDidSaveTextDocument(() => {
    if (!vscode.workspace.getConfiguration('flagsweep').get('refreshOnSave', true)) return;
    clearTimeout(timer);
    timer = setTimeout(refresh, 800);
  }));
  refresh();
}

function deactivate() {}

module.exports = { activate, deactivate };
