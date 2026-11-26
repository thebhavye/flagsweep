// Inside VS Code: wait for Flagsweep's results, then record the diagnostics,
// code lenses and a hover exactly as the editor provides them.
'use strict';

const vscode = require('vscode');
const fs = require('node:fs');
const path = require('node:path');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function run() {
  try {
    await record();
  } catch (error) {
    fs.writeFileSync(process.env.FLAGSWEEP_VIEW_OUT, JSON.stringify({ error: String(error && error.stack || error) }, null, 2));
    throw error;
  }
}

async function record() {
  const folders = vscode.workspace.workspaceFolders;
  if (!folders || folders.length === 0) throw new Error('VS Code opened no workspace folder.');
  const folder = folders[0].uri.fsPath;
  const ours = () => vscode.languages.getDiagnostics().flatMap(([uri, list]) => list.filter((d) => d.source === 'flagsweep').map((d) => ({
    file: path.relative(folder, uri.fsPath).replace(/\\/g, '/'),
    line: d.range.start.line + 1,
    severity: ['error', 'warning', 'info', 'hint'][d.severity],
    message: d.message.split('\n')[0],
  })));
  for (let i = 0; i < 180 && ours().length === 0; i++) await sleep(1000);
  await sleep(1000);

  const pricing = vscode.Uri.file(path.join(folder, 'pricing', 'pricing.py'));
  await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(pricing));
  const lenses = await vscode.commands.executeCommand('vscode.executeCodeLensProvider', pricing);
  const flagLenses = (lenses ?? []).filter((l) => l.command && l.command.command === 'flagsweep.refresh').map((l) => ({ line: l.range.start.line + 1, title: l.command.title }));
  const firstLine = flagLenses[0] ? flagLenses[0].line - 1 : 0;
  const hovers = await vscode.commands.executeCommand('vscode.executeHoverProvider', pricing, new vscode.Position(firstLine, 4));
  const hover = (hovers ?? []).flatMap((h) => h.contents.map((c) => (typeof c === 'string' ? c : c.value))).find((t) => t.includes('**'));

  fs.writeFileSync(process.env.FLAGSWEEP_VIEW_OUT, JSON.stringify({ diagnostics: ours(), lensesInPricingPy: flagLenses, hoverOnFirstRead: hover }, null, 2));
}

module.exports = { run };
