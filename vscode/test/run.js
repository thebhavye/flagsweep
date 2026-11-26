// Runs the extension inside a real VS Code against a live Flagsmith, on a
// fresh copy of the demo shop, and prints what the editor shows.
//
//   set -a; . infra/demo.env; set +a
//   node vscode/test/run.js [path to Code executable]
'use strict';

const { runTests } = require('@vscode/test-electron');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

async function main() {
  const extension = path.resolve(__dirname, '..');
  const repo = path.resolve(extension, '..');
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'flagsweep-vscode-'));
  fs.cpSync(path.join(repo, 'examples', 'demo-shop'), workspace, { recursive: true });
  const cli = path.join(repo, 'dist', 'cli.js').replace(/\\/g, '/');
  fs.mkdirSync(path.join(workspace, '.vscode'));
  fs.writeFileSync(path.join(workspace, '.vscode', 'settings.json'), JSON.stringify({ 'flagsweep.command': `node "${cli}"` }, null, 2));
  const out = path.join(workspace, 'flagsweep-view.json');
  // Its own profile, so it runs beside a VS Code that's already open.
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'flagsweep-vscode-profile-'));
  try {
    await runTests({
      vscodeExecutablePath: process.argv[2],
      version: process.argv[2] ? undefined : 'stable',
      extensionDevelopmentPath: extension,
      extensionTestsPath: path.join(__dirname, 'suite.js'),
      launchArgs: [workspace, '--disable-extensions', '--skip-welcome', '--skip-release-notes', '--disable-workspace-trust', `--user-data-dir=${path.join(profile, 'data')}`, `--extensions-dir=${path.join(profile, 'extensions')}`],
      extensionTestsEnv: { ...process.env, FLAGSWEEP_VIEW_OUT: out },
    });
    console.log(fs.readFileSync(out, 'utf8'));
  } catch (error) {
    if (fs.existsSync(out)) console.log(fs.readFileSync(out, 'utf8'));
    throw error;
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
    fs.rmSync(profile, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
