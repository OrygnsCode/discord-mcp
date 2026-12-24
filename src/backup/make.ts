import type { REST } from "@discordjs/rest";
import type { ServerConfig } from "../config.js";
import { getRestForToken } from "../discord/client.js";
import { setting } from "../settings.js";
import type { ServerCopy } from "./copy.js";
import { addFiles, contentKey, readServer } from "./read.js";
import {
  backupSettings,
  fileKeeper,
  freeLock,
  listBackups,
  saveBackup,
  saveBackupSettings,
  saveDaily,
  serversWithDaily,
  takeLock,
  type Backup,
  type BackupKind,
} from "./store.js";

// Making copies: when asked, once a day where that is turned on, and by
// itself just before a restore or a big build.

export async function makeBackup(
  rest: REST,
  guildId: string,
  about: { kind: BackupKind; label?: string; why?: string; bans?: boolean; memberRoles?: boolean; spare?: string; read?: ServerCopy }
): Promise<Backup> {
  const choices = backupSettings(guildId);
  const files = fileKeeper(guildId);
  let copy = about.read;
  if (copy) {
    // Read a moment ago, without its pictures and sounds.
    copy = structuredClone(copy);
    await addFiles(guildId, copy, files, true);
  } else {
    const read = await readServer(rest, guildId, {
      files,
      bans: about.bans ?? choices.bans,
      memberRoles: about.memberRoles ?? choices.member_roles,
      // What is kept should be the server as it is this moment.
      currency: about.kind === "daily" ? "recent" : "fresh",
    });
    copy = read.copy;
  }
  files.save();
  if (about.kind === "daily") return saveDaily(guildId, copy);
  if (about.kind === "before") {
    // The newest copy may already be exactly this.
    const newest = listBackups(guildId)[0];
    if (newest && contentKey(newest.copy) === contentKey(copy)) return newest;
  }
  return saveBackup(guildId, copy, { kind: about.kind, ...(about.label ? { label: about.label } : {}), ...(about.why ? { why: about.why } : {}), ...(about.spare ? { spare: about.spare } : {}) });
}

// Copies made without being asked for. On unless turned off, and a service
// that has not told its users about them keeps them off.
export const automaticCopies = { on: true };

export function copiesByItself(): boolean {
  const value = setting("AUTO_BACKUPS")?.trim().toLowerCase();
  return automaticCopies.on && !(value === "false" || value === "0" || value === "off" || value === "no");
}

// The copy just before a big change. One that fails never stops the change;
// the result says there is none.
export async function backupBefore(rest: REST, guildId: string, why: string, more: { spare?: string; read?: ServerCopy } = {}): Promise<{ backup?: Backup; warning?: string }> {
  if (!copiesByItself()) return {};
  try {
    return { backup: await makeBackup(rest, guildId, { kind: "before", why, ...more }) };
  } catch (err) {
    return { warning: `No backup could be made first: ${err instanceof Error ? err.message.split("\n")[0] : String(err)}` };
  }
}

// --- once a day ---

// A day as the person at this computer counts them.
const dayOf = (at: Date) => `${at.getFullYear()}-${at.getMonth() + 1}-${at.getDate()}`;
const LOCK_STALE_MS = 10 * 60_000;
// After a failure, not again for this long.
const AFTER_TROUBLE_MS = 60 * 60_000;

export function dailyDue(guildId: string, now: Date = new Date(Date.now())): boolean {
  const s = backupSettings(guildId);
  if (!s.daily) return false;
  if (s.last_daily && dayOf(new Date(s.last_daily)) === dayOf(now)) return false;
  return !(s.last_problem && now.getTime() - Date.parse(s.last_problem.at) < AFTER_TROUBLE_MS);
}

// Today's copy, unless it is made already or somebody is making it.
export async function dailyBackup(rest: REST, guildId: string): Promise<Backup | undefined> {
  if (!dailyDue(guildId) || !takeLock(guildId, "daily", LOCK_STALE_MS)) return undefined;
  try {
    // Another copy of this server may have made it a moment ago.
    if (!dailyDue(guildId)) return undefined;
    const backup = await makeBackup(rest, guildId, { kind: "daily" });
    saveBackupSettings(guildId, { last_daily: new Date(Date.now()).toISOString(), last_problem: undefined });
    return backup;
  } catch (err) {
    saveBackupSettings(guildId, { last_problem: { at: new Date(Date.now()).toISOString(), what: err instanceof Error ? err.message.split("\n")[0]!.slice(0, 200) : String(err) } });
    return undefined;
  } finally {
    freeLock(guildId, "daily");
  }
}

const CHECK_EVERY_MS = 15 * 60_000;
const FIRST_CHECK_MS = 10_000;
let timer: NodeJS.Timeout | undefined;

// While the server runs, each day's copies are made without waiting for a
// call. Whatever goes wrong is kept with the server's settings and said by
// list_backups.
export function startDailyBackups(config: ServerConfig, delays = { first: FIRST_CHECK_MS, every: CHECK_EVERY_MS }): void {
  if (timer || config.bots.length === 0) return;
  let busy = false;
  const check = async () => {
    if (busy || !copiesByItself()) return;
    busy = true;
    try {
      for (const guildId of serversWithDaily()) {
        if (config.allowedServers && !config.allowedServers.has(guildId)) continue;
        const bot = config.bots.find((b) => b.name === backupSettings(guildId).bot) ?? config.bots.find((b) => b.isDefault) ?? config.bots[0]!;
        await dailyBackup(getRestForToken(bot.token), guildId);
      }
    } catch (err) {
      console.error(`discord-mcp backups: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      busy = false;
    }
  };
  const first = setTimeout(() => void check(), delays.first);
  first.unref();
  timer = setInterval(() => void check(), delays.every);
  timer.unref();
}

export function stopDailyBackups(): void {
  if (timer) clearInterval(timer);
  timer = undefined;
}
