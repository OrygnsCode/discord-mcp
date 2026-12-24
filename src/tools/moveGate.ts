import { Routes } from "discord-api-types/v10";
import type { APIGuildMember } from "discord-api-types/v10";
import type { REST } from "@discordjs/rest";
import { sameOverwriteList } from "../builder/categorySync.js";
import {
  channelLabel,
  grantLines,
  grantPhrase,
  grantsAcross,
  grantsKey,
  hasGrants,
  holderVariants,
  noGrants,
  type Grants,
  type Holder,
  type Scene,
} from "../discord/grants.js";
import { getBotUser } from "../discord/guildData.js";
import { gateDestructive } from "../safety.js";
import type { ChannelForMove, OverwriteLite } from "./categoryMove.js";
import { rolesNow } from "./grantGate.js";

// A channel that takes on a category's permissions can open: one hidden
// until now is seen by whoever the category lets in. That is handing out
// access like any other way of doing it, so it waits for a yes too.

// More named members than this are judged as if they had no roles.
const MOST_MEMBERS = 10;

export interface PermissionsTaken {
  channel: ChannelForMove;
  overwrites: OverwriteLite[] | undefined;
}

// What the channels' new permission lists give anyone: people with no role,
// with any one role, and the members a list names. The bot itself does not
// count, nor does any other bot's own role.
export async function accessFromMove(
  rest: REST,
  guildId: string,
  all: readonly ChannelForMove[],
  taken: readonly PermissionsTaken[]
): Promise<Grants> {
  const changed = taken.filter((t) => t.overwrites !== undefined && !sameOverwriteList(t.channel.permission_overwrites, t.overwrites));
  if (changed.length === 0) return noGrants();
  const [roles, bot] = await Promise.all([rolesNow(rest, guildId), getBotUser(rest)]);
  const people = roles.filter((r) => r.tags?.bot_id === undefined);
  const next = new Map(changed.map((t) => [t.channel.id, t.overwrites!]));
  const scene = (channels: readonly ChannelForMove[]): Scene =>
    ({ guildId, roles: people, channels }) as unknown as Scene;
  const before = scene(all);
  const after = scene(all.map((c) => (next.has(c.id) ? { ...c, permission_overwrites: next.get(c.id) } : c)));
  const named = new Set(
    changed
      .flatMap((t) => [...(t.channel.permission_overwrites ?? []), ...t.overwrites!])
      .filter((o) => Number(o.type) === 1 && o.id !== bot.id)
      .map((o) => o.id)
  );
  // A named member may see the channel already through a role, so their
  // roles are read. One who left has nothing to gain.
  const members = await Promise.all(
    [...named].slice(0, MOST_MEMBERS).map(async (memberId): Promise<Holder | undefined> => {
      try {
        const member = (await rest.get(Routes.guildMember(guildId, memberId))) as APIGuildMember;
        return { memberId, roleIds: member.roles };
      } catch {
        return undefined;
      }
    })
  );
  const holders: Holder[] = [
    ...holderVariants(before, []).map((roleIds) => ({ roleIds })),
    ...members.filter((m) => m !== undefined),
    ...[...named].slice(MOST_MEMBERS).map((memberId) => ({ memberId, roleIds: [] })),
  ];
  return grantsAcross(before, after, holders.map((h) => ({ before: h, after: h })), next.keys());
}

// The confirmation for a move that opens a channel; null when it opens
// nothing and goes ahead at once. `args` is all the call would do, so a
// token is good for exactly that.
export function gateMove(input: {
  tool: string;
  grants: Grants;
  moved: readonly PermissionsTaken[];
  category: string;
  args: Record<string, unknown>;
  confirmToken: string | undefined;
  note: string;
}): ReturnType<typeof gateDestructive> {
  if (!hasGrants(input.grants)) return null;
  const opened = input.moved.map((m) => channelLabel(m.channel)).join(", ");
  return gateDestructive({
    tool: input.tool,
    args: {
      ...input.args,
      permissions: input.moved.map((m) => [m.channel.id, m.overwrites]),
      grants: grantsKey(input.grants),
    },
    confirmToken: input.confirmToken,
    previewSummary:
      `Following the permissions of ${input.category}, ${opened} would let people who cannot now ${grantPhrase(input.grants)}.`,
    note: input.note,
    dialogLines: grantLines(input.grants),
    previewDetails: { channels: input.moved.map((m) => ({ id: m.channel.id, name: m.channel.name })), grants: grantLines(input.grants) },
  });
}

export const MOVE_ASKS =
  "A move that would let people see a channel hidden from them now, or give them moderator powers in it, needs confirming";
