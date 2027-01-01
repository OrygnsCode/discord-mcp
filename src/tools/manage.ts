import { z } from "zod";
import { Routes, PermissionFlagsBits } from "discord-api-types/v10";
import type {
  APIGuildMember,
  APIMessage,
  APIRole,
  APIWebhook,
} from "discord-api-types/v10";
import { DiscordAPIError, type REST } from "@discordjs/rest";
import type { McpServer } from "@modelcontextprotocol/server";
import type { ServerConfig } from "../config.js";
import {
  getRoles,
  getBotUser,
  getChannels,
  beforeChange,
  channelsChanged,
  channelsWithNow,
  compareKept,
  invalidateGuildCaches,
  invalidateRoles,
  CHANNEL_TYPE_LABELS,
  inTurn,
  type GuildChannelLite,
} from "../discord/guildData.js";
import {
  computeGuildPermissions,
  belowRole,
  highestRole,
  notBelowBot,
  parsePermissionNames,
  describePermissions,
  permissionWords,
  listPermissionNames,
  PERMISSION_PRESETS,
  ALL_PERMISSIONS,
} from "../discord/preflight.js";
import { resolveOne, noSingleMatch } from "../discord/resolve.js";
import {
  compileComponents,
  componentsParam,
  COMPONENTS_V2_FLAG,
  type ComponentBlock,
} from "../discord/components.js";
import { gateDestructive } from "../safety.js";
import { plainText, quoted } from "../discord/names.js";
import { decideMove, hiddenFromEveryone, syncPermissionsParam, type ChannelForMove } from "./categoryMove.js";
import { MOVE_ASKS, accessFromMove, gateMove } from "./moveGate.js";
import { gateBitsFor, patchOverwrites } from "../builder/overwrites.js";
import { channelLabel, grantLines, grantPhrase, grantsForRoleChange, grantsKey, hasGrants, joinWords, noGrants, type Scene } from "../discord/grants.js";
import { CONFIRM_STEPS, POWER_EXAMPLES, hiddenNote, holdersPhrase, loadScene, roleMemberCount } from "./grantGate.js";
import { roleHolders } from "../builder/executor.js";
import { rolesBelow, type RecordEntry } from "../builder/records.js";
import { channelNow, changeData, keepChannel, recordChange, undoNote } from "./changes.js";
import { channelSettingsBody, channelSettingsContext, channelSettingsFields, hasChannelSettings } from "./channelSettings.js";
import { hasRoleAppearance, roleAppearanceBody, roleAppearanceFields } from "./roleAppearance.js";
import { savedImageBefore } from "../discord/images.js";
import { hidesFromOnboarding, onboardingLeft, onboardingRisk } from "../discord/onboardingChannels.js";
import { addResultNote } from "../discord/actingContext.js";
import { ok, fail } from "../envelope.js";
import {
  enter,
  guarded,
  guildParam,
  resolveChannel,
  digestMessage,
  writtenByPeople,
  ToolProblem,
  TEXT_BEARING_TYPES,
  THREAD_TYPES,
  botPermissions,
  requirePermissions,
  parseHexColor,
  embedsParam,
  embedFilesProblem,
  mapEmbeds,
  messageFileNames,
  confirmTokenParam,
  messageIdParam,
  dryRunParam,
  reasonParam,
} from "./common.js";

// Management tools: the update and delete half of CRUD for channels and
// roles, plus message editing and pinning. The deletes run through the
// confirmation gate; the updates honor dry_run.

const P = PermissionFlagsBits;

// Pages of 50 pins read by list_pinned_messages: 250, the most a channel holds.
const MAX_PIN_PAGES = 5;

// The webhook that posted a message, with the token needed to edit it.
// Discord returns the token only for incoming webhooks and only to a bot
// that may manage webhooks there; the other kinds belong to someone else.
async function webhookForEdit(rest: REST, webhookId: string, postedAs: string): Promise<APIWebhook> {
  let hook: APIWebhook;
  try {
    hook = (await rest.get(Routes.webhook(webhookId))) as APIWebhook;
  } catch (err) {
    if (err instanceof DiscordAPIError && err.status === 404) {
      throw new ToolProblem(
        fail(
          `That message was posted by a webhook ("${postedAs}") that has since been deleted, ` +
            "so it can no longer be edited. Delete it and post a new one instead."
        )
      );
    }
    if (err instanceof DiscordAPIError && err.status === 403) {
      throw new ToolProblem(
        fail(
          `That message was posted by the webhook "${postedAs}". Editing it needs the ` +
            "Manage Webhooks permission in that channel, which the bot does not have."
        )
      );
    }
    throw err;
  }
  if (!hook.token) {
    throw new ToolProblem(
      fail(
        hook.type === 2
          ? "That message was crossposted from an announcement channel this one follows. " +
              "Only its original in the source server can be edited."
          : `That message was posted by "${postedAs}", a webhook that belongs to another app, ` +
              "so only that app can edit it."
      )
    );
  }
  return hook;
}

// Shared role resolution with the safety checks every role mutation needs:
// the role must exist, must not be integration-managed, and must sit below
// the bot's highest role. @everyone, which every member holds, only where
// the caller says it may be used (update_role, for its permissions).
async function resolveManageableRole(
  rest: Awaited<ReturnType<typeof enter>>["rest"],
  guildId: string,
  roleQuery: string,
  everyone: "refuse" | "allow" = "refuse"
): Promise<{ role: APIRole; warnings: string[] }> {
  const roles = await getRoles(rest, guildId);
  if (roleQuery.trim() === "@everyone" || roleQuery.trim() === guildId) {
    if (everyone === "refuse") {
      throw new ToolProblem(
        fail(
          "@everyone is held by every member and cannot be deleted. Its permissions change with " +
            "update_role (role \"@everyone\"), or per channel with set_channel_permissions."
        )
      );
    }
    const role = roles.find((r) => r.id === guildId);
    if (!role) throw new ToolProblem(fail("The @everyone role could not be read."));
    const perms = await botPermissions(rest, guildId);
    requirePermissions(perms, [[P.ManageRoles, "Manage Roles"]], "in this server");
    return { role, warnings: [] };
  }
  const resolution = resolveOne(
    roleQuery,
    roles
      .filter((r) => r.id !== guildId)
      .map((r) => ({ id: r.id, name: r.name, type: "role" }))
  );
  if (!("match" in resolution)) {
    throw new ToolProblem(
      fail(noSingleMatch("role", "roles", roleQuery, resolution), {
        candidates: "candidates" in resolution ? resolution.candidates : [],
      })
    );
  }
  const role = roles.find((r) => r.id === resolution.match.id);
  if (!role) {
    throw new ToolProblem(fail(`Role "${roleQuery}" disappeared mid-call.`));
  }
  if (role.managed) {
    throw new ToolProblem(
      fail(
        `${quoted(role.name)} is managed by an integration and cannot be changed ` +
          "manually."
      )
    );
  }

  const botUser = await getBotUser(rest);
  const botMember = (await rest.get(
    Routes.guildMember(guildId, botUser.id)
  )) as APIGuildMember;
  const botPerms = computeGuildPermissions(botMember.roles, guildId, roles);
  requirePermissions(botPerms, [[P.ManageRoles, "Manage Roles"]], "in this server");

  // Only roles strictly below the bot's highest, in Discord's order (roles
  // at one position rank by age), so a tie is decided, not guessed.
  const botTop = highestRole(botMember.roles, roles);
  if (!belowRole(role, botTop)) throw new ToolProblem(fail(notBelowBot(role, botTop)));
  return { role, warnings: [] };
}

