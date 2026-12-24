import { DiscordAPIError, type REST } from "@discordjs/rest";
import { PermissionFlagsBits as P, Routes } from "discord-api-types/v10";
import { compareRolesLowToHigh, computeGuildPermissions, type RoleLite } from "../discord/preflight.js";
import { captureEmoji, captureImage, captureSound, captureSticker } from "../discord/images.js";
import { getBotUser, getChannels, type Currency } from "../discord/guildData.js";
import {
  canonical,
  CATEGORY,
  COMMUNITY,
  EDITABLE_FLAGS,
  FORUM_TYPES,
  IMAGE_SETTINGS,
  VOICE_TYPES,
  type CopiedAutomodRule,
  type CopiedChannel,
  type CopiedEmoji,
  type CopiedOnboarding,
  type CopiedRole,
  type CopiedScreening,
  type CopiedSettings,
  type CopiedSound,
  type CopiedSticker,
  type CopiedWelcome,
  type CopiedWidget,
  type Part,
  type ServerCopy,
} from "./copy.js";

// Reads a server into a copy: everything about how it is set up, at once.
// Scheduled events are not part of it. One made again would be another
// event without the people who meant to come, and Discord allows one read of
// them every ten seconds, which everything else would wait for.
//
// What cannot be read is written down with its reason. The rest of the code
// leans on that: a restore leaves such a part alone, since "the bot was not
// allowed to read the AutoMod rules" and "there were none" look the same in
// an empty list and mean opposite things.

type Raw = Record<string, unknown>;

// The pictures and sounds that belong to a copy, kept once each however
// many copies have them. `known` answers without a download.
export interface FileKeeper {
  known(key: string): string | undefined;
  keep(key: string, data: Buffer): string | undefined;
}

export const fileKey = {
  image: (field: string, hash: string) => `${field}:${hash}`,
  roleIcon: (hash: string) => `role-icon:${hash}`,
  emoji: (id: string) => `emoji:${id}`,
  sticker: (id: string) => `sticker:${id}`,
  sound: (id: string) => `sound:${id}`,
};

export interface ReadOptions {
  // Where the pictures and sounds are kept. What it does not have yet is
  // downloaded, unless download is false: then only what is known is filled
  // in, for a look at the server that is not kept.
  files?: FileKeeper;
  download?: boolean;
  bans?: boolean;
  memberRoles?: boolean;
  // How current the channel list has to be (guildData.ts).
  currency?: Currency;
}

// What only the reading knows, beside the copy.
export interface ReadResult {
  copy: ServerCopy;
  // The server as Discord sent it.
  guild: Raw;
  botRoles: string[];
  // The bot's permissions server-wide; every one of them for an administrator.
  permissions: bigint;
  // Channels with at least one message ever, by id.
  withMessages: Set<string>;
  // Names for members and banned people, for a sentence. Never stored.
  people: Map<string, string>;
}

const MAX_BANS = 10_000;
const MAX_MEMBERS = 100_000;
const PAGE = 1000;
const DOWNLOADS_AT_ONCE = 8;

// Discord's answers for "there is none": a server that never set one up.
const NO_WELCOME_SCREEN = 10069;
const NO_SCREENING = 10068;

function str(v: unknown): string | null {
  return typeof v === "string" && v !== "" ? v : null;
}

export function settingsOf(guild: Raw): CopiedSettings {
  const features = (guild.features as string[] | undefined) ?? [];
  return {
    name: String(guild.name ?? ""),
    description: str(guild.description),
    icon: str(guild.icon),
    banner: str(guild.banner),
    splash: str(guild.splash),
    discovery_splash: str(guild.discovery_splash),
    verification_level: Number(guild.verification_level ?? 0),
    explicit_content_filter: Number(guild.explicit_content_filter ?? 0),
    default_message_notifications: Number(guild.default_message_notifications ?? 0),
    afk_channel_id: str(guild.afk_channel_id),
    afk_timeout: Number(guild.afk_timeout ?? 300),
    system_channel_id: str(guild.system_channel_id),
    system_channel_flags: Number(guild.system_channel_flags ?? 0),
    rules_channel_id: str(guild.rules_channel_id),
    public_updates_channel_id: str(guild.public_updates_channel_id),
    safety_alerts_channel_id: str(guild.safety_alerts_channel_id),
    preferred_locale: String(guild.preferred_locale ?? "en-US"),
    premium_progress_bar_enabled: guild.premium_progress_bar_enabled === true,
    community: features.includes(COMMUNITY),
    vanity_url_code: str(guild.vanity_url_code),
  };
}

