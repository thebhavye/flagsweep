// The panel's single page. Plain HTML, CSS and JavaScript, no build step.

export function panelPage(token: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Flagsweep panel</title>
<style>
  :root { --bg: #f7f6f3; --card: #fff; --ink: #1c1b19; --muted: #6b6a64; --line: #e4e2dc; --on: #1f7a3f; --on-bg: #e3f3e8; --off: #8a8880; --bad: #b42318; --bad-bg: #fdecea; --warn: #8a5a00; --warn-bg: #fff4dc; --accent: #2a5bd7; }
  @media (prefers-color-scheme: dark) { :root { --bg: #141413; --card: #1d1d1b; --ink: #eeede8; --muted: #a3a29b; --line: #33322e; --on: #5ccf86; --on-bg: #17301f; --off: #8a8880; --bad: #ff8a80; --bad-bg: #3a1a17; --warn: #f0c062; --warn-bg: #33290f; --accent: #8fb0ff; } }
  * { box-sizing: border-box; }
  body { margin: 0; background: var(--bg); color: var(--ink); font: 14px/1.45 system-ui, -apple-system, "Segoe UI", sans-serif; }
  header { padding: 20px 24px 8px; display: flex; flex-wrap: wrap; gap: 12px; align-items: baseline; }
  h1 { font-size: 18px; margin: 0; }
  .sub { color: var(--muted); }
  .bar { padding: 8px 24px 16px; display: flex; gap: 8px; flex-wrap: wrap; }
  input[type=search] { font: inherit; padding: 7px 10px; border: 1px solid var(--line); border-radius: 8px; background: var(--card); color: var(--ink); min-width: 240px; }
  button { font: inherit; cursor: pointer; border-radius: 8px; border: 1px solid var(--line); background: var(--card); color: var(--ink); padding: 6px 12px; }
  button.primary { background: var(--accent); border-color: var(--accent); color: #fff; }
  button.danger { background: var(--bad); border-color: var(--bad); color: #fff; }
  main { padding: 0 24px 140px; overflow-x: auto; }
  table { border-collapse: separate; border-spacing: 0; width: 100%; background: var(--card); border: 1px solid var(--line); border-radius: 12px; overflow: hidden; }
  th, td { text-align: left; padding: 10px 12px; border-bottom: 1px solid var(--line); vertical-align: middle; }
  th { font-weight: 600; color: var(--muted); font-size: 12px; text-transform: uppercase; letter-spacing: .04em; }
  tr:last-child td { border-bottom: 0; }
  tr.flag:hover { background: color-mix(in srgb, var(--accent) 5%, transparent); }
  .name { font-family: ui-monospace, "Cascadia Code", Consolas, monospace; font-weight: 600; cursor: pointer; }
  .chip { display: inline-block; font-size: 12px; padding: 2px 8px; border-radius: 999px; background: var(--bg); color: var(--muted); }
  .chip.bad { background: var(--bad-bg); color: var(--bad); }
  .chip.warn { background: var(--warn-bg); color: var(--warn); }
  .cell { display: flex; align-items: center; gap: 8px; }
  .switch { width: 34px; height: 20px; border-radius: 999px; border: 0; padding: 0; position: relative; background: var(--line); flex: none; }
  .switch::after { content: ""; position: absolute; top: 3px; left: 3px; width: 14px; height: 14px; border-radius: 50%; background: #fff; transition: left .15s; }
  .switch.on { background: var(--on); }
  .switch.on::after { left: 17px; }
  .switch:focus-visible, .value:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
  .value { font-family: ui-monospace, Consolas, monospace; font-size: 12px; background: none; border: 1px dashed transparent; padding: 2px 6px; color: var(--ink); }
  .value:hover { border-color: var(--line); }
  .value.empty { color: var(--muted); }
  .overrides { font-size: 11px; color: var(--muted); }
  .details td { background: var(--bg); font-size: 13px; }
  .details ul { margin: 4px 0; padding-left: 18px; }
  .bad-text { color: var(--bad); }
  .dock { position: fixed; left: 0; right: 0; bottom: 0; background: var(--card); border-top: 1px solid var(--line); padding: 14px 24px; box-shadow: 0 -6px 20px rgba(0,0,0,.08); display: none; }
  .dock.open { display: block; }
  .dock h2 { margin: 0 0 6px; font-size: 15px; }
  .dock .actions { margin-top: 10px; display: flex; gap: 8px; }
  .safe { color: var(--on); }
  .toast { color: var(--muted); padding: 0 24px 8px; min-height: 22px; }
</style>
</head>
<body>
<header>
  <h1>Flagsweep panel</h1><span class="sub" id="project">Loading…</span>
</header>
<div class="bar">
  <input type="search" id="filter" placeholder="Filter flags or status" aria-label="Filter flags">
  <button id="refresh">Refresh</button>
</div>
<div class="toast" id="toast" role="status"></div>
<main><table id="table" aria-label="Flags by environment"></table></main>
<section class="dock" id="dock" aria-live="polite"></section>
<script>
const TOKEN = ${JSON.stringify(token)};
const api = async (path, body) => {
  const response = await fetch(path, { method: body ? 'POST' : 'GET', headers: { 'X-Flagsweep-Token': TOKEN, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || response.statusText);
  return data;
};
const el = (tag, attrs = {}, ...children) => {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'on') for (const [event, fn] of Object.entries(v)) node.addEventListener(event, fn);
    else if (v !== undefined && v !== false) node.setAttribute(k, v === true ? '' : v);
  }
  for (const child of children.flat()) if (child !== null && child !== undefined) node.append(child);
  return node;
};
const show = (v) => v === null || v === '' ? '' : (typeof v === 'string' ? JSON.stringify(v) : String(v));
let state = null;
let open = new Set();
const toast = (text) => { document.getElementById('toast').textContent = text; };

async function load(message) {
  toast(message || 'Loading…');
  state = await api('/api/state');
  document.getElementById('project').textContent = state.project + ' · ' + state.rows.length + ' flags · ' + state.rows.filter((r) => r.severity === 'error').length + ' with problems';
  render();
  toast(message || '');
}

function render() {
  const filter = document.getElementById('filter').value.toLowerCase();
  const rows = state.rows.filter((r) => !filter || r.flag.toLowerCase().includes(filter) || r.status.includes(filter));
  const table = document.getElementById('table');
  table.replaceChildren(el('thead', {}, el('tr', {}, el('th', {}, 'Flag'), el('th', {}, 'Code'), el('th', {}, 'Status'), state.environments.map((e) => el('th', {}, e.name)))));
  const tbody = el('tbody');
  for (const row of rows) {
    const problems = row.mismatches.length;
    const code = problems ? el('span', { class: 'chip bad' }, problems + ' problem' + (problems > 1 ? 's' : ''))
      : row.severity === 'error' ? el('span', { class: 'chip bad' }, 'see details')
      : el('span', { class: 'chip' }, row.references.length ? row.references.length + ' read' + (row.references.length > 1 ? 's' : '') : 'not read');
    const status = el('span', { class: 'chip' + (row.status === 'missing' ? ' bad' : ['stale', 'concluded'].includes(row.status) ? ' warn' : '') }, row.status);
    const cells = state.environments.map((env) => {
      const cell = row.cells[env.id];
      if (!cell) return el('td', {}, el('span', { class: 'sub' }, '–'));
      return el('td', {}, el('div', { class: 'cell' },
        el('button', { class: 'switch' + (cell.enabled ? ' on' : ''), role: 'switch', 'aria-checked': String(cell.enabled), 'aria-label': row.flag + ' in ' + env.name, on: { click: () => check(row, env, cell, { enabled: !cell.enabled }) } }),
        el('button', { class: 'value' + (show(cell.value) ? '' : ' empty'), title: 'Edit the value', on: { click: () => edit(row, env, cell) } }, show(cell.value) || 'set value'),
        cell.overrides ? el('span', { class: 'overrides' }, '+' + cell.overrides) : null));
    });
    tbody.append(el('tr', { class: 'flag' }, el('td', {}, el('span', { class: 'name', tabindex: '0', on: { click: () => toggleDetails(row.flag) } }, row.flag)), el('td', {}, code), el('td', {}, status), cells));
    if (open.has(row.flag)) {
      tbody.append(el('tr', { class: 'details' }, el('td', { colspan: String(3 + state.environments.length) },
        row.mismatches.length ? el('ul', {}, row.mismatches.map((m) => el('li', { class: 'bad-text' }, m.file + ':' + m.line + '  ' + m.message))) : null,
        row.reasons.length ? el('ul', {}, row.reasons.map((r) => el('li', {}, r))) : null,
        row.references.length ? el('div', { class: 'sub' }, 'Read at ' + row.references.slice(0, 6).map((r) => r.file + ':' + r.line + ' ' + r.method + '()').join(', ')) : null)));
    }
  }
  table.append(tbody);
}

function toggleDetails(flag) { open.has(flag) ? open.delete(flag) : open.add(flag); render(); }

function edit(row, env, cell) {
  const typed = prompt('New value for ' + row.flag + ' in ' + env.name + ' (as you would type it in the Flagsmith dashboard):', cell.value === null ? '' : String(cell.value));
  if (typed === null) return;
  check(row, env, cell, { typed });
}

async function check(row, env, cell, change) {
  const dock = document.getElementById('dock');
  dock.className = 'dock open';
  dock.replaceChildren(el('h2', {}, 'Checking against the code…'));
  try {
    const result = await api('/api/check', { flag: row.flag, environmentId: env.id, stateId: cell.stateId, from: { enabled: cell.enabled, value: cell.value }, ...change });
    const to = result.change.to;
    const what = to.enabled !== cell.enabled ? (to.enabled ? 'Turn on ' : 'Turn off ') + row.flag + ' in ' + env.name : 'Set ' + row.flag + ' in ' + env.name + ' to ' + (show(to.value) || 'empty');
    const breaks = result.breaks;
    // replaceChildren would print a null as "null": leave the list out instead.
    dock.replaceChildren(...[
      el('h2', { class: breaks.length ? 'bad-text' : 'safe' }, breaks.length ? '✗ ' + what + '? It would break the code:' : '✓ ' + what + '? Safe for every read in the code.'),
      breaks.length ? el('ul', {}, breaks.map((b) => el('li', { class: 'bad-text' }, b))) : null,
      el('div', { class: 'actions' },
        el('button', { class: breaks.length ? 'danger' : 'primary', on: { click: () => save(result.change) } }, breaks.length ? 'Save anyway' : 'Save'),
        el('button', { on: { click: close } }, 'Cancel')),
    ].filter(Boolean));
  } catch (error) {
    dock.replaceChildren(el('h2', { class: 'bad-text' }, error.message), el('div', { class: 'actions' }, el('button', { on: { click: close } }, 'Close')));
  }
}

async function save(change) {
  const result = await api('/api/save', { change });
  close();
  if (result.saved) {
    // Show the change at once; the full reload (a scan and every flag) follows.
    const row = state.rows.find((r) => r.flag === change.flag);
    const cell = row && row.cells[change.environment.id];
    if (cell) Object.assign(cell, { enabled: change.to.enabled, value: change.to.value });
    render();
  }
  toast(result.message);
  load(result.message).catch((e) => toast(e.message));
}

function close() { document.getElementById('dock').className = 'dock'; }

document.getElementById('filter').addEventListener('input', render);
document.getElementById('refresh').addEventListener('click', () => load('Refreshed.'));
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') close(); });
load().catch((e) => toast(e.message));
</script>
</body>
</html>`;
}
