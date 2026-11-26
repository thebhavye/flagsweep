// /results: the running experiment's numbers, as Flagsmith computes them.
// Fetched on the server with the management key (never sent to the browser),
// cached for a minute, and refreshed in Flagsmith at most every 5 minutes
// (Flagsmith's own limit).

import { escape, layout, LABELS } from './layout.mjs';

const CACHE_MS = 60_000;
const REFRESH_MS = 5 * 60_000 + 5_000;

export function resultsSource({ apiUrl, apiKey, environmentKey, flag = 'buy_button' }) {
  if (!apiUrl || !apiKey) return undefined;
  const base = apiUrl.replace(/\/+$/, '');
  const env = `/environments/${encodeURIComponent(environmentKey)}`;
  const get = async (path, method = 'GET') => {
    const response = await fetch(base + path, { method, headers: { Authorization: `Api-Key ${apiKey}` } });
    if (!response.ok) throw new Error(`${method} ${path}: ${response.status}`);
    const text = await response.text();
    return text ? JSON.parse(text) : undefined;
  };
  const list = async (path) => {
    const body = await get(path);
    return Array.isArray(body) ? body : body.results;
  };
  let cached;
  let lastRefresh = 0;
  let featureId;

  return async function current() {
    if (cached && Date.now() - cached.at < CACHE_MS) return cached.value;
    if (featureId === undefined) {
      const { project } = await get(`${env}/`);
      featureId = (await list(`/projects/${project}/features/?page_size=100`)).find((f) => f.name === flag)?.id ?? null;
    }
    const experiments = await list(`${env}/experiments/`);
    const experiment = experiments.find((e) => (typeof e.feature === 'number' ? e.feature : e.feature?.id) === featureId && e.status === 'running');
    if (!experiment) {
      cached = { at: Date.now(), value: { experiment: undefined } };
      return cached.value;
    }
    if (Date.now() - lastRefresh > REFRESH_MS) {
      lastRefresh = Date.now();
      get(`${env}/experiments/${experiment.id}/results/refresh/`, 'POST').catch(() => {});
    }
    const [results, metrics] = await Promise.all([
      get(`${env}/experiments/${experiment.id}/results/`),
      list(`${env}/experiment-metrics/`),
    ]);
    const names = new Map(metrics.map((m) => [m.id, m.name]));
    cached = { at: Date.now(), value: { experiment, payload: results?.results?.payload, computedAt: results?.results?.computed_at ?? results?.results?.updated_at, names } };
    return cached.value;
  };
}

const pct = (x) => (x === undefined || x === null || Number.isNaN(x) ? '–' : `${(x * 100).toFixed(1)}%`);
const signed = (x) => (x === undefined || x === null ? '–' : `${x >= 0 ? '+' : '−'}${Math.abs(x * 100).toFixed(1)}%`);

export function resultsPage(state) {
  if (!state) {
    return layout('Results', '<h1>Results</h1><p class="muted">This shop isn\'t connected to Flagsmith\'s results (set FLAGSMITH_API_URL and FLAGSMITH_API_KEY).</p>');
  }
  if (!state.experiment) {
    return layout('Results', '<h1>Results</h1><p class="muted">No experiment is running right now.</p>');
  }
  const { experiment, payload, names } = state;
  const rows = (payload?.metrics ?? []).map((m) => {
    const control = m.variants?.control ?? { n: 0, sum: 0 };
    const variant = m.variants?.buy_now ?? { n: 0, sum: 0 };
    const inference = m.inference?.buy_now ?? {};
    return `<div class="row"><span><strong>${escape(names.get(m.metric_id) ?? `Metric ${m.metric_id}`)}</strong><br>
      <span class="muted">${LABELS.checkout}: ${pct(control.n ? control.sum / control.n : undefined)} of ${control.n} ·
      ${LABELS.buy_now}: ${pct(variant.n ? variant.sum / variant.n : undefined)} of ${variant.n}</span></span>
      <span style="text-align:right">${signed(inference.lift)}<br><span class="muted">${pct(inference.chance_to_win)} chance to win</span></span></div>`;
  });
  const started = experiment.started_at ? new Date(experiment.started_at).toUTCString() : 'not started';
  return layout('Results', `
<h1>Is "Buy now" better than "Checkout"?</h1>
<p class="muted">Live from Flagsmith Experimentation, experiment “${escape(experiment.name)}”, running since ${escape(started)}.
Flagsmith recomputes results every few minutes; only visitors who saw the button count.</p>
<div class="card">
${rows.length > 0 ? rows.join('\n') : '<p class="muted">No results yet: Flagsmith computes them once visitors arrive. Check back in a few minutes.</p>'}
</div>
<p><a href="/">Back to the shop</a></p>`);
}
