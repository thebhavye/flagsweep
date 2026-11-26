#!/usr/bin/env node
// Lumen & Co.: a small shop running an A/B test on its buy button with
// Flagsmith Experimentation.
//
//   FLAGSMITH_ENVIRONMENT_KEY=<key> node server.mjs      # http://localhost:3300
//
// Every page is rendered on the server with the official Flagsmith Node SDK.
// The shopper is identified by a cookie. The experiment flag `buy_button`
// serves "checkout" (control) or "buy_now". Two metrics: `buy_click` (the
// button was clicked: fires early in a visit) and `purchase`.

import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { Flagsmith } from '@flagsmith/nodejs';
import { productPage } from './pages/product.mjs';
import { cartPage } from './pages/cart.mjs';
import { checkoutPage, thanksPage } from './pages/checkout.mjs';
import { resultsPage, resultsSource } from './pages/results.mjs';

const environmentKey = process.env.FLAGSMITH_ENVIRONMENT_KEY;
const host = (process.env.FLAGSMITH_HOST ?? 'http://localhost:8000').replace(/\/+$/, '');
const port = Number(process.env.PORT ?? 3300);
if (!environmentKey) {
  console.error('Set FLAGSMITH_ENVIRONMENT_KEY (the environment key of the environment running the experiment).');
  process.exit(2);
}

const flagsmith = new Flagsmith({
  environmentKey,
  apiUrl: `${host}/api/v1/`,
  enableEvents: true,
  eventProcessorConfig: { eventsApiUrl: `${host}/api/`, requestTimeoutMs: 15_000 },
});

const shopperOf = (request) => /(?:^|;\s*)shopper=([\w-]+)/.exec(request.headers.cookie ?? '')?.[1];

// The traffic simulator (experiment/run.mjs) identifies itself, and is only
// let in when SHOP_ALLOW_SIMULATOR is set: on a public shop, simulated
// shoppers must never mix with real visitors.
const allowSimulator = process.env.SHOP_ALLOW_SIMULATOR === '1';
const SIMULATOR_AGENT = 'lumen-simulator';
// Link previews (Slack, X, Discord, WhatsApp…), crawlers and scripts would
// count as visitors who saw the button and never clicked. They get the page
// without entering the experiment, and nothing they do is tracked.
const AUTOMATED = /bot|crawl|spider|slurp|preview|embed|facebookexternalhit|whatsapp|telegram|discord|slack|linkedin|skype|curl|wget|python|httpclient|okhttp|node|undici|axios|go-http|java\/|headless|lighthouse|monitor|uptime/i;
const isSimulator = (request) => allowSimulator && request.headers['user-agent'] === SIMULATOR_AGENT;
const isAutomated = (request) => {
  if (isSimulator(request)) return false;
  const agent = request.headers['user-agent'];
  return !agent || agent === SIMULATOR_AGENT || AUTOMATED.test(agent);
};

/** Stands in for Flagsmith for automated visitors: the control, no exposure, no identity. */
const outsideExperiment = {
  getExperimentFlag: async () => ({ value: 'checkout', enabled: true }),
  getIdentityFlags: async () => ({ getFeatureValue: () => 'checkout' }),
};

const results = resultsSource({ apiUrl: process.env.FLAGSMITH_API_URL, apiKey: process.env.FLAGSMITH_API_KEY, environmentKey });

const SECURITY_HEADERS = {
  'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
};

const server = createServer(async (request, response) => {
  try {
    for (const [name, value] of Object.entries(SECURITY_HEADERS)) response.setHeader(name, value);
    const url = new URL(request.url, 'http://shop');
    const automated = isAutomated(request);
    const sdk = automated ? outsideExperiment : flagsmith;
    const track = (event, shopper) => {
      if (!automated) flagsmith.trackEvent(event, { identifier: shopper });
    };
    let shopper = shopperOf(request);
    if (!shopper && !automated) {
      shopper = randomUUID();
      // A functional cookie: it keeps your button the same across pages.
      response.setHeader('Set-Cookie', `shopper=${shopper}; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000`);
    }
    const html = (body) => {
      response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      response.end(body);
    };
    const redirect = (to) => {
      response.writeHead(303, { Location: to });
      response.end();
    };

    if (request.method === 'GET' && url.pathname === '/') return html(await productPage(sdk, shopper));
    if (request.method === 'GET' && url.pathname === '/cart') return html(await cartPage(sdk, shopper));
    if (request.method === 'POST' && url.pathname === '/buy') {
      if (shopper) track('buy_click', shopper);
      return redirect('/checkout');
    }
    if (request.method === 'GET' && url.pathname === '/checkout') return html(checkoutPage());
    if (request.method === 'POST' && url.pathname === '/order') {
      if (shopper) track('purchase', shopper);
      return redirect('/thanks');
    }
    if (request.method === 'GET' && url.pathname === '/thanks') return html(thanksPage());
    if (request.method === 'GET' && url.pathname === '/results') return html(resultsPage(results && await results()));
    if (request.method === 'GET' && url.pathname === '/robots.txt') {
      response.writeHead(200, { 'Content-Type': 'text/plain' });
      return response.end('User-agent: *\nDisallow: /\n');
    }
    // For the simulator: send buffered events now. Never on a public shop.
    if (request.method === 'POST' && url.pathname === '/__flush' && allowSimulator) {
      await flagsmith.flushEvents();
      response.writeHead(204);
      return response.end();
    }
    response.writeHead(404, { 'Content-Type': 'text/plain' });
    response.end('Not found');
  } catch (error) {
    console.error(error);
    response.writeHead(500, { 'Content-Type': 'text/plain' });
    response.end('Something went wrong');
  }
});

// Local only by default: a tunnel or reverse proxy on this machine publishes it.
const bind = process.env.HOST ?? '127.0.0.1';
server.listen(port, bind, () => console.log(`Lumen & Co. on http://localhost:${port}${allowSimulator ? ' (simulator allowed)' : ''}`));

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, async () => {
    server.close();
    await flagsmith.close();
    process.exit(0);
  });
}
