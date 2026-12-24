import { DiscordAPIError, type REST } from "@discordjs/rest";
import { Routes } from "discord-api-types/v10";
import { ALL_PERMISSIONS, highestRole, type RoleLite } from "../discord/preflight.js";
import { loadAliases } from "../builder/records.js";
import type { Part, ServerCopy } from "./copy.js";
import { pairUp, type PlanInput } from "./plan.js";
import { readServer, type ReadResult } from "./read.js";
import { captureEmoji, captureSound, captureSticker } from "../discord/images.js";
import { fileKeeper, hasFile, hashOf as shaOf } from "./store.js";

// Everything a plan needs to know about the server as it is this moment.

const AT_ONCE = 5;
// More named members than this are taken to still be there; Discord drops
// the settings of those who are not, and the run says so.
const MOST_LOOKED_UP = 200;
const MOST_NAMED = 50;
// Up to this many lifted bans are looked up one by one where a server has
// more bans than are read.
const MOST_BANS_CHECKED = 100;

async function each<T>(items: readonly T[], work: (item: T) => Promise<void>): Promise<void> {
  const queue = [...items];
  await Promise.all(
    Array.from({ length: Math.min(AT_ONCE, queue.length) }, async () => {
      for (let next = queue.shift(); next !== undefined; next = queue.shift()) await work(next);
    })
  );
}

// An emoji, sticker, or sound that is gone, and one of its name that is
// there: whether it is the same picture made again by hand, or something
// else under the old name, only the file tells.
const MOST_FETCHED = 30;
async function fetchLookAlikes(copy: ServerCopy, now: ServerCopy, pairs: ReturnType<typeof pairUp>): Promise<void> {
  type Item = { id: string; file?: string };
  const jobs: Array<{ item: Item; load: () => Promise<string | undefined> }> = [];
  const add = <T extends Item>(then: readonly T[] | undefined, list: readonly T[] | undefined, map: ReadonlyMap<string, string>, load: (x: T) => Promise<string | undefined>) => {
    for (const c of then ?? []) {
      const item = pairs.remade.has(c.id) ? list?.find((x) => x.id === map.get(c.id)) : undefined;
      if (item && c.file && !item.file) jobs.push({ item, load: () => load(item) });
    }
  };
  add(copy.emojis, now.emojis, pairs.emojis, (e) => captureEmoji(e.id, e.animated));
  add(copy.stickers, now.stickers, pairs.stickers, (s) => captureSticker(s.id, s.format_type));
  add(copy.sounds, now.sounds, pairs.sounds, (s) => captureSound(s.id));
  await each(jobs.slice(0, MOST_FETCHED), async ({ item, load }) => {
    const uri = await load().catch(() => undefined);
    if (uri) item.file = shaOf(Buffer.from(uri.slice(uri.indexOf(",") + 1), "base64"));
  });
}

// Every channel a copy points at.
function namedChannels(copy: ServerCopy): Set<string> {
  const s = copy.settings;
  return new Set(
    [
      s.afk_channel_id, s.system_channel_id, s.rules_channel_id, s.public_updates_channel_id, s.safety_alerts_channel_id,
      ...copy.channels.map((c) => c.parent_id),
      ...(copy.automod ?? []).flatMap((r) => [...r.exempt_channels, ...r.actions.map((a) => a.metadata?.channel_id)]),
      ...(copy.onboarding?.default_channel_ids ?? []),
      ...(copy.onboarding?.prompts ?? []).flatMap((p) => p.options.flatMap((o) => o.channel_ids)),
      ...(copy.welcome_screen?.welcome_channels ?? []).map((c) => c.channel_id),
      copy.widget?.channel_id,
    ].filter((id): id is string => typeof id === "string")
  );
}

