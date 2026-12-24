import { z } from "zod";
import { PermissionFlagsBits as P } from "discord-api-types/v10";
import { sameOverwriteList } from "../builder/categorySync.js";
import { settableInChannel } from "../discord/preflight.js";
import { quoted } from "../discord/names.js";

// Moving a channel into a category: whether it follows that category's
// permissions afterwards. Discord's own move keeps whatever the channel had,
// so a channel moved into a private category stays visible to everyone
// unless its permissions are made to match the category's. The Discord app
// asks; here the default does what the channel did before: one that followed
// its old category (or had no permissions of its own) follows the new one,
// and one with permissions of its own keeps them, with a warning when that
// leaves it visible in a category hidden from everyone.

export const syncPermissionsParam = z
  .boolean()
  .optional()
  .describe(
    "When moving into a category: true makes the channel follow that category's permissions (who can see and " +
      "post), false keeps its own. Default: follow the new category when the channel followed its old one or had " +
      "no permissions of its own."
  );

export interface OverwriteLite {
  id: string;
  type: number | string;
  allow: string;
  deny: string;
}

export interface ChannelForMove {
  id: string;
  name?: string | null;
  type: number;
  parent_id?: string | null;
  permission_overwrites?: OverwriteLite[];
}

// Whether a channel matches its category's permissions exactly (synced), or,
// outside any category, has none of its own.
export function followsCategory(channel: ChannelForMove, channels: readonly ChannelForMove[]): boolean {
  const parent = channel.parent_id ? channels.find((c) => c.id === channel.parent_id) : undefined;
  if (parent) return sameOverwriteList(channel.permission_overwrites, parent.permission_overwrites);
  return (channel.permission_overwrites ?? []).length === 0;
}

// Whether a permission list hides the channel from @everyone.
export function hiddenFromEveryone(overwrites: readonly OverwriteLite[] | undefined, guildId: string): boolean {
  const everyone = (overwrites ?? []).find((o) => o.id === guildId);
  return everyone ? (BigInt(everyone.deny) & P.ViewChannel) !== 0n : false;
}

export interface MoveDecision {
  // The channel follows the new category's permissions after the move.
  sync: boolean;
  // The permission list to give it when it does.
  overwrites?: OverwriteLite[];
  // Said with the result.
  warning?: string;
  // The move must not go ahead as asked.
  refusal?: string;
}

// ---- channel order
//
// Discord sorts channels by position within a group: the categories among
// themselves, and inside each category (or at the top level, above every
// category) the text-like channels, then the voice and stage ones below
// them, whatever their numbers say. Positions are not unique: two channels
// can share one, and Discord then sorts them by ID, so sending one channel's
// new position alone can leave it short of where it was asked to go. So a
// reorder here works out the whole group's order.
//
// A bot's channel list leaves out the channels it cannot see, and they hold
// positions too. Numbering the visible ones anew from 0 would push them
// about, so the visible ones trade the positions they already have: what
// sits in a gap between them stays in that gap.

export interface OrderChannel extends ChannelForMove {
  position: number;
}

const VOICE_LIKE = new Set([2, 13]);

export function sortGroup(c: Pick<ChannelForMove, "type" | "parent_id">): string {
  if (c.type === 4) return "categories";
  return `${c.parent_id ?? "top"}:${VOICE_LIKE.has(c.type) ? "voice" : "text"}`;
}

function bySortOrder(a: OrderChannel, b: OrderChannel): number {
  if (a.position !== b.position) return a.position - b.position;
  return BigInt(a.id) < BigInt(b.id) ? -1 : BigInt(a.id) > BigInt(b.id) ? 1 : 0;
}

export interface ReorderMove {
  id: string;
  // The category to move into: an ID, null for the top level, or undefined
  // to stay where it is.
  parent?: string | null;
  // Where it goes among its group, from 0 at the top.
  index: number;
}

