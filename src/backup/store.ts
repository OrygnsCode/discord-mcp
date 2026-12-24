import { createHash, randomBytes } from "node:crypto";
import {
  closeSync,
  existsSync,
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
  whileHeld(() => writeFileSync(temp, data, { mode: 0o600 }));
  try {
    whileHeld(() => renameSync(temp, path));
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

// `spare` is a backup in use right now, which making room must not remove.
export function saveBackup(guildId: string, copy: ServerCopy, about: { kind: BackupKind; label?: string; why?: string; spare?: string }): Backup {
  if (copy.guild !== guildId) throw new Error("This copy is of another server.");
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
  prune(guildId, about.kind, about.spare);
  return backup;
}

// Newest first. A file that cannot be read is left where it is and out of
// the list.
export function listBackups(guildId: string): Backup[] {
  const dir = serverDir(guildId);
  if (!existsSync(dir)) return [];
  const out: Backup[] = [];
  for (const file of readdirSync(dir)) {
    const id = /^(.+)\.json\.gz$/.exec(file)?.[1];
    if (!id || !ID_PATTERN.test(id)) continue;
    const backup = getBackup(guildId, id);
    if (backup) out.push(backup);
  }
  return out.sort((a, b) => (a.created_at < b.created_at ? 1 : a.created_at > b.created_at ? -1 : a.id < b.id ? 1 : -1));
}

export function getBackup(guildId: string, id: string): Backup | undefined {
  if (!ID_PATTERN.test(id)) return undefined;
  try {
    const backup = JSON.parse(gunzipSync(readFileSync(fileFor(guildId, id))).toString("utf8")) as Backup;
    // A file put in the wrong folder by hand must not be restored here.
    return backup.id === id && backup.copy?.format === 1 && backup.copy.guild === guildId ? backup : undefined;
  } catch {
    return undefined;
  }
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

function prune(guildId: string, kind: BackupKind, spare?: string): void {
  // One made by hand is only ever removed by hand.
  if (kind === "hand") return;
  let removed = false;
  for (const old of listBackups(guildId).filter((b) => b.kind === kind).slice(KEPT[kind])) {
    if (old.id === spare) continue;
    try {
      unlinkSync(fileFor(guildId, old.id));
      removed = true;
    } catch {
      // Another copy of this server got there first.
    }
  }
  if (removed) sweepFiles(guildId);
}

// A daily copy, unless the server is still exactly as the newest daily one
// has it: then that one is marked as good until now. So the seven daily
// copies are seven different states, not seven of the same.
export function saveDaily(guildId: string, copy: ServerCopy): Backup {
  const last = listBackups(guildId).find((b) => b.kind === "daily");
  if (last && contentKey(last.copy) === contentKey(copy)) {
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

export function hasFile(guildId: string, sha: string | undefined): boolean {
  return sha !== undefined && SHA_PATTERN.test(sha) && existsSync(filePath(guildId, sha));
}

// A saved file as Discord takes it, or undefined when it is gone or not
// what it says it is.
export function readFile(guildId: string, sha: string | undefined): { uri: string; type: string; data: Buffer } | undefined {
  if (sha === undefined || !SHA_PATTERN.test(sha)) return undefined;
  try {
    const data = readFileSync(filePath(guildId, sha));
    if (createHash("sha256").update(data).digest("hex") !== sha) return undefined;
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
        utimesSync(filePath(guildId, sha!), now, now);
      } catch {
        // Gone or held; the copy says what it could not keep.
      }
      return sha;
    },
    keep: (key, data) => {
      if (data.length === 0) return undefined;
      const sha = createHash("sha256").update(data).digest("hex");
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

// Removes the files no copy has any more, and what a stopped write left.
export function sweepFiles(guildId: string, now: number = Date.now()): number {
  const dir = filesDir(guildId);
  const used = new Set(listBackups(guildId).flatMap((b) => filesIn(b.copy)));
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
  if (existsSync(dir)) {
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
// when its run last moved; one that has not for longer than `stale`
// belonged to a run that died.
export function takeLock(guildId: string, name: "daily" | "restore", stale: number): boolean {
  mkdirSync(serverDir(guildId), { recursive: true });
  const lock = join(serverDir(guildId), `${name}.lock`);
  const make = () => {
    const fd = openSync(lock, "wx", 0o600);
    writeFileSync(fd, String(Date.now()));
    closeSync(fd);
  };
  try {
    make();
    return true;
  } catch {
    // There is one. Whether it is still in use:
  }
  try {
    // Empty for the moment between being made and being written.
    const at = Number(readFileSync(lock, "utf8")) || statSync(lock).mtimeMs;
    if (Date.now() - at <= stale) return false;
    unlinkSync(lock);
    make();
    return true;
  } catch {
    // Someone else cleared it, or took it.
    return false;
  }
}

export function keepLock(guildId: string, name: "daily" | "restore"): void {
  try {
    writeFileSync(join(serverDir(guildId), `${name}.lock`), String(Date.now()));
  } catch {
    // The run goes on; at worst another may start after it looks dead.
  }
}

export function freeLock(guildId: string, name: "daily" | "restore"): void {
  try {
    unlinkSync(join(serverDir(guildId), `${name}.lock`));
  } catch {
    // Already gone.
  }
}

// --- a restore under way ---

// What was agreed to, kept so that a restore stopped partway (a limit of
// Discord's, an app that stopped waiting) can go on without asking again
// for steps the person already said yes to.
export interface RestoreRun {
  id: string;
  backup: string;
  parts?: Part[];
  skip?: string[];
  remove_newer?: boolean;
  // The keys (plan.ts) of the steps that were shown and are not done yet.
  // What each does is fixed by the copy: it makes that one item as it was.
  agreed: string[];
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
    return JSON.parse(readFileSync(runFile(guildId), "utf8")) as RestoreRun;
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
