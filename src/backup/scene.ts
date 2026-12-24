import { DiscordAPIError, type REST } from "@discordjs/rest";
import { Routes } from "discord-api-types/v10";
import { ALL_PERMISSIONS, highestRole, type RoleLite } from "../discord/preflight.js";
import { loadAliases } from "../builder/records.js";
import type { Part, ServerCopy } from "./copy.js";
import { pairUp, type PlanInput } from "./plan.js";
import { readServer, type ReadResult } from "./read.js";
import { fileKeeper, hasFile } from "./store.js";

// Everything a plan needs to know about the server as it is this moment.

const AT_ONCE = 5;
// More named members than this are taken to still be there; Discord drops
// the settings of those who are not, and the run says so.
const MOST_LOOKED_UP = 200;
const MOST_NAMED = 50;

async function each<T>(items: readonly T[], work: (item: T) => Promise<void>): Promise<void> {
  const queue = [...items];
  await Promise.all(
    Array.from({ length: Math.min(AT_ONCE, queue.length) }, async () => {
      for (let next = queue.shift(); next !== undefined; next = queue.shift()) await work(next);
    })
  );
}

export async function lookAt(
  rest: REST,
  guildId: string,
  copy: ServerCopy,
  options: { parts?: ReadonlySet<Part>; fresh?: boolean; counts?: boolean } = {}
): Promise<{ read: ReadResult; input: PlanInput }> {
  const wants = (part: Part) => !options.parts || options.parts.has(part);
  const read = await readServer(rest, guildId, {
    files: fileKeeper(guildId),
    download: false,
    bans: copy.bans !== undefined && wants("bans"),
    memberRoles: copy.member_roles !== undefined && (wants("member_roles") || wants("bans")),
    currency: options.fresh === false ? "recent" : "fresh",
  });
  const now = read.copy;
  const liveRoles = read.guild.roles as RoleLite[];
  const administrator = read.permissions === ALL_PERMISSIONS;
  const aliases = loadAliases(guildId);
  const pairs = pairUp(copy, now, aliases);
  const people = new Map(read.people);

  // A channel that is not in the list was deleted, or is only out of the
  // bot's sight; made again, a hidden one would be there twice. Nothing is
  // hidden from an administrator.
  const hidden = new Set<string>();
  if (!administrator) {
    await each(copy.channels.filter((c) => !pairs.channels.has(c.id)), async (c) => {
      let at = c.id;
      for (let hops = 0; hops < 20 && aliases[at]; hops += 1) at = aliases[at]!;
      try {
        await rest.get(Routes.channel(at));
        // There after all: made visible a moment ago. Left for next time.
        hidden.add(c.id);
      } catch (err) {
        const gone = err instanceof DiscordAPIError && err.status === 404;
        if (!gone) hidden.add(c.id);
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
  if (now.member_roles) {
    for (const id of named) if (!(id in now.member_roles)) left.add(id);
  } else {
    await each([...named].slice(0, MOST_LOOKED_UP), async (id) => {
      try {
        const m = (await rest.get(Routes.guildMember(guildId, id))) as { nick?: string | null; user?: { username?: string; global_name?: string | null } };
        people.set(id, m.nick ?? m.user?.global_name ?? m.user?.username ?? id);
      } catch (err) {
        if (err instanceof DiscordAPIError && err.status === 404) left.add(id);
      }
    });
  }

  // Who the lifted bans were on: a backup keeps their IDs only.
  if (copy.bans && now.bans && wants("bans")) {
    const banned = new Set(now.bans.map((b) => b.id));
    await each(copy.bans.filter((b) => !banned.has(b.id) && !people.has(b.id)).slice(0, MOST_NAMED), async (b) => {
      try {
        const u = (await rest.get(Routes.user(b.id))) as { username?: string; global_name?: string | null };
        people.set(b.id, u.global_name ?? u.username ?? b.id);
      } catch {
        // Said by ID.
      }
    });
  }

  let holders: Record<string, number> | undefined;
  if (now.member_roles) {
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
      ...(holders ? { holders } : {}),
      hasFile: (sha) => hasFile(guildId, sha),
      ...(options.parts ? { parts: options.parts } : {}),
    },
  };
}
