#!/usr/bin/env node
// Kiln status watch: asks each public part of Kiln whether it answers, from GitHub's servers.
//
// Reads checks.json (what to ask), status.json (what was true at the last change) and
// history.json (past incidents). It writes the last two only when something changed: a part
// went down, a part came back, the list of parts changed, or a week has passed. The weekly
// stamp matters: GitHub switches a schedule off after 60 days without a commit.
//
// A part counts as down only after two failed tries about 20 seconds apart.
// Down: an issue "Down: <name>" is opened and assigned. Back: a comment, and the issue closes.
//
//   node scripts/check.mjs                     in the workflow (GITHUB_TOKEN, GITHUB_REPOSITORY set)
//   STATUS_DRY_RUN=1 node scripts/check.mjs    ask and print; write nothing, open nothing
import { readFileSync, writeFileSync, appendFileSync, existsSync } from 'node:fs';

const DRY = process.env.STATUS_DRY_RUN === '1';
const REPO = process.env.GITHUB_REPOSITORY || '';
const TOKEN = process.env.GITHUB_TOKEN || '';
const ASSIGNEE = process.env.STATUS_ASSIGNEE || '';
const WAIT_MS = Number(process.env.STATUS_RETRY_WAIT_MS ?? 20000);
const PAGE = process.env.STATUS_PAGE || 'https://status.kilncms.com';
const RUN_URL = process.env.GITHUB_RUN_ID ? `${process.env.GITHUB_SERVER_URL}/${REPO}/actions/runs/${process.env.GITHUB_RUN_ID}` : '';
const KEEP_DAYS = 400;   // how long a finished incident stays in history.json (the page shows 30 days)
const STAMP_DAYS = 7;
const DAY = 86400000;

const readJson = (file, fallback) => { try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return fallback; } };
const stamp = (d = new Date()) => d.toISOString().replace(/\.\d{3}Z$/, 'Z');
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
function span(mins) {
  if (mins < 60) return plural(mins, 'minute');
  const hours = Math.floor(mins / 60);
  if (hours < 48) return `${plural(hours, 'hour')}${mins % 60 ? ` ${plural(mins % 60, 'minute')}` : ''}`;
  return plural(Math.round(hours / 24), 'day');
}

async function ask(url) {
  try {
    const res = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(20000), headers: { 'User-Agent': 'kiln-status-watch', 'Cache-Control': 'no-cache' } });
    return { status: res.status, body: await res.text() };
  } catch (e) {
    return { status: 0, body: '', error: String(e?.cause?.code || e?.name || 'error') };
  }
}

// One try: '' when the part answers as it should, or a short reason in plain words.
async function tryOnce(check) {
  let got = await ask(check.url);
  // The service counts deep checks per network address. Being refused for asking too often (429)
  // says nothing about its health, so its plain check answers instead.
  if (check.health && got.status === 429 && check.plain) got = await ask(check.plain);
  if (got.status === 0) return `no answer (${got.error})`;
  if (check.health) {
    let report = null;
    try { report = JSON.parse(got.body); } catch { /* not a health report */ }
    if (report && Array.isArray(report.failed) && report.failed.length) {
      const parts = report.failed.slice(0, 5).map((p) => String(p).replace(/[^\w-]/g, '').slice(0, 20));
      return `it answers, but its own check of ${parts.join(', ')} failed`;
    }
    if (got.status !== 200) return `HTTP ${got.status}`;
    if (!report || report.ok !== true) return 'it answers, but not with a health report that says ok';
    if (typeof report.cron_age_s === 'number' && report.cron_age_s > 900) return `it answers, but its five-minute schedule has not run for ${Math.round(report.cron_age_s / 60)} minutes`;
    return '';
  }
  if (got.status !== 200) return `HTTP ${got.status}`;
  if (check.contains && !got.body.includes(check.contains)) return 'it answers, but not with the page expected there';
  return '';
}

