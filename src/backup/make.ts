import type { REST } from "@discordjs/rest";
import type { ServerConfig } from "../config.js";
import { getRestForToken } from "../discord/client.js";
import { setting, settingSource } from "../settings.js";
import type { ServerCopy } from "./copy.js";
import { addFiles, contentKey, readServer, type ReadResult } from "./read.js";
import {
  backupSettings,
  fileKeeper,
  freeLock,
  keepLock,
  listBackups,
  saveBackup,
  saveBackupSettings,
  saveDaily,
  serversWithDaily,
  sweepIfDue,
  sweepNowAndThen,
  takeLock,
  type Backup,
  type BackupKind,
} from "./store.js";

// Making copies: when asked, once a day where that is turned on, and by
// itself just before a restore or a big build.

export async function makeBackup(
  rest: REST,
  guildId: string,
  about: { kind: BackupKind; label?: string; why?: string; bans?: boolean; memberRoles?: boolean; spare?: string; read?: ServerCopy; seen?: (read: ReadResult) => void }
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
    about.seen?.(read);
  }
  files.save();
  const saved = keep(guildId, copy, about);
  // After it is saved, so that its files count as used.
  sweepIfDue(guildId);
  return saved;
}

function keep(guildId: string, copy: ServerCopy, about: { kind: BackupKind; label?: string; why?: string; spare?: string }): Backup {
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
  return whyNoCopies() === undefined;
}

// What keeps copies from being made by themselves, if anything does.
export function whyNoCopies(): string | undefined {
  if (!automaticCopies.on) return "this service does not make backups by itself";
  const value = setting("AUTO_BACKUPS")?.trim().toLowerCase();
  return value === "false" || value === "0" || value === "off" || value === "no" ? `${settingSource("AUTO_BACKUPS")}=${value} turns off backups made by themselves` : undefined;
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
// A copy that has not moved for this long is taken to be over; one under way
// says so every few seconds.
const LOCK_STALE_MS = 2 * 60_000;
const LOCK_KEPT_EVERY_MS = 10_000;
// After a failure, not again for this long.
const AFTER_TROUBLE_MS = 60 * 60_000;
// How long a call waits for a copy another process is making.
const WAIT_FOR_OTHER_MS = 20_000;
const LOOK_EVERY_MS = 250;

export type Trouble = { at: string; what: string };
// The last thing that went wrong, by server. Kept here too: when the disk is
// the trouble, it cannot be written down.
const troubles = new Map<string, Trouble>();

export function lastTrouble(guildId: string): Trouble | undefined {
  const [here, saved] = [troubles.get(guildId), backupSettings(guildId).last_problem];
  return here && (!saved || here.at > saved.at) ? here : saved;
}

const line = (err: unknown) => (err instanceof Error ? err.message.split("\n")[0]!.slice(0, 200) : String(err));

function noteTrouble(guildId: string, err: unknown): void {
  const trouble = { at: new Date(Date.now()).toISOString(), what: line(err) };
  troubles.set(guildId, trouble);
  try {
    saveBackupSettings(guildId, { last_problem: trouble });
  } catch {
    // Said from memory while this runs.
  }
}

export function forgetTrouble(guildId: string): void {
  troubles.delete(guildId);
}

export function dailyDue(guildId: string, now: Date = new Date(Date.now())): boolean {
  const s = backupSettings(guildId);
  if (!s.daily) return false;
  if (s.last_daily && dayOf(new Date(s.last_daily)) === dayOf(now)) return false;
  const last = lastTrouble(guildId);
  return !(last && Math.abs(now.getTime() - Date.parse(last.at)) < AFTER_TROUBLE_MS);
}

// Today's copy, unless it is made already. Whoever asks while one is being
// made waits for it: a change that went ahead would end up in the copy that
// is meant to be from before it. Never throws; what went wrong is kept and
// said by list_backups.
const underWay = new Map<string, Promise<Backup | undefined>>();
export function dailyBackup(rest: REST, guildId: string): Promise<Backup | undefined> {
  const running = underWay.get(guildId);
  if (running) return running;
  if (!dailyDue(guildId)) return Promise.resolve(undefined);
  const run = makeDaily(rest, guildId).finally(() => underWay.delete(guildId));
  underWay.set(guildId, run);
  return run;
}

async function makeDaily(rest: REST, guildId: string): Promise<Backup | undefined> {
  let keeping: NodeJS.Timeout | undefined;
  try {
    for (const until = Date.now() + WAIT_FOR_OTHER_MS; !takeLock(guildId, "daily", LOCK_STALE_MS); ) {
      if (Date.now() > until) return undefined;
      await new Promise((resolve) => setTimeout(resolve, LOOK_EVERY_MS));
    }
    keeping = setInterval(() => keepLock(guildId, "daily"), LOCK_KEPT_EVERY_MS);
    keeping.unref();
    // Another copy of this server may have made it a moment ago.
    if (!dailyDue(guildId)) return undefined;
    const backup = await makeBackup(rest, guildId, { kind: "daily" });
    saveBackupSettings(guildId, { last_daily: new Date(Date.now()).toISOString(), last_problem: undefined });
    forgetTrouble(guildId);
    return backup;
  } catch (err) {
    noteTrouble(guildId, err);
    return undefined;
  } finally {
    if (keeping) {
      clearInterval(keeping);
      freeLock(guildId, "daily");
    }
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
    if (busy) return;
    busy = true;
    try {
      sweepNowAndThen();
      if (!copiesByItself()) return;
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
