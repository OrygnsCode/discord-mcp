import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  existsSync,
  linkSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { dataDir } from "../home.js";
import { whileHeld } from "../fsRetry.js";
import { sniffType, toDataUri } from "../discord/images.js";
import { contentKey, type FileKeeper } from "./read.js";
import type { Part, ServerCopy } from "./copy.js";

// Where backups live: a folder per server in the data folder, one
// compressed file per copy, and the pictures and sounds beside them, each
// kept once however many copies have it.
//
// Three kinds are kept apart, each with its own room, so that daily copies
// never push out one made by hand:
//   hand    asked for; never removed on its own
//   daily   made once a day where that is turned on; the newest seven that
//           differ from one another
//   before  made by itself just before a restore or a big build; the newest
//           five
//
// Files are written whole or not at all (a temporary file, then a rename),
// since a copy cut off halfway would only be found out on the day it is
// needed.

export type BackupKind = "hand" | "daily" | "before";
export const KEPT: Record<BackupKind, number> = { hand: 10, daily: 7, before: 5 };

const SNOWFLAKE = /^\d{17,20}$/;
const ID_PATTERN = /^\d{8}-\d{6}-[a-f0-9]{4}$/;
const SHA_PATTERN = /^[a-f0-9]{64}$/;
// Pictures and sounds kept per server, all copies together.
export const MAX_FILES_BYTES = 200 * 1024 * 1024;
// A file nothing uses is left this long: a copy being made right now may be
// about to.
const UNUSED_KEPT_MS = 60 * 60_000;

export interface Backup {
  id: string;
  kind: BackupKind;
  // What the user called it, for one made by hand.
  label?: string;
  // What it was made before, for one made by itself.
  why?: string;
  created_at: string;
  // The last time a daily check found the server still exactly like this.
  same_until?: string;
  copy: ServerCopy;
}

function serverDir(guildId: string): string {
  if (!SNOWFLAKE.test(guildId)) throw new Error("Invalid server id.");
  return join(dataDir(), "backups", guildId);
}

export function isBackupId(id: string): boolean {
  return ID_PATTERN.test(id);
}

function fileFor(guildId: string, id: string): string {
  if (!ID_PATTERN.test(id)) throw new Error("Invalid backup id.");
  return join(serverDir(guildId), `${id}.json.gz`);
}

// Whole or not at all, and readable by this account alone: a copy can hold
// who was banned and why.
function writeWhole(path: string, data: Buffer | string): void {
  const temp = `${path}.${process.pid}-${randomBytes(3).toString("hex")}.tmp`;
  try {
    whileHeld(() => writeFileSync(temp, data, { mode: 0o600 }));
    whileHeld(() => {
      try {
        renameSync(temp, path);
      } catch (err) {
        // Windows does not replace a file marked read-only.
        if (process.platform !== "win32" || !existsSync(path)) throw err;
        chmodSync(path, 0o666);
        renameSync(temp, path);
      }
    });
  } catch (err) {
    try {
      unlinkSync(temp);
    } catch {
      // Swept later with the other leftovers.
    }
    throw err;
  }
}

function newId(at: Date): string {
  const stamp = at.toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15);
  return `${stamp}-${randomBytes(2).toString("hex")}`;
}

// No room for another one made by hand, or its label is taken.
export class BackupRefused extends Error {
  constructor(readonly because: "limit" | "label") {
    super(because === "limit" ? "There are as many backups made by hand as are kept." : "Another backup has that label.");
  }
}

