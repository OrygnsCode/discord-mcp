// Receives discord-mcp's anonymous usage reports and keeps daily counts.
// The client side is src/usageReport.ts; docs/privacy.md lists the fields.
//
//   POST /discord-mcp/v1/ping    the daily report of an install
//   POST /discord-mcp/v1/setup   one setup wizard run
//   POST /discord-mcp/v1/found   how someone found it, asked after a first setup
//   GET  /discord-mcp/v1/stats   the counts, for whoever holds STATS_TOKEN
//
// It answers nothing outside those paths.
//
// The POST paths must stay up for good: every published version sends to
// them, including versions that can no longer be updated. Every value is
// checked against a fixed list or pattern; anything else is counted as
// "other" or dropped, so a report can never add a row of its own making.

import { TOOLS } from './tools.js';

const SCHEMA = 1;
const BASE = '/discord-mcp/v1';
const MAX_BODY = 64 * 1024;
const MAX_DAYS = 7;
const MAX_TOOLS = 250;
// The most rows one report adds to: a week of every tool, used and failed,
// and of error numbers, the most a client sends. A real report adds a few
// dozen.
const MAX_ROWS = 3200;
// Tool and error number pairs a day can carry, and the shape of a number.
const MAX_CODES = 30;
const CODE_RE = /^(?:\d{1,6}|http_\d{3}|none)$/;
// The name an app not on the list gives itself, as the client cleans it:
// lowercase letters, digits and dashes, no long run of digits.
const MAX_OTHER_APPS = 3;
const OTHER_APP_RE = /^[a-z][a-z0-9-]{1,31}$/;
const LOG_DAYS = 7;
const NONCE_DAYS = 3;
const DAY_MS = 86_400_000;

const VERSION_RE = /^\d{1,4}\.\d{1,4}\.\d{1,4}(?:-[0-9A-Za-z.]{1,32})?$/;
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const NONCE_RE = /^[0-9a-f]{32}$/;
const COUNTRY_RE = /^[A-Z][A-Z0-9]$/;

