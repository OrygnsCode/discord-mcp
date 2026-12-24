import { PermissionFlagsBits as P } from "discord-api-types/v10";
import { computeChannelPermissions, settableInChannel, type RoleLite } from "../discord/preflight.js";
import { maxBitrateKbps } from "../tools/channelSettings.js";
import {
  canonical,
  CATEGORY,
  COMMUNITY,
  FORUM_TYPES,
  madeAt,
  VOICE_TYPES,
  type CopiedAutomodRule,
  type CopiedChannel,
  type CopiedOnboarding,
  type CopiedRole,
  type CopiedTag,
  type CopiedWelcome,
  type Overwrite,
} from "./copy.js";

// What each item of a copy should look like on the server as it is now.
//
// A copy names roles, channels, and emoji by the ids they had. One deleted
// and made again has a new id, so every reference goes through `Ids`, and a
// reference to something that is gone and stays gone is left out rather
// than sent, since Discord refuses the whole change over one unknown id.
//
// The same functions serve the plan, where an item still to be made has a
// placeholder for an id, and the run, where it has its real one.

export interface Ids {
  role(id: string): string | undefined;
  // One that is there but out of the bot's sight has its id too: it can be
  // pointed at, though not changed or put in place.
  channel(id: string): string | undefined;
  emoji(id: string): string | undefined;
  hidden(id: string): boolean;
}

export interface Scene {
  guildId: string;
  bot: { id: string; roles: readonly string[] };
  // The bot's permissions server-wide, every one for an administrator.
  permissions: bigint;
  administrator: boolean;
  // The server's roles as they are, for working out the bot's own access.
  roles: readonly RoleLite[];
  // Live ids of roles the copy knows. A setting for any other role was made
  // for something newer than the copy, and stays.
  known: ReadonlySet<string>;
  // Members a channel names who have left: Discord drops their settings.
  left: ReadonlySet<string>;
  features: readonly string[];
  boosts: number;
}

export type Fields = Record<string, unknown>;

// --- roles ---

export const ROLE_FIELDS = ["name", "permissions", "colors", "hoist", "mentionable", "icon", "unicode_emoji"] as const;

// Discord lets a bot give a role only permissions it has itself.
export function settable(scene: Scene, wanted: string, now: string): string {
  if (scene.administrator) return wanted;
  const mine = scene.permissions;
  return ((BigInt(wanted) & mine) | (BigInt(now) & ~mine)).toString();
}

export function wantedRole(role: CopiedRole, now: CopiedRole | undefined, scene: Scene): Fields {
  const everyone = role.id === scene.guildId;
  const permissions = settable(scene, role.permissions, now?.permissions ?? "0");
  if (everyone) return { permissions };
  const gradient = scene.features.includes("ENHANCED_ROLE_COLORS");
  const icons = scene.features.includes("ROLE_ICONS");
  return {
    name: role.name,
    permissions,
    colors: gradient ? role.colors : { primary_color: role.colors.primary_color, secondary_color: null, tertiary_color: null },
    hoist: role.hoist,
    mentionable: role.mentionable,
    ...(icons ? { icon: role.icon, unicode_emoji: role.unicode_emoji } : {}),
  };
}

// --- channels ---

const NEEDED = P.ViewChannel | P.ManageChannels;

export function effective(list: readonly Overwrite[]): Map<string, Overwrite> {
  return new Map(list.filter((o) => o.allow !== "0" || o.deny !== "0").map((o) => [o.id, o]));
}

export function sameOverwrites(a: readonly Overwrite[], b: readonly Overwrite[]): boolean {
  const x = effective(a);
  const y = effective(b);
  if (x.size !== y.size) return false;
  for (const [id, o] of x) {
    const other = y.get(id);
    if (!other || other.allow !== o.allow || other.deny !== o.deny) return false;
  }
  return true;
}

