import { quoted } from "../discord/names.js";
import { Routes } from "discord-api-types/v10";
import type { REST } from "@discordjs/rest";
import type { GuildChannelLite } from "../discord/guildData.js";
import {
  ALL_PERMISSIONS,
  belowRole,
  communityNeedsAdministrator,
  compareRolesLowToHigh,
  computeGuildPermissions,
  permissionWords,
  settableInChannel,
  type RoleLite,
} from "../discord/preflight.js";
import { describeRateLimit } from "../discord/client.js";
import { onboardingRefusal } from "../discord/onboardingChannels.js";
import { isImageField } from "../discord/images.js";
import { emojiSlots, soundSlots, stickerSlots } from "../discord/limits.js";
import { entryChannelType, itemLabel, type BuildRecord, type ItemKind, type Overwrite, type RecordEntry } from "./records.js";
import { holdCandidates, stuckFrom, stuckWarning, syncedWith, withSyncedHeld, type OverwriteWrite } from "./categorySync.js";
import { permissionWriteOrder } from "./writeOrder.js";
import { KEPT_ITS_CATEGORYS, makeChannel } from "./makeChannel.js";
import { canonical, COMMUNITY_TYPES, EDITABLE_FLAGS, type CopiedAutomodRule } from "../backup/copy.js";
import { automodOf } from "../backup/read.js";
import { sameOnboarding, seenByAll } from "../backup/want.js";
import { applyRoleOrder, automodBody, isDocument, writeDocument, type Documents } from "../backup/write.js";

// Whether the bot can still change a role: strictly below its highest. A
// position alone (no id) is compared by position.
function roleBelowBot(role: { id: string; position: number }, top: number | { id: string; position: number }): boolean {
  return typeof top === "number" ? role.position < top : belowRole(role, top);
}

// Undoing a build, from its record. Planning is pure and conservative:
//
// - A changed setting goes back only if it still holds the value the build
//   set. If someone changed it since, it stays and the report says so.
// - A permission overwrite goes back per role or member, under the same
//   rule, so other changes made since on that channel are untouched.
// - Deleted items are recreated from their copies. They get new ids, so the
//   undo maps old ids to new ones for everything that pointed at them:
//   channel overwrites for a deleted role, a recreated category's channels,
//   server settings such as the system messages channel.
// - What the build created is deleted, last.
//
// Order: recreate roles, then categories, then channels; restore changed
// settings, newest change first; then delete created channels, categories,
// and roles. Each entry keeps its own outcome in the record, so running the
// undo again (after a rate limit, say) finishes only what is left.
//
// Putting a category's overwrites back one at a time would make Discord
// change every channel synced with it too, so those channels are held
// meanwhile (see categorySync.ts). A channel that followed the category
// when the change was made has an entry of its own and goes back by it; one
// that matches the category only now keeps what it has, and the preview
// says so.

// The line of an undo that says how many members lose a role.
export const HAVE_IT_NOW = /^\d+ member\(s\) have it now and lose it\.$/;

export interface UndoLive {
  channels: GuildChannelLite[];
  roles: RoleLite[];
  // Server settings that point at channels, by Discord field name.
  guildSettings: Record<string, string | null | undefined>;
  // The bot's highest role; roles not strictly below it cannot be edited
  // (preflight.ts belowRole). A number is a position alone (older records
  // of the shape, and tests).
  botTop?: number | { id: string; position: number };
  // Members per role, where known.
  roleMemberCounts?: Record<string, number>;
  // The server's own settings, for undoing a server settings change.
  guild?: Record<string, unknown>;
  // Roles of the members a change gave or took a role from; null for a
  // member who has left.
  memberRoles?: Record<string, string[] | null>;
  // The server's custom emoji, stickers, soundboard sounds, AutoMod rules,
  // and the settings that are one document each, all read only when a
  // change being undone has that kind in it.
  emojis?: Array<{ id: string; name: string; roles?: string[] }>;
  stickers?: Array<{ id: string; name: string; description?: string; tags?: string }>;
  sounds?: Array<{ id: string; name: string; volume?: number; emoji_id?: string | null; emoji_name?: string | null }>;
  automod?: CopiedAutomodRule[];
  documents?: Partial<Documents>;
  // Which of the people a change banned are banned now.
  banned?: ReadonlySet<string>;
  // Where items recreated by earlier undos live now: old id to new id. A
  // record made before the item was deleted and recreated still names the
  // old id, and must reach the item that stands in its place.
  aliases?: Record<string, string>;
  // The bot's own roles, so permission writes can be ordered to keep its
  // access to a channel while they go on (permissionWriteOrder).
  botRoles?: string[];
}


// Follows old ids to the item that stands in their place now.
export function resolveAlias(aliases: Record<string, string> | undefined, id: string): string {
  let current = id;
  for (let hops = 0; hops < 20 && aliases?.[current]; hops++) current = aliases[current];
  return current;
}

// Every id in a value forwarded, however deep it sits: a document or a rule
// names channels, roles, and emoji all through it.
function forwardIn(value: unknown, fwd: (id: string) => string): unknown {
  if (typeof value === "string") return fwd(value);
  if (Array.isArray(value)) return value.map((v) => forwardIn(v, fwd));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, forwardIn(v, fwd)]));
  }
  return value;
}

// Kinds whose fields name other items inside lists and objects.
const NAMES_OTHERS: ReadonlySet<ItemKind> = new Set<ItemKind>(["automod", "emoji", "onboarding", "welcome_screen", "rules_screening", "widget", "role_order"]);
const FIELDS_NAMING_OTHERS: ReadonlySet<string> = new Set(["available_tags", "default_reaction_emoji"]);

// The record's entries with every id they name forwarded through aliases.
// Deleted entries keep their own id: they are recreated from their copy.
function forwarded(record: BuildRecord, aliases: Record<string, string> | undefined): RecordEntry[] {
  if (!aliases || Object.keys(aliases).length === 0) return record.entries;
  const fwd = (id: string) => resolveAlias(aliases, id);
  return record.entries.map((e) => {
    if (e.op === "created") return { ...e, id: fwd(e.id) };
    if (e.op === "member_role") return { ...e, role: fwd(e.role) };
    if (e.op === "updated") {
      const deep = NAMES_OTHERS.has(e.kind);
      const fields = Object.fromEntries(
        Object.entries(e.fields).map(([k, v]) =>
          deep || FIELDS_NAMING_OTHERS.has(k)
            ? [k, { before: forwardIn(v.before, fwd), after: forwardIn(v.after, fwd) }]
            : k.endsWith("_id") || k === "parent_id"
            ? [k, { before: typeof v.before === "string" ? fwd(v.before) : v.before, after: typeof v.after === "string" ? fwd(v.after) : v.after }]
            : [k, v]
        )
      );
      const mapList = (list: Overwrite[]) => list.map((o) => (Number(o.type) === 0 ? { ...o, id: fwd(o.id) } : o));
      return {
        ...e,
        id: e.kind === "server" ? e.id : fwd(e.id),
        fields,
        ...(e.overwrites ? { overwrites: { before: mapList(e.overwrites.before), after: mapList(e.overwrites.after) } } : {}),
      };
    }
    return e;
  });
}

export type UndoAction =
  | { type: "recreate"; entry: number; kind: ItemKind; name: string; lines: string[] }
  | {
      type: "restore";
      entry: number;
      kind: ItemKind;
      id: string;
      name: string;
      lines: string[];
      fields: Record<string, unknown>;
      puts: Overwrite[];
      deletes: string[];
    }
  | { type: "delete"; entry: number; kind: ItemKind; id: string; name: string; lines: string[] }
  | { type: "member"; entry: number; name: string; member: string; role: string; add: boolean; lines: string[] }
  | { type: "unban"; entry: number; name: string; member: string; lines: string[] }
  | { type: "skip"; entry: number; name: string; lines: string[] }
  // Cannot be done as things are, and can be once the person has seen to
  // what its lines say: it is not marked undone.
  | { type: "blocked"; entry: number; name: string; lines: string[] };

const SETTING_NAMES: Record<string, string> = {
  system_channel_id: "system messages channel",
  afk_channel_id: "AFK channel",
  safety_alerts_channel_id: "safety alerts channel",
  rules_channel_id: "rules channel",
  public_updates_channel_id: "community updates channel",
};

function norm(v: unknown): unknown {
  if (v === undefined || v === "") return null;
  // Discord returns lists such as a server's features in no fixed order.
  if (Array.isArray(v) && v.every((x) => typeof x === "string")) return [...v].sort();
  return v;
}

