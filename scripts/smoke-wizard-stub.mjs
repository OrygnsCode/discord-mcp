// Loaded with --import by smoke-wizard.mjs, before the wizard starts. Stands
// in for fetch: plays Discord the way SMOKE_DISCORD says, answers the usage
// report the way SMOKE_TELEMETRY says, and writes every request to
// SMOKE_FETCH_LOG. With SMOKE_STDIN_ERROR set, the terminal fails once the
// wizard is reading it, or once it has printed that text; with SMOKE_TTY set,
// its input is a terminal of that many columns that can hide what is typed.
// SMOKE_MINUTES ("3,20") is how long the token took to get, and how long
// adding the bot to its server took after it. SMOKE_SHORT_WAIT makes the
// minute the last question waits a moment. SMOKE_LATENCY is how many
// milliseconds Discord takes to answer. With SMOKE_SPLIT_ENTER, the Enter
// after the token comes as \r, and its \n right behind it on its own. With
// SMOKE_TYPED_AHEAD, lines typed ahead arrive right after that text is printed.
import { appendFileSync } from "node:fs";

const { SMOKE_FETCH_LOG: log, SMOKE_DISCORD = "", SMOKE_STDIN_ERROR, SMOKE_TTY, SMOKE_TELEMETRY, SMOKE_MINUTES, SMOKE_SHORT_WAIT, SMOKE_LATENCY, SMOKE_SPLIT_ENTER, SMOKE_TYPED_AHEAD } = process.env;
const mode = new Set(SMOKE_DISCORD.split(",").filter(Boolean));
let calls = 0;
let appCalls = 0;

const noConnection = (code, message) =>
  new TypeError("fetch failed", { cause: Object.assign(new Error(message), { code }) });

// No answer, until the request gives up. The timer holds the process open
// the way a real connection's socket does.
const never = (init) =>
  new Promise((_, reject) => {
    const open = setInterval(() => {}, 1000);
    init.signal?.addEventListener("abort", () => {
      clearInterval(open);
      reject(init.signal.reason);
    });
  });

// The clock the wizard times its steps with.
let passed = 0;
const realNow = performance.now.bind(performance);
performance.now = () => realNow() + passed;
const [tokenMinutes = 0, serverMinutes = 0] = (SMOKE_MINUTES ?? "").split(",").map(Number);

if (SMOKE_SHORT_WAIT) {
  const wait = globalThis.setTimeout;
  globalThis.setTimeout = (fn, ms, ...args) => wait(fn, ms === 60_000 ? 400 : ms, ...args);
}