// What stays other than in the copy, since the bot may not set it: which
// permissions of whom would be missing or stay.
export interface Withheld {
  id: string;
  type: number;
  // Not denied though the copy denies it, or still allowed though the copy
  // does not allow it: more open than it was.
  opens: bigint;
  // The other way round.
  closes: bigint;
}

export interface WantedOverwrites {
  list: Overwrite[];
  // Settings of the copy that cannot be put back, and why.
  rolesGone: number;
  peopleGone: number;
  // Permissions the bot does not have, so may not set.
  withheld: Withheld[];
  // The bot was let in, since it would have shut itself out.
  letIn: boolean;
}

export function wantedOverwrites(copy: readonly Overwrite[], now: readonly Overwrite[], ids: Ids, scene: Scene): WantedOverwrites {
  let rolesGone = 0;
  let peopleGone = 0;
  const withheld: Withheld[] = [];
  const list: Overwrite[] = [];
  for (const o of copy) {
    if (o.type === 1) {
      // One that is still there from before they left stays.
      if (scene.left.has(o.id) && !now.some((x) => x.id === o.id)) peopleGone += 1;
      else list.push({ ...o });
      continue;
    }
    const id = ids.role(o.id);
    if (id === undefined) rolesGone += 1;
    else list.push({ ...o, id });
  }
  for (const o of now) {
    if (o.type === 0 && !scene.known.has(o.id) && !list.some((x) => x.id === o.id)) list.push({ ...o });
  }
  let out = list;
  if (!scene.administrator) {
    // Bits the bot may not set stay as they are on the channel: Discord
    // would refuse the whole setting otherwise.
    const mine = settableInChannel(scene.permissions);
    const current = new Map(now.map((o) => [o.id, o]));
    const mix = (want: bigint, have: bigint) => (want & mine) | (have & ~mine);
    const short = (o: Overwrite, want: { allow: bigint; deny: bigint }, gets: { allow: bigint; deny: bigint }) => {
      const opens = (want.deny & ~gets.deny) | (gets.allow & ~want.allow);
      const closes = (want.allow & ~gets.allow) | (gets.deny & ~want.deny);
      if (opens !== 0n || closes !== 0n) withheld.push({ id: o.id, type: o.type, opens, closes });
    };
    out = [];
    for (const o of list) {
      const have = current.get(o.id);
      const [allow, deny] = [mix(BigInt(o.allow), BigInt(have?.allow ?? 0)), mix(BigInt(o.deny), BigInt(have?.deny ?? 0))];
      short(o, { allow: BigInt(o.allow), deny: BigInt(o.deny) }, { allow, deny });
      if (allow !== 0n || deny !== 0n || (o.allow === "0" && o.deny === "0")) out.push({ ...o, allow: allow.toString(), deny: deny.toString() });
    }
    for (const have of current.values()) {
      if (list.some((o) => o.id === have.id)) continue;
      const [allow, deny] = [BigInt(have.allow) & ~mine, BigInt(have.deny) & ~mine];
      short(have, { allow: 0n, deny: 0n }, { allow, deny });
      if (allow !== 0n || deny !== 0n) out.push({ ...have, allow: allow.toString(), deny: deny.toString() });
    }
  }
  // A bot that is no administrator can shut itself out of a channel, and
  // then cannot reach it again at all (seen live 2026-12-23).
  let letIn = false;
  if (!scene.administrator) {
    const sees = (l: readonly Overwrite[]) =>
      (computeChannelPermissions(scene.bot.id, [...scene.bot.roles], scene.guildId, [...scene.roles], l.map((o) => ({ ...o }))) & P.ViewChannel) !== 0n;
    if (!sees(out)) {
      const bits = NEEDED & settableInChannel(scene.permissions);
      const own = out.find((o) => o.id === scene.bot.id);
      const allow = (BigInt(own?.allow ?? 0) | bits).toString();
      const deny = (BigInt(own?.deny ?? 0) & ~bits).toString();
      out = [...out.filter((o) => o.id !== scene.bot.id), { id: scene.bot.id, type: 1, allow, deny }];
      letIn = true;
    }
  }
  return { list: out, rolesGone, peopleGone, withheld, letIn };
}