// `spare` is a backup in use right now, which making room must not remove.
export function saveBackup(guildId: string, copy: ServerCopy, about: { kind: BackupKind; label?: string; why?: string; spare?: string }): Backup {
  if (copy.guild !== guildId) throw new Error("This copy is of another server.");
  if (about.kind === "hand") {
    // Looked at again here: another call may have saved one while this one
    // was reading the server.
    const hand = listBackups(guildId).filter((b) => b.kind === "hand");
    if (hand.length >= KEPT.hand) throw new BackupRefused("limit");
    if (about.label && hand.some((b) => b.label?.toLowerCase() === about.label!.toLowerCase())) throw new BackupRefused("label");
  }
  mkdirSync(serverDir(guildId), { recursive: true });
  const at = new Date(Date.now());
  let id = newId(at);
  while (existsSync(fileFor(guildId, id))) id = newId(at);
  const backup: Backup = {
    id,
    kind: about.kind,
    ...(about.label ? { label: about.label } : {}),
    ...(about.why ? { why: about.why } : {}),
    created_at: at.toISOString(),
    copy,
  };
  writeWhole(fileFor(guildId, id), gzipSync(JSON.stringify(backup)));
  prune(guildId, about.kind, new Set([id, ...(about.spare ? [about.spare] : [])]));
  return backup;
}

// One file: the backup in it, or why there is none. One of another format
// (made by a later version), or with something missing, is not taken for a
// backup, and not for nothing either.
function load(guildId: string, id: string): Backup | "gone" | "unreadable" {
  let text: string;
  try {
    text = gunzipSync(readFileSync(fileFor(guildId, id))).toString("utf8");
  } catch (err) {
    return (err as { code?: string }).code === "ENOENT" ? "gone" : "unreadable";
  }
  try {
    const b = JSON.parse(text) as Backup;
    const c = b.copy;
    const whole =
      // A file put in the wrong folder by hand must not be restored here.
      b.id === id && c.format === 1 && c.guild === guildId &&
      b.kind in KEPT && !Number.isNaN(Date.parse(b.created_at)) && !Number.isNaN(Date.parse(c.read_at)) &&
      Array.isArray(c.roles) && Array.isArray(c.channels) &&
      [c.settings, c.images, c.unread, c.short].every((x) => typeof x === "object" && x !== null);
    return whole ? b : "unreadable";
  } catch {
    return "unreadable";
  }
}

// Newest first. A file that cannot be read is left where it is and out of
// the list; `unreadable` says how many there are.
export function readBackups(guildId: string): { backups: Backup[]; unreadable: number } {
  const dir = serverDir(guildId);
  const backups: Backup[] = [];
  let unreadable = 0;
  if (!existsSync(dir)) return { backups, unreadable };
  for (const file of readdirSync(dir)) {
    const id = /^(.+)\.json\.gz$/.exec(file)?.[1];
    if (!id || !ID_PATTERN.test(id)) continue;
    const backup = load(guildId, id);
    if (backup === "unreadable") unreadable += 1;
    else if (backup !== "gone") backups.push(backup);
  }
  backups.sort((a, b) => (a.created_at < b.created_at ? 1 : a.created_at > b.created_at ? -1 : a.id < b.id ? 1 : -1));
  return { backups, unreadable };
}

export function listBackups(guildId: string): Backup[] {
  return readBackups(guildId).backups;
}

export function getBackup(guildId: string, id: string): Backup | undefined {
  if (!ID_PATTERN.test(id)) return undefined;
  const backup = load(guildId, id);
  return typeof backup === "string" ? undefined : backup;
}

// Backups somebody just looked at closely or is restoring. They are about
// to be asked for again, so making room leaves them for a while.
const lookedAt = new Map<string, number>();
const IN_USE_MS = 60 * 60_000;
export function noteUse(guildId: string, id: string): void {
  lookedAt.set(`${guildId}:${id}`, Date.now());
}
function inUse(guildId: string, id: string): boolean {
  if (Math.abs(Date.now() - (lookedAt.get(`${guildId}:${id}`) ?? -Infinity)) < IN_USE_MS) return true;
  const run = latestRun(guildId);
  return run?.backup === id && run.state !== "finished" && Date.now() - Date.parse(run.started_at) <= RUN_KEPT_MS;
}

export function deleteBackup(guildId: string, id: string): boolean {
  if (!ID_PATTERN.test(id)) return false;
  try {
    whileHeld(() => unlinkSync(fileFor(guildId, id)));
  } catch {
    return false;
  }
  sweepFiles(guildId);
  return true;
}

