import { DiscordAPIError, type REST } from "@discordjs/rest";
import { Routes } from "discord-api-types/v10";
import type {
  APIRole,
  APIUser,
  RESTGetAPICurrentUserGuildsResult,
} from "discord-api-types/v10";
import { isObfuscated } from "./hiddenChannels.js";

// Guild structure fetchers with a short TTL cache. Channels and roles get
// read constantly for name resolution but change rarely; thirty seconds of
// staleness is a fine trade against hammering the API on every tool call.

const TTL_MS = 30_000;

interface CacheEntry<T> {
  at: number;
  value: T;
}

// The guild channel endpoints return a union type that includes DM shapes
// we can never receive here. This narrow view keeps the rest of the code
// out of cast gymnastics.
export interface GuildChannelLite {
  id: string;
  name: string | null;
  type: number;
  parent_id?: string | null;
  topic?: string | null;
  position?: number;
  nsfw?: boolean;
  rate_limit_per_user?: number;
  permission_overwrites?: Array<{
    id: string;
    type: number;
    allow: string;
    deny: string;
  }>;
}

// Discord allows only 10 reads of a server's channel list a minute, then
// holds the next one until the minute is over. Any call that names a channel
// needs that list, so three things keep the reads few:
//   - calls that need it at the same moment share one read (shared);
//   - a change made here goes into the kept list from Discord's own answer
//     to it, so the next call does not read the whole list again
//     (channelsChanged);
//   - what must not be half a minute old is read channel by channel, on a
//     route with a far higher limit (channelsWithNow), and when that shows
//     someone else changed the server, the kept list goes (compareKept).
// What could give someone access asks for a list read now, or for one as
// recent as the reads allow (Currency).
//
// Everything that happens to a kept list gets a number, in order. A read or
// an answer that was on its way while something else changed the list may
// describe the server from before that change, and the numbers tell.
let order = 0;
interface ChannelEntry extends CacheEntry<GuildChannelLite[]> {
  // When the list was put here, and each channel in it changed since.
  order: number;
  changed: Map<string, number>;
  // Changes made and not in it yet (changeMade).
  behind: number;
}
// The latest change to a server's channels and roles, by server, and the
// latest that may have been in any (forgetLists).
const changedAt = { channels: new Map<string, number>(), roles: new Map<string, number>() };
let anyChangedAt = 0;
function lastChange(what: "channels" | "roles", guildId: string): number {
  return Math.max(changedAt[what].get(guildId) ?? 0, anyChangedAt);
}

// guildId -> bot's REST client -> that bot's view of the channel list.
const channelCache = new Map<string, Map<REST, ChannelEntry>>();
const roleCache = new Map<string, CacheEntry<APIRole[]>>();
// The guild list and the bot's own user are per-bot, so their caches are
// keyed by the REST instance (one per bot token). Roles are the same for
// every bot and stay keyed by guild id alone; channels are per bot (above).
// WeakMap so a retired client's cache is collected with it.
const guildListCache = new WeakMap<
  REST,
  CacheEntry<RESTGetAPICurrentUserGuildsResult>
>();

// How old something kept is. From a clock that was ahead and has been set
// back, it is not known, and old enough to be read again.
const ageOf = (entry: { at: number }): number => {
  const age = Date.now() - entry.at;
  return age < 0 ? Infinity : age;
};

function fresh<T>(entry: CacheEntry<T> | undefined): T | undefined {
  if (entry && ageOf(entry) < TTL_MS) return entry.value;
  return undefined;
}