export const MOST_TAGS = 20;

// A forum's tags as they should be: the copy's, each under the id of the
// tag that is there now so posts keep it, then the ones made since.
export function wantedTags(copy: readonly CopiedTag[], now: readonly CopiedTag[], ids: Ids, readAt: number): Array<Partial<CopiedTag> & { name: string }> {
  const left = [...now];
  const take = (match: (t: CopiedTag) => boolean) => {
    const at = left.findIndex(match);
    return at < 0 ? undefined : left.splice(at, 1)[0];
  };
  const pairs = copy.map((t) => ({ t, live: take((x) => x.id === t.id) }));
  const out: Array<Partial<CopiedTag> & { name: string }> = pairs.map(({ t, live }) => {
    const there = live ?? take((x) => x.name === t.name);
    const emoji = t.emoji_id ? ids.emoji(t.emoji_id) : undefined;
    return {
      ...(there ? { id: there.id } : {}),
      name: t.name,
      moderated: t.moderated,
      emoji_id: emoji ?? null,
      emoji_name: t.emoji_id ? null : t.emoji_name,
    };
  });
  for (const t of left) if (madeAt(t.id) > readAt && out.length < MOST_TAGS) out.push({ ...t });
  return out;
}

const tagKey = (t: Partial<CopiedTag>) => [t.name, t.moderated === true, t.emoji_id ?? null, t.emoji_name ?? null];
export function sameTags(a: ReadonlyArray<Partial<CopiedTag>>, b: ReadonlyArray<Partial<CopiedTag>>): boolean {
  return canonical(a.map(tagKey)) === canonical(b.map(tagKey));
}

export interface WantedChannel {
  fields: Fields;
  overwrites: WantedOverwrites;
  // What differs from the copy because the server cannot have it now.
  notes: string[];
}

export function wantedChannel(copy: CopiedChannel, now: CopiedChannel | undefined, ids: Ids, scene: Scene, readAt: number): WantedChannel {
  const notes: string[] = [];
  const overwrites = wantedOverwrites(copy.permission_overwrites, now?.permission_overwrites ?? [], ids, scene);
  const fields: Fields = { name: copy.name };
  if (copy.type !== CATEGORY) {
    // Only text and announcement channels turn into one another, and only a
    // Community server can make an announcement channel (it keeps the ones it
    // has when Community goes off).
    const announces = copy.type === 5 && now?.type !== 5 && !scene.features.includes(COMMUNITY);
    if (copy.type === 0 || copy.type === 5) fields.type = announces ? 0 : copy.type;
    if (announces) notes.push("As a text channel: announcement channels need a Community server, and this one is not.");
    if (copy.parent_id === null) fields.parent_id = null;
    else {
      const parent = ids.channel(copy.parent_id);
      if (parent) fields.parent_id = parent;
      else notes.push("Its category is gone and is not coming back, so it stays without one.");
    }
    fields.nsfw = copy.nsfw ?? false;
    fields.rate_limit_per_user = copy.rate_limit_per_user ?? 0;
    if (VOICE_TYPES.has(copy.type)) {
      const most = (copy.type === 13 ? 64 : maxBitrateKbps(scene.boosts, [...scene.features])) * 1000;
      const bitrate = copy.bitrate ?? 64000;
      const over = bitrate > most && now?.bitrate !== bitrate;
      fields.bitrate = over ? most : bitrate;
      if (over) notes.push(`Its audio quality was ${bitrate / 1000} kbps; this server's boosts allow ${most / 1000} now.`);
      fields.user_limit = copy.user_limit ?? 0;
      fields.rtc_region = copy.rtc_region ?? null;
      fields.video_quality_mode = copy.video_quality_mode ?? 1;
    } else {
      fields.topic = copy.topic ?? null;
      fields.default_auto_archive_duration = copy.default_auto_archive_duration ?? null;
      fields.default_thread_rate_limit_per_user = copy.default_thread_rate_limit_per_user ?? 0;
    }
    if (FORUM_TYPES.has(copy.type)) {
      fields.available_tags = wantedTags(copy.available_tags ?? [], now?.available_tags ?? [], ids, readAt);
      const reaction = copy.default_reaction_emoji;
      const emoji = reaction?.emoji_id ? ids.emoji(reaction.emoji_id) : undefined;
      fields.default_reaction_emoji = !reaction
        ? null
        : reaction.emoji_id
          ? emoji
            ? { emoji_id: emoji, emoji_name: null }
            : null
          : reaction;
      if (reaction?.emoji_id && !emoji) notes.push("Its default reaction was an emoji that is gone.");
      fields.default_sort_order = copy.default_sort_order ?? null;
      if (copy.type === 15) fields.default_forum_layout = copy.default_forum_layout ?? 0;
      fields.flags = copy.flags ?? 0;
    }
  }
  if (overwrites.rolesGone > 0) {
    notes.push(`${overwrites.rolesGone} permission setting${overwrites.rolesGone === 1 ? "" : "s"} of roles that are gone ${overwrites.rolesGone === 1 ? "is" : "are"} left out.`);
  }
  if (overwrites.peopleGone > 0) {
    notes.push(`${overwrites.peopleGone} permission setting${overwrites.peopleGone === 1 ? "" : "s"} of people who left the server cannot be put back.`);
  }
  if (overwrites.letIn) notes.push("The bot itself is let in too: without that it would shut itself out for good.");
  return { fields, overwrites, notes };
}