function prune(guildId: string, kind: BackupKind, spare: ReadonlySet<string>): void {
  // One made by hand is only ever removed by hand.
  if (kind === "hand") return;
  let removed = false;
  for (const old of listBackups(guildId).filter((b) => b.kind === kind).slice(KEPT[kind])) {
    if (spare.has(old.id) || inUse(guildId, old.id)) continue;
    try {
      unlinkSync(fileFor(guildId, old.id));
      removed = true;
    } catch {
      // Another copy of this server got there first.
    }
  }
  if (removed) sweepFiles(guildId);
}

// Whether a new copy says nothing the older one does not. A part that could
// not be read this time says nothing: Discord not answering for a moment
// must not make an unchanged day look like a changed one.
function nothingNew(older: ServerCopy, newer: ServerCopy): boolean {
  const missed = Object.keys(newer.unread).filter((p) => older[p as keyof ServerCopy] !== undefined);
  if (missed.length === 0) return contentKey(older) === contentKey(newer);
  const without = (c: ServerCopy): ServerCopy => {
    const { unread, short, ...rest } = c;
    const drop = (o: object) => Object.fromEntries(Object.entries(o).filter(([k]) => !missed.includes(k)));
    return { ...drop(rest), unread: drop(unread), short: drop(short) } as unknown as ServerCopy;
  };
  return contentKey(without(older)) === contentKey(without(newer));
}

// A daily copy, unless the server is still exactly as the newest daily one
// has it: then that one is marked as good until now. So the seven daily
// copies are seven different states, not seven of the same.
export function saveDaily(guildId: string, copy: ServerCopy): Backup {
  const last = listBackups(guildId).find((b) => b.kind === "daily");
  if (last && nothingNew(last.copy, copy)) {
    const same: Backup = { ...last, same_until: new Date(Date.now()).toISOString() };
    writeWhole(fileFor(guildId, last.id), gzipSync(JSON.stringify(same)));
    return same;
  }
  return saveBackup(guildId, copy, { kind: "daily" });
}

// --- pictures and sounds ---

function filesDir(guildId: string): string {
  return join(serverDir(guildId), "files");
}

function indexFile(guildId: string): string {
  return join(serverDir(guildId), "files.json");
}

// Which saved file belongs to which emoji, sticker, sound, or picture.
function readIndex(guildId: string): Record<string, string> {
  try {
    return JSON.parse(readFileSync(indexFile(guildId), "utf8")) as Record<string, string>;
  } catch {
    return {};
  }
}

function filePath(guildId: string, sha: string): string {
  if (!SHA_PATTERN.test(sha)) throw new Error("Invalid file name.");
  return join(filesDir(guildId), sha);
}

const hashOf = (data: Buffer) => createHash("sha256").update(data).digest("hex");

// Files found to be what their name says, by their size and time then. One
// that was cut short or changed is as good as gone, and that has to come
// out while the picture can still be fetched, not on the day it is needed.
const whole = new Map<string, string>();
const markOf = (path: string) => {
  const s = statSync(path);
  return `${s.size}:${s.mtimeMs}`;
};
export function hasFile(guildId: string, sha: string | undefined): boolean {
  if (sha === undefined || !SHA_PATTERN.test(sha)) return false;
  const path = filePath(guildId, sha);
  try {
    const mark = markOf(path);
    if (whole.get(path) === mark) return true;
    if (hashOf(readFileSync(path)) !== sha) return false;
    whole.set(path, mark);
    return true;
  } catch {
    return false;
  }
}

// A saved file as Discord takes it, or undefined when it is gone or not
// what it says it is.
export function readFile(guildId: string, sha: string | undefined): { uri: string; type: string; data: Buffer } | undefined {
  if (sha === undefined || !SHA_PATTERN.test(sha)) return undefined;
  try {
    const data = readFileSync(filePath(guildId, sha));
    if (hashOf(data) !== sha) return undefined;
    const type = sniffType(data);
    return type ? { uri: toDataUri(type, data), type, data } : undefined;
  } catch {
    return undefined;
  }
}

function sizeOfFiles(guildId: string): number {
  const dir = filesDir(guildId);
  if (!existsSync(dir)) return 0;
  return readdirSync(dir).reduce((sum, f) => {
    try {
      return sum + statSync(join(dir, f)).size;
    } catch {
      return sum;
    }
  }, 0);
}

