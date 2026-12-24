import { DiscordAPIError, HTTPError, REST, RateLimitError, type RateLimitData } from "@discordjs/rest";
import type { ServerConfig } from "../config.js";
import { assertRouteMatchesLinks } from "./messageLinks.js";
import { forgetLists } from "./guildData.js";
import { attachRateLimitObserver } from "./rateLimit.js";
import { dropHold } from "./actingContext.js";
import { noteDiscordReached } from "../usageStats.js";
import { BUNDLE_SETTINGS, packagedAs } from "../packaging.js";

// Thin wrapper around the Discord REST client. @discordjs/rest already
// queues requests per route bucket and honors the rate limit headers, so
// this relies on that.
//
// One REST client is built per bot token and reused. @discordjs/rest keeps
// its rate-limit buckets inside each instance, so a separate client per
// token means bots never share a rate-limit lane or step on each other.

const restByToken = new Map<string, REST>();

// When a rate limit fails a request instead of waiting it out. Ordinary
// limits are waited out, as they always were: a busy stretch can hold a
// route for a minute, and the call simply finishes later. Discord's hidden
// limits are different. The client sees them as a sublimit, a refusal while
// the route's normal quota is not used up, and the best known one, about
// two name or topic changes per channel per 10 minutes, runs for minutes;
// waiting that out inside a tool call leaves the AI app hanging until it
// gives up on the call. Those fail fast with the reason. Anything past five
// minutes fails too, since no client waits that long.
export const MAX_SUBLIMIT_WAIT_MS = 30_000;
export const MAX_RATE_LIMIT_WAIT_MS = 5 * 60_000;

// Routes whose answer only decorates a result, so a held one is skipped
// rather than waited for. Discord allows about three per-role member counts
// per server every two minutes; a preview that waited for one sat silent
// for up to two minutes. Every caller does without the number.
const NEVER_WAIT = /\/roles\/member-counts$/;

export function rejectsRateLimit(data: Pick<RateLimitData, "timeToReset" | "retryAfter" | "sublimitTimeout"> & { route?: string }): boolean {
  if (data.route !== undefined && NEVER_WAIT.test(data.route)) return true;
  if ((data.sublimitTimeout ?? 0) > MAX_SUBLIMIT_WAIT_MS) return true;
  return Math.max(data.timeToReset ?? 0, data.retryAfter ?? 0) > MAX_RATE_LIMIT_WAIT_MS;
}

function refusesToWait(data: RateLimitData): boolean {
  const refused = rejectsRateLimit(data);
  if (refused) dropHold(Number(data.timeToReset ?? data.retryAfter ?? 0));
  return refused;
}

// A rate-limit refusal in words, or null for any other error.
export function describeRateLimit(err: unknown, sofar = "Nothing was done."): string | null {
  if (!(err instanceof RateLimitError)) return null;
  const waitMs = Math.max(err.timeToReset ?? 0, err.retryAfter ?? 0, err.sublimitTimeout ?? 0);
  const minutes = Math.max(1, Math.ceil(waitMs / 60_000));
  const at = new Date(Date.now() + waitMs).toISOString().slice(11, 16);
  const channelEdit = /^\/channels\/:id$/.test(err.route) && err.method.toUpperCase() === "PATCH";
  const emojiUpload = /^\/guilds\/:id\/emojis$/.test(err.route) && err.method.toUpperCase() === "POST";
  return (
    `Discord is holding further ${err.method.toUpperCase()} requests to ${err.route} for about ` +
    `${minutes} minute${minutes === 1 ? "" : "s"} (until ${at} UTC)` +
    (channelEdit
      ? ", most likely its limit of about two name or topic changes per channel every 10 minutes"
      : emojiUpload
        ? ", most likely its limit of about 50 emoji uploads per server an hour"
        : "") +
    `. ${sofar ? `${sofar} ` : ""}Try again after that.`
  );
}

// A route that would not go where it says. Every id is percent-encoded
// into its own path segment, so a slash cannot break out of one, but a
// segment that is exactly "." or ".." is dropped or eats its neighbour when
// the URL is parsed: an "invite code" of ".." under /guilds/{id}/templates/
// would address the server itself. Nothing in a real route is a dot
// segment, so any such request is refused before it is sent. Characters
// that would start a query or fragment are refused too, for routes built
// by hand.
export class UnsafeRouteError extends Error {
  constructor() {
    super("One of the ids in this request is not a valid Discord id, so the request was not sent.");
    this.name = "UnsafeRouteError";
  }
}

