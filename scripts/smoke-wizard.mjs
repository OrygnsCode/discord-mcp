// Setup wizard smoke test. Runs the built wizard the way a person would,
// fully offline: smoke-wizard-stub.mjs stands in for fetch, plays Discord
// (unreachable, refusing, busy, blocked, erroring, or fine), and takes the
// setup report. Every folder the wizard looks in points into a temp dir, so
// no real config is read or written.
//
// Run with: node scripts/smoke-wizard.mjs (after npm run build)

import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const entry = join(root, "dist", "index.js");
const stub = pathToFileURL(join(root, "scripts", "smoke-wizard-stub.mjs")).href;
const { CI_VARIABLES } = await import(pathToFileURL(join(root, "dist", "usageStats.js")).href);
const { SETUP_CODES, SETUP_TROUBLE, SETUP_FILES, FOUND } = await import(pathToFileURL(join(root, "dist", "usageReport.js")).href);
const major = process.versions.node.split(".")[0];

let failures = 0;
function check(condition, label) {
  if (condition) console.log(`ok: ${label}`);
  else {
    failures += 1;
    console.error(`FAIL: ${label}`);
  }
}

const work = mkdtempSync(join(tmpdir(), "discord-mcp-wizard-"));

// A token-shaped value, built rather than written out.
const token = ["A".repeat(26), "b".repeat(6), "C_-".repeat(13)].join(".");

// One wizard run. The answers go in through a pipe, which then closes, so a
// prompt past the last answer quits the wizard. With answers null the pipe
// stays open and nothing is typed. A run still going after 60 seconds is
// killed.
async function runWizard(name, discord, answers, opts = {}) {
  const box = join(work, name);
  const log = join(box, "fetch.log");
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^(DISCORD_|OMNICORD_|SMOKE_)/i.test(key) || CI_VARIABLES.includes(key) || key === "DO_NOT_TRACK") delete env[key];
  }
  Object.assign(env, {
    HOME: box,
    USERPROFILE: box,
    APPDATA: join(box, "roaming"),
    LOCALAPPDATA: join(box, "local"),
    XDG_CONFIG_HOME: join(box, "config"),
    DISCORD_MCP_HOME: opts.home ?? join(box, "home"),
    DISCORD_MCP_TELEMETRY: "on",
    DISCORD_MCP_TELEMETRY_URL: "https://telemetry.invalid",
    SMOKE_FETCH_LOG: log,
    SMOKE_DISCORD: discord,
    ...(opts.env ?? {}),
  });
  mkdirSync(box, { recursive: true });
  opts.before?.(box);
  const child = spawn(process.execPath, ["--import", stub, entry, opts.command ?? "init"], {
    cwd: box,
    env,
    stdio: ["pipe", "pipe", "pipe"],
  });
  // A run that ended before all was typed fails on what it did, not here.
  child.stdin.on("error", () => {});
  let out = "";
  child.stdout.on("data", (d) => {
    out += d.toString();
    opts.onOutput?.(out.replace(/\x1b\[[0-9;]*m/g, ""), child);
  });
  child.stderr.on("data", (d) => (out += d.toString()));
  if (answers) child.stdin.end(answers.map((a) => `${a}\n`).join(""));
  const code = await new Promise((resolve) => {
    const timer = setTimeout(() => child.kill(), 60000);
    child.on("exit", (c) => {
      clearTimeout(timer);
      resolve(c);
    });
  });
  if (!answers) child.stdin.destroy();
  const calls = existsSync(log)
    ? readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l))
    : [];
  const reports = calls.filter((c) => c.url.endsWith("/discord-mcp/v1/setup")).map((c) => JSON.parse(c.body));
  const report = reports.at(-1) ?? {};
  const found = calls.filter((c) => c.url.endsWith("/discord-mcp/v1/found")).map((c) => JSON.parse(c.body));
  return {
    code,
    out: out.replace(/\x1b\[[0-9;]*m/g, ""),
    discord: calls.filter((c) => c.url.startsWith("https://discord.com/")),
    report,
    reports: reports.length,
    terminal: env.SMOKE_TTY !== undefined,
    found,
    // Everything that went anywhere but Discord.
    elsewhere: calls.filter((c) => !c.url.startsWith("https://discord.com/") && !c.url.startsWith("answered ")),
    answered: calls.filter((c) => c.url.startsWith("answered ")).map((c) => c.url.slice("answered ".length)),
    trouble: report.trouble ?? [],
    box,
  };
}

// What every run's report must hold, whatever happened.
function checkReport(name, r) {
  const body = JSON.stringify(r.report);
  check(r.reports === 1, `${name}: sends exactly one setup report (${r.reports})`);
  check(r.report.node === major, `${name}: with the major Node.js version (${r.report.node})`);
  check(r.trouble.every((t) => SETUP_TROUBLE.includes(t)) && new Set(r.trouble).size === r.trouble.length, `${name}: trouble only from the list, each once (${r.trouble.join(", ")})`);
  check(!("code" in r.report) || SETUP_CODES.includes(r.report.code), `${name}: a code only from the list (${r.report.code})`);
  check(r.report.error === "files" ? SETUP_FILES.includes(r.report.file) : !("file" in r.report), `${name}: which file only for a files error, and only from the list (${r.report.file})`);
  check(!body.includes(token) && !body.includes(r.box) && !body.includes("smokebot") && !/\d{17,}/.test(body.replace(r.report.nonce, "")), `${name}: no token, path, bot name, or ID in the report`);
  check(!r.out.includes(token), `${name}: the token is never printed`);
  // The token step: for a run that got to it, and only that one.
  const asked = r.out.includes("Paste the bot token");
  const accepted = r.out.includes("This is smokebot") ? "yes" : "no";
  check(asked ? r.report.accepted === accepted && ["0", "1", "2-3", "4+"].includes(r.report.tries) && ["<1m", "1-5m", "5-15m", "15m+"].includes(r.report.took) : !("accepted" in r.report) && !("tries" in r.report) && !("took" in r.report), `${name}: ${asked ? "whether a token was accepted, and how many and how long it took in bands" : "nothing about a token step it never got to"} (${r.report.accepted}, ${r.report.tries}, ${r.report.took})`);
  // How they found it: asked only after a first setup at a terminal, and an
  // answer, if any, goes on its own with nothing that says who or where.
  const question = r.out.includes(QUESTION);
  check(!question || (r.terminal && r.report.flow === "fresh" && r.report.outcome === "completed"), `${name}: ${question ? "the question is for a first setup that is done, at a terminal" : "not asked how they found it"}`);
  check(r.found.length <= (question ? 1 : 0) && r.elsewhere.length === r.reports + r.found.length, `${name}: ${question ? "at most one answer to the question" : "no question, and no answer to it"} (${r.found.length}), and nothing else sent`);
  for (const f of r.found) {
    check(Object.keys(f).sort().join() === "day,found,install,kind,nonce,s,v" && f.found in FOUND && f.nonce !== r.report.nonce, `${name}: the answer holds the word, the version and the install, under a number of its own (${Object.keys(f)})`);
  }
}

