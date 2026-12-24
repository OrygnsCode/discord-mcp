import { randomBytes } from "node:crypto";
import { join } from "node:path";
import type { McpServer } from "@modelcontextprotocol/server";
import type { REST } from "@discordjs/rest";
import { z } from "zod";
import type { ServerConfig } from "../config.js";
import { dataDir } from "../home.js";
import { loadAliases, saveAlias, saveRecord, type RecordEntry } from "../builder/records.js";
import { joinWords } from "../discord/grants.js";
import { quoted } from "../discord/names.js";
import { invalidateGuildCaches } from "../discord/guildData.js";
import { fail, ok } from "../envelope.js";
import { confirmMode, confirmsInDialog, gateDestructive, gateKeeping, keptFor, safeModeEnabled } from "../safety.js";
import { canonical, PART_WORDS, PARTS, settingWord, type Part, type ServerCopy } from "../backup/copy.js";
import { backupBefore, forgetTrouble, lastTrouble, makeBackup, whyNoCopies } from "../backup/make.js";
import { agreedTo, covers, itemOf, noMore, planDigest, planRestore, PLURAL, sameShown, shownOf, stepWords, type Plan, type Step } from "../backup/plan.js";
import { runSteps } from "../backup/run.js";
import { lookAt } from "../backup/scene.js";
import {
  BackupRefused,
  backupSettings,
  deleteBackup,
  fileKeeper,
  FolderTrouble,
  freeLock,
  getBackup,
  getRun,
  isBackupId,
  holdLock,
  KEPT,
  latestRun,
  listBackups,
  newRunId,
  noteUse,
  readBackups,
  readFile,
  RUN_STALE_MS,
  saveBackupSettings,
  saveRun,
  takeLock,
  type Backup,
  type BackupSettings,
  type RestoreRun,
} from "../backup/store.js";
import type { ReadResult } from "../backup/read.js";
import { holds, holdsLine, missingFrom, neededForRestore, planLine, restoreWords, sinceWords } from "../backup/words.js";
import { CONFIRM_STEPS } from "./grantGate.js";
import { looseName } from "./changes.js";
import { confirmTokenParam, dryRunParam, enter, guarded, guildParam, ToolProblem } from "./common.js";

// Backups of a whole server: how it is set up, never what was said in it.
// The copies are files in this install's data folder (see backup/store.ts).

// What a computer says when a file cannot be written.
const DISK = /^(ENOSPC|EDQUOT|EROFS|EACCES|EPERM|EBUSY|ENOENT|ENOTDIR|EIO)$/;

const RESTORE_TOKEN_TTL_MS = 30 * 60_000;
// A restore answers after this long at most and goes on with the next call:
// apps give up on an answer that takes minutes.
const RUN_FOR_MS = 150_000;

const when = (iso: string) => `${iso.slice(0, 16).replace("T", " ")} UTC`;

const backupParam = z
  .string()
  .describe("The backup: its ID or its label from list_backups, or latest.");

function madeBy(b: Backup): string {
  if (b.kind === "daily") return "daily";
  if (b.kind === "before") return `by itself, before ${b.why ?? "a big change"}`;
  return "by hand";
}

