import { randomBytes } from "node:crypto";
import type { McpServer } from "@modelcontextprotocol/server";
import type { REST } from "@discordjs/rest";
import { z } from "zod";
import type { ServerConfig } from "../config.js";
import { loadAliases, saveAlias, saveRecord, type RecordEntry } from "../builder/records.js";
import { quoted } from "../discord/names.js";
import { invalidateGuildCaches } from "../discord/guildData.js";
import { fail, ok } from "../envelope.js";
import { gateDestructive, gateKeeping, keptFor } from "../safety.js";
import { PARTS, settingWord, type Part, type ServerCopy } from "../backup/copy.js";
import { backupBefore, makeBackup } from "../backup/make.js";
import { planDigest, planRestore, stepWords, type Plan, type Step } from "../backup/plan.js";
import { runSteps } from "../backup/run.js";
import { lookAt } from "../backup/scene.js";
import {
  backupSettings,
  deleteBackup,
  fileKeeper,
  freeLock,
  getBackup,
  getRun,
  isBackupId,
  keepLock,
  KEPT,
  latestRun,
  listBackups,
  newRunId,
  readFile,
  saveBackupSettings,
  saveRun,
  takeLock,
  type Backup,
  type RestoreRun,
} from "../backup/store.js";
import { holds, holdsLine, missingFrom, planLine, restoreWords, sinceWords } from "../backup/words.js";
import { CONFIRM_STEPS } from "./grantGate.js";
import { looseName } from "./changes.js";
import { confirmTokenParam, dryRunParam, enter, guarded, guildParam, ToolProblem } from "./common.js";

// Backups of a whole server: how it is set up, never what was said in it.
// The copies are files in this install's data folder (see backup/store.ts).

const RESTORE_TOKEN_TTL_MS = 30 * 60_000;
// A restore answers after this long at most and goes on with the next call:
// apps give up on an answer that takes minutes.
const RUN_FOR_MS = 150_000;
// A run that has not moved for this long is taken to be over. One step can
// wait up to five minutes for a limit of Discord's (discord/client.ts).
const RUN_STALE_MS = 6 * 60_000;

const when = (iso: string) => `${iso.slice(0, 16).replace("T", " ")} UTC`;

const backupParam = z
  .string()
  .describe("The backup: its ID or its label from list_backups, or latest.");

function madeBy(b: Backup): string {
  if (b.kind === "daily") return "daily";
  if (b.kind === "before") return `by itself, before ${b.why ?? "a big change"}`;
  return "by hand";
}

function digest(b: Backup) {
  return {
    backup_id: b.id,
    ...(b.label ? { label: b.label } : {}),
    created_at: b.created_at,
    ...(b.same_until ? { still_the_same_at: b.same_until } : {}),
    made: madeBy(b),
    holds: holds(b.copy),
    ...(missingFrom(b.copy).length > 0 ? { not_in_it: missingFrom(b.copy) } : {}),
  };
}

function findBackup(guildId: string, wanted: string): Backup {
  const w = wanted.trim();
  if (isBackupId(w)) {
    const exact = getBackup(guildId, w);
    if (exact) return exact;
  }
  const all = listBackups(guildId);
  if (all.length === 0) {
    throw new ToolProblem(fail("There is no backup of this server yet. backup_server makes one.", { error_kind: "not_found" }));
  }
  if (w.toLowerCase() === "latest") return all[0]!;
  const labelled = all.filter((b) => b.label?.toLowerCase() === w.toLowerCase());
  if (labelled.length === 1) return labelled[0]!;
  throw new ToolProblem(
    fail(
      labelled.length > 1
        ? `${labelled.length} backups are labelled ${quoted(w)}. Pick one by its ID.`
        : `There is no backup ${quoted(w)} of this server. list_backups shows the ones there are.`,
      { error_kind: "not_found", backups: (labelled.length > 1 ? labelled : all).slice(0, 10).map((b) => ({ backup_id: b.id, ...(b.label ? { label: b.label } : {}), created_at: b.created_at })) }
    )
  );
}