async function gh(method, path, body) {
  try {
    const res = await fetch(`https://api.github.com${path}`, {
      method,
      headers: { Authorization: `Bearer ${TOKEN}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'kiln-status-watch', ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(20000),
    });
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch { /* no JSON */ }
    if (!res.ok) console.error(`GitHub ${method} ${path}: HTTP ${res.status} ${text.slice(0, 200)}`);
    return { ok: res.ok, data };
  } catch (e) {
    console.error(`GitHub ${method} ${path}: ${e?.name || 'error'}`);
    return { ok: false, data: null };
  }
}
async function findOpenIssue(title) {
  const r = await gh('GET', `/repos/${REPO}/issues?state=open&per_page=100`);
  if (!r.ok || !Array.isArray(r.data)) return null;
  return r.data.find((i) => !i.pull_request && i.title === title)?.number ?? null;
}
// The issue's number, or null when it could not be opened (the next run tries again).
async function openIssue(check, why, since) {
  if (!TOKEN || !REPO) return null;
  const title = `Down: ${check.name}`;
  const existing = await findOpenIssue(title);
  if (existing) return existing;
  const body = [
    `**${check.name}**${check.where ? ` (${check.where})` : ''} is not answering as it should.`,
    '',
    `- Asked: ${check.url}`,
    `- What came back: ${why} (two tries, ${Math.round(WAIT_MS / 1000)} seconds apart)`,
    `- First seen: ${since} (UTC)`,
    RUN_URL ? `- The run that saw it: ${RUN_URL}` : '',
    '',
    'First look: https://www.cloudflarestatus.com, then whether a release just went out.',
    '',
    `This issue gets a comment and closes by itself when the part answers again. Status page: ${PAGE}`,
  ].filter((line) => line !== '').join('\n').replace(/\n(First look|This issue)/g, '\n\n$1');
  let r = await gh('POST', `/repos/${REPO}/issues`, { title, body, ...(ASSIGNEE ? { assignees: [ASSIGNEE] } : {}) });
  if (!r.ok && ASSIGNEE) r = await gh('POST', `/repos/${REPO}/issues`, { title, body });
  return r.ok ? r.data.number : null;
}
// True when there was nothing to close or it closed.
async function closeIssue(was, text) {
  if (!TOKEN || !REPO) return true;
  const number = was.issue ?? await findOpenIssue(`Down: ${was.name}`);
  if (!number) return true;
  const said = await gh('POST', `/repos/${REPO}/issues/${number}/comments`, { body: text });
  const closed = await gh('PATCH', `/repos/${REPO}/issues/${number}`, { state: 'closed', state_reason: 'completed' });
  return said.ok && closed.ok;
}

const cfg = readJson('checks.json', null);
const checks = cfg && Array.isArray(cfg.checks) ? cfg.checks : [];
if (!checks.length || checks.some((c) => !c.id || !c.name || !/^https:\/\//.test(c.url || ''))) {
  console.error('checks.json must list checks, each with an id, a name and an https url.');
  process.exit(2);
}
const hadStatus = existsSync('status.json');
const prev = readJson('status.json', { checks: [] });
const history = readJson('history.json', { incidents: [] });
if (!Array.isArray(history.incidents)) history.incidents = [];
const now = stamp();
const nowMs = Date.parse(now);
const openIncident = (id) => history.incidents.findLast((i) => i.id === id && !i.up_at);

const results = await Promise.all(checks.map(async (check) => {
  let why = await tryOnce(check);
  if (why) {
    console.log(`${check.name}: the first try failed (${why}); trying again in ${Math.round(WAIT_MS / 1000)} s`);
    await sleep(WAIT_MS);
    why = await tryOnce(check);
  }
  console.log(`${check.name}: ${why ? `DOWN, ${why}` : 'answering'}`);
  return { check, why };
}));

const before = new Map((prev.checks || []).map((c) => [c.id, c]));
const notes = [];
const next = [];
let trouble = false;
for (const { check, why } of results) {
  const was = before.get(check.id);
  const state = why ? 'down' : 'up';
  const stillDown = state === 'down' && was?.state === 'down';
  const entry = {
    id: check.id, name: check.name, where: check.where || '', state,
    since: was && was.state === state ? was.since : now,
    detail: state === 'down' ? (stillDown && was.detail ? was.detail : why) : '',
    issue: stillDown ? (was.issue ?? null) : null,
  };
  if (!was) notes.push(`Now watching: ${check.name}`);
  else if (was.name !== check.name || (was.where || '') !== (check.where || '')) notes.push(`Renamed: ${check.name}`);
  if (state === 'down' && !stillDown) {
    notes.push(`Down: ${check.name}`);
    history.incidents.push({ id: check.id, name: check.name, down_at: now, up_at: null, detail: why, issue: null });
  }
  if (state === 'down' && entry.issue == null && !DRY) {
    entry.issue = await openIssue(check, why, entry.since);
    if (entry.issue == null) { trouble = true; console.error(`${check.name}: the issue could NOT be opened; the next run tries again.`); }
    else {
      if (stillDown) notes.push(`Issue opened late: ${check.name}`);
      const incident = openIncident(check.id);
      if (incident) incident.issue = entry.issue;
    }
  }
  if (state === 'up' && was?.state === 'down') {
    const mins = Math.max(1, Math.round((nowMs - Date.parse(was.since)) / 60000));
    notes.push(`Back: ${check.name} (after about ${span(mins)})`);
    const incident = openIncident(check.id);
    if (incident) incident.up_at = now;
    if (!DRY && !(await closeIssue(was, `**${check.name}** answers again as of ${now} (UTC), after about ${span(mins)}.`))) { trouble = true; console.error(`${check.name}: its issue could NOT be closed.`); }
  }
  next.push(entry);
}
// A part taken off the list while it was down: its issue and its incident end here.
for (const was of prev.checks || []) {
  if (checks.some((c) => c.id === was.id)) continue;
  notes.push(`No longer watching: ${was.name}`);
  if (was.state !== 'down') continue;
  const incident = openIncident(was.id);
  if (incident) incident.up_at = now;
  if (!DRY && !(await closeIssue(was, `**${was.name}** was taken off the list of parts this watch asks, so this issue closes without an answer from it.`))) trouble = true;
}
// The nightly backup runs on the operator's own computer, and after each good run it sets this
// repository's variable BACKUP_OK_AT (seconds since 1970). No report for BACKUP_MAX_HOURS means the
// backup has stopped, or the computer it runs on has. This is kept off the public page: the issue is
// the whole alarm. Nothing happens until the first report has arrived.
const BACKUP_OK_AT = Number(process.env.BACKUP_OK_AT || 0);
const BACKUP_MAX_HOURS = Number(process.env.BACKUP_MAX_HOURS || 30);
if (BACKUP_OK_AT > 0 && !DRY && TOKEN && REPO) {
  const title = 'Down: nightly backup';
  const last = stamp(new Date(BACKUP_OK_AT * 1000));
  const hours = Math.floor((nowMs / 1000 - BACKUP_OK_AT) / 3600);
  const open = await findOpenIssue(title);
  if (hours >= BACKUP_MAX_HOURS && !open) {
    const body = [
      `The nightly backup of Kiln's database has not reported a good run for ${plural(hours, 'hour')}. The last good one reported at ${last} (UTC).`,
      '',
      'Either the backup is failing (it texts the operator when all its tries fail), or the computer it runs on is off or offline. While it is off, the alerts and texts that run there are off too.',
      '',
      'This issue closes by itself when a good backup reports in.',
      RUN_URL ? `\nThe run that saw it: ${RUN_URL}` : '',
    ].join('\n');
    let r = await gh('POST', `/repos/${REPO}/issues`, { title, body, ...(ASSIGNEE ? { assignees: [ASSIGNEE] } : {}) });
    if (!r.ok && ASSIGNEE) r = await gh('POST', `/repos/${REPO}/issues`, { title, body });
    if (!r.ok) { trouble = true; console.error('nightly backup: the issue could NOT be opened; the next run tries again.'); }
    else console.log(`nightly backup: no good run for ${hours} hours; issue opened`);
  } else if (hours < BACKUP_MAX_HOURS && open) {
    if (!(await closeIssue({ name: 'nightly backup', issue: open }, `A good backup reported in at ${last} (UTC).`))) trouble = true;
    else console.log('nightly backup: reported in again; issue closed');
  } else console.log(`nightly backup: last good run ${hours} hours ago${open ? ' (issue open)' : ''}`);
}
const lastWritten = Date.parse(prev.written || '');
if (!notes.length && (!hadStatus || Number.isNaN(lastWritten))) notes.push('First check');
if (!notes.length && nowMs - lastWritten > STAMP_DAYS * DAY) notes.push('Weekly stamp: still watching');

history.incidents = history.incidents.filter((i) => !i.up_at || nowMs - Date.parse(i.up_at) < KEEP_DAYS * DAY);
const changed = notes.length > 0;
if (changed && !DRY) {
  writeFileSync('status.json', `${JSON.stringify({ written: now, watching_since: prev.watching_since || now, checks: next }, null, 2)}\n`);
  writeFileSync('history.json', `${JSON.stringify(history, null, 2)}\n`);
}
const message = notes.join('; ').replace(/[\r\n]+/g, ' ').slice(0, 200);
console.log(changed ? `Changed: ${message}${DRY ? ' (dry run: nothing written)' : ''}` : 'Nothing changed since the last written state.');
if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `changed=${changed}\nmessage=${message}\n`);
if (process.env.GITHUB_STEP_SUMMARY) {
  const rows = next.map((c) => `| ${c.name} | ${c.state === 'up' ? 'answering' : `NOT answering: ${c.detail}`} |`);
  appendFileSync(process.env.GITHUB_STEP_SUMMARY, `| Part | At ${now} |\n| --- | --- |\n${rows.join('\n')}\n\n${changed ? `Changed: ${message}` : 'Nothing changed.'}\n`);
}
process.exit(trouble ? 1 : 0);