globalThis.fetch = async (input, init = {}) => {
  const url = String(input);
  const auth = new Headers(init.headers).get("authorization");
  appendFileSync(log, `${JSON.stringify({ url, auth, body: init.body ?? null, listening: !process.stdin.isPaused() })}\n`);
  if (!url.startsWith("https://discord.com/")) {
    if (SMOKE_TELEMETRY === "hang") return never(init);
    if (SMOKE_TELEMETRY === "offline") throw noConnection("ENOTFOUND", "getaddrinfo ENOTFOUND telemetry.invalid");
    if (SMOKE_TELEMETRY === "slow") {
      await new Promise((resolve) => setTimeout(resolve, 900));
      appendFileSync(log, `${JSON.stringify({ url: `answered ${url.split("/").pop()}` })}\n`);
      return new Response(null, { status: 204 });
    }
    return new Response(null, { status: Number(SMOKE_TELEMETRY ?? 204) });
  }
  calls += 1;
  if (calls === 1) passed += tokenMinutes * 60_000;
  if (SMOKE_LATENCY) await new Promise((resolve) => setTimeout(resolve, Number(SMOKE_LATENCY)));
  if (mode.has("hang")) return never(init);
  if (mode.has("offline")) throw noConnection("ENOTFOUND", "getaddrinfo ENOTFOUND discord.com");
  if (mode.has("certificate")) throw noConnection("SELF_SIGNED_CERT_IN_CHAIN", "self-signed certificate in certificate chain");
  if (mode.has("reset-once") && calls === 1) throw noConnection("ECONNRESET", "read ECONNRESET");
  for (const status of [429, 403, 503]) {
    if (mode.has(`${status}-once`) && calls === 1) return new Response("error code: 1015", { status });
  }
  if (mode.has("rejects")) return Response.json({ message: "401: Unauthorized", code: 0 }, { status: 401 });

  const path = new URL(url).pathname.replace("/api/v10", "");
  if (path === "/users/@me") {
    // Discord answering ok with nothing in it: the wizard has no way to read
    // it, which is a bug of the kind it cannot explain.
    if (mode.has("bug")) return new Response("null", { status: 200, headers: { "content-type": "application/json" } });
    return Response.json({ id: "100000000000000001", username: "smokebot" });
  }
  if (path === "/applications/@me") {
    appCalls += 1;
    // Off for the token check and the first intents check, then on.
    const off = mode.has("intents-off") && appCalls <= 2;
    return Response.json({ id: "100000000000000002", name: "Smoke App", flags: off ? 0 : (1 << 12) | (1 << 14) | (1 << 18) });
  }
  if (path === "/users/@me/guilds") {
    passed += serverMinutes * 60_000;
    if (mode.has("no-servers")) return Response.json([]);
    if (mode.has("servers-500")) return Response.json({ message: "500: Internal Server Error" }, { status: 500 });
    if (mode.has("two-servers")) {
      return Response.json([{ id: "100000000000000003", name: "Smoke Server" }, { id: "100000000000000004", name: "Second Server" }]);
    }
    return Response.json([{ id: "100000000000000003", name: "Smoke Server" }]);
  }
  return Response.json({ message: "404: Not Found" }, { status: 404 });
};

// A terminal, as far as the wizard can tell: what is typed is hidden, and
// arrives as it is typed instead of line by line.
if (SMOKE_TTY) {
  Object.defineProperty(process.stdin, "isTTY", { value: true });
  process.stdin.setRawMode = () => process.stdin;
  Object.defineProperty(process.stdout, "columns", { value: Number(SMOKE_TTY) });
  // Lines typed ahead are handed over one at a time.
  let printed = Promise.resolve();
  if (SMOKE_TYPED_AHEAD) {
    const write = process.stdout.write.bind(process.stdout);
    printed = new Promise((resolve) => {
      process.stdout.write = (chunk, ...rest) => {
        if (String(chunk).includes(SMOKE_TYPED_AHEAD)) resolve();
        return write(chunk, ...rest);
      };
    });
  }
  const emit = process.stdin.emit;
  process.stdin.emit = function (event, ...args) {
    if (event !== "data") return emit.call(this, event, ...args);
    const [first, ...rest] = String(args[0]).match(/[^\r\n]*(?:\r\n|\r|\n|$)/g).filter(Boolean);
    const heard = emit.call(this, "data", Buffer.from(first));
    void printed.then(() => rest.forEach((line, i) => setTimeout(() => emit.call(this, "data", Buffer.from(line)), 20 * (i + 1))));
    return heard;
  };
}

if (SMOKE_SPLIT_ENTER) {
  const emit = process.stdin.emit;
  process.stdin.emit = function (event, ...args) {
    const heard = emit.call(this, event, ...args);
    if (event === "data" && args[0].length > 50 && String(args[0]).endsWith("\r")) process.nextTick(() => emit.call(this, "data", Buffer.from("\n")));
    return heard;
  };
}

if (SMOKE_STDIN_ERROR) {
  let printed = "";
  const write = process.stdout.write.bind(process.stdout);
  process.stdout.write = (chunk, ...rest) => {
    printed += chunk;
    return write(chunk, ...rest);
  };
  const timer = setInterval(() => {
    if (process.stdin.listenerCount("error") === 0) return;
    if (SMOKE_STDIN_ERROR !== "1" && !printed.includes(SMOKE_STDIN_ERROR)) return;
    clearInterval(timer);
    process.stdin.emit("error", Object.assign(new Error("read EIO"), { code: "EIO", syscall: "read" }));
  }, 50);
  timer.unref();
}