const OS = new Set(['windows', 'macos', 'linux', 'other']);
const APPS = new Set([
  'claude-desktop', 'claude-code', 'cursor', 'vscode', 'windsurf', 'roo-code', 'cline', 'codex', 'zed',
  'goose', 'continue', 'lm-studio', 'gemini-cli', 'kiro', 'chatgpt', 'jetbrains', 'opencode', 'warp',
  'librechat', 'other', 'unknown',
]);
const INSTALLS = new Set(['wizard', 'npx', 'global', 'docker', 'mcpb', 'source', 'other']);
const CONTEXTS = new Set(['default', 'container']);
const BOTS = new Set(['1', '2-3', '4+']);
const SERVERS = new Set(['0', '1', '2-5', '6-20', '21+']);
const LARGEST = new Set(['<50', '50-500', '500-5k', '5k+']);
const AGES = new Set(['0', '1-7', '8-30', '31-90', '90+']);
// Since 2.6.0: on how many of the last seven days it was used.
const USED = new Set(['1', '2-3', '4+']);
const COUNTS = new Set(['1-9', '10-99', '100+']);
// Since 2.2.0 the client also counts expired confirmations, failed calls
// per tool (a day's `failed`), and the error kinds hierarchy, ambiguous,
// server_limit, file, confirm and discord_error. An older client never
// sends them. From 2.6.0, also how a confirmation was given or ended.
const GATE = new Set([
  'preview', 'confirmed', 'declined', 'expired', 'token_yes', 'box', 'box_yes', 'box_no', 'box_closed', 'box_unticked',
  'box_app', 'box_unanswered',
]);
// Since 2.3.0 also no_server, community_required, blueprint_invalid,
// discord_5xx, timeout and internal.
const ERRORS = new Set([
  'permission', 'hierarchy', 'intents', 'rate_limited', 'not_found', 'ambiguous', 'validation', 'server_limit', 'file',
  'confirm', 'no_token', 'network', 'discord_error', 'no_server', 'community_required', 'blueprint_invalid',
  'discord_5xx', 'timeout', 'internal', 'other',
]);
const FLOWS = new Set(['fresh', 'add_bot', 'reregister', 'upgrade', 'update']);
const OUTCOMES = new Set(['completed', 'unfinished', 'cancelled', 'failed']);
const SETUP_APPS = new Set(['claude-desktop', 'claude-code', 'cursor', 'windsurf', 'snippet', 'other']);
const SETUP_STEPS = new Set(['start', 'token', 'intents', 'name', 'invite', 'server', 'save', 'register']);
const SETUP_ERRORS = new Set(['network', 'certificate', 'files', 'terminal', 'old_node', 'other']);
const SETUP_FILES = new Set(['home_folder', 'env', 'bots', 'client_config', 'client_backup', 'other']);
const SETUP_CODES = new Set([
  'ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'ENETUNREACH',
  'EHOSTUNREACH', 'ENETDOWN', 'ECONNABORTED', 'EPIPE', 'EPROTO', 'UND_ERR_SOCKET',
  'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT', 'timeout',
  'SELF_SIGNED_CERT_IN_CHAIN', 'DEPTH_ZERO_SELF_SIGNED_CERT', 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'UNABLE_TO_GET_ISSUER_CERT', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'CERT_HAS_EXPIRED',
  'CERT_NOT_YET_VALID', 'CERT_UNTRUSTED', 'ERR_TLS_CERT_ALTNAME_INVALID', 'ERR_SSL',
  'EACCES', 'EPERM', 'EBUSY', 'ENOSPC', 'EROFS', 'ENOENT', 'EEXIST', 'ENOTDIR', 'EISDIR',
  'EMFILE', 'ENFILE', 'EIO', 'ELOOP', 'ENAMETOOLONG', 'EXDEV', 'EINVAL', 'UNKNOWN',
  'ENOTTY', 'EBADF', 'EAGAIN',
  'TypeError', 'RangeError', 'ReferenceError', 'SyntaxError',
  'none', 'other',
]);
const SETUP_TROUBLE = new Set([
  'input_visible', 'token_cleaned', 'token_ctrl_v', 'token_control', 'token_unusable', 'token_secret', 'token_id', 'token_public_key',
  'token_rejected', 'token_empty', 'discord_429', 'discord_403', 'discord_5xx', 'discord_other', 'network_retry',
  'intents_off', 'no_servers', 'servers_unlisted', 'npx_copy_failed', 'config_invalid',
]);
const NODE_RE = /^[1-9]\d$/;
// The wizard's token step: whether one was accepted, how many were entered,
// and how long it took.
const ACCEPTED = new Set(['yes', 'no']);
const TRIES = new Set(['0', '1', '2-3', '4+']);
const TOOK = new Set(['<1m', '1-5m', '5-15m', '15m+']);
const FOUND = new Set(['ai', 'directory', 'github', 'google', 'youtube', 'community', 'friend', 'other']);
const KINDS = { ping: [cleanPing, pingRows], setup: [cleanSetup, setupRows], found: [cleanFound, foundRows] };

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const kind = url.pathname.startsWith(`${BASE}/`) ? url.pathname.slice(BASE.length + 1) : '';
    if (request.method === 'POST' && Object.hasOwn(KINDS, kind)) return receive(request, env, kind);
    // Everything else is private. A failed check answers 404, like an
    // address that does not exist, and an unset STATS_TOKEN refuses all.
    if (request.method === 'GET' && url.pathname === `${BASE}/stats` && (await authorized(request, env))) {
      // ?day=YYYY-MM-DD: every count kept for that one day, as stored, for
      // a reader that keeps its own daily copy. Without it, as before.
      if (url.searchParams.has('day')) {
        const day = url.searchParams.get('day') ?? '';
        if (!isDay(day)) return new Response('day must be YYYY-MM-DD', { status: 400 });
        return Response.json(await oneDay(env.DB, day));
      }
      return Response.json(await stats(env.DB, intParam(url, 'days', 30, 1, 400)));
    }
    return new Response('not found', { status: 404 });
  },

  // Once a day: forget report numbers after three days and the log after seven.
  async scheduled(controller, env) {
    const now = controller.scheduledTime;
    await env.DB.batch([
      env.DB.prepare('DELETE FROM nonces WHERE seen < ?1').bind(isoDay(now - NONCE_DAYS * DAY_MS)),
      env.DB.prepare('DELETE FROM log WHERE ts < ?1').bind(new Date(now - LOG_DAYS * DAY_MS).toISOString()),
    ]);
  },
};

