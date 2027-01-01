import { z } from "zod";
import { quoted } from "../discord/names.js";
import { createHash } from "node:crypto";
import { Routes } from "discord-api-types/v10";
import type { APIGuild, APIGuildMember } from "discord-api-types/v10";
import type { McpServer } from "@modelcontextprotocol/server";
import type { REST } from "@discordjs/rest";
import type { ServerConfig } from "../config.js";
import {
  entryChannelType,
  getRecord,
  itemLabel,
  listRecords,
  loadAliases,
  lockForUndo,
  saveAlias,
  saveRecord,
  unlockUndo,
  writeRecord,
  type BuildRecord,
  type RecordEntry,
} from "../builder/records.js";
import { HAVE_IT_NOW, executeUndo, isFinished, planInOrder, planUndo, type UndoLive } from "../builder/undo.js";
import {
  getBotUser,
  getChannels,
  getRoles,
  changeMade,
  invalidateGuildCaches,
} from "../discord/guildData.js";
import { highestRole } from "../discord/preflight.js";
import { emojiOf, soundOf, stickerOf } from "../backup/read.js";
import { canonical } from "../backup/copy.js";
import { FolderTrouble, freeLock, holdLock, RUN_STALE_MS, takeLock } from "../backup/store.js";
import { DOCUMENTS, readAutomod, readDocument, type DocumentKind, type Documents } from "../backup/write.js";
import { gatewayKeepsCacheFresh } from "../discord/gateway.js";
import { gateDestructive } from "../safety.js";
import { ok, fail } from "../envelope.js";
import { enter, guarded, guildParam, confirmTokenParam, dryRunParam } from "./common.js";

// Change history and undo. Every change to a server's structure made
// through discord-mcp leaves a record (see builder/records.ts): a build,
// and each single create, edit, or delete of a channel or role, an emoji,
// sticker, or sound created or deleted, a permission edit, a role given or taken, a server
// settings edit. These tools list the records and reverse one, whichever
// tool made it, so "undo that" works without the AI having to rebuild
// anything from memory.

const UNDO_TOKEN_TTL_MS = 10 * 60_000;

// --- helpers for the tools that make changes ---

