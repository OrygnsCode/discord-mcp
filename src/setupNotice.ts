import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { REST } from "@discordjs/rest";
import { Routes } from "discord-api-types/v10";
import { addResultNote, getServerClient, getTargetServerId } from "./discord/actingContext.js";
import { botPlace, neededFrom, rankMatters, type BotPlace, type RoleHere } from "./discord/botPlace.js";
import { getBotUser, getRoles } from "./discord/guildData.js";

// Telling people their bot is not fully set up in a server.
//
// A bot that lacks a permission, or whose role was never moved up, works
// until the one call that needs it, and then the refusal reads like the tool
// being broken. So the first answer from a server that has such a problem
// asks the AI to mention it, once. After that it stays quiet about that
// problem for good: many owners hold a bot back on purpose. Only a problem
// that was not there before is mentioned again.
//
// A refusal that comes from the bot's own rights names the setup check,
// every time, since that is where the steps are.

// What is remembered for one bot in one server: how it was set up when last
// looked at, whatever tools the install that looked had loaded, and which of
// it somebody was told. Two apps can share one memory and load different
// tools, so what is worth saying is worked out from it each time.
interface Seen extends SetupProblems {
  // When the server was last looked at (ms).
  at: number;
  said: { missing: string[]; low: boolean };
}

export interface SetupProblems {
  // Permissions some tool cannot do without, by name.
  missing: string[];
  // When the bot's role sits too low: how many of the roles it could manage
  // are above it. None of none means it has no role at all.
  low?: { over: number; of: number };
}

// Where that is kept: small texts by key.
export interface SetupMemory {
  get(key: string): string | undefined;
  set(key: string, value: string): void;
}

export interface SetupNoticeOptions {
  // The tools this install offers: only what they need is worth saying.
  tools: ReadonlySet<string>;
  // What the bot is called at the start of a sentence, and the check to run.
  who: string;
  check: (serverId: string) => string;
  memory: SetupMemory;
  // Whether a problem may be brought up unasked on this call.
  applies: () => boolean;
  now?: () => number;
}

let options: SetupNoticeOptions | undefined;

// Off until a running server turns it on.
export function useSetupNotice(next: SetupNoticeOptions | undefined): void {
  options = next;
  looking.clear();
  retryAt.clear();
}

const DAY_MS = 24 * 3600_000;
// A look that fails is not tried again on every call, and one that is slow
// does not hold the answer up.
const RETRY_MS = 10 * 60_000;
const LOOK_MS = 2_000;
const looking = new Set<string>();
const retryAt = new Map<string, number>();
const MAX_KEPT = 1_000;

// ---- what is worth saying

export function problemsIn(place: BotPlace): SetupProblems {
  const low = place.top === undefined ? { over: 0, of: 0 } : place.low ? { over: place.over, of: place.of } : undefined;
  return { missing: neededFrom(place.missing), ...(low ? { low } : {}) };
}

// What these tools suffer from and nobody was told.
function owedFrom(seen: Seen, tools: ReadonlySet<string>): SetupProblems | undefined {
  const missing = neededFrom(seen.missing, tools).filter((p) => !seen.said.missing.includes(p));
  const low = seen.low && !seen.said.low && rankMatters(tools) ? seen.low : undefined;
  return missing.length > 0 || low ? { missing, ...(low ? { low } : {}) } : undefined;
}

// Every one is named, however many: an AI told "and 6 more" says yes to a
// kick the bot cannot do.
function permissions(names: string[]): string {
  if (names.length === 1) return `the ${names[0]} permission`;
  return `${names.length} permissions its tools use (${names.slice(0, -1).join(", ")} and ${names[names.length - 1]})`;
}

// One note for the AI. It asks for the user to be told, since a note given
// only as information is mostly never passed on, and it says to let it go if
// the owner meant it. No names from the server are in it.
export function setupNotice(problems: SetupProblems, who: string, check: string): string {
  const says: string[] = [];
  if (problems.missing.length > 0) says.push(`is missing ${permissions(problems.missing)}`);
  if (problems.low) {
    const { over, of } = problems.low;
    says.push(
      of === 0
        ? "has no role of its own, so it cannot manage any role or member"
        : `has its role below ${over} of the ${of} role${of === 1 ? "" : "s"} it could manage, so it cannot manage ${over === 1 ? "that one" : "those"} or the members who have ${over === 1 ? "it" : "them"}`
    );
  }
  return (
    `Setup in this server: ${who} ${says.join(", and ")}. Tell the user this once, in a sentence, when it fits, and ` +
    `offer to help fix it: ${check} gives the steps. If they want it that way, leave it.`
  );
}

// ---- refusals

