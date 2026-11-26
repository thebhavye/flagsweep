import { randomUUID } from 'node:crypto';
import express from 'express';
import { close, isOn, track, variant } from './flags.js';

const app = express();
app.use(express.urlencoded({ extended: false }));

// Each visitor gets a random id in a cookie: the identity Flagsmith evaluates flags for.
app.use((req, res, next) => {
  const existing = /(?:^|;\s*)visitor=([\w-]+)/.exec(req.headers.cookie ?? '')?.[1];
  req.visitor = existing ?? randomUUID();
  if (!existing) res.setHeader('Set-Cookie', `visitor=${req.visitor}; Path=/; HttpOnly; SameSite=Lax`);
  next();
});

app.get('/', async (req, res) => {
  // A rollout: the new welcome text goes to a share of visitors (flagsweep rollout new_welcome 10 --env Production).
  const welcome = (await isOn('new_welcome', req.visitor)) ? 'Welcome! Pick up where you left off.' : 'Welcome.';
  // An experiment: which call to action this visitor sees.
  const cta = (await variant('signup_cta', req.visitor)) === 'start_free' ? 'Start free' : 'Sign up';
  res.send(`<!doctype html><meta charset="utf-8"><title>{{name}}</title>
<h1>${welcome}</h1>
<form method="post" action="/signup"><button>${cta}</button></form>`);
});

app.post('/signup', (req, res) => {
  track('signup', req.visitor);
  res.send('<!doctype html><meta charset="utf-8"><p>Thanks for signing up.</p>');
});

const port = Number(process.env.PORT ?? 3000);
const server = app.listen(port, () => console.log(`{{name}} on http://localhost:${port}`));
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, async () => {
    server.close();
    await close();
    process.exit(0);
  });
}
