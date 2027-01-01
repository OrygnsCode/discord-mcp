// Tests for the usage stats receiver, run against the real Worker on a
// local D1 (Miniflare): validation, de-duplication, the counting, the rate
// limit, the private stats, the daily pruning, and a report from the real
// client code. Run with: npm test (in telemetry/), after the main build.
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const here = fileURLToPath(new URL("..", import.meta.url));
let failures = 0;
function check(condition, label) {
  if (condition) console.log(`ok: ${label}`);
  else {
    failures += 1;
    console.error(`FAIL: ${label}`);
  }
}

const migration = readFileSync(join(here, "migrations", "0001_init.sql"), "utf8")
  .split("\n")
  .filter((l) => !l.trim().startsWith("--"))
  .join("\n")
  .split(";")
  .map((s) => s.trim())
  .filter(Boolean);

async function start(bindings = { STATS_TOKEN: "test-stats-token" }, limit = 1000) {
  const mf = new Miniflare(convertV4MiniflareOptions({
    modulesRoot: here,
    modules: [
      { type: "ESModule", path: join(here, "src", "worker.js") },
      { type: "ESModule", path: join(here, "src", "tools.js") },
    ],
    compatibilityDate: "2025-11-01",
    d1Databases: { DB: "local-test" },
    bindings,
    ratelimits: { PING_LIMIT: { namespace_id: "2101", simple: { limit, period: 60 } } },
  }));
  const db = await mf.getD1Database("DB");
  for (const statement of migration) await db.prepare(statement).run();
  return { mf, db };
}

const today = new Date().toISOString().slice(0, 10);
const daysAgo = (n) => new Date(Date.now() - n * 86_400_000).toISOString().slice(0, 10);
const hex = (n) => n.toString(16).padStart(32, "0");
let next = 1;
const report = (extra = {}) => ({
  s: 1,
  day: today,
  nonce: hex(next++),
  v: "2.1.0",
  os: "windows",
  app: "claude-desktop",
  install: "wizard",
  ctx: "default",
  bots: "1",
  servers: "2-5",
  largest: "50-500",
  age: "8-30",
  first: { week: true, month: false, ever: false },
  days: [{ d: daysAgo(1), tools: { send_message: "10-99", read_messages: "1-9" }, gate: { preview: "1-9" }, errors: { permission: "1-9" }, apps: ["claude-desktop"] }],
  ...extra,
});

