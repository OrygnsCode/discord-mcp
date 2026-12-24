// The kept channel list against a Discord that keeps real state.
//
// The real tools make changes in random mixes, several at once, against a
// fake Discord that behaves like the real one where the list is concerned:
// requests arrive and are answered at different speeds and out of order, a
// change to a category's permissions reaches the channels synced with it, a
// deleted category or role changes other channels, and a bot without
// Administrator does not see every channel. Other people change the server
// in between. Every channel carries a revision that goes up with each
// change, so a list that shows a channel as it was before a change that
// already finished is caught.
//
// scripts/unit.mjs runs some of these and the cases below. For more:
//   node scripts/channel-list-model.mjs [how many] [first seed]
import { AsyncLocalStorage } from "node:async_hooks";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { DiscordAPIError } from "@discordjs/rest";
import { PermissionFlagsBits as P } from "discord-api-types/v10";

const random = (seed) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const refused = (status, code, message, method, path) => new DiscordAPIError({ code, message }, code, status, method, path, {});
const overwritesKey = (list) => JSON.stringify([...list].map((o) => [o.id, o.type, String(o.allow), String(o.deny)]).sort());

let servers = 0;
export function fakeDiscord({ pick = Math.random, admin = true, latency = 6 } = {}) {
  const n = String(++servers).padStart(6, "0");
  let made = 0;
  const id = () => `95${n}${String(++made).padStart(10, "0")}`;
  const G = id(), BOT = id(), OWNER = id(), SAM = id();
  const sam = { user: { id: SAM, username: "sam" }, roles: [] };
  const role = (name, permissions, position, extra = {}) => ({ id: id(), name, permissions: String(permissions), position, color: 0, hoist: false, managed: false, mentionable: false, ...extra });
  const everyone = { ...role("@everyone", P.ViewChannel | P.SendMessages, 0), id: G };
  const botRole = role("Bot", admin ? P.Administrator : P.ViewChannel | P.ManageChannels | P.ManageRoles | P.SendMessages | P.ManageMessages | P.AddReactions | P.EmbedLinks, 5, { managed: true, tags: { bot_id: BOT } });
  const staff = role("Staff", 0n, 2);
  const helpers = role("Helpers", 0n, 1);
  const roles = [everyone, staff, helpers, botRole];
  // Told when a permission change lets a role into a channel it could not
  // see, and when one takes the bot's own sight of the channel.
  let opened = () => {};
  let lockedOut = () => {};
  const later = [];
  const holds = (roleId, c) => {
    const has = [everyone, roles.find((r) => r.id === roleId)].filter(Boolean);
    let bits = has.reduce((b, r) => b | BigInt(r.permissions), 0n);
    if (bits & P.Administrator) return true;
    const put = (o) => { if (o) bits = (bits & ~BigInt(o.deny)) | BigInt(o.allow); };
    put(c.permission_overwrites.find((o) => o.id === G));
    if (roleId !== G) put(c.permission_overwrites.find((o) => o.id === roleId));
    return (bits & P.ViewChannel) !== 0n;
  };
  const channels = new Map();
  const threads = [];
  const counts = { list: 0, roles: 0, all: 0 };
  let rev = 0;
  // The revision each channel got from the bot's own requests.
  const own = new Map();
  let asked = false;
  const touch = (c) => {
    c.rev = ++rev;
    if (asked) own.set(c.id, rev);
    return c;
  };
  const add = (name, type, extra = {}) => {
    const c = touch({ id: id(), guild_id: G, name, type, position: channels.size, parent_id: null, topic: null, nsfw: false, permission_overwrites: [], ...(type === 15 ? { available_tags: [] } : {}), ...extra });
    channels.set(c.id, c);
    return c;
  };
  const permsIn = (c) => {
    if (BigInt(botRole.permissions) & P.Administrator) return ~0n;
    let bits = BigInt(everyone.permissions) | BigInt(botRole.permissions);
    const of = (x) => c.permission_overwrites.find((o) => o.id === x);
    const put = (o) => { if (o) bits = (bits & ~BigInt(o.deny)) | BigInt(o.allow); };
    put(of(G)); put(of(botRole.id)); put(of(BOT));
    return bits;
  };
  const sees = (c) => (permsIn(c) & P.ViewChannel) !== 0n;
  const visible = () => [...channels.values()].filter(sees);
  const shown = (c) => structuredClone(c);

  function answer(method, path, body) {
    const no = (status, code, message) => { throw refused(status, code, message, method, path); };
    let m;
    if (path === "/users/@me/guilds") return [{ id: G, name: "Model" }];
    if (path === "/users/@me") return { id: BOT, username: "bot", bot: true };
    if (path === `/guilds/${G}`) return { id: G, name: "Model", owner_id: OWNER, features: [], roles: shown(roles) };
    if (path === `/guilds/${G}/members/${BOT}`) return { user: { id: BOT }, roles: [botRole.id] };
    if (path === `/guilds/${G}/roles/member-counts`) return {};
    if (path === `/guilds/${G}/members/${SAM}`) return shown(sam);
    if ((m = path.match(/^\/guilds\/\d+\/members\/(\d+)\/roles\/(\d+)$/))) { sam.roles = [...sam.roles.filter((r) => r !== m[2]), ...(method === "PUT" ? [m[2]] : [])]; return undefined; }
    if (path === `/guilds/${G}/members` || path === `/guilds/${G}/members/search`) return [];
    if (path === `/guilds/${G}/threads/active`) return { threads: shown(threads) };
    if (path === `/guilds/${G}/roles`) {
      if (method === "GET") { counts.roles += 1; return shown(roles); }
      if (method === "POST") { const r = role(body.name, body.permissions ?? 0, 1); roles.push(r); return shown(r); }
      for (const { id: x, position } of body) roles.find((r) => r.id === x).position = position;
      return shown(roles);
    }
    if ((m = path.match(/^\/guilds\/\d+\/roles\/(\d+)$/))) {
      const at = roles.findIndex((r) => r.id === m[1]);
      if (at < 0) no(404, 10011, "Unknown Role");
      if (method === "PATCH") return shown(Object.assign(roles[at], body));
      if (method === "GET") return shown(roles[at]);
      roles.splice(at, 1);
      for (const c of channels.values()) {
        const left = c.permission_overwrites.filter((o) => o.id !== m[1]);
        if (left.length !== c.permission_overwrites.length) touch(Object.assign(c, { permission_overwrites: left }));
      }
      return undefined;
    }
    if (path === `/guilds/${G}/channels`) {
      if (method === "GET") { counts.list += 1; return visible().map(shown); }
      if (method === "POST") {
        const parent = channels.get(body.parent_id);
        return shown(add(body.name, body.type ?? 0, { ...body, permission_overwrites: (body.permission_overwrites ?? parent?.permission_overwrites ?? []).map((o) => ({ ...o, allow: String(o.allow ?? 0), deny: String(o.deny ?? 0) })) }));
      }
      for (const { id: x, position, parent_id, lock_permissions } of body) {
        const c = channels.get(x);
        const taken = lock_permissions && parent_id ? { permission_overwrites: structuredClone(channels.get(parent_id)?.permission_overwrites ?? []) } : {};
        if (c) touch(Object.assign(c, { ...(position !== undefined ? { position } : {}), ...(parent_id !== undefined ? { parent_id } : {}), ...taken }));
      }
      return undefined;
    }
    if ((m = path.match(/^\/channels\/(\d+)$/))) {
      const c = channels.get(m[1]);
      if (!c) no(404, 10003, "Unknown Channel");
      if (!sees(c)) no(403, 50001, "Missing Access");
      if (method === "GET") return shown(c);
      if (method === "PATCH") {
        // A category's list replaced whole does not reach its channels.
        return shown(touch(Object.assign(c, body, body.permission_overwrites ? { permission_overwrites: shown(body.permission_overwrites) } : {})));
      }
      channels.delete(c.id);
      for (const x of channels.values()) if (x.parent_id === c.id) touch(Object.assign(x, { parent_id: null }));
      return shown(c);
    }
    if ((m = path.match(/^\/channels\/(\d+)\/permissions\/(\d+)$/))) {
      const c = channels.get(m[1]);
      if (!c) no(404, 10003, "Unknown Channel");
      if (!sees(c)) no(403, 50001, "Missing Access");
      const before = overwritesKey(c.permission_overwrites);
      const reach = [c, ...(c.type === 4 ? [...channels.values()].filter((x) => x.parent_id === c.id && overwritesKey(x.permission_overwrites) === before) : [])];
      const open = (x) => [G, staff.id, helpers.id].filter((r) => holds(r, x) && x.type !== 4);
      const were = reach.map(open);
      const saw = sees(c);
      later.push(() => {
        for (const [i, x] of reach.entries()) for (const r of open(x)) if (!were[i].includes(r)) opened(x, r, roles.find((y) => y.id === r)?.name ?? "?");
        if (saw && !sees(c)) lockedOut(c);
      });
      for (const x of reach) {
        const list = x.permission_overwrites.filter((o) => o.id !== m[2]);
        if (method === "PUT") list.push({ id: m[2], type: body.type, allow: String(body.allow ?? 0), deny: String(body.deny ?? 0) });
        if (overwritesKey(list) !== overwritesKey(x.permission_overwrites)) touch(Object.assign(x, { permission_overwrites: list }));
      }
      for (const check of later.splice(0)) check();
      return undefined;
    }
    throw new Error(`fake Discord: no route for ${method} ${path}`);
  }

  // What Discord tells a live connection: every channel that changed, whole,
  // in the order it happened, before or after it answers whoever changed it.
  let listeners = [];
  const waiting = [];
  const snapshot = () => new Map([...channels.values()].map((c) => [c.id, { seen: sees(c), text: JSON.stringify(c), c: shown(c) }]));
  let known = snapshot();
  const tell = () => {
    if (listeners.length === 0) return;
    const now = snapshot();
    for (const [x, was] of known) if (!now.has(x) && was.seen) waiting.push(["CHANNEL_DELETE", was.c]);
    for (const [x, is] of now) {
      const was = known.get(x);
      if (was && was.text === is.text && was.seen === is.seen) continue;
      // Out of the bot's sight only the bare bones are told, and nothing at
      // all when it went because the bot's own role changed.
      const bare = { id: x, guild_id: G, type: is.c.type, position: is.c.position, parent_id: is.c.parent_id, name: "___hidden___", flags: 1 << 17 };
      if (is.seen) waiting.push([was ? "CHANNEL_UPDATE" : "CHANNEL_CREATE", { ...is.c, version: ++rev }]);
      else if (was && was.text === is.text) continue;
      else waiting.push([was ? "CHANNEL_UPDATE" : "CHANNEL_CREATE", bare]);
    }
    known = now;
    // A category is told again when something is made in it, though nothing
    // about it changed.
    const made = waiting.at(-1);
    if (made?.[0] === "CHANNEL_CREATE" && made[1].parent_id && channels.has(made[1].parent_id) && sees(channels.get(made[1].parent_id))) waiting.push(["CHANNEL_UPDATE", { ...shown(channels.get(made[1].parent_id)), version: 1 }]);
  };
  // Told with the fields of a permission setting in another order than read.
  const retold = (d) => ({ ...d, ...(d.permission_overwrites ? { permission_overwrites: d.permission_overwrites.map((o) => Object.fromEntries(Object.entries(o).reverse())) } : {}) });
  const deliver = () => { for (const [type, d] of waiting.splice(0)) for (const l of listeners) l(type, retold(d)); };
  const listen = (l) => { known = snapshot(); listeners.push(l); };

  const travel = async () => { for (let i = Math.floor(pick() * latency); i > 0; i -= 1) await new Promise((r) => setImmediate(r)); };
  // What a test makes go wrong on the way: "lost" after Discord did it.
  const trouble = { next: undefined };
  const request = async (method, raw, options = {}) => {
    const path = raw.replace("%40me", "@me");
    counts.all += 1;
    await travel();
    asked = true;
    let result;
    const rolesWere = JSON.stringify(roles);
    try {
      result = answer(method, path, options.body);
    } finally {
      asked = false;
    }
    if (listeners.length > 0 && method !== "GET") {
      tell();
      if (JSON.stringify(roles) !== rolesWere) waiting.push([method === "POST" ? "GUILD_ROLE_CREATE" : method === "DELETE" ? "GUILD_ROLE_DELETE" : "GUILD_ROLE_UPDATE", { guild_id: G }]);
      // Mostly before the answer, now and then a little after it.
      if (pick() < 0.85) deliver();
      else setTimeout(deliver, 0);
    }
    const lost = trouble.next?.(method, path);
    await travel();
    if (lost) throw lost;
    return result;
  };
  const watch = (onOpen, onLock) => { opened = onOpen; lockedOut = onLock; };
  return { listen, tell, deliver, G, BOT, SAM, sam, threads, botRole, staff, helpers, watch, holds, roles, channels, counts, trouble, own, add, touch, visible, request, admin };
}

