import { PermissionFlagsBits } from "discord-api-types/v10";
import { computeChannelPermissions, type RoleLite } from "../discord/preflight.js";
import type { Overwrite } from "./records.js";

// The order to write one channel's permission settings in so the bot keeps
// View Channel and Manage Permissions there after every write: a write
// that took them away partway left the rest refused ("Missing Access") and
// the channel closed to the bot, which then could not put it right (seen
// live 2026-12-09 as a bot without Administrator: undoing a move into a
// private category deleted the bot's own allow before @everyone's deny).
// Each step takes the first write that keeps the bot's access; when none
// does, the next in line goes, as before.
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
  while (left.length > 0) {
    const i = Math.max(0, left.findIndex((w) => keeps(apply(now, w))));
    const [w] = left.splice(i, 1);
    out.push(w!);
    now = apply(now, w!);
  }
  return out;
}