// What Discord leaves out of a channel that has it, and what it means then.
const LEFT_OUT: Record<string, unknown> = {
  nsfw: false,
  rate_limit_per_user: 0,
  user_limit: 0,
  flags: 0,
  default_thread_rate_limit_per_user: 0,
  default_forum_layout: 0,
  video_quality_mode: 1,
};

function same(a: unknown, b: unknown, field?: string): boolean {
  const plain = (v: unknown) => {
    const n = norm(v);
    return field !== undefined && field in LEFT_OUT && n === LEFT_OUT[field] ? null : n;
  };
  return canonical(plain(a)) === canonical(plain(b));
}

const COMMUNITY = "COMMUNITY";
const hasCommunity = (features: unknown): boolean => Array.isArray(features) && features.includes(COMMUNITY);

function show(field: string, v: unknown): string {
  if (norm(v) === null) return field === "parent_id" ? "no category" : "none";
  if (field === "color" && typeof v === "number") return `#${v.toString(16).padStart(6, "0")}`;
  // A value such as a name or a topic was written by whoever set it. A list
  // is shown in the same fixed order it is compared in: the preview is what
  // a confirmation is tied to, and Discord returns a server's features in a
  // different order from one read to the next.
  return quoted(typeof v === "string" ? v : JSON.stringify(norm(v)), 60);
}

function permissionChange(from: unknown, to: unknown): string {
  const a = BigInt(String(from ?? "0"));
  const b = BigInt(String(to ?? "0"));
  const added = permissionWords(b & ~a);
  const removed = permissionWords(a & ~b);
  return [
    added.length ? `gives back ${added.join(", ")}` : "",
    removed.length ? `takes away ${removed.join(", ")}` : "",
  ].filter(Boolean).join("; ") || "no change";
}

function sameOverwrite(a: Overwrite | undefined, b: Overwrite | undefined): boolean {
  if (!a || !b) return a === b;
  return a.allow === b.allow && a.deny === b.deny && Number(a.type) === Number(b.type);
}

function label(kind: ItemKind, name: string, channelType?: number): string {
  return itemLabel(kind, name, channelType);
}

export const isFinished = (e: RecordEntry) => e.undo?.status === "done" || e.undo?.status === "skipped";

// Discord gives onboarding's questions new ids whenever it is written.
const alike = (kind: ItemKind, a: unknown, b: unknown): boolean =>
  kind === "onboarding" && a && b ? sameOnboarding(a as Documents["onboarding"], b as Documents["onboarding"]) : canonical(a) === canonical(b);

// How many of each a server can have, where that is known.
function roomFor(live: UndoLive): { channels: number; roles: number; emoji: number | null; sticker: number | null; sound: number | null } {
  const [tier, features] = [Number(live.guild?.premium_tier ?? 0), (live.guild?.features as string[] | undefined) ?? []];
  const known = live.guild?.premium_tier !== undefined;
  return {
    channels: 500,
    roles: 250,
    emoji: known ? emojiSlots(tier, features) : null,
    sticker: known ? stickerSlots(tier, features) : null,
    sound: known ? soundSlots(tier, features) : null,
  };
}

