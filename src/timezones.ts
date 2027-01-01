// Wall-clock times in a named time zone (IANA, such as America/Chicago),
// with the platform's own zone data (Intl). No library: a time is turned
// into a zone's local clock with formatToParts, and a local clock back into
// an instant by asking the zone its offset there.

export function isTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

// This computer's time zone. In a container that is usually UTC.
export function hostTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}

interface Clock {
  y: number;
  mo: number;
  d: number;
  h: number;
  mi: number;
  s: number;
}

const formats = new Map<string, Intl.DateTimeFormat>();

// The local clock in `tz` at instant `ms`.
export function clockIn(tz: string, ms: number): Clock {
  let f = formats.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", {
      timeZone: tz,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
    formats.set(tz, f);
  }
  const p = Object.fromEntries(f.formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
  return { y: Number(p.year), mo: Number(p.month), d: Number(p.day), h: Number(p.hour) % 24, mi: Number(p.minute), s: Number(p.second) };
}

// How far `tz` is ahead of UTC at instant `ms`, in milliseconds.
export function offsetMs(tz: string, ms: number): number {
  const c = clockIn(tz, ms);
  return Date.UTC(c.y, c.mo - 1, c.d, c.h, c.mi, c.s) - Math.floor(ms / 1000) * 1000;
}

// The instant a local clock reading in `tz` stands for. Days past the end of
// a month roll over (Date.UTC does that), so adding days is just adding to d.
// In the hour a clock skips (spring forward) this lands an hour later; in
// the hour it repeats, on the first of the two.
export function wallClockToUtc(tz: string, c: Clock): number {
  const asUtc = Date.UTC(c.y, c.mo - 1, c.d, c.h, c.mi, c.s);
  let t = asUtc - offsetMs(tz, asUtc);
  t = asUtc - offsetMs(tz, t);
  return t;
}

// Whether a written time carries its own offset or Z.
export function hasOffset(text: string): boolean {
  return /(?:Z|[+-]\d{2}:?\d{2})$/i.test(text.trim());
}

const LOCAL_ISO = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?)?$/;

// A written time as an instant. One with an offset means just that; an ISO
// date and time without one is read as the local clock in `tz`. Anything
// else is left to Date.parse, which reads it in this computer's zone.
export function parseInZone(text: string, tz: string): number | undefined {
  const t = text.trim();
  if (!hasOffset(t)) {
    const m = LOCAL_ISO.exec(t);
    if (m) {
      return wallClockToUtc(tz, {
        y: Number(m[1]),
        mo: Number(m[2]),
        d: Number(m[3]),
        h: Number(m[4] ?? 0),
        mi: Number(m[5] ?? 0),
        s: Number(m[6] ?? 0),
      });
    }
  }
  const ms = Date.parse(t);
  return Number.isFinite(ms) ? ms : undefined;
}

// The next time a repeat comes round after `now`: the same local clock time
// `stepDays` later in `tz`, so a daily message stays at 9:00 across a
// daylight-saving change. Without a zone (messages scheduled before 2.3.0),
// a fixed step as before. Missed times are skipped, not sent in a burst.
export function nextRepeat(sendAtMs: number, stepDays: number, tz: string | undefined, now: number): number {
  if (!tz || !isTimeZone(tz)) {
    let next = sendAtMs;
    do next += stepDays * 86_400_000;
    while (next <= now);
    return next;
  }
  const c = clockIn(tz, sendAtMs);
  for (let k = 1; ; k += 1) {
    const next = wallClockToUtc(tz, { ...c, d: c.d + stepDays * k });
    if (next > now) return next;
  }
}

// An instant as a person writes it, for a question they are asked:
// "Jan 4, 2027, 6:00 PM (America/Chicago)".
export function timeWords(when: string | number, tz = hostTimeZone()): string {
  const at = new Date(when);
  if (Number.isNaN(at.getTime())) return String(when);
  const text = new Intl.DateTimeFormat("en-US", { dateStyle: "medium", timeStyle: "short", timeZone: tz }).format(at);
  return `${text.replace(/\s/g, " ")} (${tz})`;
}

// An instant as a readable local time in `tz`, for answers.
export function showIn(tz: string, ms: number): string {
  const c = clockIn(tz, ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${c.y}-${pad(c.mo)}-${pad(c.d)} ${pad(c.h)}:${pad(c.mi)} ${tz}`;
}