// ── receiving ─────────────────────────────────────────────────────────────

async function receive(request, env, kind) {
  // An address sending far more than any client would is not recorded past
  // the limit. The address is only the limiter's key and is never stored.
  const address = request.headers.get('cf-connecting-ip');
  if (address && env.PING_LIMIT) {
    const { success } = await env.PING_LIMIT.limit({ key: limitKey(address) });
    if (!success) return new Response(null, { status: 204 });
  }

  const declared = Number(request.headers.get('content-length') ?? '0');
  if (declared > MAX_BODY) return new Response('too large', { status: 413 });
  const text = await request.text();
  if (text.length > MAX_BODY) return new Response('too large', { status: 413 });
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    return new Response('bad json', { status: 400 });
  }
  if (!body || typeof body !== 'object' || body.s !== SCHEMA || typeof body.nonce !== 'string' || !NONCE_RE.test(body.nonce)) {
    return new Response('bad report', { status: 400 });
  }

  const now = Date.now();
  const today = isoDay(now);
  const country = typeof request.cf?.country === 'string' && COUNTRY_RE.test(request.cf.country) ? request.cf.country : 'XX';
  const [cleaned, rowsOf] = KINDS[kind];
  const clean = cleaned(body, now);
  const rows = rowsOf(clean, today, country);

  // One transaction: the report's number, the counts, the log. A number
  // seen before (a report sent again after an answer that never arrived)
  // turns fresh to 0, and the two inserts after it then add nothing. If
  // anything fails, none of it stays, and the client's retry counts.
  const fresh = 'SELECT fresh FROM nonces WHERE nonce = ?2';
  try {
    await env.DB.batch([
      env.DB.prepare(
        'INSERT INTO nonces (nonce, seen, fresh) VALUES (?1, ?2, 1) ON CONFLICT (nonce) DO UPDATE SET fresh = 0',
      ).bind(body.nonce, today),
      // Every count in one statement.
      env.DB.prepare(
        `INSERT INTO daily (day, metric, key, n)
         SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]'), json_extract(value, '$[2]'), 1
         FROM json_each(?1) WHERE (${fresh}) = 1
         ON CONFLICT (day, metric, key) DO UPDATE SET n = n + 1`,
      ).bind(JSON.stringify(rows), body.nonce),
      // How someone found it is only counted: in the log it would sit next to
      // the setup report it came after.
      ...(kind === 'found'
        ? []
        : [
            env.DB.prepare(`INSERT INTO log (ts, kind, body) SELECT ?1, ?3, ?4 WHERE (${fresh}) = 1`).bind(
              new Date(now).toISOString(),
              body.nonce,
              kind,
              JSON.stringify({ ...clean, country }),
            ),
          ]),
    ]);
  } catch (err) {
    console.error('report not recorded', String(err));
    return new Response('error', { status: 500 });
  }
  return new Response(null, { status: 204 });
}

function pick(value, allowed, fallback = 'other') {
  return typeof value === 'string' && allowed.has(value) ? value : fallback;
}

function version(value) {
  return typeof value === 'string' && VERSION_RE.test(value) ? value : 'other';
}

// A key not on the list is dropped, or, with fold, counted once as 'other'.
function bandMap(value, keys, fold = false) {
  const out = {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) return out;
  let n = 0;
  for (const [k, band] of Object.entries(value)) {
    if (n >= MAX_TOOLS) break;
    if (!COUNTS.has(band)) continue;
    const key = keys.has(k) ? k : fold ? 'other' : undefined;
    if (key === undefined || key in out) continue;
    out[key] = band;
    n += 1;
  }
  return out;
}