export function planUndo(record: BuildRecord, live: UndoLive): UndoAction[] {
  const channelById = new Map(live.channels.map((c) => [c.id, c]));
  const roleById = new Map(live.roles.map((r) => [r.id, r]));
  const recreateRoles: UndoAction[] = [];
  const recreateCategories: UndoAction[] = [];
  const recreateChannels: UndoAction[] = [];
  const restores: UndoAction[] = [];
  const deleteChannels: UndoAction[] = [];
  const deleteCategories: UndoAction[] = [];
  const deleteRoles: UndoAction[] = [];
  const recreateEmojis: UndoAction[] = [];
  const deleteEmojis: UndoAction[] = [];
  // Emoji, stickers, and sounds: what of each the server has now.
  const listOf = (kind: Listed): Array<{ id: string; name: string }> =>
    (kind === "emoji" ? live.emojis : kind === "sticker" ? live.stickers : kind === "sound" ? live.sounds : live.automod) ?? [];
  const entries = forwarded(record, live.aliases);
  const createdIds = new Set(
    entries.filter((e) => e.op === "created").map((e) => e.id)
  );
  // Roles this build deleted. Discord drops a deleted role's overwrites
  // everywhere, so one missing from a channel the build also changed went
  // with the role, not with a later edit, and comes back with it.
  const deletedRoleIds = new Set(
    entries.filter((e) => e.op === "deleted" && e.kind === "role").map((e) => e.id)
  );
  // Channels whose permissions this record puts back itself.
  const restoredHere = new Set(
    entries.flatMap((e) => (e.op === "updated" && e.kind === "channel" && e.overwrites ? [e.id] : []))
  );

  // A channel's type from the record, or from the server for older records.
  const tOf = (e: RecordEntry): number | undefined =>
    entryChannelType(e) ?? ("id" in e && e.kind !== "role" ? channelById.get(e.id)?.type : undefined);

  entries.forEach((e, i) => {
    if (isFinished(e)) return;
    // An item deleted and recreated since: this change's entry reaches the
    // one that stands in its place.
    const original = record.entries[i];
    const movedTo =
      (e.op === "created" || e.op === "updated") && e.kind !== "server" && "id" in original && original.id !== e.id
        ? e.id
        : undefined;
    const movedLine = movedTo
      ? [
          `It was deleted and recreated since${movedTo.startsWith("pending-") ? " (by an undo above)" : ` (now ${movedTo})`}, ` +
            "and this reaches the one that replaced it.",
        ]
      : [];

    if (e.op === "banned") {
      if (live.banned?.has(e.member)) {
        restores.push({ type: "unban", entry: i, name: e.name, member: e.member, lines: [`Lift the ban on ${quoted(e.name)}.`] });
      } else {
        restores.push({ type: "skip", entry: i, name: e.name, lines: [`${quoted(e.name)} is not banned any more.`] });
      }
      return;
    }

    if (e.op === "created" && isListed(e.kind)) {
      if (!listOf(e.kind).some((x) => x.id === e.id)) {
        restores.push({ type: "skip", entry: i, name: e.name, lines: [`${label(e.kind, e.name)} is already gone.`] });
        return;
      }
      deleteEmojis.push({ type: "delete", entry: i, kind: e.kind, id: e.id, name: e.name, lines: [`Delete ${label(e.kind, e.name)}, which this change created.`] });
      return;
    }

    if (e.op === "created") {
      const exists = e.kind === "role" ? roleById.has(e.id) : channelById.has(e.id);
      if (!exists) {
        restores.push({ type: "skip", entry: i, name: e.name, lines: [`${label(e.kind, e.name, tOf(e))} is already gone.`] });
        return;
      }
      const lines = [`Delete ${label(e.kind, e.name, tOf(e))}, which this change created.`, ...movedLine];
      if (e.kind === "channel" && (channelById.get(e.id) as { last_message_id?: string | null } | undefined)?.last_message_id) {
        lines.push("It has had messages since, and they are deleted with it.");
      }
      if (e.kind === "category") {
        const inside = live.channels.filter((c) => c.parent_id === e.id && !createdIds.has(c.id)).length;
        if (inside > 0) lines.push(`${inside} channel(s) this change did not create are inside and are left without a category.`);
      }
      if (e.kind === "role") {
        const n = live.roleMemberCounts?.[e.id];
        if (n) lines.push(`${n} member(s) have it now and lose it.`);
      }
      const target = e.kind === "channel" ? deleteChannels : e.kind === "category" ? deleteCategories : deleteRoles;
      target.push({ type: "delete", entry: i, kind: e.kind, id: e.id, name: e.name, lines });
      return;
    }

    if (e.op === "member_role") {
      const roles = live.memberRoles?.[e.member];
      const who = e.memberName || e.member;
      if (roles === undefined) {
        restores.push({ type: "skip", entry: i, name: e.name, lines: [`Whether ${quoted(who)} still has ${quoted(e.name)} could not be read.`] });
        return;
      }
      if (roles === null) {
        restores.push({ type: "skip", entry: i, name: e.name, lines: [`${quoted(who)} has left the server.`] });
        return;
      }
      const roleExists = roleById.has(e.role) || entries.some((x) => x.op === "deleted" && x.kind === "role" && x.id === e.role);
      if (!roleExists) {
        restores.push({ type: "skip", entry: i, name: e.name, lines: [`The role ${quoted(e.name)} no longer exists.`] });
        return;
      }
      const has = roles.includes(e.role);
      if (e.change === "added" && !has) {
        restores.push({ type: "skip", entry: i, name: e.name, lines: [`${quoted(who)} no longer has ${quoted(e.name)}.`] });
        return;
      }
      if (e.change === "removed" && has) {
        restores.push({ type: "skip", entry: i, name: e.name, lines: [`${quoted(who)} has ${quoted(e.name)} again already.`] });
        return;
      }
      restores.push({
        type: "member",
        entry: i,
        name: e.name,
        member: e.member,
        role: e.role,
        add: e.change === "removed",
        lines: [e.change === "added" ? `Take ${quoted(e.name)} back from ${quoted(who)}.` : `Give ${quoted(e.name)} back to ${quoted(who)}.`],
      });
      return;
    }

    if (e.op === "updated" && (isDocument(e.kind) || e.kind === "role_order")) {
      const [field, change] = Object.entries(e.fields)[0]!;
      const what = label(e.kind, e.name);
      let now: unknown;
      let { before, after } = change;
      if (e.kind === "role_order") {
        // Only the roles there were before, and are still: the ones this
        // change made are deleted by their own entries.
        const there = (list: unknown) => (list as string[]).filter((id) => roleById.has(id));
        const was = new Set(there(before));
        now = [...live.roles].sort(compareRolesLowToHigh).map((r) => r.id).filter((id) => was.has(id));
        after = there(after).filter((id) => was.has(id));
        before = there(before);
      } else now = live.documents?.[e.kind];
      if (now === undefined) {
        restores.push({ type: "skip", entry: i, name: e.name, lines: [`${cap(what)} could not be read, so it stays as it is.`] });
      } else if (alike(e.kind, before, now)) {
        restores.push({ type: "skip", entry: i, name: e.name, lines: [`${cap(what)} is already as it was.`] });
      } else if (!alike(e.kind, after, now)) {
        restores.push({ type: "skip", entry: i, name: e.name, lines: [`${cap(what)} was changed since, so it stays as it is.`] });
      } else {
        restores.push({ type: "restore", entry: i, kind: e.kind, id: e.id, name: e.name, lines: [`Put ${what} back as it was.`], fields: { [field]: before }, puts: [], deletes: [] });
      }
      return;
    }

    if (e.op === "updated") {
      const now = (
        e.kind === "server"
          ? live.guild
          : e.kind === "role"
            ? roleById.get(e.id)
            : isListed(e.kind)
              ? listOf(e.kind).find((x) => x.id === e.id)
              : channelById.get(e.id)
      ) as Record<string, unknown> | undefined;
      if (!now) {
        restores.push({ type: "skip", entry: i, name: e.name, lines: [`${label(e.kind, e.name, tOf(e))} no longer exists, so its changes cannot be undone.`] });
        return;
      }
      if (e.kind === "role" && live.botTop !== undefined && !roleBelowBot({ id: e.id, position: Number(now.position ?? 0) }, live.botTop)) {
        restores.push({ type: "skip", entry: i, name: e.name, lines: [`${label(e.kind, e.name, tOf(e))} is now at or above the bot's highest role, so the bot cannot change it back.`] });
        return;
      }
      const fields: Record<string, unknown> = {};
      const lines: string[] = [];
      for (const [field, { before, after }] of Object.entries(e.fields)) {
        // A server's features are Discord's own list, and move by
        // themselves; whether it is a Community server is the one a change
        // sets.
        if (e.kind === "server" && field === "features") {
          const [was, then, is] = [hasCommunity(before), hasCommunity(after), hasCommunity(now[field])];
          // Already back, or switched by somebody else since.
          if (was === is || then !== is) continue;
          if (live.botRoles && computeGuildPermissions(live.botRoles, String(e.id), live.roles) !== ALL_PERMISSIONS) {
            // What goes with it (its channels, the media filter) cannot
            // change without it either.
            restores.push({
              type: "blocked",
              entry: i,
              name: e.name,
              lines: [
                `The server's settings stay as they are, with Community ${is ? "on" : "off"}: ${communityNeedsAdministrator(was)} ` +
                  `Turn it ${was ? "on" : "off"} in Server Settings, or make the bot an administrator, then undo this again.`,
              ],
            });
            return;
          }
          const features = (now[field] as string[]).filter((f) => f !== COMMUNITY);
          fields[field] = was ? [...features, COMMUNITY] : features;
          lines.push(`Community: ${is ? "on" : "off"} back to ${was ? "on" : "off"}.`);
          continue;
        }
        if (same(now[field], after, field)) {
          if (!same(before, after, field)) {
            fields[field] = before;
            if (isImageField(e.kind, field) && typeof before === "string" && !before.startsWith("data:")) {
              // Saved before 2.0, or unreadable when the change was made.
              delete fields[field];
              lines.push(`${field}: the earlier image was not saved when it was changed, so it cannot be put back.`);
              continue;
            }
            lines.push(
              field === "permissions"
                ? `Permissions: ${permissionChange(now[field], before)}.`
                : isImageField(e.kind, field)
                  ? before === null
                    ? `${field}: removed again.`
                    : `${field}: the earlier image is put back.`
                  : `${field}: ${show(field, now[field])} back to ${show(field, before)}.`
            );
          }
        } else if (!same(now[field], before, field)) {
          lines.push(`${field} stays ${show(field, now[field])}: it was changed since.`);
        }
      }
      const puts: Overwrite[] = [];
      const deletes: string[] = [];
      if (e.overwrites) {
        const liveList = ((now.permission_overwrites as Overwrite[] | undefined) ?? []);
        const targets = new Set([...e.overwrites.before, ...e.overwrites.after].map((o) => o.id));
        let changedSince = 0;
        for (const t of targets) {
          const b = e.overwrites.before.find((o) => o.id === t);
          const a = e.overwrites.after.find((o) => o.id === t);
          const found = liveList.find((o) => o.id === t);
          // Gone with a role this build deleted: what the build left there
          // still counts as current, and it has to be put back even if the
          // build never changed it.
          const wentWithRole = !found && deletedRoleIds.has(t);
          const n = wentWithRole ? a : found;
          if (sameOverwrite(n, a)) {
            if (sameOverwrite(a, b) && !wentWithRole) continue;
            if (b) puts.push(b);
            else if (n && !wentWithRole) deletes.push(t);
          } else if (!sameOverwrite(n, b)) {
            changedSince += 1;
          }
        }
        if (puts.length || deletes.length) {
          lines.push(`Permissions: ${puts.length + deletes.length} role or member setting(s) put back as they were.`);
        }
        if (changedSince > 0) {
          lines.push(`${changedSince} permission setting(s) were changed since and stay as they are.`);
        }
        if (e.kind === "category" && (puts.length || deletes.length)) {
          // Named in one order whichever order Discord listed them in: a
          // confirmation is tied to these words.
          const bystanders = syncedWith(e.id, live.channels)
            .filter((c) => !restoredHere.has(c.id))
            .sort((x, y) => (x.id < y.id ? -1 : 1));
          if (bystanders.length > 0) {
            lines.push(
              "Channels that match its permissions now but were not part of this change keep their own: " +
                `${bystanders.map((c) => label("channel", c.name ?? c.id, c.type)).join(", ")}.`
            );
          }
        }
      }
      if (Object.keys(fields).length === 0 && puts.length === 0 && deletes.length === 0) {
        restores.push({
          type: "skip",
          entry: i,
          name: e.name,
          lines: lines.length ? lines : [e.kind === "server" ? "The server settings are already as they were." : `${label(e.kind, e.name, tOf(e))} is already as it was.`],
        });
        return;
      }
      restores.push({
        type: "restore",
        entry: i,
        kind: e.kind,
        id: e.id,
        name: e.name,
        lines: [`Restore ${label(e.kind, e.name, tOf(e))}.`, ...movedLine, ...lines],
        fields,
        puts,
        deletes,
      });
      return;
    }

    // Deleted: recreate, unless something by that name is back already.
    // An item this undo already recreated, in a run that then failed on the
    // follow-up work (giving the role back, its overwrites, moving channels
    // into a category), is not such a clash: the rest still has to happen.
    const resumeId = e.undo?.status === "failed" ? e.undo.newId : undefined;
    if (e.kind === "automod") {
      const there = listOf("automod").find((x) => x.id === resumeId) ?? listOf("automod").find((x) => x.name === e.name);
      recreateEmojis.push(
        there
          ? { type: "skip", entry: i, name: e.name, lines: [`${cap(label("automod", e.name))} exists again, so it is not made again.`] }
          : { type: "recreate", entry: i, kind: "automod", name: e.name, lines: [`Make ${label("automod", e.name)} again.`, ...(e.notes ?? [])] }
      );
      return;
    }
    if (e.kind === "emoji" || e.kind === "sticker" || e.kind === "sound") {
      const what = e.kind === "emoji" ? "picture" : e.kind === "sticker" ? "image" : "sound file";
      if (resumeId && listOf(e.kind).some((x) => x.id === resumeId)) {
        recreateEmojis.push({ type: "skip", entry: i, name: e.name, lines: [`${label(e.kind, e.name)} was recreated by an earlier run (${resumeId}).`] });
        return;
      }
      if (!(e.kind === "emoji" ? e.image : e.file)) {
        recreateEmojis.push({ type: "skip", entry: i, name: e.name, lines: [`The ${what} of ${label(e.kind, e.name)} could not be saved when it was deleted, so it cannot be recreated.`] });
        return;
      }
      const clash = listOf(e.kind).find((x) => x.name.toLowerCase() === e.name.toLowerCase());
      if (clash) {
        recreateEmojis.push({
          type: "skip",
          entry: i,
          name: e.name,
          lines: [
            `${e.kind === "emoji" ? `An emoji named :${e.name}:` : `A ${e.kind} named ${quoted(e.name)}`} exists again ` +
              `(${clash.id.startsWith("pending-") ? "recreated by an undo above" : clash.id}), so it is not recreated.`,
          ],
        });
        return;
      }
      recreateEmojis.push({
        type: "recreate",
        entry: i,
        kind: e.kind,
        name: e.name,
        lines: [
          `Recreate ${label(e.kind, e.name)} from its saved ${what}.`,
          e.kind === "sound"
            ? "It gets a new id."
            : "It gets a new id, so messages that used the old one still show it as missing.",
          ...(e.notes ?? []),
        ],
      });
      return;
    }
    if (e.kind === "role") {
      if (resumeId && roleById.has(resumeId)) {
        recreateRoles.push({
          type: "recreate",
          entry: i,
          kind: "role",
          name: e.name,
          lines: [`Finish restoring the role ${quoted(e.name)}, recreated by an earlier run that stopped partway: its members and channel settings.`],
        });
        return;
      }
      const clash = live.roles.find((r) => (r.name ?? "").toLowerCase() === e.name.toLowerCase());
      if (clash) {
        recreateRoles.push({ type: "skip", entry: i, name: e.name, lines: [`A role named ${quoted(e.name)} exists again (${clash.id.startsWith("pending-") ? "recreated by an undo above" : clash.id}), so it is not recreated.`] });
        return;
      }
      const lines = [`Recreate the role ${quoted(e.name)} with its permissions and look.`];
      if (e.members && e.members.length > 0) lines.push(`Give it back to ${e.members.length} member(s) who had it.`);
      if (e.members === null) lines.push("Who had it was not recorded, so nobody gets it back automatically.");
      if (e.overwrites.length > 0) lines.push(`Restore its permission settings in ${e.overwrites.length} channel(s).`);
      lines.push("It gets a new id.", ...(e.notes ?? []));
      recreateRoles.push({ type: "recreate", entry: i, kind: "role", name: e.name, lines });
      return;
    }
    const snapshotType = Number(e.snapshot.type ?? 0);
    if (resumeId && channelById.has(resumeId)) {
      (e.kind === "category" ? recreateCategories : recreateChannels).push({
        type: "recreate",
        entry: i,
        kind: e.kind,
        name: e.name,
        lines: [`Finish restoring ${label(e.kind, e.name, tOf(e))}, recreated by an earlier run that stopped partway.`],
      });
      return;
    }
    // Something else may have made it again since, a restore for one, and its
    // category with it: both are looked for where they are now.
    const again = resolveAlias(live.aliases, e.id);
    const parent = typeof e.snapshot.parent_id === "string" ? resolveAlias(live.aliases, e.snapshot.parent_id) : null;
    const clash =
      (again === e.id ? undefined : channelById.get(again)) ??
      live.channels.find((c) => c.type === snapshotType && (c.name ?? "") === e.name && (c.parent_id ?? null) === parent);
    if (clash) {
      (e.kind === "category" ? recreateCategories : recreateChannels).push({
        type: "skip",
        entry: i,
        name: e.name,
        lines: [`${label(e.kind, e.name, tOf(e))} exists again (${clash.id.startsWith("pending-") ? "recreated by an undo above" : clash.id}), so it is not recreated.`],
      });
      return;
    }
    const lines = [`Recreate ${label(e.kind, e.name, tOf(e))} with its settings and permissions.`];
    if (e.kind === "category" && e.children?.length) {
      lines.push(`Put back the ${e.children.length} channel(s) that were in it, where they are still without a category.`);
    }
    for (const s of e.settings ?? []) {
      lines.push(`Point the server's ${SETTING_NAMES[s] ?? s} back at it, if nothing else has been chosen since.`);
    }
    lines.push("It gets a new id.", ...(e.notes ?? []));
    (e.kind === "category" ? recreateCategories : recreateChannels).push({
      type: "recreate",
      entry: i,
      kind: e.kind,
      name: e.name,
      lines,
    });
  });

  // Announcement, stage, and media channels need a Community server, so where
  // this turns it back on, they come after that.
  const turnsOn = restores.filter((a) => a.type === "restore" && a.kind === "server" && Array.isArray(a.fields.features) && hasCommunity(a.fields.features) && !hasCommunity(live.guild?.features));
  const newestFirst = [...restores].reverse();
  // Together with the settings Discord asks of such a server, which came
  // off after it and go back before.
  const serverFirst = turnsOn.length > 0 ? newestFirst.filter((a) => a.type === "restore" && a.kind === "server") : [];
  const needsIt = (a: UndoAction) => {
    const e = record.entries[a.entry];
    return turnsOn.length > 0 && e?.op === "deleted" && e.kind === "channel" && COMMUNITY_TYPES.has(Number(e.snapshot.type));
  };
  // What a full server has to lose first for what comes back to fit.
  const room = roomFor(live);
  const makes = (list: UndoAction[], kind?: ItemKind) => list.filter((a) => a.type === "recreate" && (!kind || a.kind === kind)).length;
  const full = (have: number, more: number, most: number | null) => most !== null && more > 0 && have + more > most;
  const rolesFirst = full(live.roles.length, makes(recreateRoles), room.roles);
  const channelsFirst = full(live.channels.length, makes(recreateCategories) + makes(recreateChannels), room.channels);
  const moves = (animated: boolean) => {
    const back = recreateEmojis.filter((a) => {
      const e = record.entries[a.entry];
      return a.type === "recreate" && e?.op === "deleted" && e.kind === "emoji" && Boolean(e.animated) === animated;
    }).length;
    return full((live.emojis ?? []).filter((x) => Boolean((x as { animated?: boolean }).animated) === animated).length, back, room.emoji);
  };
  const emojisFirst =
    moves(false) || moves(true) || full((live.stickers ?? []).length, makes(recreateEmojis, "sticker"), room.sticker) || full((live.sounds ?? []).length, makes(recreateEmojis, "sound"), room.sound);
  return [
    ...(rolesFirst ? deleteRoles : []),
    ...recreateRoles,
    ...(channelsFirst ? [...deleteChannels, ...deleteCategories] : []),
    ...recreateCategories,
    ...recreateChannels.filter((a) => !needsIt(a)),
    ...serverFirst,
    ...recreateChannels.filter(needsIt),
    ...(emojisFirst ? deleteEmojis : []),
    ...recreateEmojis,
    ...newestFirst.filter((a) => !serverFirst.includes(a)),
    ...(emojisFirst ? [] : deleteEmojis),
    ...(channelsFirst ? [] : [...deleteChannels, ...deleteCategories]),
    ...(rolesFirst ? [] : deleteRoles),
  ];
}