export function fileKeeper(guildId: string): FileKeeper & { note(key: string, sha: string): void; save(): void } {
  const index = readIndex(guildId);
  const added: Record<string, string> = {};
  let size: number | undefined;
  const note = (key: string, sha: string) => {
    index[key] = sha;
    added[key] = sha;
  };
  return {
    known: (key) => {
      const sha = index[key];
      if (!hasFile(guildId, sha)) return undefined;
      // Still wanted: not to be swept while this copy is being made.
      try {
        const now = new Date(Date.now());
        const path = filePath(guildId, sha!);
        utimesSync(path, now, now);
        whole.set(path, markOf(path));
      } catch {
        // Gone or held; the copy says what it could not keep.
      }
      return sha;
    },
    keep: (key, data) => {
      if (data.length === 0) return undefined;
      const sha = hashOf(data);
      if (!hasFile(guildId, sha)) {
        size ??= sizeOfFiles(guildId);
        if (size + data.length > MAX_FILES_BYTES) return undefined;
        mkdirSync(filesDir(guildId), { recursive: true });
        writeWhole(filePath(guildId, sha), data);
        size += data.length;
      }
      note(key, sha);
      return sha;
    },
    note,
    // Read again first: another copy of this server may have added its own.
    save: () => {
      if (Object.keys(added).length === 0) return;
      mkdirSync(serverDir(guildId), { recursive: true });
      writeWhole(indexFile(guildId), JSON.stringify({ ...readIndex(guildId), ...added }));
    },
  };
}

function filesIn(copy: ServerCopy): string[] {
  return [
    ...Object.values(copy.images),
    ...copy.roles.map((r) => r.icon_file),
    ...(copy.emojis ?? []).map((e) => e.file),
    ...(copy.stickers ?? []).map((s) => s.file),
    ...(copy.sounds ?? []).map((s) => s.file),
  ].filter((f): f is string => f !== undefined);
}

// The files of a backup deleted soon after it was made are still too young to
// go with it, so this comes by again on its own.
const swept = new Map<string, number>();
const SWEEP_EVERY_MS = 2 * 60 * 60_000;
export function sweepNowAndThen(): void {
  const dir = join(dataDir(), "backups");
  if (!existsSync(dir)) return;
  for (const guildId of readdirSync(dir).filter((g) => SNOWFLAKE.test(g))) sweepIfDue(guildId);
}

export function sweepIfDue(guildId: string): void {
  if (Math.abs(Date.now() - (swept.get(guildId) ?? -Infinity)) < SWEEP_EVERY_MS) return;
  try {
    sweepFiles(guildId);
  } catch {
    // Held or not allowed; next time.
  }
}

// Removes the files no copy has any more, and what a stopped write left.
export function sweepFiles(guildId: string, now: number = Date.now()): number {
  const dir = filesDir(guildId);
  if (!existsSync(serverDir(guildId))) return 0;
  const { backups, unreadable } = readBackups(guildId);
  const used = new Set(backups.flatMap((b) => filesIn(b.copy)));
  swept.set(guildId, now);
  let removed = 0;
  const old = (path: string) => {
    try {
      return now - statSync(path).mtimeMs > UNUSED_KEPT_MS;
    } catch {
      return false;
    }
  };
  const drop = (path: string) => {
    try {
      unlinkSync(path);
      removed += 1;
    } catch {
      // Held or already gone; next time.
    }
  };
  // What a backup that cannot be read right now has is not known, so nothing
  // goes while there is one.
  if (existsSync(dir) && unreadable === 0) {
    for (const f of readdirSync(dir)) if (!used.has(f) && old(join(dir, f))) drop(join(dir, f));
    const index = readIndex(guildId);
    const left = Object.entries(index).filter(([, sha]) => hasFile(guildId, sha));
    if (left.length !== Object.keys(index).length) writeWhole(indexFile(guildId), JSON.stringify(Object.fromEntries(left)));
  }
  for (const f of readdirSync(serverDir(guildId))) if (f.endsWith(".tmp") && old(join(serverDir(guildId), f))) drop(join(serverDir(guildId), f));
  return removed;
}

