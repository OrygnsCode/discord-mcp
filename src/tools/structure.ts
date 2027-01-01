import { z } from "zod";
import { randomBytes } from "node:crypto";
import { Routes, PermissionFlagsBits } from "discord-api-types/v10";
import type {
  APIGuildChannel,
  APIGuildMember,
  APIRole,
} from "discord-api-types/v10";
import type { McpServer } from "@modelcontextprotocol/server";
import type { ServerConfig } from "../config.js";
import {
  getRoles,
  getChannels,
  getBotUser,
  beforeChange,
  compareKept,
  invalidateGuildCaches,
  invalidateRoles,
  CHANNEL_TYPE_LABELS,
  type GuildChannelLite,
} from "../discord/guildData.js";
import {
  compareRolesLowToHigh,
  computeChannelPermissions,
  computeGuildPermissions,
  belowRole,
  permissionWords,
  highestRole,
  settableInChannel,
  type RoleLite,
} from "../discord/preflight.js";
import { KEPT_ITS_CATEGORYS, makeChannel } from "../builder/makeChannel.js";
import { applyRoleOrder, movableRoles } from "../backup/write.js";
import { hidesFromOnboarding, onboardingLeft } from "../discord/onboardingChannels.js";
import { resolveOne, noSingleMatch } from "../discord/resolve.js";
import { describeRateLimit } from "../discord/client.js";
import { gatewayKeepsCacheFresh, isGatewayBot } from "../discord/gateway.js";
import { hiddenChannelsIn } from "../discord/hiddenChannels.js";
import { gateDestructive, gateKeeping, keptFor } from "../safety.js";
import { quoted } from "../discord/names.js";
import {
  channelLabel,
  describeHierarchyPowers,
  grantLines,
  grantPhrase,
  grantsForGivingRoles,
  grantsForTakingRole,
  grantsKey,
  hasGrants,
  type HierarchyFlip,
  hierarchyFlips,
  joinWords,
  noGrants,
  simulateRoleOrder,
} from "../discord/grants.js";
import { CONFIRM_STEPS, loadScene } from "./grantGate.js";
import {
  decideMove,
  followsCategory,
  planReorder,
  reorderRequests,
  syncPermissionsParam,
  unseenInGroups,
  type OrderChannel,
  type ReorderItem,
  type ReorderMove,
} from "./categoryMove.js";
import { MOVE_ASKS, accessFromMove, gateMove } from "./moveGate.js";
import type { RecordEntry } from "../builder/records.js";
import { changeData, channelNow, keepChannel, ownRolesChanged, recordChange, undoNote } from "./changes.js";
import { ok, fail } from "../envelope.js";
import {
  enter,
  guarded,
  guildParam,
  resolveChannel,
  botPermissions,
  requirePermissions,
  THREAD_TYPES,
  confirmTokenParam,
  dryRunParam,
  problemResult,
} from "./common.js";

// Structural conveniences: cloning channels and roles, reordering, single
// channel detail, announcement following, and a filtered bulk role apply.

const P = PermissionFlagsBits;

// One line per role that rises: who it passes, and what its holders could
// then do to the people whose highest role is one of those.
function flipLines(flips: HierarchyFlip[]): string[] {
  const byRisen = new Map<string, HierarchyFlip[]>();
  for (const f of flips) byRisen.set(f.risen.id, [...(byRisen.get(f.risen.id) ?? []), f]);
  return [...byRisen.values()].map((group) => {
    const risen = group[0].risen;
    const over = group.map((f) => quoted(String(f.over.name ?? f.over.id)));
    return (
      `${quoted(risen.name)} moves above ${joinWords(over)}, so people with ${quoted(risen.name)} could ` +
      `${describeHierarchyPowers(group[0].powers)} people whose highest role is ` +
      `${over.length === 1 ? over[0] : "one of those"}.`
    );
  });
}