// What a call was allowed to do: the preview a person agreed to.
const asked = new AsyncLocalStorage();

// The tools, over that Discord.
let clients = 0;
export async function toolsOver(discord) {
  const { getRestForToken } = await import("../dist/discord/client.js");
  const load = (name) => import(`../dist/tools/${name}.js`);
  const TOKEN = `unit-channel-model-${++clients}`;
  const rest = getRestForToken(TOKEN);
  for (const verb of ["get", "put", "patch", "delete", "post"]) rest[verb] = (path, options) => discord.request(verb.toUpperCase(), path, options);
  const tools = {};
  const server = { registerTool(name, def, cb) { tools[name] = cb; } };
  const config = { bots: [{ name: "default", token: TOKEN, isDefault: true }], token: TOKEN, defaultGuild: discord.G, toolsets: {} };
  (await load("write")).registerWriteTools(server, config);
  (await load("manage")).registerManageTools(server, config);
  (await load("structure")).registerStructureTools(server, config);
  (await load("permissions")).registerPermissionTools(server, config);
  (await load("forums")).registerForumTools(server, config);
  (await load("read")).registerReadTools(server, config);
  (await load("members")).registerMemberTools(server, config);
  (await load("blueprints")).registerBlueprintTools(server, config);
  (await load("changes")).registerChangeTools(server, config);
  // A call as a person agrees to it: the preview's token goes back with it.
  const call = async (name, args = {}) => {
    const read = (r) => ({ ...JSON.parse(r.content[0].text), isError: r.isError === true });
    const first = read(await tools[name](args));
    if (first.isError || !first.data?.confirm_token) return first;
    return asked.run(JSON.stringify(first), async () => ({ ...read(await tools[name]({ ...args, confirm_token: first.data.confirm_token })), asked: first.summary }));
  };
  return { rest, call, tools };
}

const tidy = (list) => new Map(list.map((c) => [c.id, JSON.stringify(Object.entries({ ...c, permission_overwrites: [...(c.permission_overwrites ?? [])].sort((a, b) => (a.id < b.id ? -1 : 1)) }).sort())]));
// How two lists differ, or undefined.
export function difference(kept, real) {
  const a = tidy(kept), b = tidy(real);
  for (const [x, text] of b) if (!a.has(x)) return `missing ${text}`; else if (a.get(x) !== text) return `kept ${a.get(x)} but Discord has ${text}`;
  for (const [x, text] of a) if (!b.has(x)) return `kept a channel Discord does not list: ${text}`;
  return undefined;
}

// One random run. Returns what went wrong, or undefined.
export async function run(seed) {
  const pick = random(seed);
  const one = (list) => list[Math.floor(pick() * list.length)];
  const { getChannels, getRoles, invalidateGuildCaches } = await import("../dist/discord/guildData.js");
  const discord = fakeDiscord({ pick, admin: pick() < 0.6 });
  const { rest, call } = await toolsOver(discord);
  const { handleCacheDispatch } = await import("../dist/discord/guildData.js");
  const gateway = (await import("../dist/discord/gateway.js")).__testing;
  // Half the time the bot has its live connection.
  const online = pick() < 0.5;
  gateway.assume(online ? rest : undefined, online ? { status: "connected", since: "", intents: {} } : { status: "off", reason: "test" });
  const { G, channels } = discord;
  // How this run goes: alone; with others changing the server at the same
  // moment; with others changing it between the calls, where everything a
  // call does has to fit the server as it is; or many edits of the same few
  // categories at once.
  const mode = one(["alone", "alone", "during", "between", "between", "categories"]);
  const others = mode === "during" || mode === "between";
  const clock = Date.now;
  let ahead = 0;
  Date.now = () => clock() + ahead;
  discord.watch(
    (c, roleId, who) => {
      const agreed = asked.getStore() ?? "";
      // Undoing is always asked, and names a channel as it was called then.
      // Of calls made at once the last one counts, whichever it is, so there
      // only what was closed before any of them ran does, where it was.
      const was = closed.get(c.id);
      if (mode === "during" || agreed.includes(c.name) || agreed.includes("Would undo") || (!alone && (was?.parent !== c.parent_id || !was.roles.includes(roleId)))) return;
      problems.push(`${who} was let into ${c.name} and nobody was asked${asked.getStore() ? ` (asked: ${asked.getStore().slice(0, 1500)})` : ""}`);
    },
    (c) => { if (mode !== "during" && alone) problems.push(`the bot shut itself out of ${c.name}`); }
  );
  const cat = discord.add("Info", 4, { permission_overwrites: [{ id: discord.staff.id, type: 0, allow: "0", deny: "2048" }] });
  discord.add("Lobby", 4);
  for (const name of ["rules", "news"]) discord.add(name, 0, { parent_id: cat.id, permission_overwrites: structuredClone(cat.permission_overwrites) });
  for (const name of ["general", "random"]) discord.add(name, 0);
  discord.add("talk", 2);
  discord.add("ideas", 15);
  if (online) discord.listen((type, d) => handleCacheDispatch(type, d, discord.BOT, rest));

  const problems = [];
  const log = [];
  // The highest revision of each channel that a finished call or an earlier
  // list has shown. No later list may show less. What a list shows while
  // another call is still changing something does not count: it may catch
  // that change halfway, and a kept list has it once that call is done.
  const floor = new Map();
  let running = 0;
  // Who could not see which channel when this step began.
  const closed = new Map();
  const raise = (id, rev) => floor.set(id, Math.max(floor.get(id) ?? 0, rev));
  const look = async (after) => {
    const least = new Map(floor);
    const list = await getChannels(rest, G);
    for (const c of list) if ((least.get(c.id) ?? 0) > c.rev) problems.push(`after ${after}: ${c.name} shown at revision ${c.rev}, already seen at ${least.get(c.id)}`);
    if (!others) for (const x of least.keys()) if (channels.has(x) && discord.visible().some((c) => c.id === x) && !list.some((c) => c.id === x)) {
      if (!settled.has(x)) continue;
      problems.push(`after ${after}: a channel that exists is missing`);
    }
    // Nor somebody else's change of this very moment: one call may see it and
    // the kept list only within its half minute.
    if (running === 0 && mode !== "during") for (const c of list) raise(c.id, c.rev);
  };
  const settled = new Set(channels.keys());

  let named = 0;
  const live = (...types) => one([...discord.visible()].filter((c) => types.length === 0 || types.includes(c.type)));
  const ops = {
    create_channel: () => { const parent = pick() < 0.6 ? live(4) : undefined; const kind = one(["text", "voice", "category", "forum"]); return { name: `made-${++named}`, type: kind, ...(parent && kind !== "category" ? { category: parent.id } : {}), ...(pick() < 0.3 ? { private_to: ["Staff"] } : {}) }; },
    update_channel: () => { const c = live(0); return c && { channel: c.id, topic: `topic ${++named}`, ...(pick() < 0.4 ? { category: one([live(4)?.id, "none"]) ?? "none", ...(pick() < 0.5 ? { sync_permissions: pick() < 0.5 } : {}) } : {}) }; },
    archive_channel: () => { const c = live(0, 2); return c && { channel: c.id }; },
    delete_channel: () => { const c = live(); return c && { channel: c.id }; },
    clone_channel: () => { const c = live(0, 2); return c && { channel: c.id, new_name: `copy-${++named}` }; },
    set_channel_permissions: () => { const c = live(); return c && { channel: c.id, target: one(["Staff", "Helpers", "@everyone"]), ...(pick() < 0.5 ? { allow: ["EmbedLinks"] } : { deny: [one(["SendMessages", "ViewChannel", "AddReactions"])] }) }; },
    clear_channel_permissions: () => { const c = live(); return c && { channel: c.id, target: one(["Staff", "Helpers"]) }; },
    lock_channel: () => { const c = live(0); return c && { channel: c.id }; },
    unlock_channel: () => { const c = live(0); return c && { channel: c.id }; },
    create_forum_tag: () => { const c = live(15); return c && { forum: c.id, name: `tag ${++named}` }; },
    create_role: () => ({ name: `role ${++named}` }),
    update_role: () => ({ role: "Helpers", ...(pick() < 0.5 ? { color: "#ff0000" } : { permissions: ["EmbedLinks"] }) }),
    delete_role: () => { const r = one(discord.roles.filter((x) => /^role \d/.test(x.name))); return r && { role: r.id }; },
    reorder_channels: () => { const c = live(0); return c && { moves: [{ channel: c.id, position: 0 }] }; },
    undo_change: () => ({}),
  };
  const elsewhere = async () => {
    const admin = discord.botRole.permissions;
    somethingElse();
    discord.tell();
    discord.deliver();
    if (online && discord.botRole.permissions !== admin) handleCacheDispatch("GUILD_ROLE_UPDATE", { guild_id: G }, discord.BOT, rest);
  };
  const somethingElse = () => {
    const c = live();
    const parent = live(4);
    const what = pick();
    if (c && what < 0.25) discord.touch(Object.assign(c, { name: `theirs-${++named}` }));
    else if (parent && what < 0.55) discord.add(`theirs-${++named}`, 0, { parent_id: parent.id, permission_overwrites: structuredClone(parent.permission_overwrites) });
    else if (parent && what < 0.75) {
      // The category made private or public, and what is synced with it.
      const same = overwritesKey(parent.permission_overwrites);
      const shut = parent.permission_overwrites.some((o) => o.id === G);
      const list = [...parent.permission_overwrites.filter((o) => o.id !== G && o.id !== discord.BOT), ...(shut ? [] : [{ id: G, type: 0, allow: "0", deny: String(P.ViewChannel) }, { id: discord.BOT, type: 1, allow: String(P.ViewChannel | P.ManageRoles), deny: "0" }])];
      for (const x of [...channels.values()].filter((y) => y === parent || (y.parent_id === parent.id && overwritesKey(y.permission_overwrites) === same))) discord.touch(Object.assign(x, { permission_overwrites: structuredClone(list) }));
    } else if (c && c.type !== 4 && what < 0.85) channels.delete(c.id);
    else if (what < 0.9 && mode === "between") {
      // The bot loses Administrator, or gets it back.
      discord.botRole.permissions = String(BigInt(discord.botRole.permissions) ^ P.Administrator | P.ViewChannel | P.ManageChannels | P.ManageRoles | P.SendMessages | P.AddReactions | P.EmbedLinks);
    } else discord.add(`theirs-${++named}`, 0);
  };

  const act = async () => {
    const name = mode === "categories" ? one(["set_channel_permissions", "set_channel_permissions", "clear_channel_permissions", "create_channel", "update_channel", "archive_channel"]) : one(Object.keys(ops));
    const args = ops[name]();
    if (args && mode === "categories" && /_permissions$/.test(name)) args.channel = (live(4) ?? { id: args.channel }).id;
    if (!args) return;
    const line = `${name} ${JSON.stringify(args)}`;
    log.push(line);
    const before = new Set(channels.keys());
    const lookOf = () => new Map([...channels.values()].map((c) => [c.id, JSON.stringify([c.name, c.topic, c.parent_id, overwritesKey(c.permission_overwrites)])]));
    const was = lookOf();
    let result;
    running += 1;
    try {
      result = await call(name, args);
    } catch (err) {
      problems.push(`${line} threw ${err.message}`);
      return;
    } finally {
      running -= 1;
    }
    if (result.isError && /no route/.test(result.summary)) problems.push(`${line}: ${result.summary}`);
    // What the finished call changed is there for whoever asks next.
    if (!result.isError && !others) for (const x of channels.keys()) if (before.has(x)) settled.add(x);
    if (alone) for (const [x, rev] of discord.own) { raise(x, rev); settled.add(x); }
    await look(line);
    // Undoing a change puts back every channel it touched, however new.
    if (alone && mode !== "during" && !result.isError && result.data?.change_id && /_permissions$|^lock|^update_channel$|^archive/.test(name) && pick() < 0.3) {
      log.push(`undo_change of ${name}`);
      const undone = await call("undo_change", { change_id: result.data.change_id });
      const is = lookOf();
      // The one thing given up: in a busy minute, a category's change that
      // says nothing of who sees it goes by a list up to ten seconds old, so
      // a channel somebody else put there in those seconds can keep it.
      const small = mode === "between" && channels.get(args.channel)?.type === 4 && !JSON.stringify(args).includes("ViewChannel");
      const off = [...was].find(([x, text]) => is.has(x) && is.get(x) !== text && !(small && channels.get(x).name.startsWith("theirs-")));
      if (undone.isError || off) problems.push(`undoing ${line} did not put things back: ${undone.isError ? undone.summary : `${off[1]} is ${is.get(off[0])}`}`);
    }
  };

  let alone = true;
  for (let step = 0; step < 8 && problems.length === 0; step += 1) {
    const together = mode === "between" || (mode !== "categories" && pick() < 0.5) ? 1 : 2 + Math.floor(pick() * 4);
    // Time between one thing and the next: mostly seconds.
    ahead += Math.floor(pick() * (pick() < 0.2 ? 40_000 : 6_000)); gateway.heard();
    if (mode === "between") for (let i = Math.floor(pick() * 3); i > 0; i -= 1) await elsewhere();
    alone = together === 1;
    const archives = () => [...channels.values()].filter((c) => c.type === 4 && c.name === "Archive").map((c) => c.id);
    const had = new Set(archives());
    const from = log.length;
    closed.clear();
    for (const c of channels.values()) closed.set(c.id, { parent: c.parent_id, roles: [G, discord.staff.id, discord.helpers.id].filter((r) => !discord.holds(r, c)) });
    log.push(`-- ${together} at once`);
    await Promise.all([...Array.from({ length: together }, act), ...(mode === "during" && pick() < 0.7 ? [elsewhere()] : []), ...(pick() < 0.3 ? [look("a list on its own")] : [])]);
    // An undo may bring back an Archive category deleted earlier.
    if (archives().filter((x) => !had.has(x)).length > 1 && !log.slice(from).some((l) => l.startsWith("undo_change"))) problems.push(`step ${step}: two Archive categories made at once`);
    await new Promise((r) => setTimeout(r, 1));
    // With a live connection the kept list has everybody's changes at once.
    // Without one, nobody else changes this server where that is checked, so
    // once everything is answered the kept list is the server's.
    if (others && !online) continue;
    const wrong = difference(await getChannels(rest, G), discord.visible());
    if (wrong) problems.push(`step ${step}: ${wrong}`);
    const plain = (list) => JSON.stringify([...list].sort((a, b) => (a.id < b.id ? -1 : 1)));
    if (plain(await getRoles(rest, G)) !== plain(discord.roles)) problems.push(`step ${step}: the kept roles are not the server's`);
  }
  if (others && problems.length === 0) {
    // Half a minute later at most, other people's changes are in it too.
    ahead += 30_001; gateway.heard();
    const wrong = difference(await getChannels(rest, G), discord.visible());
    if (wrong) problems.push(`after half a minute: ${wrong}`);
  }
  Date.now = clock;
  invalidateGuildCaches(G);
  gateway.assume(undefined, { status: "off", reason: "test" });
  return problems.length ? { seed, admin: discord.admin, others: `${mode}${online ? ", live" : ""}`, problem: problems[0], log } : undefined;
}

