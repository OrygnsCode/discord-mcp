import { copyFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { VERSION } from "./config.js";
import { FOUND, sendFound, sendSetupEvent, SETUP_CODES, type Found, type SetupEvent } from "./usageReport.js";
import { usageSwitch } from "./usageStats.js";
import {
  envFilePath,
  botsFilePath,
  appHome,
  defaultHome,
  legacyHome,
  writePrivateFile,
  moveLegacyHome,
  usingLegacyHome,
  IS_INSTALLED,
} from "./home.js";
import { COMMAND, PACKAGE_NAME } from "./identity.js";
import { copyToStableHome, inNpxCache } from "./install.js";
import { removeFile, replaceFile, whileHeld } from "./fsRetry.js";
import { BUNDLE_URL } from "./updateCheck.js";
import { plainText } from "./discord/names.js";
import { bold, cyan, dim, green, red, rule, underline, yellow } from "./term.js";
import { readIntents, type IntentStatus } from "./discord/intents.js";
import {
  CLIENT_KEY,
  claudeCodeConfig,
  entryRun,
  pointedAt,
  registeredEntry,
  sameFile,
  type EntryRun,
  carriedSettings,
  clientConfigState,
  claudeCodeLegacyScopes,
  mergeClientConfig,
  envUpsert,
  envRemoveKey,
  inviteUrl,
  INVITE_CHOICES,
  clientConfigCandidates,
  parseBotsFile,
  suggestBotName,
  uniqueBotName,
  serializeBotsFile,
  addBotToBotsFile,
  arrivedText,
  cleanToken,
  tokenShape,
  DiscordUnreachable,
  InputFailure,
  failureKind,
  failureCode,
  failureDetails,
  withoutHome,
  errorCode,
  nodeMajor,
  MIN_NODE_MAJOR,
  type ConfigCandidate,
  type SetupFailure,
  type TokenShape,
  type WizardBot,
} from "./wizardLib.js";

// The interactive setup wizard: orygn-discord-mcp init. Walks from a bare
// Discord application to a working client config, validating each step
// against the live API instead of hoping. The pure logic lives in
// wizardLib.ts; this file is the conversation.

const PORTAL = "https://discord.com/developers/applications";
// The setup walkthrough, at the point where it creates the bot in the portal.
const WALKTHROUGH_PORTAL_STEPS = "https://youtu.be/vYAdzxzLKWY?t=32";
const ISSUES = "https://github.com/OrygnsCode/discord-mcp/issues";

// Every token entered this run, so no error printed on screen can show one.
const secrets = new Set<string>();

const packageRoot = dirname(
  createRequire(import.meta.url).resolve("../package.json")
);

class Cancelled extends Error {}

// Stdin handling without readline. Readline cannot serve this wizard:
// piped input closes the interface while answers are still buffered, and
// raw-mode token masking would fight readline over the same stream. One
// character-level consumer handles both, so the wizard works typed at a
// terminal and scripted through a pipe.
const ETX = String.fromCharCode(3); // Ctrl+C as a raw-mode character
const DEL = String.fromCharCode(127); // backspace in raw mode

const input: {
  buffer: string;
  lines: string[];
  waiter: ((line: string | undefined) => void) | undefined;
  ended: boolean;
  started: boolean;
  // When a carriage return last ended a line.
  returnAt: number | undefined;
  error: unknown;
  // Told what has been typed so far on the line being read, after each piece
  // of input.
  typed: ((line: string) => void) | undefined;
} = {
  buffer: "",
  lines: [],
  waiter: undefined,
  ended: false,
  started: false,
  returnAt: undefined,
  error: undefined,
  typed: undefined,
};

function deliverLine(line: string | undefined): void {
  if (input.waiter) {
    const w = input.waiter;
    input.waiter = undefined;
    w(line);
  } else if (line !== undefined) {
    input.lines.push(line);
  }
}

// How close behind a \r a \n belongs to it. Later than that it is an Enter of
// its own: on macOS and Linux, Enter is \r where the token is typed, since
// that is hidden, and \n at the question after it.
const PAIR_MS = 250;

function feedInput(text: string): void {
  for (const ch of text) {
    if (ch === ETX) {
      // Ctrl+C in raw mode arrives as a character rather than a signal.
      input.ended = true;
      deliverLine(undefined);
      return;
    }
    if (ch === "\n" && input.returnAt !== undefined && performance.now() - input.returnAt < PAIR_MS) {
      // The tail of a \r\n pair; the \r already delivered the line.
      input.returnAt = undefined;
      continue;
    }
    input.returnAt = ch === "\r" ? performance.now() : undefined;
    if (ch === "\r" || ch === "\n") {
      const line = input.buffer;
      input.buffer = "";
      deliverLine(line);
      continue;
    }
    if (ch === DEL || ch === "\b") {
      input.buffer = input.buffer.slice(0, -1);
      continue;
    }
    input.buffer += ch;
  }
  input.typed?.(input.buffer);
}

function startInput(): void {
  if (input.started) return;
  input.started = true;
  process.stdin.on("data", (chunk: Buffer) => feedInput(chunk.toString("utf8")));
  process.stdin.on("end", () => {
    input.ended = true;
    deliverLine(undefined);
  });
  // Unheard, an error here would crash the process past every handler.
  process.stdin.on("error", (err) => {
    input.error = err;
    input.ended = true;
    deliverLine(undefined);
  });
  process.stdin.resume();
}

// Input ended: by the person (Ctrl+C, end of a pipe), or by the terminal
// failing.
function inputEnded(): Error {
  return input.error ? new InputFailure(input.error) : new Cancelled();
}

async function nextLine(): Promise<string | undefined> {
  startInput();
  if (input.lines.length > 0) return input.lines.shift();
  if (input.ended) return undefined;
  return new Promise((resolve) => {
    input.waiter = resolve;
  });
}

async function ask(prompt: string): Promise<string> {
  process.stdout.write(prompt);
  const line = await nextLine();
  if (line === undefined) throw inputEnded();
  const answer = line.trim();
  if (answer.toLowerCase() === "q") throw new Cancelled();
  return answer;
}

// A yes/no question. Enter takes the default.
async function confirm(prompt: string, defaultYes: boolean): Promise<boolean> {
  const answer = (await ask(`${prompt} ${dim(defaultYes ? "[Y/n]" : "[y/N]")}: `)).toLowerCase();
  if (answer === "") return defaultYes;
  return answer === "y" || answer === "yes";
}

// Token input with no echo: raw mode suppresses terminal echo while the
// same character consumer keeps collecting the line. Piped input reads a
// plain line, so the wizard stays scriptable. Where the input cannot be
// hidden, the prompt does not claim it is.
async function askHidden(prompt: string): Promise<string> {
  if (!process.stdin.isTTY) {
    note("input_visible");
    return ask(`${prompt}: `);
  }
  startInput();
  try {
    process.stdin.setRawMode(true);
  } catch {
    note("input_visible");
    return ask(`${prompt} ${dim("(this terminal cannot hide it)")}: `);
  }
  const hidden = "(input is hidden)";
  process.stdout.write(`${prompt} ${dim(hidden)}: `);
  // How much has arrived, written over itself with backspaces, which every
  // terminal knows.
  const used = `${prompt} ${hidden}: `.length;
  let shown = "";
  input.typed = (typed) => {
    // Nobody waits once Enter was pressed: what it said last stays.
    if (!input.waiter) return;
    const text = arrivedText(typed, (process.stdout.columns || 80) - used - 1);
    if (text === shown) return;
    const shorter = Math.max(0, shown.length - text.length);
    process.stdout.write("\b".repeat(shown.length) + (text && green(text)) + " ".repeat(shorter) + "\b".repeat(shorter));
    shown = text;
  };
  try {
    const line = await nextLine();
    process.stdout.write("\n");
    if (line === undefined) throw inputEnded();
    if (line.trim().toLowerCase() === "q") throw new Cancelled();
    return line.trim();
  } finally {
    input.typed = undefined;
    try {
      process.stdin.setRawMode(false);
    } catch {
      // The terminal is already gone.
    }
  }
}

const DISCORD_TIMEOUT_MS = 15_000;

// One GET to Discord's API. Any answer comes back as it is, whatever its
// status. No answer at all (no connection, no reply in time, a certificate
// refused) is tried once more after a short wait, and then stops the wizard
// with DiscordUnreachable, which says what to check.
async function discordGet(token: string, path: string): Promise<{ status: number; json: unknown }> {
  let res: Response | undefined;
  for (let attempt = 1; !res; attempt += 1) {
    try {
      res = await fetch(`https://discord.com/api/v10${path}`, {
        headers: { Authorization: `Bot ${token}` },
        signal: AbortSignal.timeout(DISCORD_TIMEOUT_MS),
      });
      if (attempt > 1) note("network_retry");
    } catch (err) {
      if (attempt >= 2) throw new DiscordUnreachable(err);
      await new Promise((resolve) => setTimeout(resolve, 2000));
    }
  }
  let json: unknown;
  try {
    json = await res.json();
  } catch {
    json = undefined;
  }
  return { status: res.status, json };
}

interface AppInfo {
  id: string;
  name: string;
  botUsername: string;
  intents: IntentStatus;
}

// The bot behind a token, or the status Discord answered instead.
async function fetchAppInfo(token: string): Promise<{ app?: AppInfo; status: number }> {
  const me = await discordGet(token, "/users/@me");
  if (me.status !== 200) return { status: me.status };
  const app = await discordGet(token, "/applications/@me");
  if (app.status !== 200) return { status: app.status };
  const user = me.json as { id: string; username: string };
  const application = app.json as { id: string; name: string; flags?: number };
  return {
    status: 200,
    app: {
      id: application.id,
      name: application.name,
      botUsername: user.username,
      intents: readIntents(application.flags ?? 0),
    },
  };
}

// What pastes in a terminal on this system, where Ctrl+V may not.
const PASTE_KEY =
  process.platform === "win32" ? "a right-click" : process.platform === "darwin" ? "Cmd+V" : "Ctrl+Shift+V or a right-click";

// Pastes that cannot be sent at all: what to say, and what the report notes.
const UNSENDABLE: Partial<Record<TokenShape, { trouble: SetupTrouble; say: string[] }>> = {
  ctrl_v: {
    trouble: "token_ctrl_v",
    say: [
      "Ctrl+V came through as a key instead of pasting the token. Some terminals",
      `do that while typing is hidden. Paste with ${PASTE_KEY} instead.`,
    ],
  },
  control: {
    trouble: "token_control",
    say: ["Keys like the arrows, Escape, or Ctrl came through with the token.", "Paste only the token, and press Enter."],
  },
  unusable: {
    trouble: "token_unusable",
    say: [
      "That has characters a bot token never has, often picked up by copying it",
      "through another app. Copy it straight from the Bot page and paste it again.",
    ],
  },
};

// What the setup report notes for a token Discord rejected, by its shape.
// The first three never reach Discord.
const REJECTED: Record<TokenShape, SetupTrouble> = {
  ctrl_v: "token_ctrl_v",
  control: "token_control",
  unusable: "token_unusable",
  ok: "token_rejected",
  odd: "token_rejected",
  id: "token_id",
  public_key: "token_public_key",
  secret: "token_secret",
};

// And for any other answer that was not ok.
function answerTrouble(status: number): SetupTrouble {
  if (status === 429) return "discord_429";
  if (status === 403) return "discord_403";
  return status >= 500 ? "discord_5xx" : "discord_other";
}

// Why a token Discord rejected was wrong, when its shape says.
function rejectedTokenHint(shape: TokenShape): string[] {
  const where = "The bot token is on the Bot page: Reset Token, then Copy.";
  if (shape === "id") return ["That looks like an ID, not the bot token.", where];
  if (shape === "public_key") return ["That looks like the Public Key, not the bot token.", where];
  if (shape === "secret") return ["That looks like the Client Secret, not the bot token.", where];
  return ["Discord did not accept that token. Reset it in the portal and try again."];
}

// What an answer other than ok or a rejected token means. Discord turns a
// whole connection away for a while (429) after too many bad requests from
// it, which on a shared connection can be other people's.
function discordTrouble(status: number): string[] {
  if (status === 429) {
    return [
      "Discord is turning away requests from your internet connection for now (HTTP 429).",
      "It is temporary. Waiting a while, or another network, gets around it.",
    ];
  }
  if (status === 403) {
    return [
      "Discord refused requests from your internet connection (HTTP 403).",
      "A VPN or proxy can cause this. Try without it, or from another network.",
    ];
  }
  return [`Discord answered with an error (HTTP ${status}). This is usually brief.`];
}

// What the setup event reports when the wizard ends (see usageReport.ts).
const setup: SetupEvent = { flow: "fresh", outcome: "unfinished", apps: [], step: "start" };

type SetupTrouble = NonNullable<SetupEvent["trouble"]>[number];
type SetupFile = NonNullable<SetupEvent["file"]>;

// Marks an error from saving one of the wizard's files with which file it
// was, so a run that fails on it can report that word rather than a path.
const FILE_KIND = Symbol("fileKind");
function saving<T>(file: SetupFile, fn: () => T): T {
  try {
    return fn();
  } catch (err) {
    if (err !== null && typeof err === "object" && !(FILE_KIND in err)) {
      Object.defineProperty(err, FILE_KIND, { value: file });
    }
    throw err;
  }
}

function savedFileOf(err: unknown): SetupFile {
  const file = err !== null && typeof err === "object" ? (err as { [FILE_KIND]?: SetupFile })[FILE_KIND] : undefined;
  return file ?? "other";
}

// The first bot's token step, for the report: when it began, how long it took
// once it is done, and how many tokens were entered.
const tokenStep: { from?: number; took?: number; tries: number } = { tries: 0 };

// Notes something that went wrong along the way, once, for the report.
function note(trouble: SetupTrouble): void {
  const list = (setup.trouble ??= []);
  if (!list.includes(trouble)) list.push(trouble);
}

// The setup report goes once, however the wizard ends. Asked for again, it is
// the same one, so whoever ends the process can wait for it.
let report: Promise<unknown> | undefined;
function sendReportOnce(): Promise<unknown> {
  if (!report && tokenStep.from !== undefined) {
    const { from, took, tries } = tokenStep;
    setup.token = { accepted: took !== undefined, tries, ms: took ?? performance.now() - from };
  }
  return (report ??= sendSetupEvent(setup).catch(() => false));
}

const CANCELLED = "\nSetup cancelled. Nothing was changed beyond any step already confirmed.";

// Ctrl+C. At a question it quits the way q does. In the middle of a step it
// reports and stops at once, without waiting for the step. Run through npx
// on macOS and Linux the same press arrives twice, from the terminal and
// passed on by npm, so a second one within a second is that same press; a
// later one stops at once.
let interruptedAt: number | undefined;
// Setup is done and the question after it is up (askHowFound). Ctrl+C then
// ends the question, and nothing else.
let afterSetup = false;
function onInterrupt(): void {
  const now = Date.now();
  if (interruptedAt !== undefined) {
    if (now - interruptedAt > 1000) process.exit(130);
    return;
  }
  interruptedAt = now;
  if (afterSetup) {
    input.ended = true;
    deliverLine(undefined);
    return;
  }
  // Already ending, and reported: nothing was cancelled.
  if (report) process.exit(130);
  if (input.waiter) {
    input.ended = true;
    deliverLine(undefined);
    return;
  }
  setup.outcome = "cancelled";
  console.log(yellow(CANCELLED));
  void sendReportOnce().finally(() => process.exit(130));
}

// Ends with exit code 1 when setup failed, after saying why.
export async function runWizard(): Promise<void> {
  process.on("SIGINT", onInterrupt);
  console.log("");
  console.log(`  ${bold(cyan("Discord MCP"))} ${dim("by Orygn")}`);
  console.log(`  ${dim(rule())}`);
  console.log(`  ${dim(`Setup v${VERSION}. Type q at any prompt to quit; nothing is`)}`);
  console.log(`  ${dim("changed until it says so.")}\n`);

  const node = nodeMajor();
  if (node < MIN_NODE_MAJOR) {
    console.log(yellow(`  This is Node.js ${process.versions.node}, and discord-mcp needs ${MIN_NODE_MAJOR} or newer.`));
    console.log(yellow("  Setup can go on, but the server may not start until Node.js is updated:"));
    console.log(`  ${underline("https://nodejs.org")}\n`);
  }

  try {
    if (await offerUpgrade()) {
      setup.flow = "upgrade";
      return;
    }
    const cfg = readExistingConfig();
    const hasExisting = cfg.envToken !== undefined || cfg.bots.length > 0;

    if (hasExisting) {
      const total = cfg.bots.length > 0 ? cfg.bots.length : 1;
      const names =
        cfg.bots.length > 0
          ? cfg.bots.map((b) => b.name || "(unnamed)").join(", ")
          : "one bot from .env";
      console.log(
        `  You already have ${total === 1 ? "a bot" : `${total} bots`} set up: ${bold(names)}.\n`
      );
      console.log("  What would you like to do?");
      console.log(`    ${bold("1")}. Add another bot ${dim("(for a different server)")}`);
      console.log(`    ${bold("2")}. Re-register with your AI client ${dim('(repairs "Server disconnected")')}`);
      console.log(`    ${bold("3")}. Reconfigure from scratch`);
      console.log(`    ${bold("4")}. Quit`);
      const choice = await ask(`  Choose 1-4 ${dim("[1]")}: `);
      if (choice === "4") throw new Cancelled();
      setup.flow = choice === "2" ? "reregister" : choice === "3" ? "fresh" : "add_bot";
      // Re-registering keeps the bots and only rewrites the client entry,
      // which is the whole repair for a client pointing at a copy that no
      // longer exists, without redoing the setup.
      if (choice === "2") {
        setup.step = "register";
        if (await registerClient()) printRestartSteps();
        return;
      }
      if (choice !== "3") {
        await runAddBot(cfg);
        return;
      }
      // choice 3 falls through to a fresh setup that supersedes the old config.
    }

    await runFreshSetup(cfg);
    // Whatever goes wrong in it, the setup before it is done.
    if (!hasExisting && setup.outcome === "completed") await askHowFound().catch(() => undefined);
  } catch (err) {
    if (err instanceof Cancelled) {
      setup.outcome = "cancelled";
      console.log(yellow(CANCELLED));
      return;
    }
    setup.outcome = "failed";
    setup.error = failureKind(err, node);
    setup.code = failureCode(err, SETUP_CODES);
    if (setup.error === "files") setup.file = savedFileOf(err);
    explainFailure(err, setup.error);
    process.exitCode = 1;
  } finally {
    process.stdin.pause();
    await sendReportOnce();
  }
}

// How long the last question waits before it skips itself, so that a setup
// run by something other than a person still ends.
const FOUND_WAIT_MS = 60_000;

// The one question for us, after everything else is done and said: how they
// found this. Only after a first setup, at a terminal, with usage stats on.
// The setup report goes out while it is open, so closing the window here
// loses nothing. However it is left, the setup stays done.
async function askHowFound(): Promise<void> {
  if (!usageSwitch().on || !process.stdin.isTTY || input.ended) return;
  afterSetup = true;
  void sendReportOnce();
  // Lines typed before the question was there are not answers to it. A
  // terminal hands them over one at a time, so they get a moment to arrive.
  await new Promise((resolve) => setTimeout(resolve, 150));
  input.lines.length = 0;
  if (input.ended) return;
  const options = Object.entries(FOUND) as Array<[Found, string]>;
  console.log(`  ${bold("One last thing: how did you find discord-mcp?")} ${dim("(Enter skips it)")}`);
  options.forEach(([, label], i) => console.log(`    ${bold(String(i + 1))}. ${label}`));
  let found: Found | undefined;
  for (let asked = 0; asked < 2 && !found; asked += 1) {
    process.stdout.write(`  Choose 1-${options.length} ${dim("[skip]")}: `);
    const answer = (await lineWithin(FOUND_WAIT_MS))?.trim();
    if (answer === undefined) console.log("");
    if (!answer || answer.toLowerCase() === "q") break;
    found = /^\d+$/.test(answer) ? options[Number(answer) - 1]?.[0] : undefined;
    if (!found && asked === 0) console.log(yellow(`  Type a number from 1 to ${options.length}, or press Enter to skip.`));
  }
  if (found) console.log("  Thank you!");
  console.log("");
  // What is typed from here on is for the shell, and Ctrl+C ends at once.
  process.stdin.pause();
  afterSetup = false;
  if (found) await sendFound(found);
}

// The next line typed, or undefined when none came in that time or the input
// ended.
async function lineWithin(ms: number): Promise<string | undefined> {
  const timer = setTimeout(() => {
    input.ended = true;
    deliverLine(undefined);
  }, ms);
  try {
    return await nextLine();
  } finally {
    clearTimeout(timer);
  }
}

// What stopped the wizard, in words, with what to try, and one line of
// details to quote in an issue. Steps already shown as done stay done.
function explainFailure(err: unknown, kind: SetupFailure): void {
  const said: Record<SetupFailure, string[]> = {
    network: [
      "Setup could not reach Discord.",
      "Check that discord.com opens in your browser. A VPN, proxy, firewall, or",
      "antivirus can also keep Node.js from reaching it. Then run the setup again.",
    ],
    certificate: [
      "Setup could not make a secure connection to Discord.",
      "Something between this computer and Discord is getting in the way of it,",
      "usually antivirus web scanning, a proxy, or a work or school network. Turn",
      "off the antivirus's HTTPS scanning, or use another network, and run the",
      "setup again.",
    ],
    files: fileTrouble(err),
    terminal: [
      "The terminal stopped sending input to the setup.",
      process.platform === "win32"
        ? "Run it again in Windows Terminal, PowerShell, or Command Prompt."
        : "Run it again in a new terminal window.",
    ],
    old_node: [
      "Setup hit an error, likely because this Node.js is too old.",
      `This is Node.js ${process.versions.node}, and discord-mcp needs ${MIN_NODE_MAJOR} or newer.`,
      `Install the LTS version from ${underline("https://nodejs.org")}, then run the setup again.`,
    ],
    other: [
      "Setup hit an error it does not know how to explain, so this is likely a bug.",
      "Running the setup again may get past it.",
    ],
  };
  const [headline, ...advice] = said[kind];
  console.log(`\n  ${red(bold(headline))}`);
  for (const line of advice) console.log(`  ${line}`);
  // What to paste into an issue: no token, and the home folder as ~.
  const pasteable = (text: string) => withoutHome(text, homedir());
  console.log(dim(`\n  Details: ${pasteable(failureDetails(err, secrets))}`));
  if (kind === "other" && err instanceof Error && err.stack) {
    const at = err.stack.split("\n").filter((l) => l.trim().startsWith("at ")).slice(0, 6);
    for (const line of at) console.log(dim(`  ${pasteable(failureDetails(line.trim(), secrets))}`));
  }
  console.log(`\n  Still stuck? Open an issue and paste the details above (never your token):`);
  console.log(`  ${underline(ISSUES)}\n`);
}

function fileTrouble(err: unknown): string[] {
  const code = errorCode(err);
  const path = (err as { path?: unknown } | null)?.path;
  const file = typeof path === "string" ? path : "a file";
  const quit = "Quit your AI app fully and run the setup again.";
  if (code === "ENOSPC") return ["Setup could not save a file: the disk is full."];
  if (code === "EBUSY") return [`Setup could not save ${file}: another program has it open.`, quit];
  if (code === "EACCES" || code === "EPERM") {
    return [
      `Setup was not allowed to save ${file}.`,
      "Another program may have it open, or antivirus may be blocking it.",
      quit,
    ];
  }
  return [`Setup could not save ${file} (${code}).`, "Check that you can write there, then run the setup again."];
}

// The AI clients whose config files the wizard knows how to find.
function detectClients(): ConfigCandidate[] {
  return clientConfigCandidates({
    platform: process.platform,
    homedir: homedir(),
    appData: process.env.APPDATA,
    localAppData: process.env.LOCALAPPDATA,
    cwd: process.cwd(),
  });
}

// Before 2.0 this server was called Omnicord: registered under "omnicord"
// and keeping its settings in ~/.omnicord. Finding that setup, the wizard
// offers one step that points every old entry it can edit at this version
// and then moves the settings folder. The folder only moves when no old
// entry is left that still runs the previous version, since that version
// reads it. Returns true when the upgrade ran and the wizard is done, false
// to carry on with the normal flow.
async function offerUpgrade(): Promise<boolean> {
  const legacyFiles = detectClients().filter((c) => {
    if (!c.exists) return false;
    try {
      return clientConfigState(readFileSync(c.path, "utf8")).hasLegacy;
    } catch {
      return false;
    }
  });
  const claudeJson = join(homedir(), ".claude.json");
  const codeScopes = existsSync(claudeJson)
    ? claudeCodeLegacyScopes(readFileSync(claudeJson, "utf8"))
    : [];
  const settingsToMove = usingLegacyHome();
  if (legacyFiles.length === 0 && codeScopes.length === 0 && !settingsToMove) return false;

  console.log(`  ${bold("Omnicord is now discord-mcp.")}`);
  if (legacyFiles.length > 0) {
    console.log("  The previous version is registered in:");
    for (const c of legacyFiles) console.log(`    ${c.label} ${dim(c.path)}`);
  }
  if (settingsToMove) console.log(`  Its settings are in ${legacyHome()}.`);

  if (legacyFiles.length === 0 && !settingsToMove) {
    // Only Claude Code's own config has it, which the wizard does not edit.
    printClaudeCodeSteps(codeScopes);
    return false;
  }

  const what = [
    legacyFiles.length > 0
      ? `switch ${legacyFiles.length === 1 ? "it" : "them"} to this version`
      : undefined,
    settingsToMove && codeScopes.length === 0
      ? `move the settings to ${defaultHome()}`
      : undefined,
  ].filter(Boolean);
  if (what.length === 0) {
    printClaudeCodeSteps(codeScopes);
    return false;
  }
  const go = await confirm(`\n  ${what.join(" and ").replace(/^./, (c) => c.toUpperCase())}?`, true);
  if (!go) {
    console.log(dim("  Nothing changed. The previous version keeps working as it is.\n"));
    return false;
  }

  let allSwitched = true;
  if (legacyFiles.length > 0) {
    setup.step = "register";
    const entryPath = durableEntryPath();
    if (!entryPath) return true;
    const entry = { command: "node", args: [entryPath] };
    for (const target of legacyFiles) {
      if (!(await writeClientEntry(target, entry))) allSwitched = false;
    }
  }

  if (settingsToMove) {
    if (!allSwitched || codeScopes.length > 0) {
      console.log(
        `\n  Your settings stay in ${legacyHome()} for now, since something there still runs the previous version.`
      );
      console.log(dim(`  Run ${COMMAND} init again once it is switched over to move them.`));
    } else {
      setup.step = "save";
      try {
        const move = moveLegacyHome(legacyHome(), defaultHome());
        console.log(`\n  ${green("Moved your settings")} to ${defaultHome()}`);
        if (move.renamedSettings.length > 0) {
          console.log(dim(`  Renamed ${move.renamedSettings.join(", ")} to the DISCORD_MCP_ names.`));
        }
      } catch (err) {
        console.log(yellow(`\n  Could not move the settings: ${(err as Error).message}`));
        console.log(dim(`  They keep working where they are, in ${legacyHome()}.`));
      }
    }
  }

  printClaudeCodeSteps(codeScopes);
  printRestartSteps();
  return true;
}

// Claude Code keeps its MCP servers in ~/.claude.json alongside live state,
// so the wizard prints the commands rather than editing that file. No token
// goes on the command line: the server reads it from its own .env.
function printClaudeCodeSteps(scopes: string[]): void {
  if (scopes.length === 0) return;
  console.log(`\n  ${bold("Claude Code")} still has the previous version registered. To switch it:`);
  for (const scope of scopes) {
    const flag = scope === "user" ? " -s user" : "";
    if (scope !== "user") console.log(dim(`  In ${scope}:`));
    console.log(`    ${cyan(`claude mcp remove omnicord${flag}`)}`);
    console.log(`    ${cyan(`claude mcp add ${CLIENT_KEY}${flag} -- npx -y ${PACKAGE_NAME}`)}`);
  }
}

// Where the .env and bots.json live, and what is already configured. Reads
// files only, no Discord calls, so detecting an existing setup never needs a
// token and the smoke test stays offline.
interface ExistingConfig {
  envPath: string;
  botsPath: string;
  envToken: string | undefined;
  bots: WizardBot[];
}

function readExistingConfig(): ExistingConfig {
  const envPath = envFilePath();
  const botsPath = botsFilePath();
  let envToken: string | undefined;
  if (existsSync(envPath)) {
    const m = readFileSync(envPath, "utf8").match(/^\s*DISCORD_TOKEN\s*=\s*(.+?)\s*$/m);
    const value = m ? m[1].trim() : "";
    envToken = value.length > 0 ? value : undefined;
  }
  const bots = existsSync(botsPath)
    ? parseBotsFile(readFileSync(botsPath, "utf8"))
    : [];
  return { envPath, botsPath, envToken, bots };
}

// One bot's setup: token (validated live), intents (rechecked until on), an
// optional short name, and the invite. Shared by every path.
interface CollectedBot {
  token: string;
  app: AppInfo;
  name: string;
  // The link that adds it to a server, as chosen in the invite step.
  invite: string;
}

async function setupBot(opts: {
  heading: string;
  askName: boolean;
  takenNames: string[];
}): Promise<CollectedBot> {
  console.log(bold(cyan(opts.heading)));
  console.log(`  If you do not have this bot yet: open ${underline(PORTAL)}`);
  console.log("  New Application, name it, open the Bot page, Reset Token, copy it.");
  console.log("  Turn on all three Privileged Gateway Intents, and under Installation");
  console.log("  choose Guild Install only (uncheck User Install).");
  console.log(`  These steps on video: ${underline(WALKTHROUGH_PORTAL_STEPS)}\n`);

  setup.step = "token";
  const firstBot = tokenStep.from === undefined;
  if (firstBot) tokenStep.from = performance.now();
  let token = "";
  let app: AppInfo | undefined;
  let sameTokenAgain = false;
  while (!app) {
    if (!sameTokenAgain) {
      const pasted = await askHidden("  Paste the bot token");
      token = cleanToken(pasted);
      if (!token) {
        note("token_empty");
        console.log(yellow(`  Nothing arrived. Paste the token with ${PASTE_KEY}, then press Enter.`));
        continue;
      }
      const shape = tokenShape(token);
      if (firstBot && shape !== "ctrl_v") tokenStep.tries += 1;
      if (token !== pasted) note("token_cleaned");
      const unsendable = UNSENDABLE[shape];
      if (unsendable) {
        note(unsendable.trouble);
        for (const line of unsendable.say) console.log(yellow(`  ${line}`));
        continue;
      }
      secrets.add(token);
    }
    sameTokenAgain = false;
    process.stdout.write("  Checking with Discord... ");
    const lookup = await fetchAppInfo(token);
    app = lookup.app;
    if (app) {
      if (firstBot) tokenStep.took = performance.now() - tokenStep.from!;
      console.log(`${green("ok.")} This is ${bold(app.botUsername)} (app: ${app.name}).`);
    } else if (lookup.status === 401) {
      console.log(red("rejected."));
      note(REJECTED[tokenShape(token)]);
      for (const line of rejectedTokenHint(tokenShape(token))) console.log(yellow(`  ${line}`));
    } else {
      // Not a verdict on the token, so the same one is checked again.
      console.log(red("could not check it."));
      note(answerTrouble(lookup.status));
      for (const line of discordTrouble(lookup.status)) console.log(yellow(`  ${line}`));
      await ask(`  Press Enter to try again ${dim("(or q to quit)")}: `);
      sameTokenAgain = true;
    }
  }

  setup.step = "intents";
  console.log(`\n  ${bold("Privileged gateway intents")}`);
  for (;;) {
    const fresh = await fetchAppInfo(token);
    if (fresh.status === 401) {
      console.log(yellow("  Token stopped working; was it reset? Start the wizard again."));
      throw new Cancelled();
    }
    if (!fresh.app) {
      note(answerTrouble(fresh.status));
      for (const line of discordTrouble(fresh.status)) console.log(yellow(`  ${line}`));
      await ask(`  Press Enter to try again ${dim("(or q to quit)")}: `);
      continue;
    }
    app = fresh.app;
    const i = app.intents;
    console.log(
      `  Server Members: ${i.members ? green("on") : red(bold("OFF"))}   ` +
        `Message Content: ${i.messageContent ? green("on") : red(bold("OFF"))}   ` +
        `Presence: ${i.presence ? green("on") : yellow("off (optional)")}`
    );
    if (i.members && i.messageContent) break;
    note("intents_off");
    console.log(
      yellow("  Missing intents break member search and message reading.") + " Open the"
    );
    console.log(
      `  Bot page at ${underline(PORTAL)}, toggle them on, save, then press Enter here.`
    );
    await ask(`  Press Enter to re-check ${dim("(or q to quit)")}: `);
  }

  let name = "";
  if (opts.askName) {
    setup.step = "name";
    const suggested = suggestBotName(app.botUsername, opts.takenNames);
    console.log("");
    const prompt = `  Short name to tell this bot apart ${dim(`[${suggested}]`)}: `;
    let answer = await ask(prompt);
    // A bot's name is shown in the chat, so a token pasted here by mistake
    // must not become one.
    while (answer.length > 50 && tokenShape(cleanToken(answer)) === "ok") {
      console.log(yellow("  That is a token, not a name. Type a short name, or press Enter to use the one shown."));
      answer = await ask(prompt);
    }
    name = answer ? uniqueBotName(answer, opts.takenNames) : suggested;
    console.log(`  Named ${bold(name)}.`);
  }

  setup.step = "invite";
  console.log(`\n  ${bold("Invite the bot to its server")}`);
  console.log("  How much should the bot be allowed to do?");
  INVITE_CHOICES.forEach((c, idx) =>
    console.log(`    ${bold(String(idx + 1))}. ${c.label}`)
  );
  let choice = INVITE_CHOICES[0];
  const pick = await ask(`  Choose 1-${INVITE_CHOICES.length} ${dim("[1]")}: `);
  const pickIndex = Number(pick);
  if (Number.isInteger(pickIndex) && pickIndex >= 1 && pickIndex <= INVITE_CHOICES.length) {
    choice = INVITE_CHOICES[pickIndex - 1];
  }
  const invite = inviteUrl(app.id, choice.permissions);
  console.log(
    `\n  Open this URL, pick the server, authorize:\n  ${underline(cyan(invite))}\n`
  );
  await ask(`  Press Enter once the bot is in the server ${dim("(or q to quit)")}: `);

  return { token, app, name, invite };
}

// Single-bot only: choose a default server so tools can omit the guild.
// The bot has to be in a server for anything to work, so when it is in none
// yet, the add link is shown again and the list read again once it is used.
async function pickDefaultServer(token: string, invite?: string): Promise<string> {
  setup.step = "server";
  const listGuilds = async () => {
    const guilds = await discordGet(token, "/users/@me/guilds");
    if (guilds.status !== 200) return { status: guilds.status, list: undefined };
    return { status: 200, list: Array.isArray(guilds.json) ? (guilds.json as Array<{ id: string; name: string }>) : [] };
  };
  let got = await listGuilds();
  let saidNone = false;
  while (got.list && got.list.length === 0 && invite) {
    if (!saidNone) note("no_servers");
    saidNone = true;
    console.log(yellow("\n  The bot is not in any server yet, so your AI has nowhere to use it."));
    console.log(`  Add it with this link (pick your server, then Authorize):\n  ${underline(cyan(invite))}`);
    const answer = await ask(`  Press Enter once it is in ${dim("(or s to skip for now)")}: `);
    if (answer.trim().toLowerCase() === "s") break;
    got = await listGuilds();
  }
  if (!got.list) {
    note("servers_unlisted");
    console.log(
      yellow(`  Could not list the bot's servers just now (HTTP ${got.status}); continuing without a default server.`)
    );
    return "";
  }
  const guildList = got.list;
  if (guildList.length === 0) {
    if (!saidNone) note("no_servers");
    console.log("  Continuing without a server for now. Once the bot is in one, your AI uses it.");
    return "";
  }
  if (guildList.length === 1) {
    console.log(`  The bot is in ${bold(guildList[0].name)}; that is its default server.`);
    return guildList[0].id;
  }
  console.log("  The bot can see these servers:");
  guildList.forEach((g, idx) => console.log(`    ${idx + 1}. ${g.name} (${g.id})`));
  for (;;) {
    const sel = await ask(
      `  Use which as the default server? 1-${guildList.length}, or 0 for none ${dim("[1]")}: `
    );
    const selIndex = sel === "" ? 1 : Number(sel);
    if (selIndex === 0) return "";
    if (Number.isInteger(selIndex) && selIndex >= 1 && selIndex <= guildList.length) {
      return guildList[selIndex - 1].id;
    }
    console.log(yellow(`  Type a number from 1 to ${guildList.length}, or 0 for none.`));
  }
}

// The entry file to register. Run through npx, the wizard is running out of
// npm's npx cache, which npm can clear at any time, so the package is copied
// somewhere permanent first (see install.ts). Returns undefined when that
// copy fails, after saying why: registering the cached path instead would
// only postpone the failure to some later day.
function durableEntryPath(): string | undefined {
  if (!inNpxCache(packageRoot)) return join(packageRoot, "dist", "index.js");
  const home = appHome();
  console.log(dim("\n  npx runs this from a cache folder that npm does not keep, so"));
  console.log(dim(`  it is being copied to ${join(home, "app", VERSION)} first.`));
  try {
    const copy = copyToStableHome(packageRoot, home, VERSION);
    console.log(dim(copy.copied ? "  Copied." : "  That version is already there; reusing it."));
    return copy.entry;
  } catch (err) {
    note("npx_copy_failed");
    const reason = err instanceof Error ? err.message : String(err);
    console.log(red(`  Could not copy it out of the npx cache: ${reason}`));
    console.log("  Nothing was registered, because the cached copy would stop working");
    console.log("  as soon as npm clears it. Install it permanently instead:");
    console.log(`  ${cyan(`npm install -g ${PACKAGE_NAME}`)}, then ${cyan(`${COMMAND} init`)} and choose to re-register.`);
    return undefined;
  }
}

function printSnippet(entry: { command: string; args: string[] }): void {
  console.log(JSON.stringify({ mcpServers: { [CLIENT_KEY]: entry } }, null, 2));
}

// Writes the discord-mcp entry into one client config file, backing the file
// up first and never touching invalid JSON. Any entry from before the rename
// in that file is removed in the same write, so the server never runs twice.
// When the file already has a different server under the discord-mcp key,
// it asks before replacing it. Returns false when nothing was written.
async function writeClientEntry(
  target: ConfigCandidate,
  entry: { command: string; args: string[] }
): Promise<boolean> {
  if (!setup.apps.includes(target.client)) setup.apps.push(target.client);
  const before = saving("client_config", () =>
    existsSync(target.path) ? whileHeld(() => readFileSync(target.path, "utf8")) : undefined
  );
  let state: ReturnType<typeof clientConfigState>;
  try {
    state = clientConfigState(before);
  } catch {
    note("config_invalid");
    console.log(yellow(`  ${target.path} is not valid JSON, so it was left untouched.`));
    console.log("  Add this to that file's mcpServers by hand:\n");
    printSnippet(entry);
    return false;
  }

  if (state.foreignEntry !== undefined) {
    console.log(`\n  A different Discord MCP is already set up in ${target.label} as "${CLIENT_KEY}":`);
    console.log(dim(`    ${JSON.stringify(state.foreignEntry).slice(0, 160)}`));
    console.log("  Two side by side give your AI duplicate tools to trip over, so we'd");
    console.log("  keep one. We're a little biased about which.");
    const replace = await confirm("  Replace it? Your current config is backed up first.", true);
    if (!replace) {
      console.log(dim(`  Left ${target.path} as it is. To add this server under another name,`));
      console.log(dim("  paste this into its mcpServers and rename the key:\n"));
      printSnippet(entry);
      return false;
    }
  }

  // The pre-2.0 home is about to move, so an entry that names it outright
  // would be left pointing at an empty folder.
  const movedHomes = [legacyHome()];
  const merged = mergeClientConfig(before, entry, { movedHomes });
  const carried = carriedSettings(before, movedHomes, entry);
  if (before !== undefined) {
    const backup = `${target.path}.bak-${CLIENT_KEY}-${Date.now()}`;
    saving("client_backup", () => whileHeld(() => copyFileSync(target.path, backup)));
    console.log(dim(`  Backed up the existing file to ${backup}`));
  }
  saving("client_config", () => {
    mkdirSync(dirname(target.path), { recursive: true });
    replaceFile(target.path, merged);
  });
  console.log(`  ${green(`Wrote ${CLIENT_KEY} into`)} ${target.path}`);
  if (state.hasLegacy) console.log(dim("  Removed the previous version's entry from that file."));
  if (carried.length > 0) console.log(dim(`  Kept what the entry already set: ${carried.join(", ")}.`));
  return true;
}

// Register the server in one client config, regardless of how many bots were
// set up. Returns false when nothing could be registered; the reason is
// already on screen by then.
async function registerClient(): Promise<boolean> {
  setup.step = "register";
  const entryPath = durableEntryPath();
  if (!entryPath) return false;

  const present = detectClients().filter(
    (c) => c.exists || c.appPresent || c.client === "claude-code"
  );

  console.log("\n  Where should the server be registered?");
  console.log(dim(`  This only writes a "${CLIENT_KEY}" entry; everything else in the file`));
  console.log(dim("  is left as-is, and the original is backed up first."));
  present.forEach((c, idx) =>
    console.log(
      `    ${bold(String(idx + 1))}. ${c.label}${c.exists ? "" : dim(" (config file will be created)")}\n       ${dim(c.path)}`
    )
  );
  console.log(
    `    ${bold(String(present.length + 1))}. Just print the config snippet (paste it yourself)`
  );

  const entry = { command: "node", args: [entryPath] };

  const detected = present.findIndex((c) => c.exists || c.appPresent);
  const defaultChoice = detected >= 0 ? detected + 1 : present.length + 1;
  if (detected >= 0) {
    console.log(
      dim("  If unsure, press Enter: the wizard found this client on your machine.")
    );
  }
  // A choice that is not on the list is asked again, not taken as "print
  // the snippet".
  let whereIndex = defaultChoice;
  for (;;) {
    const where = await ask(
      `  Choose 1-${present.length + 1} ${dim(`[${defaultChoice}]`)}: `
    );
    whereIndex = where === "" ? defaultChoice : Number(where);
    if (Number.isInteger(whereIndex) && whereIndex >= 1 && whereIndex <= present.length + 1) break;
    console.log(yellow(`  Type a number from 1 to ${present.length + 1}, or press Enter for ${defaultChoice}.`));
  }

  if (Number.isInteger(whereIndex) && whereIndex >= 1 && whereIndex <= present.length) {
    // When the file cannot be written, a snippet to paste is already on
    // screen, which still finishes the setup.
    await writeClientEntry(present[whereIndex - 1], entry);
  } else {
    setup.apps.push("snippet");
    console.log("\n  Add this to your client's MCP config:\n");
    printSnippet(entry);
  }
  return true;
}

function printRestartSteps(): void {
  setup.outcome = "completed";
  console.log(`\n${bold("Two steps left:")}`);
  console.log(`  1. ${bold("Fully restart your AI client")}: quit it from the system tray,`);
  console.log("     not just the window. New tools only load on a full restart.");
  console.log(`  2. In a fresh chat, ask: ${cyan('"run a setup check on my Discord bot"')}`);
  if (usageSwitch().on) {
    console.log(dim("\n  Anonymous usage stats are on; DISCORD_MCP_TELEMETRY=off turns them off."));
  }
  console.log("");
}

// `update`: no questions. Every app config this can find that registers
// this server is brought to this version: an entry running an installed
// copy is pointed at this one (copied out of npx's cache first, as setup
// does), keeping its settings. Entries that update another way are named
// with what to do. Bots and settings are not touched. Exits 1 when nothing
// registered was found or a file could not be written.
export async function runUpdate(): Promise<void> {
  setup.flow = "update";
  setup.step = "register";
  console.log("");
  console.log(`  ${bold(cyan("Discord MCP"))} ${dim(`update to ${VERSION}`)}`);
  console.log(`  ${dim(rule())}`);

  try {
    // Where it is registered: the configs setup knows, and the .mcp.json of
    // each project Claude Code knows.
    const files = detectClients().filter((c) => c.exists);
    const claudeJson = join(homedir(), ".claude.json");
    const code = claudeCodeConfig(
      existsSync(claudeJson) ? whileHeld(() => readFileSync(claudeJson, "utf8")) : undefined
    );
    for (const folder of code.projects) {
      const path = join(folder, ".mcp.json");
      if (existsSync(path) && !files.some((f) => sameFile(f.path, path))) {
        files.push({ client: "claude-code", label: `Claude Code (${folder})`, path, exists: true, appPresent: true });
      }
    }

    const toPoint: Array<{ target: ConfigCandidate; entry: unknown; script: string }> = [];
    const lines: string[] = [];
    const restart = new Set<string>();
    let found = 0;
    const appName = (label: string) => label.replace(/ \(.*\)$/, "");
    const say = (label: string, run: EntryRun, where: string): void => {
      if (run.kind === "npx") {
        lines.push(`${label} starts it through npx, which gets ${VERSION} by itself when the app restarts.`);
        restart.add(appName(label));
      } else if (run.kind === "pinned") {
        lines.push(`${label} is set to version ${plainText(run.version, 40)} in ${where}. Change that to update it.`);
      } else if (run.kind === "docker") {
        lines.push(`${label} runs the Docker image, which updates when you pull the new image.`);
      } else if (run.kind === "source") {
        lines.push(`${label} runs a source checkout (${run.script}). Update it with git pull, then npm run build.`);
      } else if (run.kind === "other") {
        lines.push(`${label} has a discord-mcp entry this cannot read in ${where}; it was left as it is.`);
      }
    };

    for (const target of files) {
      const text = saving("client_config", () => whileHeld(() => readFileSync(target.path, "utf8")));
      let state: ReturnType<typeof registeredEntry>;
      try {
        state = registeredEntry(text, join(packageRoot, "dist", "index.js"));
      } catch {
        // Not JSON, or not an object. Only worth saying when it seems to
        // register this server.
        if (/discord-mcp|omnicord/i.test(text)) {
          note("config_invalid");
          lines.push(`${target.path} is not valid JSON, so it was left as it is.`);
        }
        continue;
      }
      if (state.legacy && state.entry === undefined) {
        found += 1;
        lines.push(
          `${target.label} still has it under its old name, Omnicord. Run ${cyan(`npx -y ${PACKAGE_NAME}@latest init`)} once to move it over.`
        );
        continue;
      }
      if (state.entry === undefined) continue;
      found += 1;
      const run = entryRun(state.entry);
      if (run.kind === "copy") toPoint.push({ target, entry: state.entry, script: run.script });
      else if (run.kind === "source" && sameFile(run.script, join(packageRoot, "dist", "index.js"))) {
        lines.push(`${target.label} already runs ${VERSION}.`);
      } else say(target.label, run, target.path);
    }

    // Claude Code's own config is only read: it keeps live state there.
    const codeSteps: string[] = [];
    for (const { scope, entry } of code.entries) {
      found += 1;
      const label = scope === "user" ? "Claude Code (all projects)" : `Claude Code (${scope})`;
      const run = entryRun(entry);
      if (run.kind === "copy") codeSteps.push(scope);
      else say(label, run, claudeJson);
    }

    let entryPath: string | undefined;
    if (toPoint.length > 0 || codeSteps.length > 0) {
      entryPath = durableEntryPath();
      if (!entryPath) {
        setup.outcome = "failed";
        setup.error = "files";
        setup.code = "other";
        setup.file = "other";
        process.exitCode = 1;
        return;
      }
    }

    for (const { target, entry, script } of toPoint) {
      if (sameFile(script, entryPath!)) {
        lines.push(`${target.label} already runs ${VERSION}.`);
        continue;
      }
      console.log("");
      if (await writeClientEntry(target, pointedAt(entry, script, entryPath!))) restart.add(appName(target.label));
    }

    for (const scope of codeSteps) {
      const entry = code.entries.find((e) => e.scope === scope)!.entry;
      const run = entryRun(entry) as { kind: "copy"; script: string };
      if (sameFile(run.script, entryPath!)) {
        lines.push(`Claude Code (${scope === "user" ? "all projects" : scope}) already runs ${VERSION}.`);
        continue;
      }
      const flag = scope === "user" ? " -s user" : "";
      const env = (entry as { env?: unknown }).env;
      const names = env && typeof env === "object" && !Array.isArray(env) ? Object.keys(env as Record<string, unknown>) : [];
      lines.push(
        `Claude Code keeps its own list${scope === "user" ? "" : ` for ${scope}`}, which this does not edit. To switch it, run` +
          `${scope === "user" ? "" : " in that folder"}:\n    ${cyan(`claude mcp remove ${CLIENT_KEY}${flag}`)}\n    ` +
          cyan(`claude mcp add ${CLIENT_KEY}${flag} -- node "${entryPath}"`) +
          (names.length > 0 ? `\n  and add its settings again with -e (${names.join(", ")}).` : "")
      );
      restart.add("Claude Code");
    }

    if (found === 0) {
      setup.outcome = "unfinished";
      console.log(`\n  discord-mcp is not registered in any app this can find.`);
      console.log(`  To set it up: ${cyan(`npx -y ${PACKAGE_NAME}@latest init`)}`);
      console.log(dim(`  Installed as the Claude Desktop extension? Download the new bundle and open it:`));
      console.log(dim(`  ${BUNDLE_URL}\n`));
      process.exitCode = 1;
      return;
    }

    if (lines.length > 0) console.log("");
    for (const line of lines) console.log(`  ${line}`);
    setup.outcome = "completed";
    console.log("");
    if (restart.size > 0) {
      console.log(`  ${bold(green(`Restart ${[...restart].join(", ")} fully`))} to start using ${VERSION}.`);
      console.log(dim("  Quit from the system tray or menu bar, not just the window."));
    }
    console.log(dim("  Bots and settings were not changed.\n"));
  } catch (err) {
    setup.outcome = "failed";
    setup.error = failureKind(err, nodeMajor());
    setup.code = failureCode(err, SETUP_CODES);
    if (setup.error === "files") setup.file = savedFileOf(err);
    explainFailure(err, setup.error);
    process.exitCode = 1;
  } finally {
    await sendReportOnce();
  }
}

// A single bot supersedes any prior bots.json, so remove it: the one .env
// token must not merge with stale multi-bot entries.
function writeEnvSingle(
  cfg: ExistingConfig,
  token: string,
  defaultGuild: string
): void {
  saving("home_folder", () => mkdirSync(dirname(cfg.envPath), { recursive: true }));
  const before = saving("env", () =>
    existsSync(cfg.envPath) ? whileHeld(() => readFileSync(cfg.envPath, "utf8")) : ""
  );
  let text = envUpsert(before, "DISCORD_TOKEN", token);
  if (defaultGuild) {
    text = envUpsert(text, "DISCORD_MCP_GUILD", defaultGuild);
    // The pre-2.0 name would only linger as a stale duplicate.
    text = envRemoveKey(text, "OMNICORD_GUILD");
  }
  saving("env", () => writePrivateFile(cfg.envPath, text));
  console.log(`  ${green("Token saved")} to ${cfg.envPath}`);
  console.log(
    `  ${dim(
      IS_INSTALLED
        ? "(stays on this machine; survives npm cache cleans and upgrades)"
        : "(gitignored, stays on this machine)"
    )}`
  );
  if (existsSync(cfg.botsPath)) {
    saving("bots", () => removeFile(cfg.botsPath));
    console.log(dim("  Removed the previous bots.json (reconfigured to a single bot)."));
  }
}

// Multiple bots go to bots.json. A leftover single-bot token in .env is cleared
// so it does not load as an extra bot.
function writeBotsMulti(cfg: ExistingConfig, bots: WizardBot[]): void {
  saving("home_folder", () => mkdirSync(dirname(cfg.botsPath), { recursive: true }));
  saving("bots", () => writePrivateFile(cfg.botsPath, serializeBotsFile(bots)));
  console.log(`  ${green("Bots saved")} to ${cfg.botsPath}`);
  console.log(
    `  ${dim(
      IS_INSTALLED
        ? "(stays on this machine; survives npm cache cleans and upgrades)"
        : "(gitignored, stays on this machine)"
    )}`
  );
  if (existsSync(cfg.envPath)) {
    const before = saving("env", () => whileHeld(() => readFileSync(cfg.envPath, "utf8")));
    if (/^\s*DISCORD_TOKEN\s*=\s*\S/m.test(before)) {
      const after = envRemoveKey(before, "DISCORD_TOKEN");
      saving("env", () => (after.trim().length === 0 ? removeFile(cfg.envPath) : writePrivateFile(cfg.envPath, after)));
      console.log(dim("  Cleared the previous single-bot token from .env."));
    }
  }
}

function printBotList(bots: WizardBot[]): void {
  for (const b of bots) {
    console.log(`    ${bold(b.name)}${b.default ? dim(" (default)") : ""}`);
  }
  console.log(dim("  Each server is routed to the bot that is in it."));
}

// First-time setup, or a from-scratch reconfigure. Asks how many bots and
// branches: one bot to .env (unchanged), several to bots.json.
async function runFreshSetup(cfg: ExistingConfig): Promise<void> {
  console.log(bold(cyan("How many bots do you want to set up?")));
  console.log(dim("  Most people starting out use 1. If you run several servers each with"));
  console.log(dim("  their own bot, set them all up now; you can always add more later."));
  const answer = await ask(`  How many? ${dim("[1]")}: `);
  const parsed = answer === "" ? 1 : Number(answer);
  const count = Number.isInteger(parsed) && parsed >= 1 && parsed <= 25 ? parsed : 1;

  if (count === 1) {
    console.log("");
    const bot = await setupBot({ heading: "Set up your bot", askName: false, takenNames: [] });
    console.log("");
    const defaultGuild = await pickDefaultServer(bot.token, bot.invite);
    setup.step = "save";
    console.log(`\n${bold(cyan("Save configuration"))}`);
    writeEnvSingle(cfg, bot.token, defaultGuild);
    const registered = await registerClient();
    console.log(`\n${bold(green(registered ? "Setup complete." : "Bot saved."))}`);
    console.log(`  Bot: ${bold(bot.app.botUsername)} (app: ${bot.app.name})`);
    console.log(
      defaultGuild
        ? `  Default server: ${defaultGuild}`
        : "  Default server: none yet. Once the bot is in a server your AI uses it; with several, it asks which (running this setup again sets a default)."
    );
    if (registered) printRestartSteps();
    return;
  }

  const bots: WizardBot[] = [];
  for (let i = 0; i < count; i += 1) {
    console.log("");
    const bot = await setupBot({
      heading: `Bot ${i + 1} of ${count}`,
      askName: true,
      takenNames: bots.map((b) => b.name),
    });
    bots.push({ name: bot.name, token: bot.token, default: i === 0 });
  }
  setup.step = "save";
  console.log(`\n${bold(cyan("Save configuration"))}`);
  writeBotsMulti(cfg, bots);
  const registered = await registerClient();
  console.log(`\n${bold(green(registered ? "Setup complete." : "Bots saved."))}`);
  console.log(`  ${bots.length} bots configured:`);
  printBotList(parseBotsFile(serializeBotsFile(bots)));
  if (registered) printRestartSteps();
}

// Add one bot to an existing setup. The client is already registered, so this
// only collects the bot and writes bots.json, folding a bare .env bot in first
// (named) so every bot lives in one place.
async function runAddBot(cfg: ExistingConfig): Promise<void> {
  const taken = cfg.bots.map((b) => b.name).filter(Boolean);
  console.log("");
  const bot = await setupBot({ heading: "Add a bot", askName: true, takenNames: taken });

  setup.step = "save";
  console.log(`\n${bold(cyan("Save configuration"))}`);
  saving("home_folder", () => mkdirSync(dirname(cfg.botsPath), { recursive: true }));
  let content = saving("bots", () =>
    existsSync(cfg.botsPath) ? whileHeld(() => readFileSync(cfg.botsPath, "utf8")) : undefined
  );

  if (cfg.bots.length === 0 && cfg.envToken) {
    let existingName = "main";
    secrets.add(cfg.envToken);
    // Only for its name, so no answer just keeps "main".
    const info = await fetchAppInfo(cfg.envToken).catch(() => ({ app: undefined }));
    if (info.app) existingName = suggestBotName(info.app.botUsername, [bot.name]);
    content = addBotToBotsFile(content, { name: existingName, token: cfg.envToken });
    console.log(dim(`  Kept your existing bot as ${bold(existingName)} (default).`));
  }

  content = addBotToBotsFile(content, { name: bot.name, token: bot.token });
  const saved = content;
  saving("bots", () => writePrivateFile(cfg.botsPath, saved));
  console.log(`  ${green("Bots saved")} to ${cfg.botsPath}`);

  setup.outcome = "completed";
  console.log(`\n${bold(green("Bot added."))}`);
  const finalBots = parseBotsFile(content);
  console.log(`  ${finalBots.length} bots configured:`);
  printBotList(finalBots);
  console.log(
    `\n  ${bold("Fully restart your AI client")} for the new bot to take effect.`
  );
  console.log("");
}