const QUESTION = "how did you find discord-mcp?";

// Types into a terminal: each piece once the text it waits for has appeared
// after the one before, or so many milliseconds later. null closes the input.
function typist(pieces) {
  let at = 0;
  let from = 0;
  return (text, child) => {
    while (at < pieces.length) {
      const [wait, piece, later = 0] = pieces[at];
      const found = text.indexOf(wait, from);
      if (found === -1) return;
      from = found + wait.length;
      at += 1;
      if (later) setTimeout(() => child.stdin.write(piece), later);
      else if (piece === null) child.stdin.end();
      else child.stdin.write(piece);
    }
  };
}

// A bot already set up, for the runs that are not a first setup.
const haveBot = (box) => {
  mkdirSync(join(box, "home"), { recursive: true });
  writeFileSync(join(box, "home", ".env"), `DISCORD_TOKEN=${token}\n`);
};

// A first setup of one bot, typed at a terminal.
const FIRST_SETUP = [
  ["How many?", "1\r"],
  ["(input is hidden): ", `${token}\r`],
  ["Choose 1-3 [1]: ", "\r"],
  ["once the bot is in the server", "\r"],
  ["Where should the server be registered?", ""],
  ["]: ", "\r"],
];

// Answers for a run that goes all the way: how many bots, the token, the
// invite level, the bot is in the server, where to register. The bot is in
// one server, which becomes the default without a question.
const allTheWay = ["1", token, "", "", ""];