const partsParam = z.array(z.enum(PARTS)).min(1).optional();

// What to leave alone, matched against everything a plan could name.
function leaveSet(leave: string[] | undefined, copy: ServerCopy, now: ServerCopy, people: ReadonlyMap<string, string>): { set?: Set<string>; unknown: string[] } {
  if (!leave?.length) return { unknown: [] };
  const known = new Map<string, string>();
  const add = (key: string, value = key) => known.set(looseName(key), value);
  for (const c of [copy, now]) {
    for (const list of [c.roles, c.channels, c.emojis, c.stickers, c.sounds, c.automod]) {
      for (const item of list ?? []) {
        add(item.id);
        add(item.name, item.name.toLowerCase());
      }
    }
    for (const f of Object.keys(c.settings)) {
      add(f);
      add(settingWord(f), settingWord(f).toLowerCase());
    }
    for (const b of c.bans ?? []) add(b.id);
    for (const m of Object.keys(c.member_roles ?? {})) add(m);
  }
  for (const [id, name] of people) {
    add(id);
    add(name, name.toLowerCase());
  }
  const set = new Set<string>();
  const unknown: string[] = [];
  for (const l of leave) {
    const hit = known.get(looseName(l));
    if (hit === undefined) unknown.push(l);
    else set.add(hit);
  }
  return { set, unknown };
}