// Whose a managed role is: a bot's, an integration's, or the one boosters get.
function ownerOf(tags: Raw | undefined): string | undefined {
  if (!tags) return undefined;
  if (tags.bot_id) return `bot:${tags.bot_id}`;
  if (tags.integration_id) return `integration:${tags.integration_id}`;
  if ("premium_subscriber" in tags) return "boosters";
  return undefined;
}

export function roleOf(role: Raw): CopiedRole {
  const colors = (role.colors as Raw | undefined) ?? {};
  const owner = ownerOf(role.tags as Raw | undefined);
  return {
    id: String(role.id),
    name: String(role.name ?? ""),
    permissions: String(role.permissions ?? "0"),
    colors: {
      primary_color: Number(colors.primary_color ?? role.color ?? 0),
      secondary_color: (colors.secondary_color as number | null | undefined) ?? null,
      tertiary_color: (colors.tertiary_color as number | null | undefined) ?? null,
    },
    hoist: role.hoist === true,
    mentionable: role.mentionable === true,
    icon: str(role.icon),
    unicode_emoji: str(role.unicode_emoji),
    managed: role.managed === true,
    ...(owner ? { owner } : {}),
  };
}

export function channelOf(c: Raw): CopiedChannel {
  const type = Number(c.type ?? 0);
  const out: CopiedChannel = {
    id: String(c.id),
    type,
    name: String(c.name ?? ""),
    parent_id: str(c.parent_id),
    position: Number(c.position ?? 0),
    permission_overwrites: ((c.permission_overwrites as Raw[] | undefined) ?? [])
      .map((o) => ({ id: String(o.id), type: Number(o.type), allow: String(o.allow ?? "0"), deny: String(o.deny ?? "0") }))
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)),
  };
  if (type === CATEGORY) return out;
  out.nsfw = c.nsfw === true;
  out.rate_limit_per_user = Number(c.rate_limit_per_user ?? 0);
  if (VOICE_TYPES.has(type)) {
    out.bitrate = Number(c.bitrate ?? 64000);
    out.user_limit = Number(c.user_limit ?? 0);
    out.rtc_region = str(c.rtc_region);
    out.video_quality_mode = Number(c.video_quality_mode ?? 1);
    return out;
  }
  out.topic = str(c.topic);
  out.default_auto_archive_duration = (c.default_auto_archive_duration as number | null | undefined) ?? null;
  out.default_thread_rate_limit_per_user = Number(c.default_thread_rate_limit_per_user ?? 0);
  if (FORUM_TYPES.has(type)) {
    out.available_tags = ((c.available_tags as Raw[] | undefined) ?? []).map((t) => ({
      id: String(t.id),
      name: String(t.name ?? ""),
      moderated: t.moderated === true,
      emoji_id: str(t.emoji_id),
      emoji_name: str(t.emoji_name),
    }));
    const reaction = c.default_reaction_emoji as Raw | null | undefined;
    out.default_reaction_emoji =
      reaction && (reaction.emoji_id || reaction.emoji_name) ? { emoji_id: str(reaction.emoji_id), emoji_name: str(reaction.emoji_name) } : null;
    out.default_sort_order = (c.default_sort_order as number | null | undefined) ?? null;
    if (type === 15) out.default_forum_layout = Number(c.default_forum_layout ?? 0);
    out.flags = Number(c.flags ?? 0) & EDITABLE_FLAGS;
  }
  return out;
}

export function emojiOf(e: Raw): CopiedEmoji {
  return {
    id: String(e.id),
    name: String(e.name ?? ""),
    animated: e.animated === true,
    roles: [...((e.roles as string[] | undefined) ?? [])].sort(),
    managed: e.managed === true,
  };
}

