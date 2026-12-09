import { PermissionFlagsBits } from "discord-api-types/v10";
import { computeChannelPermissions, type RoleLite } from "../discord/preflight.js";
import type { Overwrite } from "./records.js";

// The order to write one channel's permission settings in so the bot keeps
// View Channel and Manage Permissions there after every write: a write
// that took them away partway left the rest refused ("Missing Access") and
// the channel closed to the bot, which then could not put it right (seen
// live 2026-12-09 as a bot without Administrator: undoing a move into a
// private category deleted the bot's own allow before @everyone's deny).
//
// Each step takes the first write that keeps the bot's access. That can
// reach a point where no single write does while some other order would
// have kept it throughout (a bot with several roles, each allowing part of
// what it needs), so then every order is tried; a channel has few writes.
// When no order keeps it, the steps go as first found.
const MAX_SEARCHED = 10;

export function permissionWriteOrder<T extends { put?: Overwrite; remove?: string }>(
  writes: readonly T[],
  current: readonly Overwrite[],
  bot: { id: string; roles: string[] } | undefined,
  guildId: string,
  roles: readonly RoleLite[]
): T[] {
  if (!bot) return [...writes];
  const NEED = PermissionFlagsBits.ViewChannel | PermissionFlagsBits.ManageRoles;
  const keeps = (list: readonly Overwrite[]) =>
    (computeChannelPermissions(bot.id, bot.roles, guildId, [...roles], list.map((o) => ({ ...o, type: Number(o.type) }))) & NEED) === NEED;
  const apply = (list: readonly Overwrite[], w: T): Overwrite[] => {
    if (w.put) return [...list.filter((o) => o.id !== w.put!.id), w.put];
    return list.filter((o) => o.id !== w.remove);
  };

  let now = [...current];
  const left = [...writes];
  const out: T[] = [];
  let keptThroughout = true;
  while (left.length > 0) {
    const found = left.findIndex((w) => keeps(apply(now, w)));
    if (found < 0) keptThroughout = false;
    const [w] = left.splice(Math.max(0, found), 1);
    out.push(w!);
    now = apply(now, w!);
  }
  if (keptThroughout || writes.length > MAX_SEARCHED) return out;

  // Every order, depth first, remembering the sets of writes left from
  // which none works (the state depends only on which are done).
  const dead = new Set<number>();
  const search = (mask: number, list: readonly Overwrite[]): T[] | null => {
    if (mask === 0) return [];
    if (dead.has(mask)) return null;
    for (let i = 0; i < writes.length; i++) {
      if (!(mask & (1 << i))) continue;
      const next = apply(list, writes[i]!);
      if (!keeps(next)) continue;
      const rest = search(mask & ~(1 << i), next);
      if (rest) return [writes[i]!, ...rest];
    }
    dead.add(mask);
    return null;
  };
  return search((1 << writes.length) - 1, current) ?? out;
}