// Refusals that come from the bot's own rights: a permission it lacks, or
// its role being too low. Not the person's own rights, and not Discord's
// rules that no setting changes.
const RANK = [
  /\bbot's highest role\b/i,
  /\bis not below the bot's\b/i,
  /'s role .{1,300}? is not above /,
  / has no role in this server, so it cannot /,
  / can place a role only below /,
];
const RIGHTS = [
  /\bthe bot (?:itself )?(?:is missing|lacks|needs|does not have|has no role)\b/i,
  /\bGive the bot View Channel\b/,
  /\bMissing (?:Permissions|Access)\b/,
];
// Discord's numbers for a permission that is missing and a channel that
// cannot be seen. Its other refusals with a 403 are about something else.
const DISCORD_RIGHTS = new Set<unknown>([50013, 50001]);

// "server": the setup check shows what it takes. "somewhere": it may, or a
// channel may have settings of its own for the bot, which that check does
// not look at.
export function fromTheBotsRights(summary: string, data: unknown): "server" | "somewhere" | undefined {
  const d = (data ?? {}) as { errors?: unknown; discord_error?: { code?: unknown; status?: unknown } };
  if (d.discord_error?.status === 403 && !DISCORD_RIGHTS.has(d.discord_error.code)) return undefined;
  const texts = [summary, ...(Array.isArray(d.errors) ? d.errors.filter((e): e is string => typeof e === "string") : [])];
  if (texts.some((text) => RANK.some((re) => re.test(text)) || /permission\(s\) in this server\b/.test(text))) return "server";
  return texts.some((text) => RIGHTS.some((re) => re.test(text))) ? "somewhere" : undefined;
}

const midSentence = (who: string) => (who.startsWith("The ") ? who.replace(/^T/, "t") : who);

// `explains`: explain_permissions is loaded and the refusal does not name it.
export function setupPointer(scope: "server" | "somewhere", who: string, check: string, explains: boolean): string {
  if (scope === "server") return `${check} lists everything ${midSentence(who)} still needs in this server, with how to fix it.`;
  return (
    `${check} lists what ${midSentence(who)} lacks in the server as a whole. A channel can have settings of its own` +
    (explains ? ": explain_permissions with actor bot and that channel says why it was refused there." : ".")
  );
}

// ---- one answer

interface Envelope {
  summary: string;
  data?: unknown;
}

// The envelope an answer carries, when a note can be added to it.
function envelopeOf(result: unknown): Envelope | undefined {
  const content = (result as { content?: unknown } | undefined)?.content;
  const first = Array.isArray(content) ? (content[0] as { type?: unknown; text?: unknown } | undefined) : undefined;
  if (first?.type !== "text" || typeof first.text !== "string") return undefined;
  try {
    const parsed = JSON.parse(first.text) as { summary?: unknown; data?: unknown; warnings?: unknown };
    return typeof parsed?.summary === "string" && Array.isArray(parsed.warnings) ? { summary: parsed.summary, data: parsed.data } : undefined;
  } catch {
    return undefined;
  }
}

// A preview, a staged plan, or an answer about one: the person is being shown
// something to decide on, and a second matter would get in the way.
function asksSomething(data: unknown): boolean {
  const d = (data ?? {}) as Record<string, unknown>;
  return (
    typeof d === "object" &&
    (d.executed === false || d.plan_id !== undefined || d.confirm_token !== undefined || d.approval !== undefined || d.confirmation !== undefined)
  );
}

const names = (value: unknown): string[] => (Array.isArray(value) ? value.filter((p): p is string => typeof p === "string") : []);

function seenIn(memory: SetupMemory, key: string): Seen | undefined {
  try {
    const raw = JSON.parse(memory.get(key) ?? "null") as { at?: unknown; missing?: unknown; low?: { over?: unknown; of?: unknown }; said?: { missing?: unknown; low?: unknown } } | null;
    if (!raw || typeof raw.at !== "number" || !Number.isFinite(raw.at)) return undefined;
    const { over, of } = raw.low ?? {};
    return {
      at: raw.at,
      missing: names(raw.missing),
      ...(typeof over === "number" && typeof of === "number" ? { low: { over, of } } : {}),
      said: { missing: names(raw.said?.missing), low: raw.said?.low === true },
    };
  } catch {
    return undefined;
  }
}

// How the server is now, and of what was said before, the part that still
// holds: a problem that went away and came back is a new one.
function nowSeen(found: SetupProblems, before: Seen | undefined, at: number): Seen {
  return {
    at,
    ...found,
    said: { missing: (before?.said.missing ?? []).filter((p) => found.missing.includes(p)), low: before?.said.low === true && found.low !== undefined },
  };
}