function digest(b: Backup, nameNow?: string) {
  const then = b.copy.settings.name;
  return {
    backup_id: b.id,
    ...(b.label ? { label: b.label } : {}),
    // A server renamed since says which copy is from before that.
    ...(nameNow !== undefined && typeof then === "string" && then !== nameNow ? { server_was_called: quoted(then) } : {}),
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

// What to leave alone, matched against everything a plan could name, by the
// name it has now or had then. Kept by id: names are what a restore changes.
function leaveSet(leave: string[] | undefined, copy: ServerCopy, now: ServerCopy, people: ReadonlyMap<string, string>): { set?: Set<string>; unknown: string[] } {
  if (!leave?.length) return { unknown: [] };
  const known = new Map<string, string[]>();
  const add = (key: string, value = key) => known.set(looseName(key), [...(known.get(looseName(key)) ?? []), value]);
  for (const c of [copy, now]) {
    for (const list of [c.roles, c.channels, c.emojis, c.stickers, c.sounds, c.automod]) {
      for (const item of list ?? []) {
        add(item.id);
        add(item.name, item.id);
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
    add(name, id);
  }
  const set = new Set<string>();
  const unknown: string[] = [];
  for (const l of leave) {
    const hits = known.get(looseName(l));
    if (hits === undefined) unknown.push(l);
    else for (const hit of hits) set.add(hit);
  }
  return { set, unknown };
}

const limitReached = (guildId: string, guildName: string) => {
  const hand = listBackups(guildId).filter((b) => b.kind === "hand");
  const oldest = hand[hand.length - 1]!;
  return fail(
    `${quoted(guildName)} has ${hand.length} backups made by hand already, the most kept. Delete one with delete_backup first; ` +
      `the oldest is ${oldest.id}${oldest.label ? ` (${quoted(oldest.label)})` : ""} from ${when(oldest.created_at)}. Nothing was saved.`,
    { error_kind: "limit", oldest: digest(oldest) }
  );
};
const labelTaken = (label: string) => fail(`There is a backup labelled ${quoted(label)} already. Use another label. Nothing was saved.`, { error_kind: "validation" });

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
      if (label?.toLowerCase() === "latest") return fail("latest already means the newest backup, whatever its label. Use another label. Nothing was saved.", { error_kind: "validation" });
      if (hand.length >= KEPT.hand) return limitReached(guildId, guildName);
      if (label && hand.some((b) => b.label?.toLowerCase() === label.toLowerCase())) return labelTaken(label);
      let needs: string | undefined;
      const seen = (read: ReadResult) => (needs = neededForRestore(read.copy, read));
      let backup: Backup;
      try {
        backup = await makeBackup(rest, guildId, { kind: "hand", ...(label ? { label } : {}), bans: include_bans, memberRoles: include_member_roles, seen });
      } catch (err) {
        const disk = (err as { code?: string }).code;
        if (typeof disk === "string" && DISK.test(disk)) {
          return fail(`Nothing was saved: this computer did not let the backup be written (${disk === "ENOSPC" ? "the disk is full" : disk}). Backups are kept in ${join(dataDir(), "backups")}.`, { error_kind: "storage" });
        }
        // Others were saved while this one was being read.
        if (!(err instanceof BackupRefused)) throw err;
        return err.because === "limit" ? limitReached(guildId, guildName) : labelTaken(label!);
      }
      return ok(
        `Backed up ${quoted(guildName)}: ${holdsLine(backup.copy)}. Its ID is ${backup.id}; restore_backup puts it back.`,
        digest(backup),
        [...missingFrom(backup.copy), ...(needs ? [needs] : [])]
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
      const { backups: all, unreadable, damaged } = readBackups(guildId);
      const s = backupSettings(guildId);
      const run = latestRun(guildId);
      const off = s.daily ? whyNoCopies() : undefined;
      const trouble = lastTrouble(guildId);
      return ok(
        `${all.length} backup${all.length === 1 ? "" : "s"} of ${quoted(guildName)}. Daily backups are ${s.daily ? `on${off ? `, but none are made: ${off}` : ""}` : "off"}.`,
        {
          backups: all.map((b) => digest(b, guildName)),
          daily: {
            on: s.daily,
            ...(off ? { not_made: off } : {}),
            with_bans: s.bans,
            with_member_roles: s.member_roles,
            ...(s.last_daily ? { last: s.last_daily } : {}),
            ...(trouble ? { last_problem: trouble } : {}),
          },
          ...(run && run.state !== "finished" && getRun(guildId, run.id) ? { unfinished_restore: { continue_id: run.id, backup_id: run.backup, done: run.done, of: run.total } } : {}),
        },
        [
          ...(trouble ? [`The last daily backup did not work: ${trouble.what}`] : []),
          ...(unreadable > 0 ? [`${unreadable} backup file${unreadable === 1 ? "" : "s"} of this server cannot be read, and ${unreadable === 1 ? "is" : "are"} not in the list. It may be open in another program or from a newer version.`] : []),
          ...(damaged > 0 ? [`${damaged} backup file${damaged === 1 ? " of this server is" : "s of this server are"} damaged and cannot be used.`] : []),
        ]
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
      noteUse(guildId, b.id);
      const only = parts ? new Set<Part>(parts) : undefined;
      const { input } = await lookAt(rest, guildId, b.copy, { ...(only ? { parts: only } : {}), fresh: false, counts: false });
      const plan = planRestore({ ...input, looking: true });
      const { deleted, changed, made } = sinceWords(plan);
      const n = deleted.length + changed.length + made.length;
      const also = plan.beyond;
      const notes = plan.notes.filter((x) => !also.includes(x));
      return ok(
        n + also.length === 0
          ? `Nothing changed in ${only ? `${partWords(only)} of ` : ""}${quoted(guildName)} since the backup of ${when(b.created_at)}.${only ? " Nothing else was compared." : ""}`
          : `Since the backup of ${when(b.created_at)}, in ${only ? `${partWords(only)} of ` : ""}${quoted(guildName)}: ${deleted.length} deleted, ${changed.length} changed, ${made.length} new.` +
            (also.length > 0 ? ` To know as well: ${also.slice(0, 3).join(" ")}${also.length > 3 ? ` And ${also.length - 3} more, in also.` : ""}` : ""),
        { backup_id: b.id, created_at: b.created_at, deleted, changed, made_since: made, ...(also.length ? { also } : {}), ...(notes.length ? { notes } : {}) }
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
        if (backup !== undefined || parts !== undefined || leave !== undefined || remove_newer !== undefined) {
          return fail("continue_id goes on with what was agreed to, so nothing else can be passed with it. For something else, call restore_backup with the backup and without continue_id. Nothing was changed.", { error_kind: "validation" });
        }
        earlier = getRun(guildId, continue_id.trim());
        if (!earlier) return fail("There is no restore to go on with under that ID: it finished, or it is more than two hours old. Call restore_backup with the backup for a fresh preview.", { error_kind: "not_found" });
        if (earlier.state === "finished") return ok("That restore is finished. compare_backup shows whether anything still differs.", { backup_id: earlier.backup, done: earlier.done, of: earlier.total, change_ids: earlier.change_ids });
      } else if (backup === undefined) {
        const all = listBackups(guildId);
        return fail(
          all.length === 0
            ? `There is no backup of ${quoted(guildName)}, so there is nothing to restore. undo_change can reverse changes made through these tools, and backup_server saves a backup for next time.`
            : "Which backup? Pick one from before the trouble started; the newest may already have it.",
          { error_kind: "validation", backups: all.map((b) => digest(b, guildName)) }
        );
      }
      const chosen = {
        backup: earlier?.backup ?? backup!,
        parts: earlier ? earlier.parts : parts,
        leave: earlier ? earlier.skip : leave,
        remove_newer: earlier ? earlier.remove_newer === true : remove_newer === true,
      };
      const b = findBackup(guildId, chosen.backup);
      noteUse(guildId, b.id);
      const only = chosen.parts ? new Set<Part>(chosen.parts) : undefined;

      // A call that may go ahead has the server to itself from before it
      // reads it: a plan made while another restore was still at work would
      // make everything twice.
      let keeping: NodeJS.Timeout | undefined;
      const mayRun = !dry_run && (confirm_token !== undefined || earlier !== undefined || !safeModeEnabled());
      if (mayRun) {
        try {
          if (!takeLock(guildId, "restore", RUN_STALE_MS)) return alreadyRunning(guildId);
          keeping = holdLock(guildId, "restore");
        } catch (err) {
          if (!(err instanceof FolderTrouble)) throw err;
          return fail(`Nothing was restored: ${err.message}. A restore keeps its progress there, so that it can be undone.`, { error_kind: "storage" });
        }
      }
      try {
        const choices = backupSettings(guildId);
        const { read, input } = await lookAt(rest, guildId, b.copy, { ...(only ? { parts: only } : {}), ...(mayRun ? { also: { bans: choices.bans, memberRoles: choices.member_roles } } : {}) });
        const kept = earlier ? { set: chosen.leave ? new Set(chosen.leave) : undefined, unknown: [] } : leaveSet(chosen.leave, b.copy, read.copy, input.people);
        if (kept.unknown.length > 0) {
          return fail(`Nothing here is called ${kept.unknown.map((u) => quoted(u)).join(" or ")}, in the backup or in the server. Nothing was changed.`, { error_kind: "not_found" });
        }
        const options = { removeNewer: chosen.remove_newer, ...(kept.set ? { leave: kept.set } : {}) };
        const plan = planRestore({ ...input, ...options });
        let steps = plan.steps;
        const of = `the backup of ${when(b.created_at)}${b.label ? ` (${quoted(b.label)})` : ""}`;
        const staying = plan.newer.map((n) => n.label);

        // What was agreed to runs without asking again only as long as it
        // still is what was agreed to, on a server nobody touched since.
        let goesOn = false;
        if (earlier) {
          const agreed = steps.filter((s) => covers(earlier.agreed, s, plan.remade));
          const other = steps.filter((s) => !agreed.includes(s));
          // One that was agreed to in part (its color, say) and differs in more
          // than that now is still to be done, and has to be asked about.
          if (!steps.some((s) => s.key in earlier.agreed)) {
            const cannot = Object.keys(earlier.agreed).filter((key) => plan.differing.has(key)).length;
            if (cannot > 0) {
              return fail(
                `${cannot} step(s) of that restore are left, and the bot cannot do them as things are: ${plan.beyond.slice(0, 3).join(" ")}${plan.beyond.length > 3 ? ` And ${plan.beyond.length - 3} more, in not_as_in_backup.` : ""} ` +
                  `Once that is put right, call restore_backup with continue_id ${earlier.id} again.${undoWords(earlier.change_ids)}`,
                { error_kind: "permission", backup_id: b.id, continue_id: earlier.id, change_ids: earlier.change_ids, ...notAsIn(plan) }
              );
            }
            if (mayRun) tryTo(() => saveRun(guildId, { ...earlier, state: "finished" }));
            return ok(
              `Nothing is left of that restore: everything agreed to is as in ${of}.` +
                (other.length > 0 ? ` ${other.length} other thing(s) differ now; call restore_backup with the backup to see them.` : "") +
                undoWords(earlier.change_ids),
              { backup_id: b.id, change_ids: earlier.change_ids, ...(other.length > 0 ? { other_differences: other.map(stepWords) } : {}), ...notAsIn(plan) }
            );
          }
          goesOn = agreed.length > 0 && standinRoles(plan, b.copy).every((id) => earlier.standins?.includes(id)) && noMore(earlier.counts ?? {}, plan.counts) && earlier.left !== undefined && earlier.left === leftDigest(agreed) && !(confirmMode() === "dialog" && !confirmsInDialog());
          if (goesOn) steps = agreed;
        } else if (steps.length === 0) {
          return ok(
            (plan.beyond.length === 0
              ? `${only ? `${cap(partWords(only))} of ${quoted(guildName)} ${partsAre(only)}` : `${quoted(guildName)} is`} already as in ${of}${kept.set?.size ? ", but for what is left alone" : ""}, so there is nothing to put back.${only ? " Nothing else was compared." : ""}`
              : `There is nothing this can put back in ${quoted(guildName)} from ${of}, but not everything is as in it: ${plan.beyond.slice(0, 2).join(" ")}${plan.beyond.length > 2 ? ` And ${plan.beyond.length - 2} more, in not_as_in_backup.` : ""}`) +
              (staying.length > 0 ? ` ${staying.length} thing(s) were made since and stay${chosen.remove_newer ? "" : "; remove_newer deletes them"}.` : ""),
            { backup_id: b.id, made_since: staying, ...notAsIn(plan), ...(plan.notes.some((n) => !plan.beyond.includes(n)) ? { notes: plan.notes.filter((n) => !plan.beyond.includes(n)) } : {}) }
          );
        }

        if (!goesOn || dry_run) {
          const args = {
            guild: guildId,
            backup: b.id,
            parts: chosen.parts ? [...chosen.parts].sort() : null,
            leave: kept.set ? [...kept.set].sort() : null,
            remove_newer: chosen.remove_newer,
            ...(earlier ? { continue_id: earlier.id } : {}),
          };
          const shown = goesOn ? { ...plan, steps } : plan;
          const showing = shownOf(shown);
          // The server moved since the preview: what would run is not what was
          // shown, so there is a new preview instead.
          const seen = keptFor(confirm_token, "restore_backup", args);
          const moved = seen !== undefined && !sameShown(seen, showing);
          const sections = restoreWords(shown, b.copy);
          const details = {
            backup: { backup_id: b.id, created_at: b.created_at, ...(b.label ? { label: b.label } : {}) },
            changes: Object.fromEntries(sections.map((s) => [s.part, s.lines])),
            ...(plan.risks.length ? { look_at: plan.risks } : {}),
            ...(plan.notes.some((n) => !plan.risks.includes(n)) ? { cannot_or_will_not: plan.notes.filter((n) => !plan.risks.includes(n)) } : {}),
            ...(staying.length ? { made_since_and_staying: staying } : {}),
          };
          const makesChannels = steps.some((s) => s.part === "channels" && s.do === "create");
          const summary =
            (earlier ? (goesOn ? `${earlier.done} step(s) of that restore are done. Going on ` : "Something about what is left of that restore changed since it stopped, or it was cut off, so this needs another yes. It ") : "") +
            `${earlier ? "would" : "Would"} restore ${quoted(guildName)} from ${of}: ${planLine(steps)}.` +
            (makesChannels ? " Channels come back empty: their messages, threads, and invites are gone." : "") +
            (staying.length > 0 ? ` Made since and staying: ${staying.slice(0, 8).join(", ")}${staying.length > 8 ? `, and ${staying.length - 8} more` : ""}; with remove_newer they go, all but what leave names.` : "") +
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
          if (gate.kept !== undefined && !sameShown(gate.kept, showing)) {
            return fail("The server changed while the question was open, so this is no longer what was agreed to, and nothing was restored. Call restore_backup again for a fresh preview.", { error_kind: "confirm" });
          }
          // Every way here holds the lock already, but nothing may run without.
          if (!mayRun) return alreadyRunning(guildId);
        }
        const run: RestoreRun = {
          id: earlier?.id ?? newRunId(),
          backup: b.id,
          ...(chosen.parts ? { parts: chosen.parts } : {}),
          ...(kept.set ? { skip: [...kept.set] } : {}),
          ...(chosen.remove_newer ? { remove_newer: true } : {}),
          agreed: goesOn ? earlier!.agreed : agreedTo(steps),
          standins: goesOn ? earlier!.standins : standinRoles(plan, b.copy),
          counts: goesOn ? earlier!.counts : plan.counts,
          started_at: new Date(Date.now()).toISOString(),
          state: "running",
          done: earlier?.done ?? 0,
          total: goesOn ? earlier!.total : (earlier?.done ?? 0) + steps.length,
          change_ids: earlier?.change_ids ?? [],
          ...(earlier?.safety_copy ? { safety_copy: earlier.safety_copy } : {}),
        };
        return await carryOut({ rest, guildId, guildName, b, plan, options, steps, input, read, run, first: earlier === undefined, of });
      } finally {
        if (mayRun) {
          clearInterval(keeping);
          freeLock(guildId, "restore");
          invalidateGuildCaches(guildId);
        }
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
      let s: BackupSettings;
      try {
        s = saveBackupSettings(guildId, {
          ...(daily !== undefined ? { daily, bot: bot.name } : {}),
          ...(include_bans !== undefined ? { bans: include_bans } : {}),
          ...(include_member_roles !== undefined ? { member_roles: include_member_roles } : {}),
          ...(daily ? { last_problem: undefined } : {}),
        });
      } catch (err) {
        return fail(`Nothing was changed: the choice could not be saved on this computer (${err instanceof Error ? err.message : String(err)}).`, { error_kind: "storage" });
      }
      if (daily) forgetTrouble(guildId);
      const off = s.daily ? whyNoCopies() : undefined;
      const also = joinAlso(s.bans, s.member_roles);
      // The first one now, so that there is one, and so that anything
      // that does not work is said to the person who asked.
      const warnings: string[] = [];
      let first: Backup | undefined;
      if (off) warnings.push(`Daily backups are on for this server, but ${off}, so none are made until that is changed.`);
      if (daily && !before.daily && !off) {
        first = await makeBackup(rest, guildId, {
          kind: "daily",
          seen: (read) => {
            const needs = neededForRestore(read.copy, read);
            if (needs) warnings.push(needs);
          },
        });
        saveBackupSettings(guildId, { last_daily: new Date(Date.now()).toISOString() });
        warnings.unshift(...missingFrom(first.copy));
      }
      return ok(
        `Daily backups of ${quoted(guildName)} are ${s.daily ? "on" : "off"}` +
          (s.daily ? `, ${also}` : "") +
          (off ? `, but none are made: ${off}` : "") +
          "." +
          (first ? ` The first one is made: ${first.id}.` : "") +
          (daily === false && before.daily ? " The backups there are stay." : ""),
        { daily: s.daily, ...(off ? { not_made: off } : {}), with_bans: s.bans, with_member_roles: s.member_roles, ...(first ? { first: digest(first) } : {}) },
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

const tryTo = (act: () => void): boolean => {
  try {
    act();
    return true;
  } catch {
    return false;
  }
};

const standinRoles = (plan: Plan, copy: ServerCopy): string[] => copy.roles.filter((r) => plan.remade.has(r.id)).map((r) => `${r.id}:${plan.pairs.roles.get(r.id)}`);
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
const partWords = (only: ReadonlySet<Part>): string => joinWords(PARTS.filter((p) => only.has(p)).map((p) => (PART_WORDS[p].startsWith("the ") ? PART_WORDS[p] : `the ${PART_WORDS[p]}`)));
const partsAre = (only: ReadonlySet<Part>): string => (only.size === 1 && ![...only].every((p) => PLURAL.has(p)) ? "is" : "are");
const leftDigest = (steps: Step[]) => planDigest({ steps, gist: [] });
const notAsIn = (plan: Plan) => (plan.beyond.length > 0 ? { not_as_in_backup: plan.beyond } : {});

function alreadyRunning(guildId: string) {
  const other = latestRun(guildId);
  const run = other?.state === "running" ? other : undefined;
  return fail(
    `A restore or an undo of this server is running already${run ? ` (${run.done} of ${run.total} steps done)` : ""}, so nothing was started. ` +
      "Wait a minute, then look with compare_backup.",
    { error_kind: "busy", ...(run ? { continue_id: run.id } : {}) }
  );
}

interface Carrying {
  rest: REST;
  guildId: string;
  guildName: string;
  b: Backup;
  plan: Plan;
  options: { removeNewer: boolean; leave?: ReadonlySet<string> };
  steps: Step[];
  input: Awaited<ReturnType<typeof lookAt>>["input"];
  read: Awaited<ReturnType<typeof lookAt>>["read"];
  run: RestoreRun;
  first: boolean;
  of: string;
}

async function carryOut(c: Carrying) {
  const { rest, guildId, guildName, b, plan, options, steps, input, read } = c;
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
  // Trouble with the disk must not hide what was done to the server, so
  // nothing here throws over it.
  const base = run.done;
  let noted = tryTo(() => saveRun(guildId, run));
  const keep = (entries: readonly RecordEntry[]) => {
    recorded = tryTo(() => saveRecord({ buildId: changeId, guildId, botUserId: read.copy.bot, createdAt, tool: "restore_backup", entries: [...entries] }));
    if (!recorded) return;
    saved = entries.length;
    savedAt = Date.now();
    // Known from the first step on: a run that is cut off is undone by it.
    if (!run.change_ids.includes(changeId)) {
      run = { ...run, change_ids: [...run.change_ids, changeId] };
      noted = tryTo(() => saveRun(guildId, run));
    }
  };
  const files = fileKeeper(guildId);
  const outcome = await runSteps({
    rest,
    guildId,
    copy: b.copy,
    now: read.copy,
    guild: read.guild,
    liveRoles: input.liveRoles,
    pairs: plan.pairs,
    scene: input.scene,
    hidden: input.hidden,
    ...(options.leave ? { leave: options.leave } : {}),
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
      tryTo(() => {
        // Whatever still names one of the ids this item had before finds it.
        const aliases = loadAliases(guildId);
        let last = oldId;
        for (let hops = 0; hops < 20 && aliases[last] && aliases[last] !== newId; hops += 1) last = aliases[last]!;
        if (last !== oldId && last !== newId) saveAlias(guildId, last, newId);
        if (aliases[oldId] !== newId) saveAlias(guildId, oldId, newId);
      });
    },
    onStep: (done) => {
      if (done % 5 === 0) noted = tryTo(() => saveRun(guildId, { ...run, done: base + done }));
    },
    until: Date.now() + RUN_FOR_MS,
  });
  if (outcome.entries.length > saved || !recorded) if (outcome.entries.length > 0) keep(outcome.entries);
  tryTo(() => files.save());
  invalidateGuildCaches(guildId);

  const did = outcome.results.filter((r) => r.status === "done" || r.status === "partly");
  const failed = outcome.results.filter((r) => r.status === "failed" || r.status === "partly");
  const waiting = outcome.results.filter((r) => r.status === "not_tried");
  const change = outcome.entries.length > 0 && recorded ? changeId : undefined;
  if (!recorded) warnings.push("What this did could not be recorded in full, so undo_change cannot reverse all of it.");

  // Read again and held against the copy: what the steps claim is one
  // thing, what the server looks like is another. A step can also have gone
  // through without something an earlier one failed to make, and has to be
  // done again once that is there.
  let after: Plan | undefined;
  let stands: ServerCopy | undefined;
  try {
    const again = await lookAt(rest, guildId, b.copy, { ...(input.parts ? { parts: input.parts } : {}), counts: false });
    after = planRestore({ ...again.input, ...options });
    stands = again.input.now;
  } catch {
    // Without a connection there is nothing to look at, which is said already.
    if (outcome.stopped?.kind !== "trouble") warnings.push("The server could not be read again afterwards to check it against the backup.");
  }
  // What somebody else changed while this ran was not part of the yes.
  const untouched = (s: Step) => s.do !== "change" || canonical(itemOf(stands!, s) ?? null) === canonical(itemOf(outcome.left, s) ?? null);
  const left = after?.steps.filter((s) => covers(run.agreed, s, after!.remade) && untouched(s));
  const other = after?.steps.filter((s) => !left!.includes(s)) ?? [];
  const unfinished = new Set([...failed, ...waiting].map((r) => r.step.key));
  const differs = left?.filter((s) => !unfinished.has(s.key)).map(stepWords);
  const goesOn = outcome.stopped !== undefined || failed.length > 0;
  run = {
    ...run,
    done: base + did.length,
    state: goesOn ? "stopped" : "finished",
    ...(goesOn && left ? { left: leftDigest(left) } : { left: undefined }),
  };
  noted = tryTo(() => saveRun(guildId, run));

  const undo = undoWords(run.change_ids);
  const problems = failed.map((r) => `${stepWords(r.step)}: ${r.notes[0] ?? "refused"}`);
  const staying = plan.newer.map((n) => n.label);
  const notes = plan.notes.filter((n) => !after?.beyond.includes(n));
  const goOn = goesOn && noted ? { continue_id: run.id } : {};
  const how = noted ? `Call restore_backup with continue_id ${run.id}` : "Call restore_backup with the backup again";
  const data = {
    backup_id: b.id,
    ...(change ? { change_id: change } : {}),
    ...(run.change_ids.length > 1 ? { change_ids: run.change_ids } : {}),
    ...(run.safety_copy ? { backup_from_before: run.safety_copy } : {}),
    ...outcomeLists(did),
    ...(problems.length ? { not_done: failed.map((r) => ({ what: stepWords(r.step), why: r.notes, ...(r.status === "partly" ? { partly: true } : {}) })) } : {}),
    ...(waiting.length ? { left: waiting.length } : {}),
    ...(differs?.length ? { still_different: differs } : {}),
    ...(other.length ? { other_differences: other.map(stepWords) } : {}),
    ...(after ? notAsIn(after) : {}),
    ...(notes.length ? { notes } : {}),
    ...(staying.length ? { made_since_and_staying: staying } : {}),
    ...goOn,
  };
  warnings.push(...problems);
  if (did.length === 0) {
    return fail(`Nothing was restored: ${outcome.stopped?.why ?? problems[0] ?? "every step was refused"}`, data);
  }
  const waits = differs?.length ? ` ${differs.length} more thing(s) wait for those; still_different says which.` : "";
  if (outcome.stopped) {
    return ok(
      `Restored part of ${quoted(guildName)} from ${c.of}: ${planLine(did.map((r) => r.step))}. ${waiting.length + failed.length} step(s) are left, since ${outcome.stopped.why.replace(/\.$/, "")}.${waits} ` +
        `${how} ${outcome.stopped.kind === "time" ? "now" : "later"} to go on; it was agreed to already, so it asks again only if something changed in between.${undo}`,
      data,
      warnings
    );
  }
  const checked = (): string => {
    if (!after) return "";
    if (differs!.length > 0) return ` ${differs!.length} thing(s) still differ; still_different says which.`;
    const rest = after.beyond.length > 0 ? ` ${after.beyond.length} thing(s) are not as in the backup, which this could not or did not change; not_as_in_backup says which.` : "";
    const since = other.length > 0 ? ` ${other.length} other thing(s) differ now; other_differences says which.` : "";
    if (rest || since) return ` Checked afterwards: what it changed is as in the backup.${rest}${since}`;
    const but = options.leave?.size ? ", but for what was left alone" : "";
    return input.parts ? ` Checked afterwards: ${partWords(input.parts)} ${partsAre(input.parts)} as in the backup${but}. Nothing else was compared.` : ` Checked afterwards: it is as in the backup${but}.`;
  };
  return ok(
    `Restored ${quoted(guildName)} from ${c.of}: ${planLine(did.map((r) => r.step))}.` +
      (failed.length > 0 ? ` ${failed.length} step(s) did not go through in full; the warnings say why.${waits} ${how} to try them again.` : checked()) +
      undo,
    data,
    warnings
  );
}