// How current a channel list has to be. Without a word, the kept one will
// do. "fresh" is read now, whatever it takes. The other two are read now
// while there is room for it, and then may be older, so that a run of such
// calls stays under the ten reads a minute Discord allows instead of being
// held for the rest of the minute: "access" for a question about who gets in
// somewhere, which has more of that room, and "recent" for anything else.
export type Currency = "fresh" | "access" | "recent";
//
// A bot with a live gateway connection hears of every change as it happens,
// each with the whole channel, usually before Discord's own answer to the
// one who made it (measured 2026-12-23). Its kept list is brought up to date
// from those events (hearChannel), so it stays good for minutes, not
// seconds, whoever changes the server.
let heardBy: (rest: REST) => boolean = () => false;
export function keptCurrentBy(connected: (rest: REST) => boolean): void {
  heardBy = connected;
}
const HEARD_TTL_MS = 5 * 60_000;
const MOMENT_MS = 1_500;
const RECENT_MS = 10_000;
// Up to how many reads in the last minute a list has to be from this moment,
// and up to how many from the last ten seconds.
const ROOM = { access: [7, 9], recent: [3, 8] } as const;
const channelReads = new Map<string, number[]>();
function goodEnough(entry: ChannelEntry | undefined, rest: REST, guildId: string, want: Currency | undefined): GuildChannelLite[] | undefined {
  if (!entry || entry.behind > 0 || want === "fresh") return undefined;
  if (heardBy(rest)) return ageOf(entry) < HEARD_TTL_MS ? entry.value : undefined;
  if (want === undefined) return fresh(entry);
  const now = Date.now();
  const reads = (channelReads.get(guildId) ?? []).filter((at) => now - at < 60_000).length;
  const [moment, recent] = ROOM[want];
  return ageOf(entry) < (reads < moment ? MOMENT_MS : reads < recent ? RECENT_MS : TTL_MS) ? entry.value : undefined;
}

// The channel list is what this bot can see, not the whole server: from
// November 16, 2026, Discord leaves channels a bot cannot view out of it
// (see hiddenChannels.ts). Two bots in one server therefore get different
// lists, so this cache is kept per bot (per REST client) within each guild.
// "fresh" is for callers that go by a channel's last_message_id, which
// changes with every message while the cached list stands still: asked
// that way the list is read again, and the cache takes the new copy.
//
// Discord gives a channel's permission settings in no fixed order, a new one
// on nearly every read once there are a dozen or so. They are put in order
// of id here, so two reads of an unchanged server are the same: a build plan
// was refused as "the server changed" over the order alone.
export async function getChannels(
  rest: REST,
  guildId: string,
  want?: Currency
): Promise<GuildChannelLite[]> {
  const cached = goodEnough(channelCache.get(guildId)?.get(rest), rest, guildId, want);
  if (cached) return cached;
  return shared("channels", rest, guildId, async (began) => {
    const now = Date.now();
    channelReads.set(guildId, [...(channelReads.get(guildId) ?? []).filter((at) => now - at < 60_000), now]);
    const value = ((await rest.get(Routes.guildChannels(guildId))) as GuildChannelLite[]).map(tidy);
    if (lastChange("channels", guildId) <= began) {
      let perBot = channelCache.get(guildId);
      if (!perBot) {
        perBot = new Map();
        channelCache.set(guildId, perBot);
      }
      perBot.set(rest, { at: Date.now(), value, order: (order += 1), changed: new Map(), behind: 0 });
    }
    return value;
  });
}

// A channel as the list keeps it, its permission settings and their fields
// in one order wherever they came from. A copy: Discord's answer stays the
// caller's.
function tidy(channel: GuildChannelLite): GuildChannelLite {
  if (!channel.permission_overwrites) return channel;
  const entries = channel.permission_overwrites.map(({ id, type, allow, deny }) => ({ id, type, allow, deny }));
  return { ...channel, permission_overwrites: entries.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)) };
}