export function registerManageTools(
  server: McpServer,
  config: ServerConfig
): void {
  server.registerTool(
    "update_channel",
    {
      title: "Update channel",
      description:
        "Edit a channel's name, topic, slowmode, NSFW flag, or category, a voice " +
        "channel's bitrate, user limit, region, and video quality, how long its " +
        "threads stay open, and a forum's default reaction, sort, layout, post " +
        "slowmode, and whether posts need a tag. Only passed fields change. Pass " +
        "category \"none\" to move a channel out of its category. A channel moved " +
        "into a category follows that category's permissions when it followed its " +
        "old one, and the result says whether it does and when it stays visible " +
        "in a hidden category; sync_permissions decides it either way, and " +
        "sync_permissions true on its own makes a channel follow its current " +
        `category's permissions again. ${MOVE_ASKS}: ${CONFIRM_STEPS}. Supports ` +
        "dry_run.",
      inputSchema: {
        channel: z.string().describe("Channel name or ID."),
        guild: guildParam,
        name: z.string().min(1).max(100).optional().describe("New channel name."),
        topic: z.string().max(1024).optional().describe("New topic shown under the channel name; an empty string clears it. Text, announcement and forum channels only."),
        slowmode_seconds: z.number().int().min(0).max(21600).optional().describe("Seconds each member must wait between messages, up to 21600 (6 hours); 0 turns slowmode off."),
        nsfw: z.boolean().optional().describe("true marks the channel age-restricted (NSFW), false clears it."),
        category: z.string().optional()
          .describe("Category name or ID, or \"none\" to remove."),
        sync_permissions: syncPermissionsParam,
        ...channelSettingsFields,
        dry_run: dryRunParam,
        confirm_token: confirmTokenParam,
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    guarded(async (args) => {
      const { channel, guild, name, topic, slowmode_seconds, nsfw, category, sync_permissions, dry_run, confirm_token, ...settingsInput } = args;
      const { rest, guildId } = await enter(config, guild);
      const target = await resolveChannel(rest, guildId, channel);

      if (
        name === undefined &&
        topic === undefined &&
        slowmode_seconds === undefined &&
        nsfw === undefined &&
        category === undefined &&
        sync_permissions === undefined &&
        !hasChannelSettings(settingsInput)
      ) {
        return fail("Pass at least one field to change.");
      }
      if (sync_permissions !== undefined && target.type === 4) {
        return fail("A category has no category of its own to follow; sync_permissions is for the channels in one.", { error_kind: "validation" });
      }
      let settings: { body: Record<string, unknown>; changes: string[] } = { body: {}, changes: [] };
      if (hasChannelSettings(settingsInput)) {
        const ctx = await channelSettingsContext(rest, guildId, settingsInput);
        const now = settingsInput.require_tag !== undefined ? await channelNow(rest, target.id) : undefined;
        const built = channelSettingsBody(settingsInput, target.type, {
          ...ctx,
          ...(now
            ? {
                currentFlags: Number(now.flags ?? 0),
                availableTags: (now.available_tags as Array<{ moderated?: boolean }> | undefined) ?? [],
              }
            : {}),
        });
        if (!built.ok) return fail(built.reason);
        settings = built;
      }
      if (topic !== undefined && (target.type === 2 || target.type === 13)) {
        return fail("Voice and stage channels have no topic.");
      }

      const perms = await botPermissions(rest, guildId, target);
      requirePermissions(
        perms,
        [[P.ManageChannels, "Manage Channels"]],
        `for ${channelLabel(target)}`
      );

      let parentId: string | null | undefined;
      if (category !== undefined) {
        if (category.toLowerCase() === "none") {
          parentId = null;
        } else {
          const parent = await resolveChannel(rest, guildId, category, [4]);
          parentId = parent.id;
        }
      }

      // Its permissions on the way into a category, or on their own when
      // only sync_permissions was passed (the category it is in now).
      const syncTo = parentId !== undefined ? parentId : sync_permissions !== undefined ? (target.parent_id ?? null) : undefined;
      let move: ReturnType<typeof decideMove> = { sync: false };
      let opens = noGrants();
      let into: { channel: ChannelForMove; category: string } | undefined;
      let overwritesBefore: ChannelForMove["permission_overwrites"];
      if (syncTo !== undefined && target.type !== 4) {
        const all = (await channelsWithNow(rest, guildId, target.id, syncTo)) as unknown as ChannelForMove[];
        const current = all.find((c) => c.id === target.id) ?? (target as unknown as ChannelForMove);
        const parent = syncTo === null ? null : (all.find((c) => c.id === syncTo) ?? null);
        if (sync_permissions === true && parent === null) {
          return fail(`${channelLabel(target)} is not in a category, so there is nothing to follow. Pass category too.`, { error_kind: "validation" });
        }
        move = decideMove(current, parent, all, guildId, sync_permissions, await botPermissions(rest, guildId));
        if (move.refusal) return fail(move.refusal, { error_kind: "permission" });
        overwritesBefore = current.permission_overwrites ?? [];
        if (move.sync && parent) {
          into = { channel: current, category: quoted(parent.name ?? parent.id) };
          opens = await accessFromMove(rest, guildId, all, [{ channel: current, overwrites: move.overwrites }]);
        }
      }

      const changes: string[] = [];
      if (name !== undefined) changes.push(`name to "${name}"`);
      if (topic !== undefined) changes.push("topic");
      if (slowmode_seconds !== undefined)
        changes.push(`slowmode to ${slowmode_seconds}s`);
      if (nsfw !== undefined) changes.push(`nsfw to ${nsfw}`);
      if (parentId !== undefined)
        changes.push(parentId === null ? "out of its category" : "category");
      if (move.sync) changes.push("permissions to follow the category's");
      changes.push(...settings.changes);
      const moveWarnings = move.warning ? [move.warning] : [];
      const leavesOnboarding = move.sync
        ? await hidesFromOnboarding(rest, guildId, await getRoles(rest, guildId), [
            { id: target.id, name: target.name, type: target.type, before: overwritesBefore ?? [], after: move.overwrites ?? [] },
          ])
        : [];

      if (dry_run) {
        return ok(
          `Dry run: would change ${changes.join(", ")} on ${channelLabel(target)}. ` +
            (hasGrants(opens) ? `That would let people who cannot now ${grantPhrase(opens)}, so it needs confirming. ` : "") +
            "Nothing was changed.",
          { executed: false, ...(syncTo !== undefined && target.type !== 4 ? { synced: move.sync } : {}) },
          [...moveWarnings, ...(leavesOnboarding.length > 0 ? [onboardingRisk(leavesOnboarding, "")] : [])]
        );
      }

      const body: Record<string, unknown> = {
        ...(name !== undefined ? { name } : {}),
        ...(topic !== undefined ? { topic } : {}),
        ...(slowmode_seconds !== undefined
          ? { rate_limit_per_user: slowmode_seconds }
          : {}),
        ...(nsfw !== undefined ? { nsfw } : {}),
        ...(parentId !== undefined ? { parent_id: parentId } : {}),
        ...(move.sync ? { permission_overwrites: move.overwrites } : {}),
        ...settings.body,
      };
      if (into) {
        const gate = gateMove({
          tool: "update_channel",
          grants: opens,
          moved: [{ channel: into.channel, overwrites: move.overwrites }],
          category: into.category,
          args: { channel: target.id, change: body },
          confirmToken: confirm_token,
          note: `It would change ${changes.join(", ")}. With sync_permissions false the channel keeps its own permissions and stays as hidden as it is.`,
        });
        if (gate) return gate;
      }
      const since = beforeChange();
      const read = await channelNow(rest, target.id);
      const before = read ?? (target as unknown as Record<string, unknown>);
      if (!THREAD_TYPES.includes(target.type)) compareKept(rest, guildId, [read]);
      const after = (await rest.patch(Routes.channel(target.id), {
        body,
        reason: "Updated via discord-mcp",
      })) as Record<string, unknown> | undefined;
      await keepChannel(rest, guildId, since, after, "permission_overwrites" in body);

      const fieldKeys = Object.keys(body).filter((k) => k !== "permission_overwrites");
      const recorded = await recordChange(rest, guildId, "update_channel", [
        {
          op: "updated",
          kind: target.type === 4 ? "category" : "channel",
          id: target.id,
          name: target.name ?? target.id,
          channelType: target.type,
          fields: Object.fromEntries(
            fieldKeys.map((k) => [k, { before: before[k] ?? null, after: after?.[k] ?? body[k] }])
          ),
          ...(move.sync && move.overwrites
            ? {
                overwrites: {
                  before: (overwritesBefore ?? []).map((o) => ({ ...o, type: Number(o.type) })),
                  after: move.overwrites.map((o) => ({ ...o, type: Number(o.type) })),
                },
              }
            : {}),
        } as Parameters<typeof recordChange>[3][number],
      ]);
      return ok(
        `Updated ${channelLabel(target)}: ${changes.join(", ")}.` + undoNote(recorded),
        {
          id: target.id,
          changed: changes,
          ...(syncTo !== undefined && target.type !== 4 ? { synced: move.sync } : {}),
          ...changeData(recorded),
        },
        [
          ...moveWarnings,
          ...(leavesOnboarding.length > 0 ? [onboardingLeft(leavesOnboarding)] : []),
          ...(recorded.warning ? [recorded.warning] : []),
        ]
      );
    })
  );

  server.registerTool(
    "archive_channel",
    {
      title: "Archive channel",
      description:
        "Put a channel away instead of deleting it. It moves into an Archive " +
        "category that members cannot see, keeps every message, and follows that " +
        "category's permissions, so it is hidden and read-only; admins can still " +
        "read it. The category is made, hidden, the first time; if the server " +
        "already has a visible one by that name, the channel is visible there " +
        `too, and the result says so. ${MOVE_ASKS}: ${CONFIRM_STEPS}. The ` +
        "result's change_id lets undo_change put the channel back where it was, " +
        "with its own permissions. Supports dry_run.",
      inputSchema: {
        channel: z.string().describe("Channel name or ID. Not a category or a thread."),
        guild: guildParam,
        archive_category: z.string().min(1).max(100).optional()
          .describe('The category to archive into, by name or ID. Default "Archive", made when there is none.'),
        dry_run: dryRunParam,
        confirm_token: confirmTokenParam,
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
    },
    guarded(async ({ channel, guild, archive_category, dry_run, confirm_token }) => {
      const { rest, guildId } = await enter(config, guild);
      const target = await resolveChannel(rest, guildId, channel);
      const label = channelLabel(target);
      if (target.type === 4) {
        return fail(
          `${quoted(target.name)} is a category. Archive its channels one at a time; the empty category can then be deleted.`,
          { error_kind: "validation" }
        );
      }
      if (THREAD_TYPES.includes(target.type)) {
        return fail(`${label} is a thread. update_thread with archived true archives a thread.`, { error_kind: "validation" });
      }
      const perms = await botPermissions(rest, guildId);
      requirePermissions(perms, [[P.ManageChannels, "Manage Channels"], [P.ManageRoles, "Manage Roles"]], "in this server");

      const wanted = (archive_category ?? "Archive").trim();
      const archivesIn = (list: GuildChannelLite[]) =>
        list.filter((c) => c.type === 4 && (c.id === wanted || (c.name ?? "").toLowerCase() === wanted.toLowerCase()));
      // The channel and the category are read this moment. Only when the kept
      // list has no such category is the whole list, so a second one is not
      // made beside one somebody just made. Calls that would make it take
      // turns: several channels archived at once share the one made first.
      const archiveIt = async (makes: boolean) => {
        const kept = archivesIn(await getChannels(rest, guildId));
        if (kept.length === 0 && !makes) return undefined;
        const all = (kept.length > 0
          ? await channelsWithNow(rest, guildId, target.id, kept.find((c) => c.id === wanted)?.id ?? kept[0].id)
          : await getChannels(rest, guildId, "fresh")) as unknown as Array<ChannelForMove & { position?: number }>;
        const inServer = all.filter((c) => !THREAD_TYPES.includes(c.type));
        const categories = inServer.filter((c) => c.type === 4);
        const named = categories.filter((c) => (c.name ?? "").toLowerCase() === wanted.toLowerCase());
        if (named.length > 1 && !categories.some((c) => c.id === wanted)) {
          return fail(
            `${named.length} categories are named ${quoted(wanted)}. Pass archive_category with the ID of the one to use: ` +
              `${named.map((c) => c.id).join(", ")}.`,
            { error_kind: "ambiguous", candidates: named.map((c) => ({ id: c.id, name: c.name })) }
          );
        }
        let archive = categories.find((c) => c.id === wanted) ?? named[0];
        if (archive && target.parent_id === archive.id) {
          return ok(`${label} is already in ${quoted(archive.name)}. Nothing was changed.`, { id: target.id, archived: true, changed: false });
        }
        if (archive && inServer.filter((c) => c.parent_id === archive!.id).length >= 50) {
          return fail(
            `${quoted(archive.name)} already holds 50 channels, Discord's limit for a category. Pass archive_category with another name, and it is made.`,
            { error_kind: "server_limit" }
          );
        }
        if (!archive) {
          if (inServer.length >= 500) {
            return fail("This server already has 500 channels, Discord's limit (categories included), so no Archive category can be made.", { error_kind: "server_limit" });
          }
          if (categories.length >= 50) {
            return fail("This server already has 50 categories, Discord's limit, so no Archive category can be made. Pass archive_category with an existing one.", { error_kind: "server_limit" });
          }
        }

        const botUser = await getBotUser(rest);
        // A new Archive category: hidden from @everyone and read-only, with the
        // bot keeping its own access so it can bring a channel back later.
        const archiveOverwrites = archive
          ? undefined
          : patchOverwrites([], { privacy: { private: true, roles: [] }, send: { readOnly: true, postingRoles: [] } }, {
              guildId,
              botUserId: botUser.id,
              gateBits: gateBitsFor("category"),
              settable: perms,
            }).overwrites;
        const parentForDecision: ChannelForMove =
          archive ?? { id: "new", name: wanted, type: 4, permission_overwrites: archiveOverwrites };
        const current = all.find((c) => c.id === target.id) ?? (target as unknown as ChannelForMove);
        const move = decideMove(current, parentForDecision, all, guildId, true, perms);
        if (move.refusal) return fail(move.refusal.replace("Nothing was moved.", "Nothing was archived."), { error_kind: "permission" });
        const willBeHidden = hiddenFromEveryone(parentForDecision.permission_overwrites, guildId);
        const visibleNote = willBeHidden
          ? []
          : [
              hiddenFromEveryone(current.permission_overwrites, guildId)
                ? `Until now ${label} was hidden from members by its permissions. Those of ${quoted(archive?.name ?? wanted)}, which it follows there, do not hide it.`
                : `${quoted(archive?.name ?? wanted)} is visible to members, so ${label} stays visible too, with that category's permissions.`,
            ];

        const leavesOnboarding = await hidesFromOnboarding(rest, guildId, await getRoles(rest, guildId), [
          { id: target.id, name: target.name, type: target.type, before: current.permission_overwrites ?? [], after: parentForDecision.permission_overwrites ?? [] },
        ]);

        const taken = [{ channel: current, overwrites: move.overwrites }];
        const opens = archive ? await accessFromMove(rest, guildId, all, taken) : noGrants();

        if (dry_run) {
          return ok(
            `Dry run: would ${archive ? "" : `make the hidden category ${quoted(wanted)} and `}move ${label} into ` +
              `${quoted(archive?.name ?? wanted)}, following its permissions. ` +
              (hasGrants(opens) ? `That would let people who cannot now ${grantPhrase(opens)}, so it needs confirming. ` : "") +
              "Nothing was changed.",
            { executed: false, archive_category: archive ? { id: archive.id, name: archive.name } : { name: wanted, new: true }, hidden: willBeHidden },
            [...visibleNote, ...(leavesOnboarding.length > 0 ? [onboardingRisk(leavesOnboarding, "")] : [])]
          );
        }

        const gate = gateMove({
          tool: "archive_channel",
          grants: opens,
          moved: taken,
          category: quoted(archive?.name ?? wanted),
          args: { channel: target.id, archive: archive?.id ?? null },
          confirmToken: confirm_token,
          note: `${quoted(archive?.name ?? wanted)} is not hidden from everyone. Another archive_category, named anew, is made hidden.`,
        });
        if (gate) return gate;

        if (!archive && !makes) return undefined;
        if (!archive) {
          const since = beforeChange();
          const made = (await rest.post(Routes.guildChannels(guildId), {
            body: { name: wanted, type: 4, permission_overwrites: archiveOverwrites },
            reason: "Archive category made via discord-mcp",
          })) as ChannelForMove;
          await keepChannel(rest, guildId, since, made, true);
          archive = { ...made, permission_overwrites: made.permission_overwrites ?? archiveOverwrites };
        }
        const overwrites = (archive.permission_overwrites ?? []).map(({ id, type, allow, deny }) => ({ id, type, allow, deny }));
        const since = beforeChange();
        const read = await channelNow(rest, target.id);
        const before = read ?? (target as unknown as Record<string, unknown>);
        compareKept(rest, guildId, [read]);
        const after = (await rest
          .patch(Routes.channel(target.id), {
            body: { parent_id: archive.id, permission_overwrites: overwrites },
            reason: "Archived via discord-mcp",
          })
          .catch((err: unknown) => {
            if (archiveOverwrites) addResultNote(`The hidden category ${quoted(wanted)} was made for it and stays, empty, for the next channel archived.`);
            throw err;
          })) as Record<string, unknown> | undefined;
        await keepChannel(rest, guildId, since, after, true);

        // Undo puts the channel back: its category, place, and permissions.
        // A category made here stays, for the next channel archived.
        const recorded = await recordChange(rest, guildId, "archive_channel", [
          {
            op: "updated",
            kind: "channel",
            id: target.id,
            name: target.name ?? target.id,
            channelType: target.type,
            fields: {
              parent_id: { before: before.parent_id ?? null, after: archive.id },
              position: { before: before.position ?? null, after: after?.position ?? before.position ?? null },
            },
            overwrites: {
              before: ((before.permission_overwrites as ChannelForMove["permission_overwrites"]) ?? []).map((o) => ({ ...o, type: Number(o.type) })),
              after: overwrites.map((o) => ({ ...o, type: Number(o.type) })),
            },
          } as RecordEntry,
        ]);
        const hiddenNow = hiddenFromEveryone(overwrites, guildId);
        return ok(
          `Archived ${label} in ${quoted(archive.name ?? wanted)}${hiddenNow ? ": members no longer see it, and its messages are kept" : ""}.` +
            undoNote(recorded),
          {
            id: target.id,
            archived: true,
            archive_category: { id: archive.id, name: archive.name ?? wanted, ...(archiveOverwrites ? { new: true } : {}) },
            hidden: hiddenNow,
            ...changeData(recorded),
          },
          [
            ...(hiddenNow ? [] : visibleNote),
            ...(leavesOnboarding.length > 0 ? [onboardingLeft(leavesOnboarding)] : []),
            ...(recorded.warning ? [recorded.warning] : []),
          ]
        );
      };
      return (await archiveIt(dry_run === true)) ?? (await inTurn(`archive:${guildId}`, () => archiveIt(true)))!;
    })
  );

  server.registerTool(
    "delete_channel",
    {
      title: "Delete channel",
      description:
        "Delete a channel or category. Deleting a channel permanently deletes " +
        "every message in it; archive_channel hides it and keeps them. Safe to " +
        "call directly: the first call deletes nothing and returns a preview plus " +
        "a confirm_token, and the deletion only happens when the call is repeated " +
        "with that token. Show the user the preview. Deleting a category leaves " +
        "its channels in place, uncategorized.",
      inputSchema: {
        channel: z.string().describe("Channel or category name or ID."),
        guild: guildParam,
        reason: reasonParam,
        dry_run: dryRunParam,
        confirm_token: confirmTokenParam,
      },
      annotations: { readOnlyHint: false, destructiveHint: true },
    },
    guarded(async ({ channel, guild, reason, dry_run, confirm_token }) => {
      const { rest, guildId } = await enter(config, guild);
      const target = await resolveChannel(rest, guildId, channel);
      const kind = CHANNEL_TYPE_LABELS[target.type] ?? `type ${target.type}`;
      // As a person reads it, since the confirmation dialog shows it too:
      // "the text channel #general", "the voice channel Lounge".
      const what =
        target.type === 4
          ? `the category ${quoted(target.name)}`
          : `the ${kind} channel ${target.type === 2 || target.type === 13 ? quoted(target.name) : `#${plainText(target.name)}`}`;

      const perms = await botPermissions(rest, guildId, target);
      requirePermissions(
        perms,
        [[P.ManageChannels, "Manage Channels"]],
        `for ${quoted(target.name)}`
      );

      let childNote = "";
      const siblings = await getChannels(rest, guildId);
      if (target.type === 4) {
        const children = siblings.filter(
          (c) => c.parent_id === target.id
        );
        childNote =
          children.length > 0
            ? ` Its ${children.length} channel(s) survive and become uncategorized.`
            : "";
      }

      const gate = gateDestructive({
        tool: "delete_channel",
        args: { channel: target.id },
        dryRun: dry_run,
        confirmToken: confirm_token,
        previewSummary:
          `Would delete ${what} (${target.id}).` +
          (target.type === 4
            ? childNote
            : " Every message in it is lost forever. archive_channel hides it instead and keeps the messages.") ,
        // The id only where the name alone does not say which one.
        dialogSummary:
          `Would delete ${what}${siblings.some((c) => c.id !== target.id && plainText(c.name) === plainText(target.name)) ? ` (${target.id})` : ""}.` +
          (target.type === 4 ? childNote : " Every message in it is lost forever."),
        previewDetails: { id: target.id, name: target.name, type: kind },
        state: { name: target.name },
      });
      if (gate) return gate;

      // A full copy first, for undo_change to recreate it from.
      const snapshot = (await channelNow(rest, target.id)) ?? (target as unknown as Record<string, unknown>);
      const children =
        target.type === 4
          ? (await getChannels(rest, guildId)).filter((c) => c.parent_id === target.id).map((c) => c.id)
          : [];
      let settings: string[] = [];
      try {
        const g = (await rest.get(Routes.guild(guildId))) as unknown as Record<string, unknown>;
        settings = ["system_channel_id", "afk_channel_id", "safety_alerts_channel_id"].filter((f) => g[f] === target.id);
      } catch {
        settings = [];
      }

      const since = beforeChange();
      await rest.delete(Routes.channel(target.id), {
        reason: reason ?? "Deleted via discord-mcp",
      });
      // Discord takes the channels of a deleted category out of it.
      if (target.type === 4) invalidateGuildCaches(guildId);
      else channelsChanged(rest, guildId, since, [], [target.id]);

      const entry: RecordEntry = {
        op: "deleted",
        kind: target.type === 4 ? "category" : "channel",
        id: target.id,
        name: target.name ?? target.id,
        snapshot,
        ...(target.type === 4 ? { children } : {}),
        settings,
        notes: target.type === 4 ? [] : ["Its messages, threads, pins, invites, and webhooks cannot be brought back."],
      };
      const recorded = await recordChange(rest, guildId, "delete_channel", [entry]);
      return ok(
        `Deleted ${what}.` + undoNote(recorded),
        { deleted: true, id: target.id, ...changeData(recorded) },
        recorded.warning ? [recorded.warning] : []
      );
    })
  );

  server.registerTool(
    "update_role",
    {
      title: "Update role",
      description:
        "Edit a role's name, color (solid, gradient, or holographic), icon, " +
        "hoist, mentionable flag, or permissions. Passing preset and/or " +
        "permissions replaces the " +
        "role's permission set with the named bundle plus listed names. " +
        "Only passed fields change. Supports dry_run. A permission change " +
        `that would give the role ${POWER_EXAMPLES}, or let it see channels ` +
        `it cannot see now, needs confirming: ${CONFIRM_STEPS}. ` +
        "Role \"@everyone\" takes permissions only, and any change to it needs " +
        "confirming, since every member holds it.",
      inputSchema: {
        role: z.string().describe("Role name or ID, or @everyone."),
        guild: guildParam,
        name: z.string().min(1).max(100).optional().describe("New role name."),
        color: z.string().optional().describe("Hex color like #00b0f4."),
        hoist: z.boolean().optional().describe("Show members with this role as their own group in the member list."),
        mentionable: z.boolean().optional().describe("Whether anyone can @mention the role."),
        preset: z.enum(["none", "member", "moderator", "admin"]).optional().describe("A vetted permission bundle: none, member, moderator, or admin (admin never includes Administrator). The role's permissions become the bundle plus any names in permissions."),
        permissions: z.array(z.string()).optional().describe("Permission names, like manage_messages or ban_members. The role's permissions are replaced with these, plus the preset's when one is given."),
        ...roleAppearanceFields,
        dry_run: dryRunParam,
        confirm_token: confirmTokenParam,
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    guarded(async ({
      role,
      guild,
      name,
      color,
      hoist,
      mentionable,
      preset,
      permissions,
      secondary_color,
      holographic,
      icon_url,
      icon_file,
      icon_emoji,
      dry_run,
      confirm_token,
    }) => {
      const { rest, guildId } = await enter(config, guild);
      const { role: target, warnings } = await resolveManageableRole(
        rest,
        guildId,
        role,
        "allow"
      );
      const isEveryone = target.id === guildId;

      const changingPerms = preset !== undefined || permissions !== undefined;
      const look = { color, secondary_color, holographic, icon_url, icon_file, icon_emoji };
      if (isEveryone && (name !== undefined || color !== undefined || hoist !== undefined || mentionable !== undefined || hasRoleAppearance(look))) {
        return fail(
          "Only the permissions of @everyone can change: it has no name, color, icon, or place in the member list of its own. Nothing was changed."
        );
      }
      if (
        name === undefined &&
        color === undefined &&
        hoist === undefined &&
        mentionable === undefined &&
        !changingPerms &&
        !hasRoleAppearance(look)
      ) {
        return fail("Pass at least one field to change.");
      }
      const appearance = await roleAppearanceBody(rest, guildId, look, target);
      if (!appearance.ok) return fail(appearance.reason);

      let bits: bigint | undefined;
      if (changingPerms) {
        bits = PERMISSION_PRESETS[preset ?? "none"];
        if (permissions && permissions.length > 0) {
          const parsed = parsePermissionNames(permissions);
          if (parsed.unknown.length > 0) {
            return fail(
              `Unknown permission name(s): ${parsed.unknown.join(", ")}.`,
              { valid_names: listPermissionNames() }
            );
          }
          bits |= parsed.bits;
        }
        const botPerms = await botPermissions(rest, guildId);
        if (botPerms !== ALL_PERMISSIONS) {
          const beyond = bits & ~botPerms;
          if (beyond !== 0n) {
            return fail(
              "The new permission set includes permissions the bot itself " +
                `lacks: ${permissionWords(beyond).join(", ")}. Discord ` +
                "rejects that."
            );
          }
        }
        // A permission Discord has that this version has no name for cannot
        // be asked for or against, so the role keeps whatever it has of
        // those rather than losing them unseen.
        bits |= BigInt(target.permissions) & ~ALL_PERMISSIONS;
      }

      const changes: string[] = [];
      if (name !== undefined) changes.push(`name to "${name}"`);
      if (color !== undefined) changes.push(`color to #${parseHexColor(color).toString(16).padStart(6, "0")}`);
      changes.push(...appearance.changes);
      if (hoist !== undefined) changes.push(`hoist to ${hoist}`);
      if (mentionable !== undefined) changes.push(`mentionable to ${mentionable}`);
      if (bits !== undefined)
        changes.push(`permissions (${describePermissions(bits).length} granted)`);

      // What the new permissions hand to whoever holds the role, alone or
      // next to another role.
      let leavesOnboarding: Awaited<ReturnType<typeof hidesFromOnboarding>> = [];
      if (bits !== undefined) {
        const scene = await loadScene(rest, guildId);
        const changed: Scene = {
          ...scene,
          roles: scene.roles.map((r) => (r.id === target.id ? { ...r, permissions: bits!.toString() } : r)),
        };
        // grantsForRoleChange takes no role for @everyone.
        const grants = grantsForRoleChange(scene, changed, isEveryone ? undefined : target.id);
        // Every member holds @everyone, so any change to what it may do,
        // taking away as well as giving, is shown before it is made.
        const before = BigInt(target.permissions);
        const lost = isEveryone ? permissionWords(before & ~bits) : [];
        const gained = isEveryone ? permissionWords(bits & ~before) : [];
        // Without View Channels for everyone, a channel that allows it on its
        // own stays visible and the rest are hidden.
        if (isEveryone && (before & ~bits & PermissionFlagsBits.ViewChannel) !== 0n) {
          leavesOnboarding = await hidesFromOnboarding(
            rest,
            guildId,
            scene.roles,
            scene.channels.map((c) => ({ id: c.id, name: c.name, type: c.type, before: c.permission_overwrites ?? [], after: c.permission_overwrites ?? [] })),
            changed.roles
          );
        }
        if (isEveryone && !hasGrants(grants) && (lost.length > 0 || gained.length > 0)) {
          const gate = gateDestructive({
            tool: "update_role",
            args: { role: target.id, permissions: bits.toString() },
            dryRun: dry_run,
            confirmToken: confirm_token,
            previewSummary:
              "Would change what every member of the server may do (the @everyone role). " +
              [gained.length > 0 ? `Turned on: ${gained.join(", ")}.` : "", lost.length > 0 ? `Turned off: ${lost.join(", ")}.` : ""]
                .filter(Boolean)
                .join(" ") +
              " Roles and channel settings that allow more still apply." +
              (leavesOnboarding.length > 0 ? ` ${onboardingRisk(leavesOnboarding, "")}` : ""),
            previewDetails: { role: { id: target.id, name: "@everyone" }, gained, lost },
            state: { was: target.permissions },
          });
          if (gate) return gate;
        }
        if (hasGrants(grants)) {
          const hidden = hiddenNote(rest, guildId, scene);
          const gate = gateDestructive({
            tool: "update_role",
            args: {
              role: target.id,
              name: name ?? null,
              color: color ?? null,
              hoist: hoist ?? null,
              mentionable: mentionable ?? null,
              secondary_color: secondary_color ?? null,
              holographic: holographic ?? null,
              icon_url: icon_url ?? null,
              icon_file: icon_file ?? null,
              icon_emoji: icon_emoji ?? null,
              permissions: bits.toString(),
              grants: grantsKey(grants),
            },
            dryRun: dry_run,
            confirmToken: confirm_token,
            previewSummary: isEveryone
              ? `Would change what every member of the server may do (the @everyone role), so that everyone can ${grantPhrase(grants)}.` +
                (lost.length > 0 ? ` Turned off for everyone: ${lost.join(", ")}.` : "") +
                (leavesOnboarding.length > 0 ? ` ${onboardingRisk(leavesOnboarding, "")}` : "")
              : `Would change the permissions of the role ${quoted(target.name)} so that people with it can ` +
                `${grantPhrase(grants)}.${holdersPhrase(await roleMemberCount(rest, guildId, target.id))}`,
            ...(hidden ? { note: hidden } : {}),
            dialogLines: grantLines(grants),
            previewDetails: {
              role: { id: target.id, name: target.name },
              changes,
              grants: grantLines(grants),
            },
            state: { was: target.permissions },
          });
          if (gate) return gate;
        }
      }

      if (dry_run) {
        return ok(
          `Dry run: would change ${changes.join(", ")} on ${quoted(target.name)}. ` +
            "Nothing was changed.",
          { executed: false },
          warnings
        );
      }

      const roleBody: Record<string, unknown> = {
        ...(name !== undefined ? { name } : {}),
        ...(color !== undefined && !appearance.setsColors ? { color: parseHexColor(color) } : {}),
        ...appearance.body,
        ...(hoist !== undefined ? { hoist } : {}),
        ...(mentionable !== undefined ? { mentionable } : {}),
        ...(bits !== undefined ? { permissions: bits.toString() } : {}),
      };
      const roleBefore = {
        ...(((await rest.get(Routes.guildRoles(guildId))) as Array<Record<string, unknown>>).find((r) => r.id === target.id) ??
          (target as unknown as Record<string, unknown>)),
      };
      // The icon is saved now: once replaced, Discord no longer serves it.
      Object.assign(roleBefore, await savedImageBefore("role", guildId, target.id, Object.keys(roleBody), roleBefore));
      const roleAfter = (await rest.patch(Routes.guildRole(guildId, target.id), {
        body: roleBody,
        reason: "Updated via discord-mcp",
      })) as Record<string, unknown> | undefined;
      // A role's permissions decide which channels the bot sees.
      if (bits !== undefined) invalidateGuildCaches(guildId);
      else invalidateRoles(guildId);

      const recorded = await recordChange(rest, guildId, "update_role", [
        {
          op: "updated",
          kind: "role",
          id: target.id,
          name: target.name ?? target.id,
          fields: Object.fromEntries(
            Object.keys(roleBody).map((k) => [k, { before: roleBefore[k] ?? null, after: roleAfter?.[k] ?? roleBody[k] }])
          ),
        },
      ]);
      return ok(
        `Updated role ${quoted(target.name)}: ${changes.join(", ")}.` + undoNote(recorded),
        { id: target.id, changed: changes, ...changeData(recorded) },
        [
          ...warnings,
          ...(leavesOnboarding.length > 0 ? [onboardingLeft(leavesOnboarding)] : []),
          ...(recorded.warning ? [recorded.warning] : []),
        ]
      );
    })
  );

  server.registerTool(
    "delete_role",
    {
      title: "Delete role",
      description:
        "Delete a role. Members holding it lose it, and its permission settings " +
        "in every channel are removed, which can change who sees or posts there. " +
        "Safe to call directly: the first call deletes nothing and returns a " +
        "preview plus a confirm_token, and the deletion only happens when the " +
        "call is repeated with that token.",
      inputSchema: {
        role: z.string().describe("Role name or ID."),
        guild: guildParam,
        reason: reasonParam,
        dry_run: dryRunParam,
        confirm_token: confirmTokenParam,
      },
      annotations: { readOnlyHint: false, destructiveHint: true },
    },
    guarded(async ({ role, guild, reason, dry_run, confirm_token }) => {
      const { rest, guildId } = await enter(config, guild);
      const { role: target } = await resolveManageableRole(
        rest,
        guildId,
        role
      );

      const twin = (await getRoles(rest, guildId)).some((r) => r.id !== target.id && plainText(r.name) === plainText(target.name));
      const gate = gateDestructive({
        tool: "delete_role",
        args: { role: target.id },
        dryRun: dry_run,
        confirmToken: confirm_token,
        previewSummary:
          `Would delete the role ${quoted(target.name)}. Members holding it lose it; channel ` +
          "overrides referencing it are removed.",
        dialogSummary:
          `Would delete the role ${quoted(target.name)}${twin ? ` (${target.id})` : ""}. ` +
          "Everyone who has it loses it, and its settings in channels are removed.",
        previewDetails: { id: target.id, name: target.name },
        state: { name: target.name },
      });
      if (gate) return gate;

      // A full copy first, for undo_change to recreate it from: its
      // settings, who has it, and its permission settings in channels.
      const allRoles = (await rest.get(Routes.guildRoles(guildId))) as Array<Record<string, unknown>>;
      const roleSnapshot = allRoles.find((r) => r.id === target.id) ?? (target as unknown as Record<string, unknown>);
      let holders: { members: string[] | null; count: number | null; note?: string };
      try {
        const counts = (await rest.get(Routes.guildRoleMemberCounts(guildId))) as Record<string, number>;
        holders = (counts[target.id] ?? 0) === 0 ? { members: [], count: 0 } : await roleHolders(rest, guildId, target.id);
      } catch {
        holders = await roleHolders(rest, guildId, target.id);
      }
      const roleOverwrites = (await getChannels(rest, guildId)).flatMap((c) => {
        const o = (c.permission_overwrites ?? []).find((x) => x.id === target.id);
        return o ? [{ channel_id: c.id, allow: o.allow, deny: o.deny }] : [];
      });

      await rest.delete(Routes.guildRole(guildId, target.id), {
        reason: reason ?? "Deleted via discord-mcp",
      });
      invalidateGuildCaches(guildId);

      const recorded = await recordChange(rest, guildId, "delete_role", [
        {
          op: "deleted",
          kind: "role",
          id: target.id,
          name: target.name ?? target.id,
          snapshot: roleSnapshot,
          members: holders.members,
          memberCount: holders.count,
          below: rolesBelow(allRoles as unknown as Array<{ id: string; position: number }>, target.id, guildId),
          overwrites: roleOverwrites,
          notes: [
            ...(roleSnapshot.icon ? ["Its icon image cannot be brought back."] : []),
            ...(holders.note ? [holders.note] : []),
          ],
        },
      ]);
      return ok(
        `Deleted the role ${quoted(target.name)}.` + undoNote(recorded),
        { deleted: true, id: target.id, ...changeData(recorded) },
        recorded.warning ? [recorded.warning] : []
      );
    })
  );

  server.registerTool(
    "edit_message",
    {
      title: "Edit message",
      description:
        "Edit a message the bot itself sent, or one posted through one of " +
        "the server's webhooks (that needs Manage Webhooks). Discord does " +
        "not allow editing anyone else's messages, no matter the permission " +
        "level. A message sent as a Components V2 layout stays one: edit it " +
        "with components, never with content or embeds.",
      inputSchema: {
        channel: z.string().describe("Channel name or ID."),
        guild: guildParam,
        message_id: messageIdParam,
        content: z.string().min(1).max(2000).optional().describe("The new text, replacing the message's current text."),
        embeds: embedsParam,
        components: componentsParam,
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    guarded(async ({ channel, guild, message_id, content, embeds, components }) => {
      // Everything decidable from the arguments alone is decided first, so a
      // malformed call costs no API requests.
      const layout = components as ComponentBlock[] | undefined;
      if (content === undefined && embeds === undefined && layout === undefined) {
        return fail("Pass content, embeds, or components to change.");
      }
      if (layout && (content !== undefined || embeds !== undefined)) {
        return fail(
          "components cannot be combined with content or embeds. A " +
            "Components V2 message renders neither."
        );
      }

      let compiled: ReturnType<typeof compileComponents> | undefined;
      if (layout) {
        compiled = compileComponents(layout);
        if (!compiled.ok) return fail(compiled.reason);
      }
      // An empty list is a real edit: it takes the embeds off.
      const cards = embeds !== undefined ? mapEmbeds(embeds) : undefined;

      const { rest, guildId } = await enter(config, guild);
      const target = await resolveChannel(
        rest,
        guildId,
        channel,
        TEXT_BEARING_TYPES
      );

      const message = (await rest.get(
        Routes.channelMessage(target.id, message_id)
      )) as APIMessage;
      const botUser = await getBotUser(rest);
      // A webhook's message is edited through the webhook itself, with its
      // token, which Discord hands to a bot that may manage webhooks.
      let hook: APIWebhook | undefined;
      if (message.webhook_id && message.author.id !== botUser.id) {
        hook = await webhookForEdit(rest, message.webhook_id, message.author.username);
      } else if (message.author.id !== botUser.id) {
        return fail(
          "That message was sent by " +
            `${quoted(message.author.global_name ?? message.author.username)}, not ` +
            "the bot. Discord only allows editing your own messages."
        );
      }

      // The Components V2 flag is decided when a message is sent and can
      // never be added or removed afterward, so the two kinds of message
      // are not interchangeable. Both mismatches are caught here, where the
      // message is already in hand, rather than left to a bare 400.
      const isV2 = ((message.flags ?? 0) & COMPONENTS_V2_FLAG) !== 0;
      if (isV2 && !layout) {
        return fail(
          "That message was sent as a Components V2 layout, so it renders " +
            "neither content nor embeds. Edit it with components instead."
        );
      }
      if (!isV2 && layout) {
        return fail(
          "That message was sent as an ordinary message, and Discord does " +
            "not allow adding the Components V2 flag to an existing " +
            "message. Send a new message with components and delete this one."
        );
      }

      // An edit sends no files, so a picture can only point at one the
      // message already has.
      const lost = embedFilesProblem(embeds, messageFileNames(message), {
        some: "Use one of those exact names, or an http or https link; an edit cannot add a file.",
        none: "An edit cannot add a file. Use an http or https link, or send a new message with the file.",
      });
      if (lost) return fail(`Nothing was changed. ${lost}`);

      const body = {
        ...(content !== undefined ? { content } : {}),
        ...(cards ? { embeds: cards } : {}),
        ...(compiled?.ok ? { components: compiled.components } : {}),
        // Discord works out an edited message's mentions afresh, and without
        // this it does so with its defaults, whatever the message was sent
        // with: an edit could turn plain text into an @everyone mention.
        // Edits mention nobody, like sends do unless asked.
        allowed_mentions: { parse: [] as string[] },
      };
      if (hook?.token) {
        // Messages in a thread are addressed through the thread's parent
        // webhook, with the thread named in the query. Components are
        // ignored unless asked for; ours are all non-interactive, which
        // Discord allows on any webhook.
        const query = new URLSearchParams();
        if (THREAD_TYPES.includes(target.type)) query.set("thread_id", target.id);
        if (compiled?.ok) query.set("with_components", "true");
        await rest.patch(Routes.webhookMessage(hook.id, hook.token, message_id), {
          body,
          query,
          auth: false,
        });
        return ok(`Edited the message ${hook.name ? quoted(hook.name) : "the webhook"} posted in ${channelLabel(target)}.`, {
          id: message_id,
          channel: { id: target.id, name: target.name },
          webhook: { id: hook.id, name: hook.name },
        });
      }

      await rest.patch(Routes.channelMessage(target.id, message_id), { body });

      return ok(`Edited the bot's message in ${channelLabel(target)}.`, {
        id: message_id,
        channel: { id: target.id, name: target.name },
      });
    })
  );

  server.registerTool(
    "pin_message",
    {
      title: "Pin message",
      description:
        "Pin a message in a channel. Needs the Pin Messages permission " +
        "(split from Manage Messages in 2026). Channels hold at most 250 pins.",
      inputSchema: {
        channel: z.string().describe("Channel name or ID."),
        guild: guildParam,
        message_id: messageIdParam,
        reason: reasonParam,
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    guarded(async ({ channel, guild, message_id, reason }) => {
      const { rest, guildId } = await enter(config, guild);
      const target = await resolveChannel(
        rest,
        guildId,
        channel,
        TEXT_BEARING_TYPES
      );
      const perms = await botPermissions(rest, guildId, target);
      requirePermissions(
        perms,
        [[P.PinMessages, "Pin Messages"]],
        `in ${channelLabel(target)}`
      );

      await rest.put(Routes.channelMessagesPin(target.id, message_id), {
        reason: reason ?? "Pinned via discord-mcp",
      });
      return ok(`Pinned message ${message_id} in ${channelLabel(target)}.`, {
        pinned: true,
        id: message_id,
      });
    })
  );

  server.registerTool(
    "unpin_message",
    {
      title: "Unpin message",
      description:
        "Unpin a message from its channel. The message itself stays where it is.",
      inputSchema: {
        channel: z.string().describe("Channel name or ID."),
        guild: guildParam,
        message_id: messageIdParam,
        reason: reasonParam,
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    guarded(async ({ channel, guild, message_id, reason }) => {
      const { rest, guildId } = await enter(config, guild);
      const target = await resolveChannel(
        rest,
        guildId,
        channel,
        TEXT_BEARING_TYPES
      );
      const perms = await botPermissions(rest, guildId, target);
      requirePermissions(
        perms,
        [[P.PinMessages, "Pin Messages"]],
        `in ${channelLabel(target)}`
      );

      await rest.delete(Routes.channelMessagesPin(target.id, message_id), {
        reason: reason ?? "Unpinned via discord-mcp",
      });
      return ok(`Unpinned message ${message_id} in ${channelLabel(target)}.`, {
        pinned: false,
        id: message_id,
      });
    })
  );

  server.registerTool(
    "list_pinned_messages",
    {
      title: "List pinned messages",
      description: "Pinned messages in a channel, newest pin first.",
      inputSchema: {
        channel: z.string().describe("Channel name or ID."),
        guild: guildParam,
      },
      annotations: { readOnlyHint: true },
    },
    guarded(async ({ channel, guild }) => {
      const { rest, guildId } = await enter(config, guild);
      const target = await resolveChannel(
        rest,
        guildId,
        channel,
        TEXT_BEARING_TYPES
      );

      // Discord hands pins out 50 at a time and a channel can hold 250, so
      // every page is read.
      const items: Array<{ pinned_at: string; message: APIMessage }> = [];
      let before: string | undefined;
      let more = false;
      for (let page = 0; page < MAX_PIN_PAGES; page += 1) {
        const query = new URLSearchParams({ limit: "50" });
        if (before) query.set("before", before);
        const result = (await rest.get(Routes.channelMessagesPins(target.id), { query })) as {
          items?: Array<{ pinned_at: string; message: APIMessage }>;
          has_more?: boolean;
        };
        const batch = result.items ?? [];
        items.push(...batch);
        more = result.has_more === true;
        const oldest = batch[batch.length - 1]?.pinned_at;
        if (!more || !oldest) break;
        before = oldest;
      }

      const pins = items.map((item) => ({
        pinned_at: item.pinned_at,
        ...digestMessage(item.message),
      }));

      return ok(
        `${pins.length} pinned message(s) in ${channelLabel(target)}` + (more ? ", the most recently pinned; there are more." : "."),
        {
          channel: { id: target.id, name: target.name },
          pins,
          more,
        },
        writtenByPeople(pins)
      );
    })
  );

  server.registerTool(
    "set_voice_channel_status",
    {
      title: "Set voice channel status",
      description:
        "Set the short status line shown on a voice channel, a note about " +
        "what is happening in it right now, up to 500 characters. Pass an " +
        "empty status to clear it. This is the live status, not the topic. " +
        "Needs Set Voice Channel Status, Manage Channels, and Connect in " +
        "that channel.",
      inputSchema: {
        channel: z.string().describe("Voice channel name or ID."),
        guild: guildParam,
        status: z.string().max(500).describe("Status text. Empty clears it."),
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    guarded(async ({ channel, guild, status }) => {
      const { rest, guildId } = await enter(config, guild);
      const target = await resolveChannel(rest, guildId, channel, [2]);

      // Discord's rule: Set Voice Channel Status, plus Manage Channels for
      // anyone not connected to the channel, which is always the case for a
      // bot acting through this server. A denied Connect implicitly denies
      // Manage Channels in a voice channel, so Connect is needed too.
      const perms = await botPermissions(rest, guildId, target);
      requirePermissions(
        perms,
        [
          [P.SetVoiceChannelStatus, "Set Voice Channel Status"],
          [P.ManageChannels, "Manage Channels"],
          [P.Connect, "Connect"],
        ],
        `in ${channelLabel(target)}`
      );

      const clean = status.trim();
      await rest.put(`/channels/${target.id}/voice-status`, {
        body: { status: clean.length ? clean : null },
        reason: "Voice status set via discord-mcp",
      });

      return ok(
        clean.length
          ? `Set the status of ${channelLabel(target)} to ${quoted(clean, 500)}.`
          : `Cleared the status of ${channelLabel(target)}.`,
        {
          channel: { id: target.id, name: target.name },
          status: clean.length ? clean : null,
        }
      );
    })
  );
}