export function registerStructureTools(
  server: McpServer,
  config: ServerConfig
): void {
  server.registerTool(
    "get_channel",
    {
      title: "Get channel",
      description:
        "Full detail for one channel: type, topic, category, slowmode, " +
        "NSFW flag, and a count of its permission overwrites.",
      inputSchema: {
        channel: z.string().describe("Channel name or ID."),
        guild: guildParam,
      },
      annotations: { readOnlyHint: true },
    },
    guarded(async ({ channel, guild }) => {
      const { rest, guildId } = await enter(config, guild);
      const ch = await resolveChannel(rest, guildId, channel);
      const channels = await getChannels(rest, guildId);
      const parent = ch.parent_id
        ? channels.find((c) => c.id === ch.parent_id)
        : undefined;
      return ok(
        `${channelLabel(ch)}: ${CHANNEL_TYPE_LABELS[ch.type] ?? `type ${ch.type}`}` +
          (parent ? ` in ${quoted(parent.name)}` : "") +
          ".",
        {
          id: ch.id,
          name: ch.name,
          type: CHANNEL_TYPE_LABELS[ch.type] ?? `type ${ch.type}`,
          category: parent ? { id: parent.id, name: parent.name } : null,
          topic: ch.topic ?? null,
          slowmode_seconds: ch.rate_limit_per_user ?? 0,
          nsfw: ch.nsfw ?? false,
          position: ch.position ?? 0,
          overwrite_count: (ch.permission_overwrites ?? []).length,
        }
      );
    })
  );

  server.registerTool(
    "clone_channel",
    {
      title: "Clone channel",
      description:
        "Copy a channel's topic, slowmode, bitrate, user limit, and permissions " +
        "into a new channel in the same category. Messages, forum tags, and forum " +
        "settings are not copied.",
      inputSchema: {
        channel: z.string().describe("Channel name or ID to copy."),
        guild: guildParam,
        new_name: z.string().min(1).max(100).optional()
          .describe("Name for the copy. Defaults to the original plus -copy."),
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    guarded(async ({ channel, guild, new_name }) => {
      const { rest, guildId } = await enter(config, guild);
      const found = await resolveChannel(rest, guildId, channel);
      if (found.type === 4) return fail("Clone categories with create_channel instead.");
      // As it is this moment: one made private since it was listed must not
      // get a public copy.
      const read = (await channelNow(rest, found.id)) as GuildChannelLite | undefined;
      const src = read ?? found;
      if (!THREAD_TYPES.includes(src.type)) compareKept(rest, guildId, [read]);

      const perms = await botPermissions(rest, guildId);
      requirePermissions(perms, [[P.ManageChannels, "Manage Channels"]], "in this server");

      const full = src as GuildChannelLite & {
        bitrate?: number;
        user_limit?: number;
      };
      // The copy takes the original's overrides, and with them any that keep
      // the bot itself from managing a channel there: a copy the bot made
      // and then could not change or delete, nor undo (seen live
      // 2026-12-09). The bot alone is let manage the copy; for everyone
      // else it is the same.
      const botUser = await getBotUser(rest);
      const botMember = (await rest.get(Routes.guildMember(guildId, botUser.id))) as APIGuildMember;
      const roles = await getRoles(rest, guildId);
      let overwrites = (src.permission_overwrites ?? []).map((o) => ({ ...o, type: Number(o.type) }));
      const KEEP = P.ViewChannel | P.ManageChannels;
      const missing = KEEP & ~computeChannelPermissions(botUser.id, botMember.roles, guildId, roles, overwrites);
      if (missing !== 0n) {
        const mine = overwrites.find((o) => o.type === 1 && o.id === botUser.id);
        const allow = (BigInt(mine?.allow ?? "0") | missing).toString();
        const deny = (BigInt(mine?.deny ?? "0") & ~missing).toString();
        overwrites = [...overwrites.filter((o) => !(o.type === 1 && o.id === botUser.id)), { id: botUser.id, type: 1, allow, deny }];
      }
      // An original that follows its category: the copy, with the bot's own
      // override added, no longer matches it, so later changes to the
      // category's permissions do not reach the copy. Said.
      const follows = !!src.parent_id && followsCategory(src, await getChannels(rest, guildId));
      // One permission the bot may not set, and Discord would refuse the
      // copy. An original that follows its category has them from there: made
      // without any of its own, the copy gets the same.
      const allowed = settableInChannel(computeGuildPermissions(botMember.roles, guildId, roles));
      const beyond = overwrites.reduce((bits, o) => bits | ((BigInt(o.allow) | BigInt(o.deny)) & ~allowed), 0n);
      const asCategory = follows && missing === 0n && beyond !== 0n;
      if (beyond !== 0n && !asCategory) {
        overwrites = overwrites.map((o) => ({ ...o, allow: (BigInt(o.allow) & allowed).toString(), deny: (BigInt(o.deny) & allowed).toString() }));
      }
      const leftCategory = follows && (missing !== 0n || (beyond !== 0n && !asCategory));
      const since = beforeChange();
      const { channel: copy, kept } = await makeChannel(
        rest,
        guildId,
        {
          name: new_name ?? `${src.name}-copy`,
          type: src.type,
          ...(src.parent_id ? { parent_id: src.parent_id } : {}),
          ...(src.topic ? { topic: src.topic } : {}),
          ...(src.rate_limit_per_user
            ? { rate_limit_per_user: src.rate_limit_per_user }
            : {}),
          ...(src.nsfw ? { nsfw: true } : {}),
          ...(full.bitrate ? { bitrate: full.bitrate } : {}),
          ...(full.user_limit ? { user_limit: full.user_limit } : {}),
          ...(asCategory ? {} : { permission_overwrites: overwrites }),
        },
        "Cloned via discord-mcp"
      );
      const created = copy as unknown as APIGuildChannel;
      await keepChannel(rest, guildId, since, created, overwrites.length > 0);
      const recorded = await recordChange(rest, guildId, "clone_channel", [
        { op: "created", kind: created.type === 4 ? "category" : "channel", id: created.id, name: created.name ?? "", channelType: created.type },
      ]);
      return ok(
        `Cloned ${quoted(src.name)} into ${quoted(created.name)}.` +
          (missing !== 0n
            ? ` The original keeps the bot from managing it; the copy lets the bot alone manage it, so it can be changed and undone.` +
              (leftCategory ? " So the copy no longer follows its category's permissions." : "")
            : "") +
          (beyond !== 0n && !asCategory ? ` The copy is without ${permissionWords(beyond, "channel").join(", ")} in its permissions, which the bot may not set.` : "") +
          (kept ? ` ${KEPT_ITS_CATEGORYS}` : "") +
          undoNote(recorded),
        {
        id: created.id,
        name: created.name,
        ...changeData(recorded),
        }
      );
    })
  );

  server.registerTool(
    "clone_role",
    {
      title: "Clone role",
      description:
        "Copy a role's permissions, color, and settings into a new role. A " +
        "gradient and an icon are not copied.",
      inputSchema: {
        role: z.string().describe("Role name or ID to copy."),
        guild: guildParam,
        new_name: z.string().min(1).max(100).optional().describe("Name for the copy. Default: the original's name followed by \"copy\"."),
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    guarded(async ({ role, guild, new_name }) => {
      const { rest, guildId } = await enter(config, guild);
      const roles = await getRoles(rest, guildId);
      const resolution = resolveOne(
        role,
        roles
          .filter((r) => r.id !== guildId)
          .map((r) => ({ id: r.id, name: r.name, type: "role" }))
      );
      if (!("match" in resolution)) {
        return fail(noSingleMatch("role", "roles", role, resolution), {
          candidates: "candidates" in resolution ? resolution.candidates : [],
        });
      }
      const src = roles.find((r) => r.id === resolution.match.id) as APIRole;

      const perms = await botPermissions(rest, guildId);
      requirePermissions(perms, [[P.ManageRoles, "Manage Roles"]], "in this server");

      const created = (await rest.post(Routes.guildRoles(guildId), {
        body: {
          name: new_name ?? `${src.name} copy`,
          permissions: src.permissions,
          color: src.color,
          hoist: src.hoist,
          mentionable: src.mentionable,
        },
        reason: "Cloned via discord-mcp",
      })) as APIRole;
      invalidateRoles(guildId);
      const recorded = await recordChange(rest, guildId, "clone_role", [
        { op: "created", kind: "role", id: created.id, name: created.name },
      ]);
      return ok(`Cloned role ${quoted(src.name)} into ${quoted(created.name)}.` + undoNote(recorded), {
        id: created.id,
        name: created.name,
        ...changeData(recorded),
      });
    })
  );

  server.registerTool(
    "reorder_channels",
    {
      title: "Reorder channels",
      description:
        "Move channels to new places, and optionally into another category, in " +
        "one call. A position is a place among the channels next to it, from 0 at " +
        "the top: a category among the categories; any other channel among those " +
        "of its category (or of the top level, which sits above every category) " +
        "of the same kind, since text-like channels always show above voice and " +
        "stage ones. A position past the end puts it last. The result lists each " +
        "group's new order. A channel moved into a category follows that " +
        "category's permissions when it followed its old one (sync_permissions " +
        "decides it either way), and the result warns when one stays visible in a " +
        `hidden category. ${MOVE_ASKS}: ${CONFIRM_STEPS}. Returns a change_id ` +
        "that undo_change reverses.",
      inputSchema: {
        guild: guildParam,
        moves: z
          .array(
            z.object({
              channel: z.string().describe("Channel or category name or ID."),
              position: z.number().int().min(0).describe("Its place among the channels next to it, 0 for the top."),
              category: z.string().optional()
                .describe("Move into this category (name or ID), or \"none\" for the top level. Leave out to stay in its category."),
              sync_permissions: syncPermissionsParam,
            })
          )
          .min(1).max(50).describe("The moves, applied in order."),
        confirm_token: confirmTokenParam,
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    guarded(async ({ guild, moves, confirm_token }) => {
      const { rest, guildId } = await enter(config, guild);
      const perms = await botPermissions(rest, guildId);
      requirePermissions(perms, [[P.ManageChannels, "Manage Channels"]], "in this server");

      const all = (await getChannels(rest, guildId, "fresh")) as unknown as OrderChannel[];
      const planned: ReorderMove[] = [];
      const syncs = new Map<string, ReturnType<typeof decideMove>>();
      const warnings: string[] = [];
      // Each warning by the channel it is about, for a move that stops partway.
      const warningOf = new Map<string, string>();
      for (const move of moves) {
        const ch = await resolveChannel(rest, guildId, move.channel);
        if ([10, 11, 12].includes(ch.type)) {
          return fail(`${channelLabel(ch)} is a thread; threads have no place in the channel list to move.`, { error_kind: "validation" });
        }
        let parent: string | null | undefined;
        if (move.category !== undefined) {
          const none = ["none", "", "top"].includes(move.category.trim().toLowerCase());
          if (ch.type === 4 && !none) {
            return fail(`${channelLabel(ch)} is a category, and a category cannot go inside another category.`, { error_kind: "validation" });
          }
          parent = none ? null : (await resolveChannel(rest, guildId, move.category, [4])).id;
        }
        planned.push({ id: ch.id, ...(parent !== undefined ? { parent } : {}), index: move.position });
        const current = all.find((c) => c.id === ch.id);
        if (current && parent !== undefined && parent !== (current.parent_id ?? null)) {
          const target = parent === null ? null : (all.find((c) => c.id === parent) ?? null);
          const decided = decideMove(current, target, all, guildId, move.sync_permissions, perms);
          if (decided.refusal) return fail(decided.refusal, { error_kind: "permission" });
          syncs.set(ch.id, decided);
          if (decided.warning) {
            warnings.push(decided.warning);
            warningOf.set(ch.id, decided.warning);
          }
        }
      }

      // Discord holds at most 50 channels in a category.
      const finalParent = new Map(
        all.filter((c) => c.type !== 4 && ![10, 11, 12].includes(c.type)).map((c) => [c.id, c.parent_id ?? null] as const)
      );
      for (const m of planned) if (m.parent !== undefined && finalParent.has(m.id)) finalParent.set(m.id, m.parent);
      const counts = new Map<string, number>();
      for (const p of finalParent.values()) if (p) counts.set(p, (counts.get(p) ?? 0) + 1);
      for (const m of planned) {
        if (m.parent && (counts.get(m.parent) ?? 0) > 50) {
          const name = all.find((c) => c.id === m.parent)?.name ?? m.parent;
          return fail(`${quoted(name)} would hold more than 50 channels, Discord's limit for a category. Nothing was moved.`, { error_kind: "server_limit" });
        }
      }
      const plan = planReorder(all, planned);
      if (plan.updates.length === 0) {
        return ok("Every channel is already where it was asked to go. Nothing was changed.", { moved: [] });
      }

      const byIdNow = new Map(all.map((c) => [c.id, c]));
      const taken = plan.updates.flatMap((u) => {
        const sync = syncs.get(u.id);
        return sync?.sync ? [{ channel: byIdNow.get(u.id)!, overwrites: sync.overwrites }] : [];
      });
      const opens = await accessFromMove(rest, guildId, all, taken);
      const opening = taken.filter((t) => [...opens.see, ...opens.join, ...opens.history, ...opens.channels].some((c) => c.id === t.channel.id));
      const leavesOnboarding = await hidesFromOnboarding(
        rest,
        guildId,
        await getRoles(rest, guildId),
        taken.map((t) => ({ id: t.channel.id, name: t.channel.name, type: t.channel.type, before: t.channel.permission_overwrites ?? [], after: t.overwrites ?? [] }))
      );
      const gate = gateMove({
        tool: "reorder_channels",
        grants: opens,
        moved: opening,
        category: opening.length === 1 ? "its new category" : "their new categories",
        args: { moves: plan.updates.map((u) => [u.id, u.position, u.parent_id ?? null, syncs.get(u.id)?.sync === true]) },
        confirmToken: confirm_token,
        note: `It would move ${plan.placed.length} channel(s). With sync_permissions false a channel keeps its own permissions and stays as hidden as it is.`,
      });
      if (gate) return gate;

      const items: ReorderItem[] = plan.updates.map((u) => ({
        id: u.id,
        position: u.position,
        ...(u.parent_id !== undefined ? { parent_id: u.parent_id, lock_permissions: syncs.get(u.id)?.sync === true } : {}),
      }));
      // Moves into other categories go one request each (reorderRequests).
      // When one is refused after others went through, what went through
      // is recorded, so undo_change can put it back, and said.
      const requests = reorderRequests(items);
      let sent = 0;
      let stopped: unknown;
      for (const request of requests) {
        try {
          await rest.patch(Routes.guildChannels(guildId), { body: request, reason: "Reordered via discord-mcp" });
          sent += 1;
        } catch (err) {
          if (sent === 0) throw err;
          stopped = err;
          break;
        }
      }
      invalidateGuildCaches(guildId);
      const finished = stopped === undefined;
      const movedIds = new Set(requests.slice(0, sent).flat().filter((i) => i.parent_id !== undefined).map((i) => i.id));
      const done = finished ? plan.updates : plan.updates.filter((u) => movedIds.has(u.id));

      const byId = new Map(all.map((c) => [c.id, c]));
      const nameOf = (id: string | null | undefined) => (id ? byId.get(id)?.name ?? id : null);
      const recorded = await recordChange(
        rest,
        guildId,
        "reorder_channels",
        done.map((u) => {
          const before = byId.get(u.id)!;
          const sync = syncs.get(u.id);
          const parentAfter = u.parent_id !== undefined ? u.parent_id : before.parent_id ?? null;
          const target = parentAfter ? byId.get(parentAfter) : undefined;
          return {
            op: "updated" as const,
            kind: before.type === 4 ? ("category" as const) : ("channel" as const),
            id: u.id,
            name: before.name ?? u.id,
            channelType: before.type,
            fields: {
              position: { before: before.position, after: u.position },
              ...(u.parent_id !== undefined ? { parent_id: { before: before.parent_id ?? null, after: u.parent_id } } : {}),
            },
            ...(sync?.sync && target
              ? {
                  overwrites: {
                    before: (before.permission_overwrites ?? []).map((o) => ({ ...o, type: Number(o.type) })),
                    after: (target.permission_overwrites ?? []).map((o) => ({ ...o, type: Number(o.type) })),
                  },
                }
              : {}),
          } as RecordEntry;
        })
      );

      if (!finished) {
        const problem = problemResult(stopped);
        let said: { summary?: string; data?: Record<string, unknown> } = {};
        try {
          said = JSON.parse((problem.content[0] as { text: string }).text);
        } catch {
          said = { summary: String(stopped) };
        }
        const moved = done.map((u) => channelLabel(byId.get(u.id)!));
        const hiddenOnes = leavesOnboarding.filter((c) => movedIds.has(c.id));
        return fail(
          `Moved ${moved.length} of ${requests.length - 1} channel(s) into their new categories (${moved.join(", ")}), ` +
            `then Discord refused the next, so the rest was not moved and the order was not set: ${said.summary ?? "no reason given"}` +
            // What a channel that did move needs said, as a finished move says it.
            [
              ...done.flatMap((u) => (warningOf.has(u.id) ? [warningOf.get(u.id)!] : [])),
              ...(hiddenOnes.length > 0 ? [onboardingLeft(hiddenOnes)] : []),
              ...(recorded.warning ? [recorded.warning] : []),
            ]
              .map((w) => ` ${w}`)
              .join("") +
            undoNote(recorded),
          {
            ...(said.data ?? {}),
            moved: done.map((u) => ({ id: u.id, name: byId.get(u.id)?.name ?? u.id, category: nameOf(u.parent_id) })),
            ...changeData(recorded),
          }
        );
      }

      const groupName = (key: string) => {
        if (key === "categories") return "the categories";
        const [parent, kind] = key.split(":");
        const where = parent === "top" ? "the top level" : quoted(nameOf(parent) ?? parent!);
        return `${kind === "voice" ? "voice channels" : "channels"} in ${where}`;
      };
      const placed = plan.placed.map((p) => {
        const c = byId.get(p.id)!;
        return {
          id: p.id,
          name: c.name,
          type: CHANNEL_TYPE_LABELS[c.type] ?? String(c.type),
          category: p.group === "categories" ? null : nameOf(p.group.split(":")[0] === "top" ? null : p.group.split(":")[0]),
          place: p.index + 1,
          of: p.of,
          ...(syncs.has(p.id) ? { synced: syncs.get(p.id)!.sync } : {}),
        };
      });
      const said = plan.placed.map((p) => {
        const c = byId.get(p.id)!;
        return `${channelLabel(c)} is ${p.index + 1} of ${p.of} among ${groupName(p.group)}`;
      });
      // Known only for the bot that holds the live connection.
      const unseen = isGatewayBot(rest)
        ? unseenInGroups(hiddenChannelsIn(guildId, { listed: new Set(all.map((c) => c.id)), current: gatewayKeepsCacheFresh(rest) }), plan.placed)
        : undefined;
      if (unseen) warnings.push(unseen);
      const clampedNote = plan.placed.some((p) => p.clamped) ? ["A position past the end of its group put the channel last."] : [];
      return ok(
        `Moved ${plan.placed.length} channel(s): ${said.join("; ")}.` + undoNote(recorded),
        {
          moved: placed,
          order: Object.fromEntries(
            [...plan.groups].filter(([, list]) => list.length > 0).map(([key, list]) => [groupName(key), list.map((c) => c.name ?? c.id)])
          ),
          ...changeData(recorded),
        },
        [
          ...warnings,
          ...clampedNote,
          ...(leavesOnboarding.length > 0 ? [onboardingLeft(leavesOnboarding)] : []),
          ...(recorded.warning ? [recorded.warning] : []),
        ]
      );
    })
  );

  server.registerTool(
    "reorder_roles",
    {
      title: "Reorder roles",
      description:
        "Move roles to new hierarchy positions in one call. Higher " +
        "positions sit higher in the list and outrank lower ones. Moving a " +
        "role that can ban, kick, time out, rename, or change roles above a " +
        "role it was below lets its holders do that to the people with the " +
        "other role, so that needs confirming: the first call changes " +
        "nothing and returns a preview and a confirm_token, and repeating " +
        "the call with the token makes the change.",
      inputSchema: {
        guild: guildParam,
        moves: z
          .array(
            z.object({
              role: z.string().describe("Role name or ID."),
              position: z.number().int().min(1),
            })
          )
          .min(1).describe("The moves: each a role by name or ID and its new position. Higher numbers rank higher."),
        confirm_token: confirmTokenParam,
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    guarded(async ({ guild, moves, confirm_token }) => {
      const { rest, guildId } = await enter(config, guild);
      // As they are this moment: the whole order is sent, and one from half a
      // minute ago would take back what somebody moved since.
      const roles = await getRoles(rest, guildId, { fresh: !gatewayKeepsCacheFresh(rest) });
      const perms = await botPermissions(rest, guildId);
      requirePermissions(perms, [[P.ManageRoles, "Manage Roles"]], "in this server");

      // Discord lets a bot move only roles below its own highest role, and
      // not to a place above it. The bot's own place is
      // allowed: Discord moves the role in just below the bot's (seen live,
      // every acceptance run). Said here by name, since Discord's own refusal
      // is a bare "Missing Permissions".
      const botUser = await getBotUser(rest);
      const botRoleIds = ((await rest.get(Routes.guildMember(guildId, botUser.id))) as APIGuildMember).roles;
      const botTop = roles.filter((r) => botRoleIds.includes(r.id)).sort((a, b) => compareRolesLowToHigh(b, a))[0];
      // Places in the list, as list_roles shows them, not Discord's numbers
      // (see simulateRoleOrder).
      const highest = botTop ? simulateRoleOrder(roles, guildId, []).indexOf(botTop.id) + 1 : 0;
      const body: Array<{ id: string; position: number }> = [];
      for (const move of moves) {
        const resolution = resolveOne(
          move.role,
          roles.map((r) => ({ id: r.id, name: r.name, type: "role" }))
        );
        if (!("match" in resolution)) {
          return fail(noSingleMatch("role", "roles", move.role, resolution));
        }
        const target = roles.find((r) => r.id === resolution.match.id) as APIRole;
        if (!botTop) {
          return fail("The bot has no role in this server, so Discord lets it move no roles. Nothing was changed.");
        }
        if (compareRolesLowToHigh(target, botTop) >= 0) {
          return fail(
            `${quoted(target.name)} is not below the bot's highest role, ${quoted(botTop.name)}, so Discord does not let the bot move it. Nothing was changed.`
          );
        }
        if (move.position > highest) {
          return fail(
            `Position ${move.position} is above the bot's highest role, ${quoted(botTop.name)}, ` +
              `so Discord does not let the bot move a role there. The highest it can place a role is position ${highest}. Nothing was changed.`
          );
        }
        if (body.some((b) => b.id === target.id)) {
          return fail(`${quoted(target.name)} is in moves twice. Give each role one position. Nothing was changed.`, { error_kind: "validation" });
        }
        body.push({ id: resolution.match.id, position: move.position });
      }

      // A role with powers Discord limits by role order, moving above a role
      // it was below, lets its holders use them on the people with that role.
      const orderBefore = simulateRoleOrder(roles, guildId, []);
      // The roles the bot may move in the order asked for. All of them are
      // sent: Discord settles two roles at one position by their age, so a
      // role moved to another's place alone could stay where it was.
      const movable = new Set(movableRoles(roles, guildId, botTop).map((r) => r.id));
      const wanted = simulateRoleOrder(roles, guildId, body).filter((id) => movable.has(id));
      const orderAfter = [...wanted, ...orderBefore.filter((id) => !movable.has(id))];
      if (orderAfter.every((id, i) => id === orderBefore[i])) {
        return ok("The roles are already in that order. Nothing was changed.", { moved: 0, changed: false });
      }
      const flips = hierarchyFlips(roles, guildId, orderBefore, orderAfter);
      const flipKey = (list: HierarchyFlip[]) => list.map((f) => `${f.risen.id}>${f.over.id}`).sort();
      if (flips.length > 0) {
        const lines = flipLines(flips);
        const gate = gateDestructive({
          tool: "reorder_roles",
          args: {
            moves: [...body].sort((a, b) => a.id.localeCompare(b.id)),
            flips: flips.map((f) => `${f.risen.id}>${f.over.id}:${f.powers}`).sort(),
          },
          confirmToken: confirm_token,
          previewSummary:
            lines.length === 1
              ? `Would reorder the roles: ${lines[0]}`
              : `Would reorder the roles so that ${lines.length} roles with moderator powers rise above roles they are below now.`,
          dialogLines: lines.length === 1 ? [] : lines,
          previewDetails: { moves: body, flips: lines },
        });
        if (gate) return gate;
      }

      const before = orderBefore.filter((id) => movable.has(id));
      const answer = (await applyRoleOrder(rest, guildId, roles, botRoleIds, wanted, "Reordered via discord-mcp"))?.roles as APIRole[] | undefined;
      invalidateRoles(guildId);
      const after = answer ? [...answer].sort(compareRolesLowToHigh).map((r) => r.id).filter((id) => movable.has(id)) : wanted;
      const recorded = await recordChange(
        rest,
        guildId,
        "reorder_roles",
        after.join() !== before.join()
          ? [{ op: "updated", kind: "role_order", id: guildId, name: "roles", fields: { order: { before, after } } }]
          : []
      );

      // Said if Discord placed the roles differently than predicted and a
      // role with such powers passed one it was not shown passing.
      const warnings: string[] = [];
      try {
        const now = (await rest.get(Routes.guildRoles(guildId))) as APIRole[];
        const seen = new Set(flipKey(flips));
        const unseen = hierarchyFlips(roles, guildId, orderBefore, simulateRoleOrder(now, guildId, [])).filter(
          (f) => !seen.has(`${f.risen.id}>${f.over.id}`)
        );
        if (unseen.length) {
          warnings.push(`Discord placed the roles differently than expected: ${flipLines(unseen).join(" ")}`);
        }
      } catch {
        // The check is a courtesy; the reorder itself went through.
      }
      if (recorded.warning) warnings.push(recorded.warning);
      return ok(`Reordered ${moves.length} role(s).` + undoNote(recorded), { moved: moves.length, ...changeData(recorded) }, warnings);
    })
  );

  server.registerTool(
    "follow_announcement_channel",
    {
      title: "Follow announcement channel",
      description:
        "Subscribe a channel to an announcement channel, so crossposted " +
        "messages from the source appear in the target.",
      inputSchema: {
        guild: guildParam,
        source: z.string().describe("Announcement channel name or ID to follow."),
        target: z.string().describe("Channel where its posts should appear."),
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    guarded(async ({ guild, source, target }) => {
      const { rest, guildId } = await enter(config, guild);
      const src = await resolveChannel(rest, guildId, source, [5]);
      const dest = await resolveChannel(rest, guildId, target, [0, 5]);
      const perms = await botPermissions(rest, guildId, dest);
      requirePermissions(perms, [[P.ManageWebhooks, "Manage Webhooks"]], `in ${channelLabel(dest)}`);

      await rest.post(Routes.channelFollowers(src.id), {
        body: { webhook_channel_id: dest.id },
        reason: "Followed via discord-mcp",
      });
      return ok(`${channelLabel(dest)} now follows announcements from ${channelLabel(src)}.`, {
        source: src.id,
        target: dest.id,
      });
    })
  );

  server.registerTool(
    "bulk_update_roles",
    {
      title: "Bulk update roles",
      description:
        "Add or remove a role across every member matching a filter. " +
        "Safe to call directly: the first call returns the affected count " +
        "and a confirm_token; repeating the call with the token applies " +
        "the change. Walks up to 3000 members and reports if it hits the cap.",
      inputSchema: {
        guild: guildParam,
        action: z.enum(["assign", "remove"]).describe("assign gives the role to every matching member; remove takes it away."),
        role: z.string().describe("Role name or ID."),
        filter: z
          .object({
            has_role: z.string().optional().describe("Members holding this role."),
            is_bot: z.boolean().optional().describe("true for bots only, false for people only."),
            joined_before: z.string().optional().describe("ISO date."),
            joined_after: z.string().optional().describe("ISO date."),
          })
          .optional()
          .describe("Which members: those holding a role, bots or not, or who joined before or after a date. Omit to match every member."),
        dry_run: dryRunParam,
        confirm_token: confirmTokenParam,
      },
      annotations: { readOnlyHint: false, destructiveHint: true },
    },
    guarded(async ({ guild, action, role, filter, dry_run, confirm_token }) => {
      const { rest, guildId } = await enter(config, guild);
      const roles = await getRoles(rest, guildId);
      const botUser = await getBotUser(rest);
      const botMember = (await rest.get(
        Routes.guildMember(guildId, botUser.id)
      )) as APIGuildMember;
      const botPerms = computeGuildPermissions(botMember.roles, guildId, roles);
      requirePermissions(botPerms, [[P.ManageRoles, "Manage Roles"]], "in this server");

      const resolution = resolveOne(
        role,
        roles.map((r) => ({ id: r.id, name: r.name, type: "role" }))
      );
      if (!("match" in resolution)) {
        return fail(noSingleMatch("role", "roles", role, resolution));
      }
      const targetRole = roles.find((r) => r.id === resolution.match.id) as APIRole;
      if (targetRole.id === guildId) {
        return fail("@everyone is held by every member already and cannot be given or taken.");
      }
      if (targetRole.managed) {
        return fail(`${quoted(targetRole.name)} belongs to an integration and cannot be given or taken by hand.`);
      }
      const botTop = highestRole(botMember.roles, roles);
      // Discord lets a bot hand out only roles strictly below its highest.
      if (!belowRole(targetRole, botTop)) {
        return fail(
          `${quoted(targetRole.name)} is not below the bot's highest role, so the bot ` +
            "cannot manage it. Move the bot's role higher."
        );
      }

      let hasRoleId: string | undefined;
      if (filter?.has_role) {
        const hr = resolveOne(
          filter.has_role,
          roles.map((r) => ({ id: r.id, name: r.name, type: "role" }))
        );
        if (!("match" in hr)) return fail(noSingleMatch("role", "roles", filter.has_role, hr));
        hasRoleId = hr.match.id;
      }
      // A date that does not parse must stop here: compared against NaN,
      // every member would pass the filter.
      const before = filter?.joined_before ? Date.parse(filter.joined_before) : undefined;
      const after = filter?.joined_after ? Date.parse(filter.joined_after) : undefined;
      for (const [name, value] of [["joined_before", before], ["joined_after", after]] as const) {
        if (value !== undefined && Number.isNaN(value)) {
          return fail(`${name} is not a date. Use ISO 8601, like 2026-11-01 or 2026-11-01T18:00:00Z.`);
        }
      }

      // Walk members up to the cap, applying filters.
      const matched: APIGuildMember[] = [];
      let walkAfter: string | undefined;
      let hitCap = false;
      for (let page = 0; page < 3; page += 1) {
        const params = new URLSearchParams({ limit: "1000" });
        if (walkAfter) params.set("after", walkAfter);
        const batch = (await rest.get(Routes.guildMembers(guildId), {
          query: params,
        })) as APIGuildMember[];
        for (const m of batch) {
          if (!m.user) continue;
          if (filter?.is_bot !== undefined && (m.user.bot ?? false) !== filter.is_bot) continue;
          if (hasRoleId && !m.roles.includes(hasRoleId)) continue;
          const joined = m.joined_at ? new Date(m.joined_at).getTime() : 0;
          if (before !== undefined && joined >= before) continue;
          if (after !== undefined && joined <= after) continue;
          const alreadyHas = m.roles.includes(targetRole.id);
          if (action === "assign" && alreadyHas) continue;
          if (action === "remove" && !alreadyHas) continue;
          matched.push(m);
        }
        if (batch.length < 1000) break;
        walkAfter = batch[batch.length - 1]?.user?.id;
        if (page === 2) hitCap = true;
      }

      // The yes is for the members the preview showed, as in a bulk delete:
      // people join in between, and bound to exactly who matches now it would
      // be refused in a busy server every time. Whoever matches since is left
      // alone, and one who does not match any more is not touched.
      const BULK = "bulk_update_roles";
      const bound = {
        guild: guildId,
        action,
        role: targetRole.id,
        filter: [filter?.is_bot ?? null, hasRoleId ?? null, before ?? null, after ?? null],
      };
      const idsOf = (kept: unknown): Set<string> | undefined => {
        const ids = (kept as { ids?: unknown } | undefined)?.ids;
        return Array.isArray(ids) ? new Set(ids as string[]) : undefined;
      };
      const among = (ids: Set<string> | undefined): APIGuildMember[] => (ids ? matched.filter((m) => m.user && ids.has(m.user.id)) : matched);
      const shown = idsOf(keptFor(confirm_token, BULK, bound));
      const meant = among(shown);
      const since = (done: APIGuildMember[], over = false): string => {
        const more = matched.length - done.length;
        if (more <= 0) return "";
        return more === 1
          ? ` 1 more matches since the preview and ${over ? "was" : "is"} left alone.`
          : ` ${more} more match since the preview and ${over ? "were" : "are"} left alone.`;
      };
      if (shown && meant.length === 0) {
        return ok(`None of the ${shown.size} member(s) the preview showed still need this. Nothing was changed.${since(meant)}`, { matched: matched.length, changed: 0 });
      }

      const warnings = hitCap
        ? ["Stopped after scanning 3000 members; larger servers need paging."]
        : [];

      // What the change hands the members it touches, judged from the
      // roles each of them holds: a role given can carry powers or open
      // channels, and a role taken away can lift a denial. Said in the
      // preview so it is not approved as a number of members alone.
      let grants = noGrants();
      if (meant.length > 0) {
        const scene = await loadScene(rest, guildId);
        const held = meant.map((m) => m.roles);
        grants =
          action === "assign"
            ? grantsForGivingRoles(scene, [targetRole.id], held)
            : grantsForTakingRole(scene, targetRole.id, held);
      }
      const gate = gateKeeping({
        tool: BULK,
        args: bound,
        dryRun: dry_run,
        confirmToken: confirm_token,
        previewSummary:
          `Would ${action} the role ${quoted(targetRole.name)} ` +
          `${action === "assign" ? "to" : "from"} ${meant.length} member(s).` +
          since(meant) +
          (hitCap ? " Only the first 3000 members were checked, so more may match; run it again afterwards for the rest." : "") +
          (hasGrants(grants)
            ? action === "assign"
              ? ` The role lets them ${grantPhrase(grants)}.`
              : ` Without it they can ${grantPhrase(grants)}.`
            : ""),
        ...(hasGrants(grants) ? { dialogLines: grantLines(grants) } : {}),
        previewDetails: {
          action,
          role: targetRole.name,
          count: meant.length,
          sample: meant.slice(0, 10).map((m) => m.user?.username),
          ...(hasGrants(grants) ? { grants: grantLines(grants) } : {}),
        },
        keep: { ids: meant.flatMap((m) => (m.user ? [m.user.id] : [])) },
        state: { grants: grantsKey(grants) },
      });
      if (gate.answer) return gate.answer;
      const members = among(idsOf(gate.kept));

      let done = 0;
      let failedCount = 0;
      let firstFailure: string | undefined;
      let stoppedEarly = false;
      // Only members whose roles actually changed are recorded, so undo never
      // takes a role from someone who already had it. The record is saved as
      // the run goes, under one id, so a run cut off partway can be undone as
      // far as it got.
      const changedMembers: RecordEntry[] = [];
      const changeId = randomBytes(8).toString("hex");
      let savedAt = 0;
      for (const m of members) {
        if (changedMembers.length - savedAt >= 25) {
          await recordChange(rest, guildId, "bulk_update_roles", changedMembers, changeId);
          savedAt = changedMembers.length;
        }
        if (!m.user) continue;
        const had = m.roles.includes(targetRole.id);
        try {
          if (action === "assign") {
            await rest.put(Routes.guildMemberRole(guildId, m.user.id, targetRole.id), {
              reason: "Bulk role via discord-mcp",
            });
          } else {
            await rest.delete(Routes.guildMemberRole(guildId, m.user.id, targetRole.id), {
              reason: "Bulk role via discord-mcp",
            });
          }
          done += 1;
          if ((action === "assign") !== had) {
            changedMembers.push({
              op: "member_role",
              change: action === "assign" ? "added" : "removed",
              member: m.user.id,
              memberName: m.nick ?? m.user.global_name ?? m.user.username,
              role: targetRole.id,
              name: targetRole.name,
            });
          }
        } catch (err) {
          // One member failing (they left mid-run, say) must not stop the
          // rest, but it is counted and said, never passed off as done. A
          // rate limit that will not clear soon stops the run.
          const limited = describeRateLimit(err);
          failedCount += 1;
          firstFailure ??= limited ?? (err instanceof Error ? err.message : String(err));
          if (limited) break;
          // A refusal of the bot's own rights (a missing permission, the role
          // now above it) fails every member the same way: stop, rather than
          // send the rest only to be refused.
          const status = (err as { status?: number }).status;
          if (status === 403 || status === 401) {
            stoppedEarly = true;
            break;
          }
        }
      }

      await ownRolesChanged(rest, guildId, changedMembers.flatMap((m) => ("member" in m ? [m.member] : [])));
      const recorded = await recordChange(rest, guildId, "bulk_update_roles", changedMembers, changeId);
      const notDone = members.length - done;
      const summary =
        `${action === "assign" ? "Assigned" : "Removed"} ${quoted(targetRole.name)} ` +
        `${action === "assign" ? "to" : "from"} ${done} of ${members.length} member(s).` +
        since(members, true) +
        (notDone > 0
          ? stoppedEarly
            ? ` Then Discord refused (${firstFailure}), which would refuse the rest the same way, so the other ${notDone} were not tried. ` +
              "Check the bot's permissions and that the role is below its highest role, then run it again."
            : ` ${notDone} were not changed; the first error was: ${firstFailure}`
          : "") +
        undoNote(recorded);
      const data = { action, role: targetRole.name, affected: done, failed: notDone, ...changeData(recorded) };
      const notes = [...warnings, ...(recorded.warning ? [recorded.warning] : [])];
      return done === 0 && failedCount > 0 ? fail(summary, data) : ok(summary, data, notes);
    })
  );
}