// Reads on their way to Discord, shared by the calls that need the same
// list. Only calls with the same scope share: on a service where many
// people's calls run in one process, one person's call must not depend on
// another's staying alive. Without a scope nothing is shared.
const EVERYONE = {};
let scopeOf: () => object | undefined = () => EVERYONE;
export function shareReadsWithin(scope: () => object | undefined): void {
  scopeOf = scope;
}
// Things only one call at a time may do, such as making a category that must
// not be made twice: the next call begins when the one before it is done.
const turns = new WeakMap<object, Map<string, Promise<unknown>>>();
export async function inTurn<T>(key: string, act: () => Promise<T>): Promise<T> {
  const scope = scopeOf();
  if (!scope) return act();
  let queue = turns.get(scope);
  if (!queue) turns.set(scope, (queue = new Map()));
  const mine = (queue.get(key) ?? Promise.resolve()).then(act);
  const settled = mine.catch(() => undefined);
  queue.set(key, settled);
  try {
    return await mine;
  } finally {
    if (queue.get(key) === settled) queue.delete(key);
  }
}

interface Flight {
  began: number;
  answer: Promise<unknown>;
}
const flights = new WeakMap<object, WeakMap<REST, Map<string, Flight>>>();

async function shared<T>(what: "channels" | "roles", rest: REST, guildId: string, read: (began: number) => Promise<T>): Promise<T> {
  const scope = scopeOf();
  if (!scope) return read((order += 1));
  let perBot = flights.get(scope);
  if (!perBot) flights.set(scope, (perBot = new WeakMap()));
  let open = perBot.get(rest);
  if (!open) perBot.set(rest, (open = new Map()));
  const key = `${what}:${guildId}`;
  for (let joined = 0; joined < 2; joined += 1) {
    const flight = open.get(key);
    // One that left before the latest change may bring back the server from
    // before it.
    if (!flight || flight.began < lastChange(what, guildId)) break;
    try {
      return (await flight.answer) as T;
    } catch (err) {
      // Discord's answer is the same for everyone who asks. Anything else (a
      // dropped connection, a call that ran out of requests) was the other
      // call's trouble, so this one asks for itself.
      if (err instanceof DiscordAPIError) throw err;
    }
  }
  const began = (order += 1);
  const flight: Flight = { began, answer: read(began) };
  open.set(key, flight);
  try {
    return (await flight.answer) as T;
  } finally {
    if (open.get(key) === flight) open.delete(key);
  }
}

// The moment before a change is sent, or before what it starts from is read.
export function beforeChange(): number {
  return order;
}

// Called as soon as Discord accepted a change to channels. From then on the
// kept list is behind: calls that start now read the server themselves,
// until `landed` puts what the change did into the list. `now` holds each
// channel it touched, as Discord answered it: the answer to creating or
// editing a channel, and to reading one alone, is exactly that channel's
// entry in a fresh list, and no other entry changes (checked field by field,
// 2026-12-21). `gone` holds deleted ones.
//
// When that is not certain the list is dropped instead, and the next call
// reads it: a channel that could not be read back (undefined), or anything
// that happened to the same channel, to its category (whose permissions
// reach the channels synced with it), or to the whole list, since `since`.
export function changeMade(rest: REST, guildId: string, since: number): { landed(now: ReadonlyArray<unknown>, gone?: readonly string[]): void } {
  const entry = channelCache.get(guildId)?.get(rest);
  changedAt.channels.set(guildId, (order += 1));
  // Reading roles is cheap, so they are read again after any change: one
  // somebody made a moment ago is found.
  invalidateRoles(guildId);
  // Another bot in the server has a view of its own, which this says
  // nothing about.
  if (entry) {
    entry.behind += 1;
    channelCache.set(guildId, new Map([[rest, entry]]));
  } else channelCache.delete(guildId);
  return {
    landed(now, gone = []) {
      // Read again since the change was made, the list has it already.
      if (!entry || channelCache.get(guildId)?.get(rest) !== entry) return;
      const channels = now.map((c) => asListed(c, guildId));
      const kept = new Map(entry.value.map((c) => [c.id, c]));
      const untouched = (id: string | null | undefined) => !id || (entry.changed.get(id) ?? 0) <= since;
      const certain =
        entry.order <= since &&
        channels.every((c) => c !== undefined && ((untouched(c.id) && untouched(c.parent_id)) || sameChannel(c, kept.get(c.id)))) &&
        gone.every(untouched);
      if (!certain) {
        channelCache.delete(guildId);
        return;
      }
      order += 1;
      const ids = [...channels.map((c) => c!.id), ...gone];
      // A new array, so a call still holding the list from before keeps it.
      entry.value = withChannels(entry.value, channels as GuildChannelLite[]).filter((c) => !gone.includes(c.id));
      for (const id of ids) entry.changed.set(id, order);
      entry.behind -= 1;
    },
  };
}