// What to say when channels the bot cannot see sit where it put a channel:
// its own count of that group is short of what people see. Undefined when
// there are none, or nobody knows.
export function unseenInGroups(
  hidden: readonly { type: number; parent_id?: string | null }[] | undefined,
  placed: ReorderPlan["placed"]
): string | undefined {
  const groups = new Set(placed.map((p) => p.group));
  const n = hidden?.filter((c) => groups.has(sortGroup(c))).length ?? 0;
  if (n === 0) return undefined;
  return n === 1
    ? "1 channel the bot cannot see is among these too: it keeps its place and is not counted here."
    : `${n} channels the bot cannot see are among these too: they keep their places and are not counted here.`;
}

export interface ReorderPlan {
  // Each channel whose position or category changes, with its new values.
  updates: Array<{ id: string; position: number; parent_id?: string | null }>;
  // The groups the moves touched, in their new order.
  groups: Map<string, OrderChannel[]>;
  // Each moved channel's final place in its group (0-based) and the group's size.
  placed: Array<{ id: string; index: number; of: number; group: string; clamped: boolean }>;
}

export function planReorder(channels: readonly OrderChannel[], moves: readonly ReorderMove[]): ReorderPlan {
  const model = new Map(channels.map((c) => [c.id, { ...c }]));
  const groups = new Map<string, OrderChannel[]>();
  for (const c of model.values()) {
    if ([10, 11, 12].includes(c.type)) continue;
    const key = sortGroup(c);
    groups.set(key, [...(groups.get(key) ?? []), c]);
  }
  for (const list of groups.values()) list.sort(bySortOrder);
  const touched = new Set<string>();
  const clamped = new Set<string>();
  const originalParent = new Map(channels.map((c) => [c.id, c.parent_id ?? null]));
  for (const move of moves) {
    const c = model.get(move.id);
    if (!c) continue;
    const from = sortGroup(c);
    groups.set(from, (groups.get(from) ?? []).filter((x) => x.id !== c.id));
    touched.add(from);
    if (move.parent !== undefined && c.type !== 4) c.parent_id = move.parent;
    const to = sortGroup(c);
    const list = groups.get(to) ?? [];
    const index = Math.min(Math.max(0, move.index), list.length);
    if (index !== move.index) clamped.add(c.id);
    list.splice(index, 0, c);
    groups.set(to, list);
    touched.add(to);
  }
  const updates: ReorderPlan["updates"] = [];
  const affected = new Map<string, OrderChannel[]>();
  const before = new Map(channels.map((c) => [c.id, c]));
  for (const key of touched) {
    const list = groups.get(key) ?? [];
    affected.set(key, list);
    const stayed = list.map((c) => before.get(c.id)!).filter((c) => sortGroup(c) === key);
    // A group a channel only left, or that ends up as it was, is in order as
    // it stands.
    const asItStands = stayed.length === list.length && stayed.every((c, i) => i === 0 || bySortOrder(stayed[i - 1]!, c) < 0);
    // Otherwise the ones that stayed take their old positions in the new
    // order, and one that came in goes right behind the channel above it.
    // Where that leaves no room, the rest move down by one.
    const positions = stayed.map((c) => c.position).sort((a, b) => a - b);
    let last = -1;
    for (const c of list) {
      const was = before.get(c.id)!;
      const moved = (c.parent_id ?? null) !== (originalParent.get(c.id) ?? null);
      const position = asItStands ? was.position : Math.max(sortGroup(was) === key ? positions.shift()! : 0, last + 1);
      if (moved || was.position !== position) {
        updates.push({ id: c.id, position, ...(moved ? { parent_id: c.parent_id ?? null } : {}) });
      }
      c.position = last = position;
    }
  }
  const placed = moves
    .filter((m) => model.has(m.id))
    .map((m) => {
      const c = model.get(m.id)!;
      const group = sortGroup(c);
      const list = affected.get(group) ?? [];
      return { id: m.id, index: list.findIndex((x) => x.id === m.id), of: list.length, group, clamped: clamped.has(m.id) };
    });
  return { updates, groups: affected, placed };
}