export function stickerOf(s: Raw): CopiedSticker {
  return {
    id: String(s.id),
    name: String(s.name ?? ""),
    description: String(s.description ?? ""),
    tags: String(s.tags ?? ""),
    format_type: Number(s.format_type ?? 1),
  };
}

export function soundOf(s: Raw): CopiedSound {
  return {
    id: String(s.sound_id),
    name: String(s.name ?? ""),
    volume: Number(s.volume ?? 1),
    emoji_id: str(s.emoji_id),
    emoji_name: str(s.emoji_name),
  };
}

export function onboardingOf(o: Raw): CopiedOnboarding {
  return {
    enabled: o.enabled === true,
    mode: Number(o.mode ?? 0),
    default_channel_ids: [...((o.default_channel_ids as string[] | undefined) ?? [])].sort(),
    prompts: ((o.prompts as Raw[] | undefined) ?? []).map((p) => ({
      id: String(p.id),
      type: Number(p.type ?? 0),
      title: String(p.title ?? ""),
      single_select: p.single_select === true,
      required: p.required === true,
      in_onboarding: p.in_onboarding !== false,
      options: ((p.options as Raw[] | undefined) ?? []).map((x) => {
        const emoji = (x.emoji as Raw | null | undefined) ?? { id: x.emoji_id, name: x.emoji_name, animated: x.emoji_animated };
        return {
          id: String(x.id),
          title: String(x.title ?? ""),
          description: str(x.description),
          emoji_id: str(emoji.id),
          emoji_name: str(emoji.name),
          emoji_animated: emoji.animated === true,
          role_ids: [...((x.role_ids as string[] | undefined) ?? [])].sort(),
          channel_ids: [...((x.channel_ids as string[] | undefined) ?? [])].sort(),
        };
      }),
    })),
  };
}

export function welcomeOf(w: Raw, features: readonly string[]): CopiedWelcome {
  return {
    enabled: features.includes("WELCOME_SCREEN_ENABLED"),
    description: str(w.description),
    welcome_channels: ((w.welcome_channels as Raw[] | undefined) ?? []).map((c) => ({
      channel_id: String(c.channel_id),
      description: String(c.description ?? ""),
      emoji_id: str(c.emoji_id),
      emoji_name: str(c.emoji_name),
    })),
  };
}

export function screeningOf(s: Raw, features: readonly string[]): CopiedScreening {
  return {
    enabled: features.includes("MEMBER_VERIFICATION_GATE_ENABLED"),
    description: str(s.description),
    form_fields: ((s.form_fields as Raw[] | undefined) ?? []).map((f) =>
      Object.fromEntries(Object.entries(f).filter(([, v]) => v !== null && v !== undefined))
    ),
  };
}

export function automodOf(r: Raw): CopiedAutomodRule {
  const meta = Object.fromEntries(
    Object.entries((r.trigger_metadata as Raw | undefined) ?? {}).filter(([, v]) => v !== null && v !== undefined && !(Array.isArray(v) && v.length === 0))
  );
  return {
    id: String(r.id),
    name: String(r.name ?? ""),
    event_type: Number(r.event_type ?? 1),
    trigger_type: Number(r.trigger_type ?? 1),
    trigger_metadata: meta,
    actions: ((r.actions as Raw[] | undefined) ?? []).map((a) => {
      const metadata = Object.fromEntries(Object.entries((a.metadata as Raw | undefined) ?? {}).filter(([, v]) => v !== null && v !== undefined));
      return { type: Number(a.type), ...(Object.keys(metadata).length > 0 ? { metadata } : {}) };
    }),
    enabled: r.enabled === true,
    exempt_roles: [...((r.exempt_roles as string[] | undefined) ?? [])].sort(),
    exempt_channels: [...((r.exempt_channels as string[] | undefined) ?? [])].sort(),
  };
}

