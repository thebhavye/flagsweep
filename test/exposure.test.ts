import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { classify } from '../src/analyze/classify.js';
import { recordsExposure, unexposedReads } from '../src/analyze/exposure.js';
import { scan } from '../src/scan/index.js';
import type { Wrapper } from '../src/scan/types.js';
import { SnapshotBuilder, option, ref, results, scanOf } from './helpers.js';

const none = { wrappers: [] as Wrapper[], exposureHook: false };

describe('which reads record an exposure', () => {
  it('counts getExperimentFlag, useExperiment, get_experiment_flag and explicit tracking', () => {
    for (const method of ['getExperimentFlag', 'useExperiment', 'get_experiment_flag', 'trackExposureEvent', 'track_exposure_event']) {
      expect(recordsExposure({ method }, none)).toBe(true);
    }
    for (const method of ['getValue', 'hasFeature', 'useFlags', 'getFeatureValue', 'getFlag', 'get_feature_value', 'getStringValue']) {
      expect(recordsExposure({ method }, none)).toBe(false);
    }
  });

  it('follows wrappers to the SDK call they make', () => {
    const wrappers: Wrapper[] = [
      { name: 'variantOf', read: 'flag', argIndex: 0, wraps: 'getExperimentFlag', file: 'a.ts', line: 1 },
      { name: 'buttonCopy', read: 'flag', argIndex: 0, wraps: 'variantOf', file: 'a.ts', line: 5 },
      { name: 'valueOf', read: 'value', argIndex: 0, wraps: 'getValue', file: 'a.ts', line: 9 },
    ];
    expect(recordsExposure({ method: 'buttonCopy' }, { wrappers, exposureHook: false })).toBe(true);
    expect(recordsExposure({ method: 'valueOf' }, { wrappers, exposureHook: false })).toBe(false);
  });

  it("counts web OpenFeature reads once the provider's exposure hook is installed", () => {
    expect(recordsExposure({ method: 'useStringFlagValue', runtime: 'web' }, none)).toBe(false);
    expect(recordsExposure({ method: 'useStringFlagValue', runtime: 'web' }, { wrappers: [], exposureHook: true })).toBe(true);
    expect(recordsExposure({ method: 'getStringValue', runtime: 'node' }, { wrappers: [], exposureHook: true })).toBe(false);
  });
});

describe('reads an experiment never sees', () => {
  it('reports reads that show the variant without an exposure, not enabled checks or files that record it', () => {
    const refs = [
      ref('checkout_button', { file: 'src/product.tsx', method: 'useExperiment', read: 'flag' }),
      ref('checkout_button', { file: 'src/cart.tsx', method: 'getValue', read: 'value' }),
      ref('checkout_button', { file: 'src/nav.tsx', method: 'hasFeature', read: 'enabled' }),
      // Same file as an explicit trackExposureEvent: trusted.
      ref('checkout_button', { file: 'src/mobile.tsx', method: 'getValue', read: 'value' }),
      ref('checkout_button', { file: 'src/mobile.tsx', method: 'trackExposureEvent', read: 'exposure' }),
    ];
    expect(unexposedReads(refs, none).map((r) => r.file)).toEqual(['src/cart.tsx']);
  });
});

describe('in the audit', () => {
  const build = (status: 'running' | 'completed') => {
    const b = new SnapshotBuilder();
    const f = b.feature('checkout_button', { type: 'MULTIVARIATE', multivariate_options: [option('buy_now', 'buy_now')] });
    b.everywhere(f, { value: 'checkout' });
    b.experiment(f, status, results({ buy_now: 0.99 }));
    const refs = [
      ref('checkout_button', { file: 'src/product.tsx', line: 3, method: 'useExperiment', read: 'flag' }),
      ref('checkout_button', { file: 'src/cart.tsx', line: 5, method: 'getValue', read: 'value' }),
    ];
    return classify(scanOf(refs), b.build()).flags.find((x) => x.flag === 'checkout_button')!;
  };

  it('blocks shipping a running experiment whose results miss a place that shows the variant', () => {
    const report = build('running');
    expect(report.status).toBe('concluded');
    expect(report.severity).toBe('error');
    expect(report.mismatches.map((m) => `${m.kind} ${m.file}:${m.line}`)).toEqual(['exposure src/cart.tsx:5']);
    expect(report.blockers.at(-1)).toMatch(/doesn't see one place that shows its variant/);
  });

  it('only notes it once the experiment is completed: the result is in, the flag can go', () => {
    const report = build('completed');
    expect(report.mismatches).toEqual([]);
    expect(report.severity).toBe('action');
    expect(report.reasons.at(-1)).toMatch(/didn't count users who saw the variant at src\/cart.tsx:5/);
  });
});

describe('the scan', () => {
  const dirs: string[] = [];
  afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

  it("counts Python OpenFeature reads in a file that attaches the provider's exposure hook", () => {
    const root = mkdtempSync(path.join(tmpdir(), 'flagsweep-exp-'));
    dirs.push(root);
    const read = 'def label(client, ctx):\n    return client.get_string_value("checkout_button", "checkout", ctx{options})\n';
    writeFileSync(path.join(root, 'plain.py'), 'from openfeature import api\n\n\n' + read.replace('{options}', ''));
    writeFileSync(path.join(root, 'hooked.py'), 'from openfeature import api\nfrom openfeature.flag_evaluation import FlagEvaluationOptions\nfrom openfeature_flagsmith import FlagsmithExposureHook\n\n\n' + read.replace('{options}', ', FlagEvaluationOptions(hooks=[FlagsmithExposureHook(provider)])'));
    const result = scan(root);
    const options = { wrappers: result.wrappers, exposureHook: result.exposureHook ?? false };
    expect(result.references.map((r) => `${r.file} ${recordsExposure(r, options)}`)).toEqual(['hooked.py true', 'plain.py false']);
  });

  it('notices the exposure hook being installed', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'flagsweep-exp-'));
    dirs.push(root);
    mkdirSync(path.join(root, 'src'));
    writeFileSync(path.join(root, 'src/of.ts'), "import { OpenFeature } from '@openfeature/web-sdk';\nimport { FlagsmithExposureHook } from '@openfeature/flagsmith-client-provider';\nOpenFeature.addHooks(new FlagsmithExposureHook(provider));\n");
    expect(scan(root).exposureHook).toBe(true);
  });
});
