// Experiment setup the SDK needs before any exposure or conversion reaches
// Flagsmith. Checked in the official server SDKs' source:
//
// - Node (@flagsmith/nodejs 9.x) and Python (flagsmith 5.x) send events only
//   with `enableEvents: true` / `enable_events=True`. Without it,
//   getExperimentFlag(), trackEvent() and trackExposureEvent() throw.
// - Both send events to Flagsmith Cloud (events.api.flagsmith.com) unless
//   `eventProcessorConfig.eventsApiUrl` / `EventProcessorConfig(events_api_url=…)`
//   says otherwise. On a self-hosted Flagsmith every exposure and conversion
//   then goes to Cloud, the experiment counts nobody, and nothing errors.
// - Flagsmith buckets by identity. An identity made up on each request
//   (Math.random(), randomUUID(), uuid4()) puts a returning visitor in a new
//   bucket every visit: they see both variants, and are counted as several users.

export type SetupKind = 'events-off' | 'events-to-cloud' | 'random-identity';

export interface SetupFinding {
  kind: SetupKind;
  file: string;
  line: number;
  snippet: string;
  message: string;
  hint: string;
}

const JS_EVENT_CALL = /\b(getExperimentFlag|trackEvent|trackExposureEvent)\s*\(/;
const PY_EVENT_CALL = /\b(get_experiment_flag|track_event|track_exposure_event)\s*\(/;
const RANDOM = /Math\.random\s*\(|randomUUID\s*\(|\buuidv4\s*\(|\buuid\.v4\s*\(|\bv4\s*\(\s*\)|\bnanoid\s*\(|\buuid4\s*\(|secrets\.token_\w+\s*\(|\brandom\.random\s*\(/;
// A fallback after a stored id (`cookie ?? randomUUID()`) is how a new visitor gets one: fine.
const PERSISTED = /\?\?|\|\||\bor\b|localStorage|sessionStorage|cookie|getItem|session\[|session\.get/i;

/** Text from `open` (an index of `(` or `{`) to its matching close, or to the end. */
function balanced(text: string, open: number): string {
  const close = text[open] === '(' ? ')' : '}';
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    if (text[i] === text[open]) depth++;
    else if (text[i] === close && --depth === 0) return text.slice(open, i + 1);
  }
  return text.slice(open);
}

const lineAt = (text: string, index: number) => text.slice(0, index).split('\n').length;
const sourceLine = (text: string, line: number) => (text.split('\n')[line - 1] ?? '').trim();

/** Whether a URL (literal or expression) is Flagsmith Cloud. `undefined` when it can't be told. */
function isCloud(expression: string | undefined): boolean | undefined {
  if (expression === undefined) return true; // the SDK default
  const literal = /^\s*['"`]([^'"`$]*)['"`]\s*$/.exec(expression);
  if (literal) return /flagsmith\.com/.test(literal[1]!);
  return /flagsmith\.com/.test(expression) ? true : undefined;
}

function option(config: string, names: string[]): string | undefined {
  for (const name of names) {
    const m = new RegExp(`\\b${name}\\s*[:=]\\s*([^,\\n})]+)`).exec(config);
    if (m) return m[1]!.trim();
    if (new RegExp(`[{,]\\s*${name}\\s*[,}]`).test(config)) return name; // shorthand { enableEvents }
  }
  return undefined;
}

function initFindings(file: string, text: string, python: boolean, usesEvents: boolean): SetupFinding[] {
  const out: SetupFinding[] = [];
  const isSdkFile = python ? /\bfrom\s+flagsmith\s+import\b|\bimport\s+flagsmith\b/.test(text) : /@flagsmith\/nodejs|flagsmith-nodejs/.test(text);
  if (!isSdkFile) return out;
  const init = python ? /\bFlagsmith\s*\(/g : /\bnew\s+Flagsmith\s*\(/g;
  for (const m of text.matchAll(init)) {
    const open = m.index! + m[0].length - 1;
    const config = balanced(text, open);
    const line = lineAt(text, m.index!);
    const snippet = sourceLine(text, line);
    const events = option(config, python ? ['enable_events'] : ['enableEvents']);
    const on = events !== undefined && !/^(false|False|0|None|null|undefined)$/.test(events);
    if (!on) {
      if (usesEvents) {
        out.push({
          kind: 'events-off', file, line, snippet,
          message: python
            ? 'Creates the Flagsmith client without enable_events=True, but the code calls get_experiment_flag() / track_event(): they raise ValueError, and no exposure or conversion is sent.'
            : 'Creates the Flagsmith client without enableEvents: true, but the code calls getExperimentFlag() / trackEvent(): they throw, and no exposure or conversion is sent.',
          hint: python ? 'Pass enable_events=True, and call close() on shutdown so buffered events are sent.' : 'Add enableEvents: true, and call close() (or flushEvents()) before the process exits.',
        });
      }
      continue;
    }
    const api = option(config, python ? ['api_url'] : ['apiUrl']);
    const eventsUrl = option(config, python ? ['events_api_url', 'event_processor_config'] : ['eventsApiUrl']);
    const cloud = isCloud(api);
    if (eventsUrl === undefined && cloud !== true) {
      const known = cloud === false;
      out.push({
        kind: 'events-to-cloud', file, line, snippet,
        message: `${known ? 'Points at a self-hosted Flagsmith' : `If ${python ? 'api_url' : 'apiUrl'} is a self-hosted Flagsmith`}, but sets no events URL: the SDK sends every exposure and conversion to Flagsmith Cloud (events.api.flagsmith.com), so the experiment on ${known ? 'your instance' : 'it'} counts nobody. Nothing errors.`,
        hint: python
          ? 'Pass event_processor_config=EventProcessorConfig(events_api_url="https://<your host>/api/").'
          : 'Add eventProcessorConfig: { eventsApiUrl: "https://<your host>/api/" }.',
      });
    }
  }
  return out;
}

function identityFindings(file: string, text: string, python: boolean): SetupFinding[] {
  const out: SetupFinding[] = [];
  const lines = text.split('\n');
  const call = python ? /\bget_experiment_flag\s*\(/g : /\b(getExperimentFlag|identify)\s*\(/g;
  for (const m of text.matchAll(call)) {
    // identify() is a common name (analytics libraries); only Flagsmith's.
    if (m[1] === 'identify' && !/flagsmith\s*\.\s*$/i.test(text.slice(Math.max(0, m.index! - 30), m.index!))) continue;
    const args = balanced(text, m.index! + m[0].length - 1).slice(1, -1);
    const parts = args.split(',').map((s) => s.trim());
    // getExperimentFlag(flag, id) on Node and Python; identify(id) in the browser.
    const named = python ? /identifier\s*=\s*([^,]+)/.exec(args)?.[1]?.trim() : undefined;
    const id = named ?? (m[1] === 'identify' ? parts[0] : parts[1]);
    if (!id) continue;
    const line = lineAt(text, m.index!);
    let random = RANDOM.test(id) && !PERSISTED.test(id);
    if (!random && /^[A-Za-z_$][\w$]*$/.test(id)) {
      // Its assignment within the 40 lines before.
      const assign = new RegExp(`(?:\\b(?:const|let|var)\\s+)?\\b${id.replace(/\$/g, '\\$')}\\s*=(?!=)(.*)`);
      for (let i = line - 1; i >= Math.max(0, line - 41); i--) {
        const a = assign.exec(lines[i] ?? '');
        if (a) { random = RANDOM.test(a[1]!) && !PERSISTED.test(a[1]!); break; }
      }
    }
    if (!random) continue;
    out.push({
      kind: 'random-identity', file, line, snippet: sourceLine(text, line),
      message: 'The identity is made up on each call. Flagsmith buckets by identity, so a returning visitor lands in a new bucket every visit: they see both variants, and are counted as several users.',
      hint: python
        ? 'Use a stable id: the signed-in user, or one stored in a cookie or session the first time.'
        : 'Use a stable id: the signed-in user, or one kept in a cookie or localStorage the first time (`localStorage.getItem("id") ?? crypto.randomUUID()`).',
    });
  }
  return out;
}

/** Setup problems that stop an experiment from measuring, across the scanned files. */
export function setupFindings(files: { file: string; text: string }[]): SetupFinding[] {
  const py = files.filter((f) => f.file.endsWith('.py'));
  const js = files.filter((f) => !f.file.endsWith('.py'));
  // A client serves the code in its own folder and below: an experiment call
  // in another app of a monorepo says nothing about this client.
  const folder = (file: string) => (file.includes('/') ? file.slice(0, file.lastIndexOf('/') + 1) : '');
  const usesEvents = (group: typeof files, call: RegExp, file: string) =>
    group.some((g) => g.file.startsWith(folder(file)) && call.test(g.text));
  return [
    ...js.flatMap((f) => [...initFindings(f.file, f.text, false, usesEvents(js, JS_EVENT_CALL, f.file)), ...identityFindings(f.file, f.text, false)]),
    ...py.flatMap((f) => [...initFindings(f.file, f.text, true, usesEvents(py, PY_EVENT_CALL, f.file)), ...identityFindings(f.file, f.text, true)]),
  ].sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line);
}
