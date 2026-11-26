// The guard's live page, served at `/` to this machine only. Self-contained:
// no external scripts, styles or fonts, so it works offline and leaks nothing.
// Everything shown is set with textContent, never parsed as HTML.

export const GUARD_PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Flagsweep guard</title>
<style>
  :root {
    --bg: #f6f7f9; --panel: #ffffff; --ink: #14171c; --muted: #5d6673; --line: #e1e5ea;
    --code-bg: #f0f2f5; --bad: #c62828; --bad-bg: #fdecec; --warn: #9a5b00; --warn-bg: #fff3dc;
    --good: #1b7a3c; --good-bg: #e6f5ec; --info: #3c4a5c; --info-bg: #edf0f4; --accent: #6c3df4;
  }
  @media (prefers-color-scheme: dark) {
    :root {
      --bg: #0f1115; --panel: #171a21; --ink: #e8ebf0; --muted: #98a2b0; --line: #2a2f39;
      --code-bg: #1f232c; --bad: #ff6b6b; --bad-bg: #3a1c1f; --warn: #ffb547; --warn-bg: #3a2b14;
      --good: #4cd08a; --good-bg: #16301f; --info: #b8c2d0; --info-bg: #232833; --accent: #a58bff;
    }
  }
  * { box-sizing: border-box; }
  body { margin: 0; background: var(--bg); color: var(--ink); font: 15px/1.5 system-ui, -apple-system, "Segoe UI", sans-serif; }
  header { padding: 20px 24px 16px; border-bottom: 1px solid var(--line); background: var(--panel); position: sticky; top: 0; z-index: 1; }
  h1 { margin: 0; font-size: 18px; display: flex; align-items: center; gap: 10px; }
  .dot { width: 10px; height: 10px; border-radius: 50%; background: var(--muted); }
  .dot.live { background: var(--good); box-shadow: 0 0 0 4px var(--good-bg); }
  .meta { margin-top: 6px; color: var(--muted); font-size: 13px; display: flex; flex-wrap: wrap; gap: 6px 14px; }
  .pill { display: inline-block; padding: 1px 8px; border-radius: 999px; background: var(--info-bg); color: var(--info); font-size: 12px; }
  .pill.on { background: var(--good-bg); color: var(--good); }
  main { max-width: 980px; margin: 0 auto; padding: 20px 16px 60px; }
  .empty { text-align: center; color: var(--muted); padding: 70px 16px; border: 1px dashed var(--line); border-radius: 12px; }
  .empty strong { color: var(--ink); display: block; margin-bottom: 6px; font-size: 16px; }
  .card { background: var(--panel); border: 1px solid var(--line); border-radius: 12px; padding: 16px 18px; margin-bottom: 14px; animation: arrive .35s ease-out; }
  .card.bad { border-left: 4px solid var(--bad); }
  .card.reverted { border-left: 4px solid var(--warn); }
  .card.fixed { border-left: 4px solid var(--good); }
  @keyframes arrive { from { opacity: 0; transform: translateY(-6px); } to { opacity: 1; transform: none; } }
  .top { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
  .badge { font-size: 12px; font-weight: 600; padding: 2px 9px; border-radius: 6px; text-transform: uppercase; letter-spacing: .03em; }
  .badge.bad { background: var(--bad-bg); color: var(--bad); }
  .badge.reverted { background: var(--warn-bg); color: var(--warn); }
  .badge.fixed { background: var(--good-bg); color: var(--good); }
  .badge.ok, .badge.ignored { background: var(--info-bg); color: var(--info); }
  .flag { font-weight: 650; font-size: 16px; }
  .where { color: var(--muted); font-size: 13px; }
  .time { margin-left: auto; color: var(--muted); font-size: 12px; }
  .change { margin: 10px 0 2px; display: flex; align-items: center; gap: 8px; flex-wrap: wrap; font-size: 14px; }
  .val { font-family: ui-monospace, "Cascadia Code", Consolas, monospace; background: var(--code-bg); padding: 1px 7px; border-radius: 5px; }
  .arrow { color: var(--muted); }
  .by { color: var(--muted); font-size: 13px; }
  ul { list-style: none; margin: 12px 0 0; padding: 0; }
  li { padding: 10px 12px; border-radius: 8px; background: var(--code-bg); margin-top: 8px; }
  li.fixedline { background: var(--good-bg); }
  .loc { font-family: ui-monospace, "Cascadia Code", Consolas, monospace; font-size: 13px; color: var(--accent); }
  .msg { margin-top: 3px; }
  .hint { margin-top: 4px; color: var(--muted); font-size: 13px; }
  .outcome { margin-top: 12px; font-weight: 600; }
  .impact { margin-top: 10px; font-size: 13px; color: var(--bad); }
  .outcome.reverted { color: var(--warn); }
  .note { color: var(--muted); font-size: 13px; padding: 4px 4px 12px; }
  @media (max-width: 600px) { header { padding: 14px 16px; } .time { margin-left: 0; width: 100%; } }
</style>
</head>
<body>
<header>
  <h1><span id="dot" class="dot"></span>Flagsweep guard</h1>
  <div class="meta" id="meta">Connecting…</div>
</header>
<main>
  <div id="feed"></div>
  <div class="empty" id="empty"><strong>Waiting for a change in Flagsmith</strong>Change a flag's value in the dashboard: each change is checked against the code that reads it, and appears here.</div>
</main>
<script>
const feed = document.getElementById('feed');
const empty = document.getElementById('empty');
const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text !== undefined) e.textContent = text; return e; };
const show = (state) => (state.enabled ? 'on' : 'off') + (state.value === null || state.value === '' ? '' : ' ' + JSON.stringify(state.value));
const LABEL = { flagged: 'Breaks code', reverted: 'Rolled back', fixed: 'Fixed', ok: 'Reads fine', ignored: 'Not read here', error: 'Error' };
const TONE = { flagged: 'bad', reverted: 'reverted', fixed: 'fixed', ok: 'ok', ignored: 'ignored', error: 'bad' };