// --- a server's own choices ---

export interface BackupSettings {
  daily: boolean;
  bans: boolean;
  member_roles: boolean;
  // The bot that makes the daily copy, by name.
  bot?: string;
  // The last daily copy, and the last that failed.
  last_daily?: string;
  last_problem?: { at: string; what: string };
}

const OFF: BackupSettings = { daily: false, bans: false, member_roles: false };

function settingsFile(guildId: string): string {
  return join(serverDir(guildId), "settings.json");
}

export function backupSettings(guildId: string): BackupSettings {
  try {
    return { ...OFF, ...(JSON.parse(readFileSync(settingsFile(guildId), "utf8")) as Partial<BackupSettings>) };
  } catch {
    return { ...OFF };
  }
}

export function saveBackupSettings(guildId: string, change: Partial<BackupSettings>): BackupSettings {
  mkdirSync(serverDir(guildId), { recursive: true });
  const next = { ...backupSettings(guildId), ...change };
  for (const [k, v] of Object.entries(next)) if (v === undefined) delete (next as unknown as Record<string, unknown>)[k];
  writeWhole(settingsFile(guildId), JSON.stringify(next, null, 2) + "\n");
  return next;
}

// The servers with daily copies turned on.
export function serversWithDaily(): string[] {
  const dir = join(dataDir(), "backups");
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((g) => SNOWFLAKE.test(g) && backupSettings(g).daily);
}

// --- one at a time ---

// A file made only if there is none, which only one process can do. It says
// whose it is and when its run last moved. One belongs to nobody any more
// when its process is gone, or when it has not moved for longer than
// `stale` (nor lies further ahead than that, after a clock was set back).
type LockName = "daily" | "restore";
// A restore, or an undo, that has not moved for this long is taken to be
// over. One step can wait up to five minutes for a limit of Discord's
// (discord/client.ts).
export const RUN_STALE_MS = 6 * 60_000;
interface Lock {
  key: string;
  at: number;
  pid: number;
  host: string;
}
const mine = new Map<string, string>();

// The folder the backups are in cannot be written: nobody else's doing, and
// waiting does not help.
export class FolderTrouble extends Error {
  constructor(err: unknown) {
    const code = (err as { code?: string }).code;
    super(`the folder backups are kept in cannot be written (${code ?? (err instanceof Error ? err.message : String(err))}): ${join(dataDir(), "backups")}`);
  }
}

function lockPath(guildId: string, name: LockName): string {
  return join(serverDir(guildId), `${name}.lock`);
}

function readLock(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
}

function makeLock(path: string): boolean {
  const lock: Lock = { key: randomBytes(8).toString("hex"), at: Date.now(), pid: process.pid, host: hostname() };
  let fd: number;
  try {
    fd = openSync(path, "wx", 0o600);
  } catch (err) {
    const code = (err as { code?: string }).code;
    // Windows says EPERM or EBUSY for one that is being deleted.
    if (code === "EEXIST" || (process.platform === "win32" && existsSync(path))) return false;
    throw new FolderTrouble(err);
  }
  try {
    writeFileSync(fd, JSON.stringify(lock));
  } catch (err) {
    closeSync(fd);
    remove(path);
    throw new FolderTrouble(err);
  }
  closeSync(fd);
  mine.set(path, lock.key);
  return true;
}

function remove(path: string): void {
  try {
    unlinkSync(path);
  } catch {
    // Already gone.
  }
}

function nobodys(path: string, text: string, stale: number): boolean {
  let lock: Partial<Lock> = {};
  try {
    lock = JSON.parse(text) as Lock;
  } catch {
    // Empty for the moment between being made and being written.
  }
  let at = Number(lock.at);
  try {
    if (!at) at = statSync(path).mtimeMs;
  } catch {
    return false;
  }
  if (Math.abs(Date.now() - at) > stale) return true;
  if (lock.host !== hostname() || !lock.pid) return false;
  if (lock.pid === process.pid) return mine.get(path) !== lock.key;
  try {
    process.kill(lock.pid, 0);
    return false;
  } catch (err) {
    return (err as { code?: string }).code === "ESRCH";
  }
}

