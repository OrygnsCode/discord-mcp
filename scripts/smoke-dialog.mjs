// The confirmation dialog end to end over stdio, as a 2025-era app that can
// show a form (Claude Code, for one) runs it: the built
// server, the SDK's server-side handling of the dialog, and delete_blueprint,
// which touches only the local store, so no Discord token is needed.
// smoke-modern.mjs covers the same flow on the 2026-07-28 protocol.
//
// Run with: node scripts/smoke-dialog.mjs
import { spawn } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const extra = {};
const home = mkdtempSync(join(tmpdir(), "discord-mcp-smoke-dialog-"));
let failures = 0;
const check = (cond, label) => {
  console.log(`${cond ? "ok" : "FAIL"}: ${label}`);
  if (!cond) failures++;
};

async function session({ declare = true, answer, env = {}, args = [] }) {
  const child = spawn(process.execPath, [...args, join(root, "dist", "index.js")], {
    cwd: home,
    env: { ...process.env, DISCORD_TOKEN: "", DISCORD_MCP_GUILD: "", DISCORD_MCP_TELEMETRY: "off", DISCORD_MCP_HOME: home, DISCORD_MCP_DATA_DIR: home, ...extra, ...env },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let buf = "";
  const waiting = new Map();
  const asked = [];
  let id = 1;
  child.stdout.on("data", (d) => {
    buf += d;
    let nl;
    while ((nl = buf.indexOf("\n")) !== -1) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      const m = JSON.parse(line);
      if (m.method === "elicitation/create") {
        asked.push(m.params);
        const reply = answer(m.params, asked.length);
        if (reply === "never") continue;
        const send = () => child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, ...(reply.error ? { error: reply.error } : { result: reply.result ?? reply }) }) + "\n");
        if (reply.afterMs) setTimeout(send, reply.afterMs);
        else send();
      } else if (m.id !== undefined && waiting.has(m.id)) {
        waiting.get(m.id)(m);
        waiting.delete(m.id);
      }
    }
  });
  const req = (method, params, timeoutMs = 30000) =>
    new Promise((resolve, reject) => {
      const n = id++;
      waiting.set(n, resolve);
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: n, method, params }) + "\n");
      setTimeout(() => waiting.has(n) && reject(new Error(`timeout ${method}`)), timeoutMs);
    });
  await req("initialize", {
    protocolVersion: "2025-11-25",
    capabilities: declare ? { elicitation: { form: {} } } : {},
    clientInfo: { name: "smoke-dialog", version: "0" },
  });
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
  const call = async (name, args) => {
    const r = await req("tools/call", { name, arguments: args });
    const text = r.result?.content?.[0]?.text ?? JSON.stringify(r.error ?? r.result);
    let env;
    try { env = JSON.parse(text); } catch { env = { summary: text }; }
    return { ...env, isError: r.result?.isError === true, raw: r };
  };
  // Ends the way an app ends it, by closing the input.
  const end = () => new Promise((resolve) => { child.on("exit", resolve); child.stdin.end(); setTimeout(() => child.kill(), 10000).unref(); });
  // Calls a tool and gives up on it once its dialog is open.
  const abandon = (name, args) => {
    const n = id++;
    const before = asked.length;
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: n, method: "tools/call", params: { name, arguments: args } }) + "\n");
    return new Promise((resolve) => {
      const look = setInterval(() => {
        if (asked.length === before) return;
        clearInterval(look);
        child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: n } }) + "\n");
        setTimeout(resolve, 300);
      }, 20);
    });
  };
  return { call, abandon, asked, close: () => child.kill(), end };
}

const bp = { roles: [], categories: [] };
const accept = () => ({ action: "accept", content: { confirm: true } });

{
  const s = await session({ answer: accept });
  await s.call("save_blueprint", { name: "dialog-one", blueprint: bp });
  const preview = await s.call("delete_blueprint", { blueprint: "dialog-one" });
  check(preview.data?.confirmed_by === "dialog", "preview says the dialog confirms");
  check(/dialog/.test(preview.summary) && !/get their answer/.test(preview.summary), "preview tells the model the dialog does the asking");
  check(s.asked.length === 0, "no dialog on the first call");
  const done = await s.call("delete_blueprint", { blueprint: "dialog-one", confirm_token: preview.data.confirm_token });
  check(s.asked.length === 1, "one dialog on the call with the token");
  check(/dialog-one/.test(s.asked[0]?.message ?? ""), "the dialog names the blueprint");
  check(s.asked[0]?.requestedSchema?.properties?.confirm?.default === true && s.asked[0].requestedSchema.required === undefined, "the dialog has the box, ticked beforehand and not listed as required");
  check(/^Deleted/.test(done.summary), `accepted and ticked: deleted (${done.summary})`);
  const again = await s.call("delete_blueprint", { blueprint: "dialog-one", confirm_token: preview.data.confirm_token });
  check(again.isError, "the token is spent");
  const setup = await s.call("run_setup_check", {});
  const conf = (setup.data?.checks ?? []).find((c) => c.check === "confirmations");
  check(conf?.status === "pass" && /dialog this app shows/.test(conf.detail), "setup check reports the dialog");
  s.close();
}