// Discord shows a rule of its own against mention spam on every Community
// server that has none. It cannot be changed or deleted, and goes away when
// a real one is made (seen live 2026-12-23), so it is not the server's.
const DISCORDS_OWN = "1008776202191634432";
export const automodRules = (list: Raw[]): CopiedAutomodRule[] => list.filter((r) => r.creator_id !== DISCORDS_OWN).map(automodOf);

export function widgetOf(w: Raw): CopiedWidget {
  return { enabled: w.enabled === true, channel_id: str(w.channel_id) };
}

// Why a part could not be read, in words that finish "not copied:".
function whyUnread(err: unknown, needs: string): string {
  if (err instanceof DiscordAPIError && (err.status === 403 || err.status === 404)) return `the bot needs ${needs} to read it`;
  return "Discord did not answer when it was read";
}

const SETTLED = Symbol("not there");

export async function readServer(rest: REST, guildId: string, options: ReadOptions = {}): Promise<ReadResult> {
  const startedAt = Date.now();
  const unread: ServerCopy["unread"] = {};
  const short: ServerCopy["short"] = {};
  const bot = await getBotUser(rest);

  // Server, channels, and the bot itself have to be there. Everything else
  // is read at the same time, and one part that fails does not stop the
  // others.
  const part = async <T>(name: Part, needs: string, read: () => Promise<T>, none?: { codes: number[]; value: T }): Promise<T | typeof SETTLED> => {
    try {
      return await read();
    } catch (err) {
      if (none && err instanceof DiscordAPIError && none.codes.includes(Number(err.code))) return none.value;
      unread[name] = whyUnread(err, needs);
      return SETTLED;
    }
  };
  const get = <T>(path: string, query?: URLSearchParams) => rest.get(path as `/${string}`, query ? { query } : undefined) as Promise<T>;

  const [guild, member] = await Promise.all([
    get<Raw>(Routes.guild(guildId)),
    get<{ roles: string[] }>(Routes.guildMember(guildId, bot.id)),
  ]);
  const features = (guild.features as string[] | undefined) ?? [];
  const rawRoles = (Array.isArray(guild.roles) ? guild.roles : await get<Raw[]>(Routes.guildRoles(guildId))) as Raw[];
  const permissions = computeGuildPermissions(member.roles, guildId, rawRoles as unknown as RoleLite[]);
  const can = (bit: bigint) => (permissions & bit) !== 0n;
  const manages = can(P.ManageGuild);
  // Not asked for when the bot is known not to have it: Discord counts
  // refusals.
  const managed = async <T>(name: Part, read: () => Promise<T>, none?: { codes: number[]; value: T }): Promise<T | typeof SETTLED> => {
    if (!manages) {
      unread[name] = "the bot needs Manage Server to read it";
      return SETTLED;
    }
    return part(name, "Manage Server", read, none);
  };

  const people = new Map<string, string>();
  const [rawChannels, rawEmojis, rawStickers, rawSounds, rawOnboarding, rawWelcome, rawScreening, rawAutomod, rawWidget, bans, memberRoles] =
    await Promise.all([
      getChannels(rest, guildId, options.currency) as unknown as Promise<Raw[]>,
      Array.isArray(guild.emojis) ? (guild.emojis as Raw[]) : part("emojis", "access to the server", () => get<Raw[]>(Routes.guildEmojis(guildId))),
      Array.isArray(guild.stickers) ? (guild.stickers as Raw[]) : part("stickers", "access to the server", () => get<Raw[]>(Routes.guildStickers(guildId))),
      part("sounds", "access to the server", async () => (await get<{ items?: Raw[] }>(Routes.guildSoundboardSounds(guildId))).items ?? []),
      part("onboarding", "Manage Server", () => get<Raw>(Routes.guildOnboarding(guildId))),
      managed("welcome_screen", () => get<Raw>(Routes.guildWelcomeScreen(guildId)), { codes: [NO_WELCOME_SCREEN], value: {} }),
      managed("rules_screening", () => get<Raw>(`/guilds/${guildId}/member-verification`), { codes: [NO_SCREENING], value: {} }),
      managed("automod", () => get<Raw[]>(Routes.guildAutoModerationRules(guildId))),
      managed("widget", () => get<Raw>(Routes.guildWidgetSettings(guildId))),
      options.bans ? readBans(rest, guildId, can(P.BanMembers), unread, short, people) : undefined,
      options.memberRoles ? readMemberRoles(rest, guildId, unread, short, people) : undefined,
    ]);

  const got = <T, U>(value: T | typeof SETTLED, shape: (v: T) => U): U | undefined => (value === SETTLED ? undefined : shape(value as T));
  const roles = [...rawRoles]
    .sort((a, b) => compareRolesLowToHigh({ id: String(a.id), position: Number(a.position) }, { id: String(b.id), position: Number(b.position) }))
    .map(roleOf);
  const channels = rawChannels.filter((c) => ![10, 11, 12].includes(Number(c.type))).map(channelOf).sort(bySeenOrder);

  const copy: ServerCopy = {
    format: 1,
    guild: guildId,
    name: String(guild.name ?? guildId),
    read_at: new Date(startedAt).toISOString(),
    bot: bot.id,
    unread,
    short,
    settings: settingsOf(guild),
    images: {},
    roles,
    channels,
    ...defined({
      emojis: got(rawEmojis, (l) => (l as Raw[]).map(emojiOf).sort(byId)),
      stickers: got(rawStickers, (l) => (l as Raw[]).map(stickerOf).sort(byId)),
      sounds: got(rawSounds, (l) => l.map(soundOf).sort(byId)),
      onboarding: got(rawOnboarding, onboardingOf),
      welcome_screen: got(rawWelcome, (w) => welcomeOf(w, features)),
      rules_screening: got(rawScreening, (s) => screeningOf(s, features)),
      automod: got(rawAutomod, (l) => automodRules(l).sort(byId)),
      widget: got(rawWidget, widgetOf),
      bans,
      member_roles: memberRoles,
    }),
  };
  if (options.files) await addFiles(guildId, copy, options.files, options.download !== false);
  return {
    copy,
    guild,
    botRoles: member.roles,
    permissions,
    withMessages: new Set(rawChannels.filter((c) => c.last_message_id).map((c) => String(c.id))),
    people,
  };
}

