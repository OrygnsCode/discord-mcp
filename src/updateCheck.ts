import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PACKAGE_NAME } from "./identity.js";
import { setting } from "./settings.js";
import { BUNDLE_SETTINGS, packagedAs } from "./packaging.js";
import { oneLine } from "./discord/names.js";

// Telling people a newer version exists.
//
// A server like this is installed once and then runs for months. Nothing
// else would ever tell its user that a fix came out, so once a day an
// installed copy asks the npm registry for the latest release. When that is
// newer than the one running, the AI is asked to tell the person, in one
// sentence, at most once a day per install, and run_setup_check says so
// each time it is asked.
//
// What is sent is the request itself: the package name, to npm, the same
// request any `npm install` makes. Nothing about servers, bots, or use.
// DISCORD_MCP_UPDATE_CHECK=false turns it off. A source checkout and the
// container image never ask: one is run by its developer, the other is
// updated by pulling a tag, and neither is helped by the command below.
//
// The answer comes from the network, so it is trusted for little: a version
// number of the plain three-part kind, and the release's few one-line
// highlights (the releaseHighlights field of its package.json), kept to
// plain text of a set length. Anything else is dropped.

const DAY_MS = 24 * 3600_000;
const STATE_FILE = "update-check.json";
const REGISTRY = "https://registry.npmjs.org";
const MAX_BODY = 64 * 1024;
const MAX_HIGHLIGHTS = 3;
const MAX_HIGHLIGHT_CHARS = 140;

export type Version = [number, number, number];

// A released version, such as 2.1.0. Pre-releases and anything decorated
// are not offered as updates.
export function parseVersion(text: unknown): Version | undefined {
  if (typeof text !== "string") return undefined;
  const m = text.trim().match(/^(\d{1,6})\.(\d{1,6})\.(\d{1,6})$/);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : undefined;
}

export function isNewer(latest: Version, current: Version): boolean {
  for (let i = 0; i < 3; i++) {
    if (latest[i] !== current[i]) return latest[i] > current[i];
  }
  return false;
}

export function updateCheckEnabled(env: Record<string, string | undefined> = process.env): boolean {
  const value = setting("UPDATE_CHECK", env)?.toLowerCase();
  return !(value === "false" || value === "0" || value === "off" || value === "no");
}

type Fetch = (url: string, init: { headers: Record<string, string>; signal: AbortSignal; redirect: "error" }) => Promise<{
  ok: boolean;
  text(): Promise<string>;
}>;

// A release's highlights as they may be shown: strings only, each on one
// line with nothing hidden in it, none longer than a line, at most three.
export function cleanHighlights(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const kept: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const text = oneLine(item).replace(/\s+/g, " ").trim();
    if (text === "" || [...text].length > MAX_HIGHLIGHT_CHARS) continue;
    kept.push(text);
    if (kept.length === MAX_HIGHLIGHTS) break;
  }
  return kept;
}

export interface Release {
  version: Version;
  highlights: string[];
}

// The latest published release, or undefined when it cannot be had: no
// network, a slow registry, an answer that is not a version.
export async function latestPublished(
  current: string,
  fetchImpl: Fetch = fetch as unknown as Fetch,
  timeoutMs = 4000
): Promise<Release | undefined> {
  const stop = new AbortController();
  const timer = setTimeout(() => stop.abort(), timeoutMs);
  try {
    const res = await fetchImpl(`${REGISTRY}/${PACKAGE_NAME.replace("/", "%2F")}/latest`, {
      headers: { accept: "application/json", "user-agent": `discord-mcp/${current} (update check)` },
      signal: stop.signal,
      redirect: "error",
    });
    if (!res.ok) return undefined;
    const body = await res.text();
    if (body.length > MAX_BODY) return undefined;
    const manifest = JSON.parse(body) as { version?: unknown; releaseHighlights?: unknown } | null;
    const version = parseVersion(manifest?.version);
    return version ? { version, highlights: cleanHighlights(manifest?.releaseHighlights) } : undefined;
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

interface State {
  checkedAt: number;
  latest?: string;
  highlights?: string[];
  // The UTC day the notice was last given, by any session of this install.
  noticeDay?: string;
}

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

function readState(dir: string): State | undefined {
  try {
    const raw = JSON.parse(readFileSync(join(dir, STATE_FILE), "utf8")) as Partial<State> | null;
    if (!raw || typeof raw.checkedAt !== "number" || !Number.isFinite(raw.checkedAt)) return undefined;
    const highlights = cleanHighlights(raw.highlights);
    return {
      checkedAt: raw.checkedAt,
      ...(parseVersion(raw.latest) ? { latest: raw.latest } : {}),
      ...(highlights.length > 0 ? { highlights } : {}),
      ...(typeof raw.noticeDay === "string" && DAY_RE.test(raw.noticeDay) ? { noticeDay: raw.noticeDay } : {}),
    };
  } catch {
    return undefined;
  }
}

// A folder that cannot be written means asking again next start, or the
// notice coming again sooner; nothing worse.
function writeState(dir: string, state: State): void {
  try {
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, STATE_FILE), JSON.stringify(state) + "\n");
  } catch {
    // See above.
  }
}