const LISTED_ROUTES: Record<Listed, (guildId: string, id: string) => `/${string}`> = {
  emoji: Routes.guildEmoji,
  sticker: Routes.guildSticker,
  sound: Routes.guildSoundboardSound,
  automod: Routes.guildAutoModerationRule,
};

export interface UndoResult {
  entry: number;
  name: string;
  status: "done" | "skipped" | "failed";
  lines: string[];
  newId?: string;
}

// Fields copied when a channel is recreated. The rest of a channel object
// (ids, last message, timestamps) belongs to the old channel.
const CHANNEL_FIELDS = [
  "name",
  "type",
  "topic",
  "nsfw",
  "rate_limit_per_user",
  "bitrate",
  "user_limit",
  "rtc_region",
  "video_quality_mode",
  "default_auto_archive_duration",
  "default_reaction_emoji",
  "default_sort_order",
  "default_forum_layout",
  "default_thread_rate_limit_per_user",
  "position",
];

// The kinds a server has a plain list of.
type Listed = "emoji" | "sticker" | "sound" | "automod";
const isListed = (kind: ItemKind): kind is Listed => kind === "emoji" || kind === "sticker" || kind === "sound" || kind === "automod";

function cap(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}

export async function executeUndo(
  rest: REST,
  guildId: string,
  record: BuildRecord,
  actions: UndoAction[],
  live: UndoLive,
  // Called after every action, to save progress.
  onProgress: (record: BuildRecord) => void,
  // Called when an item is recreated under a new id, so records made
  // before can still find it.
  onAlias?: (oldId: string, newId: string) => void
): Promise<UndoResult[]> {
  const reason = `discord-mcp undo ${record.buildId}`;
  const results: UndoResult[] = [];
  // Old id to new id: items recreated by any earlier undo, by an earlier run
  // of this one, and by this run as it goes.
  const aliasMap: Record<string, string> = { ...(live.aliases ?? {}) };
  for (const e of record.entries) {
    if (e.op === "deleted" && e.undo?.newId) aliasMap[e.id] = e.undo.newId;
  }
  const setAlias = (oldId: string, newId: string) => {
    aliasMap[oldId] = newId;
    live.aliases = { ...(live.aliases ?? {}), [oldId]: newId };
    onAlias?.(oldId, newId);
  };
  const mapId = (id: string) => resolveAlias(aliasMap, id);
  const existingRoles = new Set(live.roles.map((r) => r.id));
  const existingChannels = new Map(live.channels.map((c) => [c.id, c]));
  // The view of the server kept current with every write, so the next
  // change in a multi-change undo is planned against what is really there
  // without reading the channel list again (Discord allows 10 a minute).
  const putChannel = (c: GuildChannelLite) => {
    const merged = { ...(existingChannels.get(c.id) ?? {}), ...c } as GuildChannelLite;
    existingChannels.set(c.id, merged);
    live.channels = [...live.channels.filter((x) => x.id !== c.id), merged];
  };
  const dropChannel = (id: string) => {
    existingChannels.delete(id);
    live.channels = live.channels.filter((x) => x.id !== id);
  };
  const putRole = (r: RoleLite) => {
    existingRoles.add(r.id);
    const prior = live.roles.find((x) => x.id === r.id);
    live.roles = [...live.roles.filter((x) => x.id !== r.id), { ...(prior ?? {}), ...r } as RoleLite];
  };
  const dropRole = (id: string) => {
    existingRoles.delete(id);
    live.roles = live.roles.filter((x) => x.id !== id);
  };
  const setOverwrite = (channelId: string, target: string, o: Overwrite | null) => {
    const c = existingChannels.get(channelId);
    if (!c) return;
    const list = (c.permission_overwrites ?? []).filter((x) => x.id !== target);
    putChannel({ ...c, permission_overwrites: o ? [...list, o] : list });
  };
  const setMemberRole = (member: string, role: string, has: boolean) => {
    const roles = live.memberRoles?.[member];
    if (!live.memberRoles || !roles) return;
    live.memberRoles[member] = has ? [...new Set([...roles, role])] : roles.filter((r) => r !== role);
  };
  // Whose overwrites in which channel a restore puts back: a recreated
  // role's overwrite there comes from the restore, which has the earlier
  // state. A role deleted before the channel was changed is not in it.
  const restoredOverwrites = new Set(
    record.entries.flatMap((e) =>
      e.op === "updated" && e.overwrites && !isFinished(e)
        ? [...e.overwrites.before, ...e.overwrites.after].map((o) => `${mapId(e.id)}:${mapId(o.id)}`)
        : []
    )
  );
  // Right above the ones a role was above, those that are there.
  const placeRole = async (id: string, below: readonly string[]) => {
    const under = new Set(below.map(mapId));
    const order = [...live.roles].filter((r) => r.id !== guildId && r.id !== id).sort(compareRolesLowToHigh).map((r) => r.id);
    const at = order.reduce((last, x, i) => (under.has(x) ? i + 1 : last), 0);
    const put = await applyRoleOrder(rest, guildId, live.roles, live.botRoles ?? [], [...order.slice(0, at), id, ...order.slice(at)], reason);
    if (put?.roles) live.roles = put.roles;
  };
  // Whether a channel something names is still there. An administrator sees
  // every channel; for any other bot one that is not in the list may be out
  // of its sight.
  const looked = new Map<string, Promise<boolean>>();
  const channelThere = (id: string): Promise<boolean> => {
    if (existingChannels.has(id)) return Promise.resolve(true);
    if (!live.botRoles || computeGuildPermissions(live.botRoles, guildId, live.roles) === ALL_PERMISSIONS) return Promise.resolve(false);
    const asked = looked.get(id) ?? rest.get(Routes.channel(id)).then(() => true, (err: { status?: number }) => err.status !== 404);
    looked.set(id, asked);
    return asked;
  };
  const emojiThere = (id: string) => {
    const inGuild = live.guild?.emojis as Array<{ id: string }> | undefined;
    if (!live.emojis && !inGuild) return true;
    return [...(live.emojis ?? []), ...(inGuild ?? [])].some((x) => x.id === id);
  };
  // What a setting named may be gone by now, and Discord refuses the whole
  // change over one id it does not know.
  const withoutGone = async (kind: ItemKind, value: Record<string, unknown>): Promise<{ value: Record<string, unknown>; gone: string[] }> => {
    let n = 0;
    const v = structuredClone(value);
    const channelsOf = async (list: unknown) => {
      const kept: string[] = [];
      for (const id of (list as string[] | undefined) ?? []) if (await channelThere(id)) kept.push(id);
      n += ((list as string[] | undefined) ?? []).length - kept.length;
      return kept;
    };
    const rolesOf = (list: unknown) => {
      const kept = ((list as string[] | undefined) ?? []).filter((id) => existingRoles.has(id));
      n += ((list as string[] | undefined) ?? []).length - kept.length;
      return kept;
    };
    const emojiOf = (o: Record<string, unknown>) => {
      if (typeof o.emoji_id !== "string" || emojiThere(o.emoji_id)) return;
      Object.assign(o, { emoji_id: null, emoji_name: null });
      n += 1;
    };
    if (kind === "automod") {
      if (v.exempt_channels) v.exempt_channels = await channelsOf(v.exempt_channels);
      if (v.exempt_roles) v.exempt_roles = rolesOf(v.exempt_roles);
      if (Array.isArray(v.actions)) {
        const kept = [];
        for (const a of v.actions as Array<{ metadata?: { channel_id?: string } }>) {
          if (typeof a.metadata?.channel_id !== "string" || (await channelThere(a.metadata.channel_id))) kept.push(a);
          else n += 1;
        }
        // A rule that did nothing else would do nothing at all.
        if (kept.length > 0) v.actions = kept;
        else delete v.actions;
      }
    } else if (kind === "emoji" && Array.isArray(v.roles) && v.roles.length > 0) {
      v.roles = rolesOf(v.roles);
      // Limited to nobody means open to everyone.
      if ((v.roles as string[]).length === 0) delete v.roles;
    } else if (kind === "sound") emojiOf(v);
    else if (kind === "widget") {
      if (typeof v.channel_id === "string" && !(await channelThere(v.channel_id))) {
        v.channel_id = null;
        n += 1;
      }
    } else if (kind === "welcome_screen") {
      const kept = [];
      for (const c of (v.welcome_channels as Array<Record<string, unknown>> | undefined) ?? []) {
        if (await channelThere(String(c.channel_id))) {
          emojiOf(c);
          kept.push(c);
        } else n += 1;
      }
      v.welcome_channels = kept;
    } else if (kind === "onboarding") {
      // One that not everyone sees is no default channel to Discord.
      const base = BigInt(live.roles.find((r) => r.id === guildId)?.permissions ?? 0);
      const open = ((v.default_channel_ids as string[] | undefined) ?? []).filter((id) => {
        const list = existingChannels.get(id)?.permission_overwrites;
        return list !== undefined && seenByAll(guildId, base, list);
      });
      n += ((v.default_channel_ids as string[] | undefined) ?? []).length - open.length;
      v.default_channel_ids = open;
      const prompts = [];
      for (const p of (v.prompts as Array<{ options: Array<Record<string, unknown>> }> | undefined) ?? []) {
        const options = [];
        for (const o of p.options) {
          Object.assign(o, { role_ids: rolesOf(o.role_ids), channel_ids: await channelsOf(o.channel_ids) });
          emojiOf(o);
          if ((o.role_ids as string[]).length + (o.channel_ids as string[]).length > 0) options.push(o);
        }
        if (options.length > 0) prompts.push({ ...p, options });
      }
      v.prompts = prompts;
    } else if (kind === "channel") {
      for (const t of Array.isArray(v.available_tags) ? (v.available_tags as Array<Record<string, unknown>>) : []) emojiOf(t);
      const r = v.default_reaction_emoji as Record<string, unknown> | null | undefined;
      if (r && typeof r.emoji_id === "string" && !emojiThere(r.emoji_id)) {
        v.default_reaction_emoji = null;
        n += 1;
      }
    }
    return { value: v, gone: n > 0 ? [`${n} thing(s) it named are gone${kind === "onboarding" ? ", or not open to everyone," : ""} and are left out.`] : [] };
  };
  // Writes overwrites on a channel; on a category, with the channels synced
  // with it held, so they do not change along with it.
  const onChannel = async (channelId: string, write: () => Promise<void>, planned: OverwriteWrite[] = []): Promise<string[]> => {
    if (existingChannels.get(channelId)?.type !== 4) {
      await write();
      return [];
    }
    const { stuck } = await withSyncedHeld(
      rest,
      channelId,
      existingChannels.values(),
      holdCandidates(guildId, record.botUserId, live.roles),
      write,
      planned
    );
    return stuckWarning(stuck);
  };
  // After a failed step: what to say about holds it could not let go.
  const stuckNote = (err: unknown): string => {
    const lines = stuckWarning(stuckFrom(err));
    return lines.length ? ` ${lines.join(" ")}` : "";
  };

  // The id a failed earlier run recreated this item under, when that item
  // is still there.
  const resumeTarget = (e: RecordEntry, exists: (id: string) => boolean): string | undefined => {
    const id = e.undo?.status === "failed" ? e.undo.newId : undefined;
    return id && exists(id) ? id : undefined;
  };
  // Remembers what a recreate made as soon as it exists.
  const markCreated = (entry: number, newId: string) => {
    record.entries[entry].undo = { status: "failed", note: "Recreated; the rest was not finished.", newId };
    onProgress(record);
  };

  const finish = (entry: number, status: UndoResult["status"], name: string, lines: string[], newId?: string) => {
    const e = record.entries[entry];
    e.undo = { status, ...(lines.length ? { note: lines.join(" ") } : {}), ...(newId ? { newId } : {}) };
    results.push({ entry, name, status, lines, ...(newId ? { newId } : {}) });
    onProgress(record);
  };

  for (const action of actions) {
    if (action.type === "skip") {
      finish(action.entry, "skipped", action.name, action.lines);
      continue;
    }
    if (action.type === "blocked") {
      finish(action.entry, "failed", action.name, action.lines);
      continue;
    }
    const e = record.entries[action.entry];
    // Why a channel's name or topic has to wait, when it does.
    let held: unknown;
    let waits: string | undefined;
    try {
      if (action.type === "recreate" && e.op === "deleted" && e.kind === "role") {
        const s = e.snapshot;
        const resumed = resumeTarget(e, (id) => existingRoles.has(id));
        // A bot can give a role only what it has itself.
        const may = live.botRoles ? computeGuildPermissions(live.botRoles, guildId, live.roles) : ALL_PERMISSIONS;
        const beyond = BigInt(String(s.permissions ?? "0")) & ~may & ALL_PERMISSIONS;
        const created = resumed
          ? (live.roles.find((r) => r.id === resumed) as RoleLite)
          : ((await rest.post(Routes.guildRoles(guildId), {
              body: {
                name: s.name ?? e.name,
                permissions: (BigInt(String(s.permissions ?? "0")) & ~beyond).toString(),
                color: Number(s.color ?? 0),
                hoist: Boolean(s.hoist),
                mentionable: Boolean(s.mentionable),
                ...(s.unicode_emoji ? { unicode_emoji: s.unicode_emoji } : {}),
              },
              reason,
            })) as RoleLite);
        setAlias(e.id, created.id);
        putRole(created);
        // Saved before the follow-up work: if that fails, the next run
        // finds the role it made and carries on, instead of seeing a role
        // by that name and leaving the rest undone.
        markCreated(action.entry, created.id);
        const notes: string[] = [];
        if (!resumed && beyond !== 0n) notes.push(`Without ${permissionWords(beyond).join(", ")}, which the bot does not have itself.`);
        if (!resumed) {
          try {
            if (e.below) {
              await placeRole(created.id, e.below);
            } else {
              await rest.patch(Routes.guildRoles(guildId), {
                body: [{ id: created.id, position: Number(s.position ?? 1) }],
                reason,
              });
            }
          } catch {
            notes.push("It could not be moved back to its old place in the role list (the bot's own role must sit above it).");
          }
        }
        let given = 0;
        let gone = 0;
        for (const member of e.members ?? []) {
          try {
            await rest.put(Routes.guildMemberRole(guildId, member, created.id), { reason });
            setMemberRole(member, created.id, true);
            given += 1;
          } catch (err) {
            if ((err as { code?: number }).code === 10007) gone += 1;
            else throw err;
          }
        }
        if (given) notes.push(`Given back to ${given} member(s).`);
        if (gone) notes.push(`${gone} member(s) who had it have left the server.`);
        let restored = 0;
        for (const o of e.overwrites) {
          const at = mapId(o.channel_id);
          if (!existingChannels.has(at) || restoredOverwrites.has(`${at}:${e.id}`) || restoredOverwrites.has(`${at}:${created.id}`)) continue;
          notes.push(
            ...(await onChannel(at, async () => {
              await rest.put(Routes.channelPermission(at, created.id), {
                body: { type: 0, allow: o.allow, deny: o.deny },
                reason,
              });
            }))
          );
          setOverwrite(at, created.id, { id: created.id, type: 0, allow: o.allow, deny: o.deny });
          restored += 1;
        }
        if (restored) notes.push(`Its permission settings in ${restored} channel(s) are back.`);
        finish(action.entry, "done", e.name, [`${resumed ? "Finished restoring" : "Recreated"} the role ${quoted(e.name)} (${created.id}).`, ...notes], created.id);
      } else if (action.type === "recreate" && e.op === "deleted" && e.kind === "emoji") {
        // Roles it was limited to, where they (or what replaced them) exist.
        const roles = e.roles.map(mapId).filter((id) => existingRoles.has(id));
        const created = (await rest.post(Routes.guildEmojis(guildId), {
          body: { name: e.name, image: e.image, ...(roles.length > 0 ? { roles } : {}) },
          reason,
        })) as { id: string; name?: string };
        setAlias(e.id, created.id);
        live.emojis = [...(live.emojis ?? []), { id: created.id, name: created.name ?? e.name }];
        const lost = e.roles.length - roles.length;
        finish(
          action.entry,
          "done",
          e.name,
          [
            `Recreated ${label("emoji", e.name)} (${created.id}).`,
            ...(lost > 0 ? [`${lost} of the roles it was limited to no longer exist, so it is not limited to them.`] : []),
          ],
          created.id
        );
      } else if (action.type === "recreate" && e.op === "deleted" && e.kind === "sticker") {
        const [head, b64] = (e.file as string).split(",");
        const contentType = head.slice(5).split(";")[0];
        const created = (await rest.post(Routes.guildStickers(guildId), {
          appendToFormData: true,
          body: { name: e.name, description: e.description, tags: e.tags },
          files: [{ key: "file", name: `sticker.${contentType === "image/gif" ? "gif" : "png"}`, contentType, data: Buffer.from(b64, "base64") }],
          reason,
        })) as { id: string; name?: string };
        setAlias(e.id, created.id);
        live.stickers = [...(live.stickers ?? []), { id: created.id, name: created.name ?? e.name }];
        finish(action.entry, "done", e.name, [`Recreated ${label("sticker", e.name)} (${created.id}).`], created.id);
      } else if (action.type === "recreate" && e.op === "deleted" && e.kind === "sound") {
        const created = (await rest.post(Routes.guildSoundboardSounds(guildId), {
          body: {
            name: e.name,
            sound: e.file,
            ...(e.volume !== null ? { volume: e.volume } : {}),
            ...(e.emojiId ? { emoji_id: e.emojiId } : e.emojiName ? { emoji_name: e.emojiName } : {}),
          },
          reason,
        })) as { sound_id: string; name?: string };
        setAlias(e.id, created.sound_id);
        live.sounds = [...(live.sounds ?? []), { id: created.sound_id, name: created.name ?? e.name }];
        finish(action.entry, "done", e.name, [`Recreated ${label("sound", e.name)} (${created.sound_id}).`], created.sound_id);
      } else if (action.type === "recreate" && e.op === "deleted" && e.kind === "automod") {
        const { value, gone } = await withoutGone("automod", forwardIn(e.snapshot, mapId) as Record<string, unknown>);
        const rule = value as unknown as CopiedAutomodRule;
        const made = automodOf((await rest.post(Routes.guildAutoModerationRules(guildId), { body: automodBody(rule, true), reason })) as Record<string, unknown>);
        setAlias(e.id, made.id);
        live.automod = [...(live.automod ?? []), { ...rule, id: made.id }];
        finish(action.entry, "done", e.name, [`Made ${label("automod", e.name)} again (${made.id}).`, ...gone], made.id);
      } else if (action.type === "recreate" && e.op === "deleted" && (e.kind === "channel" || e.kind === "category")) {
        const s = e.snapshot;
        const body: Record<string, unknown> = {};
        for (const k of CHANNEL_FIELDS) if (s[k] !== undefined && s[k] !== null) body[k] = s[k];
        if (Array.isArray(s.available_tags)) {
          body.available_tags = (s.available_tags as Array<Record<string, unknown>>).map(
            ({ name, moderated, emoji_id, emoji_name }) => ({ name, moderated, emoji_id: typeof emoji_id === "string" ? mapId(emoji_id) : emoji_id, emoji_name })
          );
        }
        // Whether posts need a tag, and the like. Discord's own marks in the
        // same number are not for sending.
        const flags = Number(s.flags ?? 0) & EDITABLE_FLAGS;
        if (flags !== 0) body.flags = flags;
        const notes: string[] = [];
        const parent = s.parent_id as string | null | undefined;
        if (parent) {
          const mapped = mapId(parent);
          if (existingChannels.has(mapped)) body.parent_id = mapped;
          else notes.push("Its category no longer exists, so it is recreated without one.");
        }
        // A role deleted before the channel was took its settings there along;
        // they are kept with the role.
        const wentBefore = record.entries.slice(0, action.entry).flatMap((x) =>
          x.op === "deleted" && x.kind === "role" ? x.overwrites.filter((o) => o.channel_id === e.id).map((o) => ({ id: x.id, type: 0, allow: o.allow, deny: o.deny })) : []
        );
        const snapshot = [...((s.permission_overwrites as Overwrite[] | undefined) ?? [])];
        for (const o of wentBefore) if (!snapshot.some((x) => x.id === o.id)) snapshot.push(o);
        const overwrites = snapshot
          .map((o) => ({ ...o, id: Number(o.type) === 0 ? mapId(o.id) : o.id }))
          .filter((o) => Number(o.type) !== 0 || o.id === guildId || existingRoles.has(o.id));
        const dropped = snapshot.length - overwrites.length;
        if (dropped > 0) notes.push(`${dropped} permission setting(s) for roles that no longer exist are left out.`);
        // One permission the bot may not set, and Discord would refuse the
        // whole channel.
        const allowed = live.botRoles ? settableInChannel(computeGuildPermissions(live.botRoles, guildId, live.roles)) : ALL_PERMISSIONS;
        let beyond = 0n;
        body.permission_overwrites = overwrites.map((o) => {
          const [allow, deny] = [BigInt(o.allow), BigInt(o.deny)];
          beyond |= (allow | deny) & ~allowed;
          return { ...o, allow: (allow & allowed).toString(), deny: (deny & allowed).toString() };
        });
        if (beyond !== 0n) notes.push(`Without ${permissionWords(beyond, "channel").join(", ")} in its permissions, which the bot may not set.`);
        const resumed = resumeTarget(e, (id) => existingChannels.has(id));
        const making = resumed ? undefined : await makeChannel(rest, guildId, body, reason);
        if (making?.kept) notes.push(KEPT_ITS_CATEGORYS);
        const created = making?.channel ?? (existingChannels.get(resumed!) as GuildChannelLite);
        setAlias(e.id, created.id);
        putChannel(created);
        markCreated(action.entry, created.id);
        if (e.kind === "category") {
          let moved = 0;
          for (const child of e.children ?? []) {
            const now = existingChannels.get(child);
            if (!now || now.parent_id) continue;
            await rest.patch(Routes.channel(child), { body: { parent_id: created.id }, reason });
            putChannel({ ...now, parent_id: created.id });
            moved += 1;
          }
          if (moved) notes.push(`${moved} channel(s) moved back into it.`);
        }
        for (const field of e.settings ?? []) {
          if (live.guildSettings[field]) {
            notes.push(`The server's ${SETTING_NAMES[field] ?? field} was set to something else since, so it stays.`);
            continue;
          }
          try {
            await rest.patch(Routes.guild(guildId), { body: { [field]: created.id }, reason });
            live.guildSettings[field] = created.id;
            if (live.guild) live.guild = { ...live.guild, [field]: created.id };
            notes.push(`The server's ${SETTING_NAMES[field] ?? field} points at it again.`);
          } catch {
            notes.push(`The server's ${SETTING_NAMES[field] ?? field} could not be pointed back at it (that needs Manage Server).`);
          }
        }
        finish(action.entry, "done", e.name, [`${resumed ? "Finished restoring" : "Recreated"} ${label(e.kind, e.name, entryChannelType(e))} (${created.id}).`, ...notes], created.id);
      } else if (action.type === "restore" && action.kind === "role_order") {
        const put = await applyRoleOrder(rest, guildId, live.roles, live.botRoles ?? [], action.fields.order as string[], reason);
        if (put?.roles) live.roles = put.roles;
        // The order is from after these were deleted, so it moved them.
        for (const [i, was] of record.entries.entries()) {
          if (i < action.entry && was.op === "deleted" && was.kind === "role" && was.below && existingRoles.has(mapId(was.id))) await placeRole(mapId(was.id), was.below);
        }
        finish(action.entry, "done", action.name, action.lines);
      } else if (action.type === "restore" && isDocument(action.kind)) {
        const kind = action.kind;
        const { value: doc, gone } = await withoutGone(kind, forwardIn(action.fields.document, mapId) as Record<string, unknown>);
        const put = (value: unknown) => writeDocument(rest, guildId, kind, value as Documents[typeof kind], live.documents![kind]!, reason);
        const saved = await put(doc).catch((err: { status?: number; message?: string }) => {
          // Discord turns onboarding on only for a server that meets its
          // rules. The questions still go back.
          if (kind !== "onboarding" || err.status !== 400 || doc.enabled !== true) throw err;
          gone.push(`It stays off: ${err.message}`);
          return put({ ...doc, enabled: false });
        });
        live.documents = { ...live.documents, [kind]: saved };
        finish(action.entry, "done", action.name, [...action.lines, ...gone]);
      } else if (action.type === "restore" && isListed(action.kind)) {
        const { value: body, gone } = await withoutGone(action.kind, forwardIn(action.fields, mapId) as Record<string, unknown>);
        if (Object.keys(body).length > 0) await rest.patch(LISTED_ROUTES[action.kind](guildId, action.id), { body, reason });
        const changed = <T extends { id: string }>(list: T[] | undefined) => (list ?? []).map((x) => (x.id === action.id ? { ...x, ...body } : x));
        if (action.kind === "emoji") live.emojis = changed(live.emojis);
        else if (action.kind === "sticker") live.stickers = changed(live.stickers);
        else if (action.kind === "sound") live.sounds = changed(live.sounds);
        else live.automod = changed(live.automod);
        finish(action.entry, "done", action.name, [...action.lines.slice(1), ...gone]);
      } else if (action.type === "unban") {
        try {
          await rest.delete(Routes.guildBan(guildId, action.member), { reason });
        } catch (err) {
          // Not banned any more is what was wanted.
          if ((err as { status?: number }).status !== 404) throw err;
        }
        if (live.banned) live.banned = new Set([...live.banned].filter((id) => id !== action.member));
        finish(action.entry, "done", action.name, action.lines);
      } else if (action.type === "restore") {
        const fields = { ...action.fields };
        // Lines planned for something that turns out not to be possible
        // are taken out, and what happened instead is said.
        let lines = action.lines.slice(1);
        const instead: string[] = [];
        if (typeof fields.parent_id === "string") {
          const mapped = mapId(fields.parent_id);
          if (existingChannels.has(mapped)) fields.parent_id = mapped;
          else {
            delete fields.parent_id;
            lines = lines.filter((l) => !l.startsWith("parent_id:"));
            instead.push("Its earlier category no longer exists, so it stays where it is.");
          }
        }
        if (Object.keys(fields).length > 0) {
          if (action.kind === "server") {
            for (const k of Object.keys(SETTING_NAMES)) {
              if (typeof fields[k] !== "string") continue;
              const at = mapId(fields[k] as string);
              if (await channelThere(at)) fields[k] = at;
              else {
                delete fields[k];
                lines = lines.filter((l) => !l.startsWith(`${k}:`));
                instead.push(`The channel that was its ${SETTING_NAMES[k]} is gone, so that stays as it is.`);
              }
            }
            await rest.patch(Routes.guild(guildId), { body: fields, reason });
            if (live.guild) live.guild = { ...live.guild, ...fields };
            for (const [k, v] of Object.entries(fields)) {
              if (k in live.guildSettings) live.guildSettings[k] = v as string | null;
            }
          } else if (action.kind === "role") {
            await rest.patch(Routes.guildRole(guildId, action.id), { body: fields, reason });
            putRole({ ...(live.roles.find((r) => r.id === action.id) as RoleLite), ...fields } as RoleLite);
          } else {
            // A channel's place and category go back through the server's
            // channel list, the way reorder_channels set them: that needs
            // Manage Channels in the server, while the channel's own
            // settings need it on the channel, which an override can deny
            // the bot (seen live 2026-12-09: the reorder went through, and
            // putting it back was refused). Discord changes one channel's
            // category per request, so each goes alone.
            const { value: usable, gone } = await withoutGone("channel", fields);
            instead.push(...gone);
            const { position, parent_id, ...settings } = usable;
            const place = {
              ...(typeof position === "number" ? { position } : {}),
              ...(parent_id !== undefined ? { parent_id } : {}),
            };
            if (Object.keys(place).length > 0) {
              await rest.patch(Routes.guildChannels(guildId), { body: [{ id: action.id, ...place }], reason });
            }
            if (Object.keys(settings).length > 0) {
              try {
                await rest.patch(Routes.channel(action.id), { body: settings, reason });
              } catch (err) {
                // Discord takes about two new names or topics per channel
                // every ten minutes. Everything else, who can see it above
                // all, does not wait for that.
                const slow = ["name", "topic"].filter((f) => f in settings);
                if (!describeRateLimit(err) || slow.length === 0) throw err;
                held = err;
                waits = `Its ${slow.join(" and ")} did not go back yet; everything else about it did.`;
                for (const f of slow) delete (settings as Record<string, unknown>)[f];
                if (Object.keys(settings).length > 0) await rest.patch(Routes.channel(action.id), { body: settings, reason });
              }
            }
            const c = existingChannels.get(action.id);
            if (c) putChannel({ ...c, ...settings, ...place } as GuildChannelLite);
          }
        }
        let rolesGone = 0;
        const writes = async () => {
          const planned: Array<{ put?: Overwrite; remove?: string }> = [];
          for (const o of action.puts) {
            const target = Number(o.type) === 0 ? mapId(o.id) : o.id;
            if (Number(o.type) === 0 && target !== guildId && !existingRoles.has(target)) {
              rolesGone += 1;
              continue;
            }
            planned.push({ put: { id: target, type: Number(o.type), allow: o.allow, deny: o.deny } });
          }
          for (const t of action.deletes) planned.push({ remove: t });
          const ordered = permissionWriteOrder(
            planned,
            existingChannels.get(action.id)?.permission_overwrites ?? [],
            live.botRoles ? { id: record.botUserId, roles: live.botRoles } : undefined,
            guildId,
            live.roles
          );
          for (const w of ordered) {
            if (w.put) {
              await rest.put(Routes.channelPermission(action.id, w.put.id), {
                body: { type: w.put.type, allow: w.put.allow, deny: w.put.deny },
                reason,
              });
              setOverwrite(action.id, w.put.id, w.put);
            } else if (w.remove) {
              try {
                await rest.delete(Routes.channelPermission(action.id, w.remove), { reason });
              } catch (err) {
                if ((err as { code?: number }).code !== 10009) throw err;
              }
              setOverwrite(action.id, w.remove, null);
            }
          }
        };
        const notes =
          action.puts.length || action.deletes.length ? await onChannel(action.id, writes, [...action.puts.map((o) => ({ put: Number(o.type) === 0 ? { ...o, id: mapId(o.id) } : o })), ...action.deletes.map((id) => ({ remove: id }))]) : [];
        if (rolesGone > 0) {
          instead.push(`${rolesGone} of those permission setting(s) belong to roles that no longer exist and were left out.`);
        }
        if (held !== undefined) throw held;
        finish(action.entry, "done", action.name, [...lines, ...instead, ...notes]);
      } else if (action.type === "member") {
        const role = mapId(action.role);
        try {
          if (action.add) {
            await rest.put(Routes.guildMemberRole(guildId, action.member, role), { reason });
          } else {
            await rest.delete(Routes.guildMemberRole(guildId, action.member, role), { reason });
          }
          setMemberRole(action.member, role, action.add);
        } catch (err) {
          if ((err as { code?: number }).code !== 10007) throw err;
          finish(action.entry, "skipped", action.name, ["The member has left the server."]);
          continue;
        }
        finish(action.entry, "done", action.name, action.lines);
      } else if (action.type === "delete") {
        const deletedType = entryChannelType(e) ?? existingChannels.get(action.id)?.type;
        try {
          await rest.delete(
            action.kind === "role"
              ? Routes.guildRole(guildId, action.id)
              : isListed(action.kind)
                ? LISTED_ROUTES[action.kind](guildId, action.id)
                : Routes.channel(action.id),
            { reason }
          );
        } catch (err) {
          // Already gone: unknown channel, role, emoji, sticker, or sound.
          const { code, status } = err as { code?: number; status?: number };
          if (code !== 10003 && code !== 10011 && code !== 10014 && code !== 10060 && code !== 10097 && !(action.kind === "automod" && status === 404)) throw err;
        }
        if (action.kind === "role") dropRole(action.id);
        else if (action.kind === "emoji") {
          live.emojis = (live.emojis ?? []).filter((x) => x.id !== action.id);
          if (Array.isArray(live.guild?.emojis)) live.guild = { ...live.guild, emojis: (live.guild.emojis as Array<{ id: string }>).filter((x) => x.id !== action.id) };
        }
        else if (action.kind === "sticker") live.stickers = (live.stickers ?? []).filter((x) => x.id !== action.id);
        else if (action.kind === "sound") live.sounds = (live.sounds ?? []).filter((x) => x.id !== action.id);
        else if (action.kind === "automod") live.automod = (live.automod ?? []).filter((x) => x.id !== action.id);
        else dropChannel(action.id);
        finish(action.entry, "done", action.name, [`Deleted ${label(action.kind, action.name, deletedType)}.`]);
      }
    } catch (err) {
      const message =
        (describeRateLimit(err, waits) ?? onboardingRefusal(err) ?? (err instanceof Error ? err.message : String(err))) + stuckNote(err);
      // Keeps the id of an item already recreated, so the next run resumes.
      const made = record.entries[action.entry].undo?.newId;
      finish(
        action.entry,
        "failed",
        action.name,
        made ? [message, "It was recreated, but not everything that belongs to it is back; undoing again finishes that."] : [message],
        made
      );
    }
  }

  // Finished when nothing is left to do: every entry done or skipped.
  if (record.entries.every(isFinished)) record.undoneAt = Date.now();
  record.undoRuns = (record.undoRuns ?? 0) + 1;
  onProgress(record);
  return results;
}

