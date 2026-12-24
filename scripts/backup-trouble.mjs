// Backups and restores when things go wrong: a step that fails, a server that
// moves on in between, an app that dies, a full disk, a bot that may not do
// everything, and people who left a way back in. Against the pretend Discord
// of backup-model.mjs.
//
//   node scripts/backup-trouble.mjs        every case (VERBOSE=1 lists them)
import fs, { existsSync, mkdtempSync, readdirSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { DiscordAPIError } from "@discordjs/rest";
import { PermissionFlagsBits as P } from "discord-api-types/v10";
import { clock, closeCdn, cut, differences, held, moveTime, picture, portrait, smallServer, toolsOver } from "./backup-model.mjs";

const DAY = 86_400_000;
const realNow = Date.now;
const text = (x) => JSON.stringify(x ?? null);
const named = (s, n) => [...s.channels.values()].filter((c) => c.name === n);
const role = (s, n) => s.roles.find((r) => r.name === n);
const perms = (s, c) => c.permission_overwrites.map((o) => `${o.id === s.G ? "@everyone" : (s.roles.find((r) => r.id === o.id)?.name ?? s.members.get(o.id)?.user.username ?? o.id)} +${o.allow} -${o.deny}`).sort().join(", ");
const refuse = (status, message, method, path) => new DiscordAPIError({ code: 0, message }, 0, status, method, path, {});
// The first request that matches fails once; every one does with `always`.
const failing = (method, path, { status = 500, always = false } = {}) => {
  let n = 0;
  return (when, m, p) => (when === "before" && m === method && path.test(p) && (always || n++ === 0) ? refuse(status, "Internal Server Error", m, p) : undefined);
};
const holding = (path, fields, ms = 480_000) => (when, m, p, o) => (when === "before" && m === "PATCH" && p === path && fields.some((f) => f in (o.body ?? {})) ? held("PATCH", "/channels/:id", ms) : undefined);
const patched = (over) => {
  const was = {};
  for (const k of Object.keys(over)) {
    was[k] = fs[k];
    fs[k] = over[k](was[k]);
  }
  syncBuiltinESMExports();
  return () => {
    Object.assign(fs, was);
    syncBuiltinESMExports();
  };
};
const full = () => Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" });

export async function trouble(check) {
  const store = await import("../dist/backup/store.js");
  const make = await import("../dist/backup/make.js");
  const { runInRequest } = await import("../dist/requestContext.js");
  const changing = (f) => runInRequest({ changes: true }, f);
  const saved = Object.fromEntries(["DISCORD_MCP_DATA_DIR", "DISCORD_MCP_AUTO_BACKUPS", "DISCORD_MCP_CONFIRM", "DISCORD_MCP_ALLOW_PRIVATE_URLS"].map((k) => [k, process.env[k]]));
  const dir = mkdtempSync(join(tmpdir(), "dmcp-backup-trouble-"));
  process.env.DISCORD_MCP_DATA_DIR = dir;
  process.env.DISCORD_MCP_ALLOW_PRIVATE_URLS = "true";
  delete process.env.DISCORD_MCP_AUTO_BACKUPS;
  delete process.env.DISCORD_MCP_CONFIRM;
  Date.now = () => realNow() + clock.ahead;
  const folder = (s) => join(dir, "backups", s.G);
  // A server with a backup called ok, a minute later.
  const world = async (options = {}, before = () => {}, backup = {}) => {
    const w = smallServer(options);
    w.at = Date.now() - 20 * DAY;
    await before(w);
    const tools = await toolsOver(w.s);
    await tools.raw("backup_server", { label: "ok", ...backup });
    moveTime(60_000);
    return { ...w, ...tools, good: portrait(w.s) };
  };

  try {
    // --- a channel that is like its category for a moment (see below) -------
    // First, since a plan does not outlast the time that passes in here.
    {
      const w = smallServer(); const { s, info, member } = w;
      const { call, raw } = await toolsOver(s);
      s.addChannel({ at: Date.now() - DAY, name: "vault", parent_id: info.id, permission_overwrites: [{ id: s.G, type: 0, allow: "0", deny: String(P.ViewChannel | P.Connect) }] });
      const plan = await raw("plan_server_build", { update_existing: true, blueprint: { roles: [], channels: [], categories: [{ name: "Info", private_to: ["Member"], channels: [] }] } });
      const r = await call("execute_build_plan", { plan_id: plan.data.plan_id });
      check(!r.isError && info.permission_overwrites.some((o) => o.id === member.id) && !named(s, "vault")[0].permission_overwrites.some((o) => o.id === member.id), `build: a category made private to a role does not let that role into a closed channel of it (${perms(s, info)}; ${perms(s, named(s, "vault")[0])}; ${r.summary})`);
    }

    // --- going on after a step that failed ---------------------------------
    {
      const { s, mods, staff, general, raw, call, good } = await world();
      s.dropRole(mods.id); s.dropChannel(staff.id); s.dropChannel(general.id);
      s.trouble = failing("POST", /roles$/);
      const first = await call("restore_backup", { backup: "ok" });
      check(/1 step\(s\) did not go through in full.* more thing\(s\) wait for those; still_different says which/.test(first.summary) && !/as in the backup/.test(first.summary) && /permissions of \\"Mod\\"/.test(text(first.data.still_different)), `restore: what was done without something that failed is said to wait for it (${first.summary})`);
      const next = await raw("restore_backup", { continue_id: first.data.continue_id });
      check(!next.isError && /it is as in the backup/.test(next.summary) && perms(s, named(s, "staff")[0]) === "@everyone +0 -1024, Mod +1024 -0", `restore: going on puts it right, without asking again (${next.summary})`);
      check(differences({ ...good, members: 0 }, { ...portrait(s), members: 0 }).length === 0, "restore: and then the server is as it was");
      check(next.data.change_ids?.length === 2 && next.data.change_ids.every((id) => next.summary.includes(id)), "restore: undo is told about both halves");
    }
    {
      const { s, general, raw, call } = await world();
      s.dropChannel(general.id);
      s.trouble = failing("POST", /channels$/);
      const first = await call("restore_backup", { backup: "ok" });
      check(first.isError && /Nothing was restored/.test(first.summary) && first.data.continue_id, `restore: a setting whose channel is not back does not count as restored (${first.summary})`);
      await raw("restore_backup", { continue_id: first.data.continue_id });
      check(s.guild.system_channel_id === named(s, "general")[0]?.id, "restore: a setting that points at a channel is set once the channel is back");
    }
    {
      const { s, info, rules, staff, raw, call } = await world();
      for (const c of [rules, staff, info]) s.dropChannel(c.id);
      s.trouble = failing("POST", /channels$/);
      const first = await call("restore_backup", { backup: "ok" });
      await raw("restore_backup", { continue_id: first.data.continue_id });
      check(["rules", "staff"].every((n) => named(s, n)[0].parent_id === named(s, "Info")[0].id), "restore: channels go into their category once that is back");
    }

    {
      // With the connection gone, nothing more is sent.
      const { s, rules, staff, general, raw, call } = await world();
      for (const c of [rules, staff, general]) s.dropChannel(c.id);
      let tried = 0;
      s.trouble = (when) => (when === "before" && (tried += 1) ? cut() : undefined);
      const r = await call("restore_backup", { backup: "ok" });
      check(tried === 1 && /connection to Discord was lost/.test(r.summary), `restore: a lost connection ends it there (${tried} tried, ${r.summary})`);
      s.trouble = undefined;
      const next = await raw("restore_backup", { continue_id: r.data.continue_id });
      check(!next.isError && !next.data.confirm_token && s.channels.size === 4, `restore: and once it is back, what was agreed to goes on (${next.summary})`);
    }

    // --- what was agreed to, and only that ---------------------------------
    {
      const { s, mods, raw, call } = await world({}, ({ mods: m }) => { m.permissions = String(P.Administrator); });
      mods.color = 0xff0000; mods.colors = { primary_color: 0xff0000, secondary_color: null, tertiary_color: null };
      s.trouble = (when, m, p) => (when === "before" && m === "PATCH" && p.endsWith(`/roles/${mods.id}`) ? held("PATCH", "/guilds/:id/roles/:id", 480_000) : undefined);
      const first = await call("restore_backup", { backup: "ok" });
      s.trouble = undefined;
      mods.permissions = "0";
      const next = await raw("restore_backup", { continue_id: first.data.continue_id });
      check(mods.permissions === "0" && next.data.confirm_token && /Mod.*gets powers back/.test(text(next.data.preview?.look_at)), `restore: going on does not hand back powers that were not part of the yes (${next.summary})`);
    }
    {
      const { s, raw, call } = await world();
      s.guild.name = "NUKED";
      s.trouble = (when, m, p) => (when === "before" && m === "PATCH" && p === `/guilds/${s.G}` ? held("PATCH", "/guilds/:id", 480_000) : undefined);
      const first = await call("restore_backup", { backup: "ok" });
      s.trouble = undefined;
      s.guild.verification_level = 4;
      const next = await raw("restore_backup", { continue_id: first.data.continue_id });
      check(s.guild.verification_level === 4 && s.guild.name === "NUKED" && next.data.confirm_token && /needs another yes/.test(next.summary), `restore: nor lowers a protection raised since (${next.summary})`);
      const yes = await raw("restore_backup", { continue_id: first.data.continue_id, confirm_token: next.data.confirm_token });
      check(!yes.isError && s.guild.name === "Garden" && s.guild.verification_level === 1, `restore: another yes covers what is left now (${yes.summary})`);
    }
    {
      const { s, raw, call, general } = await world();
      s.dropChannel(general.id);
      s.addChannel({ name: "ideas" });
      s.trouble = failing("POST", /channels$/);
      const first = await call("restore_backup", { backup: "ok", remove_newer: true });
      const writes = s.counts.writes;
      const dry = await raw("restore_backup", { continue_id: first.data.continue_id, dry_run: true });
      check(s.counts.writes === writes && /^Dry run: nothing was changed/.test(dry.summary) && /are done\. Going on would restore/.test(dry.summary), `restore: a dry run of going on changes nothing (${dry.summary})`);
      const more = await raw("restore_backup", { continue_id: first.data.continue_id, leave: ["ideas"] });
      check(more.isError && /nothing else can be passed with it/.test(more.summary) && s.counts.writes === writes, "restore: going on takes no other choices, and says so");
      process.env.DISCORD_MCP_CONFIRM = "dialog";
      const strict = await raw("restore_backup", { continue_id: first.data.continue_id });
      delete process.env.DISCORD_MCP_CONFIRM;
      check(strict.isError && s.counts.writes === writes, "restore: where only a dialog may agree, going on needs one too");
    }
    {
      // One that takes the old name while a restore waits is nobody's yes.
      const { s, mods, bob, raw, call } = await world();
      s.dropRole(mods.id); s.guild.name = "x";
      s.trouble = failing("POST", /roles$/, { always: true });
      const first = await call("restore_backup", { backup: "ok" });
      s.trouble = undefined; moveTime(60_000);
      const fake = s.addRole({ name: "Mod", position: 1 });
      s.members.get(bob).roles.push(fake.id);
      const next = await raw("restore_backup", { continue_id: first.data.continue_id });
      check(fake.permissions === "0" && next.data.confirm_token && /is not the one from the backup/.test(text(next.data.preview?.look_at)), `restore: a role somebody made in the meantime gets nothing without another yes (${next.summary})`);
    }
    {
      // Nor is one made while the restore was at work.
      const { s, mods, raw, call } = await world();
      s.dropRole(mods.id); s.guild.name = "x";
      const fails = failing("POST", /roles$/, { always: true });
      s.trouble = (when, m, p, o) => { const e = fails(when, m, p, o); if (e && !role(s, "Mod")) s.addRole({ name: "Mod", position: 1 }); return e; };
      const first = await call("restore_backup", { backup: "ok" });
      s.trouble = undefined;
      const next = await raw("restore_backup", { continue_id: first.data.continue_id });
      check(role(s, "Mod").permissions === "0" && !perms(s, named(s, "staff")[0]).includes("Mod") && next.data.confirm_token && /is not the one from the backup/.test(text(next.data.preview.look_at)), `restore: nor does one made while it was running, in the role or in a channel (${next.summary})`);
    }
    {
      // A tag's emoji could not be made: the tags are what was agreed to,
      // however their difference reads now.
      const { s, raw, call, good } = await world({}, ({ s: x }) => {
        const e = x.addEmoji({ at: Date.now() - DAY, name: "star", bytes: picture("star") });
        x.addChannel({ at: Date.now() - DAY, type: 15, name: "ideas", available_tags: [{ id: x.newId(Date.now() - DAY), name: "hot", moderated: false, emoji_id: e.id, emoji_name: null }] });
      });
      s.dropEmoji(s.emojis[0].id); named(s, "ideas")[0].available_tags = [];
      s.trouble = failing("POST", /emojis$/);
      const first = await call("restore_backup", { backup: "ok" });
      const next = await raw("restore_backup", { continue_id: first.data.continue_id });
      check(!next.data.confirm_token && !next.data.other_differences && differences(good, portrait(s)).length === 0, `restore: a forum's tags get their emoji once it is back (${next.summary})`);
    }
    {
      // Discord takes a change and does not make it.
      const { s, general, call } = await world();
      general.topic = "nuked";
      const real = s.request;
      s.request = async (m, p, o) => { if (m === "PATCH" && p === `/channels/${general.id}`) return real("GET", p); return real(m, p, o); };
      const r = await call("restore_backup", { backup: "ok" });
      check(/1 thing\(s\) still differ; still_different says which/.test(r.summary) && /#general/.test(text(r.data.still_different)), `restore: what Discord took and did not do is not called done (${r.summary})`);
    }
    {
      // The app is gone in the middle: its half is undone too.
      const { s, raw } = await world({}, ({ s: x }) => { for (let i = 0; i < 8; i += 1) x.addChannel({ at: Date.now() - DAY, name: `room-${i}` }); });
      for (let i = 0; i < 8; i += 1) s.dropChannel(named(s, `room-${i}`)[0].id);
      const p = await raw("restore_backup", { backup: "ok" });
      let n = 0; const real = s.request; let gone; const died = new Promise((r) => (gone = r));
      s.request = async (m, path, o) => { if (m === "POST" && /channels$/.test(path) && ++n > 4) { gone(); return new Promise(() => {}); } return real(m, path, o); };
      void raw("restore_backup", { backup: "ok", confirm_token: p.data.confirm_token });
      await died; s.request = real;
      check((await raw("restore_backup", { backup: "ok", confirm_token: "0".repeat(32) })).data.error_kind === "busy", "restore: while one runs, another does not start");
      moveTime(7 * 60_000);
      const left = (await raw("list_backups")).data.unfinished_restore;
      named(s, "general")[0].topic = "rewritten by the owner";
      const again = await raw("restore_backup", { continue_id: left.continue_id });
      check(again.data.confirm_token && /cut off/.test(again.summary), `restore: one that was cut off is shown again first (${again.summary})`);
      const done = await raw("restore_backup", { continue_id: left.continue_id, confirm_token: again.data.confirm_token });
      check(done.data.change_ids?.length === 2, "restore: what the one that was cut off did is known");
      const u = await raw("undo_change", { change_ids: done.data.change_ids });
      await raw("undo_change", { change_ids: done.data.change_ids, confirm_token: u.data.confirm_token });
      check([...s.channels.values()].filter((c) => c.name.startsWith("room")).length === 0, "restore: and all of it is undone");
    }
    {
      // Two calls at the end of a run: one plans before the other is done.
      const { s, general, member, raw } = await world();
      s.dropChannel(general.id); s.dropRole(member.id);
      const p = await raw("restore_backup", { backup: "ok" });
      const [a, b] = await Promise.all([0, 1].map(() => raw("restore_backup", { backup: "ok", confirm_token: p.data.confirm_token })));
      check(named(s, "general").length === 1 && s.roles.filter((r) => r.name === "Member").length === 1 && [a, b].filter((x) => x.isError).length === 1, `restore: called twice at once it runs once (${[a, b].map((x) => x.summary.slice(0, 80)).join(" | ")})`);
    }
    {
      const { s, raw } = await world();
      s.guild.name = "NUKED";
      s.welcome = { description: "nuked", welcome_channels: [] };
      s.addRule({ name: "words", trigger_metadata: { keyword_filter: ["zzz"] } });
      await raw("backup_server", { label: "two" });
      s.automod[0].trigger_metadata = { keyword_filter: ["a"] };
      const p = await raw("restore_backup", { backup: "two" });
      s.automod[0].trigger_metadata = { keyword_filter: ["a", "b", "a list somebody just wrote"] };
      const r = await raw("restore_backup", { backup: "two", confirm_token: p.data.confirm_token });
      check(s.automod[0].trigger_metadata.keyword_filter.length === 3 && r.data.confirm_token && /changed since that preview/.test(r.summary), "restore: a yes is not for a list somebody rewrote after the preview");
    }
    {
      // How many have a role is told only three times in two minutes.
      const { s, mods, raw, bob } = await world();
      mods.permissions = "0";
      const p = await raw("restore_backup", { backup: "ok" });
      const real = s.request;
      s.request = async (m, path, o) => { if (/member-counts$/.test(path)) throw held("GET", "/guilds/:id/roles/member-counts", 60_000); return real(m, path, o); };
      const r = await raw("restore_backup", { backup: "ok", confirm_token: p.data.confirm_token });
      check(!r.isError && mods.permissions !== "0", `restore: a number Discord does not give again is no change of the server (${r.summary})`);
      const fresh = s.addRole({ name: "raider", position: 1 });
      s.members.get(bob).roles.push(fresh.id); s.request = real; moveTime(200_000);
      const gone = await raw("restore_backup", { backup: "ok", remove_newer: true });
      s.request = async (m, path, o) => { if (/member-counts$/.test(path)) throw held("GET", "/guilds/:id/roles/member-counts", 60_000); return real(m, path, o); };
      check(!(await raw("restore_backup", { backup: "ok", remove_newer: true, confirm_token: gone.data.confirm_token })).data.confirm_token && !role(s, "raider"), "restore: nor for a role that goes");
      s.request = real; mods.permissions = "0"; moveTime(200_000);
      const q = await raw("restore_backup", { backup: "ok" });
      s.members.get(bob).roles.push(mods.id);
      const more = await raw("restore_backup", { backup: "ok", confirm_token: q.data.confirm_token });
      check(mods.permissions === "0" && more.data.confirm_token, `restore: more people about to get powers than were said is one (${more.summary})`);
    }

    // --- a server that was filled up ---------------------------------------
    {
      const { s, raw, call, good } = await world();
      for (const c of [...s.channels.values()]) s.dropChannel(c.id);
      for (let i = 0; i < 500; i += 1) s.addChannel({ name: `raid-${i}` });
      const without = await raw("restore_backup", { backup: "ok" });
      check(/Only 0 of the 4 channels to make again fit: this server can have 500 and has 500\. Delete some first, or use remove_newer/.test(text(without.data.preview.cannot_or_will_not)), "restore: no room for what is made again is said before anything runs");
      const r = await call("restore_backup", { backup: "ok", remove_newer: true });
      check(!r.isError && s.channels.size === 4 && differences(good, portrait(s)).length === 0 && /it is as in the backup/.test(r.summary), `restore: with remove_newer a server filled to the last channel is cleared first (${r.summary})`);
      const u = await call("undo_change", { change_id: r.data.change_id });
      check(!u.warnings.length && s.channels.size === 500, `undo: and filled again in one go (${u.summary})`);
    }
    {
      const { s, mods, member, call } = await world();
      s.dropRole(mods.id); s.dropRole(member.id);
      while (s.roles.length < 250) s.addRole({ name: `raid-${s.roles.length}` });
      s.botRole.position = 400;
      const r = await call("restore_backup", { backup: "ok", remove_newer: true });
      check(!r.isError && !r.data.not_done && s.roles.length === 5 && perms(s, named(s, "staff")[0]) === "@everyone +0 -1024, Mod +1024 -0", `restore: and so is one filled with roles (${r.summary})`);
      check(s.log.findIndex((l) => /^DELETE .*\/roles\//.test(l)) < s.log.findIndex((l) => /^POST \S*\/roles /.test(l)), "restore: roles made since are gone before anything else happens");
    }

    // --- one channel's limit is its own ------------------------------------
    for (const admin of [true, false]) {
      const who = admin ? "" : ", for a bot that is no administrator";
      const { s, rules, staff, mods, call } = await world({ admin }, ({ staff: c, s: x }) => { c.permission_overwrites.push({ id: x.BOT, type: 1, allow: String(P.ViewChannel | P.ManageChannels), deny: "0" }); });
      rules.name = "nuked"; staff.permission_overwrites = [];
      s.trouble = holding(`/channels/${rules.id}`, ["name"]);
      const r = await call("restore_backup", { backup: "ok" });
      check(perms(s, staff).includes("@everyone +0 -1024") && perms(s, staff).includes("Mod +1024") && mods && r.data.not_done?.length === 1, `restore: a name Discord holds back on one channel does not leave the next one open${who} (${perms(s, staff)})`);
    }
    {
      const { s, general, call } = await world({ admin: false });
      Object.assign(general, { name: "nuked", permission_overwrites: [{ id: s.G, type: 0, allow: "0", deny: String(P.SendMessages) }] });
      s.trouble = holding(`/channels/${general.id}`, ["name"]);
      const r = await call("restore_backup", { backup: "ok" });
      check(!r.isError && r.data.change_id && /did not go through in full/.test(r.summary) && general.permission_overwrites.length === 0, `restore: permissions that went back while the name could not are not called nothing (${r.summary})`);
    }
    {
      const { s, general, call } = await world();
      Object.assign(general, { name: "nuked", topic: "nuked", nsfw: true, rate_limit_per_user: 9 });
      s.trouble = (when, m, p, o) => {
        if (when !== "before" || m !== "PATCH" || p !== `/channels/${general.id}`) return undefined;
        const k = Object.keys(o.body);
        if (k.length > 1 || k[0] === "nsfw") return refuse(400, "nsfw: not allowed now", m, p);
        return k[0] === "topic" ? held("PATCH", "/channels/:id", 480_000) : undefined;
      };
      const r = await call("restore_backup", { backup: "ok" });
      check(r.data.change_id && general.name === "general" && general.rate_limit_per_user === 0 && general.topic === "nuked", `restore: fields put back one at a time are recorded, whatever happens to the last (${r.summary})`);
      s.trouble = undefined;
      await call("undo_change", { change_id: r.data.change_id });
      check(general.name === "nuked" && general.rate_limit_per_user === 9, "undo: so that they can be undone");
    }

    // --- what the bot may do changes along the way -------------------------
    {
      const own = (x) => ({ id: x.BOT, type: 1, allow: String(P.ViewChannel | P.ManageChannels), deny: "0" });
      const closed = (x, mods) => [{ id: x.G, type: 0, allow: "0", deny: String(P.ViewChannel) }, { id: mods.id, type: 0, allow: String(P.ViewChannel), deny: "0" }, own(x)];
      const { s, staff, mods, call } = await world({ admin: false }, ({ s: x, mods: m }) => { for (const n of ["a", "b", "c", "d"]) x.addChannel({ at: Date.now() - DAY, name: n, permission_overwrites: closed(x, m) }); });
      const everyone = s.roles.find((r) => r.id === s.G);
      everyone.permissions = String(BigInt(everyone.permissions) | P.Administrator);
      for (const n of ["a", "b", "c", "d"]) named(s, n)[0].permission_overwrites = [];
      s.dropChannel(staff.id);
      const r = await call("restore_backup", { backup: "ok" });
      check(!r.data.not_done && ["a", "b", "c", "d"].every((n) => perms(s, named(s, n)[0]).includes("@everyone +0 -1024")) && mods, `restore: private channels are closed again though everyone, the bot too, was an administrator (${r.summary})`);
    }
    {
      const { s, call } = await world({ admin: false }, ({ s: x, member }) => {
        const helper = x.addRole({ at: Date.now() - DAY, name: "Bots", position: 1 });
        x.members.get(x.BOT).roles.push(helper.id);
        for (const n of ["a", "b", "c", "d"]) x.addChannel({ at: Date.now() - DAY, name: n, permission_overwrites: [{ id: member.id, type: 0, allow: String(P.AttachFiles), deny: "0" }] });
      });
      for (const n of ["a", "b", "c", "d"]) s.dropChannel(named(s, n)[0].id);
      role(s, "Bots").permissions = String(P.AttachFiles);
      const r = await call("restore_backup", { backup: "ok" });
      check(!r.data.not_done && ["a", "b", "c", "d"].every((n) => perms(s, named(s, n)[0]) === `Member +${P.AttachFiles} -0`) && role(s, "Bots").permissions === "0", `restore: a role the bot has gives up its powers last (${r.summary})`);
    }
    {
      const { s, call } = await world({ admin: false }, ({ s: x }) => {
        const key = x.addRole({ at: Date.now() - DAY, name: "Key", position: 1 });
        x.members.get(x.BOT).roles.push(key.id);
        x.addChannel({ at: Date.now() - DAY, name: "vault", permission_overwrites: [{ id: x.G, type: 0, allow: "0", deny: String(P.ViewChannel) }, { id: key.id, type: 0, allow: String(P.ViewChannel), deny: "0" }] });
      });
      s.members.get(s.BOT).roles.pop();
      const everyone = s.roles.find((r) => r.id === s.G);
      everyone.permissions = String(BigInt(everyone.permissions) | P.Administrator);
      const vault = named(s, "vault")[0];
      vault.permission_overwrites = [];
      const r = await call("restore_backup", { backup: "ok" });
      check(!r.data.not_done && perms(s, vault).includes("@everyone +0 -1024") && s.sees(vault), `restore: the bot does not shut itself out while it loses Administrator (${perms(s, vault)})`);
    }

    // --- a channel that is like its category for a moment -------------------
    // A category's permissions change one at a time, and Discord makes each
    // change in the channels that are like the category just then.
    {
      const seen = (x) => ({ id: x.BOT, type: 1, allow: String(P.ViewChannel | P.ManageChannels), deny: "0" });
      const shut = (x) => ({ id: x.G, type: 0, allow: "0", deny: String(P.ViewChannel) });
      const into = (id) => ({ id, type: 0, allow: String(P.ViewChannel), deny: "0" });
      const { s, info, member, mods, call } = await world({ admin: false }, ({ s: x, info: c, member: m, mods: n }) => {
        c.permission_overwrites = [seen(x), shut(x), into(m.id), into(n.id)];
        x.addChannel({ at: Date.now() - DAY, name: "vault", parent_id: c.id, permission_overwrites: [seen(x), shut(x)] });
        x.addChannel({ at: Date.now() - DAY, name: "mods-only", parent_id: c.id, permission_overwrites: [seen(x), shut(x), into(n.id)] });
      });
      info.permission_overwrites = [];
      const r = await call("restore_backup", { backup: "ok" });
      const who = (n) => named(s, n)[0].permission_overwrites.map((o) => o.id);
      check(!who("vault").includes(member.id) && !who("vault").includes(mods.id) && !who("mods-only").includes(member.id) && who("vault").length === 2 && info.permission_overwrites.length === 4, `restore: a channel closed to more people than its category stays closed while the category is put right (${perms(s, named(s, "vault")[0])}; ${perms(s, named(s, "mods-only")[0])}; ${r.summary})`);
      const u = await call("undo_change", { change_id: r.data.change_id });
      check(!u.isError && info.permission_overwrites.length === 0 && who("vault").length === 2 && who("mods-only").length === 3, `undo: and while that is undone (${perms(s, named(s, "vault")[0])}; ${perms(s, named(s, "mods-only")[0])})`);
    }
    {
      // Closing a category writes the bot's own access first.
      const { s, info, call } = await world({ admin: false }, ({ s: x, info: c }) => {
        c.permission_overwrites = [];
        x.addChannel({ at: Date.now() - DAY, name: "bot-room", parent_id: c.id, permission_overwrites: [{ id: x.BOT, type: 1, allow: String(P.ViewChannel), deny: "0" }] });
        x.addChannel({ at: Date.now() - DAY, name: "follows", parent_id: c.id });
      });
      const r = await call("set_channel_permissions", { channel: "Info", target: "@everyone", deny: ["view_channel"] });
      const now = perms(s, named(s, "bot-room")[0]);
      check(!r.isError && info.permission_overwrites.length === 2 && !now.includes("@everyone") && perms(s, named(s, "follows")[0]).includes("@everyone +0 -1024"), `set_channel_permissions: a channel that is like the category only once the bot has its own access there keeps its own (${now}; ${perms(s, info)}; ${r.summary})`);
    }

    // --- somebody left a way back in ---------------------------------------
    {
      const { s, bob, staff, raw, call } = await world({}, ({ s: x, staff: c }) => {
        const crew = x.addRole({ at: Date.now() - DAY, name: "Crew", permissions: "0", position: 1 });
        c.permission_overwrites.push({ id: crew.id, type: 0, allow: String(P.ViewChannel | P.ManageMessages), deny: "0" });
      });
      s.dropRole(role(s, "Crew").id);
      const fake = s.addRole({ name: "Crew", position: 1 });
      s.members.get(bob).roles.push(fake.id);
      const look = async () => text((await raw("restore_backup", { backup: "ok" })).data.preview?.look_at);
      const first = await look();
      check(/The role \\"Crew\\" is not the one from the backup.*1 member has it.*It would be let in where the old one was: #staff/.test(first), `restore: a role that only has the old one's name is pointed out before it is let in (${first})`);
      s.guild.name = "x";
      await call("restore_backup", { backup: "ok", parts: ["settings"] });
      check(/is not the one from the backup/.test(await look()), "restore: and every time again, whatever was restored in between");
      check(perms(s, staff).includes("Crew") === false, "restore: a preview lets nobody in");
    }
    {
      const { s, admins, bob, raw } = await world({}, () => {}, { include_member_roles: true });
      const { permissions, position } = admins;
      s.dropRole(admins.id);
      const fake = s.addRole({ name: "Admin", permissions, position });
      s.members.get(bob).roles.push(fake.id);
      const r = await raw("restore_backup", { backup: "ok", remove_newer: true });
      const c = await raw("compare_backup", { backup: "ok" });
      check(!/already as in/.test(r.summary) && /The role "Admin" is not the one from the backup.*is an administrator role/.test(r.summary) && !/Nothing changed/.test(c.summary), `compare: a look-alike with the same powers is not "nothing changed" (${c.summary})`);
    }
    {
      const { s, admins, bob, raw } = await world({}, () => {}, { include_member_roles: true });
      s.members.get(bob).roles.push(admins.id);
      const c = await raw("compare_backup", { backup: "ok" });
      const r = await raw("restore_backup", { backup: "ok" });
      check([c, r].every((x) => /"Admin", which is an administrator role and allows everything, was given to 1 member since the copy, who keeps it: "bob"/.test(x.summary)) && !/already as in/.test(r.summary), `compare: somebody made an administrator since is said (${c.summary})`);
    }
    {
      const { s, member, raw, call } = await world({ admin: false });
      member.permissions = String(P.Administrator);
      const c = await raw("compare_backup", { backup: "ok" });
      check(/1 changed/.test(c.summary) && /gained administrator/.test(text(c.data.changed)), `compare: says what changed whether or not the bot could change it (${text(c.data.changed)})`);
      const nothing = await raw("restore_backup", { backup: "ok" });
      check(/There is nothing this can put back/.test(nothing.summary) && /The role "Member" keeps administrator, which it did not have in the backup/.test(nothing.summary), `restore: a power the bot cannot take away is said, with whose it is (${nothing.summary})`);
      s.guild.name = "x";
      const r = await call("restore_backup", { backup: "ok" });
      check(/The role \\"Member\\" keeps administrator/.test(text(r.preview.data.preview.look_at)) && !/ it is as in the backup/.test(r.summary) && /1 thing\(s\) are not as in the backup/.test(r.summary), `restore: before and after (${r.summary})`);
    }

    // --- whether it is as in the backup ------------------------------------
    {
      const { s, ann, bob, raw } = await world({}, () => {}, { include_bans: true });
      for (const u of [ann, bob]) { s.members.delete(u); s.bans.set(u, { user: { id: u, username: "x" }, reason: "raid" }); }
      const c = await raw("compare_backup", { backup: "ok" });
      check(/2 people were banned since the copy and stay banned/.test(c.summary), `compare: bans made since are said (${c.summary})`);
    }
    {
      const { s, member, raw } = await world();
      member.position = 9;
      const [c, r] = [await raw("compare_backup", { backup: "ok" }), await raw("restore_backup", { backup: "ok" })];
      check(/1 changed/.test(c.summary) && /"Member" is at or above the bot's own role now, so the bot cannot move it back down/.test(r.summary), `restore: a role lifted above the bot is said (${r.summary})`);
      s.botRole.position = 20;
      check(!/already as in/.test((await raw("restore_backup", { backup: "ok" })).summary), "restore: and put back in place once the bot is above it");
    }
    {
      const { s, admins, ann, raw } = await world({}, ({ s: x, admins: a, ann: n }) => { a.position = 5; x.members.get(n).roles.push(a.id); }, { include_member_roles: true });
      admins.name = "pwned";
      check(/name was \\"Admin\\", now \\"pwned\\"/.test(text((await raw("compare_backup", { backup: "ok" })).data.changed)), "compare: a role above the bot that was renamed is a change");
      admins.name = "Admin";
      s.members.get(ann).roles = s.members.get(ann).roles.filter((x) => x !== admins.id);
      const r = await raw("restore_backup", { backup: "ok" });
      check(/"Admin" is at or above the bot's own role, so the bot cannot give it back to 1 member who had it: "ann"/.test(r.summary), `restore: a role above the bot that somebody lost is said (${r.summary})`);
    }
    {
      const { s, mods, raw } = await world({}, () => {}, { include_member_roles: true });
      s.dropRole(mods.id);
      const r = await raw("restore_backup", { backup: "ok", parts: ["member_roles"] });
      check(/"Mod" is gone, so 1 member who had it cannot get it back; restore the roles too for that: "ann"/.test(r.summary), `restore: members' roles alone cannot bring back a role that is gone (${r.summary})`);
    }
    {
      const { s, admins, call } = await world({ admin: false }, ({ admins: a }) => { a.position = 5; a.permissions = String(P.KickMembers); });
      s.dropRole(admins.id);
      const r = await call("restore_backup", { backup: "ok" });
      check(/It was above the bot's own role and comes back below it; a person can drag it up/.test(text(r.preview.data.preview.changes)) && /It was above/.test(text(r.data.worth_knowing) + text(r.preview.data)), "restore: a role that was above the bot comes back below it, and that is said");
    }
    {
      const { s, raw } = await world({ admin: false }, ({ s: x }) => {
        const ev = x.roles.find((r) => r.id === x.G);
        ev.permissions = String(P.ViewChannel | P.SendMessages);
        x.botRole.permissions = String(BigInt(x.botRole.permissions) & ~P.Connect);
        role(x, "Mod").permissions = String(P.KickMembers | P.ManageMessages);
        x.addChannel({ at: Date.now() - DAY, type: 2, name: "VIP lounge", permission_overwrites: [{ id: x.G, type: 0, allow: "0", deny: String(P.Connect) }] });
      });
      s.dropChannel(named(s, "VIP lounge")[0].id);
      const p = await raw("restore_backup", { backup: "ok" });
      check(/@everyone can do more than in the backup \(connect\) in \\"VIP lounge\\" \(voice\)/.test(text(p.data.preview.look_at)), `restore: a channel that comes back more open than it was is named, with whose doing it is (${text(p.data.preview.look_at)})`);
      const r = await raw("restore_backup", { backup: "ok", confirm_token: p.data.confirm_token });
      check(!/ it is as in the backup/.test(r.summary) && r.data.not_as_in_backup?.length === 1, `restore: and not called as in the backup afterwards (${r.summary})`);
    }

    // --- leaving things alone ----------------------------------------------
    {
      const { s, mods, general, raw, call } = await world();
      mods.name = "Moderators"; general.name = "lounge"; s.guild.name = "x";
      await call("restore_backup", { backup: "ok", leave: ["Moderators", "#lounge"] });
      check(mods.name === "Moderators" && general.name === "lounge" && s.guild.name === "Garden", `restore: what is left alone may be named as it is called now (${mods.name}, ${general.name})`);
      check(/already as in/.test((await raw("restore_backup", { backup: "ok", leave: ["Mod", "general"] })).summary), "restore: or as it was called then");
    }
    {
      const { member, mods, admins, staff, rules, raw } = await world();
      Object.assign(member, { position: 3 }); Object.assign(mods, { position: 1 }); Object.assign(admins, { position: 2 });
      staff.position = 0; rules.position = 1;
      check(/already as in/.test((await raw("restore_backup", { backup: "ok", leave: ["Member", "Mod", "Admin", "staff", "rules"] })).summary), "restore: what is left alone is not moved either");
    }

    {
      const { s, member, mods, admins, staff, rules, raw, call } = await world({}, ({ s: x, info }) => { x.addChannel({ at: Date.now() - DAY, name: "faq", parent_id: info.id, position: 2 }); });
      // Member and #staff were moved on purpose, the others were not.
      Object.assign(admins, { position: 1 }); Object.assign(mods, { position: 2 }); Object.assign(member, { position: 3 });
      staff.position = 0; named(s, "faq")[0].position = 1; rules.position = 2;
      await call("restore_backup", { backup: "ok", leave: ["Member", "staff"] });
      const roles = [...s.roles].sort(s.rank).map((r) => r.name), at = (n) => named(s, n)[0].position;
      check(roles.indexOf("Mod") < roles.indexOf("Admin") && roles.indexOf("Member") > roles.indexOf("Mod") && at("rules") < at("faq") && at("staff") < at("rules"), `restore: the others are put in order around it (${roles}; rules ${at("rules")}, staff ${at("staff")}, faq ${at("faq")})`);
      check(!(await raw("restore_backup", { backup: "ok", leave: ["Member", "staff"] })).data.confirm_token, "restore: and then nothing is left");
    }

    // --- hidden from everyone now, open again after ------------------------
    {
      const { s, raw } = await world();
      const ev = s.roles.find((r) => r.id === s.G);
      ev.permissions = String(BigInt(ev.permissions) & ~P.ViewChannel);
      const p = await raw("restore_backup", { backup: "ok" });
      check(/These are hidden from everyone now and would be open again: the category \\"Info\\", #rules, #general\./.test(text(p.data.preview.look_at)), `restore: ending a lockdown says which channels open (${text(p.data.preview.look_at)})`);
    }
    {
      const { general, raw } = await world({}, ({ s: x, general: c }) => {
        const ev = x.roles.find((r) => r.id === x.G);
        ev.permissions = String(BigInt(ev.permissions) & ~P.ViewChannel);
        c.permission_overwrites = [{ id: x.G, type: 0, allow: String(P.ViewChannel), deny: "0" }];
      });
      general.permission_overwrites = [];
      const p = await raw("restore_backup", { backup: "ok" });
      check(/This is hidden from everyone now and would be open again: #general\./.test(text(p.data.preview.look_at)), "restore: so does a channel opened by its own setting");
    }

    // --- out of the bot's sight is not gone --------------------------------
    {
      const { s, info, raw, call } = await world({ admin: false }, ({ s: x, info: c }) => { c.permission_overwrites = [{ id: x.G, type: 0, allow: "0", deny: String(P.ViewChannel) }]; });
      named(s, "rules")[0].topic = "nuked";
      const p = await raw("restore_backup", { backup: "ok" });
      check(!/gone/.test(text(p.data)) && s.channels.has(info.id), `restore: a category the bot never saw is not called gone (${text(p.data.preview.changes)})`);
      s.dropChannel(named(s, "rules")[0].id);
      const r = await call("restore_backup", { backup: "ok" });
      const back = named(s, "rules");
      check(!r.data.not_done && back.length === 1 && back[0].parent_id === info.id && s.sees(back[0]) && /it is as in the backup/.test(r.summary), `restore: a channel of it goes back into it, and the bot is not locked out (${r.summary})`);
    }
    {
      const { s, raw } = await world({ admin: false }, ({ s: x, mods }) => {
        const log = x.addChannel({ at: Date.now() - DAY, name: "mod-log", permission_overwrites: [{ id: x.G, type: 0, allow: "0", deny: String(P.ViewChannel) }, { id: mods.id, type: 0, allow: String(P.ViewChannel), deny: "0" }] });
        x.addRule({ at: Date.now() - DAY, name: "watch", trigger_metadata: { keyword_filter: ["hm"] }, actions: [{ type: 2, metadata: { channel_id: log.id } }] });
        x.addRule({ at: Date.now() - DAY, name: "words", trigger_metadata: { keyword_filter: ["bad"] }, actions: [{ type: 1, metadata: {} }, { type: 2, metadata: { channel_id: log.id } }] });
      });
      const log = named(s, "mod-log")[0].id;
      s.automod.length = 0;
      let p = await raw("restore_backup", { backup: "ok" });
      const real = s.request;
      // In case Discord does not take a channel the bot cannot see.
      s.request = async (m, path, o) => { if (m === "POST" && /rules$/.test(path) && text(o.body).includes(log)) throw refuse(400, "actions: Missing Access", m, path); return real(m, path, o); };
      const r = await raw("restore_backup", { backup: "ok", confirm_token: p.data.confirm_token });
      check(s.automod.length === 1 && /Its alerts are left out: they went to a channel the bot cannot see/.test(text(r.data.worth_knowing)) && r.data.not_done?.length === 1, `restore: a rule Discord does not take with its alerts comes back without them (${text(r.data)})`);
      s.request = real;
      p = await raw("restore_backup", { backup: "ok" });
      await raw("restore_backup", { backup: "ok", confirm_token: p.data.confirm_token });
      check(s.automod.length === 2 && s.automod.every((x) => x.actions.some((a) => a.metadata?.channel_id === log)), "restore: alerts to a channel the bot cannot see go back where they can");
    }

    // --- smaller things on the way -----------------------------------------
    {
      const { s, member, mods, call } = await world({}, ({ s: x, member: m }) => { x.addEmoji({ at: Date.now() - DAY, name: "club", roles: [m.id], bytes: picture("club") }); });
      s.dropRole(member.id); s.emojis[0].roles = [mods.id]; s.guild.name = "x";
      s.trouble = failing("POST", /roles$/, { always: true });
      await call("restore_backup", { backup: "ok" });
      check(s.emojis[0].roles.length === 1, "restore: an emoji whose role could not be made stays limited, and is not opened to everyone");
    }
    {
      const { s, info, staff, call } = await world();
      const d = await call("delete_channel", { channel: staff.id });
      s.dropChannel(info.id); moveTime(60_000);
      await call("restore_backup", { backup: "ok" });
      await call("undo_change", { change_id: d.data.change_id });
      check(named(s, "staff").length === 1, "undo: a channel a restore made again, category and all, is not made twice");
    }
    {
      const { s, staff, call } = await world();
      const d = await call("delete_channel", { channel: staff.id });
      await call("restore_backup", { backup: "ok" });
      named(s, "staff")[0].name = "crew-room";
      await call("undo_change", { change_id: d.data.change_id });
      check(named(s, "staff").length === 0 && named(s, "crew-room").length === 1, "undo: nor when it was renamed since");
    }
    {
      const { s, info, staff, call } = await world();
      const d = await call("delete_channel", { channel: staff.id });
      s.dropChannel(info.id);
      await call("restore_backup", { backup: "ok", leave: ["staff"] });
      s.addChannel({ name: "staff", parent_id: named(s, "Info")[0].id });
      await call("undo_change", { change_id: d.data.change_id });
      check(named(s, "staff").length === 1, "undo: nor when a person made it again in the category that was");
    }
    {
      // A role goes first, and the order is put back after: undone, it is
      // among the ones it was among.
      const { s, member, mods, call } = await world();
      mods.position = 1; member.position = 2; s.roles.find((r) => r.name === "Admin").position = 4; s.botRole.position = 5;
      s.addRole({ name: "raider", position: 3 });
      const before = [...s.roles].sort(s.rank).map((r) => r.name).join();
      const r = await call("restore_backup", { backup: "ok", remove_newer: true });
      await call("undo_change", { change_id: r.data.change_id });
      check([...s.roles].sort(s.rank).map((x) => x.name).join() === before, `undo: a role that went before the order was put back is where it was (${[...s.roles].sort(s.rank).map((x) => x.name)}, was ${before})`);
    }
    {
      // Somebody past the members that are read has not left.
      const { s, staff, raw } = await world({}, ({ s: x, staff: c, member: m }) => {
        const base = BigInt(x.newId(Date.now() - DAY));
        const late = String(base + 10n ** 12n);
        x.members.set(late, { user: { id: late, username: "zoe", global_name: null }, roles: [m.id], nick: null });
        c.permission_overwrites.push({ id: late, type: 1, allow: String(P.ViewChannel), deny: "0" });
        const crowd = Array.from({ length: 100_000 }, (_, i) => ({ user: { id: String(BigInt(x.G) - 10n ** 12n + BigInt(i)), username: `m${i}` }, roles: [], nick: null }));
        const all = [...crowd, ...x.members.values()].sort((a, b) => (BigInt(a.user.id) < BigInt(b.user.id) ? -1 : 1));
        const at = new Map(all.map((u, i) => [u.user.id, i])); const real = x.request;
        x.request = async (method, p, o) => (method === "GET" && p === `/guilds/${x.G}/members` ? all.slice(o.query.get("after") === "0" ? 0 : at.get(o.query.get("after")) + 1).slice(0, 1000) : real(method, p, o));
        x.late = late;
      }, { include_member_roles: true });
      staff.permission_overwrites = staff.permission_overwrites.filter((o) => o.id !== s.late);
      const p = await raw("restore_backup", { backup: "ok" });
      check(/permissions of \\"zoe\\"/.test(text(p.data.preview?.changes)), `restore: in a server with more members than are read, one not among them is not taken to have left (${text(p.data.preview?.changes ?? p.summary)})`);
    }
    {
      const { s, raw } = await world({}, ({ s: x }) => { for (let i = 0; i < 8; i += 1) x.addChannel({ at: Date.now() - DAY, name: `room-${i}` }); });
      for (let i = 0; i < 8; i += 1) s.dropChannel(named(s, `room-${i}`)[0].id);
      const p = await raw("restore_backup", { backup: "ok" });
      let n = 0, go, here; const at4 = new Promise((r) => (here = r)), wait = new Promise((r) => (go = r)); const real = s.request;
      s.request = async (m, path, o) => { if (m === "POST" && /channels$/.test(path) && ++n === 5) { here(); await wait; } return real(m, path, o); };
      const running = raw("restore_backup", { backup: "ok", confirm_token: p.data.confirm_token });
      await at4;
      const list = (await raw("list_changes")).data.changes;
      const u = await raw("undo_change", { change_id: list[0].change_id });
      const blocked = await raw("undo_change", { change_id: list[0].change_id, confirm_token: u.data.confirm_token });
      check(blocked.isError && blocked.data.error_kind === "busy", `undo: does not run while a restore does (${blocked.summary})`);
      go(); await running; s.request = real;
      check([...s.channels.values()].filter((c) => c.name.startsWith("room")).length === 8, "undo: which then finishes");
    }
    {
      const { s, call, raw } = await world();
      const fresh = s.addRole({ name: "Verified", position: 1 });
      for (let i = 0; i < 1500; i += 1) s.addMember(`m${i}`, [fresh.id]);
      const party = s.addEmoji({ name: "party", bytes: picture("p") });
      s.cdn.delete(`emojis/${party.id}`);
      const r = await call("restore_backup", { backup: "ok", remove_newer: true });
      check(/1500 members had it; undo gives it back to the first 1000/.test(text(r.data.worth_knowing)) && /could not be saved, so undo_change cannot bring it back/.test(text(r.data.worth_knowing)), `restore: what undo could not bring back of something deleted is said (${text(r.data.worth_knowing)})`);
      check(!(await raw("list_changes")).isError, "restore: and all of it is on the list of changes");
    }
    {
      // Bans past what is read: one that was never lifted is not put back.
      const { s, raw } = smallServer().s ? await world({}, ({ s: x }) => {
        const base = BigInt(x.newId(Date.now() - DAY));
        for (let i = 0; i < 10_050; i += 1) { const id = String(base + BigInt(i) * 1000n); x.bans.set(id, { user: { id, username: `u${i}` }, reason: null }); }
        x.base = base;
      }, { include_bans: true }) : {};
      for (let i = 0; i < 5; i += 1) { const id = String(s.base - 5000n - BigInt(i)); s.bans.set(id, { user: { id, username: "old" }, reason: "raid" }); }
      const lifted = String(s.base + 1000n);
      s.bans.delete(lifted);
      const p = await raw("restore_backup", { backup: "ok" });
      check(/Banned again, 1:/.test(text(p.data.preview.changes)), `restore: with more bans than are read, only one that was lifted is put back (${text(p.data.preview?.changes ?? p.summary)})`);
    }
    {
      const { s, raw } = await world({}, ({ s: x }) => { const carl = x.newId(Date.now() - 80 * DAY); x.carl = carl; x.bans.set(carl, { user: { id: carl, username: "carl" }, reason: "spam" }); }, { include_bans: true });
      s.bans.delete(s.carl); s.members.set(s.carl, { user: { id: s.carl, username: "carl", global_name: null }, roles: [], nick: null });
      const p = await raw("restore_backup", { backup: "ok" });
      check(/1 of the people banned again is in the server now and would be removed: \\"carl\\"/.test(text(p.data.preview.look_at)), "restore: a ban that takes somebody out of the server is pointed out, whatever else is in the backup");
    }
    {
      const { s, raw } = await world({}, ({ s: x, general }) => {
        x.guild.features.push("COMMUNITY"); x.guild.explicit_content_filter = 2;
        const up = x.addChannel({ at: Date.now() - DAY, name: "updates" });
        x.guild.rules_channel_id = general.id; x.guild.public_updates_channel_id = up.id; x.welcome = { description: "hello", welcome_channels: [] };
      });
      s.guild.features = s.guild.features.filter((f) => f !== "COMMUNITY"); s.guild.rules_channel_id = s.guild.public_updates_channel_id = null;
      s.welcome = { description: "nuked", welcome_channels: [] };
      const r = await raw("restore_backup", { backup: "ok", parts: ["welcome_screen"] });
      check(/welcome screen is not as in the backup: that takes a Community server, and this one is not now/.test(r.summary), `restore: the welcome screen of a server that is no Community any more is said (${r.summary})`);
    }

    // --- the second look ---------------------------------------------------
    {
      // Rewritten while the restore was at work: not part of the yes.
      const { s, mods, general, raw, call } = await world({}, ({ mods: m }) => { m.permissions = String(P.Administrator); });
      mods.permissions = String(P.Administrator | P.AddReactions); general.topic = "nuked"; s.guild.name = "x";
      s.trouble = (when, m, p) => {
        if (when !== "before" || m !== "PATCH") return undefined;
        if (p.endsWith(`/roles/${mods.id}`)) { mods.permissions = "0"; return held("PATCH", "/guilds/:id/roles/:id", 480_000); }
        if (p === `/channels/${general.id}`) { general.topic = "written by the owner just now"; return held("PATCH", "/channels/:id", 480_000); }
        return undefined;
      };
      const first = await call("restore_backup", { backup: "ok" });
      s.trouble = undefined;
      const next = await raw("restore_backup", { continue_id: first.data.continue_id });
      check(next.data.confirm_token && mods.permissions === "0" && general.topic === "written by the owner just now" && /gets powers back/.test(text(next.data.preview.look_at)), `restore: what somebody changed while it ran is asked about, and not undone or handed back (${next.summary})`);
    }
    {
      const { s, raw, call } = await world({}, ({ s: x }) => { x.addRule({ at: Date.now() - DAY, name: "words", trigger_metadata: { keyword_filter: ["a"] } }); });
      s.automod.length = 0;
      s.trouble = (when, m, p) => { if (when !== "before" || m !== "POST" || !/rules$/.test(p)) return undefined; if (!s.automod.length) s.addRule({ name: "words", trigger_metadata: { keyword_filter: ["mine"] } }); return refuse(500, "Internal Server Error", m, p); };
      const first = await call("restore_backup", { backup: "ok" });
      s.trouble = undefined;
      const next = await raw("restore_backup", { continue_id: first.data.continue_id });
      check(next.data.confirm_token && s.automod[0].trigger_metadata.keyword_filter[0] === "mine", "restore: nor is a rule somebody just made by the old name overwritten");
    }
    {
      // The look-alike changes while it waits.
      const { s, staff, raw, call } = await world({}, ({ s: x, staff: c }) => { const crew = x.addRole({ at: Date.now() - DAY, name: "Crew", position: 1 }); c.permission_overwrites.push({ id: crew.id, type: 0, allow: String(P.ViewChannel), deny: "0" }); });
      s.dropRole(role(s, "Crew").id); s.addRole({ name: "Crew", position: 1 });
      s.trouble = holding(`/channels/${staff.id}`, ["permission_overwrites"]);
      const first = await call("restore_backup", { backup: "ok" });
      s.trouble = undefined;
      s.dropRole(role(s, "Crew").id); s.addRole({ name: "Crew", position: 1 });
      const next = await raw("restore_backup", { continue_id: first.data.continue_id });
      check(next.data.confirm_token && !perms(s, staff).includes("Crew"), `restore: nor does another look-alike get in on going on (${next.summary})`);
    }
    {
      // A rule made without a role that failed, and mended without asking.
      const { s, mods, raw, call } = await world({}, ({ s: x, mods: m }) => { x.addRule({ at: Date.now() - DAY, name: "words", trigger_metadata: { keyword_filter: ["a"] }, exempt_roles: [m.id] }); });
      s.dropRole(mods.id); s.automod.length = 0;
      s.trouble = failing("POST", /roles$/);
      const first = await call("restore_backup", { backup: "ok" });
      const next = await raw("restore_backup", { continue_id: first.data.continue_id });
      check(!next.data.confirm_token && s.automod[0].exempt_roles[0] === role(s, "Mod").id, `restore: a rule made without a role that failed gets it once that is back (${next.summary})`);
    }
    {
      const { s, call } = await world({}, ({ s: x }) => { x.addRule({ at: Date.now() - DAY, name: "words", trigger_metadata: { keyword_filter: ["a"] } }); });
      s.automod.length = 0;
      for (let i = 0; i < 6; i += 1) s.addRule({ name: `raid ${i}`, trigger_metadata: { keyword_filter: ["x"] } });
      const r = await call("restore_backup", { backup: "ok", remove_newer: true });
      check(!r.data.not_done && s.automod.map((x) => x.name).join() === "words", `restore: AutoMod filled with rules is cleared first (${r.summary})`);
    }
    {
      // Two halves of onboarding, whose questions get new ids each time.
      const { s, mods, raw, call } = await world({}, ({ s: x, rules, staff, mods: m }) => {
        x.guild.features.push("COMMUNITY"); Object.assign(x.guild, { rules_channel_id: rules.id, public_updates_channel_id: staff.id, explicit_content_filter: 2 });
        const at = () => x.newId(Date.now() - DAY);
        x.onboarding = { enabled: false, mode: 0, default_channel_ids: [rules.id], prompts: [{ id: at(), type: 0, title: "Who?", single_select: true, required: false, in_onboarding: true, options: [["mod", m.id], ["reader", undefined]].map(([title, r]) => ({ id: at(), title, description: null, emoji_id: null, emoji_name: null, emoji_animated: false, role_ids: r ? [r] : [], channel_ids: [rules.id] })) }] };
      });
      s.dropRole(mods.id); s.onboarding = { enabled: false, mode: 0, default_channel_ids: [], prompts: [] };
      s.trouble = failing("POST", /roles$/);
      const first = await call("restore_backup", { backup: "ok" });
      const next = await raw("restore_backup", { continue_id: first.data.continue_id });
      check(s.onboarding.prompts[0]?.options[0].role_ids[0] === role(s, "Mod").id, `restore: an answer gives its role again once that is back (${next.summary})`);
      const u = await call("undo_change", { change_ids: next.data.change_ids });
      check(!u.warnings.length && s.onboarding.prompts.length === 0, `undo: onboarding written twice goes back all the way (${u.summary})`);
    }
    {
      // Community goes off, and onboarding with it.
      const { s, raw, call } = await world();
      const rooms = Array.from({ length: 8 }, (_, i) => s.addChannel({ name: `room-${i}` }));
      s.guild.features.push("COMMUNITY"); Object.assign(s.guild, { rules_channel_id: rooms[0].id, public_updates_channel_id: rooms[1].id, safety_alerts_channel_id: rooms[2].id, explicit_content_filter: 2, verification_level: 2 });
      s.onboarding = { enabled: true, mode: 0, default_channel_ids: rooms.map((c) => c.id), prompts: [] };
      const r = await call("restore_backup", { backup: "ok" });
      const off = !s.isCommunity() && !s.onboarding.enabled;
      const u = await call("undo_change", { change_id: r.data.change_id });
      check(off && !u.warnings.length && s.isCommunity() && s.onboarding.enabled && s.guild.safety_alerts_channel_id === rooms[2].id, `undo: Community and onboarding go on again together (${u.summary} ${u.warnings})`);
      // The same, where Discord would not turn onboarding on any more.
      const again = await call("restore_backup", { backup: "ok" });
      for (const c of rooms.slice(3, 6)) s.dropChannel(c.id);
      const less = await call("undo_change", { change_id: again.data.change_id });
      check(!less.warnings.length && s.isCommunity() && !s.onboarding.enabled && s.onboarding.default_channel_ids.length === 5 && /It stays off/.test(text(less.data)), `undo: and as far as Discord takes it (${less.summary} ${less.warnings})`);
      check(!(await raw("list_changes")).isError, "undo: with all of it listed");
    }
    {
      // What a server that is no Community any more cannot have.
      const { s, raw } = await world({}, ({ s: x, rules, staff, info }) => {
        x.guild.features.push("COMMUNITY"); Object.assign(x.guild, { rules_channel_id: rules.id, public_updates_channel_id: staff.id, explicit_content_filter: 2 });
        for (const [i, n] of ["one", "stage", "two"].entries()) x.addChannel({ at: Date.now() - DAY, type: n === "stage" ? 13 : 2, name: n, parent_id: info.id, position: i });
        x.onboarding = { enabled: false, mode: 0, default_channel_ids: [rules.id], prompts: [] };
      });
      s.guild.features = []; Object.assign(s.guild, { rules_channel_id: null, public_updates_channel_id: null });
      s.dropChannel(named(s, "stage")[0].id); s.onboarding = { enabled: false, mode: 0, default_channel_ids: [], prompts: [] };
      const p = await raw("restore_backup", { backup: "ok", leave: ["Community"] });
      check(!/undefined/.test(text(p)) && p.data.not_as_in_backup?.filter((x) => /nboarding/.test(x)).length === 1, `restore: what cannot come back is said once and in words (${text(p.data)})`);
      for (const n of ["rules", "staff"]) s.dropChannel(named(s, n)[0].id);
      const q = await raw("restore_backup", { backup: "ok", leave: ["rules", "staff"] });
      check(!/undefined/.test(text(q)) && q.data.not_as_in_backup?.filter((x) => /nboarding/.test(x)).length === 1, `restore: also where Community has lost its channels (${text(q.data)})`);
    }
    {
      // Community comes back without a word about the verification level.
      const { s, call } = await world({}, ({ s: x, rules, staff }) => { x.guild.features.push("COMMUNITY"); Object.assign(x.guild, { rules_channel_id: rules.id, public_updates_channel_id: staff.id, explicit_content_filter: 2, verification_level: 1 }); });
      s.guild.features = []; Object.assign(s.guild, { rules_channel_id: null, public_updates_channel_id: null, verification_level: 4 });
      const r = await call("restore_backup", { backup: "ok", leave: ["verification level"] });
      check(s.isCommunity() && s.guild.verification_level === 4 && /as in the backup, but for what was left alone/.test(r.summary), `restore: Community goes on without lowering the verification level that was to be left alone (${s.guild.verification_level}; ${r.summary})`);
    }
    {
      const { s, raw, call } = await world({}, ({ s: x }) => { x.addEmoji({ at: Date.now() - DAY, name: "logo", bytes: picture("ours") }); x.addEmoji({ at: Date.now() - DAY, name: "same", bytes: picture("same") }); });
      for (const e of [...s.emojis]) s.dropEmoji(e.id);
      s.addEmoji({ name: "logo", bytes: picture("theirs") }); s.addEmoji({ name: "same", bytes: picture("same") });
      const c = await raw("compare_backup", { backup: "ok" });
      check(c.data.deleted.join() === ":logo:" && c.data.made_since.join() === ":logo:", `compare: an emoji replaced under its old name is another one, the same picture again is not (${text(c.data)})`);
      await call("restore_backup", { backup: "ok", remove_newer: true });
      check(s.emojis.length === 2 && (await raw("compare_backup", { backup: "ok" })).summary.startsWith("Nothing changed"), "restore: and the old picture comes back in its place");
    }
    {
      // Three channels the bot may not touch say nothing about the fourth.
      const { s, call } = await world({ admin: false }, ({ s: x }) => {
        const own = (allow, deny) => ({ id: x.BOT, type: 1, allow: String(allow), deny: String(deny) });
        for (const n of ["a", "b", "c"]) x.addChannel({ at: Date.now() - DAY, name: n, permission_overwrites: [own(P.ViewChannel, P.ManageChannels)] });
        x.addChannel({ at: Date.now() - DAY, name: "vip", permission_overwrites: [{ id: x.G, type: 0, allow: "0", deny: String(P.ViewChannel) }, own(P.ViewChannel, 0n)] });
      });
      for (const n of ["a", "b", "c"]) named(s, n)[0].topic = "nuked";
      named(s, "vip")[0].permission_overwrites = [];
      const r = await call("restore_backup", { backup: "ok" });
      check(r.data.not_done?.length === 3 && perms(s, named(s, "vip")[0]).includes("@everyone +0 -1024"), `restore: a few channels the bot may not change do not keep the others open (${r.summary})`);
    }
    {
      const { s, mods, raw, call } = await world();
      mods.permissions = "0"; s.guild.name = "x";
      s.trouble = failing("PATCH", /\/roles\/\d+$/);
      const first = await call("restore_backup", { backup: "ok" });
      mods.position = 9;
      const stuck = await raw("restore_backup", { continue_id: first.data.continue_id });
      check(stuck.isError && /1 step\(s\) of that restore are left, and the bot cannot do them as things are: The role "Mod"/.test(stuck.summary), `restore: what the bot cannot do any more is not called done (${stuck.summary})`);
      s.botRole.position = 20;
      const next = await raw("restore_backup", { continue_id: first.data.continue_id });
      check(!next.isError && mods.permissions !== "0" || next.data.confirm_token, `restore: and can go on once it can (${next.summary})`);
    }
    {
      // How a person is called depends on what else was read.
      const { s, staff, bob, raw } = await world();
      await raw("set_backup_schedule", { include_member_roles: true });
      staff.permission_overwrites.push({ id: bob, type: 1, allow: String(P.ViewChannel), deny: "0" });
      const p = await raw("restore_backup", { backup: "ok" });
      const r = await raw("restore_backup", { backup: "ok", confirm_token: p.data.confirm_token });
      check(!r.data.confirm_token && !perms(s, staff).includes("bob"), `restore: a person called by ID in one look and by name in the next is still the same person (${r.summary})`);
    }
    for (const parts of [["automod"], undefined]) {
      // The raid's rule named a channel that is gone by the time of the undo.
      const { s, raw, call } = await world({}, ({ s: x }) => { x.addRule({ at: Date.now() - DAY, name: "words", trigger_metadata: { keyword_filter: ["a"] } }); });
      const den = s.addChannel({ name: "den" });
      Object.assign(s.automod[0], { name: "nuked", exempt_channels: [den.id] });
      const r = await call("restore_backup", { backup: "ok", ...(parts ? { parts } : {}) });
      s.channels.delete(den.id);
      const u = await call("undo_change", { change_id: r.data.change_id });
      check(!u.warnings.length && s.automod[0].name === "nuked" && /1 thing\(s\) it named are gone and are left out/.test(text(u.data)), `undo: a rule goes back without a channel that is gone (${u.summary} ${u.warnings})`);
      check(/already been undone/.test((await raw("undo_change", { change_id: r.data.change_id })).summary), "undo: and is done then");
    }
    {
      const { s, call } = await world();
      const { general, staff } = { general: named(s, "general")[0], staff: named(s, "staff")[0] };
      s.guild.features.push("COMMUNITY"); Object.assign(s.guild, { rules_channel_id: general.id, public_updates_channel_id: staff.id, explicit_content_filter: 2, verification_level: 2 });
      s.addChannel({ type: 5, name: "news" });
      const bad = portrait(s);
      const r = await call("restore_backup", { backup: "ok", remove_newer: true });
      check(!s.isCommunity() && !r.data.not_done, `restore: Community that was turned on since goes off again (${r.summary})`);
      const u = await call("undo_change", { change_id: r.data.change_id });
      check(!u.warnings.length && differences(bad.server, portrait(s).server).length === 0 && named(s, "news")[0]?.type === 5, `undo: and on, with its channels and the kinds of channel that need it (${u.summary} ${u.warnings} ${differences(bad.server, portrait(s).server)})`);
    }
    {
      const { s, raw, call } = await world({ admin: false }, ({ s: x }) => {
        const den = x.addChannel({ at: Date.now() - DAY, name: "den", permission_overwrites: [{ id: x.G, type: 0, allow: "0", deny: String(P.ViewChannel) }] });
        x.addRule({ at: Date.now() - DAY, name: "words", trigger_metadata: { keyword_filter: ["a"] }, exempt_channels: [den.id] });
        x.den = den.id;
      });
      s.channels.delete(s.den); s.automod[0].enabled = false;
      await call("restore_backup", { backup: "ok" });
      check(s.automod[0].enabled && s.automod[0].exempt_channels.length === 0 && !(await raw("restore_backup", { backup: "ok" })).data.confirm_token, "restore: a rule is on again though it named a channel the bot never saw that is gone");
    }
    {
      const { s, mods, raw } = await world({}, ({ s: x, mods: m }) => { x.addEmoji({ at: Date.now() - DAY, name: "vip", roles: [m.id], bytes: picture("vip") }); });
      s.dropRole(mods.id); s.emojis[0].roles = [];
      const only = await raw("restore_backup", { backup: "ok", parts: ["settings"] });
      check(/The server settings of "Garden" are already as in .*Nothing else was compared/.test(only.summary), `restore: asked about one part, it speaks of that part (${only.summary})`);
      const c = await raw("compare_backup", { backup: "ok", parts: ["channels"] });
      check(/The role "Mod" is gone, and with it its permissions in #staff\. Restore the roles too/.test(c.summary), `compare: permissions that went with a role are said (${c.summary})`);
      const e = await raw("compare_backup", { backup: "ok", parts: ["emojis"] });
      check(/:vip: was limited to roles that are gone, so everyone can use it/.test(e.summary), `compare: and an emoji everyone can use since (${e.summary})`);
    }
    {
      const { s, mods, bob, raw, call } = await world();
      mods.permissions = "0"; s.guild.name = "x";
      s.trouble = failing("PATCH", /\/roles\/\d+$/);
      const first = await call("restore_backup", { backup: "ok" });
      moveTime(200_000); s.members.get(bob).roles.push(mods.id);
      check((await raw("restore_backup", { continue_id: first.data.continue_id })).data.confirm_token && mods.permissions === "0", "restore: going on asks when more people would get the powers than were said");
    }
    {
      // One look-alike in place of another is not what the yes was for.
      const { s, raw } = await world({}, ({ s: x, staff: c }) => { const crew = x.addRole({ at: Date.now() - DAY, name: "Crew", position: 1 }); c.permission_overwrites.push({ id: crew.id, type: 0, allow: String(P.ViewChannel), deny: "0" }); });
      s.dropRole(role(s, "Crew").id); s.addRole({ name: "Crew", position: 1 });
      const p = await raw("restore_backup", { backup: "ok" });
      s.dropRole(role(s, "Crew").id); s.addRole({ name: "Crew", position: 1 });
      check((await raw("restore_backup", { backup: "ok", confirm_token: p.data.confirm_token })).data.confirm_token && !perms(s, named(s, "staff")[0]).includes("Crew"), "restore: a yes for one role of a name is none for the next");
    }
    {
      const { s, mods, admins, member, raw, call, good } = await world();
      for (const r of [member, mods, admins]) s.dropRole(r.id);
      s.trouble = failing("POST", /roles$/);
      const first = await call("restore_backup", { backup: "ok" });
      await raw("restore_backup", { continue_id: first.data.continue_id });
      check(text(portrait(s).role_order) === text(good.role_order), `restore: a role made only on going on takes its place in the list (${text(portrait(s).role_order)})`);
    }
    {
      const { s, staff, info, raw, call } = await world();
      s.dropChannel(staff.id);
      for (let i = 0; i < 49; i += 1) s.addChannel({ name: `raid-${i}`, parent_id: info.id });
      check(/Only 0 of the 1 channels in the category "Info" to make again fit/.test(text((await raw("restore_backup", { backup: "ok" })).data.preview.cannot_or_will_not).replace(/\\/g, "")), "restore: no room in a category is said");
      const r = await call("restore_backup", { backup: "ok", remove_newer: true });
      check(!r.data.not_done && named(s, "staff")[0]?.parent_id === info.id, `restore: and made first where what fills it goes (${r.summary})`);
    }
    {
      const { s, call } = await world({}, ({ s: x }) => { for (let i = 0; i < 40; i += 1) x.addEmoji({ at: Date.now() - DAY, name: `e${i}`, bytes: picture(`e${i}`) }); });
      s.emojis = []; for (let i = 0; i < 50; i += 1) s.addEmoji({ name: `raid${i}`, bytes: picture(`r${i}`) });
      const r = await call("restore_backup", { backup: "ok", remove_newer: true });
      const u = await call("undo_change", { change_id: r.data.change_id });
      check(!r.data.not_done && !u.warnings.length && s.emojis.length === 50, `undo: of a restore that emptied a full list, in one go (${r.summary} ${u.summary})`);
    }
    {
      const { s, call } = await world({}, ({ s: x, mods: m }) => { x.guild.features.push("ROLE_ICONS", "ENHANCED_ROLE_COLORS"); x.guild.premium_tier = 3; m.unicode_emoji = "🔥"; m.colors = { primary_color: 1, secondary_color: 2, tertiary_color: null }; x.addChannel({ at: Date.now() - DAY, type: 2, name: "music", bitrate: 384_000 }); });
      s.guild.features = []; s.guild.premium_tier = 0;
      s.dropRole(role(s, "Mod").id); s.dropChannel(named(s, "music")[0].id);
      const r = await call("restore_backup", { backup: "ok" });
      check(/2 thing\(s\) are not as in the backup/.test(r.summary) && /audio quality was 384 kbps, now 96 kbps/.test(text(r.data.not_as_in_backup)) && /color was/.test(text(r.data.not_as_in_backup)), `restore: what the server's boosts do not allow any more is not called as in the backup (${text(r.data.not_as_in_backup)})`);
    }
    {
      // A backup made while this computer's clock was ahead.
      const { s, raw } = await (async () => { const w = smallServer(); const t = await toolsOver(w.s); moveTime(600_000); await t.raw("backup_server", { label: "ok" }); moveTime(-540_000); return { ...w, ...t }; })();
      s.addRole({ name: "raider", permissions: String(P.Administrator), position: 1 }); s.addChannel({ name: "den" });
      const c = await raw("compare_backup", { backup: "ok" });
      check(/1 new/.test(c.summary) && /#den is not in the backup, though it seems to be older/.test(c.summary), `compare: what was made since is said whatever the clock was (${c.summary} ${text(c.data)})`);
      moveTime(600_000);
    }
    {
      const { s, ann, call } = await world({}, () => {}, { include_member_roles: true });
      const had = [...s.members.get(ann).roles]; s.members.get(ann).roles = [];
      let n = 0;
      s.trouble = (when, m, p) => (when === "before" && m === "PUT" && /members\/\d+\/roles/.test(p) && ++n === 2 ? refuse(500, "Internal Server Error", m, p) : undefined);
      const r = await call("restore_backup", { backup: "ok" });
      check(had.length === 2 && !r.isError && r.data.change_id && s.members.get(ann).roles.length === 1 && /did not go through in full/.test(r.summary), `restore: one of two roles given back is not nothing (${r.summary})`);
    }
    for (const community of [false, true]) {
      const { s, call } = await world({}, ({ s: x, rules, staff }) => { if (community) { x.guild.features.push("COMMUNITY"); Object.assign(x.guild, { rules_channel_id: rules.id, public_updates_channel_id: staff.id, explicit_content_filter: 2 }); } });
      const den = s.addChannel({ name: "alerts" }); s.guild.safety_alerts_channel_id = den.id; s.guild.name = "x";
      const r = await call("restore_backup", { backup: "ok", remove_newer: true });
      const u = await call("undo_change", { change_id: r.data.change_id });
      check(!u.warnings.length && s.guild.name === "x" && s.guild.safety_alerts_channel_id === named(s, "alerts")[0].id, `undo: the safety alerts channel is pointed at again (${u.summary} ${u.warnings})`);
    }
    {
      const { s, raw } = await world({ admin: false });
      s.botRole.permissions = String(BigInt(s.botRole.permissions) & ~(P.ManageGuildExpressions | P.CreateGuildExpressions));
      s.addEmoji({ name: "raid", bytes: picture("raid") });
      const p = await raw("restore_backup", { backup: "ok", remove_newer: true });
      check(!p.data.confirm_token && /What was made since stays among the emoji: the bot is missing Manage Expressions/.test(p.summary), `restore: deletions the bot may not do are not promised (${p.summary})`);
    }
    {
      const { s, raw, call } = await world();
      for (let i = 0; i < 80; i += 1) s.addRole({ name: `new-${i}`, position: 1 });
      const p = await raw("restore_backup", { backup: "ok", remove_newer: true });
      check(Array.from({ length: 80 }, (_, i) => `"new-${i}"`).every((n) => p.data.preview.changes.roles.join().includes(n)), "restore: the preview names all of what it deletes");
      check(!(await call("restore_backup", { backup: "ok", remove_newer: true })).data.not_done, "restore: and deletes it");
    }
    {
      // Onboarding that Discord will not turn on: once, not for ever.
      const { s, raw, call } = await world({}, ({ s: x, rules, staff }) => {
        const rooms = Array.from({ length: 8 }, (_, i) => x.addChannel({ at: Date.now() - DAY, name: `room-${i}` }));
        x.guild.features.push("COMMUNITY"); Object.assign(x.guild, { rules_channel_id: rules.id, public_updates_channel_id: staff.id, explicit_content_filter: 2 });
        x.onboarding = { enabled: true, mode: 0, default_channel_ids: rooms.map((c) => c.id), prompts: [] };
      });
      s.onboarding = { enabled: false, mode: 0, default_channel_ids: [], prompts: [] };
      for (const n of ["room-0", "room-1"]) named(s, n)[0].permission_overwrites = [{ id: s.G, type: 0, allow: "0", deny: String(P.ViewChannel) }];
      const r = await call("restore_backup", { backup: "ok", leave: ["room-0", "room-1"] });
      check(!r.data.not_done && !r.data.continue_id && s.onboarding.default_channel_ids.length === 6 && /2 of its default channels are left out: not everyone sees them.*It stays off: Discord turns it on only with at least 7/.test(text(r.preview.data.preview.changes)), `restore: onboarding goes back as far as Discord takes it, and that is said before (${r.summary})`);
      check(!(await raw("restore_backup", { backup: "ok", leave: ["room-0", "room-1"] })).data.confirm_token, "restore: with nothing left to try again");
    }
    {
      const { raw } = await world();
      const back = patched({ writeFileSync: (w) => (p, d, o) => { if (typeof p === "string" && p.includes("backups")) throw full(); return w(p, d, o); } });
      const r = await raw("backup_server", { label: "two" });
      back();
      check(r.isError && /Nothing was saved: this computer did not let the backup be written \(the disk is full\)/.test(r.summary), `backups: a full disk is said in words (${r.summary})`);
    }
    {
      const { s, staff, raw, call } = await world();
      s.dropChannel(staff.id);
      await call("restore_backup", { backup: "ok" });
      const { loadAliases, saveAlias } = await import("../dist/builder/records.js");
      const had = Object.keys(loadAliases(s.G)).length;
      const back = patched({ writeFileSync: (w) => (p, d, o) => { if (typeof p === "string" && p.includes("aliases.json")) { w(p, "", o); throw full(); } return w(p, d, o); } });
      let threw = false; try { saveAlias(s.G, "123456789012345678", "123456789012345679"); } catch { threw = true; }
      back();
      check(threw && had > 0 && Object.keys(loadAliases(s.G)).length === had && !(await raw("restore_backup", { backup: "ok" })).data.confirm_token, "records: a full disk does not empty the list of what came back under which ID");
    }

    // --- the disk ----------------------------------------------------------
    {
      const { s, raw } = await world();
      await raw("set_backup_schedule", { daily: true });
      moveTime(DAY);
      const back = patched({ writeFileSync: (w) => (p, d, o) => { if (typeof p === "string" && p.includes("backups") && p.endsWith(".tmp")) { w(p, "", o); throw full(); } return w(p, d, o); } });
      const r = await changing(() => raw("update_server", { description: "x" }));
      const list = await raw("list_backups");
      const off = await raw("set_backup_schedule", { daily: false });
      back();
      check(!r.isError && s.guild.description === "x", `daily: a full disk does not stop the tools that change things (${r.summary})`);
      check(/ENOSPC/.test(list.warnings.join()) && off.isError && /could not be saved on this computer/.test(off.summary), "daily: and is said by list_backups, from memory if need be");
      check(readdirSync(folder(s)).every((f) => !f.endsWith(".tmp")), "daily: with no half-written files left");
      moveTime(2 * 60 * 60_000);
      await changing(() => raw("update_server", { description: "y" }));
      check(store.listBackups(s.G).filter((b) => b.kind === "daily").length === 2 && !make.lastTrouble(s.G), "daily: with room again the next one is made");
    }
    {
      const { s, raw } = await world();
      s.guild.name = "NUKED";
      const p = await raw("restore_backup", { backup: "ok" });
      const back = patched({ openSync: (w) => (path, ...a) => { if (String(path).endsWith(".lock")) throw Object.assign(new Error("EROFS"), { code: "EROFS" }); return w(path, ...a); } });
      const r = await raw("restore_backup", { backup: "ok", confirm_token: p.data.confirm_token });
      back();
      check(r.isError && /cannot be written \(EROFS\)/.test(r.summary) && !/running already/.test(r.summary) && s.guild.name === "NUKED", `restore: a folder that cannot be written is not "running already" (${r.summary})`);
    }
    for (const which of ["at step 5", "at the end", "aliases"]) {
      const { s, raw, call } = await world({}, ({ s: x }) => { for (let i = 0; i < 8; i += 1) x.addChannel({ at: Date.now() - DAY, name: `room-${i}` }); });
      for (let i = 0; i < 8; i += 1) s.dropChannel(named(s, `room-${i}`)[0].id);
      let saves = 0;
      const back = patched({
        writeFileSync: (w) => (p, d, o) => {
          if (typeof p === "string" && p.includes("restore.json.") && ((which === "at step 5" && (saves += 1) >= 3) || (which === "at the end" && !String(d).includes('"running"')))) throw full();
          if (typeof p === "string" && which === "aliases" && /alias/i.test(p)) throw full();
          return w(p, d, o);
        },
      });
      const r = await call("restore_backup", { backup: "ok" });
      back();
      check(!r.isError && r.data.change_id && [...s.channels.values()].filter((c) => c.name.startsWith("room")).length === 8, `restore: trouble with the disk ${which} does not stop it, nor hide what it did (${r.summary})`);
      await call("undo_change", { change_id: r.data.change_id });
      check([...s.channels.values()].filter((c) => c.name.startsWith("room")).length === 0 && !(await raw("list_backups")).isError, `restore: which can be undone (${which})`);
    }

    // --- the files ---------------------------------------------------------
    {
      const { s, raw, call } = await world({}, ({ s: x }) => { x.addEmoji({ at: Date.now() - DAY, name: "wave", bytes: picture("wave") }); });
      await raw("backup_server", { label: "other" });
      const id = store.listBackups(s.G).find((b) => b.label === "ok").id;
      const path = join(folder(s), `${id}.json.gz`);
      moveTime(3 * 60 * 60_000);
      // Held by another program, or written by a later version.
      const back = patched({ readFileSync: (r) => (p, ...a) => { if (p === path) throw Object.assign(new Error("EBUSY"), { code: "EBUSY" }); return r(p, ...a); } });
      const list = await raw("list_backups");
      await call("delete_backup", { backup: "other" });
      back();
      check(list.data.backups.length === 1 && /1 backup file of this server cannot be read/.test(list.warnings.join()), "backups: one that cannot be read right now is said");
      s.emojis = [];
      const r = await call("restore_backup", { backup: "ok" });
      check(!r.isError && s.emojis.length === 1, `backups: and keeps its pictures while others are deleted (${r.summary})`);
    }
    {
      const { s, raw, call } = await world({}, ({ s: x }) => { x.addEmoji({ at: Date.now() - DAY, name: "wave", bytes: picture("wave") }); });
      writeFileSync(join(folder(s), "20250101-000003-abcd.json.gz"), "cut off halfw");
      check(/1 backup file of this server is damaged and cannot be used/.test((await raw("list_backups")).warnings.join()), "backups: a file nothing can be got out of is said");
      await call("delete_backup", { backup: "ok" });
      moveTime(3 * 60 * 60_000);
      store.sweepNowAndThen();
      check(readdirSync(join(folder(s), "files")).length === 0, "backups: and does not keep unused pictures for ever");
    }
    {
      const { s, raw, call } = await world({}, ({ s: x }) => { x.addEmoji({ at: Date.now() - DAY, name: "wave", bytes: picture("wave") }); });
      const files = join(folder(s), "files");
      for (const f of readdirSync(files)) writeFileSync(join(files, f), "");
      const b = await raw("backup_server", { label: "two" });
      check(b.warnings.length === 0, "backups: a saved picture that was damaged is fetched again by the next backup");
      s.emojis = [];
      check(!(await call("restore_backup", { backup: "ok" })).isError && s.emojis.length === 1, "backups: which mends the older one too");
      for (const label of ["ok", "two"]) await call("delete_backup", { backup: label });
      for (const x of store.listBackups(s.G)) store.deleteBackup(s.G, x.id);
      check(readdirSync(files).length === 1, "backups: files used a moment ago are left for now");
      moveTime(3 * 60 * 60_000);
      store.sweepNowAndThen();
      check(readdirSync(files).length === 0, "backups: and swept later without anybody deleting anything");
      writeFileSync(join(files, "a".repeat(64)), "left over");
      moveTime(3 * 60 * 60_000);
      await raw("backup_server", { label: "three" });
      check(!readdirSync(files).includes("a".repeat(64)), "backups: or with the next backup");
    }
    {
      const { s, raw } = await world();
      const { gzipSync } = await import("node:zlib");
      writeFileSync(join(folder(s), "20250101-000002-abcd.json.gz"), gzipSync(JSON.stringify({ id: "20250101-000002-abcd", kind: "hand", created_at: "2025-01-01T00:00:00Z", copy: { format: 1, guild: s.G } })));
      const list = await raw("list_backups");
      check(!list.isError && list.data.backups.length === 1 && list.warnings.length === 1, `backups: a file with half of it missing breaks nothing (${list.summary})`);
    }

    // --- keeping the right ones --------------------------------------------
    {
      const { s, raw } = smallServer().s ? await (async () => { const w = smallServer(); return { ...w, ...(await toolsOver(w.s)) }; })() : {};
      await raw("set_backup_schedule", { daily: true });
      for (let i = 0; i < 7; i += 1) { moveTime(DAY); s.guild.description = `day ${i}`; await make.dailyBackup((await toolsOver(s)).rest, s.G); }
      const dailies = () => store.listBackups(s.G).filter((b) => b.kind === "daily");
      const oldest = dailies().at(-1).id;
      const { changesServer } = await import("../dist/server.js");
      check(["restore_backup", "backup_server", "delete_backup", "set_backup_schedule", "list_channels"].every((n) => !changesServer(n, { annotations: { readOnlyHint: n.startsWith("list") } })) && changesServer("update_server", {}), "daily: the backup tools do not first make the day's copy, which could push out the one asked for");
      moveTime(DAY);
      const { raw: again, rest } = await toolsOver(s);
      s.guild.name = "x";
      await again("restore_backup", { backup: oldest });
      s.guild.description = "a new day";
      await make.dailyBackup(rest, s.G);
      check(dailies().some((b) => b.id === oldest), "daily: one that was just looked at stays while it is");
    }
    {
      const { s, raw, call } = await world();
      moveTime(5 * DAY);
      for (let i = 0; i < 5; i += 1) { s.guild.description = `ahead ${i}`; store.saveBackup(s.G, { ...store.listBackups(s.G).at(-1).copy, name: `ahead ${i}` }, { kind: "before", why: "x" }); moveTime(1000); }
      moveTime(-5 * DAY - 5000);
      s.guild.name = "NUKED";
      const r = await call("restore_backup", { backup: "ok" });
      check(store.getBackup(s.G, r.data.backup_from_before), "backups: the copy from before a restore is kept though the clock was ahead once");
      check(!(await raw("list_backups")).isError, "backups: and the list goes on working");
    }
    {
      const w = smallServer(); const { raw } = await toolsOver(w.s);
      for (let i = 0; i < 9; i += 1) await raw("backup_server", { label: `b${i}` });
      const at = await Promise.all([1, 2, 3].map(() => raw("backup_server", { label: "a" })));
      store.deleteBackup(w.s.G, store.listBackups(w.s.G)[0].id);
      const named10 = await Promise.all([1, 2, 3].map((i) => raw("backup_server", { label: `more ${i}` })));
      check(named10.filter((x) => !x.isError).length === 1 && named10.some((x) => x.data.error_kind === "limit"), "backups: whatever they are called");
      check(store.listBackups(w.s.G).length === 10 && at.filter((x) => !x.isError).length === 1, "backups: three at once do not go past the most that are kept");
      const latest = await raw("backup_server", { label: "Latest" });
      check(latest.isError && /already means the newest/.test(latest.summary), "backups: latest is not a label");
    }
    {
      const { s, raw } = await world({}, ({ s: x }) => { x.addRule({ at: Date.now() - DAY, name: "words", trigger_metadata: { keyword_filter: ["a"] } }); });
      const { rest } = await toolsOver(s);
      await raw("set_backup_schedule", { daily: true });
      const real = s.request; let day = 0;
      s.request = async (m, p, o) => { if (day % 2 === 1 && /auto-moderation\/rules$/.test(p)) throw refuse(503, "Service Unavailable", m, p); return real(m, p, o); };
      for (day = 1; day < 9; day += 1) { moveTime(DAY); await make.dailyBackup(rest, s.G); }
      s.request = real;
      const daily = store.listBackups(s.G).filter((b) => b.kind === "daily");
      check(daily.length === 1 && daily[0].copy.automod?.length === 1 && daily[0].same_until, `daily: a day Discord did not show everything is not a different day (${daily.length})`);
    }
    {
      const { s, raw, call } = await world();
      await raw("set_backup_schedule", { include_bans: true, include_member_roles: true });
      s.guild.name = "x";
      const r = await call("restore_backup", { backup: "ok" });
      const b = store.getBackup(s.G, r.data.backup_from_before);
      check(b?.copy.bans && b.copy.member_roles, "restore: the copy from before it keeps what this server's backups keep");
    }
    {
      const { s, raw } = await world();
      process.env.DISCORD_MCP_AUTO_BACKUPS = "off";
      const on = await raw("set_backup_schedule", { daily: true });
      const list = await raw("list_backups");
      delete process.env.DISCORD_MCP_AUTO_BACKUPS;
      check([on, list].every((x) => /none are made: DISCORD_MCP_AUTO_BACKUPS=off/.test(x.summary)) && store.listBackups(s.G).length === 1, `daily: turned off for the whole install, it is not said to be on (${on.summary})`);
    }

    // --- one at a time -----------------------------------------------------
    {
      const G = smallServer().s.G;
      const lock = join(dir, "backups", G, "restore.lock");
      check(store.takeLock(G, "restore", 60_000) && !store.takeLock(G, "restore", 60_000), "locks: taken once");
      moveTime(61_000);
      check(store.takeLock(G, "restore", 60_000), "locks: one that has not moved for long is free");
      store.freeLock(G, "restore");
      const by = (x) => writeFileSync(lock, JSON.stringify({ key: "someone", at: Date.now(), pid: 1, host: "another-computer", ...x }));
      by({}); check(!store.takeLock(G, "restore", 60_000), "locks: another computer's is not taken by its number");
      store.freeLock(G, "restore"); check(existsSync(lock), "locks: and not given up by somebody else");
      const ended = spawnSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"], { encoding: "utf8" }).stdout;
      by({ pid: Number(ended), host: hostname() }); check(store.takeLock(G, "restore", 60_000), "locks: one of a program that ended here is free at once");
      store.freeLock(G, "restore");
      by({ at: Date.now() + 5 * DAY }); check(store.takeLock(G, "restore", 60_000), "locks: nor does one from a clock that was ahead hold for days");
      store.freeLock(G, "restore"); check(!existsSync(lock), "locks: given up, it is gone");
      // Two find the same dead lock, and the other one is faster.
      by({ at: Date.now() - DAY });
      let once = true;
      const back = patched({ openSync: (r) => (path, ...a) => { const fd = r(path, ...a); if (once && String(path).endsWith(".clearing")) { once = false; by({ key: "the other" }); } return fd; } });
      const both = store.takeLock(G, "restore", 60_000);
      back();
      check(!both && JSON.parse(fs.readFileSync(lock, "utf8")).key === "the other", "locks: two that find the same dead one do not both get it");
      unlinkSync(lock);
    }
    {
      // The day's copy is under way when a change comes in.
      const { s, rules } = await world();
      const { raw, rest } = await toolsOver(s);
      await raw("set_backup_schedule", { daily: true });
      moveTime(DAY); rules.topic = "yesterday's";
      const real = s.request;
      s.request = async (m, p, o) => { const a = await real(m, p, o); if (/sounds$/.test(p)) await new Promise((r) => setTimeout(r, 60)); return a; };
      void make.dailyBackup(rest, s.G);
      await changing(() => raw("update_server", { description: "changed" }));
      s.request = real;
      const newest = store.listBackups(s.G)[0];
      check(newest.copy.settings.description !== "changed" && newest.copy.channels.some((c) => c.topic === "yesterday's"), "daily: a change waits for the copy that is being made");
      // And when another program is making it.
      moveTime(DAY);
      writeFileSync(join(folder(s), "daily.lock"), JSON.stringify({ key: "x", at: Date.now(), pid: 1, host: "elsewhere" }));
      const went = changing(() => raw("update_server", { description: "later" }));
      await new Promise((r) => setTimeout(r, 300));
      check(s.guild.description === "changed", "daily: also for one another program is making");
      unlinkSync(join(folder(s), "daily.lock"));
      await went;
      check(s.guild.description === "later" && store.listBackups(s.G)[0].copy.settings.description === "changed", "daily: and then has its own first");
    }
  } finally {
    Date.now = realNow;
    clock.ahead = 0;
    for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
    closeCdn();
    rmSync(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  let bad = 0;
  await trouble((ok, label) => { if (!ok) bad += 1; if (!ok || process.env.VERBOSE === "1") console.log(`${ok ? "ok" : "FAIL"}: ${label}`); });
  console.log(bad === 0 ? "trouble: all passed" : `trouble: ${bad} failed`);
  process.exit(bad === 0 ? 0 : 1);
}