export async function lookAt(
  rest: REST,
  guildId: string,
  copy: ServerCopy,
  // `also` reads the bans and members' roles too, for a copy of the server as
  // it is, whether or not this one has them.
  options: { parts?: ReadonlySet<Part>; fresh?: boolean; counts?: boolean; also?: { bans: boolean; memberRoles: boolean } } = {}
): Promise<{ read: ReadResult; input: PlanInput }> {
  const wants = (part: Part) => !options.parts || options.parts.has(part);
  const read = await readServer(rest, guildId, {
    files: fileKeeper(guildId),
    download: false,
    bans: (copy.bans !== undefined && wants("bans")) || options.also?.bans === true,
    memberRoles: (copy.member_roles !== undefined && (wants("member_roles") || wants("bans"))) || options.also?.memberRoles === true,
    currency: options.fresh === false ? "recent" : "fresh",
  });
  const now = read.copy;
  const liveRoles = read.guild.roles as RoleLite[];
  const administrator = read.permissions === ALL_PERMISSIONS;
  const aliases = loadAliases(guildId);
  const pairs = pairUp(copy, now, aliases);
  await fetchLookAlikes(copy, now, pairs);
  const people = new Map(read.people);

  // A channel that is not in the list was deleted, or is only out of the
  // bot's sight; made again, a hidden one would be there twice. Nothing is
  // hidden from an administrator.
  const hidden = new Map<string, string>();
  if (!administrator) {
    // Channels only named in the copy were out of sight when it was made.
    const listed = new Set(copy.channels.map((c) => c.id));
    const seen = new Set(now.channels.map((c) => c.id));
    const unseen = [...namedChannels(copy)].filter((id) => !listed.has(id) && !seen.has(id)).slice(0, MOST_LOOKED_UP);
    await each([...copy.channels.filter((c) => !pairs.channels.has(c.id)).map((c) => c.id), ...unseen], async (id) => {
      let at = id;
      for (let hops = 0; hops < 20 && aliases[at]; hops += 1) at = aliases[at]!;
      try {
        await rest.get(Routes.channel(at));
        // There after all: made visible a moment ago. Left for next time.
        hidden.set(id, at);
      } catch (err) {
        const gone = err instanceof DiscordAPIError && err.status === 404;
        if (!gone) hidden.set(id, at);
      }
    });
  }

  // People a channel had a setting for and who are not named there now may
  // have left the server.
  const left = new Set<string>();
  const nowChannels = new Map(now.channels.map((c) => [c.id, c]));
  const named = new Set<string>();
  for (const c of copy.channels) {
    const there = new Set((nowChannels.get(pairs.channels.get(c.id) ?? "")?.permission_overwrites ?? []).map((o) => o.id));
    for (const o of c.permission_overwrites) if (o.type === 1 && !there.has(o.id) && o.id !== read.copy.bot) named.add(o.id);
  }
  if (now.member_roles && !now.short.member_roles) {
    for (const id of named) if (!(id in now.member_roles)) left.add(id);
  } else {
    await each([...named].filter((id) => !(id in (now.member_roles ?? {}))).slice(0, MOST_LOOKED_UP), async (id) => {
      try {
        const m = (await rest.get(Routes.guildMember(guildId, id))) as { nick?: string | null; user?: { username?: string; global_name?: string | null } };
        people.set(id, m.nick ?? m.user?.global_name ?? m.user?.username ?? id);
      } catch (err) {
        if (err instanceof DiscordAPIError && err.status === 404) left.add(id);
      }
    });
  }

  // Who the lifted bans were on: a backup keeps their IDs only. Some may be
  // back in the server, which a new ban would take them out of.
  const present = new Set<string>();
  const lifted = new Set<string>();
  if (copy.bans && now.bans && wants("bans")) {
    const banned = new Set(now.bans.map((b) => b.id));
    const maybe = copy.bans.filter((b) => !banned.has(b.id));
    // Past what is read of a long list, a ban that is still there looks
    // lifted, and undoing the restore would then lift it.
    if (now.short.bans) {
      await each(maybe.slice(0, MOST_BANS_CHECKED), async (b) => {
        try {
          await rest.get(Routes.guildBan(guildId, b.id));
        } catch (err) {
          if (err instanceof DiscordAPIError && err.status === 404) lifted.add(b.id);
        }
      });
    }
    await each(maybe.filter((b) => (!now.short.bans || lifted.has(b.id)) && !people.has(b.id)).slice(0, MOST_NAMED), async (b) => {
      try {
        if (!now.member_roles || now.short.member_roles) {
          const m = (await rest.get(Routes.guildMember(guildId, b.id))) as { nick?: string | null; user?: { username?: string; global_name?: string | null } };
          present.add(b.id);
          people.set(b.id, m.nick ?? m.user?.global_name ?? m.user?.username ?? b.id);
          return;
        }
      } catch {
        // Not in the server.
      }
      try {
        const u = (await rest.get(Routes.user(b.id))) as { username?: string; global_name?: string | null };
        people.set(b.id, u.global_name ?? u.username ?? b.id);
      } catch {
        // Said by ID.
      }
    });
  }

  let holders: Record<string, number> | undefined;
  if (now.member_roles && !now.short.member_roles) {
    holders = {};
    for (const list of Object.values(now.member_roles)) for (const r of list) holders[r] = (holders[r] ?? 0) + 1;
    for (const r of now.roles) holders[r.id] ??= 0;
  } else if (options.counts !== false) {
    // Discord gives these counts three times in two minutes; after that they
    // are not said.
    holders = await (rest.get(Routes.guildRoleMemberCounts(guildId)) as Promise<Record<string, number>>).catch(() => undefined);
  }

  return {
    read,
    input: {
      copy,
      now,
      scene: {
        guildId,
        bot: { id: now.bot, roles: read.botRoles },
        permissions: read.permissions,
        administrator,
        roles: liveRoles,
        known: new Set([guildId, ...pairs.roles.values()]),
        left,
        features: (read.guild.features as string[] | undefined) ?? [],
        boosts: Number(read.guild.premium_tier ?? 0),
      },
      botTop: highestRole(read.botRoles, liveRoles),
      liveRoles,
      aliases,
      hidden,
      withMessages: read.withMessages,
      people,
      present,
      lifted,
      ...(holders ? { holders } : {}),
      hasFile: (sha) => hasFile(guildId, sha),
      ...(options.parts ? { parts: options.parts } : {}),
    },
  };
}