export function registerBackupTools(server: McpServer, config: ServerConfig): void {
  server.registerTool(
    "backup_server",
    {
      title: "Back up server",
      description:
        "Save a backup of how a server is set up: its settings, roles, channels and categories with every " +
        "permission, emoji, stickers and sounds with their files, onboarding, the welcome screen, rules screening, " +
        "AutoMod rules, and the widget. Messages, events, webhooks, and invites are not part of it. restore_backup puts it " +
        `back. The backup stays on this computer. Up to ${KEPT.hand} made by hand are kept per server, each until it is deleted.`,
      inputSchema: {
        guild: guildParam,
        label: z.string().trim().min(1).max(100).optional().describe("A name to find it by, such as before the redesign."),
        include_bans: z.boolean().optional().describe("Also keep who is banned and why. Default: as set_backup_schedule has it, off at first."),
        include_member_roles: z.boolean().optional().describe("Also keep which roles each member has. Default: as set_backup_schedule has it, off at first."),
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    guarded(async ({ guild, label, include_bans, include_member_roles }) => {
      const { rest, guildId, guildName } = await enter(config, guild);
      const hand = listBackups(guildId).filter((b) => b.kind === "hand");
      if (hand.length >= KEPT.hand) {
        const oldest = hand[hand.length - 1]!;
        return fail(
          `${quoted(guildName)} has ${hand.length} backups made by hand already, the most kept. Delete one with delete_backup first; ` +
            `the oldest is ${oldest.id}${oldest.label ? ` (${quoted(oldest.label)})` : ""} from ${when(oldest.created_at)}. Nothing was saved.`,
          { error_kind: "limit", oldest: digest(oldest) }
        );
      }
      if (label && hand.some((b) => b.label?.toLowerCase() === label.toLowerCase())) {
        return fail(`There is a backup labelled ${quoted(label)} already. Use another label. Nothing was saved.`, { error_kind: "validation" });
      }
      const backup = await makeBackup(rest, guildId, { kind: "hand", ...(label ? { label } : {}), bans: include_bans, memberRoles: include_member_roles });
      return ok(
        `Backed up ${quoted(guildName)}: ${holdsLine(backup.copy)}. Its ID is ${backup.id}; restore_backup puts it back.`,
        digest(backup),
        missingFrom(backup.copy)
      );
    })
  );

  server.registerTool(
    "list_backups",
    {
      title: "List backups",
      description:
        "The backups of a server, newest first: when and how each was made, what it holds, and what is missing from " +
        "it. Also says whether daily backups are on.",
      inputSchema: { guild: guildParam },
      annotations: { readOnlyHint: true },
    },
    guarded(async ({ guild }) => {
      const { guildId, guildName } = await enter(config, guild);
      const all = listBackups(guildId);
      const s = backupSettings(guildId);
      const run = latestRun(guildId);
      return ok(
        `${all.length} backup${all.length === 1 ? "" : "s"} of ${quoted(guildName)}. Daily backups are ${s.daily ? "on" : "off"}.`,
        {
          backups: all.map(digest),
          daily: {
            on: s.daily,
            with_bans: s.bans,
            with_member_roles: s.member_roles,
            ...(s.last_daily ? { last: s.last_daily } : {}),
            ...(s.last_problem ? { last_problem: s.last_problem } : {}),
          },
          ...(run && run.state !== "finished" && getRun(guildId, run.id) ? { unfinished_restore: { continue_id: run.id, backup_id: run.backup, done: run.done, of: run.total } } : {}),
        },
        s.last_problem ? [`The last daily backup did not work: ${s.last_problem.what}`] : []
      );
    })
  );

  server.registerTool(
    "compare_backup",
    {
      title: "Compare backup",
      description:
        "What changed in a server since a backup: what was deleted, what is different now and how, and what was made " +
        "since. Use it to find out what somebody did, or to choose the backup to restore.",
      inputSchema: {
        guild: guildParam,
        backup: backupParam.optional().describe("The backup: its ID or its label from list_backups. Default: the newest."),
        parts: partsParam.describe("Only these parts. Default: everything the backup holds."),
      },
      annotations: { readOnlyHint: true },
    },
    guarded(async ({ guild, backup, parts }) => {
      const { rest, guildId, guildName } = await enter(config, guild);
      const b = findBackup(guildId, backup ?? "latest");
      const only = parts ? new Set<Part>(parts) : undefined;
      const { input } = await lookAt(rest, guildId, b.copy, { ...(only ? { parts: only } : {}), fresh: false, counts: false });
      const plan = planRestore({ ...input, looking: true });
      const { deleted, changed, made } = sinceWords(plan);
      const n = deleted.length + changed.length + made.length;
      return ok(
        n === 0
          ? `Nothing changed in ${quoted(guildName)} since the backup of ${when(b.created_at)}.`
          : `Since the backup of ${when(b.created_at)}, in ${quoted(guildName)}: ${deleted.length} deleted, ${changed.length} changed, ${made.length} new.`,
        { backup_id: b.id, created_at: b.created_at, deleted, changed, made_since: made, ...(plan.notes.length ? { notes: plan.notes } : {}) }
      );
    })
  );

  server.registerTool(
    "restore_backup",
    {
      title: "Restore backup",
      description:
        "Put a server back the way a backup has it, after something was deleted or changed by mistake or on purpose: " +
        "makes deleted roles, channels, categories, emoji, stickers, sounds, and AutoMod rules again, and changes " +
        "settings, permissions, and the order back. What was made since the backup stays, unless remove_newer. The " +
        "messages of a deleted channel cannot come back, and what is made again has a new ID. " +
        `The first call changes nothing and returns every change it would make: ${CONFIRM_STEPS}. A backup of the ` +
        "server as it is is saved first, and undo_change reverses the restore. A long restore stops after a few " +
        "minutes and says how to go on.",
      inputSchema: {
        guild: guildParam,
        backup: backupParam.optional().describe("The backup: its ID or its label from list_backups. Pick one from before the trouble."),
        parts: partsParam.describe("Only these parts. Default: everything the backup holds."),
        leave: z.array(z.string().min(1).max(200)).max(100).optional()
          .describe("Things to leave as they are, by the names or IDs the preview shows, such as a channel, a role, or verification level."),
        remove_newer: z.boolean().optional()
          .describe("Also delete the roles, channels, emoji, stickers, sounds, and AutoMod rules made since the backup. Only when the user asks for it: messages in such channels are gone for good."),
        continue_id: z.string().optional().describe("Go on with a restore that stopped partway, by the ID its result gave. Pass nothing else but guild."),
        dry_run: dryRunParam,
        confirm_token: confirmTokenParam,
      },
      annotations: { readOnlyHint: false, destructiveHint: true },
    },
    guarded(async ({ guild, backup, parts, leave, remove_newer, continue_id, dry_run, confirm_token }) => {
      const { rest, guildId, guildName } = await enter(config, guild);
      let earlier: RestoreRun | undefined;
      if (continue_id !== undefined) {
        earlier = getRun(guildId, continue_id.trim());
        if (!earlier) return fail("There is no restore to go on with under that ID: it finished, or it is more than two hours old. Call restore_backup with the backup for a fresh preview.", { error_kind: "not_found" });
        if (earlier.state === "finished") return ok("That restore is finished. compare_backup shows whether anything still differs.", { backup_id: earlier.backup, done: earlier.done, of: earlier.total, change_ids: earlier.change_ids });
      } else if (backup === undefined) {
        const all = listBackups(guildId);
        return fail(
          all.length === 0
            ? `There is no backup of ${quoted(guildName)}, so there is nothing to restore. undo_change can reverse changes made through these tools, and backup_server saves a backup for next time.`
            : "Which backup? Pick one from before the trouble started; the newest may already have it.",
          { error_kind: "validation", backups: all.map(digest) }
        );
      }
      const chosen = {
        backup: earlier?.backup ?? backup!,
        parts: earlier ? earlier.parts : parts,
        leave: earlier ? earlier.skip : leave,
        remove_newer: earlier ? earlier.remove_newer === true : remove_newer === true,
      };
      const b = findBackup(guildId, chosen.backup);
      const only = chosen.parts ? new Set<Part>(chosen.parts) : undefined;
      const { read, input } = await lookAt(rest, guildId, b.copy, only ? { parts: only } : {});
      const kept = leaveSet(chosen.leave, b.copy, read.copy, input.people);
      if (kept.unknown.length > 0 && !earlier) {
        return fail(`Nothing here is called ${kept.unknown.map((u) => quoted(u)).join(" or ")}, in the backup or in the server. Nothing was changed.`, { error_kind: "not_found" });
      }
      const plan = planRestore({ ...input, removeNewer: chosen.remove_newer, ...(kept.set ? { leave: kept.set } : {}) });
      let steps = plan.steps;
      const of = `the backup of ${when(b.created_at)}${b.label ? ` (${quoted(b.label)})` : ""}`;
      const staying = plan.newer.map((n) => n.label);

      let run: RestoreRun;
      if (earlier) {
        const agreed = new Set(earlier.agreed);
        const fresh = steps.filter((s) => !agreed.has(s.key));
        steps = steps.filter((s) => agreed.has(s.key));
        run = { ...earlier, state: "running" };
        if (steps.length === 0) {
          saveRun(guildId, { ...earlier, state: "finished" });
          return ok(
            `Nothing is left of that restore: everything agreed to is as in ${of}.` +
              (fresh.length > 0 ? ` ${fresh.length} other thing(s) differ now; call restore_backup with the backup to see them.` : "") +
              undoWords(earlier.change_ids),
            { backup_id: b.id, change_ids: earlier.change_ids, ...(fresh.length > 0 ? { other_differences: fresh.map(stepWords) } : {}) }
          );
        }
      } else {
        if (steps.length === 0) {
          return ok(
            `${quoted(guildName)} is already as in ${of}, so there is nothing to put back.` +
              (staying.length > 0 ? ` ${staying.length} thing(s) were made since and stay; remove_newer deletes them.` : ""),
            { backup_id: b.id, made_since: staying, ...(plan.notes.length ? { notes: plan.notes } : {}) }
          );
        }
        const args = {
          guild: guildId,
          backup: b.id,
          parts: chosen.parts ? [...chosen.parts].sort() : null,
          leave: kept.set ? [...kept.set].sort() : null,
          remove_newer: chosen.remove_newer,
        };
        const showing = planDigest(plan);
        // The server moved since the preview: what would run is not what was
        // shown, so there is a new preview instead.
        const seen = keptFor(confirm_token, "restore_backup", args);
        const moved = seen !== undefined && seen !== showing;
        const sections = restoreWords(plan, b.copy);
        const details = {
          backup: { backup_id: b.id, created_at: b.created_at, ...(b.label ? { label: b.label } : {}) },
          changes: Object.fromEntries(sections.map((s) => [s.part, s.lines])),
          ...(plan.risks.length ? { look_at: plan.risks } : {}),
          ...(plan.notes.length ? { cannot_or_will_not: plan.notes } : {}),
          ...(staying.length ? { made_since_and_staying: staying } : {}),
        };
        const makesChannels = steps.some((s) => s.part === "channels" && s.do === "create");
        const summary =
          `Would restore ${quoted(guildName)} from ${of}: ${planLine(steps)}.` +
          (makesChannels ? " Channels come back empty: their messages, threads, and invites are gone." : "") +
          (plan.risks.length > 0 ? ` To look at first: ${plan.risks.join(" ")}` : "");
        const gate = gateKeeping({
          tool: "restore_backup",
          args,
          dryRun: dry_run,
          confirmToken: moved ? undefined : confirm_token,
          previewSummary: moved ? `The server changed since that preview, so nothing was restored; this is how it stands now. ${summary}` : summary,
          note: "The preview lists every change; show the user the ones under look_at in full.",
          dialogSummary: `Restore ${quoted(guildName)} from ${of}: ${planLine(steps)}.${makesChannels ? " Channels come back empty." : ""}`,
          dialogLines: [...plan.risks, ...sections.flatMap((s) => s.lines)],
          previewDetails: details,
          ttlMs: RESTORE_TOKEN_TTL_MS,
          keep: showing,
        });
        if (gate.answer) return gate.answer;
        if (gate.kept !== undefined && gate.kept !== showing) {
          return fail("The server changed while the question was open, so this is no longer what was agreed to, and nothing was restored. Call restore_backup again for a fresh preview.", { error_kind: "confirm" });
        }
        run = {
          id: newRunId(),
          backup: b.id,
          ...(chosen.parts ? { parts: chosen.parts } : {}),
          ...(chosen.leave ? { skip: chosen.leave } : {}),
          ...(chosen.remove_newer ? { remove_newer: true } : {}),
          agreed: steps.map((s) => s.key),
          started_at: new Date(Date.now()).toISOString(),
          state: "running",
          done: 0,
          total: steps.length,
          change_ids: [],
        };
      }

      if (!takeLock(guildId, "restore", RUN_STALE_MS)) {
        const other = latestRun(guildId);
        return fail(
          `A restore of this server is running already${other ? ` (${other.done} of ${other.total} steps done)` : ""}, so nothing was started. ` +
            "Wait a minute, then look with compare_backup.",
          { error_kind: "busy", ...(other ? { continue_id: other.id } : {}) }
        );
      }
      try {
        return await carryOut({ rest, guildId, guildName, b, plan, steps, input, read, run, first: earlier === undefined, of, staying });
      } finally {
        freeLock(guildId, "restore");
        invalidateGuildCaches(guildId);
      }
    })
  );

  server.registerTool(
    "delete_backup",
    {
      title: "Delete backup",
      description: `Delete a backup of a server for good. The server itself is untouched. ${CONFIRM_STEPS.charAt(0).toUpperCase()}${CONFIRM_STEPS.slice(1)}.`,
      inputSchema: {
        guild: guildParam,
        backup: z.string().describe("The backup's ID or its label, from list_backups."),
        dry_run: dryRunParam,
        confirm_token: confirmTokenParam,
      },
      annotations: { readOnlyHint: false, destructiveHint: true },
    },
    guarded(async ({ guild, backup, dry_run, confirm_token }) => {
      const { guildId, guildName } = await enter(config, guild);
      if (backup.trim().toLowerCase() === "latest") return fail("Name the backup to delete by its ID or its label. Nothing was deleted.", { error_kind: "validation" });
      const b = findBackup(guildId, backup);
      const gate = gateDestructive({
        tool: "delete_backup",
        args: { guild: guildId, backup: b.id },
        dryRun: dry_run,
        confirmToken: confirm_token,
        previewSummary: `Would delete the backup of ${quoted(guildName)} from ${when(b.created_at)}${b.label ? ` (${quoted(b.label)})` : ""}, made ${madeBy(b)}, for good. It holds ${holdsLine(b.copy)}. The server itself stays as it is.`,
        previewDetails: digest(b),
      });
      if (gate) return gate;
      if (!deleteBackup(guildId, b.id)) return fail("The backup could not be deleted: its file is gone already or in use.");
      return ok(`Deleted the backup of ${quoted(guildName)} from ${when(b.created_at)}.`, { deleted: true, backup_id: b.id });
    })
  );

  server.registerTool(
    "set_backup_schedule",
    {
      title: "Set backup schedule",
      description:
        "Turn daily backups of a server on or off, and choose whether backups keep who is banned and which roles " +
        "members have. While on, a backup is made on each day this server program runs, before the first change of " +
        `the day. The newest ${KEPT.daily} daily ones that differ are kept; a day without changes adds none. Turning ` +
        "it off keeps the backups there are.",
      inputSchema: {
        guild: guildParam,
        daily: z.boolean().optional().describe("true makes a backup every day, false stops it."),
        include_bans: z.boolean().optional().describe("Whether this server's backups keep who is banned and why."),
        include_member_roles: z.boolean().optional().describe("Whether this server's backups keep which roles each member has."),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
    },
    guarded(async ({ guild, daily, include_bans, include_member_roles }) => {
      if (daily === undefined && include_bans === undefined && include_member_roles === undefined) {
        return fail("Pass daily, include_bans, or include_member_roles.", { error_kind: "validation" });
      }
      const { rest, guildId, guildName, bot } = await enter(config, guild);
      const before = backupSettings(guildId);
      const s = saveBackupSettings(guildId, {
        ...(daily !== undefined ? { daily, bot: bot.name } : {}),
        ...(include_bans !== undefined ? { bans: include_bans } : {}),
        ...(include_member_roles !== undefined ? { member_roles: include_member_roles } : {}),
        ...(daily ? { last_problem: undefined } : {}),
      });
      const also = joinAlso(s.bans, s.member_roles);
      // The first one now, so that there is one, and so that anything
      // that does not work is said to the person who asked.
      const warnings: string[] = [];
      let first: Backup | undefined;
      if (daily && !before.daily) {
        first = await makeBackup(rest, guildId, { kind: "daily" });
        saveBackupSettings(guildId, { last_daily: new Date(Date.now()).toISOString() });
        warnings.push(...missingFrom(first.copy));
      }
      return ok(
        `Daily backups of ${quoted(guildName)} are ${s.daily ? "on" : "off"}` +
          (s.daily ? `, ${also}` : "") +
          "." +
          (first ? ` The first one is made: ${first.id}.` : "") +
          (daily === false && before.daily ? " The backups there are stay." : ""),
        { daily: s.daily, with_bans: s.bans, with_member_roles: s.member_roles, ...(first ? { first: digest(first) } : {}) },
        warnings
      );
    })
  );
}

function joinAlso(bans: boolean, roles: boolean): string {
  if (bans && roles) return "with who is banned and which roles members have";
  if (bans) return "with who is banned";
  if (roles) return "with which roles members have";
  return "without who is banned or which roles members have";
}

function undoWords(changeIds: readonly string[]): string {
  if (changeIds.length === 0) return "";
  return changeIds.length === 1 ? ` undo_change with change_id ${changeIds[0]} reverses it.` : ` undo_change with change_ids ${changeIds.join(", ")} reverses all of it.`;
}

// What was done, by what was done to it. The preview had the details.
function outcomeLists(did: ReadonlyArray<{ step: Step; id?: string; notes: string[]; status: string }>) {
  const of = (does: Step["do"]) => did.filter((r) => r.step.do === does);
  const list = (name: string, items: unknown[]) => (items.length > 0 ? { [name]: items } : {});
  return {
    ...list("made_again", of("create").map((r) => ({ name: r.step.label, new_id: r.id }))),
    ...list("changed_back", of("change").map((r) => r.step.label)),
    ...list("roles_given_back_to", of("give").map((r) => r.step.label)),
    ...list("banned_again", of("ban").map((r) => r.step.label)),
    ...list("deleted", of("remove").map((r) => r.step.label)),
    ...list("worth_knowing", did.filter((r) => r.status === "done" && r.notes.length > 0).map((r) => `${r.step.label}: ${r.notes.join(" ")}`)),
  };
}

interface Carrying {
  rest: REST;
  guildId: string;
  guildName: string;
  b: Backup;
  plan: Plan;
  steps: Step[];
  input: Awaited<ReturnType<typeof lookAt>>["input"];
  read: Awaited<ReturnType<typeof lookAt>>["read"];
  run: RestoreRun;
  first: boolean;
  of: string;
  staying: string[];
}

async function carryOut(c: Carrying) {
  const { rest, guildId, guildName, b, plan, steps, input, read } = c;
  let run = c.run;
  const warnings: string[] = [];
  if (c.first) {
    const before = await backupBefore(rest, guildId, `restoring ${b.id}`, { spare: b.id, read: read.copy });
    if (before.backup) run = { ...run, safety_copy: before.backup.id };
    if (before.warning) warnings.push(before.warning);
  }
  const changeId = randomBytes(8).toString("hex");
  const createdAt = Date.now();
  let saved = 0;
  let savedAt = 0;
  let recorded = true;
  const keep = (entries: readonly RecordEntry[]) => {
    try {
      saveRecord({ buildId: changeId, guildId, botUserId: read.copy.bot, createdAt, tool: "restore_backup", entries: [...entries] });
      saved = entries.length;
      savedAt = Date.now();
      recorded = true;
    } catch {
      recorded = false;
    }
  };
  const files = fileKeeper(guildId);
  const base = run.done;
  saveRun(guildId, run);
  const outcome = await runSteps({
    rest,
    guildId,
    copy: b.copy,
    now: read.copy,
    guild: read.guild,
    liveRoles: input.liveRoles,
    pairs: plan.pairs,
    scene: input.scene,
    steps,
    reason: `discord-mcp restore ${b.id}`,
    file: (sha) => readFile(guildId, sha),
    noteFile: files.note,
    // The record grows with the run. It is written after every step while
    // it is small, and after that about once a second.
    onRecord: (entries) => {
      if (entries.length < 100 || Date.now() - savedAt > 1000) keep(entries);
    },
    onId: (oldId, newId) => {
      // Whatever still names one of the ids this item had before finds it.
      const aliases = loadAliases(guildId);
      let last = oldId;
      for (let hops = 0; hops < 20 && aliases[last] && aliases[last] !== newId; hops += 1) last = aliases[last]!;
      if (last !== oldId && last !== newId) saveAlias(guildId, last, newId);
      saveAlias(guildId, oldId, newId);
    },
    onStep: (done) => {
      keepLock(guildId, "restore");
      if (done % 5 === 0) saveRun(guildId, { ...run, done: base + done });
    },
    until: Date.now() + RUN_FOR_MS,
  });
  if (outcome.entries.length > saved) keep(outcome.entries);
  files.save();
  invalidateGuildCaches(guildId);

  const did = outcome.results.filter((r) => r.status === "done" || r.status === "partly");
  const failed = outcome.results.filter((r) => r.status === "failed" || r.status === "partly");
  const left = outcome.results.filter((r) => r.status === "not_tried");
  const change = outcome.entries.length > 0 && recorded ? changeId : undefined;
  run = {
    ...run,
    done: base + did.length,
    state: outcome.stopped || failed.length > 0 ? "stopped" : "finished",
    // Going on does only what is left: what is done and changed again since
    // was changed by somebody who meant to.
    agreed: [...failed, ...left].map((r) => r.step.key),
    change_ids: [...run.change_ids, ...(change ? [change] : [])],
  };
  saveRun(guildId, run);
  if (!recorded) warnings.push("What this did could not be recorded, so undo_change cannot reverse it.");

  // Read again and held against the copy: what the steps claim is one
  // thing, what the server looks like is another.
  let differs: string[] | undefined;
  if (!outcome.stopped) {
    try {
      const again = await lookAt(rest, guildId, b.copy, { ...(input.parts ? { parts: input.parts } : {}), counts: false });
      const fine = new Set(did.filter((r) => r.status === "done").map((r) => r.step.key));
      differs = planRestore(again.input).steps.filter((s) => fine.has(s.key)).map(stepWords);
    } catch {
      warnings.push("The server could not be read again afterwards to check it against the backup.");
    }
  }

  const undo = undoWords(run.change_ids);
  const problems = failed.map((r) => `${stepWords(r.step)}: ${r.notes[0] ?? "refused"}`);
  const data = {
    backup_id: b.id,
    ...(change ? { change_id: change } : {}),
    ...(run.change_ids.length > 1 ? { change_ids: run.change_ids } : {}),
    ...(run.safety_copy ? { backup_from_before: run.safety_copy } : {}),
    ...outcomeLists(did),
    ...(problems.length ? { not_done: failed.map((r) => ({ what: stepWords(r.step), why: r.notes, ...(r.status === "partly" ? { partly: true } : {}) })) } : {}),
    ...(left.length ? { left: left.length } : {}),
    ...(differs?.length ? { still_different: differs } : {}),
    ...(plan.notes.length ? { notes: plan.notes } : {}),
    ...(c.staying.length ? { made_since_and_staying: c.staying } : {}),
  };
  warnings.push(...problems);
  if (did.length === 0) {
    return fail(`Nothing was restored: ${outcome.stopped?.why ?? problems[0] ?? "every step was refused"}`, { ...data, ...(left.length || failed.length ? { continue_id: run.id } : {}) });
  }
  const again = left.length > 0 || failed.length > 0 ? { continue_id: run.id } : {};
  if (outcome.stopped) {
    return ok(
      `Restored part of ${quoted(guildName)} from ${c.of}: ${planLine(did.map((r) => r.step))}. ${left.length + failed.length} step(s) are left, since ${outcome.stopped.why.replace(/\.$/, "")}. ` +
        `Call restore_backup with continue_id ${run.id} ${outcome.stopped.kind === "time" ? "now" : "later"} to go on; it was agreed to already, so it does not ask again.${undo}`,
      { ...data, ...again },
      warnings
    );
  }
  return ok(
    `Restored ${quoted(guildName)} from ${c.of}: ${planLine(did.map((r) => r.step))}.` +
      (failed.length > 0 ? ` ${failed.length} step(s) did not go through in full; the warnings say why, and restore_backup with continue_id ${run.id} tries them again.` : "") +
      (differs === undefined || failed.length > 0 ? "" : differs.length === 0 ? " Checked afterwards: it is as in the backup." : ` ${differs.length} thing(s) still differ; still_different says which.`) +
      undo,
    { ...data, ...again },
    warnings
  );
}
