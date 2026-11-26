// Shared page shell: one inline stylesheet, no build step.

export const escape = (value) => String(value).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

/** The experiment's two button labels. */
export const LABELS = { checkout: 'Checkout', buy_now: 'Buy now' };
export const labelFor = (value) => LABELS[value] ?? LABELS.checkout;

export function layout(title, body) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escape(title)} · Lumen &amp; Co.</title>
<style>
  :root { --ink: #1d1b16; --muted: #6b665b; --paper: #faf7f0; --card: #fff; --accent: #b4532a; --line: #e7e1d3; }
  @media (prefers-color-scheme: dark) { :root { --ink: #f1ece2; --muted: #a9a294; --paper: #16140f; --card: #211e17; --accent: #e07a4b; --line: #39342a; } }
  * { box-sizing: border-box; }
  body { margin: 0; font: 16px/1.5 system-ui, -apple-system, "Segoe UI", sans-serif; color: var(--ink); background: var(--paper); }
  header { display: flex; justify-content: space-between; align-items: center; padding: 16px 24px; border-bottom: 1px solid var(--line); }
  header a { color: inherit; text-decoration: none; }
  .brand { font-weight: 700; letter-spacing: .02em; }
  main { max-width: 880px; margin: 0 auto; padding: 32px 16px; }
  .product { display: grid; grid-template-columns: 1fr 1fr; gap: 32px; align-items: center; }
  @media (max-width: 640px) { .product { grid-template-columns: 1fr; } }
  .photo { aspect-ratio: 1; border-radius: 16px; background: radial-gradient(circle at 50% 38%, #ffe7a8 0 18%, #f2b35a 19% 26%, transparent 27%), linear-gradient(160deg, #e9dcc3, #cdb58c); }
  h1 { font-size: 2rem; line-height: 1.2; margin: 0 0 8px; }
  .price { font-size: 1.4rem; margin: 8px 0 20px; }
  .muted { color: var(--muted); }
  .card { background: var(--card); border: 1px solid var(--line); border-radius: 16px; padding: 24px; }
  .row { display: flex; justify-content: space-between; gap: 16px; padding: 12px 0; border-bottom: 1px solid var(--line); }
  button { font: inherit; font-weight: 600; color: #fff; background: var(--accent); border: 0; border-radius: 999px; padding: 14px 28px; cursor: pointer; }
  button:hover { filter: brightness(1.08); }
  form { margin: 0; }
  main a { color: var(--accent); }
  .notice { background: var(--ink); color: var(--paper); font-size: .875rem; text-align: center; padding: 8px 16px; }
  .notice a { color: inherit; font-weight: 600; }
  footer { max-width: 880px; margin: 0 auto; padding: 0 16px 32px; font-size: .8rem; }
</style>
</head>
<body>
<div class="notice">A demo shop for a feature-flag A/B test (Flagsmith hackathon). Nothing is for sale: no payment, no personal data. Click around freely. You're helping a real experiment. <a href="/results">Live results</a></div>
<header><a class="brand" href="/">Lumen &amp; Co.</a><a href="/cart">Cart (1)</a></header>
<main>
${body}
</main>
<footer class="muted">One cookie keeps your button the same across pages; it holds a random id and nothing else.</footer>
</body>
</html>`;
}

/** The button under test. `data-variant` lets the traffic run (and anyone curious) see which one was served. */
export function buyButton(value) {
  return `<form method="post" action="/buy"><button data-variant="${escape(value ?? 'checkout')}">${labelFor(value)}</button></form>`;
}