export function takeLock(guildId: string, name: LockName, stale: number): boolean {
  const path = lockPath(guildId, name);
  try {
    mkdirSync(serverDir(guildId), { recursive: true });
  } catch (err) {
    throw new FolderTrouble(err);
  }
  if (makeLock(path)) return true;
  const seen = readLock(path);
  if (seen === undefined) return makeLock(path);
  if (!nobodys(path, seen, stale)) return false;
  // Two that find the same dead lock must not both get it, so it is moved
  // aside and looked at again: whoever moved the dead one goes on, and one
  // that moved a living lock puts it back.
  const aside = `${path}.${process.pid}-${randomBytes(3).toString("hex")}.tmp`;
  try {
    renameSync(path, aside);
  } catch {
    return false;
  }
  const moved = readLock(aside);
  if (moved !== seen) {
    try {
      linkSync(aside, path);
    } catch {
      if (!existsSync(path)) {
        try {
          renameSync(aside, path);
        } catch {
          // Its owner makes sure of it at its next step.
        }
      }
    }
    remove(aside);
    return false;
  }
  remove(aside);
  return makeLock(path);
}

const isMine = (path: string): boolean => {
  const key = mine.get(path);
  return key !== undefined && (readLock(path)?.includes(`"${key}"`) ?? false);
};

export function keepLock(guildId: string, name: LockName): void {
  const path = lockPath(guildId, name);
  const key = mine.get(path);
  // Somebody else's by now, or gone for a moment: not to be written over.
  if (key === undefined || (existsSync(path) && !isMine(path))) return;
  try {
    writeFileSync(path, JSON.stringify({ key, at: Date.now(), pid: process.pid, host: hostname() } satisfies Lock));
  } catch {
    // The run goes on; at worst another may start after it looks dead.
  }
}

export function freeLock(guildId: string, name: LockName): void {
  const path = lockPath(guildId, name);
  if (isMine(path)) remove(path);
  mine.delete(path);
}

// --- a restore under way ---

// What was agreed to, kept so that a restore stopped partway (a limit of
// Discord's, an app that stopped waiting) can go on without asking again
// for steps the person already said yes to, as long as nobody changed
// anything about them in between.
export interface RestoreRun {
  id: string;
  backup: string;
  parts?: Part[];
  // What to leave alone: ids, and settings by name.
  skip?: string[];
  remove_newer?: boolean;
  // What was shown and agreed to, by the key of its step (plan.ts): true for
  // something to be made or done, or which differences for a change.
  agreed: Record<string, true | string[]>;
  // The roles that only had the name of one in the backup at that time, by
  // their ids there. Another one since is nobody's yes.
  standins?: string[];
  // What was left of that when the run ended, as a digest. None for a run
  // that was cut off.
  left?: string;
  started_at: string;
  state: "running" | "stopped" | "finished";
  done: number;
  total: number;
  change_ids: string[];
  safety_copy?: string;
}

const RUN_PATTERN = /^[a-f0-9]{16}$/;
export const RUN_KEPT_MS = 2 * 60 * 60_000;

function runFile(guildId: string): string {
  return join(serverDir(guildId), "restore.json");
}

export function newRunId(): string {
  return randomBytes(8).toString("hex");
}

export function saveRun(guildId: string, run: RestoreRun): void {
  mkdirSync(serverDir(guildId), { recursive: true });
  writeWhole(runFile(guildId), JSON.stringify(run) + "\n");
}

export function latestRun(guildId: string): RestoreRun | undefined {
  try {
    const run = JSON.parse(readFileSync(runFile(guildId), "utf8")) as RestoreRun;
    return typeof run.agreed === "object" && !Array.isArray(run.agreed) && Array.isArray(run.change_ids) ? run : undefined;
  } catch {
    return undefined;
  }
}

export function getRun(guildId: string, id: string): RestoreRun | undefined {
  if (!RUN_PATTERN.test(id)) return undefined;
  const run = latestRun(guildId);
  if (!run || run.id !== id) return undefined;
  return Date.now() - Date.parse(run.started_at) <= RUN_KEPT_MS ? run : undefined;
}
