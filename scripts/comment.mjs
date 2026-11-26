#!/usr/bin/env node
// Post the Flagsweep report on the pull request, or update the comment an
// earlier run left, so each pull request has one report that stays current.
//
// Runs inside GitHub Actions. Reads GITHUB_TOKEN, REPORT (path to the
// Markdown), GITHUB_REPOSITORY, GITHUB_EVENT_PATH and GITHUB_API_URL.

import { readFileSync } from 'node:fs';

const MARKER = '<!-- flagsweep-report -->';
const { GITHUB_TOKEN, REPORT, GITHUB_REPOSITORY, GITHUB_EVENT_PATH } = process.env;
const API = process.env.GITHUB_API_URL ?? 'https://api.github.com';

if (!GITHUB_TOKEN || !REPORT || !GITHUB_REPOSITORY || !GITHUB_EVENT_PATH) {
  console.error('Missing GITHUB_TOKEN, REPORT, GITHUB_REPOSITORY or GITHUB_EVENT_PATH.');
  process.exit(2);
}

const event = JSON.parse(readFileSync(GITHUB_EVENT_PATH, 'utf8'));
const number = event.pull_request?.number;
if (!number) {
  console.log('Not a pull request; nothing to comment on.');
  process.exit(0);
}

let body = readFileSync(REPORT, 'utf8');
if (!body.includes(MARKER)) body = `${MARKER}\n${body}`;
// GitHub rejects comments over 65,536 characters.
if (body.length > 65_000) body = body.slice(0, 64_000) + '\n\n…report truncated; the full report is in the job summary.';

async function github(method, path, payload) {
  const response = await fetch(`${API}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${GITHUB_TOKEN}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'Content-Type': 'application/json',
    },
    body: payload === undefined ? undefined : JSON.stringify(payload),
  });
  if (!response.ok) throw new Error(`${method} ${path}: ${response.status} ${await response.text()}`);
  return response.json();
}

// Find our earlier comment, page by page.
let existing;
for (let page = 1; !existing; page++) {
  const comments = await github('GET', `/repos/${GITHUB_REPOSITORY}/issues/${number}/comments?per_page=100&page=${page}`);
  existing = comments.find((c) => typeof c.body === 'string' && c.body.includes(MARKER));
  if (comments.length < 100) break;
}

if (existing) {
  if (existing.body === body) {
    console.log(`Report unchanged: ${existing.html_url}`);
  } else {
    const updated = await github('PATCH', `/repos/${GITHUB_REPOSITORY}/issues/comments/${existing.id}`, { body });
    console.log(`Updated report: ${updated.html_url}`);
  }
} else {
  const created = await github('POST', `/repos/${GITHUB_REPOSITORY}/issues/${number}/comments`, { body });
  console.log(`Posted report: ${created.html_url}`);
}