// Answered after a moment, as a person does, and at once, as some apps do by
// themselves.
await Promise.all([
  ["declined", { action: "decline" }, /said no/],
  ["cancelled", { action: "cancel" }, /closed without an answer/],
  ["accepted unticked", { action: "accept", content: { confirm: false } }, /without its tick/],
  ["accepted without content", { action: "accept" }, /without its tick/],
].flatMap((way) => [[...way, 2300], [...way, 0]]).map(async ([label, result, words, afterMs], i) => {
  const name = `dialog-two-${i}`;
  label += afterMs ? "" : " at once";
  const expect = afterMs ? words : /came back at once without a yes/;
  const s = await session({ answer: () => ({ result, afterMs }) });
  await s.call("save_blueprint", { name, blueprint: bp });
  const preview = await s.call("delete_blueprint", { blueprint: name });
  const res = await s.call("delete_blueprint", { blueprint: name, confirm_token: preview.data.confirm_token });
  check(expect.test(res.summary), `${label}: ${res.summary}`);
  const still = await s.call("get_blueprint", { blueprint: name });
  check(!still.isError, `${label}: the blueprint is still there`);
  const reuse = await s.call("delete_blueprint", { blueprint: name, confirm_token: preview.data.confirm_token });
  check(reuse.isError && s.asked.length === 1, `${label}: the token cannot be used again`);
  s.close();
}));

// An app that closes its boxes the moment they open is asked in the chat after
// two of them. A person who says no quickly, as often as they like, is not.
await Promise.all([[0, "token"], [1100, "dialog"]].map(async ([afterMs, then]) => {
  const s = await session({ answer: () => ({ result: { action: "decline" }, afterMs }) });
  const names = [1, 2, 3].map((n) => `dialog-self-${afterMs}-${n}`);
  for (const name of names) await s.call("save_blueprint", { name, blueprint: bp });
  for (const name of names.slice(0, 2)) await s.call("delete_blueprint", { blueprint: name, confirm_token: (await s.call("delete_blueprint", { blueprint: name })).data.confirm_token });
  const third = await s.call("delete_blueprint", { blueprint: names[2] });
  check(third.data.confirmed_by === then && s.asked.length === 2, `two boxes turned down after ${afterMs} ms: the next is asked in the ${then === "token" ? "chat" : "box"} (${third.data.confirmed_by})`);
  for (const name of names) check(!(await s.call("get_blueprint", { blueprint: name })).isError, `two boxes turned down after ${afterMs} ms: ${name} is still there`);
  s.close();
}));

{
  // A box may stay open for an hour. With a clock on which ten minutes, the
  // SDK's own limit, pass in a fifth of a second, one answered after a second
  // still counts.
  const quick = "data:text/javascript,const wait=setTimeout;globalThis.setTimeout=(fn,ms,...rest)=>wait(fn,ms===600000?200:ms,...rest)";
  const s = await session({ args: ["--import", quick], answer: () => ({ result: accept(), afterMs: 1000 }) });
  await s.call("save_blueprint", { name: "dialog-slow", blueprint: bp });
  const preview = await s.call("delete_blueprint", { blueprint: "dialog-slow" });
  const done = await s.call("delete_blueprint", { blueprint: "dialog-slow", confirm_token: preview.data.confirm_token });
  check(/^Deleted/.test(done.summary) && preview.data.token_expires_in_seconds === 3600, `a box answered after more than ten minutes still counts (${done.summary})`);
  s.close();
}

{
  // An app that does not declare elicitation keeps the token flow.
  const s = await session({ declare: false, answer: accept });
  await s.call("save_blueprint", { name: "dialog-three", blueprint: bp });
  const preview = await s.call("delete_blueprint", { blueprint: "dialog-three" });
  check(preview.data?.confirmed_by === "token" && /get their answer/.test(preview.summary), "no elicitation: token flow and ask-first wording");
  const done = await s.call("delete_blueprint", { blueprint: "dialog-three", confirm_token: preview.data.confirm_token });
  check(/^Deleted/.test(done.summary) && s.asked.length === 0, "no elicitation: the token deletes, no dialog");
  s.close();
}