// Whether a wanted value is what a channel has already.
export function sameField(field: string, wanted: unknown, now: unknown): boolean {
  if (field === "available_tags") return sameTags(wanted as CopiedTag[], (now as CopiedTag[] | undefined) ?? []);
  const plain = (v: unknown) => (v === undefined || v === "" ? null : v);
  return canonical(plain(wanted)) === canonical(plain(now));
}

// --- what points at channels, roles, and emoji ---

// References as they are now. One to something that is gone is dropped: a
// server can go on naming it, but Discord refuses it in anything new, and
// with it the whole rule or list.
function through(ids: readonly string[], map: (id: string) => string | undefined): string[] {
  return [...new Set(ids.flatMap((id) => map(id) ?? []))].sort();
}

export interface Listed {
  role(id: string): boolean;
  channel(id: string): boolean;
}

// Whether everyone sees a channel: what @everyone may do in the server, then
// the channel's own word on it.
export function seenByAll(everyone: string, base: bigint, list: readonly { id: string; allow: string; deny: string }[]): boolean {
  if ((base & P.Administrator) !== 0n) return true;
  const own = list.find((o) => o.id === everyone);
  return (((base & ~BigInt(own?.deny ?? 0)) | BigInt(own?.allow ?? 0)) & P.ViewChannel) !== 0n;
}

const LEAST_DEFAULTS = 7;
// `open` says whether everyone will see a channel. Discord takes no other as
// a default channel, and refuses all of onboarding over one.
export function wantedOnboarding(copy: CopiedOnboarding, ids: Ids, open: (liveId: string) => boolean = () => true): { doc: CopiedOnboarding; notes: string[] } {
  const notes: string[] = [];
  const prompts = copy.prompts.flatMap((p) => {
    const options = p.options.flatMap((o) => {
      const role_ids = through(o.role_ids, ids.role);
      const channel_ids = through(o.channel_ids, ids.channel);
      if (role_ids.length + channel_ids.length === 0) {
        notes.push(`The answer ${JSON.stringify(o.title)} is left out: the roles and channels it gave are gone.`);
        return [];
      }
      const emoji = o.emoji_id ? ids.emoji(o.emoji_id) : undefined;
      const lost = o.emoji_id !== null && !emoji;
      return [{ ...o, role_ids, channel_ids, emoji_id: emoji ?? null, emoji_name: lost ? null : o.emoji_name, emoji_animated: lost ? false : o.emoji_animated }];
    });
    return options.length > 0 ? [{ ...p, options }] : [];
  });
  const shown = through(copy.default_channel_ids, ids.channel);
  const defaults = shown.filter(open);
  const closed = shown.length - defaults.length;
  if (closed > 0) notes.push(`${closed} of its default channels ${closed === 1 ? "is" : "are"} left out: not everyone sees ${closed === 1 ? "it" : "them"}, and Discord takes no other.`);
  // Where only the default channels count, too few keep it from going on.
  const few = copy.enabled && copy.mode === 0 && copy.default_channel_ids.length >= LEAST_DEFAULTS && defaults.length < LEAST_DEFAULTS;
  if (few) notes.push(`It stays off: Discord turns it on only with at least ${LEAST_DEFAULTS} default channels.`);
  return {
    doc: { ...copy, enabled: copy.enabled && !few, default_channel_ids: defaults, prompts },
    notes,
  };
}

