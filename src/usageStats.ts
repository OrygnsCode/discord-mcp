import { accessSync, constants, existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { IS_INSTALLED, dataDir } from "./home.js";
import { setting, settingSource } from "./settings.js";
import { packagedAs } from "./packaging.js";

// Usage stats: what this install counts, while it runs, for the daily
// report (usageReport.ts sends it). Kept free of anything Discord so the
// REST client and the safety gate can feed it without import cycles.
//
// Nothing here is a name, an id, or text from Discord. A tool call is
// counted under the tool's own name, an error under a fixed class, a
// confirmation under preview, confirmed, or declined. Counts are kept per
// UTC day in one small file per process, which the report adds up once the
// day is over.

type Env = Record<string, string | undefined>;

export interface UsageSwitch {
  on: boolean;
  // Why it is off, for the setup check: which setting or circumstance.
  why?: string;
}

const ON_WORDS = ["on", "true", "1", "yes"];

// Set by CI systems. A test run is never real use.
export const CI_VARIABLES = ["CI", "CONTINUOUS_INTEGRATION", "GITHUB_ACTIONS", "GITLAB_CI", "BUILDKITE", "CIRCLECI", "TF_BUILD", "JENKINS_URL", "TEAMCITY_VERSION", "BITBUCKET_BUILD_NUMBER", "CODEBUILD_BUILD_ID"];

function truthy(value: string | undefined): boolean {
  if (value === undefined) return false;
  const v = value.trim().toLowerCase();
  return v !== "" && v !== "0" && v !== "false" && v !== "no" && v !== "off";
}

// Whether usage stats are sent, and if not, why. DISCORD_MCP_TELEMETRY set
// to anything but on (off, false, disabled, ...) turns them off, so a word
// meant as off never leaves them on. DO_NOT_TRACK and CI always win. A
// source checkout is development, so it sends nothing unless told to.
export function usageSwitch(env: Env = process.env, installed: boolean = IS_INSTALLED || packagedAs(env) !== undefined): UsageSwitch {
  if (truthy(env.DO_NOT_TRACK)) return { on: false, why: "DO_NOT_TRACK is set" };
  const ci = CI_VARIABLES.find((name) => truthy(env[name]));
  if (ci) return { on: false, why: "running in CI" };
  const value = setting("TELEMETRY", env);
  if (value !== undefined) {
    if (ON_WORDS.includes(value.toLowerCase())) return { on: true };
    // The Claude Desktop bundle sets it from a checkbox in its settings.
    return { on: false, why: packagedAs(env) === "mcpb" ? "turned off in the extension's settings" : `${settingSource("TELEMETRY", env)}=${value}` };
  }
  if (!installed) return { on: false, why: "running from a source checkout" };
  return { on: true };
}

// The settings line for run_setup_check: plain, one line, either way. In
// the Claude Desktop bundle the switch is a checkbox, not a variable.
export function usageLine(sw: UsageSwitch = usageSwitch(), env: Env = process.env): string {
  if (!sw.on) return `Usage stats: off (${sw.why}).`;
  return packagedAs(env) === "mcpb"
    ? "Usage stats: on. To turn them off, untick Usage stats in this extension's settings."
    : `Usage stats: on. To turn them off, set ${settingSource("TELEMETRY", env)}=off.`;
}

// --- what is counted ---

export const ERROR_CLASSES = [
  "permission",
  "hierarchy",
  "intents",
  "rate_limited",
  "not_found",
  "ambiguous",
  "validation",
  "server_limit",
  "file",
  "confirm",
  "no_token",
  "network",
  "discord_error",
  // Since 2.3.0: errors that carry their kind (error_kind in the result).
  "no_server",
  "community_required",
  "blueprint_invalid",
  "discord_5xx",
  "timeout",
  "internal",
  "other",
] as const;
export type ErrorClass = (typeof ERROR_CLASSES)[number];
// What became of changes that need confirming.
export const GATE_EVENTS = [
  "preview",
  // However it was said.
  "confirmed",
  "declined",
  // A confirm_token that came back after its time ran out.
  "expired",
  // Confirmed by the token alone, where the app shows no dialog.
  "token_yes",
  // A dialog in the app, and how it came back: agreed to, turned down, closed
  // without an answer, sent without its tick, or closed by the app before
  // anyone could read it. Unanswered is counted as it opens and taken back
  // when an answer comes, since a call that is cancelled, or an app that
  // sends nothing back, need not reach the gate again.
  "box",
  "box_yes",
  "box_no",
  "box_closed",
  "box_unticked",
  "box_app",
  "box_unanswered",
] as const;
export type GateEvent = (typeof GATE_EVENTS)[number];

export interface DayTally {
  tools: Record<string, number>;
  // Calls that failed, per tool. Absent in files from before 2.2.0.
  failed?: Record<string, number>;
  gate: Partial<Record<GateEvent, number>>;
  errors: Partial<Record<ErrorClass, number>>;
  // For failed calls no class fits, per tool, Discord's error number:
  // "<tool>|<number>", "<tool>|http_<status>", or "<tool>|none". A number,
  // never the message. Absent in files from before 2.3.0.
  codes?: Record<string, number>;
  apps: string[];
  // The names of apps not on the list (see otherAppName). Since 2.3.0.
  others?: string[];
}

// How many tool and number pairs a day keeps.
export const MAX_CODES = 30;

// The number Discord gave for a failure: its JSON error code, else the HTTP
// status, else none.
export function errorNumber(data: unknown): string {
  const e = (data as { discord_error?: { code?: unknown; status?: unknown } } | null)?.discord_error;
  const code = e?.code;
  if (typeof code === "number" && Number.isInteger(code) && code > 0 && code < 1_000_000) return String(code);
  const status = e?.status;
  if (typeof status === "number" && Number.isInteger(status) && status >= 100 && status <= 599) return `http_${status}`;
  return "none";
}

// A failed result, sorted into a class by what it says. Only the class is
// kept, never the text. The order matters: the first that fits wins, so the
// narrow classes come before the broad words ("permission", "match") that
// their messages also contain.
export function errorClass(summary: string, data: unknown): ErrorClass {
  const d = (data ?? {}) as { rate_limited?: unknown; candidates?: unknown; error_kind?: unknown; discord_error?: { code?: unknown; status?: unknown } };
  // A result that says its own kind is taken at its word.
  if (typeof d.error_kind === "string" && d.error_kind !== "other" && (ERROR_CLASSES as readonly string[]).includes(d.error_kind)) {
    return d.error_kind as ErrorClass;
  }
  if (d.rate_limited === true || /rate.?limit|Discord is holding further|changed too many times/i.test(summary)) return "rate_limited";
  if (/No Discord bot token|rejected the bot token/i.test(summary)) return "no_token";
  if (/\bintents?\b/i.test(summary)) return "intents";
  if (/confirm_token|That confirmation|confirmation dialog|Plans expire|Plan \S+ (?:has already been executed|is already being executed|was made for)|The server changed since plan/i.test(summary)) return "confirm";
  if (/managed by an integration|integration-managed|belongs to an integration|bot's highest role|not below the bot|owner cannot be|does not let an owner|administrator be timed out|move a role above|'s role ".*" is not above "|'s own role, so .* cannot manage it|can place a role only below its own role|owns this server, and Discord lets no one else/i.test(summary)) return "hierarchy";
  // "Fetch" with a capital: the image fetcher's own words, not the
  // network-level "fetch failed" further down.
  if (/Only http and https URLs|URLs with a user name|Unsupported \w+ type|the limit here is|larger than the limit here|^The \w+ is empty|Could not fetch|Refused to fetch|link answered|refused the upload as too large|files folder|Files on this computer|made smaller|make smaller|could not be read as an? (?:png|jpeg)/i.test(summary) || /Fetch(?:ing)? .*(?:failed|redirected|took longer)/.test(summary)) return "file";
  if (/boost level|which this server does not have|This server cannot have|at most \d+|Maximum number of|subscription limit/i.test(summary)) return "server_limit";
  if (/Could not reach Discord|\bnetwork\b|ECONN|ETIMEDOUT|fetch failed/.test(summary)) return "network";
  if (/^(?:Pass|Give|Provide) |has no parameter named|does not read|Input validation|Invalid arguments|has no dry run|expected .* received|Unknown permission|is not an? (?:hex color|date|valid|template link|invite link)|Could not parse|cannot be combined|is in the past|only appl(?:y|ies) to|only means something|needs? (?:a |an )?\w+(?:_\w+)?\.$|Nothing to change|Discord does not allow|already exists|@everyone is held by every member|Only the permissions of @everyone|needs change_id/i.test(summary)) return "validation";
  if (/Missing (?:Access|Permissions)|refused access|permission|not allowed to|cannot (?:manage|edit|assign|kick|ban)/i.test(summary)) return "permission";
  if (/Multiple \w+ match|More than one|matches more than one|Several \w+ match|^\d+ \w+ match /i.test(summary) || (/No single/.test(summary) && Array.isArray(d.candidates) && d.candidates.length > 1)) return "ambiguous";
  if (/No (?:single |configured )?\w*.{0,40}match|not found|Unknown \w+|does not exist|no longer exists|is not one of the servers|^There is no|^No (?:layout|template|staged plan|change|integration|subscription|scheduled message|bot) |is not banned|has no poll|Could not load member|disappeared mid-call|in this server has the ID|already been undone|Nothing is left to undo|(?:is|are) not among the items/i.test(summary)) return "not_found";
  // Refusals written as sentences, sorted by what they say.
  if (/bug worth reporting|^Internal error/.test(summary)) return "internal";
  if (/did not answer .* within \d+ seconds/.test(summary)) return "timeout";
  if (/\bnot allowed\.$|only allows editing your own|owned by another application|require Administrator|may act only in the servers in|has no role in this server|direct messages closed|^Only the poll's creator/.test(summary)) return "permission";
  if (/already sent or cancelled|could not be read|has no public preview|has since been deleted|^Could not load the|did not pick out one/.test(summary)) return "not_found";
  if (/pictures? could not be used/.test(summary)) return "file";
  if (/can only be \w+ when|ha(?:s|ve) no topic|a file shows only where|gives people already on the server powers|is always public|rules need (?:keywords|presets)|use Discord's own word lists|carry a keyword list|needs a user ID|needs a channel to look under|has nothing in it|grants nothing|belong to one server|is the same in every server|is a thread in a text channel|have no private threads|^Clone categories with|mark a file as a spoiler|characters of text, and Discord allows|^Only (?:a|an) \w+ event can be|is a system notice|crossposted from an announcement|sent as a Components V2 layout|arrive over the default bot's connection|Nothing was revoked\. To revoke it|^Enabling Community needs|is already running, so this call changed nothing/.test(summary)) return "validation";
  if (/^The forward failed|^Build halted at step|did not confirm that/.test(summary)) return "discord_error";
  const code = typeof d.discord_error?.code === "number" ? d.discord_error.code : undefined;
  const status = typeof d.discord_error?.status === "number" ? d.discord_error.status : undefined;
  if (status === 401) return "no_token";
  if (status !== undefined && status >= 500) return "discord_5xx";
  if (code !== undefined) {
    if (code >= 10000 && code < 11000) return "not_found";
    if (code >= 30000 && code < 31000) return "server_limit";
    if (code === 50013 || code === 50001 || code === 60003 || code === 160005) return "permission";
    if (code === 50035 || code === 50006 || code === 50109 || code === 50024 || code === 50034 || code === 160004) return "validation";
    if (code === 40007 || code === 40032) return "not_found";
  }
  if (/Discord API error|Discord refused to delete|then Discord refused/.test(summary)) return "discord_error";
  return "other";
}

// The AI app, from the name it gives when it connects, as one of a fixed
// list. Order matters: Claude Code before Claude, and so on. Claude
// Desktop 5 connects to an extension as "local-agent-mode-<the server's
// name>", so that prefix comes first: what follows it is
// our own name, which could hold any word.
const APPS: ReadonlyArray<readonly [RegExp, string]> = [
  [/^local-agent-mode-|^custom3p-/i, "claude-desktop"],
  [/claude[-_ ]?code/i, "claude-code"],
  [/claude/i, "claude-desktop"],
  [/cursor/i, "cursor"],
  [/visual studio code|vscode|vs code/i, "vscode"],
  [/windsurf|codeium/i, "windsurf"],
  [/^roo|roo[-_ ]?code/i, "roo-code"],
  [/cline/i, "cline"],
  [/codex/i, "codex"],
  [/^zed/i, "zed"],
  [/goose/i, "goose"],
  [/continue/i, "continue"],
  [/lm[-_ ]?studio/i, "lm-studio"],
  [/gemini/i, "gemini-cli"],
  [/kiro/i, "kiro"],
  [/chatgpt|openai/i, "chatgpt"],
  [/jetbrains|intellij|pycharm|webstorm/i, "jetbrains"],
  [/opencode/i, "opencode"],
  [/warp/i, "warp"],
  [/librechat/i, "librechat"],
];

export function appName(clientName: string | undefined): string {
  if (!clientName || !clientName.trim()) return "unknown";
  for (const [pattern, name] of APPS) if (pattern.test(clientName)) return name;
  return "other";
}

// For an app not on the list, the name it gives itself, so the list can
// grow: lowercase letters, digits and dashes, at most 32 characters. A word
// with a long run of digits (an ID, a number) is left out, and a name with
// an @ in it is not kept at all.
export function otherAppName(clientName: string | undefined): string | undefined {
  if (!clientName || clientName.includes("@")) return undefined;
  const words = clientName
    .normalize("NFKD")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => w !== "" && !/\d{5,}/.test(w));
  const name = words.join("-").slice(0, 32).replace(/-+$/, "");
  return /^[a-z][a-z0-9-]{1,31}$/.test(name) ? name : undefined;
}

// How many such names a day keeps.
export const MAX_OTHER_APPS = 3;

// --- the running tally ---

export function utcDay(at: Date = new Date()): string {
  return at.toISOString().slice(0, 10);
}

interface Running {
  day: string;
  tally: DayTally;
  dirty: boolean;
  file: string;
}

let running: Running | undefined;
let counting = false;
let reachedDay: string | undefined;
let currentApp = "unknown";
let currentOther: string | undefined;
let onActive: (() => void) | undefined;
const fileTag = `${process.pid}-${randomBytes(3).toString("hex")}`;

// Where the counts and the report's state live: the data folder, so they
// survive upgrades. Where that cannot be written (a container run without a
// volume, where the image's own folder belongs to root), the system's temp
// folder instead; those installs are labelled as containers anyway.
let resolvedDir: string | undefined;

export function usageDir(): string {
  if (resolvedDir) return resolvedDir;
  const primary = join(dataDir(), "usage-stats");
  try {
    mkdirSync(primary, { recursive: true });
    accessSync(primary, constants.W_OK);
    resolvedDir = primary;
  } catch {
    resolvedDir = join(tmpdir(), "discord-mcp-usage-stats");
  }
  return resolvedDir;
}

function emptyTally(): DayTally {
  return { tools: {}, failed: {}, gate: {}, errors: {}, apps: [] };
}

function today(): Running {
  const day = utcDay();
  if (!running || running.day !== day) {
    // The day turned: what is left of the old one is written before moving on.
    if (running?.dirty) flush();
    running = { day, tally: emptyTally(), dirty: false, file: join(usageDir(), `day-${day}-${fileTag}.json`) };
  }
  return running;
}

// Writes this process's count for the day, whole, under a temporary name
// renamed into place, so the report never reads half a file.
export function flush(): void {
  if (!running || !running.dirty) return;
  try {
    mkdirSync(usageDir(), { recursive: true });
    const temp = `${running.file}.tmp`;
    writeFileSync(temp, JSON.stringify(running.tally));
    renameSync(temp, running.file);
    running.dirty = false;
  } catch {
    // A folder that cannot be written just means nothing is counted.
  }
}

// Written at once, every time: an app closing the server kills it outright
// (on Windows nothing runs at exit), and a file of a few hundred bytes
// costs nothing next to the call that changed it.
function changed(r: Running): void {
  r.dirty = true;
  flush();
}

// Turns counting on for this process. Only an install that has a bot token
// counts: a directory scanner starting the server with no token is not use.
export function startCounting(opts: { hasBot: boolean; onActiveDay: () => void }): void {
  if (!usageSwitch().on || !opts.hasBot) return;
  counting = true;
  onActive = opts.onActiveDay;
  pruneOldFiles();
  process.once("exit", flush);
}

export function countingEnabled(): boolean {
  return counting;
}

export function noteClient(clientName: string | undefined): void {
  const name = appName(clientName);
  if (name !== "unknown") currentApp = name;
  if (name === "other") currentOther = otherAppName(clientName);
  else if (name !== "unknown") currentOther = undefined;
}

export function currentAppName(): string {
  return currentApp;
}

// A request to Discord that succeeded: this install is really in use today.
export function noteDiscordReached(): void {
  reachedDay = utcDay();
}

export function noteGate(...events: GateEvent[]): void {
  if (!counting) return;
  const r = today();
  for (const event of events) r.tally.gate[event] = (r.tally.gate[event] ?? 0) + 1;
  changed(r);
}

// Takes back one counted at that time. Past midnight that day's count is
// closed, and it stays.
export function takeBackGate(event: GateEvent, countedAt: number): void {
  if (!counting || utcDay(new Date(countedAt)) !== utcDay()) return;
  const r = today();
  const left = (r.tally.gate[event] ?? 0) - 1;
  if (left > 0) r.tally.gate[event] = left;
  else delete r.tally.gate[event];
  changed(r);
}

// One tool call and how it ended. A call that succeeded on a day Discord
// was reached makes the day active, which is when the report goes out.
export function noteToolCall(tool: string, failed: { summary: string; data: unknown } | undefined): void {
  if (!counting) return;
  const r = today();
  r.tally.tools[tool] = (r.tally.tools[tool] ?? 0) + 1;
  if (!r.tally.apps.includes(currentApp)) r.tally.apps.push(currentApp);
  if (currentApp === "other" && currentOther) {
    const others = (r.tally.others ??= []);
    if (!others.includes(currentOther) && others.length < MAX_OTHER_APPS) others.push(currentOther);
  }
  if (failed) {
    const cls = errorClass(failed.summary, failed.data);
    r.tally.errors[cls] = (r.tally.errors[cls] ?? 0) + 1;
    r.tally.failed ??= {};
    r.tally.failed[tool] = (r.tally.failed[tool] ?? 0) + 1;
    if (cls === "other" || cls === "discord_error") {
      const key = `${tool}|${errorNumber(failed.data)}`;
      const codes = (r.tally.codes ??= {});
      if (key in codes || Object.keys(codes).length < MAX_CODES) codes[key] = (codes[key] ?? 0) + 1;
    }
  }
  changed(r);
  if (!failed && reachedDay === r.day && onActive) {
    const go = onActive;
    setImmediate(go);
  }
}

// Day files from more than a week ago are never sent; they go.
const KEEP_DAYS = 8;

function pruneOldFiles(): void {
  try {
    const dir = usageDir();
    if (!existsSync(dir)) return;
    const cutoff = utcDay(new Date(Date.now() - KEEP_DAYS * 86_400_000));
    for (const name of readdirSync(dir)) {
      const m = name.match(/^day-(\d{4}-\d{2}-\d{2})-/);
      if (m && m[1] < cutoff) rmSync(join(dir, name), { force: true });
      // A temporary file left by a process that died mid-write.
      if (name.endsWith(".tmp") && Date.now() - statSync(join(dir, name)).mtimeMs > 3_600_000) rmSync(join(dir, name), { force: true });
    }
  } catch {
    // Nothing to prune is fine.
  }
}

// For tests: the state of this process's counting, and a way to reset it.
export const __testing = {
  reset(): void {
    resolvedDir = undefined;
    running = undefined;
    counting = false;
    reachedDay = undefined;
    currentApp = "unknown";
    currentOther = undefined;
    onActive = undefined;
  },
  running: () => running,
  fileTag,
};