{
  // How each dialog ended is counted for the usage stats, in the day's file:
  // by a person, who takes a few seconds, and by an app that closes it at
  // once. Nothing is sent, since no call here reaches Discord.
  const ways = [
    ["yes", accept(), 2500],
    ["no", { action: "decline" }, 2500],
    ["closed", { action: "cancel" }, 2500],
    ["unticked", { action: "accept", content: { confirm: false } }, 2500],
    ["by-the-app", { action: "cancel" }, 0],
    ["quick-yes", accept(), 0],
  ];
  const counted = join(home, "counted");
  const env = { DISCORD_TOKEN: "not.a.token", DISCORD_MCP_TELEMETRY: "on", DISCORD_MCP_TELEMETRY_URL: "https://telemetry.invalid", DO_NOT_TRACK: "", CI: "", GITHUB_ACTIONS: "", DISCORD_MCP_DATA_DIR: counted };
  const s = await session({
    env,
    answer: ({ message }) => {
      const way = ways.find(([name]) => message.includes(`count-${name}`));
      if (way) return { result: way[1], afterMs: way[2] };
      if (message.includes("count-error")) return { error: { code: -32603, message: "no" } };
      return message.includes("count-empty") ? { result: {} } : "never";
    },
  });
  const ends = await Promise.all(
    ways.map(async ([name]) => {
      await s.call("save_blueprint", { name: `count-${name}`, blueprint: bp });
      const preview = await s.call("delete_blueprint", { blueprint: `count-${name}` });
      return s.call("delete_blueprint", { blueprint: `count-${name}`, confirm_token: preview.data.confirm_token });
    })
  );
  check(ends.map((e) => /^Deleted/.test(e.summary)).join() === "true,false,false,false,false,true", `counted: only the two yeses deleted anything (${ends.map((e) => e.summary.slice(0, 30)).join(" / ")})`);
  // And the ones no answer comes back from: an app that answers with an
  // error or with nothing, one that gives up on the call, and one that is
  // closed with the dialog open.
  const token = async (name) => {
    await s.call("save_blueprint", { name, blueprint: bp });
    return { blueprint: name, confirm_token: (await s.call("delete_blueprint", { blueprint: name })).data.confirm_token };
  };
  for (const name of ["count-error", "count-empty"]) await s.call("delete_blueprint", await token(name));
  await s.abandon("delete_blueprint", await token("count-gone"));
  const open = await token("count-open");
  const before = s.asked.length;
  void s.call("delete_blueprint", open).catch(() => undefined);
  for (let i = 0; i < 100 && s.asked.length === before; i += 1) await new Promise((r) => setTimeout(r, 20));
  for (const name of ["count-error", "count-empty", "count-gone", "count-open"]) check(!(await s.call("get_blueprint", { blueprint: name })).isError, `counted: ${name} is still there`);
  await s.end();
  const t = await session({ env, declare: false, answer: accept });
  await t.call("save_blueprint", { name: "count-token", blueprint: bp });
  const preview = await t.call("delete_blueprint", { blueprint: "count-token" });
  await t.call("delete_blueprint", { blueprint: "count-token", confirm_token: preview.data.confirm_token });
  await t.end();
  const files = readdirSync(join(counted, "usage-stats")).filter((n) => n.startsWith("day-"));
  const gate = {};
  for (const f of files) for (const [k, n] of Object.entries(JSON.parse(readFileSync(join(counted, "usage-stats", f), "utf8")).gate)) gate[k] = (gate[k] ?? 0) + n;
  const want = { preview: 11, box: 10, box_yes: 2, box_no: 1, box_closed: 1, box_unticked: 1, box_app: 1, box_unanswered: 4, confirmed: 3, declined: 4, token_yes: 1 };
  check(JSON.stringify(Object.entries(gate).sort()) === JSON.stringify(Object.entries(want).sort()), `counted: every way a confirmation ended, on disk (${JSON.stringify(gate)})`);
}

try {
  rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
} catch {
  // A leftover temp folder must not mask the result.
}
if (failures > 0) {
  console.error(`\nsmoke-dialog: ${failures} failure(s)`);
  process.exit(1);
}
console.log("\nsmoke-dialog: all passed");
process.exit(0);
