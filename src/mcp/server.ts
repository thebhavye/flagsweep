// Flagsweep as an MCP server: AI assistants (Claude, Cursor, Copilot…) can
// check flags, preview value changes against the code, and remove finished
// flags, with a human approving anything that changes code or Flagsmith.
//
// Every change is two steps. A `plan_*` tool works out exactly what would
// happen and returns a plan id; the matching `apply_*` tool carries out that
// plan and nothing else, after the person approves it:
//   - through MCP elicitation, when the client supports it (a yes/no the
//     client shows the person, not the model);
//   - otherwise the apply tools are marked destructive, so clients ask the
//     person before running them, and `--read-only` leaves them out entirely.
// Before applying, the plan is checked again against the current code and
// the current Flagsmith state; if either changed, nothing is applied.

import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import { z } from 'zod';
import { classify, describe, type AuditResult, type FlagReport, type ResolvedState } from '../analyze/classify.js';
import { contractLines, dashboardValue } from '../analyze/contract.js';
import { fetchSnapshot } from '../analyze/snapshot.js';
import { planClean, renderDiff, type FileChange } from '../clean/index.js';
import type { ResolvedConfig } from '../config.js';
import { runDoctor } from '../doctor.js';
import { FlagsmithClient } from '../flagsmith/client.js';
import type { Environment, FeatureStateValue } from '../flagsmith/types.js';
import { plainValue } from '../flagsmith/types.js';
import { explain, type Verdict } from '../guard/evaluate.js';
import { fetchFlagState, previewChange } from '../guard/preview.js';
import { scanAll, uniqueLabels } from '../scan/index.js';
import { applyExperiment, planExperiment, renderExperimentPlan, type ExperimentPlanDetails, type ExperimentRequest } from '../experiment/plan.js';
import { applyRollout, planRollout, renderRolloutPlan, type RolloutPlan } from '../rollout/plan.js';

/** What must not change between planning an experiment and applying it. */
function experimentFingerprint(plan: ExperimentPlanDetails): string {
  return JSON.stringify([plan.environment.id, plan.feature?.id ?? null, plan.options, plan.newOptions, plan.metrics.map((m) => [m.event, m.metricId ?? null]), plan.needsWarehouse, plan.problems]);
}

export interface McpOptions {
  config: ResolvedConfig;
  /** Leave out every tool that changes code or Flagsmith. */
  readOnly?: boolean;
  /** For tests: plans older than this are refused. */
  planTtlMs?: number;
  /** For tests: the Flagsmith client to use instead of one built from the config. */
  client?: FlagsmithClient;
}

type Plan =
  | { kind: 'value'; id: string; created: number; flag: string; environment: Environment; from: { enabled: boolean; value: FeatureStateValue }; to: { enabled: boolean; value: FeatureStateValue }; stateId: number }
  | { kind: 'clean'; id: string; created: number; flag: string; state: ResolvedState; changes: PlannedChange[] }
  | { kind: 'experiment'; id: string; created: number; flag: string; request: ExperimentRequest; fingerprint: string; summary: string }
  | { kind: 'rollout'; id: string; created: number; flag: string; environment: string; percent: number; fingerprint: string }
  | { kind: 'ship'; id: string; created: number; flag: string; plan: import('../experiment/ship.js').ShipPlan };

interface ValuePreview {
  verdict: Verdict;
  /** What the dashboard would store for the typed value. */
  stored: FeatureStateValue;
  /** Nearby values that would work, when this one doesn't. */
  alternatives: string[];
  environment: Environment;
  stateId: number;
  from: { enabled: boolean; value: FeatureStateValue };
}

/** A file change with where it lives: `file` is what's shown (prefixed by repository when there are several), `rel` the path inside `root`. */
type PlannedChange = FileChange & { root: string; rel: string };

const text = (value: string) => ({ content: [{ type: 'text' as const, text: value }] });
const refusal = (value: string) => ({ content: [{ type: 'text' as const, text: value }], isError: true });