function render(event) {
  const v = event.verdict;
  if (!v) {
    const note = el('div', 'note', new Date(event.at).toLocaleTimeString() + ' · ' + event.detail);
    feed.prepend(note);
    return;
  }
  const tone = TONE[event.action] || 'ok';
  const card = el('div', 'card ' + tone);
  const top = el('div', 'top');
  top.append(el('span', 'badge ' + tone, LABEL[event.action] || event.action), el('span', 'flag', v.flag), el('span', 'where', v.environment + ' · ' + v.scope), el('span', 'time', new Date(event.at).toLocaleTimeString()));
  card.append(top);
  const change = el('div', 'change');
  if (v.from) change.append(el('span', 'val', show(v.from)), el('span', 'arrow', '→'));
  change.append(el('span', 'val', show(v.to)));
  if (v.changedBy) change.append(el('span', 'by', 'by ' + v.changedBy));
  card.append(change);
  const list = el('ul');
  for (const m of v.introduced || []) {
    const li = el('li');
    li.append(el('div', 'loc', m.file + ':' + m.line), el('div', 'msg', m.message));
    if (m.hint) li.append(el('div', 'hint', m.hint));
    list.append(li);
  }
  for (const m of v.fixed || []) {
    const li = el('li', 'fixedline');
    li.append(el('div', 'loc', m.file + ':' + m.line), el('div', 'msg', 'No longer broken.'));
    list.append(li);
  }
  if (list.children.length) card.append(list);
  if (event.impact) card.append(el('div', 'impact', event.impact));
  if (event.action === 'reverted' || event.action === 'flagged') card.append(el('div', 'outcome ' + tone, event.detail));
  feed.prepend(card);
}

function update() { empty.style.display = feed.children.length ? 'none' : ''; }

async function start() {
  const [status, events] = await Promise.all([fetch('status').then((r) => r.json()), fetch('events').then((r) => r.json())]);
  const meta = document.getElementById('meta');
  meta.textContent = '';
  meta.append(el('span', '', status.reads + ' flag reads in ' + status.roots.join(', ')));
  for (const [on, text] of [[status.verified, 'signatures verified'], [status.revert, 'auto-revert'], [status.describe, 'dashboard notes'], [status.registered, 'webhooks registered']]) {
    meta.append(el('span', 'pill' + (on ? ' on' : ''), (on ? '' : 'no ') + text));
  }
  for (const event of events.slice().reverse()) render(event);
  update();
  const stream = new EventSource('stream');
  const dot = document.getElementById('dot');
  stream.onopen = () => dot.classList.add('live');
  stream.onerror = () => dot.classList.remove('live');
  stream.onmessage = (message) => { render(JSON.parse(message.data)); update(); };
}
start().catch((error) => { document.getElementById('meta').textContent = 'Could not reach the guard: ' + error.message; });
</script>
</body>
</html>
`;
