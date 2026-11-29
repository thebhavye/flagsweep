#!/usr/bin/env node
import { readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline/promises';
import { Command, InvalidArgumentError, Option } from 'commander';
import pc from 'picocolors';
import { classify, describe, type AuditResult, type ResolvedState, type Severity } from './analyze/classify.js';
import { fetchSnapshot, type Snapshot } from './analyze/snapshot.js';
import { planClean, renderDiff } from './clean/index.js';
import { gitRepositoryUrl, gitRevision, loadConfig, type ResolvedConfig } from './config.js';
import { FlagsmithClient } from './flagsmith/client.js';
import { applyStaleTags, archiveFeature, planStaleTags, STALE_TAG } from './flagsmith/sync.js';
import type { FeatureStateValue } from './flagsmith/types.js';
import { contractLines, dashboardValue, mergeDescription } from './analyze/contract.js';
import { fetchUsage, formatCount, usageOf, type UsageData } from './analyze/usage.js';
import { explain } from './guard/evaluate.js';
import { fetchFlagState, previewChange } from './guard/preview.js';
import { startGuard } from './guard/server.js';
import { runDoctor, type CheckStatus } from './doctor.js';
import { renderMarkdown } from './report/markdown.js';
import { renderAudit, renderScan } from './report/terminal.js';
import { wrapConsole } from './report/wrap.js';
import { groupByFlag, scan, scanAll } from './scan/index.js';
import type { ScanResult } from './scan/types.js';

const program = new Command()
  .name('flagsweep')
  .description('Keep your code and your Flagsmith flags in agreement: catch mismatches in CI and as dashboard changes are saved, and remove flags that are done.')
  .version('0.1.0');

/** Options every command that talks to Flagsmith accepts. */
function withConnection(command: Command): Command {
  return command
    .option('--api-url <url>', 'Flagsmith API URL (env FLAGSMITH_API_URL)')
    .option('--project <id>', 'Flagsmith project id (env FLAGSMITH_PROJECT_ID)', parseInteger)
    .option('--exclude <paths...>', 'paths to skip when scanning');
}

/** Options that change how flags are classified. */
function withAuditOptions(command: Command): Command {
  return command
    .option('--stale-days <days>', "override the project's stale_flags_limit_days", parseInteger)
    .option('--ignore-env <names...>', 'environments to leave out of the "same for every user" check')
    .option('--threshold <p>', 'chance to win needed to ship an experiment variant (0-1)', parseProbability);
}

const configFrom = (roots: string | string[], opts: Record<string, unknown>): ResolvedConfig => {
  const list = Array.isArray(roots) ? (roots.length > 0 ? roots : ['.']) : [roots];
  const config = loadConfig(list[0]!, flagOptions(opts));
  return { ...config, roots: list.map((r) => path.resolve(r)) };
};

const flagOptions = (opts: Record<string, unknown>) => ({
  apiUrl: opts.apiUrl as string | undefined,
  project: opts.project as number | undefined,
  exclude: opts.exclude as string[] | undefined,
  staleDays: opts.staleDays as number | undefined,
  ignoreEnvironments: opts.ignoreEnv as string[] | undefined,
  threshold: opts.threshold as number | undefined,
  repositoryUrl: opts.repositoryUrl as string | undefined,
});

// ---- scan ------------------------------------------------------------------

withConnection(program.command('scan'))
  .description('Find every Flagsmith flag read in one or more repositories.')
  .argument('[roots...]', 'repository roots: several are scanned as one code base (a web app and its API, say)', ['.'])
  .option('--json', 'print JSON')
  .option('--push', 'send the references to Flagsmith, so its dashboard shows where each flag is used')
  .option('--repository-url <url>', 'repository web URL for links (default: git origin)')
  .action(async (roots: string[], opts) => {
    const config = configFrom(roots, opts);
    if (opts.push && config.roots.length > 1) throw new Error('--push sends one repository at a time: run it in each.');
    const result = scanAll(config.roots, { exclude: config.exclude });
    if (opts.json) console.log(JSON.stringify(result, null, 2));
    else console.log(renderScan(result));
    if (opts.push) await pushReferences(config, result);
  });

// ---- audit -----------------------------------------------------------------

withAuditOptions(withConnection(program.command('audit')))
  .description('Compare the code with Flagsmith and classify every flag.')
  .argument('[roots...]', 'repository roots: several are scanned as one code base (a web app and its API, say)', ['.'])
  .addOption(new Option('--format <format>', 'output format').choices(['text', 'json', 'markdown']).default('text'))
  .option('--json', 'same as --format json')
  .option('--output <file>', 'write the report to a file instead of printing it')
  .option('--repository-url <url>', 'repository web URL, for links in the markdown report (default: git origin)')
  .option('--verbose', 'list healthy flags in full')
  .option('--tag', `keep the "${STALE_TAG.label}" tag in Flagsmith in line with the result`)
  .option('--yes', 'apply --tag changes without asking')
  .addOption(new Option('--fail-on <level>', 'exit 1 when a flag at or above this level is found').choices(['error', 'action', 'info']))
  .option('--usage', "add runtime evidence from Flagsmith's flag analytics (evaluation counts; paced to Flagsmith's 5 requests a minute, cached for an hour)")
  .action(async (roots: string[], opts) => {
    const config = configFrom(roots, opts);
    const { audit, snapshot } = await runAudit(config, { usage: Boolean(opts.usage) });
    const format = opts.json ? 'json' : (opts.format as string);
    // JSON carries each flag's live values per environment too (editor integrations show them).
    let values: Record<string, Record<string, { enabled: boolean; value: FeatureStateValue; overrides: number }>> | undefined;
    if (format === 'json') {
      const { buildRows } = await import('./dash/model.js');
      values = Object.fromEntries(buildRows(audit, snapshot).map((row) => [row.flag, Object.fromEntries(snapshot.environments
        .filter((e) => row.cells.has(e.id))
        .map((e) => { const c = row.cells.get(e.id)!; return [e.name, { enabled: c.enabled, value: c.value, overrides: c.overrides }]; }))]));
    }
    const report = format === 'json'
      ? JSON.stringify({ ...audit, values }, null, 2)
      : format === 'markdown'
        ? renderMarkdown(audit, { repositoryUrl: config.repositoryUrl ?? gitRepositoryUrl(config.root), revision: gitRevision(config.root) })
        : renderAudit(audit, { verbose: opts.verbose });
    if (opts.output) {
      writeFileSync(opts.output, report + '\n');
      console.log(pc.dim(`Report written to ${opts.output}.`));
    } else {
      console.log(report);
    }

    if (opts.tag) {
      const client = clientFor(config);
      const project = requireProject(config);
      const plan = await planStaleTags(client, project, audit, snapshot.features);
      if (plan.add.length === 0 && plan.remove.length === 0) {
        console.log(pc.dim(`\nTags in Flagsmith already match.`));
      } else {
        console.log(pc.bold(`\nTag "${STALE_TAG.label}" in Flagsmith:`));
        for (const f of plan.add) console.log(pc.green(`  + ${f.name}`));
        for (const f of plan.remove) console.log(pc.red(`  - ${f.name}`));
        if (await confirm('Update these tags in Flagsmith?', opts.yes)) {
          await applyStaleTags(client, project, plan);
          console.log(pc.green('Tags updated.'));
        }
      }
    }
    if (opts.failOn && failed(audit, opts.failOn as Severity)) process.exitCode = 1;
  });

// ---- clean -----------------------------------------------------------------

withAuditOptions(withConnection(program.command('clean')))
  .description('Remove a flag from the code, keeping what every user gets today. Shows a diff; writes nothing without --write.')
  .argument('<flag>', 'flag name')
  .argument('[root]', 'repository root', '.')
  .option('--write', 'apply the changes (asks first unless --yes)')
  .option('--yes', 'do not ask before writing')
  .option('--force', 'clean even if the audit says the flag is still in use (needs --on/--off when the value is unknown)')
  .option('--on', 'skip the audit: the flag is enabled for everyone')
  .option('--off', 'skip the audit: the flag is disabled for everyone')
  .option('--value <json>', 'with --on: the value everyone gets (JSON, or a plain string)')
  .action(async (flag: string, root: string, opts) => {
    const config = configFrom(root, opts);
    let state: ResolvedState;

    if (opts.on || opts.off) {
      if (opts.on && opts.off) throw new Error('Pass either --on or --off, not both.');
      state = { enabled: Boolean(opts.on), value: opts.value === undefined ? null : parseValue(opts.value) };
      console.log(pc.yellow(`Not checked against Flagsmith: assuming everyone gets ${describe(state)}.`));
    } else {
      const { audit } = await runAudit(config);
      const report = audit.flags.find((f) => f.flag === flag);
      if (!report) throw new Error(`"${flag}" is neither read in this repository nor defined in Flagsmith.`);
      const removable = report.status === 'stale' || report.status === 'concluded';
      if (!removable && !opts.force) {
        console.log(pc.red(`Not removing "${flag}": it is ${report.status}.`));
        for (const reason of report.reasons) console.log(`  ${reason}`);
        console.log(pc.dim('Use --force with --on/--off to remove it anyway.'));
        process.exitCode = 1;
        return;
      }
      if (report.blockers.length > 0 && !opts.force) {
        console.log(pc.red(`Not removing "${flag}" yet:`));
        for (const blocker of report.blockers) console.log(pc.yellow(`  ! ${blocker}`));
        process.exitCode = 1;
        return;
      }
      if (!report.resolved) throw new Error(`Flagsmith doesn't give "${flag}" one value for everyone; pass --on or --off to choose.`);
      state = report.resolved;
      console.log(pc.bold(state.variant
        ? `Removing "${flag}": shipping the winning variant "${state.variant}" (${describe(state)}) to everyone.`
        : `Removing "${flag}": everyone keeps getting ${describe(state)}.`));
      for (const reason of report.reasons) console.log(pc.dim(`  ${reason}`));
    }

    const plan = planClean(config.root, flag, state, { exclude: config.exclude });
    console.log('');
    for (const change of plan.changes) {
      console.log(colourDiff(renderDiff(change)));
      if (change.removed.length > 0) console.log(pc.dim(`  also removed, now unused: ${change.removed.join(', ')}\n`));
    }
    for (const refusal of plan.refusals) console.log(pc.yellow(`  left in place: ${refusal.file}:${refusal.line} ${refusal.reason}\n      ${refusal.snippet}`));
    for (const note of plan.notes) console.log(pc.yellow(`  note: ${note}`));

    if (plan.changes.length === 0) {
      console.log(plan.refusals.length > 0 ? pc.yellow('Nothing could be rewritten automatically.') : pc.dim(`No reads of "${flag}" found.`));
      return;
    }
    const summary = `${plan.changes.length} file${plan.changes.length === 1 ? '' : 's'}`;
    if (!opts.write) {
      console.log(pc.dim(`\nDry run: ${summary} would change. Re-run with --write to apply.`));
      return;
    }
    if (!(await confirm(`Apply these changes to ${summary}?`, opts.yes))) {
      console.log('Nothing written.');
      return;
    }
    for (const change of plan.changes) {
      const file = path.join(config.root, change.file);
      if (readFileSync(file, 'utf8') !== change.before) throw new Error(`${change.file} changed since the diff was made; nothing more written. Run clean again.`);
      writeFileSync(file, change.after);
    }
    console.log(pc.green(`Updated ${summary}.`));
    console.log(pc.dim('Next: review and commit, then `flagsweep scan --push` so Flagsmith sees the flag is gone from code,'));
    console.log(pc.dim(`and once deployed, \`flagsweep archive ${flag}\`.`));
  });

// ---- archive ---------------------------------------------------------------

withConnection(program.command('archive'))
  .description('Archive a flag in Flagsmith once no code reads it. Reversible from the dashboard.')
  .argument('<flag>', 'flag name')
  .argument('[root]', 'repository root to check for remaining reads', '.')
  .option('--yes', 'do not ask before archiving')
  .option('--force', 'archive even if Flagsmith recorded evaluations of it recently')
  .action(async (flag: string, root: string, opts) => {
    const config = configFrom(root, opts);
    const client = clientFor(config);
    const project = requireProject(config);
    const feature = (await client.listFeatures(project)).find((f) => f.name === flag);
    if (!feature) throw new Error(`No flag named "${flag}" in project ${project}.`);
    if (feature.is_archived) {
      console.log(pc.dim(`"${flag}" is already archived.`));
      return;
    }

    const result = scan(config.root, { exclude: config.exclude });
    const reads = result.references.filter((r) => r.flag === flag);
    if (reads.length > 0) {
      console.log(pc.red(`Not archiving "${flag}": the code still reads it.`));
      for (const r of reads.slice(0, 10)) console.log(pc.dim(`  ${r.file}:${r.line}  ${r.snippet}`));
      console.log(pc.dim(`Run \`flagsweep clean ${flag}\` first.`));
      process.exitCode = 1;
      return;
    }
    if (result.dynamic.length > 0) {
      console.log(pc.yellow(`Warning: ${result.dynamic.length} read(s) in this repository use a runtime flag name and could still read "${flag}".`));
    }
    const environments = await client.listEnvironments(project);
    // Runtime evidence: something evaluated it recently, so something still reads it.
    const usage = await fetchUsage(client, project, { pairs: environments.map((environment) => ({ feature, environment })) });
    const evaluated = usageOf(usage, feature.id, environments).filter((u) => u.count > 0);
    if (evaluated.length > 0 && !opts.force) {
      console.log(pc.red(`Not archiving "${flag}": it was evaluated in the last ${usage.periodDays} days (${evaluated.map((u) => `${u.environment.name}: ${formatCount(u.count)}`).join(', ')}).`));
      console.log(pc.dim('Another service or repository still reads it. Use --force to archive it anyway.'));
      process.exitCode = 1;
      return;
    }
    if (usage.reporting.size === 0) console.log(pc.dim('No flag evaluations recorded in any environment (are SDK analytics on?), so runtime use could not be checked.'));
    for (const environment of environments) {
      const active = (await client.listExperiments(environment.api_key).catch(() => [])).filter((e) => {
        const id = typeof e.feature === 'number' ? e.feature : e.feature.id;
        return id === feature.id && e.status !== 'completed';
      });
      if (active.length > 0) {
        console.log(pc.red(`Not archiving "${flag}": experiment "${active[0]!.name}" in ${environment.name} is ${active[0]!.status}.`));
        process.exitCode = 1;
        return;
      }
    }
    if (!(await confirm(`Archive "${flag}" in Flagsmith? Other services that still read it will get it as disabled.`, opts.yes))) {
      console.log('Not archived.');
      return;
    }
    await archiveFeature(client, project, feature);
    console.log(pc.green(`Archived "${flag}". Unarchive it from the dashboard if anything still needs it.`));
  });

// ---- describe --------------------------------------------------------------

withConnection(program.command('describe'))
  .description("Write what the code needs from each flag into its description in Flagsmith, where whoever edits it sees it.")
  .argument('[roots...]', 'repository roots: several are scanned as one code base (a web app and its API, say)', ['.'])
  .option('--yes', 'update Flagsmith without asking')
  .action(async (roots: string[], opts) => {
    const config = configFrom(roots, opts);
    const client = clientFor(config);
    const project = requireProject(config);
    const result = scanAll(config.roots, { exclude: config.exclude });
    const byFlag = groupByFlag(result.references);
    const options = { wrappers: result.wrappers, exposureHook: result.exposureHook ?? false };
    const changes: { id: number; name: string; description: string; lines: string[] }[] = [];
    for (const feature of await client.listFeatures(project)) {
      if (feature.is_archived) continue;
      const lines = contractLines(byFlag.get(feature.name) ?? [], options);
      const description = mergeDescription(feature.description, lines);
      if (description !== (feature.description ?? '').replace(/\r\n/g, '\n').trim()) changes.push({ id: feature.id, name: feature.name, description, lines });
    }
    if (changes.length === 0) {
      console.log(pc.dim('Every flag description already matches the code.'));
      return;
    }
    for (const change of changes) {
      console.log(pc.bold(change.name));
      if (change.lines.length === 0) console.log(pc.dim('  (no longer read here: the Flagsweep notes are removed)'));
      for (const line of change.lines) console.log(`  ${line}`);
    }
    if (await confirm(`Update the description of ${changes.length} flag(s) in Flagsmith? Text outside the Flagsweep notes is kept.`, opts.yes)) {
      for (const change of changes) await client.updateFeature(project, change.id, { description: change.description });
      console.log(pc.green('Descriptions updated.'));
    }
  });

// ---- check -----------------------------------------------------------------

withConnection(program.command('check'))
  .description('Before you save it in the dashboard: would this value break the code that reads the flag?')
  .argument('<flag>', 'flag name')
  .argument('<value>', 'the value as you would type it in the dashboard (typed the same way: 25 is a number, 12.5 is text)')
  .argument('[roots...]', 'repository roots: several are scanned as one code base (a web app and its API, say)', ['.'])
  .requiredOption('--env <name>', 'environment to change')
  .option('--off', 'the flag would be disabled')
  .option('--ignore-env <names...>', 'environments to leave out')
  .action(async (flag: string, typed: string, roots: string[], opts) => {
    const config = configFrom(roots, opts);
    const client = clientFor(config);
    const references = scanAll(config.roots, { exclude: config.exclude }).references.filter((r) => r.flag === flag);
    const state = await fetchFlagState(client, requireProject(config), flag, config.ignoreEnvironments);
    if (!state) throw new Error(`No flag named "${flag}" in this project.`);
    const environment = state.environments.find((e) => e.name.toLowerCase() === String(opts.env).toLowerCase());
    if (!environment) throw new Error(`No environment "${opts.env}". Environments: ${state.environments.map((e) => e.name).join(', ')}.`);
    const value = dashboardValue(typed);
    const verdict = previewChange(references, state, { environment, enabled: !opts.off, value });
    console.log(pc.dim(typeof value === 'string' ? `The dashboard stores ${JSON.stringify(typed)} as text${/^-?\d*\.?\d+$/.test(typed.trim()) ? ', not a number' : ''}.` : `The dashboard stores ${JSON.stringify(typed)} as the ${typeof value} ${JSON.stringify(value)}.`));
    if (verdict.unread) {
      console.log(pc.dim(`"${flag}" isn't read in this repository: nothing here to break.`));
      return;
    }
    if (verdict.introduced.length === 0) {
      console.log(pc.green(`✓ Safe for the code here: ${references.length} read(s) checked.`));
      if (verdict.current.length > 0) console.log(pc.yellow(`  (${verdict.current.length} existing mismatch(es) remain: run flagsweep audit.)`));
      return;
    }
    console.log(pc.red(`✗ ${explain(verdict).replace(' changed in ', ' if set in ')}`));
    process.exitCode = 1;
  });

// ---- doctor ----------------------------------------------------------------

withConnection(program.command('doctor'))
  .description('Check everything Flagsweep needs: the connection, the code, OpenFeature providers, flag analytics, and (with --webhook-url) that Flagsmith can deliver webhooks to the guard.')
  .argument('[roots...]', 'repository roots', ['.'])
  .option('--webhook-url <url>', 'have Flagsmith send a real test webhook here (where flagsweep guard would listen)')
  .option('--webhook-port <port>', 'local port to receive the test webhook on (default: the URL\'s port)', parseInteger)
  .action(async (roots: string[], opts) => {
    const config = configFrom(roots, opts);
    const checks = await runDoctor({
      client: new FlagsmithClient({ apiUrl: config.apiUrl, auth: config.auth ?? { kind: 'token', token: '' } }),
      apiUrl: config.apiUrl,
      projectId: config.project,
      hasAuth: Boolean(config.auth),
      scan: scanAll(config.roots, { exclude: config.exclude }),
      webhookUrl: opts.webhookUrl as string | undefined,
      webhookPort: opts.webhookPort as number | undefined,
    });
    const mark: Record<CheckStatus, string> = { ok: pc.green('✓'), warn: pc.yellow('!'), fail: pc.red('✗'), info: pc.dim('·') };
    for (const check of checks) {
      console.log(`${mark[check.status]} ${pc.bold(check.name)}  ${check.detail}`);
      if (check.fix) console.log(pc.dim(`    → ${check.fix}`));
    }
    const failed = checks.filter((c) => c.status === 'fail').length;
    const warned = checks.filter((c) => c.status === 'warn').length;
    console.log('');
    console.log(failed > 0 ? pc.red(`${failed} problem(s) to fix.`) : warned > 0 ? pc.yellow(`Ready, with ${warned} warning(s).`) : pc.green('Everything Flagsweep needs is in place.'));
    if (failed > 0) process.exitCode = 1;
  });

// ---- mcp -------------------------------------------------------------------

withConnection(program.command('mcp'))
  .description('Run Flagsweep as an MCP server, so AI assistants can audit flags, check values against the code, and remove finished flags, with a person approving every change.')
  .argument('[roots...]', 'repository roots the assistant works on', ['.'])
  .option('--read-only', 'leave out the tools that change code or Flagsmith')
  .action(async (roots: string[], opts) => {
    // stdout carries the protocol: nothing else may be written there.
    const config = configFrom(roots, opts);
    const { serveMcp } = await import('./mcp/server.js');
    await serveMcp({ config, readOnly: Boolean(opts.readOnly) });
    console.error(`flagsweep MCP server ready (${config.roots.join(', ')}${opts.readOnly ? ', read-only' : ''})`);
  });

program.command('mcp-config')
  .description("Connect an AI assistant to Flagsweep: write the MCP configuration for Claude Code, Cursor or VS Code. Keys are never written; the file names environment variables.")
  .argument('[roots...]', 'repository roots the assistant works on', ['.'])
  .addOption(new Option('--client <client>', 'which assistant').choices(['claude', 'cursor', 'vscode']).default('claude'))
  .option('--dir <dir>', 'project folder the configuration belongs in', '.')
  .option('--read-only', 'only the tools that change nothing')
  .option('--npx', 'start the published package with npx, even from a local build')
  .option('--write', 'write the file (otherwise it is only printed)')
  .action(async (roots: string[], opts) => {
    const { mcpConfig, MCP_CLIENTS, MCP_ENV } = await import('./mcp/config.js');
    const { mkdirSync } = await import('node:fs');
    const { fileURLToPath } = await import('node:url');
    const cli = fileURLToPath(import.meta.url);
    const fromPackage = cli.split(path.sep).includes('node_modules');
    const dir = path.resolve(opts.dir as string);
    const client = opts.client as keyof typeof MCP_CLIENTS;
    const result = mcpConfig({
      client,
      dir,
      roots: roots.map((r) => path.resolve(r)),
      readOnly: Boolean(opts.readOnly),
      command: opts.npx || fromPackage ? { kind: 'npx' } : { kind: 'local', cli },
    });
    const shown = path.relative(process.cwd(), result.file) || result.file;
    if (!opts.write) {
      console.log(pc.dim(`# ${shown} (run again with --write to save it)`));
      console.log(result.text);
    } else {
      mkdirSync(path.dirname(result.file), { recursive: true });
      writeFileSync(result.file, result.text);
      console.log(`${pc.green('✓')} ${result.replaced ? 'Updated' : 'Added'} flagsweep in ${shown} for ${MCP_CLIENTS[client].label}.`);
    }
    const missing = MCP_ENV.filter((name) => !process.env[name]);
    console.log(`The file holds no keys: ${MCP_CLIENTS[client].label} reads ${MCP_ENV.join(', ')} from the environment it starts in.`);
    if (missing.length) console.log(pc.yellow(`Not set here: ${missing.join(', ')}. Set them before starting ${MCP_CLIENTS[client].label}.`));
    if (client === 'claude') console.log(`Then run ${pc.bold('claude')} in ${path.relative(process.cwd(), dir) || 'this folder'} and approve the flagsweep server when asked.`);
  });

// ---- ship --------------------------------------------------------------------

withAuditOptions(withConnection(program.command('ship')))
  .description("Ship a running experiment's winner to everyone: decided from Flagsmith's results, refused if the code doesn't record every exposure, set so every user gets it, then verified on real evaluations. Asks first.")
  .argument('<flag>', 'flag whose experiment to finish')
  .argument('[roots...]', 'repository roots', ['.'])
  .requiredOption('--env <name>', 'environment')
  .option('--yes', 'do not ask before shipping')
  .action(async (flag: string, roots: string[], opts) => {
    const { applyShip, planShip, renderShipPlan } = await import('./experiment/ship.js');
    const config = configFrom(roots, opts);
    const client = clientFor(config);
    const plan = await planShip({ flag, environment: opts.env, threshold: config.threshold }, { client, projectId: requireProject(config), scan: scanAll(config.roots, { exclude: config.exclude }) });
    if ('error' in plan) throw new Error(plan.error);
    console.log(renderShipPlan(plan));
    if (plan.problems.length > 0) {
      process.exitCode = 1;
      return;
    }
    if (!(await confirm('\nShip it?', opts.yes))) {
      console.log('Nothing changed.');
      return;
    }
    const check = await applyShip(plan, client);
    const ok = check.got === check.of;
    console.log((ok ? pc.green : pc.red)(`${ok ? '✓' : '✗'} ${check.got} of ${check.of} sampled users get ${JSON.stringify(plan.value)}.${ok ? '' : ` They got: ${JSON.stringify(check.values)}.`}`));
    if (ok) console.log(pc.dim(`Every user gets one value now: flagsweep clean ${flag} removes the flag from the code.`));
    else process.exitCode = 1;
  });

// ---- results -----------------------------------------------------------------

withAuditOptions(withConnection(program.command('results')))
  .description("Explain an experiment on one page: hypothesis, split, whether the numbers can be trusted (sample ratio, exposures in the code), each variant's users, conversions, lift and chance to win, and the decision. Changes nothing.")
  .argument('<flag>', 'flag the experiment runs on')
  .argument('[roots...]', 'repository roots', ['.'])
  .requiredOption('--env <name>', 'environment')
  .option('--experiment <id>', 'a specific experiment (default: the running one, else the latest)', (v) => Number(v))
  .option('--out <file>', 'also write the report to this Markdown file')
  .option('--refresh', 'ask Flagsmith to recalculate first (once every 5 minutes) and wait up to 2 minutes')
  .action(async (flag: string, roots: string[], opts) => {
    const { buildReport, renderReport } = await import('./experiment/report.js');
    const config = configFrom(roots, opts);
    const report = await buildReport({ flag, environment: opts.env, experimentId: opts.experiment, threshold: config.threshold, refresh: opts.refresh ? { timeoutMs: 120_000 } : undefined }, { client: clientFor(config), projectId: requireProject(config), scan: scanAll(config.roots, { exclude: config.exclude }) });
    if ('error' in report) throw new Error(report.error);
    const markdown = renderReport(report, config.threshold);
    console.log(markdown);
    if (opts.out) {
      writeFileSync(opts.out, markdown);
      console.log(pc.dim(`Written to ${opts.out}`));
    }
  });

// ---- panel -------------------------------------------------------------------

withAuditOptions(withConnection(program.command('panel')))
  .description('A web page for flipping flags without code: every flag across environments, with what the code makes of it. Each change is checked against the code, then saved only when you confirm.')
  .argument('[roots...]', 'repository roots', ['.'])
  .option('--port <port>', 'port on 127.0.0.1', parseInteger, 4400)
  .action(async (roots: string[], opts) => {
    const { startPanel } = await import('./panel/index.js');
    const config = configFrom(roots, opts);
    const panel = await startPanel({ config, client: clientFor(config), projectId: requireProject(config), port: opts.port });
    console.log(`Flagsweep panel on ${pc.bold(panel.url)} (this machine only). Ctrl+C to stop.`);
  });

// ---- init --------------------------------------------------------------------

withConnection(program.command('init'))
  .description('Start a new app with Flagsmith wired in: flag helpers that record experiment exposures, example flags, CI checks and an MCP configuration.')
  .argument('<dir>', 'folder for the new app (must be new or empty)')
  .addOption(new Option('--template <name>', 'starter').choices(['express']).default('express'))
  .option('--create-flags', "create the app's flags in Flagsmith (listed in flagsmith.flags.json); asks first")
  .option('--yes', 'with --create-flags: do not ask')
  .action(async (dir: string, opts) => {
    const { createFlags, declaredFlags, planFlags, scaffold } = await import('./init/index.js');
    const target = path.resolve(dir);
    const files = scaffold(target, path.basename(target), opts.template);
    console.log(`${pc.green('✓')} Created ${path.relative(process.cwd(), target) || target}: ${files.length} files.`);
    if (opts.createFlags) {
      const config = configFrom([target], opts);
      const client = clientFor(config);
      const projectId = requireProject(config);
      const { create, existing } = await planFlags(client, projectId, declaredFlags(target));
      for (const name of existing) console.log(pc.dim(`  ${name} already exists in Flagsmith`));
      if (create.length > 0) {
        for (const f of create) console.log(`  will create ${pc.bold(f.name)}: ${f.variants ? `"${f.value}" with variant${f.variants.length > 1 ? 's' : ''} ${f.variants.map((v) => `"${v}"`).join(', ')}` : f.enabled ? 'on' : 'off'}`);
        if (await confirm('Create them?', opts.yes)) {
          const created = await createFlags(client, projectId, create);
          console.log(`${pc.green('✓')} Created ${created.join(', ')} in Flagsmith.`);
        }
      }
    }
    console.log(`\nNext:\n  cd ${dir}\n  cp .env.example .env    # fill in the keys\n  npm install && npm start\n  npx flagsweep audit .   # the code and Flagsmith, checked against each other`);
  });

// ---- review ------------------------------------------------------------------

program.command('review')
  .description('Review a branch: find risky changes (money, sign-in, deleting data, outside services, large) that ship without a flag, and write the flagged version, with the old code as the fallback.')
  .argument('[root]', 'repository root', '.')
  .option('--base <ref>', 'branch to compare with', 'origin/main')
  .addOption(new Option('--format <format>', 'output format').choices(['text', 'markdown']).default('text'))
  .option('--output <file>', 'write the review to a file (appends, so it can follow an audit report)')
  .option('--write', 'put each suggestion into the files (review the diff before committing)')
  .option('--fail-on-risky', 'exit 1 when a risky change is not behind a flag')
  .action(async (root: string, opts) => {
    const { applySuggestions, changedFiles, renderReview, reviewChanges } = await import('./review/index.js');
    const absolute = path.resolve(root);
    const files = changedFiles(absolute, opts.base);
    const findings = reviewChanges(files, scan(absolute).references);
    const report = renderReview(findings, { markdown: opts.format === 'markdown' });
    if (opts.output) {
      const { appendFileSync } = await import('node:fs');
      appendFileSync(opts.output, `\n\n${report}\n`);
    } else {
      console.log(report);
    }
    if (opts.write) {
      const written = applySuggestions(absolute, findings, files);
      console.log(written.length > 0 ? pc.green(`\nUpdated ${written.join(', ')}. Review the diff, then roll the flags out with flagsweep rollout.`) : pc.dim('\nNothing to write.'));
    }
    if (opts.failOnRisky && findings.some((f) => !f.gated)) process.exitCode = 1;
  });

// ---- rollout -----------------------------------------------------------------

withConnection(program.command('rollout'))
  .description('Gradual rollout, one step at a time: turn a flag on for a percentage of users (0 rolls back, 100 finishes). Checked against the code first; asks before changing anything.')
  .argument('<flag>', 'flag name')
  .argument('<percent>', 'share of users who get it on after this step', parseInteger)
  .argument('[roots...]', 'repository roots', ['.'])
  .requiredOption('--env <name>', 'environment')
  .option('--yes', 'do not ask before applying')
  .action(async (flag: string, percent: number, roots: string[], opts) => {
    const { applyRollout, planRollout, renderRolloutPlan } = await import('./rollout/plan.js');
    const config = configFrom(roots, opts);
    const client = clientFor(config);
    const projectId = requireProject(config);
    const plan = await planRollout({ flag, environment: opts.env, percent }, { client, projectId, scan: scanAll(config.roots, { exclude: config.exclude }) });
    if ('error' in plan) throw new Error(plan.error);
    console.log(renderRolloutPlan(plan));
    if (plan.problems.length > 0) {
      process.exitCode = 1;
      return;
    }
    if (!(await confirm(`\nApply?`, opts.yes))) {
      console.log('Nothing changed.');
      return;
    }
    const now = await applyRollout(plan, client, projectId);
    console.log(pc.green(`Done: ${flag} is on for ${now}% of users in ${plan.current.environment.name}.`));
  });

// ---- dash --------------------------------------------------------------------

withAuditOptions(withConnection(program.command('dash')))
  .description('Terminal dashboard: every flag across environments, with what the code makes of it. Toggle or edit a value; each change is checked against the code before you confirm it.')
  .argument('[roots...]', 'repository roots', ['.'])
  .action(async (roots: string[], opts) => {
    const { runDashboard } = await import('./dash/index.js');
    const config = configFrom(roots, opts);
    await runDashboard({ config, client: clientFor(config), projectId: requireProject(config) });
  });

// ---- user --------------------------------------------------------------------

withConnection(program.command('user'))
  .description('Which flags one user gets, why (default, segment, override, experiment), and what every read in the code does with each value.')
  .argument('<identifier>', 'the identity, as your SDK identifies the user')
  .argument('[roots...]', 'repository roots', ['.'])
  .requiredOption('--env <name>', 'environment')
  .option('--trait <key=value...>', 'traits to evaluate with (segments match on them)')
  .action(async (identifier: string, roots: string[], opts) => {
    const { explainUser, renderUser } = await import('./user/explain.js');
    const config = configFrom(roots, opts);
    const traits = Object.fromEntries(((opts.trait as string[] | undefined) ?? []).map((t) => {
      const [key, ...rest] = t.split('=');
      const raw = rest.join('=');
      return [key!, raw === 'true' ? true : raw === 'false' ? false : /^-?\d+(\.\d+)?$/.test(raw) ? Number(raw) : raw];
    }));
    const result = await explainUser({ client: clientFor(config), projectId: requireProject(config), environment: opts.env, identifier, traits, scan: scanAll(config.roots, { exclude: config.exclude }) });
    if ('error' in result) throw new Error(result.error);
    console.log(renderUser(result));
    if (result.read.some((f) => f.reads.some((r) => !r.ok))) process.exitCode = 1;
  });

// ---- sweep -------------------------------------------------------------------

withAuditOptions(withConnection(program.command('sweep')))
  .description('Remove every finished flag from the code at once, and write the pull request that explains each one. The flag-removal bot behind the GitHub Action.')
  .argument('[roots...]', 'repository roots: several are scanned as one code base', ['.'])
  .option('--write', 'write the changes to disk (otherwise only shows what would change)')
  .option('--only <flags...>', 'only these flags')
  .option('--limit <n>', 'at most this many flags, so the pull request stays reviewable', parseInteger)
  .option('--usage', "include Flagsmith's evaluation counts as evidence (slow: rate limited)")
  .option('--pr-title <file>', 'write the pull request title here')
  .option('--pr-body <file>', 'write the pull request description (Markdown) here')
  .option('--diffs', 'include each diff in the description')
  .action(async (roots: string[], opts) => {
    const { sweep, renderSweep } = await import('./sweep.js');
    const config = configFrom(roots, opts);
    const { audit } = await runAudit(config, { usage: Boolean(opts.usage) });
    const result = sweep(audit, { roots: config.roots, exclude: config.exclude, write: Boolean(opts.write), only: opts.only, limit: opts.limit });
    for (const swept of result.swept) {
      console.log(`${pc.green(opts.write ? '✓ removed' : '• would remove')} ${pc.bold(swept.flag)}: everyone gets ${swept.outcome} (${swept.changes.length} file(s))`);
    }
    for (const skipped of result.skipped) console.log(`${pc.yellow('• left')} ${pc.bold(skipped.flag)}: ${skipped.why.join(' ')}`);
    if (result.swept.length === 0) {
      console.log(pc.dim('No finished flags to remove.'));
      return;
    }
    // GitHub caps a pull request description at 65,536 characters.
    let { title, body } = renderSweep(result, { roots: config.roots, showDiffs: Boolean(opts.diffs) });
    if (body.length > 60_000) body = renderSweep(result, { roots: config.roots }).body;
    if (opts.prTitle) writeFileSync(opts.prTitle, title + '\n');
    if (opts.prBody) writeFileSync(opts.prBody, body);
    if (!opts.write) console.log(pc.dim('\nDry run: nothing written. Re-run with --write to apply.'));
  });

// ---- gate --------------------------------------------------------------------

withConnection(program.command('gate'))
  .description("Guard Flagsmith's own MCP server: as a Claude Code hook, block any flag change from its tools that would break the code, before it reaches Flagsmith.")
  .argument('[roots...]', 'repository roots the code is checked in (default: the session folder)')
  .option('--install', 'add the hook to .claude/settings.json in --dir instead of running it')
  .option('--dir <dir>', 'project folder for --install', '.')
  .option('--npx', 'with --install: run the published package with npx, even from a local build')
  .action(async (roots: string[], opts) => {
    const { GATE_MATCHER, gateCall, hookOutput, parseOfficialCall } = await import('./gate/official.js');
    if (opts.install) {
      const { installGateHook } = await import('./gate/install.js');
      const { fileURLToPath } = await import('node:url');
      const cli = fileURLToPath(import.meta.url);
      const dir = path.resolve(opts.dir as string);
      const result = installGateHook({
        dir,
        roots: (roots.length > 0 ? roots : ['.']).map((r) => path.resolve(r)),
        command: opts.npx || cli.split(path.sep).includes('node_modules') ? { kind: 'npx' } : { kind: 'local', cli },
        matcher: GATE_MATCHER,
      });
      console.log(`${pc.green('✓')} ${result.replaced ? 'Updated' : 'Added'} the Flagsweep gate in ${path.relative(process.cwd(), result.file) || result.file}.`);
      console.log(`Claude Code now checks every flag change made through Flagsmith's MCP server or the Flagsmith CLI against this code first.`);
      console.log(pc.dim(`It reads FLAGSMITH_API_URL, FLAGSMITH_API_KEY and FLAGSMITH_PROJECT_ID from the environment; the file holds no keys.`));
      return;
    }

    // Running as the hook: the tool call arrives as JSON on stdin.
    const chunks: Buffer[] = [];
    for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
    let event: { tool_name?: string; tool_input?: unknown; cwd?: string };
    try {
      event = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
    } catch {
      return; // not a hook event: nothing to judge
    }
    // A shell command: the official Flagsmith CLI changing a flag.
    if (event.tool_name === 'Bash' || event.tool_name === 'PowerShell') {
      const command = String((event.tool_input as { command?: unknown } | undefined)?.command ?? '');
      const { parseCliCalls, officialCallFor } = await import('./gate/cli.js');
      const cliCalls = parseCliCalls(command, process.env);
      if (cliCalls.length === 0) return; // most shell commands: nothing to do, quickly
      let output: string | undefined;
      try {
        const config = configFrom(roots.length > 0 ? roots : [event.cwd ?? '.'], opts);
        const client = clientFor(config);
        const projectId = requireProject(config);
        const references = scanAll(config.roots, { exclude: config.exclude }).references;
        const features = await client.listFeatures(projectId);
        for (const cliCall of cliCalls) {
          if (cliCall.identifier) continue; // one user's override: nothing the code's other users see
          const feature = features.find((f) => f.name === cliCall.feature || String(f.id) === cliCall.feature);
          if (!feature) continue; // the CLI itself reports an unknown flag
          if (!cliCall.environment) {
            output = hookOutput({ decision: 'ask', reason: `Flagsweep couldn't tell which environment "${cliCall.text}" changes (no -e and no FLAGSMITH_ENVIRONMENT), so it couldn't check it against the code.` });
            break;
          }
          let segmentId: number | undefined;
          if (cliCall.segment) {
            const segments = await client.listSegmentsWithRules(projectId);
            segmentId = segments.find((s) => String(s.id) === cliCall.segment || s.name === cliCall.segment)?.id;
          }
          const decision = await gateCall(officialCallFor(cliCall, feature.id, segmentId), { client, projectId, references, ignoreEnvironments: config.ignoreEnvironments, style: 'cli' });
          if (decision.decision !== 'pass') {
            output = hookOutput(decision);
            break;
          }
        }
      } catch (error) {
        output = hookOutput({ decision: 'ask', reason: `Flagsweep couldn't check this Flagsmith CLI command against the code (${(error as Error).message}). Check it yourself before approving.` });
      }
      if (output) process.stdout.write(output + '\n');
      return;
    }

    const call = parseOfficialCall(event.tool_name ?? '', event.tool_input);
    if (!call) return;
    let output: string | undefined;
    try {
      const config = configFrom(roots.length > 0 ? roots : [event.cwd ?? '.'], opts);
      const references = scanAll(config.roots, { exclude: config.exclude }).references;
      output = hookOutput(await gateCall(call, { client: clientFor(config), projectId: requireProject(config), references, ignoreEnvironments: config.ignoreEnvironments }));
    } catch (error) {
      // Never let a failed check pass silently: hand the decision to the person.
      output = hookOutput({ decision: 'ask', reason: `Flagsweep couldn't check this flag change against the code (${(error as Error).message}). Check it yourself before approving.` });
    }
    if (output) process.stdout.write(output + '\n');
  });

// ---- guard -----------------------------------------------------------------

withConnection(program.command('guard'))
  .description('Watch Flagsmith for changes that break the code that reads them: explain each one, tag the flag, optionally roll it back.')
  .argument('[roots...]', 'repository roots: several are scanned as one code base (a web app and its API, say)', ['.'])
  .option('--port <port>', 'port to listen on for Flagsmith webhooks', parseInteger, 8787)
  .option('--register <url>', 'register this URL as a webhook in every environment (with a fresh secret) and remove it on exit')
  .option('--revert', 'put an environment default back the moment a change breaks the code')
  .option('--notify <url>', 'POST {"text": ...} here for each problem (e.g. a Slack incoming webhook)')
  .option('--ignore-env <names...>', 'environments to leave out')
  .option('--describe', "keep each flag's notes in Flagsmith in line with the code (see flagsweep describe)")
  .action(async (roots: string[], opts) => {
    const config = configFrom(roots, opts);
    const secret = process.env.FLAGSWEEP_WEBHOOK_SECRET;
    if (!secret && !opts.register) {
      console.log(pc.yellow('No FLAGSWEEP_WEBHOOK_SECRET: webhooks are not verified. Set it to the secret configured on the Flagsmith webhook, or use --register.'));
    }
    const guard = await startGuard({
      roots: config.roots,
      exclude: config.exclude,
      client: clientFor(config),
      projectId: requireProject(config),
      port: opts.port as number,
      secret,
      register: opts.register as string | undefined,
      revert: Boolean(opts.revert),
      describe: Boolean(opts.describe),
      notify: opts.notify as string | undefined,
      ignoreEnvironments: config.ignoreEnvironments,
    });
    console.log(pc.dim(`Recent events: ${guard.url}/events · Ctrl+C to stop${opts.register ? ' (removes the webhooks it added)' : ''}`));
    const stop = async () => {
      await guard.close();
      process.exit(0);
    };
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
  });

// ---- shared ----------------------------------------------------------------

export async function runAudit(config: ResolvedConfig, extra: { usage?: boolean } = {}): Promise<{ audit: AuditResult; snapshot: Snapshot }> {
  const client = clientFor(config);
  const project = requireProject(config);
  const result = scanAll(config.roots, { exclude: config.exclude });
  const snapshot = await fetchSnapshot(client, project);
  const usage = extra.usage ? await auditUsage(client, project, config, result, snapshot) : undefined;
  const audit = classify(result, snapshot, {
    usage,
    staleDays: config.staleDays,
    ignoreEnvironments: config.ignoreEnvironments,
    threshold: config.threshold,
  });
  return { audit, snapshot };
}

/**
 * Evaluation counts where they matter, within Flagsmith's 5 requests a minute:
 * every flag in the production-like environment, and every environment for
 * flags no code here reads (the ones that could be archived).
 */
async function auditUsage(client: FlagsmithClient, project: number, config: ResolvedConfig, result: ScanResult, snapshot: Snapshot): Promise<UsageData> {
  const ignored = new Set((config.ignoreEnvironments ?? []).map((n) => n.toLowerCase()));
  const environments = snapshot.environments.filter((e) => !ignored.has(e.name.toLowerCase()));
  const production = environments.find((e) => /^prod(uction)?$/i.test(e.name)) ?? environments.find((e) => /prod/i.test(e.name)) ?? environments[environments.length - 1];
  const read = new Set(result.references.map((r) => r.flag));
  const pairs = snapshot.features.filter((f) => !f.is_archived).flatMap((feature) =>
    environments.filter((e) => e === production || !read.has(feature.name)).map((environment) => ({ feature, environment })));
  const cacheFile = path.join(tmpdir(), 'flagsweep', `usage-${createHash('sha256').update(config.apiUrl).digest('hex').slice(0, 12)}.json`);
  return fetchUsage(client, project, {
    pairs,
    cacheFile,
    onProgress: (done, total) => process.stderr.write(`\r  flag analytics: ${done}/${total}${done === total ? '\n' : ''}`),
  });
}

async function pushReferences(config: ResolvedConfig, result: ScanResult): Promise<void> {
  const client = clientFor(config);
  const project = requireProject(config);
  const repositoryUrl = config.repositoryUrl ?? gitRepositoryUrl(config.root);
  if (!repositoryUrl) {
    throw new Error('No repository URL: this folder has no git origin. Pass --repository-url or set repositoryUrl in flagsweep.config.json.');
  }
  const references = dedupe(result.references.map((r) => ({ feature_name: r.flag, file_path: r.file, line_number: r.line })));
  await client.submitCodeReferences(project, { repository_url: repositoryUrl, revision: gitRevision(config.root), code_references: references });
  console.log(pc.green(`Sent ${references.length} code references for ${repositoryUrl} to Flagsmith project ${project}.`));
}

async function confirm(question: string, yes: boolean | undefined): Promise<boolean> {
  if (yes) return true;
  if (!process.stdin.isTTY) throw new Error(`${question} Not asked because this isn't an interactive terminal: pass --yes to confirm.`);
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return /^y(es)?$/i.test((await rl.question(`${question} [y/N] `)).trim());
  } finally {
    rl.close();
  }
}