export function createFlagsweepServer(options: McpOptions): McpServer {
  const { config } = options;
  const ttl = options.planTtlMs ?? 15 * 60_000;
  const plans = new Map<string, Plan>();
  const server = new McpServer(
    { name: 'flagsweep', version: '0.1.0' },
    {
      instructions: [
        'Flagsweep checks how code reads Flagsmith feature flags against what Flagsmith serves.',
        'Before changing a flag value, call check_value or plan_value_change: Flagsmith stores 12.5 as text, and the Python, Node and web OpenFeature providers read the same value differently, so a value that looks fine can silently break code.',
        'Changes are two steps: a plan_* tool returns a plan id, and the apply_* tool carries out exactly that plan after the person approves it. Never call an apply_* tool without showing the person the plan first.',
        'To set up an A/B test, use plan_experiment, then apply_experiment: it checks the code would measure it (exposures recorded wherever the variant is shown, every variant value handled, every metric event sent). When it refuses, fix the code as it says, then plan again; prefer it to creating experiments with other tools.',
        "If Flagsmith's own MCP server is also connected, call check_value before any of its tools that set a flag's value or enabled state (update_feature_state, create_segment_override and the feature version tools), and send the value typed the way check_value says it is stored: a whole number as {\"type\": \"int\", \"integer_value\": n}, never as text.",
      ].join(' '),
    },
  );

  const client = () => {
    if (options.client) return options.client;
    if (!config.auth) throw new Error('Set FLAGSMITH_API_KEY (an organisation master API key) or FLAGSMITH_TOKEN where the MCP server runs.');
    return new FlagsmithClient({ apiUrl: config.apiUrl, auth: config.auth });
  };
  const project = () => {
    if (config.project === undefined) throw new Error('Set FLAGSMITH_PROJECT_ID where the MCP server runs.');
    return config.project;
  };
  const scanCode = () => scanAll(config.roots, { exclude: config.exclude });
  const audit = async (): Promise<AuditResult> => {
    const snapshot = await fetchSnapshot(client(), project());
    return classify(scanCode(), snapshot, { staleDays: config.staleDays, ignoreEnvironments: config.ignoreEnvironments, threshold: config.threshold });
  };
  const store = (plan: Plan) => {
    for (const [id, old] of plans) if (Date.now() - old.created > ttl) plans.delete(id);
    plans.set(plan.id, plan);
  };
  const take = (id: string): Plan | undefined => {
    const plan = plans.get(id);
    if (!plan || Date.now() - plan.created > ttl) return undefined;
    return plan;
  };

  /** The person's yes, through the client, when it can ask. */
  const approve = async (message: string): Promise<'approved' | 'declined' | 'unanswered' | 'unsupported'> => {
    if (!server.server.getClientCapabilities()?.elicitation) return 'unsupported';
    let result;
    try {
      result = await server.server.elicitInput({
      message,
      requestedSchema: {
        type: 'object',
        properties: { approve: { type: 'boolean', title: 'Apply this change', description: 'Yes to apply exactly the plan shown; no to leave everything as it is.' } },
        required: ['approve'],
      },
      });
    } catch {
      return 'unanswered';
    }
    // "cancel" means the prompt was dismissed or never shown (a client with no
    // one at the screen, such as a headless run): not the person saying no.
    if (result.action === 'cancel') return 'unanswered';
    return result.action === 'accept' && result.content?.approve === true ? 'approved' : 'declined';
  };

  // ---- read-only ------------------------------------------------------------

  server.registerTool('audit', {
    title: 'Audit flags',
    description: 'Every flag the code reads or Flagsmith defines, classified: mismatch (code and Flagsmith disagree), missing, archived, stale, concluded (experiment has a winner), unused, live, permanent. With reasons, blockers and file:line for each problem.',
    inputSchema: { status: z.enum(['all', 'problems', 'removable']).optional().describe('problems: errors only; removable: stale or concluded without blockers. Default all.') },
    annotations: { readOnlyHint: true, openWorldHint: true },
  }, async ({ status }) => {
    const result = await audit();
    const pick = (f: FlagReport) => status === 'problems' ? f.severity === 'error'
      : status === 'removable' ? (f.status === 'stale' || f.status === 'concluded') && f.blockers.length === 0 && f.mismatches.length === 0
        : true;
    const flags = result.flags.filter(pick);
    const lines = [`Project "${result.project.name}": ${flags.length} flag(s)${status && status !== 'all' ? ` (${status})` : ''}.`, ''];
    for (const f of flags) lines.push(summarise(f), '');
    for (const w of result.warnings) lines.push(`Warning: ${w}`);
    return text(lines.join('\n').trim());
  });

  server.registerTool('explain_flag', {
    title: 'Explain a flag',
    description: 'Where the code reads one flag, what each read needs from its value, what Flagsmith serves now, and its status.',
    inputSchema: { flag: z.string().describe('The flag name') },
    annotations: { readOnlyHint: true, openWorldHint: true },
  }, async ({ flag }) => {
    const result = await audit();
    const report = result.flags.find((f) => f.flag === flag);
    if (!report) return refusal(`"${flag}" is neither read in the code nor defined in Flagsmith.`);
    const scan = scanCode();
    const contract = contractLines(scan.references.filter((r) => r.flag === flag), { wrappers: scan.wrappers, exposureHook: scan.exposureHook ?? false });
    return text([summarise(report), '', 'What the code needs:', ...(contract.length > 0 ? contract : ['(not read in this code)'])].join('\n'));
  });

  server.registerTool('check_value', {
    title: 'Check a value before saving it',
    description: 'Would setting this flag to this value (in one environment) break the code that reads it? Types the value the way the Flagsmith dashboard does (25 is a number, 12.5 is text) and checks every read, across languages and OpenFeature providers. Changes nothing.',
    inputSchema: {
      flag: z.string(),
      value: z.string().describe('The value as it would be typed in the dashboard'),
      environment: z.string().describe('Environment name, e.g. Production'),
      enabled: z.boolean().optional().describe('Whether the flag would be on. Default true.'),
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
  }, async ({ flag, value, environment, enabled }) => {
    const preview = await previewValue(flag, value, environment, enabled ?? true);
    if ('error' in preview) return refusal(preview.error);
    return text(renderVerdict(preview.verdict, preview.stored, preview.alternatives));
  });

  server.registerTool('doctor', {
    title: 'Check the setup',
    description: 'Is everything Flagsweep needs in place: the Flagsmith connection, the code it can see, OpenFeature providers, flag analytics. Each problem comes with its fix.',
    inputSchema: {},
    annotations: { readOnlyHint: true, openWorldHint: true },
  }, async () => {
    const checks = await runDoctor({ client: client(), apiUrl: config.apiUrl, projectId: config.project, hasAuth: Boolean(config.auth), scan: scanCode() });
    const mark = { ok: '✓', warn: '!', fail: '✗', info: '·' } as const;
    return text(checks.map((c) => `${mark[c.status]} ${c.name}: ${c.detail}${c.fix ? `\n    → ${c.fix}` : ''}`).join('\n'));
  });

  server.registerTool('explain_user', {
    title: 'Which flags a user sees, and why',
    description: 'For one user (identity): every flag the code reads, the value they get, why (environment default, segment override, identity override, experiment variant, percentage split), and what each read in the code does with that value, including reads that silently fall back to a default or miss an experiment exposure. Use it for "why does this customer see X?". Changes nothing.',
    inputSchema: {
      identifier: z.string().describe('The identity, as the SDK identifies the user'),
      environment: z.string(),
      traits: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional().describe('Traits to evaluate with; segments match on them'),
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
  }, async ({ identifier, environment, traits }) => {
    const { explainUser, renderUser } = await import('../user/explain.js');
    const result = await explainUser({ client: client(), projectId: project(), environment, identifier, traits, scan: scanCode() });
    return 'error' in result ? refusal(result.error) : text(renderUser(result));
  });

  server.registerTool('review_changes', {
    title: 'Review a branch for risky changes not behind a flag',
    description: 'Compare the working tree with a base branch and list changes that touch money, sign-in, deleting data or outside services (or are large) and ship without a flag, each with the flagged version of the function: the new code behind a new flag, the old code as the fallback. Use before opening a pull request. Changes nothing; apply a suggestion with your own edit, then roll the flag out with plan_rollout.',
    inputSchema: { base: z.string().default('origin/main').describe('Branch to compare with, e.g. "main" or "origin/main"') },
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, async ({ base }) => {
    const { changedFiles, renderReview, reviewChanges } = await import('../review/index.js');
    const sections: string[] = [];
    for (const root of config.roots) {
      try {
        const findings = reviewChanges(changedFiles(root, base), scanAll([root], { exclude: config.exclude }).references);
        sections.push((config.roots.length > 1 ? `${path.basename(root)}:\n` : '') + renderReview(findings, { markdown: true }));
      } catch (error) {
        sections.push(`${path.basename(root)}: couldn't compare with ${base} (${(error as Error).message.split('\n')[0]}).`);
      }
    }
    return text(sections.join('\n\n'));
  });

  // ---- plans ----------------------------------------------------------------

  server.registerTool('plan_value_change', {
    title: 'Plan a flag value change',
    description: 'Check a new value for a flag in one environment against the code, and if nothing breaks, return a plan id for apply_value_change. If it would break the code, explains why and suggests values that work instead. Changes nothing.',
    inputSchema: { flag: z.string(), value: z.string().describe('The value as it would be typed in the dashboard'), environment: z.string(), enabled: z.boolean().optional() },
    annotations: { readOnlyHint: true, openWorldHint: true },
  }, async ({ flag, value, environment, enabled }) => {
    const preview = await previewValue(flag, value, environment, enabled ?? true);
    if ('error' in preview) return refusal(preview.error);
    const report = renderVerdict(preview.verdict, preview.stored, preview.alternatives);
    if (preview.verdict.introduced.length > 0) return refusal(`${report}\n\nNo plan: this value would break the code above.`);
    if (preview.environment.use_v2_feature_versioning) return refusal(`${report}\n\nNo plan: ${environment} uses feature versioning; publish a new version in the dashboard instead.`);
    const content = JSON.stringify([flag, preview.environment.id, preview.from, { enabled: enabled ?? true, value: preview.stored }]);
    const id = `value-${hash(content)}`;
    store({ kind: 'value', id, created: Date.now(), flag, environment: preview.environment, from: preview.from, to: { enabled: enabled ?? true, value: preview.stored }, stateId: preview.stateId });
    return text(`${report}\n\nPlan ${id}: set ${flag} in ${environment} from ${show(preview.from)} to ${show({ enabled: enabled ?? true, value: preview.stored })}. Show this to the person; apply_value_change carries it out after they approve.`);
  });

  server.registerTool('plan_clean', {
    title: 'Plan removing a finished flag from the code',
    description: 'For a flag that is stale (every user gets the same thing) or whose experiment has a winner: the exact diff that removes it from the code, keeping what users get today. Returns a plan id for apply_clean. Refuses flags still in use, or that the code and Flagsmith disagree about. Changes nothing.',
    inputSchema: { flag: z.string() },
    annotations: { readOnlyHint: true, openWorldHint: true },
  }, async ({ flag }) => {
    const result = await audit();
    const report = result.flags.find((f) => f.flag === flag);
    if (!report) return refusal(`"${flag}" is neither read in the code nor defined in Flagsmith.`);
    if (report.status !== 'stale' && report.status !== 'concluded') return refusal(`Not removing "${flag}": it is ${report.status}.\n${report.reasons.join('\n')}`);
    if (report.blockers.length > 0) return refusal(`Not removing "${flag}" yet:\n${report.blockers.map((b) => `! ${b}`).join('\n')}`);
    if (!report.resolved) return refusal(`Flagsmith doesn't give "${flag}" one value for everyone.`);
    const changes = cleanChanges(flag, report.resolved);
    if ('error' in changes) return refusal(changes.error);
    if (changes.changes.length === 0) return refusal(`Nothing to rewrite for "${flag}".${changes.refusals.length > 0 ? `\nLeft in place:\n${changes.refusals.join('\n')}` : ''}`);
    const id = `clean-${hash(JSON.stringify([flag, changes.changes.map((c) => [c.root, c.rel, c.before, c.after])]))}`;
    store({ kind: 'clean', id, created: Date.now(), flag, state: report.resolved, changes: changes.changes });
    const head = report.resolved.variant
      ? `Removing "${flag}": shipping the winning variant "${report.resolved.variant}" to everyone.`
      : `Removing "${flag}": everyone keeps getting ${describe(report.resolved)}.`;
    return text([
      head,
      ...report.reasons,
      '',
      ...changes.changes.map((c) => renderDiff(c)),
      ...(changes.refusals.length > 0 ? ['Left in place:', ...changes.refusals] : []),
      `Plan ${id}: ${changes.changes.length} file(s). Show the diff to the person; apply_clean writes exactly this after they approve.`,
    ].join('\n'));
  });

  const experimentRequestSchema = {
    flag: z.string().describe('The flag whose value is tested, e.g. "buy_button"'),
    control: z.string().describe('The value everyone outside the variants gets, e.g. "checkout"'),
    variants: z.array(z.string()).min(1).describe('The values tested against the control, e.g. ["buy_now"]'),
    metric_events: z.array(z.string()).min(1).describe('Events whose occurrence is measured, e.g. ["purchase"]: the code must send them with trackEvent()'),
    environment: z.string().describe('Environment to run it in, e.g. "Production"'),
    name: z.string().optional(),
    hypothesis: z.string().optional().describe('What you expect and why, e.g. "Saying Buy now makes more people buy"'),
  };
  const toRequest = (args: { flag: string; control: string; variants: string[]; metric_events: string[]; environment: string; name?: string; hypothesis?: string }): ExperimentRequest => ({
    flag: args.flag, control: args.control, variants: args.variants, environment: args.environment, name: args.name, hypothesis: args.hypothesis,
    metrics: args.metric_events.map((event) => ({ event })),
  });
  const planFor = (request: ExperimentRequest) => planExperiment(request, { client: client(), projectId: project(), scan: scanCode(), roots: config.roots, exclude: config.exclude });

  server.registerTool('plan_experiment', {
    title: 'Plan an A/B test, checked against the code',
    description: 'Set up a Flagsmith experiment from a request, after checking the code would actually measure it: something reads the flag, every read that shows the variant records an exposure (otherwise those users are silently left out of the results), the code handles each variant value, and the code sends each metric event. Refuses with what to change if not; otherwise returns a plan id for apply_experiment. Changes nothing.',
    inputSchema: experimentRequestSchema,
    annotations: { readOnlyHint: true, openWorldHint: true },
  }, async (args) => {
    const request = toRequest(args);
    const plan = await planFor(request);
    if ('error' in plan) return refusal(plan.error);
    const summary = renderExperimentPlan(plan);
    if (plan.problems.length > 0) return refusal(`${summary}\n\nNo plan: fix the above, then call plan_experiment again.`);
    const fingerprint = experimentFingerprint(plan);
    const id = `experiment-${hash(JSON.stringify([request, fingerprint]))}`;
    store({ kind: 'experiment', id, created: Date.now(), flag: request.flag, request: plan.request, fingerprint, summary });
    return text(`${summary}\n\nPlan ${id}. Show this to the person; apply_experiment creates and starts it after they approve.`);
  });

  const rolloutFingerprint = (plan: RolloutPlan) => JSON.stringify([plan.current.percent, plan.current.defaultOn, plan.current.feature?.id ?? null, plan.current.segment?.id ?? null, plan.current.overrideInEnvironment, plan.problems]);

  server.registerTool('plan_rollout', {
    title: 'Plan one step of a gradual rollout',
    description: 'Roll a flag out to a percentage of users in one environment, one step at a time (for example 5, 25, 50, then 100), or back to 0 to roll back. Checks the code reads the flag and that turning it on breaks no read. Creates the flag if needed. Returns a plan id for apply_rollout. Typical use: after putting a new feature behind a flag in the code. Changes nothing.',
    inputSchema: { flag: z.string(), environment: z.string(), percent: z.number().min(0).max(100).describe('Share of users who get the flag on after this step; 0 rolls back, 100 finishes') },
    annotations: { readOnlyHint: true, openWorldHint: true },
  }, async ({ flag, environment, percent }) => {
    const plan = await planRollout({ flag, environment, percent }, { client: client(), projectId: project(), scan: scanCode() });
    if ('error' in plan) return refusal(plan.error);
    const summary = renderRolloutPlan(plan);
    if (plan.problems.length > 0) return refusal(`${summary}\n\nNo plan.`);
    const fingerprint = rolloutFingerprint(plan);
    const id = `rollout-${hash(JSON.stringify([flag, environment, plan.target, fingerprint]))}`;
    store({ kind: 'rollout', id, created: Date.now(), flag, environment, percent: plan.target, fingerprint });
    return text(`${summary}\n\nPlan ${id}. Show this to the person; apply_rollout carries it out after they approve.`);
  });

  server.registerTool('experiment_results', {
    title: 'Explain an experiment',
    description: "One page on an experiment on a flag: hypothesis, split, whether the numbers can be trusted (sample ratio mismatch, reads in the code that record no exposure), each variant's users, conversions, rate, lift, interval and chance to beat control, and the decision with the next step. Use it for \"how is the test doing?\" or \"is there a winner?\". Changes nothing.",
    inputSchema: { flag: z.string(), environment: z.string(), experiment_id: z.number().int().optional().describe('Default: the running experiment, else the latest') },
    annotations: { readOnlyHint: true, openWorldHint: true },
  }, async ({ flag, environment, experiment_id }) => {
    const { buildReport, renderReport } = await import('../experiment/report.js');
    const report = await buildReport({ flag, environment, experimentId: experiment_id, threshold: config.threshold }, { client: client(), projectId: project(), scan: scanCode() });
    return 'error' in report ? refusal(report.error) : text(renderReport(report, config.threshold));
  });

  server.registerTool('plan_ship_winner', {
    title: "Plan shipping an experiment's winner",
    description: "Decide a running experiment's winner from Flagsmith's results (95% chance to win, no sample ratio mismatch) and plan rolling it out to everyone. Refuses when there's no clear winner, or when a read in the code shows the variant without recording an exposure (the results would leave those users out). Returns a plan id for apply_ship_winner. Changes nothing.",
    inputSchema: { flag: z.string(), environment: z.string() },
    annotations: { readOnlyHint: true, openWorldHint: true },
  }, async ({ flag, environment }) => {
    const { planShip, renderShipPlan } = await import('../experiment/ship.js');
    const plan = await planShip({ flag, environment, threshold: config.threshold }, { client: client(), projectId: project(), scan: scanCode() });
    if ('error' in plan) return refusal(plan.error);
    const summary = renderShipPlan(plan);
    if (plan.problems.length > 0) return refusal(`${summary}\n\nNo plan.`);
    const id = `ship-${hash(JSON.stringify([flag, plan.environment.id, plan.experiment.id, plan.winner]))}`;
    store({ kind: 'ship', id, created: Date.now(), flag, plan });
    return text(`${summary}\n\nPlan ${id}. Show this to the person; apply_ship_winner ships it after they approve.`);
  });

  // ---- changes, with approval -------------------------------------------------

  if (!options.readOnly) {
    server.registerTool('apply_value_change', {
      title: 'Apply a planned flag value change',
      description: 'Set a flag value in Flagsmith exactly as a plan from plan_value_change describes, after the person approves. Refuses if the flag changed in Flagsmith since the plan was made.',
      inputSchema: { plan_id: z.string() },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    }, async ({ plan_id }) => {
      const plan = take(plan_id);
      if (!plan || plan.kind !== 'value') return refusal(`No current value plan "${plan_id}". Plans last ${Math.round(ttl / 60_000)} minutes, inside this running MCP server: a restarted server (or a new non-interactive run) starts with none. Call plan_value_change again.`);
      const decision = await approve(`Set ${plan.flag} in ${plan.environment.name} from ${show(plan.from)} to ${show(plan.to)}? Flagsweep checked this value against every read of the flag in the code.`);
      if (decision === 'declined') return refusal('The person declined. Nothing was changed.');
      if (decision === 'unanswered') return refusal('No one answered the approval prompt: it was dismissed, or the client could not show it (a headless or non-interactive run cannot). Nothing was changed. The plan is still valid; ask the person to approve it in an interactive session.');
      const states = await client().listAllFeatureStates(plan.environment.id);
      const current = states.find((s) => s.id === plan.stateId);
      if (!current || current.enabled !== plan.from.enabled || plainValue(current.feature_state_value) !== plan.from.value) {
        plans.delete(plan.id);
        return refusal(`${plan.flag} changed in ${plan.environment.name} since the plan was made. Nothing was changed; plan again.`);
      }
      await client().updateFeatureState(plan.environment.api_key, plan.stateId, { enabled: plan.to.enabled, feature_state_value: plan.to.value });
      plans.delete(plan.id);
      return text(`Done: ${plan.flag} in ${plan.environment.name} is now ${show(plan.to)}.${decision === 'unsupported' ? ' (Approved through the client\'s tool permission prompt.)' : ' (Approved by the person.)'}`);
    });

    server.registerTool('apply_clean', {
      title: 'Apply a planned flag removal',
      description: 'Write exactly the diff a plan from plan_clean showed, after the person approves. Refuses if any of those files changed since the plan was made. Doesn\'t commit, and doesn\'t archive the flag in Flagsmith.',
      inputSchema: { plan_id: z.string() },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    }, async ({ plan_id }) => {
      const plan = take(plan_id);
      if (!plan || plan.kind !== 'clean') return refusal(`No current clean plan "${plan_id}". Plans last ${Math.round(ttl / 60_000)} minutes, inside this running MCP server: a restarted server (or a new non-interactive run) starts with none. Call plan_clean again.`);
      const decision = await approve(`Remove the flag ${plan.flag} from ${plan.changes.length} file(s): ${plan.changes.map((c) => c.file).join(', ')}? This writes exactly the diff shown.`);
      if (decision === 'declined') return refusal('The person declined. Nothing was written.');
      if (decision === 'unanswered') return refusal('No one answered the approval prompt: it was dismissed, or the client could not show it (a headless or non-interactive run cannot). Nothing was written. The plan is still valid; ask the person to approve it in an interactive session.');
      for (const change of plan.changes) {
        if (readFileSync(path.join(change.root, change.rel), 'utf8') !== change.before) {
          plans.delete(plan.id);
          return refusal(`${change.file} changed since the plan was made. Nothing was written; plan again.`);
        }
      }
      for (const change of plan.changes) writeFileSync(path.join(change.root, change.rel), change.after);
      plans.delete(plan.id);
      return text(`Updated ${plan.changes.length} file(s): ${plan.changes.map((c) => c.file).join(', ')}. Nothing is committed. Next: review and commit, then run flagsweep scan --push, and once deployed, archive the flag.`);
    });

    server.registerTool('apply_ship_winner', {
      title: "Ship an experiment's winner",
      description: 'Roll out the winner a plan from plan_ship_winner chose, after the person approves: everyone in the experiment and the environment default get it, the experiment is completed, and real evaluations confirm every user gets it.',
      inputSchema: { plan_id: z.string() },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    }, async ({ plan_id }) => {
      const stored = take(plan_id);
      if (!stored || stored.kind !== 'ship') return refusal(`No current ship plan "${plan_id}". Call plan_ship_winner again.`);
      const { plan } = stored;
      const decision = await approve(`Ship ${JSON.stringify(plan.value)} (${plan.winner}) of ${plan.flag} to everyone in ${plan.environment.name}, and complete experiment "${plan.experiment.name}"?`);
      if (decision === 'declined') return refusal('The person declined. Nothing was changed.');
      if (decision === 'unanswered') return refusal('No one answered the approval prompt. Nothing was changed; the plan is still valid.');
      const { applyShip } = await import('../experiment/ship.js');
      const check = await applyShip(plan, client());
      plans.delete(stored.id);
      const ok = check.got === check.of;
      return ok
        ? text(`Shipped: ${check.got} of ${check.of} sampled users get ${JSON.stringify(plan.value)}, and experiment "${plan.experiment.name}" is completed. Every user gets one value now, so the flag's code branch is dead: plan_clean removes it.${decision === 'unsupported' ? ' (Approved through the client\'s tool permission prompt.)' : ' (Approved by the person.)'}`)
        : refusal(`Shipped, but only ${check.got} of ${check.of} sampled users get ${JSON.stringify(plan.value)}: ${JSON.stringify(check.values)}. Check the flag's segment overrides in Flagsmith.`);
    });

    server.registerTool('apply_rollout', {
      title: 'Apply a planned rollout step',
      description: 'Carry out exactly the rollout step a plan from plan_rollout describes, after the person approves. Refuses if the flag or the code changed since the plan was made.',
      inputSchema: { plan_id: z.string() },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    }, async ({ plan_id }) => {
      const plan = take(plan_id);
      if (!plan || plan.kind !== 'rollout') return refusal(`No current rollout plan "${plan_id}". Plans last ${Math.round(ttl / 60_000)} minutes, inside this running MCP server. Call plan_rollout again.`);
      const decision = await approve(plan.percent === 0
        ? `Roll back ${plan.flag} in ${plan.environment}: off for everyone?`
        : `Roll ${plan.flag} out to ${plan.percent}% of users in ${plan.environment}?`);
      if (decision === 'declined') return refusal('The person declined. Nothing was changed.');
      if (decision === 'unanswered') return refusal('No one answered the approval prompt: it was dismissed, or the client could not show it (a headless or non-interactive run cannot). Nothing was changed. The plan is still valid; ask the person to approve it in an interactive session.');
      const now = await planRollout({ flag: plan.flag, environment: plan.environment, percent: plan.percent }, { client: client(), projectId: project(), scan: scanCode() });
      if ('error' in now || rolloutFingerprint(now) !== plan.fingerprint) {
        plans.delete(plan.id);
        return refusal('The flag or the code changed since the plan was made. Nothing was changed; call plan_rollout again.');
      }
      const percent = await applyRollout(now, client(), project());
      plans.delete(plan.id);
      return text(`Done: ${plan.flag} is on for ${percent}% of users in ${plan.environment}.${percent > 0 && percent < 100 ? ' Watch it, then plan the next step; plan 0% to roll back.' : ''}${decision === 'unsupported' ? ' (Approved through the client\'s tool permission prompt.)' : ' (Approved by the person.)'}`);
    });

    server.registerTool('apply_experiment', {
      title: 'Create and start a planned experiment',
      description: 'Create and start exactly the experiment a plan from plan_experiment describes, after the person approves: the flag and its variants if missing, the metrics, the experiment. Refuses if the code or Flagsmith changed since the plan was made.',
      inputSchema: { plan_id: z.string() },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    }, async ({ plan_id }) => {
      const plan = take(plan_id);
      if (!plan || plan.kind !== 'experiment') return refusal(`No current experiment plan "${plan_id}". Plans last ${Math.round(ttl / 60_000)} minutes, inside this running MCP server: a restarted server (or a new non-interactive run) starts with none. Call plan_experiment again.`);
      const { request } = plan;
      const decision = await approve(`Start the experiment on ${request.flag} in ${request.environment}: ${request.variants.join(', ')} against ${request.control}, measured by ${request.metrics.map((m) => m.event).join(', ')}? Users will start seeing the variants.`);
      if (decision === 'declined') return refusal('The person declined. Nothing was changed.');
      if (decision === 'unanswered') return refusal('No one answered the approval prompt: it was dismissed, or the client could not show it (a headless or non-interactive run cannot). Nothing was changed. The plan is still valid; ask the person to approve it in an interactive session.');
      const now = await planFor(request);
      if ('error' in now || now.problems.length > 0 || experimentFingerprint(now) !== plan.fingerprint) {
        plans.delete(plan.id);
        return refusal(`The code or Flagsmith changed since the plan was made. Nothing was changed; call plan_experiment again.${'error' in now ? `\n${now.error}` : now.problems.length > 0 ? `\n${now.problems.map((p) => `✗ ${p}`).join('\n')}` : ''}`);
      }
      const experiment = await applyExperiment(now, client(), project());
      plans.delete(plan.id);
      return text(`Started experiment #${experiment.id} "${experiment.name}" on ${request.flag} in ${request.environment} (${experiment.status}).${decision === 'unsupported' ? ' (Approved through the client\'s tool permission prompt.)' : ' (Approved by the person.)'} Results appear in the Flagsmith dashboard once traffic arrives; flagsweep audit reports when there's a winner.`);
    });
  }

  return server;

  // ---- helpers ----------------------------------------------------------------

  async function previewValue(flag: string, typed: string, environmentName: string, enabled: boolean): Promise<{ error: string } | ValuePreview> {
    const references = scanCode().references.filter((r) => r.flag === flag);
    const state = await fetchFlagState(client(), project(), flag, config.ignoreEnvironments);
    if (!state) return { error: `No flag named "${flag}" in this project.` };
    const environment = state.environments.find((e) => e.name.toLowerCase() === environmentName.toLowerCase());
    if (!environment) return { error: `No environment "${environmentName}". Environments: ${state.environments.map((e) => e.name).join(', ')}.` };
    const current = (state.states.get(environment.id) ?? []).find((s) => s.identity === null && s.feature_segment === null);
    if (!current) return { error: `"${flag}" has no state in ${environment.name}.` };
    const stored = dashboardValue(typed);
    const verdict = previewChange(references, state, { environment, enabled, value: stored });
    // Suggest nearby values that work, for a number that doesn't.
    const alternatives: string[] = [];
    if (verdict.introduced.length > 0 && /^-?\d*\.\d+$/.test(typed.trim())) {
      const n = Number(typed);
      for (const candidate of [...new Set([Math.floor(n), Math.ceil(n)])].map(String)) {
        if (previewChange(references, state, { environment, enabled, value: dashboardValue(candidate) }).introduced.length === 0) alternatives.push(candidate);
      }
    }
    return { verdict, stored, alternatives, environment, stateId: current.id, from: { enabled: current.enabled, value: plainValue(current.feature_state_value) } };
  }

  function cleanChanges(flag: string, state: ResolvedState): { changes: PlannedChange[]; refusals: string[] } | { error: string } {
    const labels = uniqueLabels(config.roots);
    const changes: PlannedChange[] = [];
    const refusals: string[] = [];
    config.roots.forEach((root, i) => {
      const result = planClean(root, flag, state, { exclude: config.exclude });
      const prefix = config.roots.length > 1 ? `${labels[i]}/` : '';
      changes.push(...result.changes.map((c) => ({ ...c, root, rel: c.file, file: prefix + c.file })));
      refusals.push(...result.refusals.map((r) => `${prefix}${r.file}:${r.line} ${r.reason}`));
    });
    return { changes, refusals };
  }
}

/** Run the server over stdio (or another transport, for tests). */
export async function serveMcp(options: McpOptions, transport: Transport = new StdioServerTransport()): Promise<McpServer> {
  const server = createFlagsweepServer(options);
  await server.connect(transport);
  return server;
}

function summarise(f: FlagReport): string {
  const lines = [`${f.flag}: ${f.status}${f.mismatches.length > 0 ? ' (MISMATCH)' : ''}`];
  for (const m of f.mismatches) lines.push(`  ✗ ${m.file}:${m.line} ${m.message}${m.hint ? ` ${m.hint}` : ''}`);
  for (const r of f.reasons) lines.push(`  ${r}`);
  for (const b of f.blockers) lines.push(`  ! ${b}`);
  for (const r of f.references.slice(0, 5)) lines.push(`  read at ${r.file}:${r.line} ${r.method}()`);
  if (f.references.length > 5) lines.push(`  … and ${f.references.length - 5} more reads`);
  return lines.join('\n');
}

function renderVerdict(verdict: Verdict, stored: FeatureStateValue, alternatives: string[]): string {
  const as = typeof stored === 'string' ? `the text ${JSON.stringify(stored)}` : `the ${typeof stored} ${JSON.stringify(stored)}`;
  if (verdict.unread) return `The dashboard would store this as ${as}. "${verdict.flag}" isn't read in this code, so nothing here can break.`;
  if (verdict.introduced.length === 0) {
    return `The dashboard would store this as ${as}. Safe: every read of ${verdict.flag} in the code handles it.${verdict.current.length > 0 ? ` (${verdict.current.length} existing mismatch(es) remain; see audit.)` : ''}`;
  }
  return [
    `The dashboard would store this as ${as}. It would break the code:`,
    explain(verdict).split('\n').slice(1).join('\n'),
    ...(alternatives.length > 0 ? [`Values that work instead: ${alternatives.join(', ')}.`] : []),
  ].join('\n');
}

function show(state: { enabled: boolean; value: FeatureStateValue }): string {
  return `${state.enabled ? 'on' : 'off'}${state.value === null || state.value === '' ? '' : ` ${JSON.stringify(state.value)}`}`;
}

function hash(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 12);
}