// Compared without the ids of questions and answers, which only Discord's
// own bookkeeping needs.
export function sameOnboarding(a: CopiedOnboarding, b: CopiedOnboarding): boolean {
  const key = (o: CopiedOnboarding) =>
    canonical({ ...o, prompts: o.prompts.map(({ id: _p, options, ...p }) => ({ ...p, options: options.map(({ id: _o, ...x }) => x) })) });
  return key(a) === key(b);
}

// The body Discord takes. A question still on the server keeps its id, and
// with it the answers members gave; a new one gets a placeholder.
export function onboardingBody(doc: CopiedOnboarding, now: CopiedOnboarding): Fields {
  const there = new Set(now.prompts.flatMap((p) => [p.id, ...p.options.map((o) => o.id)]));
  let next = 0;
  const idOf = (id: string) => (there.has(id) ? id : String(next++));
  return {
    enabled: doc.enabled,
    mode: doc.mode,
    default_channel_ids: doc.default_channel_ids,
    prompts: doc.prompts.map((p) => ({
      ...p,
      id: idOf(p.id),
      options: p.options.map(({ emoji_id, emoji_name, emoji_animated, description, ...o }) => ({
        ...o,
        id: idOf(o.id),
        ...(description ? { description } : {}),
        ...(emoji_id ? { emoji_id } : {}),
        ...(emoji_name ? { emoji_name } : {}),
        ...(emoji_id ? { emoji_animated } : {}),
      })),
    })),
  };
}

export function wantedWelcome(copy: CopiedWelcome, ids: Ids): { doc: CopiedWelcome; notes: string[] } {
  let gone = 0;
  const welcome_channels = copy.welcome_channels.flatMap((c) => {
    const [channel_id] = through([c.channel_id], ids.channel);
    if (!channel_id) {
      gone += 1;
      return [];
    }
    const emoji = c.emoji_id ? ids.emoji(c.emoji_id) : undefined;
    return [{ ...c, channel_id, emoji_id: emoji ?? null, emoji_name: c.emoji_id && !emoji ? null : c.emoji_name }];
  });
  return {
    doc: { ...copy, welcome_channels },
    notes: gone > 0 ? [`${gone} of its cards ${gone === 1 ? "is" : "are"} left out: the channel is gone.`] : [],
  };
}

export function wantedAutomod(copy: CopiedAutomodRule, ids: Ids): { rule: CopiedAutomodRule; notes: string[] } {
  const notes: string[] = [];
  const actions = copy.actions.flatMap((a) => {
    const at = a.metadata?.channel_id;
    if (typeof at !== "string") return [a];
    const [channel_id] = through([at], ids.channel);
    if (channel_id) return [{ ...a, metadata: { ...a.metadata, channel_id } }];
    notes.push("Its alerts are left out: the channel they went to is gone.");
    return [];
  });
  return {
    rule: {
      ...copy,
      actions,
      exempt_roles: through(copy.exempt_roles, ids.role),
      exempt_channels: through(copy.exempt_channels, ids.channel),
    },
    notes,
  };
}