// The same, for a change whose whole effect Discord's answer already says.
export function channelsChanged(rest: REST, guildId: string, since: number, now: ReadonlyArray<unknown>, gone: readonly string[] = []): void {
  changeMade(rest, guildId, since).landed(now, gone);
}

// Channels just read on their own, held against the kept list. Where they
// differ someone else changed the server, and what else they changed is not
// known: a category made private takes the channels synced with it along. So
// the list goes, rather than hold some channels from before that and some
// from after.
export function compareKept(rest: REST, guildId: string, read: ReadonlyArray<unknown>): void {
  const kept = new Map(channelCache.get(guildId)?.get(rest)?.value.map((c) => [c.id, c]));
  if (kept.size === 0) return;
  const same = read.every((c) => {
    const listed = asListed(c, guildId);
    return listed !== undefined && sameChannel(listed, kept.get(listed.id));
  });
  if (same) return;
  channelCache.delete(guildId);
  changedAt.channels.set(guildId, (order += 1));
}

// The kept list as it is, without a read.
export function keptChannels(rest: REST, guildId: string): readonly GuildChannelLite[] | undefined {
  return channelCache.get(guildId)?.get(rest)?.value;
}

function withChannels(list: readonly GuildChannelLite[], channels: readonly GuildChannelLite[]): GuildChannelLite[] {
  const byId = new Map(channels.map((c) => [c.id, c]));
  const known = new Set(list.map((c) => c.id));
  return [...list.map((c) => byId.get(c.id) ?? c), ...[...byId.values()].filter((c) => !known.has(c.id))];
}

// Whatever order the fields come in, at every depth (a permission setting
// told over the live connection has its own in another order than one read),
// and not counting what a new message or pin changes.
const BY_MESSAGES = new Set(["last_message_id", "last_pin_timestamp"]);
function sameChannel(a: GuildChannelLite, b: GuildChannelLite | undefined): boolean {
  const sorted = (_key: string, v: unknown) =>
    v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([x], [y]) => (x < y ? -1 : 1))) : v;
  const text = (c: GuildChannelLite) => JSON.stringify(Object.fromEntries(Object.entries(c).filter(([k]) => !BY_MESSAGES.has(k))), sorted);
  return b !== undefined && text(a) === text(b);
}

// Threads are never in a server's channel list.
const THREADS = [10, 11, 12];
function asListed(channel: unknown, guildId: string): GuildChannelLite | undefined {
  const c = channel as (GuildChannelLite & { guild_id?: string }) | null | undefined;
  if (!c || typeof c.id !== "string" || typeof c.type !== "number" || THREADS.includes(c.type)) return undefined;
  if (c.guild_id !== guildId) return undefined;
  return tidy(c);
}

// The channel list with some channels read this moment, each on its own:
// `id`, the category it is in, and `category` when one is given. For a
// decision that goes by those, where someone's change seconds ago must
// count. When one cannot be read, the whole list is read again instead.
export async function channelsWithNow(
  rest: REST,
  guildId: string,
  id: string,
  category?: string | null
): Promise<GuildChannelLite[]> {
  const list = await getChannels(rest, guildId);
  const read = async (channel: string): Promise<GuildChannelLite | undefined> => {
    try {
      return asListed(await rest.get(Routes.channel(channel)), guildId);
    } catch {
      return undefined;
    }
  };
  const first = await read(id);
  const categories = [...new Set([first?.parent_id, category])].filter((c): c is string => typeof c === "string");
  const now = [first, ...(first ? await Promise.all(categories.map(read)) : [])];
  // A category the bot cannot see is in no list either.
  const lost = now.some((c, i) => c === undefined && (i === 0 || categories[i - 1] === category || list.some((x) => x.id === categories[i - 1])));
  if (lost) return getChannels(rest, guildId, "fresh");
  const channels = now.filter((c): c is GuildChannelLite => c !== undefined);
  compareKept(rest, guildId, channels);
  return withChannels(list, channels);
}