// From 2.3.0, a day's failed calls that no kind of error fits, as
// "<tool>|<number>": Discord's error number, http_<status>, or none. A tool
// not on the list, or a number not of that shape, is counted as other.
function codeMap(value) {
  const out = {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) return out;
  let n = 0;
  for (const [k, band] of Object.entries(value)) {
    if (n >= MAX_CODES) break;
    if (!COUNTS.has(band)) continue;
    const bar = k.indexOf('|');
    const tool = bar > 0 && TOOLS.has(k.slice(0, bar)) ? k.slice(0, bar) : 'other';
    const code = bar > 0 && CODE_RE.test(k.slice(bar + 1)) ? k.slice(bar + 1) : 'other';
    const key = `${tool}|${code}`;
    if (key in out) continue;
    out[key] = band;
    n += 1;
  }
  return out;
}

// What the rate limit counts an address under: an IPv4 address itself, and
// an IPv6 address by its first 64 bits, the part a network is given (every
// device on it picks the rest, so one sender can use as many as it likes).
export function limitKey(address) {
  if (!address.includes(':')) return address;
  // An IPv4 address written the IPv6 way.
  if (address.includes('.')) return address.slice(address.lastIndexOf(':') + 1);
  const [head, tail = ''] = address.split('::');
  const front = head ? head.split(':') : [];
  const back = address.includes('::') && tail ? tail.split(':') : [];
  const groups = address.includes('::') ? [...front, ...Array(Math.max(0, 8 - front.length - back.length)).fill('0'), ...back] : front;
  return `${groups.slice(0, 4).map((g) => (parseInt(g, 16) || 0).toString(16)).join(':')}::/64`;
}

// The report reduced to what is allowed. A finished day is only taken from
// the last six weeks and never from the future.
export function cleanPing(body, now) {
  const first = body.first && typeof body.first === 'object' ? body.first : {};
  const earliest = isoDay(now - 42 * DAY_MS);
  const latest = isoDay(now + DAY_MS);
  const days = [];
  const seen = new Set();
  for (const d of Array.isArray(body.days) ? body.days : []) {
    if (days.length >= MAX_DAYS) break;
    if (!d || typeof d.d !== 'string' || !DAY_RE.test(d.d) || d.d < earliest || d.d > latest || seen.has(d.d)) continue;
    seen.add(d.d);
    days.push({
      d: d.d,
      tools: bandMap(d.tools, TOOLS, true),
      failed: bandMap(d.failed, TOOLS, true),
      gate: bandMap(d.gate, GATE),
      errors: bandMap(d.errors, ERRORS),
      codes: codeMap(d.codes),
      apps: [...new Set((Array.isArray(d.apps) ? d.apps : []).slice(0, 10).map((a) => pick(a, APPS)))],
      others: [...new Set((Array.isArray(d.others) ? d.others.slice(0, 10) : []).filter((a) => typeof a === 'string' && OTHER_APP_RE.test(a) && !/\d{5,}/.test(a)))].slice(0, MAX_OTHER_APPS),
    });
  }
  return {
    v: version(body.v),
    os: pick(body.os, OS),
    app: pick(body.app, APPS),
    install: pick(body.install, INSTALLS),
    ctx: pick(body.ctx, CONTEXTS),
    bots: pick(body.bots, BOTS),
    servers: pick(body.servers, SERVERS, 'unknown'),
    largest: pick(body.largest, LARGEST, 'unknown'),
    age: pick(body.age, AGES),
    ...(body.used !== undefined ? { used: pick(body.used, USED) } : {}),
    first: { week: first.week === true, month: first.month === true, ever: first.ever === true },
    days,
  };
}