function defined<T extends object>(o: T): Partial<T> {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as Partial<T>;
}

const byId = (a: { id: string }, b: { id: string }) => (BigInt(a.id) < BigInt(b.id) ? -1 : 1);

// The order channels are listed in: by position, and by age where two share
// one. Groups (a category's text channels, its voice channels) are told
// apart where it matters.
export function bySeenOrder(a: { id: string; position: number }, b: { id: string; position: number }): number {
  return a.position - b.position || byId(a, b);
}

async function readBans(
  rest: REST,
  guildId: string,
  allowed: boolean,
  unread: ServerCopy["unread"],
  short: ServerCopy["short"],
  people: Map<string, string>
): Promise<ServerCopy["bans"]> {
  if (!allowed) {
    unread.bans = "the bot needs Ban Members to read them";
    return undefined;
  }
  const out: NonNullable<ServerCopy["bans"]> = [];
  let after = "0";
  try {
    for (;;) {
      const page = (await rest.get(Routes.guildBans(guildId), {
        query: new URLSearchParams({ limit: String(PAGE), after }),
      })) as Array<{ reason?: string | null; user: { id: string; username?: string; global_name?: string | null } }>;
      for (const b of page) {
        out.push({ id: b.user.id, reason: b.reason ?? null });
        people.set(b.user.id, b.user.global_name ?? b.user.username ?? b.user.id);
      }
      if (page.length < PAGE) return out;
      if (out.length >= MAX_BANS) {
        short.bans = `only the first ${MAX_BANS} bans were read`;
        return out;
      }
      after = page[page.length - 1]!.user.id;
    }
  } catch (err) {
    unread.bans = whyUnread(err, "Ban Members");
    return undefined;
  }
}