export async function getRoles(
  rest: REST,
  guildId: string,
  opts: { fresh?: boolean } = {}
): Promise<APIRole[]> {
  const cached = opts.fresh ? undefined : fresh(roleCache.get(guildId));
  if (cached) return cached;
  return shared("roles", rest, guildId, async (began) => {
    const value = (await rest.get(Routes.guildRoles(guildId))) as APIRole[];
    if (lastChange("roles", guildId) <= began) roleCache.set(guildId, { at: Date.now(), value });
    return value;
  });
}

export async function getGuildList(
  rest: REST
): Promise<RESTGetAPICurrentUserGuildsResult> {
  const cached = fresh(guildListCache.get(rest));
  if (cached) return cached;
  // Discord lists 200 servers a page, so every page is read.
  const value: RESTGetAPICurrentUserGuildsResult = [];
  let after: string | undefined;
  for (let page = 0; page < MAX_GUILD_PAGES; page += 1) {
    const query = new URLSearchParams({ limit: String(GUILD_PAGE) });
    if (after) query.set("after", after);
    const batch = (await rest.get(Routes.userGuilds(), { query })) as RESTGetAPICurrentUserGuildsResult;
    value.push(...batch);
    if (batch.length < GUILD_PAGE) break;
    after = batch[batch.length - 1].id;
  }
  guildListCache.set(rest, { at: Date.now(), value });
  return value;
}

const GUILD_PAGE = 200;
// 5,000 servers; a bot past that is sharded and beyond what one process of
// this server is for.
const MAX_GUILD_PAGES = 25;

// After the bot joins or leaves a server, its server list is stale.
export function invalidateGuildList(rest: REST): void {
  guildListCache.delete(rest);
}

// Write tools call this after changing guild structure in a way whose whole
// effect is not known (a deleted category or role changes other channels, a
// role's permissions change what the bot can see), so the next read sees
// fresh data instead of a stale cache entry.
export function invalidateGuildCaches(guildId: string): void {
  channelCache.delete(guildId);
  changedAt.channels.set(guildId, (order += 1));
  invalidateRoles(guildId);
}

// After a change to roles that no channel shows: a new role, a name, a
// colour, the order.
export function invalidateRoles(guildId: string): void {
  roleCache.delete(guildId);
  changedAt.roles.set(guildId, (order += 1));
}

// After a change whose answer was lost, so it may or may not have been made:
// nothing kept can be trusted, whichever server it was in.
export function forgetLists(): void {
  channelCache.clear();
  roleCache.clear();
  anyChangedAt = order += 1;
}

// Changes made anywhere else (the Discord app, another bot, the other copy
// of this server) arrive as gateway events, and clear the cache the same
// way, so a cached list is as current as the gateway is. That matters
// because Discord allows only 10 reads of a server's channel list a minute;
// reading it fresh on every plan would run into that limit. A full
// GUILD_CREATE, sent again after a reconnect, clears it too, since events
// may have been missed in between.
//
// An event about a channel says all there is to say about it, so the list
// of the bot whose connection it came over takes it in instead.
const STRUCTURE_EVENTS = new Set([
  "CHANNEL_CREATE",
  "CHANNEL_UPDATE",
  "CHANNEL_DELETE",
  "GUILD_ROLE_CREATE",
  "GUILD_ROLE_UPDATE",
  "GUILD_ROLE_DELETE",
  "GUILD_UPDATE",
  "GUILD_CREATE",
]);