// From 2.1.1 a run also says which major Node.js it ran on and what went
// wrong along the way; one that did not complete, where it stopped; and one
// that failed, the kind of error and its code. From 2.3.0 a run that failed
// on files also says which of its files. From 2.6.0 a run that got to the
// token step says how that went.
// Earlier versions send none of these, and nothing is counted for a field
// that is not there.
export function cleanSetup(body) {
  const outcome = pick(body.outcome, OUTCOMES);
  const trouble = Array.isArray(body.trouble) ? body.trouble.slice(0, SETUP_TROUBLE.size) : [];
  return {
    v: version(body.v),
    os: pick(body.os, OS),
    install: pick(body.install, INSTALLS),
    flow: pick(body.flow, FLOWS),
    outcome,
    apps: [...new Set((Array.isArray(body.apps) ? body.apps : []).slice(0, 5).map((a) => pick(a, SETUP_APPS)))],
    ...(body.node !== undefined ? { node: typeof body.node === 'string' && NODE_RE.test(body.node) ? body.node : 'other' } : {}),
    ...(trouble.length > 0 ? { trouble: [...new Set(trouble.map((t) => pick(t, SETUP_TROUBLE)))] } : {}),
    ...(body.tries !== undefined ? { accepted: pick(body.accepted, ACCEPTED), tries: pick(body.tries, TRIES), took: pick(body.took, TOOK) } : {}),
    ...(outcome !== 'completed' && body.step !== undefined ? { step: pick(body.step, SETUP_STEPS) } : {}),
    ...(outcome === 'failed' && body.error !== undefined ? { error: pick(body.error, SETUP_ERRORS) } : {}),
    ...(outcome === 'failed' && body.error !== undefined && body.code !== undefined ? { code: pick(body.code, SETUP_CODES) } : {}),
    ...(outcome === 'failed' && body.error === 'files' && body.file !== undefined ? { file: pick(body.file, SETUP_FILES) } : {}),
  };
}

// How someone found discord-mcp, from a fixed list, after a first setup.
export function cleanFound(body) {
  return { v: version(body.v), install: pick(body.install, INSTALLS), found: pick(body.found, FOUND) };
}

export function foundRows(r, today) {
  return r.install === 'source' ? [[today, 'dev_pings', 'found']] : [[today, 'found', r.found]];
}

// The rows a report adds one to. A report from a source checkout is
// development: it is counted apart and touches nothing else.
export function pingRows(r, today, country) {
  if (r.install === 'source') return [[today, 'dev_pings', '']];
  const rows = [
    [today, 'pings', ''],
    [today, 'version', r.v],
    [today, 'os', r.os],
    [today, 'app', r.app],
    [today, 'install', r.install],
    [today, 'ctx', r.ctx],
    [today, 'country', country],
    [today, 'bots', r.bots],
    [today, 'servers', r.servers],
    [today, 'largest', r.largest],
    [today, 'age', r.age],
  ];
  // A container run without a saved state is first of everything every
  // time, so those count apart: key '' stays real installs, as it always
  // was, and 'container' holds the runs that only look new.
  const firstKey = r.ctx === 'container' ? 'container' : '';
  if (r.first.week) rows.push([today, 'first_week', firstKey]);
  if (r.first.month) rows.push([today, 'first_month', firstKey]);
  if (r.first.ever) rows.push([today, 'first_ever', firstKey]);
  // By how long it has been installed: a new install cannot have used many
  // days yet. In a container without a saved state every day is the first.
  // used_days counts an install on each day it is used; used_week only on its
  // first day of a week, so that over a week each install counts once.
  if (r.used) {
    const key = `${r.ctx === 'container' ? 'container' : r.age}|${r.used}`;
    rows.push([today, 'used_days', key]);
    if (r.first.week) rows.push([today, 'used_week', key]);
  }
  for (const d of r.days) {
    rows.push([d.d, 'reports', '']);
    for (const [tool, band] of Object.entries(d.tools)) rows.push([d.d, 'tool', `${tool}|${band}`]);
    for (const [tool, band] of Object.entries(d.failed)) rows.push([d.d, 'tool_failed', `${tool}|${band}`]);
    for (const [event, band] of Object.entries(d.gate)) rows.push([d.d, 'gate', `${event}|${band}`]);
    for (const [cls, band] of Object.entries(d.errors)) rows.push([d.d, 'error', `${cls}|${band}`]);
    for (const [pair, band] of Object.entries(d.codes ?? {})) rows.push([d.d, 'error_code', `${pair}|${band}`]);
    for (const name of d.others ?? []) rows.push([d.d, 'other_app', name]);
    for (const app of d.apps) rows.push([d.d, 'active_app', app]);
  }
  return rows.slice(0, MAX_ROWS);
}