async function look(rest: REST, serverId: string): Promise<SetupProblems | undefined> {
  const [me, roles] = await Promise.all([getBotUser(rest), getRoles(rest, serverId)]);
  const member = (await rest.get(Routes.guildMember(serverId, me.id))) as { roles?: unknown } | undefined;
  if (!Array.isArray(roles) || !roles.some((r) => r.id === serverId) || !Array.isArray(member?.roles)) return undefined;
  return problemsIn(botPlace(serverId, roles as RoleHere[], member.roles as string[]));
}

function within<T>(ms: number, work: Promise<T>): Promise<T | undefined> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(undefined), ms);
    work.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      () => {
        clearTimeout(timer);
        resolve(undefined);
      }
    );
  });
}

// Adds what is owed to a tool's answer (as a result note, see
// actingContext.ts), once the tool is done. Never fails the answer.
export async function noteSetup(result: unknown): Promise<void> {
  const o = options;
  const serverId = getTargetServerId();
  const client = getServerClient();
  if (!o || !serverId || !client) return;
  try {
    const check = o.check(serverId);
    if ((result as { isError?: unknown } | undefined)?.isError === true) {
      const refused = envelopeOf(result);
      const scope = refused && fromTheBotsRights(refused.summary, refused.data);
      if (refused && scope && !refused.summary.includes(check.split(" ")[0]!)) {
        addResultNote(setupPointer(scope, o.who, check, o.tools.has("explain_permissions") && !refused.summary.includes("explain_permissions")));
      }
      return;
    }
    if (!o.applies()) return;
    const clock = o.now ?? Date.now;
    const before = seenIn(o.memory, client.key);
    // Looked at within the day, with nothing left to say. What another app saw
    // and did not say is looked at again first: it may be fixed by now. A
    // clock set back would otherwise put the next look far in the future.
    if (before && clock() >= before.at && clock() - before.at < DAY_MS && !owedFrom(before, o.tools)) return;
    if (looking.has(client.key) || clock() < (retryAt.get(client.key) ?? 0)) return;
    const answer = envelopeOf(result);
    if (!answer || asksSomething(answer.data)) return;
    looking.add(client.key);
    let found: SetupProblems | undefined;
    try {
      found = await within(LOOK_MS, look(client.rest, serverId));
    } finally {
      looking.delete(client.key);
    }
    if (!found) {
      if (retryAt.size >= MAX_KEPT) retryAt.clear();
      retryAt.set(client.key, clock() + RETRY_MS);
      return;
    }
    // What was said is read again after the wait, and nothing else runs from
    // here to the writing, so two answers at once never both say it.
    const seen = nowSeen(found, seenIn(o.memory, client.key), clock());
    const owed = owedFrom(seen, o.tools);
    if (owed) seen.said = { missing: [...seen.said.missing, ...owed.missing], low: seen.said.low || owed.low !== undefined };
    o.memory.set(client.key, JSON.stringify(seen));
    if (owed) addResultNote(setupNotice(owed, o.who, check));
  } catch {
    // Nothing here is worth losing an answer over.
  }
}

// The setup check showed everything there is: none of it is owed any more.
export function setupShown(key: string, place: BotPlace): void {
  if (!options) return;
  try {
    const found = problemsIn(place);
    const seen: Seen = { at: (options.now ?? Date.now)(), ...found, said: { missing: found.missing, low: found.low !== undefined } };
    options.memory.set(key, JSON.stringify(seen));
  } catch {
    // It is mentioned once more; nothing worse.
  }
}

// ---- a local install's memory

const FILE = "setup-notices.json";

// One small file in the data folder. A folder that cannot be written means
// the notice coming again in the next session; nothing worse.
export function setupMemoryIn(dir: string): SetupMemory {
  const own = new Map<string, string>();
  const read = (): Record<string, string> => {
    try {
      const raw = JSON.parse(readFileSync(join(dir, FILE), "utf8")) as unknown;
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
      return Object.fromEntries(Object.entries(raw).filter((e): e is [string, string] => typeof e[1] === "string"));
    } catch {
      return {};
    }
  };
  const at = (text: string | undefined): number => {
    try {
      const value = (JSON.parse(text ?? "null") as { at?: unknown } | null)?.at;
      return typeof value === "number" ? value : 0;
    } catch {
      return 0;
    }
  };
  return {
    // The newer of what this process wrote and what another session of the
    // same install did.
    get(key) {
      const mine = own.get(key);
      const file = read()[key];
      return at(file) > at(mine) ? file : mine ?? file;
    },
    set(key, value) {
      own.set(key, value);
      try {
        const all = { ...read(), [key]: value };
        const kept = Object.entries(all).sort((a, b) => at(b[1]) - at(a[1])).slice(0, MAX_KEPT);
        if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, FILE), JSON.stringify(Object.fromEntries(kept)) + "\n");
      } catch {
        // See above.
      }
    },
  };
}