//
// The bot's own roles are structure too. When they change, so may the
// channels it can see, and Discord dispatches nothing for a channel that
// went out of sight that way: the list has to be read again to find out.
// selfId is the bot's user id; other members' updates change nothing here.
export function handleCacheDispatch(type: string | undefined, data: unknown, selfId?: string, rest?: REST): void {
  if (!type) return;
  if (rest && hearChannel(type, data, rest)) return;
  if (type === "GUILD_MEMBER_UPDATE") {
    const m = data as { guild_id?: string; user?: { id?: string } } | null;
    if (selfId && m?.guild_id && m.user?.id === selfId) invalidateGuildCaches(m.guild_id);
    return;
  }
  if (!STRUCTURE_EVENTS.has(type)) return;
  const d = data as { guild_id?: string; id?: string } | null;
  const guildId = type.startsWith("GUILD_") && !type.startsWith("GUILD_ROLE_") ? d?.id : d?.guild_id;
  if (!guildId) return;
  // Nothing about a role nobody has yet shows in any channel.
  if (type === "GUILD_ROLE_CREATE") invalidateRoles(guildId);
  else invalidateGuildCaches(guildId);
}

// Forums and media channels: their events leave out a setting the list has.
const HALF_SAID = new Set([15, 16]);

// Takes an event about one channel into the kept list of the bot that heard
// it. False when the event cannot be taken as it is, and the list has to go.
function hearChannel(type: string, data: unknown, rest: REST): boolean {
  if (type !== "CHANNEL_CREATE" && type !== "CHANNEL_UPDATE" && type !== "CHANNEL_DELETE") return false;
  const d = data as (GuildChannelLite & { guild_id?: string; flags?: number; version?: unknown }) | null;
  if (!d || typeof d.guild_id !== "string" || typeof d.id !== "string" || typeof d.type !== "number") return false;
  const guildId = d.guild_id;
  const entry = channelCache.get(guildId)?.get(rest);
  // Out of the bot's sight, which the list leaves out like a deleted one.
  const gone = type === "CHANNEL_DELETE" || isObfuscated(d);
  const { version: _version, ...plain } = d;
  const now = gone ? undefined : asListed(plain, guildId);
  if (!gone && (now === undefined || HALF_SAID.has(d.type))) return false;
  const kept = entry?.value.find((c) => c.id === d.id);
  // Its own change come back, or a category told again because a channel
  // was made in it.
  if (entry && (gone ? kept === undefined : sameChannel(now!, kept))) return true;
  changedAt.channels.set(guildId, (order += 1));
  // Another bot in the server sees what it sees; nobody tells it.
  if (entry) {
    channelCache.set(guildId, new Map([[rest, entry]]));
    entry.value = gone ? entry.value.filter((c) => c.id !== d.id) : withChannels(entry.value, [now!]);
    entry.changed.set(d.id, order);
  } else channelCache.delete(guildId);
  return true;
}

// Whether a cached entry for this guild exists, for tests.
export function __hasCachedChannels(guildId: string): boolean {
  return channelCache.has(guildId);
}

// The bot's own user, cached for an hour and keyed per bot. Needed constantly
// by preflight to compute the bot's effective permissions, and each bot has a
// distinct identity, so this must never be shared across clients.
const botUserCache = new WeakMap<REST, CacheEntry<APIUser>>();
const BOT_USER_TTL_MS = 60 * 60_000;

export async function getBotUser(rest: REST): Promise<APIUser> {
  const entry = botUserCache.get(rest);
  if (entry && Date.now() - entry.at < BOT_USER_TTL_MS) {
    return entry.value;
  }
  const value = (await rest.get(Routes.user("@me"))) as APIUser;
  botUserCache.set(rest, { at: Date.now(), value });
  return value;
}

export const CHANNEL_TYPE_LABELS: Record<number, string> = {
  0: "text",
  2: "voice",
  4: "category",
  5: "announcement",
  10: "announcement thread",
  11: "public thread",
  12: "private thread",
  13: "stage",
  15: "forum",
  16: "media",
};