// One channel in a reorder request to Discord.
export interface ReorderItem {
  id: string;
  position: number;
  parent_id?: string | null;
  lock_permissions?: boolean;
}

// The requests a reorder takes. Discord changes the category of only one
// channel per request: two in one are refused whole with "Only one channel
// can have a parent_id modified at a time" (seen live, 2026-12-09). So each
// move into another category is its own request, and the positions follow
// in one more. A reorder with at most one such move stays one request.
export function reorderRequests(items: readonly ReorderItem[]): ReorderItem[][] {
  const moves = items.filter((i) => i.parent_id !== undefined);
  if (moves.length <= 1) return [[...items]];
  return [...moves.map((m) => [m]), items.map(({ id, position }) => ({ id, position }))];
}

// What moving `channel` into `parent` (null: out of any category) does to its
// permissions. `botPermissions` is the bot's server-wide permissions: setting
// a channel's permission list needs Manage Roles, and without Administrator
// the bot can only allow or deny permissions it has itself.
export function decideMove(
  channel: ChannelForMove,
  parent: ChannelForMove | null,
  channels: readonly ChannelForMove[],
  guildId: string,
  syncArg: boolean | undefined,
  botPermissions: bigint
): MoveDecision {
  if (!parent || channel.type === 4) return { sync: false };
  const label = channel.type === 2 || channel.type === 13 ? quoted(channel.name ?? channel.id) : `#${channel.name ?? channel.id}`;
  const category = quoted(parent.name ?? parent.id);
  const wanted = syncArg ?? followsCategory(channel, channels);
  if (wanted) {
    const overwrites = (parent.permission_overwrites ?? []).map(({ id, type, allow, deny }) => ({ id, type, allow, deny }));
    const admin = (botPermissions & P.Administrator) !== 0n;
    const needed = overwrites.reduce((bits, o) => bits | BigInt(o.allow) | BigInt(o.deny), 0n);
    const canSet = admin || ((botPermissions & P.ManageRoles) !== 0n && (needed & ~settableInChannel(botPermissions)) === 0n);
    if (canSet) {
      const opens = hiddenFromEveryone(channel.permission_overwrites, guildId) && !hiddenFromEveryone(parent.permission_overwrites, guildId);
      return {
        sync: true,
        overwrites,
        ...(opens
          ? {
              warning:
                `Until now ${label} was hidden from everyone by its permissions. Those of ${category}, which it follows there, do not hide it. ` +
                "With sync_permissions false a channel keeps its own.",
            }
          : {}),
      };
    }
    const why =
      (botPermissions & P.ManageRoles) === 0n
        ? "the bot is missing the Manage Roles permission"
        : `the category's permissions include ones the bot does not have itself, which Discord does not let it hand out`;
    if (syncArg === true) {
      return { sync: false, refusal: `${label} cannot be made to follow ${category}'s permissions: ${why}. Nothing was moved.` };
    }
    return {
      sync: false,
      warning:
        `${label} keeps its own permissions, not ${category}'s: ${why}.` +
        (hiddenFromEveryone(parent.permission_overwrites, guildId) && !hiddenFromEveryone(channel.permission_overwrites, guildId)
          ? ` So it is NOT hidden the way ${category} is: everyone can still see it.`
          : ""),
    };
  }
  if (hiddenFromEveryone(parent.permission_overwrites, guildId) && !hiddenFromEveryone(channel.permission_overwrites, guildId)) {
    return {
      sync: false,
      warning:
        `${label} keeps its own permissions, so it is NOT hidden the way ${category} is: everyone can still see it. ` +
        "Move it again with sync_permissions true to have it follow the category's permissions.",
    };
  }
  return { sync: false };
}