export function assertSafeRoute(route: string): void {
  for (const segment of route.split("/")) {
    let decoded = segment;
    try {
      decoded = decodeURIComponent(segment);
    } catch {
      // Not valid percent-encoding; judged as written.
    }
    if (decoded === "." || decoded === ".." || /[?#\\\s]/.test(segment)) throw new UnsafeRouteError();
  }
}

export class NoTokenError extends Error {
  constructor() {
    super(
      (packagedAs() === "mcpb"
        ? `No Discord bot token yet. In Claude, open ${BUNDLE_SETTINGS}, paste it into "Discord bot token" and save. `
        : "No Discord bot token configured. Set DISCORD_TOKEN in the MCP server " +
          "config or in a .env file next to the server. ") +
        "Tokens come from https://discord.com/developers/applications under your app's Bot page."
    );
    this.name = "NoTokenError";
  }
}

// Network trouble below the API: the request may not have left this
// machine, or its answer may not have come back.
const NETWORK_CODES = ["UND_ERR_CONNECT_TIMEOUT", "UND_ERR_SOCKET", "ECONNRESET", "ECONNREFUSED", "ENOTFOUND", "ETIMEDOUT", "EAI_AGAIN", "EPIPE"];

export function isNetworkError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  const code = (err as { code?: string }).code;
  if (code && NETWORK_CODES.includes(code)) return true;
  const cause = (err as { cause?: { code?: string; name?: string } }).cause;
  if (cause?.code && NETWORK_CODES.includes(cause.code)) return true;
  if (err.name === "ConnectTimeoutError" || cause?.name === "ConnectTimeoutError") return true;
  return /connect timeout|fetch failed|socket hang up|other side closed/i.test(err.message);
}

// A request that gave up waiting for Discord's answer (the client's own
// timeout, 15 seconds a try).
export function isTimeout(err: unknown): boolean {
  // An answer from Discord is never a timeout, whatever its text says.
  if (!(err instanceof Error) || err instanceof DiscordAPIError || err instanceof HTTPError) return false;
  return err.name === "AbortError" || err.name === "TimeoutError" || /operation was aborted|timed? ?out/i.test(err.message);
}

// Discord's own temporary failures (500, 502, 503, 504).
export function isDiscordServerError(err: unknown): boolean {
  const status = err instanceof HTTPError || err instanceof DiscordAPIError ? err.status : undefined;
  return status !== undefined && status >= 500;
}

// Discord refused the token itself. After a 401 the library drops the token
// from that client for good, so every later request through it fails with
// "Expected token to be set"; both mean the same thing to a person.
export function isTokenRejected(err: unknown): boolean {
  if (err instanceof DiscordAPIError && err.status === 401) return true;
  return err instanceof Error && /Expected token to be set for this request/i.test(err.message);
}

// Which verb a failed request used, attached to the error on its way out, so
// the answer can say whether a change may have been applied before it failed.
const METHOD = Symbol("discordMcpMethod");

export function failedRequestMethod(err: unknown): string | undefined {
  return err && typeof err === "object" ? ((err as { [METHOD]?: string })[METHOD] ?? undefined) : undefined;
}

// Reads are tried up to this many times when Discord or the network fails
// them. Writes are tried once: a write whose answer was lost may already be
// done, and sending it again would make a second channel, role or message.
export const READ_TRIES = 3;

function noteMethod(err: unknown, method: string): void {
  if (!err || typeof err !== "object") return;
  try {
    Object.defineProperty(err, METHOD, { value: method, enumerable: false, configurable: true });
  } catch {
    // A frozen error keeps no note; the answer then makes no claim either way.
  }
}

// What a person does about a token Discord refused.
export function tokenRejectedMessage(): string {
  return (
    "Discord rejected the bot token (401): it was reset, or copied wrong. Copy a new one in the Discord " +
    "Developer Portal (your app, Bot, Reset Token), then " +
    (packagedAs() === "mcpb"
      ? `paste it into "Discord bot token" in ${BUNDLE_SETTINGS} and save.`
      : "run the setup again to save it: npx @orygn/discord-mcp init")
  );
}

// The REST client for a specific bot token, built lazily and cached.
export function getRestForToken(token: string, wait: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms))): REST {
  let rest = restByToken.get(token);
  if (!rest) {
    // The library reports invalid requests (401, 403, 429) only when given
    // an interval, and its default is never. An interval of 1 reports every
    // one, for get_rate_limit_status. Its own retries (3, on any verb) are
    // off: reads are retried below, writes never.
    rest = new REST({ version: "10", rejectOnRateLimit: refusesToWait, invalidRequestWarningInterval: 1, retries: 0 }).setToken(token);
    const client = rest;
    // Every verb goes through request(), so this one check covers them all.
    const send = rest.request.bind(rest);
    rest.request = async (options) => {
      assertSafeRoute(options.fullRoute);
      assertRouteMatchesLinks(options.fullRoute);
      const method = String(options.method ?? "GET").toUpperCase();
      const reads = method === "GET" || method === "HEAD";
      for (let attempt = 1; ; attempt += 1) {
        try {
          const answer = await send(options);
          // A request Discord answered is what makes a day count as real
          // use in the usage stats (see usageStats.ts).
          noteDiscordReached();
          return answer;
        } catch (err) {
          // A rejected token: forget this client, so the next call builds a
          // fresh one and gets Discord's own answer again, not the
          // library's "Expected token".
          if (isTokenRejected(err) && restByToken.get(token) === client) restByToken.delete(token);
          const transient = isDiscordServerError(err) || isTimeout(err) || isNetworkError(err);
          if (reads && transient && attempt < READ_TRIES) {
            await wait(500 * attempt);
            continue;
          }
          // A change Discord did not refuse may have been made, its answer
          // lost on the way, so the kept channel and role lists are read
          // again.
          const refused = (err instanceof DiscordAPIError || err instanceof HTTPError) && err.status < 500;
          if (!reads && !refused && !(err instanceof RateLimitError)) forgetLists();
          noteMethod(err, method);
          throw err;
        }
      }
    };
    attachRateLimitObserver(rest);
    restByToken.set(token, rest);
  }
  return rest;
}

// The REST client for the default bot. Single-bot call sites use this and
// are unaffected by multi-bot configuration.
export function getRest(config: ServerConfig): REST {
  if (!config.token) {
    throw new NoTokenError();
  }
  return getRestForToken(config.token);
}