// Many runs, a few at a time. The first that goes wrong is returned.
export async function runMany(count, first = 1) {
  const saved = process.env.DISCORD_MCP_DATA_DIR;
  const dir = mkdtempSync(join(tmpdir(), "dmcp-model-"));
  process.env.DISCORD_MCP_DATA_DIR = dir;
  try {
    for (let at = 0; at < count; at += 1) {
      const wrong = await run(first + at);
      if (wrong) return wrong;
    }
    return undefined;
  } finally {
    if (saved === undefined) delete process.env.DISCORD_MCP_DATA_DIR;
    else process.env.DISCORD_MCP_DATA_DIR = saved;
    rmSync(dir, { recursive: true, force: true });
  }
}

// Particular cases, and how often the whole list is read in each. Discord
// allows 10 reads a minute.
export async function cases(check) {
  const data = await import("../dist/discord/guildData.js");
  const { getChannels, getRoles, invalidateGuildCaches, invalidateRoles, forgetLists, beforeChange, changeMade, channelsChanged, channelsWithNow, inTurn, keptChannels, shareReadsWithin, __hasCachedChannels } = data;
  const saved = process.env.DISCORD_MCP_DATA_DIR;
  const dir = mkdtempSync(join(tmpdir(), "dmcp-cases-"));
  process.env.DISCORD_MCP_DATA_DIR = dir;
  const clock = Date.now;
  let ahead = 0;
  Date.now = () => clock() + ahead;
  const fresh = async (options) => { const discord = fakeDiscord(options); return { discord, ...(await toolsOver(discord)) }; };
  const texts = (discord, count, extra = {}) => Array.from({ length: count }, (_, i) => discord.add(`room-${i}`, 0, structuredClone(extra)));
  const held = async (discord, rest) => difference(await getChannels(rest, discord.G), discord.visible());
  const inOrder = async (list, act) => { const bad = []; for (const x of list) { const r = await act(x); if (r.isError) bad.push(r.summary); } return bad; };
  try {
    // --- how often the list is read
    {
      const { discord, call } = await fresh();
      const rooms = texts(discord, 13);
      const all = await Promise.all(rooms.map((c) => call("get_channel_permissions", { channel: c.id })));
      check(all.every((r) => !r.isError) && discord.counts.list === 1 && discord.counts.roles === 1, `channel list: 13 lookups at once read it once (${discord.counts.list}), and the roles once (${discord.counts.roles})`);
    }
    for (const admin of [true, false]) {
      const who = admin ? "" : " by a bot without Administrator";
      const { discord, rest, call } = await fresh({ admin });
      const cat = discord.add("Rooms", 4);
      const rooms = texts(discord, 15);
      let bad = await inOrder(rooms, (c) => call("update_channel", { channel: c.name, topic: `about ${c.name}` }));
      check(bad.length === 0 && discord.counts.list === 1, `channel list: 15 edits in a row${who} read it once (${discord.counts.list}) ${bad[0] ?? ""}`);
      bad = await inOrder(rooms, (c) => call("set_channel_permissions", { channel: c.name, target: "Staff", deny: ["AddReactions"] }));
      check(bad.length === 0 && discord.counts.list === 1, `channel list: and 15 permission changes after them${who}, not again (${discord.counts.list}) ${bad[0] ?? ""}`);
      bad = await inOrder(rooms.slice(0, 5), (c) => call("update_channel", { channel: c.name, category: cat.name, sync_permissions: true }));
      check(bad.length === 0 && discord.counts.list === 1, `channel list: moves into a category${who} read the channels concerned, not the list (${discord.counts.list}) ${bad[0] ?? ""}`);
      bad = await inOrder(Array.from({ length: 12 }, (_, i) => i), (i) => call("create_channel", { name: `new-${i}`, type: "text", category: cat.name, ...(i % 2 ? { private_to: ["Staff"] } : {}) }));
      check(bad.length === 0 && discord.counts.list === 1, `channel list: 12 new channels${who}, not again (${discord.counts.list}) ${bad[0] ?? ""}`);
      bad = await inOrder(rooms, (c) => call("delete_channel", { channel: c.id }));
      check(bad.length === 0 && discord.counts.list === 1, `channel list: 15 deleted${who}, not again (${discord.counts.list}) ${bad[0] ?? ""}`);
      const wrong = await held(discord, rest);
      check(!wrong && discord.counts.list === 1, `channel list: after all of that${who} the kept list is exactly Discord's ${wrong ?? ""}`);
    }
    {
      const { discord, rest, call } = await fresh({ admin: false });
      const rooms = texts(discord, 15);
      const bad = await inOrder(rooms, (c) => call("archive_channel", { channel: c.name }));
      const wrong = await held(discord, rest);
      const archives = [...discord.channels.values()].filter((c) => c.type === 4);
      check(bad.length === 0 && !wrong && archives.length === 1 && discord.counts.list <= 2, `channel list: 15 channels archived in a row read it at most twice (${discord.counts.list}) ${bad[0] ?? wrong ?? ""}`);
    }
    {
      const { discord, call } = await fresh();
      const cat = discord.add("Rooms", 4);
      texts(discord, 3, { parent_id: cat.id });
      let most = 0;
      const times = [];
      for (let i = 0; i < 24; i += 1) {
        const was = discord.counts.list;
        const r = await call("set_channel_permissions", { channel: cat.name, target: "Staff", ...(i % 2 ? { allow: ["EmbedLinks"] } : { deny: ["EmbedLinks"] }) });
        if (r.isError) check(false, `channel list: a category edit failed: ${r.summary}`);
        for (let k = was; k < discord.counts.list; k += 1) times.push(Date.now());
        most = Math.max(most, times.filter((t) => t > Date.now() - 60_000).length);
        ahead += 3000;
      }
      check(most <= 9 && most >= 5, `channel list: a category's permissions changed every three seconds stay under Discord's 10 reads a minute (${most})`);
    }
    {
      const { discord, call } = await fresh();
      const forum = discord.add("ideas", 15);
      const bad = await inOrder(Array.from({ length: 12 }, (_, i) => i), (i) => call("create_forum_tag", { forum: "ideas", name: `tag ${i}` }));
      check(bad.length === 0 && forum.available_tags.length === 12 && discord.counts.list === 1, `channel list: 12 forum tags read it once (${discord.counts.list}) ${bad[0] ?? ""}`);
      await inOrder(Array.from({ length: 12 }, (_, i) => i), (i) => call("create_role", { name: `role ${i}` }));
      check(discord.counts.list === 1, `channel list: 12 new roles do not read it again (${discord.counts.list})`);
    }

    // --- age
    {
      const { discord, rest, call } = await fresh();
      const [a] = texts(discord, 1);
      await getChannels(rest, discord.G);
      ahead += 29_000;
      await call("update_channel", { channel: a.id, topic: "late" });
      check(discord.counts.list === 1, "channel list: still kept at 29 seconds");
      ahead += 1_500;
      await getChannels(rest, discord.G);
      check(discord.counts.list === 2, "channel list: a change does not make it younger, so it is read again after 30 seconds");
      ahead += 61_000;
      const reads = async (want) => { const was = discord.counts.list; await getChannels(rest, discord.G, want); return discord.counts.list - was; };
      const some = [];
      for (let i = 0; i < 12; i += 1) { some.push(await reads("recent")); ahead += 3_000; }
      check(some.join("") === "111000100010" /* three, then every ten seconds */, `channel list: asked for a recent one every three seconds, it is read three times, then every ten seconds (${some.join("")})`);
      ahead += 61_000;
      check((await reads("recent")) === 1 && (await reads("recent")) === 0, "channel list: and what was read this moment is recent");
      ahead += 9_000;
      check((await reads(undefined)) === 0 && (await reads("recent")) === 1, "channel list: nine seconds old is not, with room to read it");
      ahead += 2_000;
      await reads("recent");
      await call("update_channel", { channel: a.id, topic: "ours" });
      ahead += 2_000;
      check((await reads("recent")) === 0 && (await reads("access")) === 1, "channel list: a question of access has more room than others");
      for (const [want, most] of [["access", 9], ["recent", 8]]) {
        ahead += 61_000;
        let made = 0;
        for (let i = 0; i < 30; i += 1) { made += await reads(want); ahead += 2_000; }
        check(made <= most, `channel list: asked for "${want}" every two seconds for a minute, it is read at most ${most} times (${made})`);
      }
      ahead += 61_000;
      discord.counts.list = 4;
      await getChannels(rest, discord.G, "fresh");
      check(discord.counts.list === 5, "channel list: asked for fresh, it is read");
    }

    // --- with a live connection
    {
      const gateway = (await import("../dist/discord/gateway.js")).__testing;
      const { discord, rest, call } = await fresh();
      const hear = (type, d) => data.handleCacheDispatch(type, d, discord.BOT, rest);
      gateway.assume(rest, { status: "connected", since: "", intents: {} });
      try {
        const cat = discord.add("Rooms", 4);
        const rooms = texts(discord, 12);
        discord.listen(hear);
        const bad = await inOrder(rooms, async (c) => { ahead += 20_000; gateway.heard(); return call("update_channel", { channel: c.name, topic: `about ${c.name}`, category: cat.name }); });
        await inOrder([1, 2, 3], async (i) => { ahead += 15_000; gateway.heard(); return call("create_role", { name: `r${i}` }); });
        check(bad.length === 0 && discord.counts.list === 1, `live: 12 edits and 3 new roles over almost five minutes read the list once (${discord.counts.list}) ${bad[0] ?? ""}`);
        // Somebody else renames one, makes one, deletes one.
        rooms[0].name = "theirs"; discord.touch(rooms[0]);
        discord.add("brand-new", 0);
        discord.channels.delete(rooms[1].id);
        discord.tell(); discord.deliver();
        const was = discord.counts.list;
        const wrong = await held(discord, rest);
        check(!wrong && discord.counts.list === was, `live: what somebody else changed is in the kept list at once, without a read ${wrong ?? ""}`);
        const named = await call("get_channel", { channel: "brand-new" });
        check(!named.isError && discord.counts.list === was, "live: and is found by name");
        // A forum's event leaves out one of its settings, so the list is read.
        const forum = discord.add("ideas", 15);
        discord.tell(); discord.deliver();
        await getChannels(rest, discord.G);
        const mid = discord.counts.list;
        forum.default_forum_layout = 2; discord.touch(forum);
        discord.tell(); discord.deliver();
        const forums = await getChannels(rest, discord.G);
        check(discord.counts.list === mid + 1 && forums.find((c) => c.id === forum.id).default_forum_layout === 2, "live: a changed forum is read from Discord");
        // Hidden from the bot is out of the list.
        hear("CHANNEL_UPDATE", { id: rooms[2].id, guild_id: discord.G, type: 0, position: 0, parent_id: null, name: "x", flags: 1 << 17 });
        check(!keptChannels(rest, discord.G).some((c) => c.id === rooms[2].id), "live: a channel hidden from the bot leaves the list");
        await inOrder(rooms.slice(5), (c) => call("set_channel_permissions", { channel: c.id, target: "Staff", deny: ["AddReactions"] }));
        const now = discord.counts.list;
        await inOrder(rooms.slice(5), (c) => call("set_channel_permissions", { channel: c.id, target: "Helpers", deny: ["AddReactions"] }));
        check(discord.counts.list === now, `live: nor do permission changes read it (${discord.counts.list - now})`);
        await getChannels(rest, discord.G, "fresh");
        check(discord.counts.list === now + 1, "live: asked for fresh, it is still read");
        ahead += 301_000; gateway.heard();
        await getChannels(rest, discord.G);
        check(discord.counts.list === now + 2, "live: and after five minutes it is read again anyway");
        ahead += 60_000;
        await getChannels(rest, discord.G);
        check(discord.counts.list === now + 3, "live: a connection that went quiet, as after a sleep, is not relied on though it says it is there");
        gateway.assume(rest, { status: "connecting" });
        ahead += 31_000; gateway.heard();
        await getChannels(rest, discord.G);
        check(discord.counts.list === now + 4, "live: with the connection down it is good for half a minute, as without one");
        gateway.assume(rest, { status: "connected", since: "", intents: {} });
        {
          // Somebody else's change to a channel, told between Discord's
          // answer to ours and our taking that answer in.
          await getChannels(rest, discord.G, "fresh");
          const room = rooms[4], since = beforeChange();
          const ours = structuredClone(Object.assign(room, { topic: "ours" }));
          const change = changeMade(rest, discord.G, since);
          hear("CHANNEL_UPDATE", { ...structuredClone(room), topic: "theirs, after ours" });
          room.topic = "theirs, after ours";
          change.landed([ours]);
          check((await getChannels(rest, discord.G)).find((c) => c.id === room.id).topic === "theirs, after ours", "live: somebody's change right after ours is not covered by the answer to ours");
          // A list on its way while a change is told.
          const real = rest.get;
          let arrive;
          const old = discord.visible().map((c) => structuredClone(c));
          rest.get = () => new Promise((r) => { arrive = () => r(old); });
          const reading = getChannels(rest, discord.G, "fresh");
          await new Promise((r) => setTimeout(r, 1));
          room.topic = "while it was read";
          hear("CHANNEL_UPDATE", structuredClone(room));
          arrive();
          await reading;
          rest.get = real;
          check((await getChannels(rest, discord.G)).find((c) => c.id === room.id).topic === "while it was read", "live: a list that was on its way when a change was told does not take its place");
        }
        // A second bot hears nothing, so what it has goes.
        const other = (await toolsOver(discord)).rest;
        gateway.assume(rest, { status: "connected", since: "", intents: {} });
        await getChannels(other, discord.G);
        await getChannels(rest, discord.G);
        rooms[3].topic = "again"; discord.touch(rooms[3]);
        discord.tell(); discord.deliver();
        check(!keptChannels(other, discord.G) && (await getChannels(other, discord.G)).find((c) => c.id === rooms[3].id).topic === "again", "live: another bot's list is not left behind");
      } finally {
        gateway.assume(undefined, { status: "off", reason: "test" });
      }
    }

    // --- sharing
    {
      const { discord, rest } = await fresh();
      texts(discord, 2);
      const mine = {}, theirs = {};
      let now = mine;
      shareReadsWithin(() => now);
      const first = getChannels(rest, discord.G);
      now = theirs;
      const second = getChannels(rest, discord.G);
      now = mine;
      const third = getChannels(rest, discord.G);
      await Promise.all([first, second, third]);
      check(discord.counts.list === 2, `channel list: one person's calls share a read, another person's do not wait on it (${discord.counts.list})`);
      invalidateGuildCaches(discord.G);
      now = undefined;
      await Promise.all([getChannels(rest, discord.G), getChannels(rest, discord.G)]);
      check(discord.counts.list === 4, `channel list: with no telling whose call it is, nothing is shared (${discord.counts.list})`);
      const everyone = {};
      shareReadsWithin(() => everyone);
      const other = await fresh();
      await Promise.all([getChannels(rest, discord.G, "fresh"), getChannels(other.rest, other.discord.G, "fresh")]);
      check(discord.counts.list === 5 && other.discord.counts.list === 1, "channel list: two servers never share");
    }
    {
      const { discord, rest } = await fresh();
      texts(discord, 1);
      let drops = 1;
      discord.trouble.next = (method, path) => (path.endsWith("/channels") && method === "GET" && drops-- > 0 ? new Error("socket hang up") : undefined);
      const results = await Promise.allSettled(Array.from({ length: 6 }, () => getChannels(rest, discord.G)));
      check(results.filter((r) => r.status === "rejected").length === 1 && discord.counts.list === 2, `channel list: a read that is lost fails its own call; the others ask again, once between them (${results.filter((r) => r.status === "rejected").length}, ${discord.counts.list})`);
      invalidateGuildCaches(discord.G);
      discord.counts.list = 0;
      discord.trouble.next = (method, path) => (path.endsWith("/channels") && method === "GET" ? refused(403, 50001, "Missing Access", method, path) : undefined);
      const answers = await Promise.allSettled(Array.from({ length: 6 }, () => getChannels(rest, discord.G)));
      check(answers.every((r) => r.status === "rejected" && r.reason.code === 50001) && discord.counts.list === 1, `channel list: Discord's refusal is everyone's answer, asked once (${discord.counts.list})`);
      discord.trouble.next = () => undefined;
      check((await getChannels(rest, discord.G)).length === 1, "channel list: and a failed read leaves nothing behind for the next call");
      discord.trouble.next = (method, path) => (path.endsWith("/channels") && method === "GET" ? new Error("socket hang up") : undefined);
      invalidateGuildCaches(discord.G);
      const all = await Promise.allSettled(Array.from({ length: 6 }, () => getChannels(rest, discord.G)));
      check(all.every((r) => r.status === "rejected"), "channel list: when every read is lost every call ends, none waits forever");
    }

    {
      const G1 = "950000000000000101", G2 = "950000000000000102";
      const asked = [];
      const rest = { get: async (path) => { asked.push(path); await new Promise((r) => setImmediate(r)); const [, , guild, what] = path.split("/"); return [{ id: `${guild}-${what}`, guild_id: guild, type: 0, name: what, permission_overwrites: [{ id: "2" }, { id: "1" }] }]; } };
      const all = await Promise.all([getChannels(rest, G1), getRoles(rest, G1), getChannels(rest, G2), getRoles(rest, G2), getChannels(rest, G1), getRoles(rest, G1)]);
      check(asked.length === 4 && all.map((l) => l[0].id).join() === [`${G1}-channels`, `${G1}-roles`, `${G2}-channels`, `${G2}-roles`, `${G1}-channels`, `${G1}-roles`].join(), `channel list: channels, roles and servers asked for at once each get their own (${asked.length})`);
      check(all[0][0].permission_overwrites.map((o) => o.id).join() === "1,2", "channel list: a channel's permission settings are kept in one order");
    }

    // --- a read or an answer overtaken by something else
    {
      const { discord, rest } = await fresh();
      const [a] = texts(discord, 1);
      const gate = {};
      gate.open = new Promise((r) => (gate.go = r));
      const plain = rest.get;
      let hold = true;
      rest.get = async (path, options) => { const r = await plain(path, options); if (hold && path.endsWith("/channels")) await gate.open; return r; };
      const old = getChannels(rest, discord.G);
      while (discord.counts.list === 0) await new Promise((r) => setImmediate(r));
      for (let i = 0; i < 10; i += 1) await new Promise((r) => setImmediate(r));
      discord.touch(Object.assign(a, { name: "renamed" }));
      invalidateGuildCaches(discord.G);
      hold = false;
      const after = await getChannels(rest, discord.G);
      check(after[0].name === "renamed" && discord.counts.list === 2, "channel list: a call after a change does not take the read that left before it");
      gate.go();
      check((await old)[0].name === "room-0", "channel list: the overtaken read still answers its own call");
      check((await getChannels(rest, discord.G))[0].name === "renamed" && discord.counts.list === 2, "channel list: but is not kept over the newer one");
      forgetLists();
      hold = true;
      gate.open = new Promise((r) => (gate.go = r));
      let before = discord.counts.list;
      const early = getChannels(rest, discord.G);
      while (discord.counts.list === before) await new Promise((r) => setImmediate(r));
      channelsChanged(rest, discord.G, beforeChange(), [discord.touch(Object.assign(a, { name: "by a tool" }))]);
      gate.go();
      await early;
      check((await getChannels(rest, discord.G))[0].name === "by a tool", "channel list: nor is one that a change made here overtook");
      forgetLists();
      gate.open = new Promise((r) => (gate.go = r));
      before = discord.counts.list;
      const lost = getChannels(rest, discord.G);
      while (discord.counts.list === before) await new Promise((r) => setImmediate(r));
      forgetLists();
      gate.go();
      await lost;
      check(!__hasCachedChannels(discord.G), "channel list: a read that was out when an answer was lost is not kept");
    }
    {
      const { discord, rest } = await fresh();
      const { G } = discord;
      const cat = discord.add("Rooms", 4);
      const [a, b] = texts(discord, 2, { parent_id: cat.id });
      const copy = (c, extra = {}) => ({ ...structuredClone(c), ...extra });
      const names = () => (keptChannels(rest, G) ?? []).map((c) => c.name).join();
      await getChannels(rest, G);
      const kept = await getChannels(rest, G);
      let since = beforeChange();
      channelsChanged(rest, G, since, [copy(a, { name: "one" })]);
      check(names() === "Rooms,one,room-1" && kept.map((c) => c.name).join() === "Rooms,room-0,room-1", "channel list: a change goes in at its place, and a list already handed out stays as it was");
      channelsChanged(rest, G, since, [copy(a, { name: "two" })]);
      check(keptChannels(rest, G) === undefined, "channel list: two changes to one channel that overlapped: which came last is not known, so it is read again");
      await getChannels(rest, G);
      since = beforeChange();
      channelsChanged(rest, G, since, [copy(a, { name: "same" })]);
      channelsChanged(rest, G, since, [Object.fromEntries(Object.entries(copy(a, { name: "same" })).reverse())]);
      check(names() === "Rooms,same,room-1", "channel list: unless both say the same");
      since = beforeChange();
      channelsChanged(rest, G, since, [copy(a, { name: "x" })]);
      channelsChanged(rest, G, since, [copy(b, { name: "y" })]);
      check(names() === "Rooms,x,y", "channel list: changes to two channels at once both go in");
      since = beforeChange();
      channelsChanged(rest, G, since, [copy(cat, { name: "Lounge" })]);
      channelsChanged(rest, G, since, [copy(b, { name: "z" })]);
      check(keptChannels(rest, G) === undefined, "channel list: a channel whose category changed meanwhile may have changed with it, so it is read again");
      await getChannels(rest, G);
      since = beforeChange();
      channelsChanged(rest, G, since, [], [a.id]);
      check(names() === "Rooms,room-1", "channel list: a deleted channel is out");
      channelsChanged(rest, G, since, [copy(a)]);
      check(keptChannels(rest, G) === undefined, "channel list: an answer about a channel deleted meanwhile does not bring it back");
      since = beforeChange();
      await getChannels(rest, G);
      channelsChanged(rest, G, since, [copy(a, { name: "late" })]);
      check(keptChannels(rest, G) === undefined, "channel list: a list read while the change was on its way may be from before it");
      for (const [answer, why] of [
        [undefined, "no answer"],
        [null, "an empty answer"],
        [{}, "an answer without a channel"],
        [copy(a, { guild_id: undefined }), "an answer that does not say its server"],
        [copy(a, { guild_id: "950000000000000000" }), "a channel of another server"],
        [copy(a, { type: 11 }), "a thread"],
      ]) {
        await getChannels(rest, G);
        channelsChanged(rest, G, beforeChange(), [answer]);
        check(keptChannels(rest, G) === undefined, `channel list: ${why} is not put in it, and it is read again`);
      }
      channelsChanged(rest, G, beforeChange(), [copy(a)]);
      check(keptChannels(rest, G) === undefined, "channel list: with none kept, a change does not start one that holds a single channel");
      await getChannels(rest, G);
      const second = await toolsOver(discord);
      await getChannels(second.rest, G);
      check(keptChannels(rest, G) !== undefined && keptChannels(second.rest, G) !== undefined, "channel list: two bots each keep their own view");
      channelsChanged(rest, G, beforeChange(), [copy(a, { name: "by one" })]);
      check(keptChannels(rest, G) !== undefined && keptChannels(second.rest, G) === undefined, "channel list: one bot's change is read again by the other");
      await getRoles(rest, G);
      const roleReads = discord.counts.roles;
      const listReads = discord.counts.list;
      invalidateRoles(G);
      await getRoles(rest, G);
      await getChannels(rest, G);
      check(discord.counts.roles === roleReads + 1 && discord.counts.list === listReads, "channel list: a change to roles alone reads the roles again and not the channels");
    }

    {
      // A read held on its way back while something changes.
      const { discord, rest } = await fresh({ latency: 0 });
      const cat = discord.add("Rooms", 4);
      const [a] = texts(discord, 1, { parent_id: cat.id });
      const plain = rest.get;
      let held, go;
      const holdNext = (ending) => { held = ending; return new Promise((r) => (go = r)); };
      let wait;
      rest.get = async (path, options) => { const r = await plain(path, options); if (held && path.endsWith(held)) { held = undefined; await wait; } return r; };
      const settle = async () => { for (let i = 0; i < 20; i += 1) await new Promise((r) => setImmediate(r)); };
      wait = holdNext("/roles");
      const old = getRoles(rest, discord.G);
      await settle();
      await rest.post(`/guilds/${discord.G}/roles`, { body: { name: "Newest" } });
      invalidateRoles(discord.G);
      go();
      await old;
      check((await getRoles(rest, discord.G)).some((r) => r.name === "Newest"), "role list: one read before a new role was made is not kept after it");

      wait = holdNext("/channels");
      const list = getChannels(rest, discord.G);
      await settle();
      // The whole list is out, from before this; reading the channel finds it.
      discord.touch(Object.assign(a, { name: "renamed" }));
      const now = channelsWithNow(rest, discord.G, a.id, cat.id);
      await settle();
      go();
      await list;
      check((await now).find((c) => c.id === a.id).name === "renamed" && (await getChannels(rest, discord.G)).find((c) => c.id === a.id).name === "renamed", "channel list: a channel read on its own is not put back by a list read before it");
      forgetLists();
      await getChannels(rest, discord.G);
      wait = holdNext("/channels");
      const second = getChannels(rest, discord.G, "fresh");
      await settle();
      discord.touch(Object.assign(a, { name: "renamed twice" }));
      await channelsWithNow(rest, discord.G, a.id, cat.id);
      go();
      await second;
      check((await getChannels(rest, discord.G)).find((c) => c.id === a.id).name === "renamed twice", "channel list: nor by a second read that left before it");
    }
    {
      // What the bot sees can hang on the permissions of a role.
      const { discord, rest, call } = await fresh({ admin: false });
      discord.botRole.permissions = String(P.ManageChannels | P.ManageRoles | P.SendMessages);
      discord.roles[0].permissions = String(P.ViewChannel | P.SendMessages);
      texts(discord, 2);
      check((await getChannels(rest, discord.G)).length === 2, "channel list: two channels in sight through @everyone");
      const r = await call("update_role", { role: "@everyone", permissions: ["SendMessages"] });
      check(!r.isError && (await getChannels(rest, discord.G)).length === 0, `channel list: out of sight once @everyone lost View Channels ${r.isError ? r.summary : ""}`);
    }

    // --- the tools, where someone else was quicker
    {
      const { discord, rest, call } = await fresh();
      const [a] = texts(discord, 1);
      const cat = discord.add("Rooms", 4);
      await getChannels(rest, discord.G);
      discord.touch(Object.assign(cat, { permission_overwrites: [{ id: discord.G, type: 0, allow: "0", deny: String(P.ViewChannel) }] }));
      const r = await call("update_channel", { channel: a.id, category: cat.id, sync_permissions: true });
      check(!r.isError && a.permission_overwrites.some((o) => o.id === discord.G && o.deny === String(P.ViewChannel)) && discord.counts.list === 1, "update_channel: a category made private a moment ago is private for what moves into it");
      check(!(await held(discord, rest)), "channel list: and what was found out that way is in the kept list");
    }
    {
      const { discord, rest, call } = await fresh();
      const [a] = texts(discord, 1);
      await getChannels(rest, discord.G);
      const theirs = discord.add("archive", 4);
      const r = await call("archive_channel", { channel: a.id });
      check(!r.isError && a.parent_id === theirs.id && [...discord.channels.values()].filter((c) => c.type === 4).length === 1, "archive_channel: a category somebody made a moment ago is used, not doubled");
    }
    {
      const { discord, rest, call } = await fresh();
      const archive = discord.add("Archive", 4, { permission_overwrites: [{ id: discord.G, type: 0, allow: "0", deny: String(P.ViewChannel) }] });
      const [a, b] = texts(discord, 2);
      await getChannels(rest, discord.G);
      discord.channels.delete(archive.id);
      const r = await call("archive_channel", { channel: a.id });
      const made = [...discord.channels.values()].find((c) => c.type === 4);
      check(!r.isError && made && a.parent_id === made.id && made.permission_overwrites.length > 0, `archive_channel: one deleted a moment ago is made again (${r.summary})`);
      discord.channels.delete(b.id);
      const gone = await call("archive_channel", { channel: b.id });
      check(gone.isError === true, "archive_channel: a channel deleted a moment ago is an error, not a success");
      check(!(await held(discord, rest)) || keptChannels(rest, discord.G)?.some((c) => c.id === b.id), "channel list: which leaves the rest of the list right");
    }

    // --- who is let in, and who is asked first, when someone else was there
    // seconds ago
    const shut = (discord, extra = []) => [{ id: discord.G, type: 0, allow: "0", deny: String(P.ViewChannel) }, { id: discord.staff.id, type: 0, allow: String(P.ViewChannel), deny: "0" }, ...extra];
    for (const [name, args] of [["set_channel_permissions", { allow: ["ViewChannel"] }], ["clear_channel_permissions", {}], ["set_channel_permissions", { target: "Helpers", allow: ["ViewChannel"] }]]) {
      const { discord, rest, tools } = await fresh();
      const cat = discord.add("Private", 4, { permission_overwrites: shut(discord) });
      await getChannels(rest, discord.G);
      const salaries = discord.add("salaries", 0, { parent_id: cat.id, permission_overwrites: shut(discord) });
      const r = JSON.parse((await tools[name]({ channel: cat.id, target: "@everyone", ...args })).content[0].text);
      check(r.data.executed === false && /#salaries/.test(r.summary) && salaries.permission_overwrites.some((o) => o.deny === String(P.ViewChannel)), `${name}: opening a private category asks first, naming a channel somebody made in it a moment ago (${r.summary.slice(0, 160)})`);
    }
    {
      // Somebody changes the category between the reads of its channels and
      // of itself: they no longer look synced, and still are.
      const { discord, rest, tools } = await fresh({ latency: 0 });
      const cat = discord.add("Private", 4, { permission_overwrites: shut(discord) });
      const pay = discord.add("salaries", 0, { parent_id: cat.id, permission_overwrites: shut(discord) });
      const plain = rest.get;
      let reads = 0;
      rest.get = async (path, options) => {
        if (path === `/channels/${cat.id}` && (reads += 1) === 2) for (const c of [cat, pay]) discord.touch(Object.assign(c, { permission_overwrites: shut(discord, [{ id: discord.helpers.id, type: 0, allow: "0", deny: "64" }]) }));
        return plain(path, options);
      };
      const r = JSON.parse((await tools.set_channel_permissions({ channel: cat.id, target: "@everyone", allow: ["ViewChannel"] })).content[0].text);
      check(r.data.executed === false && /#salaries/.test(r.summary), `set_channel_permissions: a category changed while its channels are read is read again, and the question names them (${r.summary.slice(0, 160)})`);
    }
    {
      // Two changes to one private category at once, in every order they can
      // arrive in. Neither was agreed to, so nobody new gets in.
      let let_in = 0, both = 0;
      for (let seed = 1; seed <= 60; seed += 1) {
        const { discord, tools } = await fresh({ pick: random(seed), latency: 5 });
        const cat = discord.add("Private", 4, { permission_overwrites: shut(discord) });
        const pay = discord.add("salaries", 0, { parent_id: cat.id, permission_overwrites: shut(discord) });
        await Promise.all([tools.set_channel_permissions({ channel: cat.id, target: "Staff", allow: ["ViewChannel", "EmbedLinks"] }), tools.set_channel_permissions({ channel: cat.id, target: "@everyone", allow: ["EmbedLinks"] })]);
        if (discord.holds(discord.G, pay)) let_in += 1;
        if (cat.permission_overwrites.find((o) => o.id === discord.staff.id).allow !== String(P.ViewChannel)) both += 1;
      }
      check(let_in === 0 && both === 60, `set_channel_permissions: two at once on a private category let nobody in unasked (${let_in} of 60 did, ${both} made the other change)`);
    }
    {
      const { discord, rest, tools } = await fresh();
      await getChannels(rest, discord.G);
      const salaries = discord.add("salaries", 0, { permission_overwrites: shut(discord) });
      const r = JSON.parse((await tools.set_channel_permissions({ channel: salaries.id, target: "@everyone", allow: ["ViewChannel"] })).content[0].text);
      check(r.data.executed === false && /#salaries/.test(r.summary) && r.data.confirm_token, `set_channel_permissions: a channel made a moment ago, given by its ID, asks first too (${r.summary.slice(0, 160)})`);
    }
    for (const type of [4, 0]) {
      const { discord, rest, call } = await fresh();
      const c = discord.add("Rooms", type);
      await call("get_channel_permissions", { channel: c.id });
      await getRoles(rest, discord.G);
      discord.botRole.permissions = String(P.ManageChannels | P.ManageRoles | P.SendMessages);
      const r = await call("set_channel_permissions", { channel: c.id, target: "@everyone", deny: ["ViewChannel"] });
      check(!r.isError && discord.visible().some((x) => x.id === c.id) && /keeps its own access/.test(r.summary) && r.data.change_id, `set_channel_permissions: a bot that just lost Administrator keeps itself in the ${type === 4 ? "category" : "channel"} it closes (${r.summary.slice(0, 140)})`);
    }
    {
      const { discord, call } = await fresh({ admin: false });
      const [a] = texts(discord, 1);
      const r = await call("set_channel_permissions", { channel: a.id, target: "@everyone", deny: ["ViewChannel"] });
      const kept = a.permission_overwrites.some((o) => o.id === discord.BOT);
      await call("undo_change", { change_id: r.data.change_id });
      check(kept && a.permission_overwrites.length === 0, `set_channel_permissions: undo takes the bot's own override back out too (${a.permission_overwrites.length} left)`);
    }
    {
      // A lock starts from the channel as it is, not as it was listed.
      const { discord, rest, call } = await fresh();
      const [a] = texts(discord, 1);
      await getChannels(rest, discord.G);
      discord.touch(Object.assign(a, { permission_overwrites: [{ id: discord.G, type: 0, allow: "0", deny: String(P.ViewChannel) }] }));
      const r = await call("lock_channel", { channel: a.id });
      check(!r.isError && (BigInt(a.permission_overwrites.find((o) => o.id === discord.G).deny) & P.ViewChannel) !== 0n, "lock_channel: a channel made private a moment ago stays private");
    }

    {
      // A role given is judged by the channels as they are.
      for (const between of [false, true]) {
        const { discord, rest, call, tools } = await fresh();
        await getChannels(rest, discord.G);
        ahead += 3_000;
        discord.add("vault", 0, { permission_overwrites: shut(discord) });
        if (between) await call("create_channel", { name: "other", type: "text" });
        const r = JSON.parse((await tools.assign_role({ member: discord.SAM, role: "Staff" })).content[0].text);
        check(r.data.executed === false && /vault/.test(JSON.stringify(r)) && discord.sam.roles.length === 0, `assign_role: a role that opens a channel made a moment ago asks first${between ? ", also after a change of our own" : ""} (${r.summary.slice(0, 140)})`);
      }
      {
        // The same in a busy minute, after a new role.
        const { discord, rest, call, tools } = await fresh();
        for (let i = 0; i < 3; i += 1) await getChannels(rest, discord.G, "fresh");
        ahead += 2_000;
        discord.add("vault", 0, { permission_overwrites: shut(discord) });
        await call("create_role", { name: "New" });
        const r = JSON.parse((await tools.assign_role({ member: discord.SAM, role: "Staff" })).content[0].text);
        check(r.data.executed === false && /vault/.test(JSON.stringify(r)), `assign_role: and in a busy minute (${r.summary.slice(0, 120)})`);
      }
      {
        const { discord, call } = await fresh();
        texts(discord, 1);
        const times = [];
        let most = 0;
        for (let i = 0; i < 30; i += 1) {
          const was = discord.counts.list;
          await (i % 2 ? call("assign_role", { member: discord.SAM, role: "Helpers" }) : call("create_channel", { name: `n-${i}`, type: "text" }));
          for (let k = was; k < discord.counts.list; k += 1) times.push(Date.now());
          most = Math.max(most, times.filter((t) => t > Date.now() - 60_000).length);
          ahead += 2_000;
        }
        check(most <= 9, `channel list: channels made and roles given in turn stay under Discord's 10 reads a minute (${most})`);
      }
      const { discord, call } = await fresh();
      texts(discord, 3);
      const plain = [];
      for (let i = 0; i < 15; i += 1) { plain.push(await call(i % 2 ? "remove_role" : "assign_role", { member: discord.SAM, role: "Helpers" })); ahead += 2_000; }
      check(plain.every((r) => !r.isError) && discord.counts.list <= 8, `assign_role: 15 in a row stay well under Discord's 10 reads a minute (${discord.counts.list}) ${plain.find((r) => r.isError)?.summary ?? ""}`);
    }
    {
      // A bot let into single channels of a category it cannot see.
      const { discord, call } = await fresh({ admin: false });
      const own = { id: discord.BOT, type: 1, allow: String(P.ViewChannel | P.ManageRoles | P.ManageChannels), deny: "0" };
      const cat = discord.add("Hidden", 4, { permission_overwrites: [{ id: discord.G, type: 0, allow: "0", deny: String(P.ViewChannel) }] });
      const rooms = texts(discord, 12, { parent_id: cat.id, permission_overwrites: [{ id: discord.G, type: 0, allow: "0", deny: String(P.ViewChannel) }, own] });
      let bad = await inOrder(rooms, (c) => call("set_channel_permissions", { channel: c.id, target: "Staff", deny: ["AddReactions"] }));
      check(bad.length === 0 && discord.counts.list === 1, `channel list: 12 permission changes under a category the bot cannot see read it once (${discord.counts.list}) ${bad[0] ?? ""}`);
      bad = await inOrder(rooms, (c) => call("update_channel", { channel: c.id, category: "none" }));
      check(bad.length === 0 && discord.counts.list === 1, `channel list: and moving them out of it does not read it again (${discord.counts.list}) ${bad[0] ?? ""}`);
    }
    {
      // Shutting a category, with a channel somebody made in it a moment ago.
      const { discord, rest, call } = await fresh();
      const cat = discord.add("Rooms", 4);
      await getChannels(rest, discord.G);
      const newest = discord.add("newest", 0, { parent_id: cat.id });
      const r = await call("set_channel_permissions", { channel: cat.id, target: "@everyone", deny: ["ViewChannel"] });
      const hid = newest.permission_overwrites.length === 1;
      // The same in a busy minute, for each way of taking someone's place away.
      for (const [name, args, allowed] of [
        ["set_channel_permissions", { deny: ["Connect"] }, 0n],
        ["clear_channel_permissions", {}, P.ViewChannel],
        ["set_channel_permissions", { allow: ["EmbedLinks"] }, P.Connect],
      ]) {
        const busy = await fresh();
        const held = allowed ? [{ id: busy.discord.staff.id, type: 0, allow: String(allowed), deny: "0" }] : [];
        const c = busy.discord.add("Rooms", 4, { permission_overwrites: held });
        for (let i = 0; i < 4; i += 1) await getChannels(busy.rest, busy.discord.G, "fresh");
        ahead += 2_000;
        busy.discord.add("late", 0, { parent_id: c.id, permission_overwrites: structuredClone(held) });
        const x = await busy.call(name, { channel: c.id, target: "Staff", ...args });
        check(!x.isError && /#late/.test(x.summary), `${name} ${JSON.stringify(args)}: also in a busy minute a channel made a moment ago is named (${x.summary.slice(0, 160)})`);
      }
      await call("undo_change", { change_id: r.data.change_id });
      check(!r.isError && hid && /#newest/.test(r.summary) && newest.permission_overwrites.length === 0 && cat.permission_overwrites.length === 0, `set_channel_permissions: closing a category names a channel made in it a moment ago, and undo opens both (${r.summary.slice(0, 200)})`);
    }
    {
      // A category and a channel in it changed at once: each undo takes back
      // its own change only.
      let wrong = 0, said = 0;
      for (let seed = 1; seed <= 40; seed += 1) {
        const { discord, call } = await fresh({ pick: random(seed) });
        const cat = discord.add("Rooms", 4);
        const [news] = texts(discord, 1, { parent_id: cat.id });
        const [whole, one] = await Promise.all([call("set_channel_permissions", { channel: cat.id, target: "Helpers", deny: ["SendMessages"] }), call("set_channel_permissions", { channel: news.id, target: "Staff", allow: ["EmbedLinks"] })]);
        const reached = news.permission_overwrites.some((o) => o.id === discord.helpers.id);
        if (reached !== /room-0/.test(whole.summary)) said += 1;
        await call("undo_change", { change_id: whole.data.change_id });
        if (news.permission_overwrites.map((o) => o.id).join() !== discord.staff.id || one.isError) wrong += 1;
      }
      check(wrong === 0 && said === 0, `set_channel_permissions: a category and its channel changed at once, undoing the category's change leaves the channel's own (${wrong} of 40 did not, ${said} said the wrong thing)`);
    }
    {
      // A channel that cannot be read just then counts as it was listed.
      const { discord, tools } = await fresh();
      const cat = discord.add("Private", 4, { permission_overwrites: shut(discord) });
      const pay = discord.add("salaries", 0, { parent_id: cat.id, permission_overwrites: shut(discord) });
      discord.trouble.next = (method, path) => (method === "GET" && path === `/channels/${pay.id}` ? new Error("socket hang up") : undefined);
      const r = JSON.parse((await tools.set_channel_permissions({ channel: cat.id, target: "@everyone", allow: ["ViewChannel"] })).content[0].text);
      check(r.data.executed === false && /#salaries/.test(r.summary), `set_channel_permissions: a channel that cannot be read is still in the question (${r.summary.slice(0, 140)})`);
    }
    {
      // What a move does to who can see the channel is said.
      const { discord, call } = await fresh();
      const shutCat = discord.add("Private", 4, { permission_overwrites: shut(discord) });
      const open = discord.add("Public", 4);
      const [a, b, c] = texts(discord, 3, { parent_id: shutCat.id, permission_overwrites: shut(discord) });
      let r = await call("update_channel", { channel: a.id, category: open.id });
      check(!r.isError && a.permission_overwrites.length === 0 && r.warnings.some((w) => /was hidden from everyone by its permissions.*do not hide it.*sync_permissions false/.test(w)), `update_channel: a hidden channel that follows a public category is said not to be hidden any more (${r.warnings[0]})`);
      r = await call("update_channel", { channel: b.id, category: open.id, sync_permissions: false });
      check(!r.isError && b.permission_overwrites.length === 2 && !r.warnings.some((w) => /do not hide it/.test(w)), "update_channel: one that keeps its own permissions is not");
      r = await call("archive_channel", { channel: c.id, archive_category: "Public" });
      check(!r.isError && r.warnings.some((w) => /was hidden from members by its permissions.*do not hide it/.test(w)), `archive_channel: a hidden channel put in a visible category is not said to stay visible (${r.warnings[0]})`);
    }
    {
      // A move that opens a channel waits for a yes, in all three tools;
      // one that opens nothing goes ahead at once.
      const VIEW = String(P.ViewChannel);
      const setUp = async () => {
        const w = await fresh();
        const closed = w.discord.add("Private", 4, { permission_overwrites: shut(w.discord) });
        const open = w.discord.add("Public", 4);
        const [a, b, c] = texts(w.discord, 3, { parent_id: closed.id, permission_overwrites: shut(w.discord) });
        const free = w.discord.add("chat", 0);
        const first = async (name, args) => { const r = await w.tools[name](args); return { ...JSON.parse(r.content[0].text), isError: r.isError === true }; };
        return { ...w, closed, open, a, b, c, free, first };
      };
      const ways = {
        update_channel: (w, ch, cat) => ({ channel: ch.id, category: cat.id }),
        reorder_channels: (w, ch, cat) => ({ moves: [{ channel: ch.id, position: 0, category: cat.id }] }),
        archive_channel: (w, ch, cat) => ({ channel: ch.id, archive_category: cat.id }),
      };
      for (const [name, args] of Object.entries(ways)) {
        let w = await setUp();
        const before = JSON.stringify([...w.discord.channels.values()]);
        let r = await w.first(name, args(w, w.a, w.open));
        const token = r.data?.confirm_token;
        check(!r.isError && r.data.executed === false && typeof token === "string" && /would let people who cannot now see #room-0/.test(r.summary) && JSON.stringify([...w.discord.channels.values()]) === before, `${name}: a hidden channel following a public category waits for a yes, and nothing has changed (${r.summary.slice(0, 170)})`);
        // The token is for exactly that move.
        r = await w.first(name, { ...args(w, w.b, w.open), confirm_token: token });
        check(w.b.parent_id === w.closed.id && (r.isError || r.data.executed === false), `${name}: the yes for one channel does not move another`);
        r = await w.first(name, args(w, w.a, w.open));
        r = await w.first(name, { ...args(w, w.a, w.open), confirm_token: r.data.confirm_token });
        check(!r.isError && r.data.executed !== false && w.a.parent_id === w.open.id && w.a.permission_overwrites.length === 0, `${name}: with it, the channel moves and follows (${r.summary.slice(0, 90)})`);
        w = await setUp();
        r = await w.first(name, args(w, w.free, w.closed));
        check(!r.isError && !r.data?.confirm_token && w.free.parent_id === w.closed.id, `${name}: moving into a hidden category asks nothing`);
        // Hidden from everyone on both sides, but another role is let in.
        w = await setUp();
        const helpers = w.discord.add("Helpers only", 4, { permission_overwrites: [{ id: w.discord.G, type: 0, allow: "0", deny: VIEW }, { id: w.discord.helpers.id, type: 0, allow: VIEW, deny: "0" }] });
        r = await w.first(name, args(w, w.a, helpers));
        check(typeof r.data?.confirm_token === "string" && w.a.parent_id === w.closed.id, `${name}: from one hidden category to another that lets other people in waits too`);
        // A member named by the category; the bot's own entry is not access given.
        w = await setUp();
        const mine = w.discord.add("With the bot", 4, { permission_overwrites: [...shut(w.discord), { id: w.discord.BOT, type: 1, allow: String(P.ViewChannel | P.ManageChannels), deny: "0" }] });
        r = await w.first(name, args(w, w.a, mine));
        check(!r.isError && !r.data?.confirm_token && w.a.parent_id === mine.id, `${name}: the bot's own access in the new category is not asked about`);
        w = await setUp();
        const other = { ...w.discord.staff, id: "888000000000000001", name: "Some bot", managed: true, tags: { bot_id: "888000000000000002" }, permissions: String(P.ViewChannel) };
        w.discord.roles.push(other);
        const botRoom = w.discord.add("With another bot", 4, { permission_overwrites: [...shut(w.discord), { id: other.id, type: 0, allow: String(P.ViewChannel | P.ManageMessages), deny: "0" }] });
        r = await w.first(name, args(w, w.a, botRoom));
        check(!r.isError && !r.data?.confirm_token && w.a.parent_id === botRoom.id, `${name}: nor is what it gives a bot's role, which no person holds (${r.summary.slice(0, 160)})`);
        w = await setUp();
        const guest = w.discord.add("Guest", 4, { permission_overwrites: [...shut(w.discord), { id: w.discord.SAM, type: 1, allow: VIEW, deny: "0" }] });
        r = await w.first(name, args(w, w.a, guest));
        check(typeof r.data?.confirm_token === "string" && w.a.parent_id === w.closed.id, `${name}: a member the new category lets in by name is asked about`);
        w = await setUp();
        const gone = w.discord.add("Gone", 4, { permission_overwrites: [...shut(w.discord), { id: "777000000000000001", type: 1, allow: VIEW, deny: "0" }] });
        r = await w.first(name, args(w, w.a, gone));
        check(!r.isError && !r.data?.confirm_token && w.a.parent_id === gone.id, `${name}: one who has left the server is not`);
      }
      const w = await setUp();
      let r = await w.first("update_channel", { channel: w.a.id, category: w.open.id, sync_permissions: false });
      check(!r.isError && !r.data?.confirm_token && w.a.parent_id === w.open.id && w.a.permission_overwrites.length === 2, "update_channel: keeping its own permissions opens nothing, so it asks nothing");
      r = await w.first("update_channel", { channel: w.a.id, sync_permissions: true });
      check(typeof r.data?.confirm_token === "string" && w.a.permission_overwrites.length === 2, "update_channel: following the category it is in already is asked about the same way");
      r = await w.first("update_channel", { channel: w.a.id, sync_permissions: true, dry_run: true });
      check(!r.isError && r.data.executed === false && r.data.confirm_token === undefined && /it needs confirming/.test(r.summary), `update_channel: a dry run says it would need a yes (${r.summary.slice(0, 200)})`);
      r = await w.first("reorder_channels", { moves: [{ channel: w.b.id, position: 0, category: w.open.id }, { channel: w.free.id, position: 0, category: w.closed.id }] });
      check(typeof r.data?.confirm_token === "string" && r.data.preview?.channels?.length === 1 && w.free.parent_id !== w.closed.id, "reorder_channels: of several moves, the one that opens is named, and none is made before the yes");
    }
    {
      // New channels take permissions from what is there now.
      const other = await fresh();
      const [origin] = texts(other.discord, 1);
      await getChannels(other.rest, other.discord.G);
      other.discord.touch(Object.assign(origin, { permission_overwrites: shut(other.discord) }));
      const twin = await other.call("clone_channel", { channel: origin.id, new_name: "copy" });
      check(!twin.isError && other.discord.channels.get(twin.data.id).permission_overwrites.length === 2, "clone_channel: a channel made private a moment ago is copied private");
      const { discord, rest, call } = await fresh();
      const cat = discord.add("Finance", 4);
      const [source] = texts(discord, 1);
      await getChannels(rest, discord.G);
      for (const x of [cat, source]) discord.touch(Object.assign(x, { permission_overwrites: shut(discord) }));
      const made = await call("create_channel", { name: "notes", type: "text", category: cat.id, read_only: true });
      const copy = await call("clone_channel", { channel: source.id, new_name: "copy" });
      const plainly = await call("create_channel", { name: "plain", type: "text", category: cat.id });
      check(!plainly.isError && /exactly \(synced\)/.test(plainly.summary), `create_channel: and the result says rightly that it follows its category (${plainly.summary.slice(0, 200)})`);
      const isShut = (x) => discord.channels.get(x.data.id).permission_overwrites.some((o) => o.id === discord.G && (BigInt(o.deny) & P.ViewChannel) !== 0n);
      check(!made.isError && !copy.isError && isShut(made) && isShut(copy), "create_channel and clone_channel: what was made private a moment ago gets no public channel");
    }

    {
      // Made or renamed by somebody a moment ago, and asked for by name.
      const { discord, rest, call } = await fresh();
      const [a] = texts(discord, 1);
      await getChannels(rest, discord.G);
      await getRoles(rest, discord.G);
      ahead += 3_000;
      discord.add("just-made", 0);
      let r = await call("update_channel", { channel: "just-made", topic: "x" });
      check(!r.isError, `channel list: a channel somebody just made is found by its name (${r.summary.slice(0, 120)})`);
      ahead += 3_000;
      discord.touch(Object.assign(a, { name: "just-renamed" }));
      r = await call("update_channel", { channel: "just-renamed", topic: "y" });
      check(!r.isError, `channel list: and one just renamed (${r.summary.slice(0, 120)})`);
      ahead += 3_000;
      const was = discord.counts.list;
      for (let i = 0; i < 20; i += 1) { r = await call("update_channel", { channel: `no-such-${i}`, topic: "z" }); ahead += 2_000; }
      check(r.isError && discord.counts.list - was <= 6, `channel list: 20 names that do not exist stay under the limit (${discord.counts.list - was} reads in 40 seconds)`);
      await getRoles(rest, discord.G);
      discord.roles.push({ id: "950000000000000901", name: "Newcomers", permissions: "0", position: 1, color: 0, hoist: false, managed: false, mentionable: false });
      await call("create_channel", { name: "another", type: "text" });
      r = await call("assign_role", { member: discord.SAM, role: "950000000000000901" });
      check(!r.isError, `role list: a role somebody just made is found after a change here (${r.summary.slice(0, 120)})`);
    }

    {
      // Part of a name fits an older channel, and somebody just made the one
      // that is called so.
      const { resolveChannel } = await import("../dist/tools/common.js");
      const { discord, rest, call } = await fresh();
      const notes = discord.add("release-notes", 0);
      await getChannels(rest, discord.G);
      ahead += 3_000;
      const release = discord.add("release", 0);
      await call("create_channel", { name: "other", type: "text" });
      const r = await call("lock_channel", { channel: "release" });
      check(!r.isError && release.permission_overwrites.length === 1 && notes.permission_overwrites.length === 0, `channel by name: the one just made, not an older one whose name only starts the same (${r.summary.slice(0, 80)})`);
      check((await resolveChannel(rest, discord.G, "release-n")).id === notes.id, "channel by name: part of a name still finds the only one it fits");
      ahead += 61_000;
      const plan = { id: "950000000000000801", guild_id: discord.G, type: 11, name: "deploy plan", parent_id: notes.id };
      discord.threads.push(plan);
      await getChannels(rest, discord.G);
      ahead += 3_000;
      const deploy = discord.add("deploy", 0);
      check((await resolveChannel(rest, discord.G, "deploy")).id === deploy.id, "channel by name: a channel just made comes before a thread whose name only starts the same");
      check((await resolveChannel(rest, discord.G, "deploy plan")).id === plan.id && (await resolveChannel(rest, discord.G, "plan")).id === plan.id, "channel by name: a thread is found by its name, whole or part");
      ahead += 61_000;
      await getChannels(rest, discord.G);
      ahead += 3_000;
      for (const name of ["team-a", "team-b"]) discord.add(name, 0);
      const many = await call("update_channel", { channel: "team", topic: "x" });
      check(many.isError && /Multiple channels match "team"/.test(many.summary) && many.data.candidates.length === 2, `channel by name: several just made are named, not denied (${many.summary.slice(0, 90)})`);
      const none = await call("update_channel", { channel: "nowhere", topic: "x" });
      check(none.isError && /^No channel matching "nowhere"/.test(none.summary), "channel by name: and none is none");
    }
    {
      // Names with an emoji in front are asked for without it, and threads
      // by their names, over and over: neither may use up the reads.
      const { discord, rest, call } = await fresh();
      const { resolveChannel } = await import("../dist/tools/common.js");
      const names = ["\u{1F4E2}-announcements", "\u{1F4AC}\u{FF5C}general", "\u2705rules", "\u300Cnews\u300D"];
      const made = names.map((name) => discord.add(name, 0));
      discord.threads.push({ id: "950000000000000802", guild_id: discord.G, type: 11, name: "weekly sync", parent_id: made[0].id });
      let right = 0;
      for (let i = 0; i < 24; i += 1) {
        const at = i % 4;
        const r = await call("update_channel", { channel: ["announcements", "general", "rules", "news"][at], slowmode_seconds: i });
        if (!r.isError && made[at].rate_limit_per_user === i) right += 1;
        if ((await resolveChannel(rest, discord.G, "Weekly sync")).id === "950000000000000802") right += 1;
        ahead += 1_000;
      }
      check(right === 48 && discord.counts.list === 1, `channel by name: names with emoji around them, and threads, 48 times: the list is read once (${discord.counts.list}, ${right} right)`);
    }

    // --- the list never holds some channels from before a change and some from after
    {
      const { discord, rest, call } = await fresh();
      const cat = discord.add("Finance", 4);
      const rooms = ["salaries", "hiring"].map((name) => discord.add(name, 0, { parent_id: cat.id }));
      const [loose] = texts(discord, 1);
      await getChannels(rest, discord.G);
      for (const c of [cat, ...rooms]) discord.touch(Object.assign(c, { permission_overwrites: shut(discord) }));
      const moved = await call("update_channel", { channel: loose.id, category: cat.id });
      const r = await call("export_server_blueprint", {});
      const text = JSON.stringify(r.data);
      check(!moved.isError && !r.isError && !/"private_to":null/.test(text) && /"salaries"/.test(text), `export_server_blueprint: channels made private a moment ago are exported private (${(text.match(/"name":"salaries".{0,120}/) ?? [text.slice(0, 200)])[0]})`);
      const seen = await getChannels(rest, discord.G);
      check(!difference(seen, discord.visible()), "channel list: what was learnt of one channel does not hide what changed in the others");
      for (const c of [cat, ...rooms, loose]) discord.touch(Object.assign(c, { permission_overwrites: [] }));
      const again = JSON.stringify((await call("export_server_blueprint", {})).data);
      check(!/"private_to":\[/.test(again), "export_server_blueprint: is the server as it is, not as it was listed");
    }
    for (const type of [4, 0]) {
      const { discord, rest, call } = await fresh();
      const c = discord.add("Rooms", type);
      const [other] = texts(discord, 1);
      await getChannels(rest, discord.G);
      for (const x of [c, other]) discord.touch(Object.assign(x, { name: `${x.name}-theirs` }));
      await call("set_channel_permissions", { channel: c.id, target: "Staff", deny: ["SendMessages"] });
      check(!difference(await getChannels(rest, discord.G), discord.visible()), `channel list: somebody else's changes found while changing a ${type === 4 ? "category" : "channel"}'s permissions are not covered up`);
    }
    {
      const { discord, rest } = await fresh();
      const [a] = texts(discord, 1);
      await getChannels(rest, discord.G);
      const change = changeMade(rest, discord.G, beforeChange());
      await getChannels(rest, discord.G);
      change.landed([undefined]);
      await getChannels(rest, discord.G);
      check(discord.counts.list === 2 && a, "channel list: one read since a change was made has it, and stays");
    }
    {
      const { discord, rest, call } = await fresh();
      const [a] = texts(discord, 2);
      await getChannels(rest, discord.G);
      Object.assign(a, { last_message_id: "950000000000000777", last_pin_timestamp: "2026-12-21T00:00:00+00:00" });
      await call("update_channel", { channel: a.id, topic: "x" });
      await getChannels(rest, discord.G);
      check(discord.counts.list === 1, "channel list: messages and pins since it was read are no reason to read it again");
      discord.touch(Object.assign(a, { name: "theirs" }));
      await call("update_channel", { channel: a.id, topic: "y" });
      await getChannels(rest, discord.G);
      check(discord.counts.list === 2, "channel list: somebody else's change to the channel is");
    }
    {
      // Between Discord accepting a change and its channels being read back.
      const { discord, rest, call } = await fresh({ latency: 0 });
      const cat = discord.add("Rooms", 4);
      const rooms = texts(discord, 6, { parent_id: cat.id });
      await getChannels(rest, discord.G);
      const plain = rest.get;
      let put = false, during;
      const wasPut = rest.put;
      rest.put = async (path, options) => { const r = await wasPut(path, options); put = true; return r; };
      rest.get = async (path, options) => {
        if (put && !during && path === `/channels/${rooms[0].id}`) { during = getChannels(rest, discord.G); await during; }
        return plain(path, options);
      };
      await call("set_channel_permissions", { channel: cat.id, target: "Staff", deny: ["SendMessages"] });
      const seen = await during;
      check(seen?.every((c) => c.permission_overwrites.length === 1), "channel list: a call that starts once a change is made sees it, while its channels are still being read back");
      check(!difference(await getChannels(rest, discord.G), discord.visible()), "channel list: and the list is right after it");
    }

    // --- one after the other
    for (const count of [2, 5]) {
      const { discord, call } = await fresh();
      const rooms = texts(discord, count);
      const results = await Promise.all(rooms.map((c) => call("archive_channel", { channel: c.id })));
      const archives = [...discord.channels.values()].filter((c) => c.type === 4);
      check(results.every((r) => !r.isError) && archives.length === 1 && rooms.every((c) => c.parent_id === archives[0].id), `archive_channel: ${count} at once share one new Archive category (${archives.length})`);
    }
    {
      let wrong = 0;
      for (let seed = 1; seed <= 25; seed += 1) {
        const { discord, call } = await fresh({ pick: random(seed) });
        const [a] = texts(discord, 1);
        const [first] = await Promise.all([call("set_channel_permissions", { channel: a.id, target: "Staff", deny: ["SendMessages"] }), call("set_channel_permissions", { channel: a.id, target: "Helpers", deny: ["SendMessages"] })]);
        await call("undo_change", { change_id: first.data.change_id });
        if (a.permission_overwrites.map((o) => o.id).join() !== discord.helpers.id) wrong += 1;
      }
      check(wrong === 0, `set_channel_permissions: two at once on one channel each record their own change, so undoing one leaves the other (${wrong} of 25 did not)`);
    }
    {
      // Both for the same role: the later one replaces the earlier, and
      // undoing it brings the earlier one back.
      let wrong = 0;
      for (let seed = 1; seed <= 25; seed += 1) {
        const { discord, call } = await fresh({ pick: random(seed) });
        const [a] = texts(discord, 1);
        const both = await Promise.all(["SendMessages", "AddReactions"].map((bit) => call("set_channel_permissions", { channel: a.id, target: "Staff", deny: [bit] })));
        const last = a.permission_overwrites[0].deny === String(P.SendMessages) ? 0 : 1;
        await call("undo_change", { change_id: both[last].data.change_id });
        if (a.permission_overwrites[0]?.deny !== String(last === 0 ? P.AddReactions : P.SendMessages)) wrong += 1;
      }
      check(wrong === 0, `set_channel_permissions: two at once for one role, undoing the later brings the earlier back (${wrong} of 25 did not)`);
    }
    {
      const order = [];
      const slow = (name, ms, fails) => async () => { order.push(`${name} in`); await new Promise((r) => setTimeout(r, ms)); order.push(`${name} out`); if (fails) throw new Error(name); return name; };
      const all = await Promise.allSettled([inTurn("k", slow("a", 15)), inTurn("k", slow("b", 5, true)), inTurn("k", slow("c", 1)), inTurn("other", slow("d", 1))]);
      const k = order.filter((x) => !x.startsWith("d")).join();
      check(k === "a in,a out,b in,b out,c in,c out" && all.map((r) => r.status).join() === "fulfilled,rejected,fulfilled,fulfilled" && order.indexOf("d out") < order.indexOf("a out"), `turns: one at a time under one name, a failure does not stop the next, other names do not wait (${order.join()})`);
      const mine = {}, theirs = {};
      let now = mine;
      shareReadsWithin(() => now);
      order.length = 0;
      const first = inTurn("k", slow("mine", 15));
      now = theirs;
      const second = inTurn("k", slow("theirs", 1));
      await Promise.all([first, second]);
      const everyone = {};
      shareReadsWithin(() => everyone);
      check(order.indexOf("theirs out") < order.indexOf("mine out"), "turns: one person never waits for another");
    }

    // --- roles that go with something else
    {
      const { discord, rest, call } = await fresh();
      const { ownRolesChanged } = await import("../dist/tools/changes.js");
      texts(discord, 1);
      await getChannels(rest, discord.G);
      await ownRolesChanged(rest, discord.G, ["950000000000000555"]);
      check(__hasCachedChannels(discord.G), "channel list: somebody else's roles changing leaves it");
      await ownRolesChanged(rest, discord.G, ["950000000000000555", discord.BOT]);
      check(!__hasCachedChannels(discord.G), "channel list: the bot's own roles changing does not, since they decide what it sees");
      void call;
    }

    // --- both orders of a channel arriving in a category as its permissions change
    for (const first of ["the channel", "the permissions"]) {
      const { discord, rest, call } = await fresh({ latency: 0 });
      const cat = discord.add("Rooms", 4, { permission_overwrites: [{ id: discord.staff.id, type: 0, allow: "0", deny: "64" }] });
      await getChannels(rest, discord.G);
      const post = rest.post, put = rest.put;
      let made, changed;
      const isMade = new Promise((r) => (made = r)), isChanged = new Promise((r) => (changed = r));
      rest.post = async (path, options) => { const r = await post(path, options); made(); if (first === "the permissions") { await isChanged; for (let i = 0; i < 60; i += 1) await new Promise((x) => setImmediate(x)); } return r; };
      rest.put = async (path, options) => { await isMade; const r = await put(path, options); changed(); if (first === "the channel") for (let i = 0; i < 60; i += 1) await new Promise((x) => setImmediate(x)); return r; };
      const [x, y] = await Promise.all([call("create_channel", { name: "newcomer", type: "text", category: cat.id }), call("set_channel_permissions", { channel: cat.id, target: "Staff", deny: ["SendMessages"] })]);
      const wrong = await held(discord, rest);
      check(!x.isError && !y.isError && !wrong, `channel list: a channel made in a category while its permissions change, ${first} answered first: the list is right ${wrong ?? x.summary ?? ""}`);
    }

    // --- a change whose answer was lost, or that failed partway
    {
      const { getRestForToken } = await import("../dist/discord/client.js");
      const G = "950000000000000099", C = "950000000000000098";
      const token = "unit-channel-list-lost";
      let name = "before", lose = true, lists = 0, why = "fetch failed";
      const plain = globalThis.fetch;
      const rest = getRestForToken(token, async () => {});
      rest.options.makeRequest = async (url, init) => {
        if (init.method === "PATCH") {
          name = JSON.parse(init.body).name;
          if (lose) throw new Error(why);
        } else lists += 1;
        const channel = { id: C, guild_id: G, type: 0, name, permission_overwrites: [] };
        return new Response(JSON.stringify(init.method === "PATCH" ? channel : [channel]), { status: 200, headers: { "content-type": "application/json" } });
      };
      check((await getChannels(rest, G))[0].name === "before", "channel list: read before a change that will be lost");
      let failed = false;
      try { await rest.patch(`/channels/${C}`, { body: { name: "after" } }); } catch { failed = true; }
      check(failed && (await getChannels(rest, G))[0].name === "after" && lists === 2, `channel list: a change whose answer was lost may have been made, so the list is read again (${lists})`);
      why = "Network connection lost.";
      try { await rest.patch(`/channels/${C}`, { body: { name: "other words" } }); } catch { /* as meant */ }
      check((await getChannels(rest, G))[0].name === "other words" && lists === 3, "channel list: however the loss is worded");
      lose = false;
      await rest.patch(`/channels/${C}`, { body: { name: "again" } });
      await getChannels(rest, G);
      check(lists === 3, "channel list: one that was answered does not clear it by itself");
      globalThis.fetch = plain;
      invalidateGuildCaches(G);
    }
    {
      const { discord, rest, call } = await fresh();
      const [a] = texts(discord, 1);
      await getChannels(rest, discord.G);
      discord.trouble.next = (method, path) => (method === "PUT" ? refused(403, 50013, "Missing Permissions", method, path) : undefined);
      const r = await call("set_channel_permissions", { channel: a.id, target: "Staff", deny: ["AddReactions"] });
      discord.trouble.next = undefined;
      check(r.isError && !__hasCachedChannels(discord.G) && !(await held(discord, rest)), "channel list: a permission change that failed partway is read again");
    }
    {
      // Hidden from the bot itself by the change: Discord still answers with
      // the channel, but no longer lists it.
      const { discord, rest } = await fresh({ admin: false });
      const { keepChannel } = await import("../dist/tools/changes.js");
      const [a] = texts(discord, 1);
      await getChannels(rest, discord.G);
      const since = beforeChange();
      const hidden = await rest.patch(`/channels/${a.id}`, { body: { permission_overwrites: [{ id: discord.G, type: 0, allow: "0", deny: String(P.ViewChannel) }] } });
      await keepChannel(rest, discord.G, since, hidden, true);
      check(hidden.id === a.id && (await getChannels(rest, discord.G)).length === 0, "channel list: a channel the change hid from the bot is not kept as one it can see");
    }
    {
      const { discord, rest } = await fresh();
      const cat = discord.add("Rooms", 4);
      const [a] = texts(discord, 1, { parent_id: cat.id });
      await getChannels(rest, discord.G);
      const reads = () => discord.counts.all;
      const was = reads();
      const list = await channelsWithNow(rest, discord.G, a.id, cat.id);
      check(reads() - was === 2 && list.length === 2 && list[1].id === a.id, "channel list: a channel and its category are read once each, in their places");
      check((await channelsWithNow(rest, discord.G, a.id, "950000000000000001")).length === 2 && discord.counts.list === 2, "channel list: with one that cannot be read, the whole list is");
    }
  } finally {
    Date.now = clock;
    const everyone = {};
    shareReadsWithin(() => everyone);
    if (saved === undefined) delete process.env.DISCORD_MCP_DATA_DIR;
    else process.env.DISCORD_MCP_DATA_DIR = saved;
    rmSync(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.env.DISCORD_TOKEN = "";
  process.env.DISCORD_MCP_TELEMETRY = "off";
  const count = Number(process.argv[2] ?? 2000), first = Number(process.argv[3] ?? 1);
  const started = Date.now();
  let failed = 0;
  await cases((ok, label) => {
    if (!ok) {
      failed += 1;
      console.error(`FAIL: ${label}`);
    }
  });
  if (failed) process.exit(1);
  const wrong = await runMany(count, first);
  if (wrong) {
    console.error(`seed ${wrong.seed} (${wrong.admin ? "Administrator" : "no Administrator"}, ${wrong.others}): ${wrong.problem}\n${wrong.log.join("\n")}`);
    process.exit(1);
  }
  console.log(`${count} runs from seed ${first}: the kept list held (${((Date.now() - started) / 1000).toFixed(1)} s)`);
  process.exit(0);
}