export function setupRows(r, today) {
  if (r.install === 'source') return [[today, 'dev_pings', 'setup']];
  const rows = [
    [today, 'setup', `${r.flow}|${r.outcome}`],
    [today, 'setup_version', r.v],
    [today, 'setup_os', r.os],
    [today, 'setup_install', r.install],
  ];
  for (const app of r.apps) rows.push([today, 'setup_app', app]);
  if (r.node) rows.push([today, 'setup_node', `${r.outcome}|${r.node}`]);
  for (const t of r.trouble ?? []) rows.push([today, 'setup_trouble', `${r.outcome}|${t}`]);
  if (r.tries) rows.push([today, 'setup_token', `${r.accepted}|${r.tries}|${r.took}`]);
  if (r.step) rows.push([today, 'setup_step', `${r.outcome}|${r.step}`]);
  if (r.error) rows.push([today, 'setup_error', `${r.step ?? '-'}|${r.error}`]);
  if (r.code) rows.push([today, 'setup_code', `${r.error}|${r.code}`]);
  if (r.file) rows.push([today, 'setup_file', `${r.file}|${r.code ?? 'none'}`]);
  return rows;
}

// ── stats ─────────────────────────────────────────────────────────────────

async function authorized(request, env) {
  if (!env.STATS_TOKEN) return false;
  const given = (request.headers.get('authorization') ?? '').replace(/^Bearer\s+/i, '');
  const a = new TextEncoder().encode(given);
  const b = new TextEncoder().encode(env.STATS_TOKEN);
  if (a.byteLength !== b.byteLength) return false;
  return crypto.subtle.timingSafeEqual(a, b);
}

function intParam(url, name, fallback, min, max) {
  const n = Number(url.searchParams.get(name));
  return Number.isInteger(n) && n >= min && n <= max ? n : fallback;
}

// A real calendar day, written YYYY-MM-DD.
function isDay(text) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) return false;
  const at = new Date(`${text}T00:00:00Z`);
  return !Number.isNaN(at.getTime()) && at.toISOString().slice(0, 10) === text;
}

// Every count kept for one day: { day, rows: [{ metric, key, n }] }.
async function oneDay(db, day) {
  const { results } = await db.prepare('SELECT metric, key, n FROM daily WHERE day = ?1 ORDER BY metric, key').bind(day).all();
  return { day, rows: results.map(({ metric, key, n }) => ({ metric, key, n })) };
}

// The counts for the last `days` days: a line per day for the headline
// figures, and every breakdown summed over the span.
async function stats(db, days) {
  const from = isoDay(Date.now() - (days - 1) * DAY_MS);
  const { results } = await db.prepare('SELECT day, metric, key, n FROM daily WHERE day >= ?1 ORDER BY day').bind(from).all();
  const perDay = {};
  const totals = {};
  for (const { day, metric, key, n } of results) {
    if (['pings', 'first_week', 'first_month', 'first_ever', 'reports', 'dev_pings'].includes(metric) && key !== 'setup' && key !== 'found' && key !== 'container') {
      perDay[day] ??= { pings: 0, first_week: 0, first_month: 0, first_ever: 0, reports: 0, dev_pings: 0 };
      perDay[day][metric] += n;
      continue;
    }
    totals[metric] ??= {};
    totals[metric][key || '-'] = (totals[metric][key || '-'] ?? 0) + n;
  }
  return { from, days, perDay, totals };
}

function isoDay(ms) {
  return new Date(ms).toISOString().slice(0, 10);
}