async function readMemberRoles(
  rest: REST,
  guildId: string,
  unread: ServerCopy["unread"],
  short: ServerCopy["short"],
  people: Map<string, string>
): Promise<ServerCopy["member_roles"]> {
  const out: NonNullable<ServerCopy["member_roles"]> = {};
  let after = "0";
  let seen = 0;
  try {
    for (;;) {
      const page = (await rest.get(Routes.guildMembers(guildId), {
        query: new URLSearchParams({ limit: String(PAGE), after }),
      })) as Array<{ nick?: string | null; roles: string[]; user?: { id: string; username?: string; global_name?: string | null } }>;
      for (const m of page) {
        if (!m.user) continue;
        // Everyone, those without a role too: who is in the server at all
        // is told by being in here.
        out[m.user.id] = [...m.roles].sort();
        people.set(m.user.id, m.nick ?? m.user.global_name ?? m.user.username ?? m.user.id);
      }
      seen += page.length;
      if (page.length < PAGE) return out;
      if (seen >= MAX_MEMBERS) {
        short.member_roles = `only the first ${MAX_MEMBERS} members were read`;
        return out;
      }
      after = page[page.length - 1]!.user?.id ?? after;
    }
  } catch (err) {
    unread.member_roles =
      err instanceof DiscordAPIError && err.status === 403
        ? "the bot needs the Server Members intent, turned on in the Discord Developer Portal, to read them"
        : whyUnread(err, "the Server Members intent");
    return undefined;
  }
}

// The pictures and sounds, fetched while Discord still serves them.
export async function addFiles(guildId: string, copy: ServerCopy, files: FileKeeper, download: boolean): Promise<void> {
  const wanted: Array<{ part: Part; key: string; load: () => Promise<string | undefined>; set: (sha: string) => void }> = [];
  for (const field of IMAGE_SETTINGS) {
    const hash = copy.settings[field];
    if (hash) wanted.push({ part: "settings", key: fileKey.image(field, hash), load: () => captureImage("server", guildId, guildId, field, hash), set: (sha) => (copy.images[field] = sha) });
  }
  for (const r of copy.roles) {
    if (r.icon) wanted.push({ part: "roles", key: fileKey.roleIcon(r.icon), load: () => captureImage("role", guildId, r.id, "icon", r.icon!), set: (sha) => (r.icon_file = sha) });
  }
  for (const e of copy.emojis ?? []) {
    if (!e.managed) wanted.push({ part: "emojis", key: fileKey.emoji(e.id), load: () => captureEmoji(e.id, e.animated), set: (sha) => (e.file = sha) });
  }
  for (const s of copy.stickers ?? []) {
    wanted.push({ part: "stickers", key: fileKey.sticker(s.id), load: () => captureSticker(s.id, s.format_type), set: (sha) => (s.file = sha) });
  }
  for (const s of copy.sounds ?? []) {
    wanted.push({ part: "sounds", key: fileKey.sound(s.id), load: () => captureSound(s.id), set: (sha) => (s.file = sha) });
  }
  const missed = new Map<Part, number>();
  const queue = [...wanted];
  const work = async () => {
    for (let next = queue.shift(); next; next = queue.shift()) {
      let sha = files.known(next.key);
      if (!sha && download) {
        const uri = await next.load().catch(() => undefined);
        sha = uri ? files.keep(next.key, Buffer.from(uri.slice(uri.indexOf(",") + 1), "base64")) : undefined;
      }
      if (sha) next.set(sha);
      else missed.set(next.part, (missed.get(next.part) ?? 0) + 1);
    }
  };
  await Promise.all(Array.from({ length: Math.min(DOWNLOADS_AT_ONCE, wanted.length) }, work));
  if (!download) return;
  for (const [name, n] of missed) {
    const what = name === "settings" ? "picture" : name === "roles" ? "role icon" : name === "sounds" ? "sound file" : "picture";
    copy.short[name] = `${n} ${what}${n === 1 ? "" : "s"} could not be saved, so ${n === 1 ? "it" : "they"} cannot be made again if deleted`;
  }
}

// Two copies hold the same when nothing but the time and who read it
// differs.
export function sameContent(a: ServerCopy, b: ServerCopy): boolean {
  return contentKey(a) === contentKey(b);
}

export function contentKey(copy: ServerCopy): string {
  const { read_at: _at, bot: _bot, ...content } = copy;
  return canonical(content);
}