// A channel as it is right now, read on its own. Single channel reads have
// their own generous quota, unlike the server's channel list.
export async function channelNow(
  rest: REST,
  id: string
): Promise<Record<string, unknown> | undefined> {
  try {
    return (await rest.get(Routes.channel(id))) as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

// Puts a channel this bot just made or changed into the kept channel list,
// so the next call need not read the whole list again. `permissions` says
// the change set the channel's permissions: that can take it out of the
// bot's own sight, and Discord answers as if it had not, so the channel is
// read back to find out.
export async function keepChannel(
  rest: REST,
  guildId: string,
  since: number,
  answer: { id?: unknown } | undefined,
  permissions: boolean
): Promise<void> {
  const change = changeMade(rest, guildId, since);
  change.landed([permissions ? await channelNow(rest, String(answer?.id)) : answer]);
}

// The bot's own roles decide which channels it sees.
export async function ownRolesChanged(rest: REST, guildId: string, members: readonly string[]): Promise<void> {
  // The change is made; not knowing the bot must not fail it.
  const own = await getBotUser(rest).then((u) => u.id, () => undefined);
  if (own === undefined || members.includes(own)) invalidateGuildCaches(guildId);
}

// Saves one change. Never fails the tool that made it: the change already
// happened, so a record that cannot be saved becomes a warning instead.
// With a changeId, the record is saved under it, replacing an earlier save:
// a long change saves as it goes, so one cut off partway can still be undone
// as far as it got.
export async function recordChange(
  rest: REST,
  guildId: string,
  tool: string,
  entries: RecordEntry[],
  changeId?: string
): Promise<{ changeId?: string; warning?: string }> {
  if (entries.length === 0) return {};
  try {
    const bot = await getBotUser(rest);
    const saved = saveRecord({ ...(changeId ? { buildId: changeId } : {}), guildId, botUserId: bot.id, createdAt: Date.now(), tool, entries: [...entries] });
    return { changeId: saved.buildId };
  } catch {
    return { warning: "This change could not be recorded, so undo_change cannot reverse it." };
  }
}

// What a tool adds to its summary and data once a change is recorded.
export function undoNote(recorded: { changeId?: string }): string {
  return recorded.changeId ? ` undo_change with change_id ${recorded.changeId} reverses it.` : "";
}

export function changeData(recorded: { changeId?: string }): { change_id?: string } {
  return recorded.changeId ? { change_id: recorded.changeId } : {};
}

// A setting that is one document (onboarding, the welcome screen, rules
// screening, the widget) before and after a tool changed it, as the record
// has it. Null when nothing changed.
export function documentEntry<K extends DocumentKind>(kind: K, guildId: string, before: Documents[K], after: Documents[K]): RecordEntry | null {
  if (canonical(before) === canonical(after)) return null;
  return { op: "updated", kind, id: guildId, name: kind, fields: { document: { before, after } } };
}

// The overwrites of a channel before and after a permission edit, as an
// update entry. Null when nothing changed. `only` names the roles and
// members the edit was for: what else changed on the channel meanwhile was
// somebody else, or another call, and is not this change's to undo.
export function overwriteEntry(
  before: Record<string, unknown> | undefined,
  after: Record<string, unknown> | undefined,
  only?: readonly string[]
): RecordEntry | null {
  if (!before || !after) return null;
  const list = (c: Record<string, unknown>) =>
    ((c.permission_overwrites as Array<{ id: string; type: number; allow: string; deny: string }>) ?? []).map(
      (o) => ({ id: o.id, type: Number(o.type), allow: String(o.allow), deny: String(o.deny) })
    );
  const a = list(after);
  const b = only ? [...a.filter((o) => !only.includes(o.id)), ...list(before).filter((o) => only.includes(o.id))] : list(before);
  const key = (x: typeof b) => JSON.stringify([...x].sort((p, q) => p.id.localeCompare(q.id)));
  if (key(b) === key(a)) return null;
  return {
    op: "updated",
    kind: Number(before.type) === 4 ? "category" : "channel",
    id: String(before.id),
    name: String(before.name ?? before.id),
    channelType: Number(before.type),
    fields: {},
    overwrites: { before: b, after: a },
  };
}

// --- the tools ---

function counts(r: BuildRecord) {
  return {
    created: r.entries.filter((e) => e.op === "created").length,
    changed: r.entries.filter((e) => e.op === "updated" || e.op === "member_role" || e.op === "banned").length,
    deleted: r.entries.filter((e) => e.op === "deleted").length,
  };
}

function undoState(r: BuildRecord): string {
  if (r.undoneAt) return "undone";
  if (r.entries.some((e) => e.undo)) return "partly undone";
  return "not undone";
}

function describeEntry(e: RecordEntry): string {
  if (e.op === "member_role") {
    return e.change === "added" ? `gave ${quoted(e.name)} to ${quoted(e.memberName)}` : `took ${quoted(e.name)} from ${quoted(e.memberName)}`;
  }
  if (e.op === "banned") return `banned ${quoted(e.name)}`;
  if (e.kind === "server") return "changed server settings";
  return `${e.op} ${itemLabel(e.kind, e.name, entryChannelType(e))}`;
}

async function undoLive(rest: REST, guildId: string, records: BuildRecord[]): Promise<UndoLive> {
  if (!gatewayKeepsCacheFresh(rest)) invalidateGuildCaches(guildId);
  const [channels, roles, botUser, guild] = await Promise.all([
    getChannels(rest, guildId),
    getRoles(rest, guildId),
    getBotUser(rest),
    rest.get(Routes.guild(guildId)) as Promise<APIGuild>,
  ]);
  const member = (await rest.get(Routes.guildMember(guildId, botUser.id))) as APIGuildMember;
  // Emoji, stickers, sounds, AutoMod rules, and the settings that are one
  // document each, only when a change being undone has that kind in it.
  type Raw = Record<string, unknown>;
  const has = (kind: string) => records.some((r) => r.entries.some((e) => "kind" in e && e.kind === kind));
  const [emojis, stickers, sounds, automod] = await Promise.all([
    has("emoji") ? (rest.get(Routes.guildEmojis(guildId)) as Promise<Raw[]>).then((l) => l.filter((x) => x.id).map(emojiOf)) : undefined,
    has("sticker") ? (rest.get(Routes.guildStickers(guildId)) as Promise<Raw[]>).then((l) => l.map(stickerOf)) : undefined,
    has("sound") ? (rest.get(Routes.guildSoundboardSounds(guildId)) as Promise<{ items?: Raw[] }>).then((l) => (l.items ?? []).map(soundOf)) : undefined,
    has("automod") ? readAutomod(rest, guildId) : undefined,
  ]);
  const documents: Partial<Documents> = {};
  await Promise.all(
    DOCUMENTS.filter(has).map(async (kind) => {
      const doc = await readDocument(rest, guildId, kind, guild.features);
      if (doc) (documents as Record<string, unknown>)[kind] = doc;
    })
  );
  const banned = new Set<string>();
  for (const id of new Set(records.flatMap((r) => r.entries.flatMap((e) => (e.op === "banned" ? [e.member] : []))))) {
    try {
      await rest.get(Routes.guildBan(guildId, id));
      banned.add(id);
    } catch {
      // Not banned, or the bot may not look: then it is left alone.
    }
  }
  let roleMemberCounts: Record<string, number> | undefined;
  try {
    roleMemberCounts = (await rest.get(Routes.guildRoleMemberCounts(guildId))) as Record<string, number>;
  } catch {
    roleMemberCounts = undefined;
  }
  // The current roles of every member a change gave or took a role from.
  const memberRoles: Record<string, string[] | null> = {};
  for (const r of records) {
    for (const e of r.entries) {
      if (e.op !== "member_role" || e.member in memberRoles) continue;
      try {
        const m = (await rest.get(Routes.guildMember(guildId, e.member))) as APIGuildMember;
        memberRoles[e.member] = m.roles;
      } catch (err) {
        if ((err as { code?: number }).code === 10007) memberRoles[e.member] = null;
      }
    }
  }
  return {
    // Copies: undo keeps its own view current as it writes.
    channels: [...channels],
    roles: [...roles],
    guildSettings: {
      system_channel_id: guild.system_channel_id,
      afk_channel_id: guild.afk_channel_id,
      safety_alerts_channel_id: guild.safety_alerts_channel_id,
      rules_channel_id: guild.rules_channel_id,
      public_updates_channel_id: guild.public_updates_channel_id,
    },
    guild: guild as unknown as Record<string, unknown>,
    memberRoles,
    ...(emojis ? { emojis } : {}),
    ...(stickers ? { stickers } : {}),
    ...(sounds ? { sounds } : {}),
    ...(automod ? { automod } : {}),
    documents,
    banned,
    aliases: loadAliases(guildId),
    botTop: highestRole(member.roles, roles) ?? { id: "0", position: 0 },
    botRoles: member.roles,
    roleMemberCounts,
  };
}

export function registerChangeTools(server: McpServer, config: ServerConfig): void {
  server.registerTool(
    "list_changes",
    {
      title: "List changes",
      description:
        "Recent changes made through discord-mcp on a server, newest first: " +
        "builds and restores; channels, roles, emoji, stickers, sounds, and " +
        "AutoMod rules created, edited, or deleted; permission edits; roles given, " +
        "taken, or put in another order; and changes to the server's settings, " +
        "onboarding, welcome screen, rules screening, and widget. The newest 50 per server are kept. Each says " +
        "what it did and whether it has been undone. The change_id is what " +
        "undo_change takes.",
      inputSchema: {
        guild: guildParam,
        limit: z.number().int().min(1).max(50).optional().describe("Default 10."),
      },
      annotations: { readOnlyHint: true },
    },
    guarded(async ({ guild, limit }) => {
      const { guildId } = await enter(config, guild);
      const records = listRecords(guildId).slice(0, limit ?? 10);
      return ok(`${records.length} recorded change(s).`, {
        changes: records.map((r) => ({
          change_id: r.buildId,
          at: new Date(r.createdAt).toISOString(),
          ...(r.tool ? { by: r.tool } : {}),
          ...counts(r),
          what: r.entries.slice(0, 10).map(describeEntry),
          undo: undoState(r),
        })),
      });
    })
  );

  server.registerTool(
    "undo_change",
    {
      title: "Undo change",
      description:
        "Undo changes made through discord-mcp, from their records: builds and " +
        "restores; any single create, edit, or delete of a channel, role, emoji, " +
        "sticker, sound, or AutoMod rule; permission edits; roles given, taken, " +
        "or put in another order; and changes to the server's settings, " +
        "onboarding, welcome screen, rules screening, and widget. Use it when the " +
        "user wants one of those changes reversed. The newest 50 changes per " +
        "server are kept. It deletes what " +
        "a change created, puts back what it changed, and recreates what it " +
        "deleted. A setting goes back only if it still holds the value the change " +
        "set; anything changed since stays and is reported. Recreated items get " +
        "new ids, and a deleted channel's messages cannot come back. Pass " +
        "change_id for one change, since (a time) to undo every change made from " +
        "then on, such as everything today, or change_ids for several; they are " +
        "undone newest first. With none, the latest change not yet undone. The " +
        "first call changes nothing and returns every step plus a confirm_token; " +
        "repeat with the token to run it. If a step fails (a rate limit, say), " +
        "calling it again finishes the rest. With change_id, only picks some of " +
        "its items, such as one of several deleted emoji; the rest can be undone " +
        "later.",
      inputSchema: {
        guild: guildParam,
        change_id: z.string().optional().describe("One change, from list_changes or the tool that made it."),
        since: z.string().optional().describe("ISO date-time: undo every change made at or after it."),
        change_ids: z.array(z.string()).max(50).optional().describe("Several changes."),
        only: z.array(z.string().max(200)).min(1).max(250).optional()
          .describe("With change_id: undo only these of its items, by name or id as the preview shows them."),
        dry_run: dryRunParam,
        confirm_token: confirmTokenParam,
      },
      annotations: { readOnlyHint: false, destructiveHint: true },
    },
    guarded(async ({ guild, change_id, since, change_ids, only, dry_run, confirm_token }) => {
      const { rest, guildId } = await enter(config, guild);
      if ([change_id, since, change_ids].filter((x) => x !== undefined).length > 1) {
        return fail("Pass one of change_id, since, or change_ids.");
      }
      if (only !== undefined && change_id === undefined) {
        return fail("only picks items of one change, so it needs change_id.");
      }

      // Which changes, newest first.
      let records: BuildRecord[];
      if (since !== undefined) {
        const from = Date.parse(since);
        if (Number.isNaN(from)) return fail(`"${since}" is not a date-time. Use ISO form, like 2026-11-08T00:00:00Z.`);
        records = listRecords(guildId).filter((r) => r.createdAt >= from && !r.undoneAt);
        if (records.length === 0) return fail(`No change made since ${new Date(from).toISOString()} is left to undo.`);
      } else if (change_ids !== undefined) {
        const found = [...new Set(change_ids)].map((id) => ({ id, record: getRecord(guildId, id) }));
        const missing = found.filter((f) => !f.record).map((f) => f.id);
        if (missing.length) {
          return fail(`No change ${missing.join(", ")} is recorded for this server. list_changes shows the recorded ones.`);
        }
        records = found.map((f) => f.record as BuildRecord).filter((r) => !r.undoneAt);
        if (records.length === 0) return fail("Every one of those changes has already been undone.");
      } else {
        const one = change_id
          ? getRecord(guildId, change_id)
          : listRecords(guildId).find((r) => !r.undoneAt);
        if (!one) {
          return fail(
            change_id
              ? `No change ${change_id} is recorded for this server. list_changes shows the recorded ones.`
              : "There is no change on this server left to undo."
          );
        }
        if (one.undoneAt) return fail(`Change ${one.buildId} has already been undone.`);
        records = [one];
      }
      records.sort((a, b) => b.createdAt - a.createdAt);

      // Some items of the change, when only is given.
      let selected: Set<number> | undefined;
      if (only !== undefined) {
        const picked = pickEntries(records[0], only);
        if (!picked.ok) return fail(picked.error);
        selected = picked.entries;
      }

      // The preview: each change's steps against the server as undoing the
      // newer ones leaves it (see planInOrder). Each is checked again against
      // the real server when its turn comes.
      let live = await undoLive(rest, guildId, records);
      const previews = await planInOrder(guildId, records, live, selected);
      // Undoing stops at a change with a step that cannot be done now, and the
      // older ones wait for it, so the preview does not promise them.
      const stop = previews.findIndex((p) => p.actions.some((a) => a.type === "blocked"));
      const reached = stop === -1 ? previews : previews.slice(0, stop + 1);
      const waiting = previews.length - reached.length;
      // What the confirmation covers: these steps, as worded. The plan is
      // made again when the confirmed call arrives, and a server that moved
      // in between (a channel gained messages, a setting changed again) gives
      // different steps, so the earlier answer no longer fits and a fresh
      // preview is needed. How many members have a role is shown and not
      // covered: it moves whenever someone joins, and Discord often holds the
      // count back.
      const planKey = createHash("sha256")
        .update(JSON.stringify(reached.map((p) => [p.record.buildId, p.actions.map((a) => [a.type, a.name, a.lines.filter((line) => !HAVE_IT_NOW.test(line))])])))
        .digest("hex")
        .slice(0, 16);
      const tally = (type: string) =>
        reached.reduce((n, p) => n + p.actions.filter((a) => a.type === type || (type === "restore" && (a.type === "member" || a.type === "unban"))).length, 0);
      const recreate = tally("recreate");
      const restore = tally("restore");
      const remove = tally("delete");
      const skip = tally("skip");
      const blocked = reached.flatMap((p) => p.actions.filter((a) => a.type === "blocked"));
      const anything = recreate + restore + remove > 0 || (records.length > 1 && blocked.length === 0);
      const when = (r: BuildRecord) => new Date(r.createdAt).toISOString().replace("T", " ").slice(0, 16) + " UTC";
      const label =
        records.length === 1
          ? `${selected ? "part of " : ""}change ${records[0].buildId}${records[0].tool ? ` (${records[0].tool})` : ""} from ${when(records[0])}`
          : `${records.length} changes, newest first, from ${when(records[records.length - 1])} to ${when(records[0])}`;

      const counts = [
        recreate ? `recreate ${recreate}` : "",
        restore ? `restore ${restore}` : "",
        remove ? `delete ${remove}` : "",
        skip ? `leave ${skip} as they are` : "",
        blocked.length ? `not do ${blocked.length} that cannot be undone now` : "",
      ].filter(Boolean).join(", ");
      // Nothing to agree to. Only a real call may mark what is left as it is
      // as dealt with, and what can be undone later is left open.
      if (!anything && blocked.length > 0) {
        return fail(`Nothing was changed, and ${label} can still be undone. ${blocked.flatMap((a) => a.lines).join(" ")}`, { error_kind: "permission" });
      }
      if (!anything && dry_run) {
        return ok(`Dry run: nothing would be undone. ${previews.flatMap((p) => p.actions.flatMap((a) => a.lines)).join(" ")}`, { executed: false });
      }
      if (anything) {
        const waits =
          waiting > 0 ? `It stops at change ${reached.at(-1)!.record.buildId}, which cannot be undone now, and ${waiting} older change(s) wait for that.` : "";
        const stepLines = [...reached.flatMap((p) => p.actions.flatMap((a) => a.lines)), ...(waits ? [waits] : [])];
        const steps = undoStepCount(reached);
        const gate = gateDestructive({
          tool: "undo_change",
          args: { changes: records.map((r) => r.buildId), guild: guildId, plan: planKey, only: selected ? [...selected].sort((a, b) => a - b) : null },
          dryRun: dry_run,
          confirmToken: confirm_token,
          previewSummary:
            `Would undo ${label}: ${counts}` +
            (records.length > 1 ? " (each change is checked again when its turn comes)" : "") +
            `.${waits ? ` ${waits}` : ""}`,
          // The person reads the steps themselves under this, so it says how
          // many there are rather than counting them by kind.
          dialogSummary:
            (records.length === 1
              ? `Undo the change made ${when(records[0])}`
              : `Undo ${records.length} changes, newest first, made from ${when(records[records.length - 1])} to ${when(records[0])}`) +
            `, in ${steps} step${steps === 1 ? "" : "s"}:`,
          note: "The preview lists every step; when you show it, show each line.",
          dialogLines: stepLines,
          previewDetails: reached.map((p) => ({
            change_id: p.record.buildId,
            ...(p.record.tool ? { by: p.record.tool } : {}),
            steps: p.actions.map((a) => ({ action: a.type, name: a.name, what: a.lines })),
          })),
          ttlMs: UNDO_TOKEN_TTL_MS,
        });
        if (gate) return gate;
      }

      // Run them newest first, each planned against the server as the ones
      // before it left it. Stop at the first change with a failed step: an
      // older change assumes the newer ones are undone.
      const outcome: Array<{ change_id: string; by?: string; results: Array<Record<string, unknown>> }> = [];
      const failures: string[] = [];
      let stoppedAt: string | null = null;
      let busy: string | null = null;
      // A restore under way goes on making things while this takes them away.
      let locked = false;
      let keeping: NodeJS.Timeout | undefined;
      try {
        locked = takeLock(guildId, "restore", RUN_STALE_MS);
        if (!locked) return fail("A restore or another undo of this server is running, so this call changed nothing. Wait for it to finish, then call undo_change again for a fresh preview.", { error_kind: "busy" });
        keeping = holdLock(guildId, "restore");
      } catch (err) {
        // Where no such lock can be kept, there is no restore either.
        if (!(err instanceof FolderTrouble)) throw err;
      }
      try {
        for (const listed of records) {
          if (!lockForUndo(guildId, listed.buildId)) {
            busy = listed.buildId;
            break;
          }
          let results;
          let record = listed;
          try {
            // Read again now that the lock is held: another run of this
            // same undo (a second copy of the server, or a retry after the
            // app gave up waiting) may have finished or moved it on since
            // this call first read it.
            const current = getRecord(guildId, listed.buildId) ?? listed;
            if (current.undoneAt) {
              outcome.push({ change_id: current.buildId, ...(current.tool ? { by: current.tool } : {}), results: [] });
              continue;
            }
            if ((current.undoRuns ?? 0) !== (listed.undoRuns ?? 0)) {
              live = await undoLive(rest, guildId, records);
            }
            record = current;
            const actions = planUndo(record, live).filter((a) => !selected || selected.has(a.entry));
            results = await executeUndo(rest, guildId, record, actions, live, writeRecord, (oldId, newId) =>
              saveAlias(guildId, oldId, newId)
            );
          } finally {
            unlockUndo(guildId, listed.buildId);
          }
          outcome.push({
            change_id: record.buildId,
            ...(record.tool ? { by: record.tool } : {}),
            results: results.map((r) => ({
              name: r.name,
              status: r.status,
              what: r.lines,
              ...(r.newId ? { new_id: r.newId } : {}),
            })),
          });
          const failed = results.filter((r) => r.status === "failed");
          if (failed.length > 0) {
            failures.push(...failed.map((f) => `${quoted(f.name)}: ${f.lines.join(" ")}`));
            stoppedAt = record.buildId;
            break;
          }
        }
      } finally {
        clearInterval(keeping);
        if (locked) freeLock(guildId, "restore");
        invalidateGuildCaches(guildId);
      }

      if (busy && outcome.length === 0) {
        return fail(
          `An undo of change ${busy} is already running, so this call changed nothing. ` +
            "Wait for it to finish, then check list_changes."
        );
      }
      if (busy) {
        failures.push(`An undo of change ${busy} is already running, so this call stopped before it.`);
        stoppedAt = busy;
      }
      const done = outcome.flatMap((o) => o.results).filter((r) => r.status === "done").length;
      const skipped = outcome.flatMap((o) => o.results).filter((r) => r.status === "skipped").length;
      const left = records.length - outcome.length + (stoppedAt && !busy ? 1 : 0);
      // Part of a change: say what is still recorded, rather than "nothing left".
      const after = selected && !stoppedAt ? getRecord(guildId, records[0].buildId) : undefined;
      const restLeft = after && !after.undoneAt ? after.entries.filter((e) => !isFinished(e)).length : 0;
      return ok(
        `Undid ${records.length === 1 ? `change ${records[0].buildId}` : `${outcome.length - (stoppedAt ? 1 : 0)} of ${records.length} changes`}: ` +
          `${done} step(s) done, ${skipped} left as they were` +
          (stoppedAt && !busy && records.length === 1
            ? `. ${failures.length} step(s) did not go through; the warnings say why. Call undo_change the same way again to finish.`
            : stoppedAt
              ? `. Stopped at change ${stoppedAt}${busy ? "" : " after a failed step"}; ${left} change(s) are left. Call undo_change the same way again to finish.`
              : restLeft > 0
                ? `. ${restLeft} other item(s) of change ${records[0].buildId} are not undone; undo_change with change_id ${records[0].buildId} undoes them.`
                : ". Nothing is left to undo."),
        { changes: outcome },
        failures
      );
    })
  );
}

// How many steps an undo takes: each thing it does, not each line it shows
// (a recreate is followed by lines on what cannot come back), and not what
// it leaves as it is.
export function undoStepCount(previews: ReadonlyArray<{ actions: ReadonlyArray<{ type: string }> }>): number {
  return previews.reduce((n, p) => n + p.actions.filter((a) => a.type !== "skip" && a.type !== "blocked").length, 0);
}

// The entries of a change that names in only point at: an item's id, its
// name (an emoji with or without its colons, a channel with or without #),
// or for a role given or taken, the role or the member. Entries already
// undone are left out, and a name that points at nothing left is refused
// with what the change still holds.
// A name as only compares it: leading colons, # and @ and trailing colons
// off, case ignored. Trimmed by walking in from each end, since a pattern
// for it backtracked over a long run of colons inside a name.
export function looseName(s: string): string {
  const t = s.trim();
  let start = 0;
  while (start < t.length && (t[start] === ":" || t[start] === "#" || t[start] === "@")) start++;
  let end = t.length;
  while (end > start && t[end - 1] === ":") end--;
  return t.slice(start, end).toLowerCase();
}

function pickEntries(record: BuildRecord, names: string[]): { ok: true; entries: Set<number> } | { ok: false; error: string } {
  const keys = (e: RecordEntry): string[] =>
    e.op === "member_role" ? [e.role, e.name, e.member, e.memberName] : e.op === "banned" ? [e.member, e.name] : [e.id, e.name];
  const open = record.entries
    .map((e, i) => ({ e, i }))
    .filter(({ e }) => !isFinished(e))
    .map(({ e, i }) => ({ e, i, loose: new Set(keys(e).filter((k) => k !== undefined).map((k) => looseName(String(k)))) }));
  const entries = new Set<number>();
  const unknown: string[] = [];
  for (const name of names) {
    const wanted = looseName(name);
    const hits = open.filter(({ loose }) => loose.has(wanted));
    if (hits.length === 0) unknown.push(name);
    for (const { i } of hits) entries.add(i);
  }
  if (unknown.length > 0) {
    const items = open.map(({ e }) => describeEntry(e));
    return {
      ok: false,
      error:
        `Nothing was undone: ${unknown.map((u) => quoted(u)).join(", ")} ${unknown.length === 1 ? "is" : "are"} not among the items of change ${record.buildId} left to undo. ` +
        (items.length > 0
          ? `It still holds: ${items.slice(0, 20).join("; ")}${items.length > 20 ? `; and ${items.length - 20} more` : ""}.`
          : "Everything in it has been undone already."),
    };
  }
  return { ok: true, entries };
}