function colourDiff(diff: string): string {
  return diff.split('\n').map((line) => {
    if (line.startsWith('+++') || line.startsWith('---')) return pc.bold(line);
    if (line.startsWith('+')) return pc.green(line);
    if (line.startsWith('-')) return pc.red(line);
    if (line.startsWith('@@')) return pc.cyan(line);
    return line;
  }).join('\n');
}

function dedupe<T>(items: T[]): T[] {
  const seen = new Set<string>();
  return items.filter((item) => {
    const key = JSON.stringify(item);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function clientFor(config: ResolvedConfig): FlagsmithClient {
  if (!config.auth) throw new Error('Set FLAGSMITH_API_KEY (an organisation master API key) or FLAGSMITH_TOKEN.');
  return new FlagsmithClient({ apiUrl: config.apiUrl, auth: config.auth });
}

function requireProject(config: ResolvedConfig): number {
  if (config.project === undefined) throw new Error('No project: pass --project, set FLAGSMITH_PROJECT_ID, or add "project" to flagsweep.config.json.');
  return config.project;
}

function failed(audit: AuditResult, level: Severity): boolean {
  const order: Severity[] = ['error', 'action', 'info', 'ok'];
  const limit = order.indexOf(level);
  return (audit.setup ?? []).length > 0 || audit.flags.some((f) => order.indexOf(f.severity) <= limit);
}

function parseValue(raw: string): FeatureStateValue {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed === null || ['string', 'number', 'boolean'].includes(typeof parsed)) return parsed as FeatureStateValue;
  } catch {
    // Not JSON: a plain string.
  }
  return raw;
}

function parseInteger(value: string): number {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0) throw new InvalidArgumentError('expected a whole number');
  return n;
}

function parseProbability(value: string): number {
  const n = Number(value);
  if (!(n > 0 && n < 1)) throw new InvalidArgumentError('expected a number between 0 and 1');
  return n;
}

// Text for a person in a terminal wraps to the window; JSON, Markdown and the dashboard stay as they are.
const argv = process.argv.slice(2);
if (!['dash', 'mcp', 'mcp-config'].includes(argv[0] ?? '') && !argv.some((a) => a === '--json' || a === 'json' || a === 'markdown')) wrapConsole();

program.parseAsync().catch((error: unknown) => {
  console.error(pc.red(error instanceof Error ? error.message : String(error)));
  process.exitCode = 2;
});
