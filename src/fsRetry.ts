import { chmodSync, closeSync, existsSync, ftruncateSync, openSync, rmSync, writeFileSync } from "node:fs";

// Saving files on Windows. A file an antivirus scanner, search indexer, or
// sync client has open is turned away for a moment with EBUSY, EPERM, or
// EACCES, so those are waited out and tried again, the way npm does. On
// other systems those codes mean a real permission problem that waiting does
// not fix, so they fail at once.

const HELD = new Set(["EBUSY", "EPERM", "EACCES"]);
// About four seconds in all before giving up.
const WAITS_MS = [100, 250, 500, 1000, 2000];

export interface RetryDeps {
  platform: string;
  sleep: (ms: number) => void;
}

const realDeps: RetryDeps = {
  platform: process.platform,
  sleep: (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms),
};

function codeOf(err: unknown): string {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === "string" ? code : "";
}

// Runs fn, and on Windows runs it again while the file is held.
export function whileHeld<T>(fn: () => T, deps: RetryDeps = realDeps): T {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return fn();
    } catch (err) {
      if (deps.platform !== "win32" || !HELD.has(codeOf(err)) || attempt >= WAITS_MS.length) throw err;
      deps.sleep(WAITS_MS[attempt]);
    }
  }
}

// Writes a file, replacing what was in it. Windows refuses a plain write
// over a file marked hidden or read-only (EPERM), so an existing file is
// cleared of read-only and rewritten in place instead, which a hidden file
// allows.
export function replaceFile(path: string, text: string, mode?: number, deps: RetryDeps = realDeps): void {
  whileHeld(() => {
    try {
      writeFileSync(path, text, mode === undefined ? undefined : { mode });
    } catch (err) {
      const code = codeOf(err);
      if (deps.platform !== "win32" || (code !== "EPERM" && code !== "EACCES") || !existsSync(path)) throw err;
      try {
        // On Windows, the owner write bit is the read-only flag.
        chmodSync(path, 0o666);
      } catch {
        // Not allowed: the open below says so.
      }
      const fd = openSync(path, "r+");
      try {
        ftruncateSync(fd, 0);
        writeFileSync(fd, text);
      } finally {
        closeSync(fd);
      }
    }
  }, deps);
}

// Removes a file if it is there. Windows will not remove a read-only file,
// so that flag is cleared first.
export function removeFile(path: string, deps: RetryDeps = realDeps): void {
  whileHeld(() => {
    try {
      rmSync(path, { force: true });
    } catch (err) {
      if (deps.platform !== "win32" || codeOf(err) !== "EPERM") throw err;
      try {
        chmodSync(path, 0o666);
      } catch {
        // Not allowed: the remove below says so.
      }
      rmSync(path, { force: true });
    }
  }, deps);
}