const { mf, db } = await start();
const send = (path, body, headers = {}) =>
  mf.dispatchFetch(`http://localhost${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", "cf-connecting-ip": "203.0.113.7", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
    cf: { country: "DE" },
  });
const count = async (day, metric, key = "") =>
  (await db.prepare("SELECT n FROM daily WHERE day = ?1 AND metric = ?2 AND key = ?3").bind(day, metric, key).first())?.n ?? 0;
const logRows = async () => (await db.prepare("SELECT COUNT(*) AS c FROM log").first()).c;

try {
  // Every kind of error and confirmation event the client can count is one
  // the receiver keeps.
  const { ERROR_CLASSES, GATE_EVENTS } = await import("../../dist/usageStats.js");
  const d9 = daysAgo(9);
  await send("/discord-mcp/v1/ping", report({ days: [{ d: d9, tools: { list_roles: "1-9" }, gate: Object.fromEntries(GATE_EVENTS.map((g) => [g, "1-9"])), errors: Object.fromEntries(ERROR_CLASSES.map((c) => [c, "1-9"])), apps: ["claude-code"] }] }));
  const lostClasses = [];
  for (const c of ERROR_CLASSES) if ((await count(d9, "error", `${c}|1-9`)) !== 1) lostClasses.push(c);
  check(lostClasses.length === 0 && ERROR_CLASSES.length === 20, `the receiver keeps every kind of error the client counts (${ERROR_CLASSES.length}; not kept: ${lostClasses.join(", ") || "none"})`);
  const lostGate = [];
  for (const g of GATE_EVENTS) if ((await count(d9, "gate", `${g}|1-9`)) !== 1) lostGate.push(g);
  check(lostGate.length === 0 && GATE_EVENTS.includes("expired"), `and every confirmation event (${GATE_EVENTS.join(", ")}; not kept: ${lostGate.join(", ") || "none"})`);
  const d10 = daysAgo(10);
  await send("/discord-mcp/v1/ping", report({ days: [{ d: d10, tools: { create_emoji: "10-99", update_role: "1-9" }, failed: { create_emoji: "10-99", "Not A Tool!": "1-9", update_role: "999" }, gate: {}, errors: { file: "10-99" }, apps: ["claude-code"] }] }));
  check((await count(d10, "tool_failed", "create_emoji|10-99")) === 1 && (await count(d10, "tool_failed", "update_role|999")) === 0 && (await db.prepare("SELECT COUNT(*) AS c FROM daily WHERE metric = 'tool_failed' AND key LIKE 'Not%'").first()).c === 0, "failed calls are kept per tool, by the same rules as tool counts");
  // A container run without saved state is first of everything every time:
  // it is counted apart, not as a new install.
  await send("/discord-mcp/v1/ping", report({ ctx: "container", first: { week: true, month: true, ever: true } }));
  await send("/discord-mcp/v1/ping", report({ ctx: "default", first: { week: true, month: true, ever: true } }));
  check((await count(today, "first_ever", "")) === 1 && (await count(today, "first_ever", "container")) === 1 && (await count(today, "first_month", "container")) === 1, "a container run that looks new is counted apart from new installs");
  const statsRes = await mf.dispatchFetch("http://localhost/discord-mcp/v1/stats?days=2", { headers: { authorization: "Bearer test-stats-token" } });
  const statsBody = await statsRes.json();
  check(statsBody.perDay[today]?.first_ever === 1 && statsBody.totals.first_ever?.container === 1, `and the stats keep it out of the daily new-install count (${JSON.stringify(statsBody.perDay[today])})`);
  await db.prepare("DELETE FROM daily").run();
  await db.prepare("DELETE FROM log").run();
  await db.prepare("DELETE FROM nonces").run();

  // A good report.
  const first = report();
  let res = await send("/discord-mcp/v1/ping", first);
  check(res.status === 204, `a report is taken (${res.status})`);
  check((await count(today, "pings")) === 1 && (await count(today, "version", "2.1.0")) === 1 && (await count(today, "app", "claude-desktop")) === 1 && (await count(today, "country", "DE")) === 1, "it counts as one report today, by version, app and country");
  check((await count(today, "first_week")) === 1 && (await count(today, "first_month")) === 0 && (await count(today, "first_ever")) === 0, "the first-of flags count only when set");
  const y = daysAgo(1);
  check((await count(y, "reports")) === 1 && (await count(y, "tool", "send_message|10-99")) === 1 && (await count(y, "tool", "read_messages|1-9")) === 1 && (await count(y, "gate", "preview|1-9")) === 1 && (await count(y, "error", "permission|1-9")) === 1 && (await count(y, "active_app", "claude-desktop")) === 1, "yesterday's counts go under yesterday");
  const logged = await db.prepare("SELECT body FROM log").first();
  check((await logRows()) === 1 && !logged.body.includes("203.0.113.7") && !logged.body.includes(first.nonce) && JSON.parse(logged.body).country === "DE", "the log keeps the report without its address or number");

  // The same report again counts once.
  res = await send("/discord-mcp/v1/ping", first);
  check(res.status === 204 && (await count(today, "pings")) === 1 && (await count(y, "tool", "send_message|10-99")) === 1 && (await logRows()) === 1, "the same report sent again is counted once");
  await send("/discord-mcp/v1/ping", report());
  check((await count(today, "pings")) === 2 && (await count(y, "tool", "send_message|10-99")) === 2, "another install's report adds to the counts");

  // Values outside the lists.
  await send("/discord-mcp/v1/ping", report({ os: "plan9", app: "<script>", install: "evil", v: "1.2", bots: "999", servers: undefined, largest: "huge", age: "old", ctx: "space", first: "yes" }));
  check((await count(today, "os", "other")) === 1 && (await count(today, "app", "other")) === 1 && (await count(today, "install", "other")) === 1 && (await count(today, "version", "other")) === 1 && (await count(today, "bots", "other")) === 1 && (await count(today, "servers", "unknown")) === 1 && (await count(today, "largest", "unknown")) === 1 && (await count(today, "ctx", "other")) === 1, "values outside the lists are counted as other or unknown");
  check((await db.prepare("SELECT COUNT(*) AS c FROM daily WHERE key LIKE '%script%' OR key LIKE '%evil%' OR key LIKE '%plan9%'").first()).c === 0, "and never stored as sent");
  await send("/discord-mcp/v1/ping", report({ days: [
    { d: daysAgo(2), tools: { "DROP TABLE x": "1-9", ok_tool: "999", list_roles: "1-9", ["a".repeat(60)]: "10-99", made_up_tool: "1-9" }, gate: { approve_all: "1-9" }, errors: { "<x>": "1-9" }, apps: ["evil", "cursor"] },
    { d: daysAgo(2), tools: { twice: "1-9" } },
    { d: daysAgo(-5), tools: { future: "1-9" } },
    { d: daysAgo(100), tools: { ancient: "1-9" } },
    { d: "yesterday", tools: { words: "1-9" } },
  ] }));
  const d2 = daysAgo(2);
  check((await count(d2, "tool", "list_roles|1-9")) === 1 && (await db.prepare("SELECT COUNT(*) AS c FROM daily WHERE key LIKE 'DROP%' OR key LIKE 'ok_tool%' OR key LIKE 'aaaa%' OR key LIKE 'made_up%' OR key LIKE 'approve%' OR key LIKE '<x>%' OR key LIKE 'twice%' OR key LIKE 'future%' OR key LIKE 'ancient%' OR key LIKE 'words%'").first()).c === 0, "tool names, bands and days outside the rules are never stored");
  check((await db.prepare("SELECT COUNT(*) AS c FROM daily WHERE day = ?1 AND metric = 'tool' AND key LIKE 'other|%'").bind(d2).first()).c === 1, "a name that is not a tool is counted once as other, whatever it was");
  check((await count(d2, "active_app", "other")) === 1 && (await count(d2, "active_app", "cursor")) === 1, "and unknown apps count as other");
  const many = Array.from({ length: 12 }, (_, i) => ({ d: daysAgo(i + 3), tools: { find: "100+" } }));
  await send("/discord-mcp/v1/ping", report({ days: many }));
  check((await db.prepare("SELECT COUNT(*) AS c FROM daily WHERE metric = 'tool' AND key = 'find|100+'").first()).c === 7, "at most seven days per report");
  // A flood of made-up names adds no rows: they all fold into one.
  const rowsBefore = (await db.prepare("SELECT COUNT(*) AS c FROM daily").first()).c;
  await send("/discord-mcp/v1/ping", report({ days: Array.from({ length: 7 }, (_, i) => ({ d: daysAgo(i + 20), tools: Object.fromEntries(Array.from({ length: 250 }, (_, t) => [`qx${t}`, "1-9"])), failed: Object.fromEntries(Array.from({ length: 250 }, (_, t) => [`zz${t}`, "1-9"])) })) }));
  const rowsAfter = (await db.prepare("SELECT COUNT(*) AS c FROM daily").first()).c;
  check(rowsAfter - rowsBefore <= 7 * 3 + 1, `a report of 3,500 made-up names adds a handful of rows, not thousands (${rowsAfter - rowsBefore})`);

  // Reports that are not reports.
  check((await send("/discord-mcp/v1/ping", "{not json")).status === 400, "not JSON: 400");
  check((await send("/discord-mcp/v1/ping", { ...report(), nonce: "short" })).status === 400, "no proper number: 400");
  check((await send("/discord-mcp/v1/ping", { ...report(), s: 2 })).status === 400, "an unknown schema: 400");
  check((await send("/discord-mcp/v1/ping", { ...report(), pad: "x".repeat(70_000) })).status === 413, "too large: 413");
  // A week of every tool every day, as the client sends it at most.
  const { TOOLS } = await import("../src/tools.js");
  const names = [...TOOLS];
  const heavy = report({ days: Array.from({ length: 7 }, (_, i) => ({ d: daysAgo(i + 1), tools: Object.fromEntries(names.map((n) => [n, "10-99"])), failed: Object.fromEntries(names.map((n) => [n, "1-9"])), gate: { preview: "1-9" }, errors: { other: "1-9" }, apps: ["cursor"] })) });
  const heavyBody = JSON.stringify(heavy);
  res = await send("/discord-mcp/v1/ping", heavyBody);
  const last = names.at(-1);
  check(heavyBody.length < 64 * 1024 && res.status === 204 && (await count(daysAgo(7), "tool", `${last}|10-99`)) === 1 && (await count(daysAgo(7), "tool_failed", `${last}|1-9`)) === 1, `a week of every tool, used and failed, fits and is counted in full (${heavyBody.length} bytes)`);
  // The same week with the most error numbers a day can carry, as the
  // client fits it: it leaves out its oldest days to stay under its limit.
  {
    const { fitReport } = await import("../../dist/usageReport.js");
    const codes = Object.fromEntries(names.slice(0, 30).map((n, j) => [`${n}|${500000 + j}`, "1-9"]));
    const fullest = report({ nonce: hex(next++), days: Array.from({ length: 7 }, (_, i) => ({ d: daysAgo(i + 8), tools: Object.fromEntries(names.map((n) => [n, "10-99"])), failed: Object.fromEntries(names.map((n) => [n, "1-9"])), gate: { preview: "1-9" }, errors: { other: "1-9" }, codes, apps: ["cursor"] })) });
    const fitted = fitReport(structuredClone(fullest));
    const kept = JSON.parse(fitted).days;
    res = await send("/discord-mcp/v1/ping", fitted);
    const oldest = kept.at(-1).d;
    check(res.status === 204 && kept.length >= 6 && (await count(oldest, "tool", `${last}|10-99`)) === 1 && (await count(oldest, "error_code", `${names[29]}|500029|1-9`)) === 1, `the fullest week with error numbers, as the client fits it, is taken and counted in full (${kept.length} days, ${fitted.length} bytes)`);
  }

  // Apps not on the list, by the name they give: only names of the client's
  // shape, at most three a day.
  await send("/discord-mcp/v1/ping", report({ nonce: hex(next++), days: [{ d: daysAgo(3), tools: {}, failed: {}, gate: {}, errors: {}, apps: ["other"], others: ["BAD NAME", "a@b", 7, "x1234567", "cherry-studio", "cherry-studio", "jan", "x".repeat(40), "zed-like", "one-more"] }] }));
  const otherRows = await db.prepare("SELECT key FROM daily WHERE metric = 'other_app' AND day = ?1 ORDER BY key").bind(daysAgo(3)).all();
  check(otherRows.results.map((r) => r.key).join() === "cherry-studio,jan,zed-like", `apps not on the list: only clean names, each once, at most three (${otherRows.results.map((r) => r.key).join()})`);

  // Error numbers: a tool from the list, a number of the right shape, a band.
  await send("/discord-mcp/v1/ping", report({ nonce: hex(next++), days: [{ d: daysAgo(2), tools: {}, failed: {}, gate: {}, errors: {}, codes: { "list_roles|40060": "1-9", "not_a_tool|40060": "1-9", "list_roles|DROP TABLE": "10-99", "list_roles|http_418": "1-9", "list_roles|none": "lots", "list_roles": "1-9" }, apps: [] }] }));
  check((await count(daysAgo(2), "error_code", "list_roles|40060|1-9")) === 1 && (await count(daysAgo(2), "error_code", "other|40060|1-9")) === 1 && (await count(daysAgo(2), "error_code", "list_roles|other|10-99")) === 1 && (await count(daysAgo(2), "error_code", "list_roles|http_418|1-9")) === 1 && (await count(daysAgo(2), "error_code", "list_roles|none|lots")) === 0 && (await count(daysAgo(2), "error_code", "other|other|1-9")) === 1, "error numbers: a tool not on the list or a number of another shape counts as other, and a band not on the list is dropped");

  // Development and setup.
  const before = await count(today, "pings");
  await send("/discord-mcp/v1/ping", report({ install: "source" }));
  check((await count(today, "pings")) === before && (await count(today, "dev_pings")) === 1, "a report from a source checkout is counted apart, and nowhere else");
  await send("/discord-mcp/v1/setup", { s: 1, kind: "setup", day: today, nonce: hex(next++), v: "2.1.0", os: "macos", install: "npx", flow: "fresh", outcome: "completed", apps: ["claude-desktop", "evil"] });
  check((await count(today, "setup", "fresh|completed")) === 1 && (await count(today, "setup_app", "claude-desktop")) === 1 && (await count(today, "setup_app", "other")) === 1 && (await count(today, "setup_install", "npx")) === 1, "a setup run is counted by path, outcome and app");
  // Where a run stopped, and why it failed: the step only for a run that did
  // not complete, the kind of error only for one that failed.
  const setupRun = (extra) => send("/discord-mcp/v1/setup", { s: 1, kind: "setup", day: today, nonce: hex(next++), v: "2.1.1", os: "windows", install: "npx", flow: "fresh", apps: [], ...extra });
  await setupRun({ outcome: "failed", step: "token", error: "network" });
  check((await count(today, "setup_step", "failed|token")) === 1 && (await count(today, "setup_error", "token|network")) === 1, "a failed run is counted by the step it stopped at and its kind of error");
  await setupRun({ outcome: "cancelled", step: "invite", error: "network" });
  check((await count(today, "setup_step", "cancelled|invite")) === 1 && (await count(today, "setup_error", "invite|network")) === 0, "a cancelled run counts its step, never an error");
  await setupRun({ flow: "reregister", outcome: "completed", step: "register", error: "files" });
  check((await count(today, "setup", "reregister|completed")) === 1 && (await count(today, "setup_step", "completed|register")) === 0 && (await count(today, "setup_error", "register|files")) === 0, "a completed run counts neither");
  await setupRun({ outcome: "failed", step: "drop table", error: "EACCES C:\\Users\\someone" });
  check((await count(today, "setup_step", "failed|other")) === 1 && (await count(today, "setup_error", "other|other")) === 1, "an unknown step or kind of error is counted as other");
  const lastSetup = await db.prepare("SELECT body FROM log WHERE kind = 'setup' ORDER BY rowid DESC LIMIT 1").first();
  check(!lastSetup.body.includes("Users") && !lastSetup.body.includes("drop"), `and the log keeps only the cleaned values (${lastSetup.body})`);
  await setupRun({ outcome: "failed" });
  check((await count(today, "setup", "fresh|failed")) === 3 && (await count(today, "setup_step", "failed|other")) === 1, "a failed run from before 2.1.1, with neither, still counts as a run");
  const metricRows = async (metric) => (await db.prepare("SELECT COUNT(*) AS c FROM daily WHERE metric = ?1").bind(metric).first()).c;
  check((await metricRows("setup_node")) === 0 && (await metricRows("setup_trouble")) === 0 && (await metricRows("setup_code")) === 0, "and fields a report does not have add no counts");

  // The error code: only for a failed run, from a fixed list.
  await setupRun({ outcome: "failed", step: "token", error: "network", code: "ENOTFOUND" });
  check((await count(today, "setup_code", "network|ENOTFOUND")) === 1, "a failed run's error code is counted with its kind");
  await setupRun({ outcome: "failed", step: "save", error: "files", code: "EACCES: permission denied, open 'C:\\Users\\someone\\x.json'" });
  await setupRun({ outcome: "failed", step: "save", error: "files", code: 13 });
  check((await count(today, "setup_code", "files|other")) === 2, "a code not on the list, text or a number, is counted as other");
  await setupRun({ outcome: "cancelled", step: "token", error: "network", code: "ENOTFOUND" });
  await setupRun({ outcome: "failed", step: "token", code: "ENOTFOUND" });
  check((await count(today, "setup_code", "network|ENOTFOUND")) === 1 && (await count(today, "setup_code", "-|ENOTFOUND")) === 0 && (await metricRows("setup_code")) === 2, "no code is counted for a run that did not fail, or one with no kind of error");

  // Which file a run that failed on files was saving: only then, from a fixed list.
  check((await metricRows("setup_file")) === 0, "a run from before 2.3.0, with no file, counts none");
  await setupRun({ outcome: "failed", step: "save", error: "files", code: "EPERM", file: "env" });
  await setupRun({ outcome: "failed", step: "save", error: "files", code: "EPERM", file: "C:\\Users\\someone\\.env" });
  await setupRun({ outcome: "failed", step: "token", error: "network", code: "ENOTFOUND", file: "env" });
  await setupRun({ outcome: "cancelled", step: "save", error: "files", code: "EPERM", file: "env" });
  check((await count(today, "setup_file", "env|EPERM")) === 1 && (await count(today, "setup_file", "other|EPERM")) === 1 && (await metricRows("setup_file")) === 2, "a run that failed on files counts which file with its code, a path as other, and no other run counts one");
  const fileLog = await db.prepare("SELECT body FROM log WHERE kind = 'setup' ORDER BY rowid DESC LIMIT 3").all();
  check(fileLog.results.every((r) => !r.body.includes("Users")), "and the log never keeps the path");

  // What went wrong along the way: any outcome, each at most once.
  await setupRun({ outcome: "completed", flow: "reregister", trouble: ["token_secret", "token_secret", "intents_off", "rm -rf /", 7, null] });
  check((await count(today, "setup_trouble", "completed|token_secret")) === 1 && (await count(today, "setup_trouble", "completed|intents_off")) === 1 && (await count(today, "setup_trouble", "completed|other")) === 1, "trouble is counted for a completed run too, once each, with anything unknown as other");
  await setupRun({ outcome: "cancelled", step: "token", trouble: "token_secret" });
  await setupRun({ outcome: "cancelled", step: "token", trouble: { token_secret: true } });
  check((await count(today, "setup_trouble", "cancelled|token_secret")) === 0, "trouble that is not a list is ignored");
  const flood = await setupRun({ outcome: "cancelled", step: "token", trouble: Array.from({ length: 5000 }, (_, i) => `t${i}`) });
  check(flood.status === 204 && (await count(today, "setup_trouble", "cancelled|other")) === 1, "a flood of trouble is cut short and counted once, as other");

  // The major Node.js version.
  await setupRun({ outcome: "completed", flow: "upgrade", node: "22" });
  check((await count(today, "setup_node", "completed|22")) === 1, "the Node.js major version is counted with the outcome");
  for (const node of ["999", "7", "22.11.0", "0", "", "abc", 22]) await setupRun({ outcome: "completed", flow: "upgrade", node });
  check((await count(today, "setup_node", "completed|other")) === 7, "anything else is counted as other");

  // Every row a setup report adds stays small, whatever it carries.
  const countsBefore = await db.prepare("SELECT COALESCE(SUM(n), 0) AS n FROM daily").first();
  await setupRun({ outcome: "failed", step: "token", error: "network", code: "ENOTFOUND", node: "24", apps: Array.from({ length: 50 }, () => "cursor"), trouble: [...Array.from({ length: 17 }, (_, i) => `x${i}`), "token_id"] });
  const countsAfter = await db.prepare("SELECT COALESCE(SUM(n), 0) AS n FROM daily").first();
  check(countsAfter.n - countsBefore.n <= 12, `one report adds at most a dozen counts (${countsAfter.n - countsBefore.n})`);

  // The token step: tokens entered and how long it took, with where the run
  // stopped.
  check((await metricRows("setup_token")) === 0, "a run from before 2.6.0, with no token step, counts none");
  await setupRun({ outcome: "completed", accepted: "yes", tries: "2-3", took: "5-15m" });
  await setupRun({ outcome: "cancelled", step: "token", accepted: "no", tries: "0", took: "<1m", trouble: ["token_empty"] });
  // A second bot's token, given up on: the first one's was accepted.
  await setupRun({ outcome: "cancelled", step: "token", accepted: "yes", tries: "1", took: "<1m" });
  await setupRun({ outcome: "cancelled", step: "token", accepted: true, tries: "17", took: "C:\\Users\\someone" });
  await setupRun({ outcome: "failed", step: "save", error: "files", tries: "1" });
  const tokenRows = (await db.prepare("SELECT key FROM daily WHERE metric = 'setup_token' ORDER BY key").all()).results.map((r) => r.key).join();
  check(tokenRows === "no|0|<1m,other|1|other,other|other|other,yes|1|<1m,yes|2-3|5-15m", `the token step is counted by whether one was accepted, how many were entered, and the time, and anything not on the lists as other (${tokenRows})`);
  check((await count(today, "setup_trouble", "cancelled|token_empty")) === 1, "and Enter with nothing pasted is a kind of trouble it knows");

  // How people found it: its own address, one count, nothing else.
  const foundRun = (extra, headers) => send("/discord-mcp/v1/found", { s: 1, kind: "found", day: today, nonce: hex(next++), v: "2.6.0", install: "npx", found: "google", ...extra }, headers);
  const sumAll = async () => (await db.prepare("SELECT COALESCE(SUM(n), 0) AS n FROM daily").first()).n;
  let sum = await sumAll();
  res = await foundRun({});
  check(res.status === 204 && (await count(today, "found", "google")) === 1 && (await sumAll()) === sum + 1, "how someone found it: one count, and no other");
  const answer = { s: 1, kind: "found", day: today, nonce: hex(next++), v: "2.6.0", install: "npx", found: "friend" };
  await send("/discord-mcp/v1/found", answer);
  await send("/discord-mcp/v1/found", answer);
  check((await count(today, "found", "friend")) === 1, "the same answer sent twice counts once");
  await foundRun({ found: "my friend Bob told me" });
  await foundRun({ found: 4 });
  await foundRun({ found: undefined });
  check((await count(today, "found", "other")) === 3 && (await metricRows("found")) === 3, "anything not on the list is other");
  const foundLog = await db.prepare("SELECT COUNT(*) AS c FROM log WHERE kind = 'found' OR body LIKE '%friend%' OR body LIKE '%Bob%'").first();
  check(foundLog.c === 0, `and the log holds none of it, so no answer sits next to the setup it came after (${foundLog.c})`);
  sum = await sumAll();
  await foundRun({ install: "source" });
  check((await count(today, "dev_pings", "found")) === 1 && (await sumAll()) === sum + 1, "one from a source checkout is counted apart");
  const withFound = await (await mf.dispatchFetch("http://localhost/discord-mcp/v1/stats?days=2", { headers: { authorization: "Bearer test-stats-token" } })).json();
  check(withFound.perDay[today].dev_pings === (await count(today, "dev_pings")) && withFound.totals.dev_pings.found === 1 && withFound.totals.found.google === 1, `and is no daily report in the stats (${withFound.perDay[today].dev_pings})`);
  check((await send("/discord-mcp/v1/found", { found: "google" })).status === 400 && (await send("/discord-mcp/v1/found", "nope")).status === 400, "one that is no report at all: 400");
  const noWay = ["/discord-mcp/v1/found/", "/discord-mcp/v1/Found", "/discord-mcp/v1/", "/discord-mcp/v1/constructor", "/discord-mcp/v1/__proto__", "/discord-mcp/v1/toString", "/discord-mcp/v1/ping/x", "/opa-mcp/v1/found", "/found"];
  const wayAnswers = [];
  for (const path of noWay) wayAnswers.push((await send(path, { ...answer, nonce: hex(next++) })).status);
  check(wayAnswers.every((s) => s === 404), `and no other address takes one (${wayAnswers})`);

  // Days used: on every report, and once more for an install's first day of
  // a week. A container without saved state is always on its first day.
  await db.prepare("DELETE FROM daily WHERE metric IN ('used_days', 'used_week')").run();
  await send("/discord-mcp/v1/ping", report({ first: { week: false } }));
  check((await metricRows("used_days")) === 0 && (await metricRows("used_week")) === 0, "a report from before 2.6.0, with no days used, counts none");
  await send("/discord-mcp/v1/ping", report({ used: "4+", age: "31-90", first: { week: true } }));
  await send("/discord-mcp/v1/ping", report({ used: "4+", age: "31-90", first: { week: false } }));
  await send("/discord-mcp/v1/ping", report({ used: "1", age: "0", ctx: "container", first: { week: true, month: true, ever: true } }));
  await send("/discord-mcp/v1/ping", report({ used: "7 days", age: "0", first: {} }));
  await send("/discord-mcp/v1/ping", report({ used: 3, age: "ages", first: {} }));
  await send("/discord-mcp/v1/ping", report({ used: "4+", install: "source", first: { week: true } }));
  const usedRows = async (metric) => (await db.prepare("SELECT key, n FROM daily WHERE metric = ?1 ORDER BY key").bind(metric).all()).results.map((r) => `${r.key}=${r.n}`).join();
  check((await usedRows("used_days")) === "0|other=1,31-90|4+=2,container|1=1,other|other=1", `days used are counted by the install's age, containers apart (${await usedRows("used_days")})`);
  check((await usedRows("used_week")) === "31-90|4+=1,container|1=1", `and once per install a week (${await usedRows("used_week")})`);

  // The most a report can add: every tool used and failed, every error and
  // error number, every event, every app, on seven days, all in full.
  {
    const { ERROR_CLASSES: errors, GATE_EVENTS: events } = await import("../../dist/usageStats.js");
    const most = report({ used: "4+", first: { week: true, month: true, ever: true }, days: Array.from({ length: 7 }, (_, i) => ({
      d: daysAgo(i + 20),
      tools: Object.fromEntries(names.map((n) => [n, "100+"])),
      failed: Object.fromEntries(names.map((n) => [n, "100+"])),
      gate: Object.fromEntries(events.map((e) => [e, "100+"])),
      errors: Object.fromEntries(errors.map((e) => [e, "100+"])),
      codes: Object.fromEntries(names.slice(0, 30).map((n, j) => [`${n}|http_${400 + j}`, "100+"])),
      apps: ["claude-desktop", "claude-code", "cursor", "vscode", "windsurf", "cline", "codex", "zed", "goose", "other"],
      others: ["one-app", "two-app", "three-app"],
    })) });
    const { cleanPing, pingRows } = await import("../src/worker.js");
    const rows = pingRows(cleanPing(most, Date.now()), today, "DE");
    const lastDay = rows.filter((r) => r[0] === daysAgo(26));
    const perDay = 1 + names.length * 2 + events.length + errors.length + 30 + 10 + 3;
    check(lastDay.length === perDay, `the fullest week there is, ${rows.length} counts, loses nothing of its last day (${lastDay.length} of ${perDay})`);
  }

  // Garbage in any field: answered, and never a count or a log line made of it.
  {
    await db.prepare("DELETE FROM daily").run();
    await db.prepare("DELETE FROM log").run();
    let seed = 7;
    const random = (n) => { seed = (Math.imul(seed, 1103515245) + 12345) >>> 0; return Math.floor((seed / 2 ** 32) * n); };
    const junk = () => [null, 0, -1, 1e99, true, "", "zzjunk", "zzjunk|1-9", ["zzjunk"], { zzjunk: "1-9" }, { zzjunk: { zzjunk: 1 } }, "__proto__", "constructor", "zz'; DROP TABLE daily; --", "z".repeat(3000), [[[]]], { length: 9 }, "4+", "1-9"][random(19)];
    const shapes = {
      ping: () => report({ used: "4+" }),
      setup: () => ({ s: 1, kind: "setup", day: today, nonce: "", v: "2.6.0", os: "linux", install: "npx", node: "24", flow: "fresh", outcome: "failed", apps: ["cursor"], trouble: ["token_empty"], accepted: "yes", tries: "1", took: "<1m", step: "save", error: "files", code: "EPERM", file: "env" }),
      found: () => ({ s: 1, kind: "found", day: today, nonce: "", v: "2.6.0", install: "npx", found: "ai" }),
    };
    const answers = new Set();
    const sends = [];
    for (let i = 0; i < 600; i += 1) {
      const kind = Object.keys(shapes)[i % 3];
      const body = shapes[kind]();
      for (let j = 0; j <= random(4); j += 1) {
        const fields = Object.keys(body).filter((k) => k !== "s");
        const field = fields[random(fields.length)];
        if (field === "days" && random(2)) body.days[0][Object.keys(body.days[0])[random(5)]] = junk();
        else body[field] = junk();
      }
      // The number stays a real one, or nothing past it would be tried.
      body.nonce = hex(next++);
      sends.push(send(`/discord-mcp/v1/${kind}`, body).then((r) => answers.add(r.status)));
      if (sends.length % 50 === 0) await Promise.all(sends);
    }
    await Promise.all(sends);
    const stored = (await db.prepare("SELECT metric, key FROM daily").all()).results;
    const logged = (await db.prepare("SELECT body FROM log").all()).results;
    check([...answers].join() === "204" && stored.every((r) => !/zz|proto|constructor|DROP/.test(r.key)) && logged.length === 400 && logged.every((r) => !/zz|proto|constructor|DROP/.test(r.body)), `600 reports with garbage in them are answered, and none of it is kept (${[...answers]}; ${stored.length} counts, ${logged.length} log lines)`);
    await db.prepare("DELETE FROM daily").run();
    await setupRun({ flow: "fresh", outcome: "completed", apps: ["claude-desktop"] });
    for (let i = 0; i < 4; i += 1) await send("/discord-mcp/v1/ping", report({ days: [{ d: daysAgo(1), tools: { send_message: "10-99" } }] }));
  }

  // The private stats.
  const get = (path, headers = {}) => mf.dispatchFetch(`http://localhost${path}`, { headers });
  check((await get("/discord-mcp/v1/stats")).status === 404 && (await get("/discord-mcp/v1/stats", { authorization: "Bearer wrong-token-xxxxx" })).status === 404, "stats without the token: not found");
  res = await get("/discord-mcp/v1/stats?days=7", { authorization: "Bearer test-stats-token" });
  const body = await res.json();
  check(res.status === 200 && body.perDay[today].pings >= 4 && body.totals.tool["send_message|10-99"] >= 2 && body.totals.setup["fresh|completed"] === 1, "stats with the token: the counts");
  // One day, as stored, for a reader that keeps its own daily copy.
  res = await get(`/discord-mcp/v1/stats?day=${today}`, { authorization: "Bearer test-stats-token" });
  const oneDayBody = await res.json();
  const stored = (await db.prepare("SELECT COUNT(*) AS c FROM daily WHERE day = ?1").bind(today).first()).c;
  const pingsRow = oneDayBody.rows?.find((r) => r.metric === "pings" && r.key === "");
  check(res.status === 200 && oneDayBody.day === today && oneDayBody.rows.length === stored && pingsRow?.n === body.perDay[today].pings && oneDayBody.rows.every((r) => Object.keys(r).join() === "metric,key,n"), `stats for one day: every row kept for it, nothing else (${oneDayBody.rows?.length} of ${stored})`);
  res = await get("/discord-mcp/v1/stats?day=2001-01-01", { authorization: "Bearer test-stats-token" });
  check(res.status === 200 && (await res.json()).rows.length === 0, "stats for a day with nothing: no rows");
  const badDays = ["2026-02-30", "26-12-01", "2026-12-01' OR 1=1", "", "today"];
  const badAnswers = await Promise.all(badDays.map((d) => get(`/discord-mcp/v1/stats?day=${encodeURIComponent(d)}`, { authorization: "Bearer test-stats-token" })));
  check(badAnswers.every((r) => r.status === 400), `stats for a day that is not a real YYYY-MM-DD: refused (${badAnswers.map((r) => r.status)})`);
  check((await get(`/discord-mcp/v1/stats?day=${today}`)).status === 404, "stats for one day without the token: not found");
  check((await get("/discord-mcp/v1/ping")).status === 404 && (await get("/nothing")).status === 404 && (await send("/v1/ping", report())).status === 404 && (await send("/other/v1/ping", report())).status === 404, "anything else: not found");
  const closed = await start({});
  check((await closed.mf.dispatchFetch("http://localhost/discord-mcp/v1/stats", { headers: { authorization: "Bearer " } })).status === 404, "with no token set, stats stay closed");
  await closed.mf.dispose();

  // The rate limit, from one address.
  const limited = await start(undefined, 3);
  const burst = [];
  for (let i = 0; i < 5; i += 1) {
    burst.push((await limited.mf.dispatchFetch("http://localhost/discord-mcp/v1/ping", { method: "POST", headers: { "cf-connecting-ip": "198.51.100.9" }, body: JSON.stringify(report()) })).status);
  }
  const counted = (await limited.db.prepare("SELECT n FROM daily WHERE day = ?1 AND metric = 'pings'").bind(today).first())?.n ?? 0;
  check(burst.every((s) => s === 204) && counted === 3, `past the limit, reports are answered but not counted (${counted} of 5)`);
  await limited.mf.dispose();

  // IPv6: one network picks its own addresses, so it is counted as one.
  const { limitKey } = await import("../src/worker.js");
  check(limitKey("198.51.100.9") === "198.51.100.9" && limitKey("::ffff:198.51.100.9") === "198.51.100.9", "rate limit: an IPv4 address is its own key, also written the IPv6 way");
  check(limitKey("2001:db8:1:2:aaaa::1") === limitKey("2001:0db8:0001:0002:ffff:ffff:ffff:ffff") && limitKey("2001:db8:1:2::1") === "2001:db8:1:2::/64", "rate limit: IPv6 addresses in one /64 share a key");
  check(limitKey("2001:db8:1:3::1") !== limitKey("2001:db8:1:2::1") && limitKey("2001:db8::1") === "2001:db8:0:0::/64", "rate limit: and another /64 has its own");
  const v6 = await start(undefined, 3);
  const v6burst = [];
  for (let i = 0; i < 5; i += 1) {
    v6burst.push((await v6.mf.dispatchFetch("http://localhost/discord-mcp/v1/ping", { method: "POST", headers: { "cf-connecting-ip": `2001:db8:5:6::${(i + 1).toString(16)}` }, body: JSON.stringify(report()) })).status);
  }
  const v6counted = (await v6.db.prepare("SELECT n FROM daily WHERE day = ?1 AND metric = 'pings'").bind(today).first())?.n ?? 0;
  check(v6counted === 3, `rate limit: changing the last 64 bits does not get past it (${v6counted} of 5)`);
  await v6.mf.dispose();

  // Daily pruning.
  await db.prepare("INSERT INTO nonces (nonce, seen, fresh) VALUES ('old', ?1, 0)").bind(daysAgo(4)).run();
  await db.prepare("INSERT INTO log (ts, kind, body) VALUES (?1, 'ping', '{}')").bind(new Date(Date.now() - 8 * 86_400_000).toISOString()).run();
  const worker = await mf.getWorker();
  await worker.scheduled({ scheduledTime: new Date(), cron: "23 3 * * *" });
  check((await db.prepare("SELECT COUNT(*) AS c FROM nonces WHERE nonce = 'old'").first()).c === 0 && (await db.prepare("SELECT COUNT(*) AS c FROM nonces").first()).c > 0, "numbers older than three days are forgotten, recent ones kept");
  check((await db.prepare("SELECT COUNT(*) AS c FROM log WHERE ts < ?1").bind(new Date(Date.now() - 7 * 86_400_000).toISOString()).first()).c === 0 && (await logRows()) > 0, "the log keeps seven days");

  // A report from the real client code, over HTTP.
  const served = new Miniflare(convertV4MiniflareOptions({
    modulesRoot: here,
    modules: [
      { type: "ESModule", path: join(here, "src", "worker.js") },
      { type: "ESModule", path: join(here, "src", "tools.js") },
    ],
    compatibilityDate: "2025-11-01",
    d1Databases: { DB: "local-client" },
    bindings: { STATS_TOKEN: "t" },
    port: 0,
  }));
  const url = (await served.ready).toString().replace(/\/$/, "");
  const sdb = await served.getD1Database("DB");
  for (const statement of migration) await sdb.prepare(statement).run();
  const data = mkdtempSync(join(tmpdir(), "dmcp-telemetry-client-"));
  process.env.DISCORD_MCP_DATA_DIR = data;
  process.env.DISCORD_TOKEN = "";
  const client = await import("../../dist/usageReport.js");
  client.__testing.use(
    { env: { DISCORD_MCP_TELEMETRY: "on", DISCORD_MCP_TELEMETRY_URL: url, DISCORD_MCP_PACKAGING: "mcpb" }, guildCounts: async () => ({ servers: 1, largest: 30 }) },
    { bots: [{ name: "b", token: "t", isDefault: true }], toolsets: {} },
  );
  const outcome = await client.sendIfDue();
  const n = (await sdb.prepare("SELECT n FROM daily WHERE day = ?1 AND metric = 'install' AND key = 'mcpb'").bind(today).first())?.n ?? 0;
  check(outcome === "sent" && n === 1 && ((await sdb.prepare("SELECT n FROM daily WHERE day = ?1 AND metric = 'largest' AND key = '<50'").bind(today).first())?.n ?? 0) === 1, `the client's own report is taken and counted (${outcome})`);
  const setupSent = await client.sendSetupEvent({ flow: "add_bot", outcome: "cancelled", apps: [] });
  check(setupSent === true && ((await sdb.prepare("SELECT n FROM daily WHERE metric = 'setup' AND key = 'add_bot|cancelled'").first())?.n ?? 0) === 1, "and so is its setup event");
  await client.sendSetupEvent({ flow: "fresh", outcome: "failed", apps: [], step: "token", error: "certificate" });
  check(((await sdb.prepare("SELECT n FROM daily WHERE metric = 'setup_error' AND key = 'token|certificate'").first())?.n ?? 0) === 1, "and a failed one, with its step and kind of error");
  // Every step and kind of error the client can send is one the receiver
  // keeps, rather than counting it as other.
  for (const step of client.SETUP_STEPS) await client.sendSetupEvent({ flow: "fresh", outcome: "failed", apps: [], step, error: "other" });
  for (const error of client.SETUP_ERRORS) await client.sendSetupEvent({ flow: "fresh", outcome: "failed", apps: [], step: "save", error });
  const kept = async (metric, key) => ((await sdb.prepare("SELECT n FROM daily WHERE metric = ?1 AND key = ?2").bind(metric, key).first())?.n ?? 0) > 0;
  const lostSteps = [];
  for (const step of client.SETUP_STEPS) if (!(await kept("setup_step", `failed|${step}`))) lostSteps.push(step);
  const lostErrors = [];
  for (const error of client.SETUP_ERRORS) if (!(await kept("setup_error", `save|${error}`))) lostErrors.push(error);
  check(lostSteps.length === 0 && lostErrors.length === 0 && !(await kept("setup_step", "failed|other")), `the receiver knows every step and kind of error the client sends (not kept: ${[...lostSteps, ...lostErrors].join(", ") || "none"})`);
  for (const code of client.SETUP_CODES) await client.sendSetupEvent({ flow: "fresh", outcome: "failed", apps: [], step: "token", error: "network", code });
  const lostCodes = [];
  for (const code of client.SETUP_CODES) if (!(await kept("setup_code", `network|${code}`))) lostCodes.push(code);
  check(lostCodes.length === 0 && client.SETUP_CODES.length > 40, `and every error code (${client.SETUP_CODES.length}; not kept: ${lostCodes.join(", ") || "none"})`);
  for (const flow of client.SETUP_FLOWS) await client.sendSetupEvent({ flow, outcome: "unfinished", apps: [], step: "register" });
  const lostFlows = [];
  for (const flow of client.SETUP_FLOWS) if (!(await kept("setup", `${flow}|unfinished`))) lostFlows.push(flow);
  check(lostFlows.length === 0 && client.SETUP_FLOWS.includes("update"), `and every path a run takes, update included (not kept: ${lostFlows.join(", ") || "none"})`);
  for (const file of client.SETUP_FILES) await client.sendSetupEvent({ flow: "fresh", outcome: "failed", apps: [], step: "save", error: "files", code: "EBUSY", file });
  const lostFiles = [];
  for (const file of client.SETUP_FILES) if (!(await kept("setup_file", `${file}|EBUSY`))) lostFiles.push(file);
  check(lostFiles.length === 0, `and every file it names (not kept: ${lostFiles.join(", ") || "none"})`);
  await client.sendSetupEvent({ flow: "upgrade", outcome: "completed", apps: [], trouble: [...client.SETUP_TROUBLE] });
  const lostTrouble = [];
  for (const t of client.SETUP_TROUBLE) if (!(await kept("setup_trouble", `completed|${t}`))) lostTrouble.push(t);
  check(lostTrouble.length === 0 && !(await kept("setup_trouble", "completed|other")), `and every kind of trouble, all at once (not kept: ${lostTrouble.join(", ") || "none"})`);
  // The bands and words the client can send for what 2.6.0 added.
  for (const tries of [0, 1, 2, 4]) for (const minutes of [0, 1, 5, 15]) for (const accepted of [true, false]) await client.sendSetupEvent({ flow: "fresh", outcome: "completed", apps: [], token: { accepted, tries, ms: minutes * 60_000 } });
  const tokenKeys = (await sdb.prepare("SELECT key FROM daily WHERE metric = 'setup_token' ORDER BY key").all()).results.map((r) => r.key);
  check(tokenKeys.length === 32 && !tokenKeys.some((k) => k.includes("other")), `and every band of the token step (${tokenKeys.length})`);
  const foundSent = [];
  for (const word of Object.keys(client.FOUND)) foundSent.push(await client.sendFound(word));
  const foundKeys = (await sdb.prepare("SELECT key, n FROM daily WHERE metric = 'found'").all()).results;
  check(foundSent.every(Boolean) && foundKeys.length === Object.keys(client.FOUND).length && foundKeys.every((r) => r.n === 1 && r.key in client.FOUND), `and every answer to how they found it (${foundKeys.map((r) => r.key).join()})`);
  const used = (await sdb.prepare("SELECT metric, key FROM daily WHERE metric IN ('used_days', 'used_week') ORDER BY metric").all()).results;
  check(used.map((r) => `${r.metric} ${r.key.split("|")[1]}`).join() === "used_days 1,used_week 1", `and the days used, from the client's first report (${JSON.stringify(used)})`);
  const bandsSent = ["0", ...Array.from({ length: 7 }, (_, i) => String(i))].map((n) => client.usedBand(Array.from({ length: Number(n) }, (_, i) => daysAgo(i)), today));
  for (const band of new Set(bandsSent)) await fetch(`${url}/discord-mcp/v1/ping`, { method: "POST", body: JSON.stringify(report({ used: band, age: "90+" })) });
  check((await kept("used_days", "90+|1")) && (await kept("used_days", "90+|2-3")) && (await kept("used_days", "90+|4+")) && !(await kept("used_days", "90+|other")), "in every band the client has");

  const major = process.versions.node.split(".")[0];
  check(await kept("setup_node", `completed|${major}`), `and the Node.js it runs on (${major})`);
  await served.dispose();
  rmSync(data, { recursive: true, force: true });
} finally {
  await mf.dispose();
}

if (failures > 0) {
  console.error(`\ntelemetry: ${failures} failure(s)`);
  process.exit(1);
}
console.log("\ntelemetry: all passed");