function dayOf(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

export interface UpdateCheckOptions {
  current: string;
  dir: string;
  installed: boolean;
  now?: number;
  env?: Record<string, string | undefined>;
  fetchImpl?: Fetch;
}

export interface NewerRelease {
  version: string;
  highlights: string[];
  // The day the notice was last given, from the state file.
  noticeDay?: string;
}

// The newer release to mention, or undefined. Asks the registry at most
// once a day per data folder, whatever the answer was, and otherwise goes by
// what it was told last time.
export async function newerRelease(opts: UpdateCheckOptions): Promise<NewerRelease | undefined> {
  const current = parseVersion(opts.current);
  if (!current || !opts.installed || !updateCheckEnabled(opts.env)) return undefined;
  const now = opts.now ?? Date.now();
  let state = readState(opts.dir);
  // A clock set back would otherwise put the next check far in the future.
  const fresh = state !== undefined && now >= state.checkedAt && now - state.checkedAt < DAY_MS;
  if (!fresh) {
    const release = await latestPublished(opts.current, opts.fetchImpl);
    const known = release
      ? { latest: release.version.join("."), ...(release.highlights.length > 0 ? { highlights: release.highlights } : {}) }
      : {
          ...(state?.latest ? { latest: state.latest } : {}),
          ...(state?.highlights ? { highlights: state.highlights } : {}),
        };
    state = { checkedAt: now, ...known, ...(state?.noticeDay ? { noticeDay: state.noticeDay } : {}) };
    writeState(opts.dir, state);
  }
  const latest = parseVersion(state?.latest);
  if (!latest || !isNewer(latest, current)) return undefined;
  return {
    version: latest.join("."),
    highlights: state?.highlights ?? [],
    ...(state?.noticeDay ? { noticeDay: state.noticeDay } : {}),
  };
}

export async function newerVersion(opts: UpdateCheckOptions): Promise<string | undefined> {
  return (await newerRelease(opts))?.version;
}

export const UPDATE_COMMAND = `npx -y ${PACKAGE_NAME}@latest update`;
export const RELEASES_URL = "https://github.com/OrygnsCode/discord-mcp/releases";
export const BUNDLE_URL = `${RELEASES_URL}/latest/download/discord-mcp.mcpb`;

// Whether this copy asks for a newer version at all: an installed copy does.
// The Claude Desktop bundle runs outside node_modules but is an install like
// any other, and it never updates itself, so it asks too. The Docker image
// does not: its version is whatever image was deployed.
export function checksForUpdates(env: Record<string, string | undefined> = process.env, installed: boolean): boolean {
  return installed || packagedAs(env) === "mcpb";
}

// How this copy is updated. The Claude Desktop bundle does not update
// itself and has no npx to run: the new bundle is opened over the old one.
export function updateSteps(env: Record<string, string | undefined> = process.env): string {
  return packagedAs(env) === "mcpb"
    ? `downloads the new bundle (${BUNDLE_URL}) and opens it in Claude Desktop, or drags it onto ${BUNDLE_SETTINGS.replace(/ > Discord MCP$/, "")}`
    : `runs \`${UPDATE_COMMAND}\` and restarts the AI app`;
}

// One line for the AI: what is out and what is new in it, a request to tell
// the person once, how they update, and where every change is listed. The
// request is there because a notice given only as information is mostly
// never passed on.
export function updateNotice(
  latest: string,
  current: string,
  env: Record<string, string | undefined> = process.env,
  highlights: string[] = []
): string {
  const news = highlights.length > 0 ? ` New: ${highlights.map((h) => h.replace(/[\s.;]+$/, "")).join("; ")}.` : "";
  const how =
    packagedAs(env) === "mcpb"
      ? `To update, they download the new bundle (${BUNDLE_URL}) and open it in Claude Desktop.`
      : `To update, they run \`${UPDATE_COMMAND}\` and restart their AI app; if they ask you to and you can run ` +
        "commands, run it for them.";
  return (
    `discord-mcp ${latest} is out; this is ${current}.${news} Tell the user this once, in a sentence, when it fits. ` +
    `${how} All changes: ${RELEASES_URL}`
  );
}

// ---- the running process ----

let available: string | undefined;
let highlights: string[] = [];
// The day the notice was last given by any session of this install, and
// where that is written down.
let noticeDay: string | undefined;
let stateDir: string | undefined;
let shown = false;
let clock: () => number = () => Date.now();

// Starts the check without waiting for it. Called once the first real
// request has arrived, so a discovery probe never reaches the network.
export function startUpdateCheck(opts: UpdateCheckOptions): Promise<void> {
  return newerRelease(opts).then(
    (release) => {
      available = release?.version;
      highlights = release?.highlights ?? [];
      noticeDay = release?.noticeDay;
      stateDir = opts.dir;
    },
    () => undefined
  );
}

// The newer version this process knows of, for run_setup_check.
export function availableUpdate(): string | undefined {
  return available;
}

// The notice still owed: not yet given in this session, nor by any session
// of this install today.
export function pendingUpdateNotice(current: string): string | undefined {
  if (available === undefined || shown || noticeDay === dayOf(clock())) return undefined;
  return updateNotice(available, current, process.env, highlights);
}

export function updateNoticeGiven(): void {
  shown = true;
  noticeDay = dayOf(clock());
  if (stateDir === undefined) return;
  const state = readState(stateDir);
  if (state) writeState(stateDir, { ...state, noticeDay });
}

export const __testing = {
  reset(): void {
    available = undefined;
    highlights = [];
    noticeDay = undefined;
    stateDir = undefined;
    shown = false;
    clock = () => Date.now();
  },
  assume(latest: string | undefined, news: string[] = []): void {
    available = latest;
    highlights = news;
    noticeDay = undefined;
    shown = false;
  },
  // A new session of the same install: what was said in this one is
  // forgotten, what the state file says is not.
  newSession(): void {
    shown = false;
  },
  setClock(next: () => number): void {
    clock = next;
  },
};