try {
  // Discord cannot be reached: one retry, then a plain explanation, exit 1.
  const offline = await runWizard("offline", "offline", ["1", token]);
  checkReport("offline", offline);
  check(offline.code === 1, `offline: exits with 1 (${offline.code})`);
  check(offline.out.includes("Setup could not reach Discord.") && offline.out.includes("[ENOTFOUND]") && offline.out.includes("github.com/OrygnsCode/discord-mcp/issues"), "offline: says it could not reach Discord, with the code and where to ask");
  check(!offline.out.includes("    at ") && !offline.out.includes("Node.js v"), "offline: no crash trace");
  check(offline.discord.length === 2, `offline: tries Discord twice, not once or forever (${offline.discord.length})`);
  check(offline.report.outcome === "failed" && offline.report.step === "token" && offline.report.error === "network" && offline.report.code === "ENOTFOUND", `offline: reports failed at the token, network, ENOTFOUND (${JSON.stringify(offline.report)})`);
  check(offline.trouble.join() === "input_visible", "offline: and that the token prompt could not hide input, since this one is a pipe");

  // A secure connection someone is getting in the way of.
  const cert = await runWizard("certificate", "certificate", ["1", token]);
  checkReport("certificate", cert);
  check(cert.code === 1 && cert.out.includes("Setup could not make a secure connection to Discord.") && cert.out.includes("antivirus"), "certificate: says what usually causes it");
  check(cert.report.error === "certificate" && cert.report.code === "SELF_SIGNED_CERT_IN_CHAIN", `certificate: reports certificate, with its code (${cert.report.code})`);

  // What was pasted is refused: a Client Secret gets a hint, a token with a
  // character no token has is never sent, and q quits cleanly.
  const secret = "aB3_-".repeat(6) + "xy";
  const unusable = `${token}${String.fromCharCode(0x2026)}`;
  const ctrlV = String.fromCharCode(22);
  const rejects = await runWizard("rejects", "rejects", ["1", secret, unusable, ctrlV, `${token}${String.fromCharCode(27)}[D`, "q"]);
  checkReport("rejects", rejects);
  check(rejects.out.includes("rejected.") && rejects.out.includes("That looks like the Client Secret, not the bot token."), "rejects: a Client Secret is named as one");
  check(rejects.out.includes("characters a bot token never has"), "rejects: a token with a stray character is caught");
  check(rejects.out.includes("Ctrl+V came through as a key instead of pasting the token") && rejects.out.includes(process.platform === "win32" ? "right-click" : process.platform === "darwin" ? "Cmd+V" : "Ctrl+Shift+V"), "rejects: Ctrl+V typed as a key is named, with how to paste on this system");
  check(rejects.out.includes("Keys like the arrows, Escape, or Ctrl came through"), "rejects: so is an arrow key typed into the token");
  check(rejects.discord.length === 1, `rejects: only the secret went to Discord (${rejects.discord.length} calls)`);
  check(rejects.code === 0 && rejects.out.includes("Setup cancelled."), `rejects: q still quits cleanly (${rejects.code})`);
  check(rejects.report.outcome === "cancelled" && rejects.report.step === "token" && !("error" in rejects.report) && !("code" in rejects.report), "rejects: reports cancelled at the token step, with no error or code");
  check(rejects.report.tries === "2-3" && rejects.report.accepted === "no", `rejects: three tokens, since Ctrl+V as a key is none (${rejects.report.tries}, ${rejects.report.accepted})`);
  check(["token_secret", "token_unusable", "token_ctrl_v", "token_control", "input_visible"].every((t) => rejects.trouble.includes(t)) && rejects.trouble.length === 5, `rejects: and what went wrong on the way (${rejects.trouble.join(", ")})`);

  // At a terminal the token is hidden, so the prompt says how much arrived:
  // a paste that did nothing and one that worked must not look the same.
  {
    // What is on the screen, backspaces applied.
    const screen = (text) => {
      const rows = [[]];
      let at = 0;
      for (const c of text) {
        if (c === "\n") { rows.push([]); at = 0; } else if (c === "\r") at = 0; else if (c === "\b") at = Math.max(0, at - 1); else { rows.at(-1)[at] = c; at += 1; }
      }
      return rows.map((r) => Array.from(r, (c) => c ?? " ").join("").trimEnd());
    };
    const promptRow = (text) => screen(text).filter((r) => r.includes("Paste the bot token")).at(-1) ?? "";
    const bracketed = (text) => `${String.fromCharCode(27)}[200~${text}${String.fromCharCode(27)}[201~`;
    const keys = [
      ["1\r", (t) => /How many|1\./.test(t)],
      [ctrlV, (t) => promptRow(t).endsWith(":")],
      [String.fromCharCode(127), (t) => promptRow(t).endsWith("got 1 character, press Enter")],
      [token.slice(0, 30), (t) => promptRow(t).endsWith("(input is hidden):")],
      [token.slice(30), (t) => promptRow(t).endsWith("got 30 characters, press Enter")],
      [String.fromCharCode(127).repeat(token.length), (t) => promptRow(t).endsWith(`got ${token.length} characters, press Enter`)],
      [bracketed(` ${token} `), (t) => promptRow(t).endsWith("(input is hidden):")],
      ["\r", (t) => promptRow(t).endsWith(`got ${token.length} characters, press Enter`)],
    ];
    const seen = [];
    let sent = 0;
    let done = false;
    const tty = await runWizard("typed", "fine", undefined, {
      env: { SMOKE_TTY: "80" },
      onOutput: (text, child) => {
        const next = keys[sent];
        if (next && next[1](text)) {
          seen.push(promptRow(text));
          sent += 1;
          child.stdin.write(next[0]);
        } else if (!next && !done && /Choose 1-3/.test(text)) {
          // The next question shows what is typed, so it counts nothing.
          done = true;
          child.stdin.write("1");
          setTimeout(() => child.stdin.end("\r\r\r\r\r\r"), 200);
        }
      },
    });
    checkReport("typed", tty);
    check(sent === keys.length, `typed: the prompt said how much had arrived at every step (${sent} of ${keys.length}: ${JSON.stringify(seen)})`);
    check(promptRow(tty.out).endsWith(`(input is hidden): got ${token.length} characters, press Enter`) && tty.out.includes("This is smokebot"), "typed: and the token that was pasted is the one checked");
    check(done && screen(tty.out).every((r) => !/got \d/.test(r) || r.includes("Paste the bot token")), "typed: and no other question counts what is typed");
    check(!tty.trouble.includes("input_visible") && tty.discord.every((c) => c.auth === `Bot ${token}`), `typed: hidden, and without the marks a terminal puts around a paste (${tty.trouble})`);

    // In a narrow terminal the line must not wrap: backspaces stop at the
    // start of a row, and what was written before would stay there.
    for (const [columns, ending] of [[60, `got ${token.length} characters`], [50, `got ${token.length}`], [45, "(input is hidden):"]]) {
      let step = 0;
      const pieces = ["1\r", token.slice(0, 9), token.slice(9), "\r\r\r\r\r\r"];
      let widest = 0;
      const narrow = await runWizard(`narrow-${columns}`, "fine", undefined, {
        env: { SMOKE_TTY: String(columns) },
        onOutput: (text, child) => {
          const row = promptRow(text);
          widest = Math.max(widest, row.length);
          const ready = [/1\./.test(text), row.endsWith(":"), columns === 45 || /got 9( characters)?$/.test(row), columns === 45 || row.endsWith(ending)][step];
          if (!ready || step >= pieces.length) return;
          step += 1;
          if (step === pieces.length) child.stdin.end(pieces[step - 1]);
          else child.stdin.write(pieces[step - 1]);
          // Nothing more is printed at 45 columns, so nothing calls this again.
          if (columns === 45 && step === 2) setTimeout(() => { child.stdin.write(pieces[2]); child.stdin.end(pieces[3]); step = 4; }, 200);
        },
      });
      check(promptRow(narrow.out).endsWith(ending) && widest < columns && narrow.out.includes("This is smokebot"), `typed: at ${columns} columns it stays on one row (${widest} wide: "${promptRow(narrow.out).trim()}")`);
    }
  }

  // The one question after a first setup at a terminal.
  {
    const first = FIRST_SETUP;
    const ask = "[skip]: ";
    const atTheEnd = (name, pieces, opts = {}) =>
      runWizard(name, "fine", null, {
        ...opts,
        env: { SMOKE_TTY: "80", ...(opts.env ?? {}) },
        onOutput: typist([...(opts.pieces ?? first), ...pieces]),
      });
    const last = Object.keys(FOUND).length;
    const started = Date.now();
    const runs = Object.fromEntries(
      await Promise.all(
        Object.entries({
          google: () => atTheEnd("found-google", [[ask, "4\r"]]),
          first: () => atTheEnd("found-first", [[ask, "1\r\n"]]),
          last: () => atTheEnd("found-last", [[ask, ` ${last} \r`]]),
          // As macOS and Linux send Enter: \r while the token is hidden, and
          // \n everywhere else.
          unix: () => atTheEnd("found-unix", [[ask, "7\n"]], { pieces: first.map(([wait, piece]) => [wait, wait.includes("hidden") ? piece : piece.replace("\r", "\n")]), env: { SMOKE_LATENCY: "100" } }),
          // One Enter that arrives in two pieces is still one: the \n of it
          // does not answer the next question, which then gets a 2.
          split: () => atTheEnd("found-split", [[ask, "\r"]], { pieces: [...first.slice(0, 2), ["Choose 1-3 [1]: ", "2\r"], ...first.slice(3)], env: { SMOKE_SPLIT_ENTER: "1" } }),
          enter: () => atTheEnd("found-enter", [[ask, "\r"]]),
          q: () => atTheEnd("found-q", [[ask, "Q\r"]]),
          second: () => atTheEnd("found-second", [[ask, `${last + 1}\r`], [ask, "2\r"]]),
          twice: () => atTheEnd("found-twice", [[ask, "reddit\r"], [ask, "0\r"]]),
          closed: () => atTheEnd("found-closed", [[ask, null]]),
          closedHalf: () => atTheEnd("found-closed-half", [[ask, "4"], ["", null]]),
          ctrlC: () => atTheEnd("found-ctrl-c", [[ask, String.fromCharCode(3)]]),
          alone: () => atTheEnd("found-alone", [], { env: { SMOKE_SHORT_WAIT: "1" } }),
          aloneAfter: () => atTheEnd("found-alone-after", [[ask, "x\r"]], { env: { SMOKE_SHORT_WAIT: "1" } }),
          // Enter pressed a few times too many, and a stray number, on the
          // question before.
          ahead: () => atTheEnd("found-ahead", [[ask, "5\r", 400]], { pieces: [...first.slice(0, -1), ["]: ", "\r\r3\r\r"]], env: { SMOKE_TYPED_AHEAD: "Two steps left:" } }),
          // Not a terminal, though its input stays open.
          piped: () => runWizard("found-piped", "fine", null, { onOutput: typist([first[0], ["Paste the bot token: ", `${token}\n`], ...first.slice(2)]) }),
          off: () => atTheEnd("found-off", [[ask, "4\r"]], { env: { DISCORD_MCP_TELEMETRY: "off" } }),
          dnt: () => atTheEnd("found-dnt", [[ask, "4\r"]], { env: { DO_NOT_TRACK: "1" } }),
          broken: () => atTheEnd("found-broken", [], { env: { SMOKE_STDIN_ERROR: "[skip]" } }),
          hang: () => atTheEnd("found-hang", [[ask, "4\r"]], { env: { SMOKE_TELEMETRY: "hang" } }),
          slow: () => atTheEnd("found-slow", [[ask, "4\r"]], { env: { SMOKE_TELEMETRY: "slow" } }),
          slowEnter: () => atTheEnd("found-slow-enter", [[ask, "\r"]], { env: { SMOKE_TELEMETRY: "slow" } }),
          offline: () => atTheEnd("found-offline", [[ask, "4\r"]], { env: { SMOKE_TELEMETRY: "offline" } }),
          refused: () => atTheEnd("found-refused", [[ask, "4\r"]], { env: { SMOKE_TELEMETRY: "404" } }),
          // Not a first setup: the same bot set up from scratch, one added,
          // and the app registered again.
          scratch: () => atTheEnd("found-scratch", [], { before: haveBot, pieces: [["Choose 1-4 [1]: ", "3\r"], ...first] }),
          added: () => atTheEnd("found-added", [], { before: haveBot, pieces: [["Choose 1-4 [1]: ", "1\r"], first[1], ["Short name", "\r"], first[2], first[3]] }),
          again: () => atTheEnd("found-again", [], { before: haveBot, pieces: [["Choose 1-4 [1]: ", "2\r"], ...first.slice(4)] }),
          // Left before it was done.
          left: () => atTheEnd("found-left", [], { pieces: [...first.slice(0, -1), ["]: ", "q\r"]] }),
        }).map(async ([name, run]) => [name, await run()])
      )
    );
    console.log(`   (${Object.keys(runs).length} runs in ${Math.round((Date.now() - started) / 1000)} s)`);
    for (const [name, r] of Object.entries(runs)) {
      if (!["off", "dnt"].includes(name)) checkReport(`found-${name}`, r);
      check(r.code === 0 && !r.out.includes("could not") && !/\n\s+at /.test(r.out), `found-${name}: ends well, whatever became of the question (${r.code})`);
    }
    const asked = ["google", "unix", "first", "last", "enter", "q", "second", "twice", "closed", "closedHalf", "ctrlC", "alone", "aloneAfter", "ahead", "broken", "hang", "slow", "slowEnter", "offline", "refused"];
    for (const name of asked) {
      const r = runs[name];
      check(r.out.split(QUESTION).length === 2 && r.out.indexOf("Setup complete.") < r.out.indexOf(QUESTION) && r.out.indexOf("Two steps left:") < r.out.indexOf(QUESTION), `found-${name}: asked once, after everything else was said`);
      check(r.report.outcome === "completed" && !r.out.includes("Setup cancelled") && !r.out.includes("The terminal stopped"), `found-${name}: the setup stays completed (${r.report.outcome})`);
      check(r.elsewhere[0].url.endsWith("/setup"), `found-${name}: the setup report is out before an answer`);
    }
    for (const name of ["piped", "scratch", "added", "again", "left", "off", "dnt"]) check(!runs[name].out.includes(QUESTION), `found-${name}: not asked`);
    check(["off", "dnt"].every((name) => runs[name].elsewhere.length === 0 && runs[name].out.includes("Setup complete.") && !runs[name].out.includes("usage stats")), "found: with usage stats off nothing is sent and nothing is asked");
    const said = (name) => runs[name].found.map((f) => f.found).join();
    for (const [name, want] of [["google", "google"], ["unix", "friend"], ["first", "ai"], ["last", "other"], ["second", "directory"], ["ahead", "youtube"], ["hang", "google"], ["slow", "google"], ["offline", "google"], ["refused", "google"]]) {
      check(said(name) === want && runs[name].out.includes("Thank you!"), `found-${name}: the answer is ${want} (${said(name)})`);
    }
    for (const name of ["enter", "slowEnter", "q", "twice", "closed", "closedHalf", "ctrlC", "alone", "aloneAfter", "broken"]) {
      check(said(name) === "" && !runs[name].out.includes("Thank you!"), `found-${name}: no answer, and none is sent (${said(name)})`);
    }
    check(runs.hang.elsewhere.map((c) => c.listening).join() === "true,false", `found: once answered, what is typed next is left for the shell (${runs.hang.elsewhere.map((c) => c.listening)})`);
    check(runs.slow.answered.join() === "setup,found" && runs.slowEnter.answered.join() === "setup", `found: it stays until a slow receiver has taken what was sent (${runs.slow.answered}; ${runs.slowEnter.answered})`);
    const link = (name) => runs[name].out.match(/permissions=(\d+)/)?.[1];
    check(link("split") !== undefined && link("split") !== link("google") && runs.split.report.outcome === "completed", `found-split: the 2 chose the second access level (${link("split")}, not ${link("google")})`);
    const times = (name) => runs[name].out.split(ask).length - 1;
    check(times("enter") === 1 && times("q") === 1 && times("second") === 2 && times("twice") === 2 && times("aloneAfter") === 2, `found: an answer that is not on the list is asked for once more, and no more than that (${["enter", "q", "second", "twice", "aloneAfter"].map(times)})`);
    check(runs.twice.out.split("Type a number from 1 to 8, or press Enter to skip.").length === 2, "found: and it says what it takes, once");
    const listed = [...runs.google.out.slice(runs.google.out.indexOf(QUESTION)).matchAll(/^ {4}(\d)\. (.+)$/gm)].map((m) => `${m[1]} ${m[2].trim()}`);
    check(listed.join("|") === Object.values(FOUND).map((label, i) => `${i + 1} ${label}`).join("|"), `found: every choice is listed, in order (${listed.length})`);
    check(runs.google.out.slice(runs.google.out.indexOf(QUESTION)).split("\n").every((l) => l.length <= 78), "found: and fits a narrow window");
  }

  // The token step: how many were entered and how long it took, for the
  // first bot only.
  {
    const bands = (r) => `${r.report.tries} in ${r.report.took}`;
    const [none, three, long, later, two, second, asName, quitEarly] = await Promise.all([
      runWizard("token-none", "fine", ["1", "", "", "q"]),
      runWizard("token-three", "fine", ["1", "", ctrlV, unusable, `${token}${String.fromCharCode(27)}[D`, token, "", "", ""], { env: { SMOKE_MINUTES: "7" } }),
      runWizard("token-long", "rejects", ["1", secret, "q"], { env: { SMOKE_MINUTES: "20" } }),
      runWizard("token-later", "fine", allTheWay, { env: { SMOKE_MINUTES: "2,40" } }),
      runWizard("token-two-bots", "fine", ["2", token, "", "", "", "", unusable, unusable, unusable, unusable, token, "", "", "", "", "", ""], { env: { SMOKE_MINUTES: "3,40" } }),
      runWizard("token-second", "fine", ["2", token, "", "", "", "", "q"]),
      runWizard("token-as-name", "fine", ["2", token, token, token, "main.test.bot", "", "", token, ...Array(6).fill("")]),
      runWizard("token-quit-early", "fine", ["q"]),
    ]);
    for (const [name, r] of Object.entries({ none, three, long, later, two, second, asName, quitEarly })) checkReport(`token-${name}`, r);
    check(none.out.split("Nothing arrived. Paste the token with ").length === 3 && none.trouble.includes("token_empty") && bands(none) === "0 in <1m" && none.report.step === "token", `token-none: Enter with nothing pasted says so each time, and is no token entered (${bands(none)}, ${none.trouble})`);
    check(none.discord.length === 0, "token-none: and nothing goes to Discord");
    check(bands(three) === "2-3 in 5-15m" && three.report.outcome === "completed" && three.trouble.includes("token_empty"), `token-three: three tokens, with nothing pasted and Ctrl+V as a key not among them (${bands(three)}, ${three.report.outcome})`);
    check(bands(long) === "1 in 15m+" && long.report.outcome === "cancelled", `token-long: a run that gave up on the token says how long it tried (${bands(long)})`);
    check(bands(later) === "1 in 1-5m" && later.report.outcome === "completed", `token-later: what came after the token does not count (${bands(later)})`);
    check(bands(second) === "1 in <1m" && second.report.accepted === "yes" && second.report.outcome === "cancelled" && second.report.step === "token", `token-second: given up at the second bot's token, the first one's is still accepted (${bands(second)}, ${second.report.accepted}, ${second.report.step})`);
    const names = JSON.parse(readFileSync(join(asName.box, "home", "bots.json"), "utf8"));
    check(asName.out.split("That is a token, not a name.").length === 3 && asName.report.outcome === "completed" && !JSON.stringify(names).includes(`"name":"${token}`) && /"name":"main.test.bot"/.test(JSON.stringify(names)), `token-as-name: a token pasted as the bot's name is asked for again, and a name with dots is a name (${asName.report.outcome})`);
    check(bands(two) === "1 in 1-5m" && two.report.outcome === "completed" && two.trouble.includes("token_unusable"), `token-two-bots: only the first bot's (${bands(two)}, ${two.report.outcome})`);
  }

  // Discord busy once, then fine: the same token is checked again on Enter,
  // and setup runs to the end. The token is pasted the way copying leaves it.
  const messy = `  "${String.fromCharCode(0x200b)}${token}"  `;
  const busy = await runWizard("busy", "429-once", ["1", messy, "", "", "", "", ""]);
  checkReport("busy", busy);
  check(busy.out.includes("HTTP 429") && busy.out.includes("Press Enter to try again"), "busy: says Discord is turning requests away, and offers to try again");
  check(busy.discord.length >= 3 && busy.discord.every((c) => c.auth === `Bot ${token}`), "busy: the same token is tried again, cleaned of what copying added");
  check(busy.report.tries === "1" && busy.report.took === "<1m", `busy: the same token checked again is one token (${busy.report.tries}, ${busy.report.took})`);
  check(busy.code === 0 && busy.out.includes("Setup complete.") && busy.out.includes("This is smokebot"), `busy: setup completes (${busy.code})`);
  const saved = readFileSync(join(busy.box, "home", ".env"), "utf8");
  check(saved.includes(`DISCORD_TOKEN=${token}\n`) && saved.includes("DISCORD_MCP_GUILD=100000000000000003"), "busy: the clean token and the default server are saved");
  // Run from the sandbox, the app it finds is Claude Code for this folder.
  const registered = JSON.parse(readFileSync(join(busy.box, ".mcp.json"), "utf8"));
  check(registered.mcpServers?.["discord-mcp"]?.args?.[0] === entry, "busy: and registered, in the sandbox's own project file");
  check(busy.report.outcome === "completed" && !("step" in busy.report) && !("error" in busy.report) && !("code" in busy.report) && busy.report.apps.join() === "claude-code", `busy: reports completed, with no step, error, or code (${JSON.stringify(busy.report)})`);
  check(["token_cleaned", "discord_429", "input_visible"].every((t) => busy.trouble.includes(t)) && busy.trouble.length === 3, `busy: and what went wrong on the way (${busy.trouble.join(", ")})`);

  // Refused for the connection, and an error on Discord's side.
  const blockedConn = await runWizard("forbidden", "403-once", ["1", token, "", "", "", "", ""]);
  checkReport("forbidden", blockedConn);
  check(blockedConn.out.includes("HTTP 403") && blockedConn.out.includes("VPN") && blockedConn.report.outcome === "completed" && blockedConn.trouble.includes("discord_403"), "forbidden: names a VPN or proxy, and completes after trying again");
  const down = await runWizard("discord-down", "503-once", ["1", token, "", "", "", "", ""]);
  checkReport("discord-down", down);
  check(down.out.includes("HTTP 503") && down.report.outcome === "completed" && down.trouble.includes("discord_5xx"), "discord-down: completes after trying again, noted as Discord's error");

  // A connection that drops once is tried again without asking.
  const flaky = await runWizard("flaky", "reset-once", allTheWay);
  checkReport("flaky", flaky);
  check(flaky.code === 0 && flaky.report.outcome === "completed" && flaky.trouble.includes("network_retry") && !flaky.out.includes("could not reach"), `flaky: completes, noted as a second try (${flaky.trouble.join(", ")})`);

  // Intents off at first, then on after Enter. The token comes wrapped in
  // the markers some terminals put around a paste.
  const esc = String.fromCharCode(27);
  const intents = await runWizard("intents", "intents-off", ["1", `${esc}[200~${token}${esc}[201~`, "", "", "", "", ""]);
  checkReport("intents", intents);
  check(intents.out.includes("OFF") && intents.out.includes("Press Enter to re-check") && intents.report.outcome === "completed" && intents.trouble.includes("intents_off"), "intents: says they are off, completes once on, and notes it");
  check(intents.discord.every((c) => c.auth === `Bot ${token}`) && intents.trouble.includes("token_cleaned"), "intents: the paste markers are taken off the token before it is sent");

  // A bot in no server yet, and servers that cannot be listed.
  // Not in a server after the invite step: the link is shown again and
  // the list read again on Enter; "s" goes on without one.
  const lonely = await runWizard("no-servers", "no-servers", ["1", token, "", "", "", "s", ""]);
  checkReport("no-servers", lonely);
  check(lonely.report.outcome === "completed" && lonely.trouble.includes("no_servers") && !readFileSync(join(lonely.box, "home", ".env"), "utf8").includes("DISCORD_MCP_GUILD"), "no-servers: completes with no default server, and notes it");
  const shownAgain = (lonely.out.match(/Add it with this link/g) ?? []).length;
  const listed = lonely.discord.filter((c) => c.url.endsWith("/users/@me/guilds")).length;
  check(shownAgain === 2 && listed === 2 && lonely.trouble.filter((t) => t === "no_servers").length === 1, `no-servers: the add link is shown again and the servers re-read until skipped (${shownAgain} times shown, ${listed} reads)`);
  // In one server: that one is the default, without asking.
  const single = await runWizard("one-server", "fine", allTheWay);
  checkReport("one-server", single);
  check(single.code === 0 && single.out.includes("that is its default server") && !single.out.includes("Use which as the default server") && readFileSync(join(single.box, "home", ".env"), "utf8").includes("DISCORD_MCP_GUILD=100000000000000003"), "one-server: becomes the default without a question");

  // In two: a choice that is not on the list is asked again, not taken as the first.
  const two = await runWizard("two-servers", "two-servers", ["1", token, "", "", "9", "2", "77", ""]);
  checkReport("two-servers", two);
  const asked = (two.out.match(/Use which as the default server/g) ?? []).length;
  check(two.code === 0 && asked === 2 && two.out.includes("Type a number from 1 to 2, or 0 for none") && readFileSync(join(two.box, "home", ".env"), "utf8").includes("DISCORD_MCP_GUILD=100000000000000004"), `two-servers: an answer not on the list is asked again, then the pick saved (${asked} asks)`);
  check(/Type a number from 1 to \d+, or press Enter for \d+/.test(two.out) && (two.out.match(/Where should the server be registered/g) ?? []).length === 1 && two.report.outcome === "completed", "two-servers: a place to register that is not on the list is asked again");
  const none = await runWizard("two-servers-none", "two-servers", ["1", token, "", "", "0", ""]);
  check(none.code === 0 && !readFileSync(join(none.box, "home", ".env"), "utf8").includes("DISCORD_MCP_GUILD"), "two-servers: 0 leaves no default server");

  const unlisted = await runWizard("servers-unlisted", "servers-500", ["1", token, "", "", ""]);
  checkReport("servers-unlisted", unlisted);
  check(unlisted.out.includes("Could not list the bot's servers just now (HTTP 500)") && unlisted.report.outcome === "completed" && unlisted.trouble.includes("servers_unlisted"), "servers-unlisted: says so, completes, and notes it");

  // An app config file that is not valid JSON is left alone.
  const brokenConfig = "{ this is not json";
  const broken = await runWizard("config-invalid", "fine", allTheWay, { before: (box) => writeFileSync(join(box, ".mcp.json"), brokenConfig) });
  checkReport("config-invalid", broken);
  check(broken.out.includes("is not valid JSON, so it was left untouched") && readFileSync(join(broken.box, ".mcp.json"), "utf8") === brokenConfig, "config-invalid: the file is left exactly as it was, and the snippet printed");
  check(broken.report.outcome === "completed" && broken.trouble.includes("config_invalid"), "config-invalid: completes, and notes it");

  // The settings folder cannot be written: the path named, exit 1, and the
  // details line, the one to paste into an issue, shows the home folder as ~.
  const blocked = await runWizard("blocked", "fine", ["1", token, "", "", ""], {
    home: join(work, "blocked", "not-a-folder"),
    before: (box) => writeFileSync(join(box, "not-a-folder"), "a file where the folder should be"),
  });
  checkReport("blocked", blocked);
  check(blocked.code === 1 && blocked.out.includes("Setup could not save") && blocked.out.includes("not-a-folder"), `blocked: says which path it could not save (${blocked.code})`);
  const detailsLine = blocked.out.split("\n").find((l) => l.includes("Details:")) ?? "";
  check(detailsLine.includes(`~${sep}not-a-folder`) && !detailsLine.includes(blocked.box), `blocked: the details line shows the home folder as ~ (${detailsLine.trim()})`);
  check(blocked.report.outcome === "failed" && blocked.report.step === "save" && blocked.report.error === "files" && blocked.report.code === "EEXIST" && blocked.report.file === "home_folder", `blocked: reports failed at the save step, files, EEXIST, the home folder (${JSON.stringify(blocked.report)})`);

  // Windows will not write over a hidden file the plain way. A .env someone
  // hid is rewritten in place, keeping what else it held.
  if (process.platform === "win32") {
    const hiddenRun = await runWizard("hidden-env", "fine", allTheWay, {
      before: (box) => {
        mkdirSync(join(box, "home"), { recursive: true });
        writeFileSync(join(box, "home", ".env"), "DISCORD_MCP_TOOLSETS=all\n");
        spawnSync("attrib", ["+h", join(box, "home", ".env")], { windowsHide: true });
      },
    });
    checkReport("hidden-env", hiddenRun);
    const kept = readFileSync(join(hiddenRun.box, "home", ".env"), "utf8");
    check(hiddenRun.code === 0 && hiddenRun.report.outcome === "completed" && kept.includes("DISCORD_MCP_TOOLSETS=all") && kept.includes(`DISCORD_TOKEN=${token}`), `hidden-env: a hidden .env is saved into, keeping its settings (${hiddenRun.code}, ${hiddenRun.report.outcome})`);
    spawnSync("attrib", ["-h", join(hiddenRun.box, "home", ".env")], { windowsHide: true });
  }

  // Something the wizard cannot explain: a bug, with where it happened.
  const bug = await runWizard("bug", "bug", ["1", token]);
  checkReport("bug", bug);
  check(bug.code === 1 && bug.out.includes("likely a bug") && /\n\s+at /.test(bug.out), "bug: says it is likely a bug, and shows where");
  check(bug.report.error === "other" && bug.report.code === "TypeError" && bug.report.step === "token", `bug: reports other, TypeError, at the token step (${JSON.stringify(bug.report)})`);

  // update: nothing registered anywhere.
  const nothing = await runWizard("update-nothing", "fine", [], { command: "update" });
  checkReport("update-nothing", nothing);
  check(nothing.code === 1 && nothing.out.includes("not registered in any app this can find") && nothing.out.includes("init") && nothing.out.includes("discord-mcp.mcpb") && nothing.report.flow === "update" && nothing.report.outcome === "unfinished", `update: with nothing registered it says how to set it up, and exits 1 (${nothing.code}, ${nothing.report.outcome})`);

  // update: every kind of entry, in the files setup knows and the projects
  // Claude Code knows.
  const current = join(root, "dist", "index.js");
  const oldCopy = (box) => join(box, "home", "app", "2.0.0", "node_modules", "@orygn", "discord-mcp", "dist", "index.js");
  const files = {};
  const updated = await runWizard("update-all", "fine", [], {
    command: "update",
    before: (box) => {
      const write = (path, value) => {
        mkdirSync(dirname(path), { recursive: true });
        const text = typeof value === "string" ? value : JSON.stringify(value, null, 2) + "\n";
        writeFileSync(path, text);
        files[path] = text;
      };
      const project = join(box, "proj");
      const other = join(box, "other-proj");
      files.cursor = join(box, ".cursor", "mcp.json");
      write(files.cursor, { mcpServers: { "discord-mcp": { command: "node", args: [oldCopy(box)], env: { DISCORD_MCP_TOOLS: "all" }, disabled: false }, "someone-else": { command: "x", args: ["y"] } } });
      files.windsurf = join(box, ".codeium", "windsurf", "mcp_config.json");
      write(files.windsurf, { mcpServers: { "discord-mcp": { command: "npx", args: ["-y", "@orygn/discord-mcp"] } } });
      files.project = join(project, ".mcp.json");
      write(files.project, { mcpServers: { "discord-mcp": { command: "node", args: [oldCopy(box)] } } });
      files.pinned = join(other, ".mcp.json");
      write(files.pinned, { mcpServers: { "discord-mcp": { command: "cmd", args: ["/c", "npx", "-y", "@orygn/discord-mcp@2.1.0"] } } });
      files.claudeJson = join(box, ".claude.json");
      write(files.claudeJson, {
        numStartups: 7,
        mcpServers: { "discord-mcp": { type: "stdio", command: "node", args: [oldCopy(box)], env: { DISCORD_TOKEN: "secret-token-value" } } },
        projects: { [project]: { mcpServers: {} }, [other]: {}, [join(box, "gone")]: {} },
      });
    },
  });
  checkReport("update-all", updated);
  const cursorNow = JSON.parse(readFileSync(files.cursor, "utf8")).mcpServers;
  check(updated.code === 0 && cursorNow["discord-mcp"].args[0] === current && cursorNow["discord-mcp"].command === "node" && cursorNow["discord-mcp"].env.DISCORD_MCP_TOOLS === "all" && cursorNow["discord-mcp"].disabled === false && cursorNow["someone-else"].command === "x", `update: a copy is pointed at this version, keeping its settings and the other servers (${updated.code})`);
  const backups = readdirSync(join(updated.box, ".cursor")).filter((n) => n.startsWith("mcp.json.bak-discord-mcp-"));
  check(backups.length === 1 && readFileSync(join(updated.box, ".cursor", backups[0]), "utf8") === files[files.cursor], "update: the file is backed up first, as it was");
  check(JSON.parse(readFileSync(files.project, "utf8")).mcpServers["discord-mcp"].args[0] === current, "update: a project Claude Code knows has its .mcp.json updated too");
  check(readFileSync(files.windsurf, "utf8") === files[files.windsurf] && updated.out.includes("Windsurf starts it through npx, which gets"), "update: an npx entry is left alone, with why");
  check(readFileSync(files.pinned, "utf8") === files[files.pinned] && updated.out.includes("is set to version 2.1.0"), "update: a set version is named, not changed");
  check(readFileSync(files.claudeJson, "utf8") === files[files.claudeJson] && updated.out.includes(`claude mcp add discord-mcp -s user -- node "${current}"`) && updated.out.includes("-e (DISCORD_TOKEN)") && !updated.out.includes("secret-token-value"), "update: Claude Code's own config is only read; the commands are printed, setting names without values");
  check(/Restart [^\n]*Cursor[^\n]*Claude Code[^\n]* fully/.test(updated.out) && updated.out.includes("Bots and settings were not changed"), "update: it says which apps to restart");
  check(updated.report.flow === "update" && updated.report.outcome === "completed" && updated.report.apps.includes("cursor") && updated.report.apps.includes("claude-code"), `update: reported as an update, with the apps changed (${JSON.stringify(updated.report.apps)})`);

  // A second run finds everything current.
  const again = await runWizard("update-again", "fine", [], {
    command: "update",
    before: (box) => {
      mkdirSync(join(box, ".cursor"), { recursive: true });
      writeFileSync(join(box, ".cursor", "mcp.json"), JSON.stringify({ mcpServers: { "discord-mcp": { command: "node", args: [current] } } }));
    },
  });
  check(again.code === 0 && again.out.includes(`Cursor (global) already runs`) && !again.out.includes("Backed up") && !again.out.includes("Restart"), "update: an entry already on this version is left alone and nothing needs a restart");

  // The old name and a broken file.
  const legacyRun = await runWizard("update-legacy", "fine", [], {
    command: "update",
    before: (box) => {
      mkdirSync(join(box, ".cursor"), { recursive: true });
      writeFileSync(join(box, ".cursor", "mcp.json"), JSON.stringify({ mcpServers: { omnicord: { command: "npx", args: ["-y", "omnicord"] } } }));
      mkdirSync(join(box, ".codeium", "windsurf"), { recursive: true });
      writeFileSync(join(box, ".codeium", "windsurf", "mcp_config.json"), '{ "mcpServers": { "discord-mcp": ');
    },
  });
  checkReport("update-legacy", legacyRun);
  check(legacyRun.code === 0 && legacyRun.out.includes("under its old name, Omnicord") && legacyRun.out.includes("is not valid JSON, so it was left as it is") && legacyRun.trouble.includes("config_invalid"), `update: the old name is sent to init, and a broken file is left alone (${legacyRun.code})`);

  // The terminal fails while the wizard waits for an answer.
  const terminal = await runWizard("terminal", "fine", null, { env: { SMOKE_STDIN_ERROR: "1" } });
  checkReport("terminal", terminal);
  check(terminal.code === 1 && terminal.out.includes("The terminal stopped sending input"), `terminal: says the terminal stopped, and exits with 1 (${terminal.code})`);
  check(terminal.report.outcome === "failed" && terminal.report.step === "start" && terminal.report.error === "terminal" && terminal.report.code === "EIO", `terminal: reports failed at the start, terminal, EIO (${JSON.stringify(terminal.report)})`);

  // Ctrl+C. Windows has no signals to send a child, so only elsewhere (CI
  // runs these on Linux and macOS).
  if (process.platform !== "win32") {
    // At a question, once, and the same press arriving twice the way npx
    // passes it on: quits like q, and is reported as cancelled.
    for (const [name, presses] of [["ctrl-c", 1], ["ctrl-c-twice", 2]]) {
      let sent = false;
      const r = await runWizard(name, "fine", null, {
        onOutput: (text, child) => {
          if (sent || !text.includes("How many? [1]: ")) return;
          sent = true;
          for (let i = 0; i < presses; i += 1) child.kill("SIGINT");
        },
      });
      checkReport(name, r);
      check(r.code === 0 && r.out.includes("Setup cancelled.") && r.report.outcome === "cancelled" && r.report.step === "start", `${name}: at a question, quits like q and is reported cancelled (${r.code}, ${JSON.stringify(r.report)})`);
    }
    // In the middle of a step: reported as cancelled at that step, and
    // stopped at once rather than after Discord's 15 seconds.
    let sent = false;
    const started = Date.now();
    const midStep = await runWizard("ctrl-c-mid-step", "hang", ["1", token], {
      onOutput: (text, child) => {
        if (sent || !text.includes("Checking with Discord... ")) return;
        sent = true;
        setTimeout(() => child.kill("SIGINT"), 200);
      },
    });
    checkReport("ctrl-c-mid-step", midStep);
    check(midStep.code === 130 && Date.now() - started < 10000 && midStep.out.includes("Setup cancelled."), `ctrl-c-mid-step: stops at once with 130 (${midStep.code}, ${Date.now() - started} ms)`);
    check(midStep.report.outcome === "cancelled" && midStep.report.step === "token", `ctrl-c-mid-step: reported cancelled at the token step (${JSON.stringify(midStep.report)})`);
    // At the question after a first setup: it ends the question only, also
    // when the press arrives twice; one a good second later stops at once.
    for (const [name, presses, code] of [["ctrl-c-found", [0], 0], ["ctrl-c-found-twice", [0, 0], 0], ["ctrl-c-found-again", [0, 1300], 130]]) {
      const type = typist(FIRST_SETUP);
      let pressed = false;
      const r = await runWizard(name, "fine", null, {
        // Held up by a receiver that does not answer, so the later press
        // finds it still ending.
        env: { SMOKE_TTY: "80", ...(code ? { SMOKE_TELEMETRY: "hang" } : {}) },
        onOutput: (text, child) => {
          type(text, child);
          if (pressed || !text.includes("[skip]: ")) return;
          pressed = true;
          for (const ms of presses) setTimeout(() => child.kill("SIGINT"), ms);
        },
      });
      checkReport(name, r);
      check(r.code === code && r.report.outcome === "completed" && !r.out.includes("Setup cancelled") && r.found.length === 0, `${name}: the setup stays completed, and nothing is answered (${r.code}, ${r.report.outcome})`);
    }
  } else {
    console.log("skip: Ctrl+C runs (no signals to send a child on Windows; CI runs them on Linux and macOS)");
  }
} finally {
  try {
    rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch {
    // A leftover temp folder must not mask the results.
  }
}

if (failures > 0) {
  console.error(`\nwizard smoke: ${failures} failure(s)`);
  process.exit(1);
}
console.log("\nwizard smoke: all passed");