// Plans several changes for one preview, newest first, each against the
// server as undoing the newer ones would leave it. The same undo runs, on
// copies, against a stand-in for Discord that changes nothing and hands out
// placeholder ids, so the preview cannot drift from what running it does:
// an item an earlier step deletes is gone for the later ones, and one it
// recreates is there.
export async function planInOrder(
  guildId: string,
  records: BuildRecord[],
  live: UndoLive,
  // Entries to keep to, by index, when only part of one change is undone.
  only?: Set<number>
): Promise<Array<{ record: BuildRecord; actions: UndoAction[] }>> {
  const view = structuredClone(live);
  let next = 0;
  const standIn = {
    async post(_route: string, options?: { body?: unknown }) {
      return { ...((options?.body as Record<string, unknown>) ?? {}), id: `pending-${++next}` };
    },
    async patch() {
      return {};
    },
    async put() {
      return {};
    },
    async delete() {
      return {};
    },
    async get() {
      return {};
    },
  } as unknown as REST;
  const out: Array<{ record: BuildRecord; actions: UndoAction[] }> = [];
  for (const record of records) {
    const copy = structuredClone(record);
    const actions = planUndo(copy, view).filter((a) => !only || only.has(a.entry));
    out.push({ record, actions });
    await executeUndo(standIn, guildId, copy, actions, view, () => {});
  }
  return out;
}
