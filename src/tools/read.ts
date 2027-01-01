import { z } from "zod";
import { channelLabel, joinWords, simulateRoleOrder } from "../discord/grants.js";
import { quoted } from "../discord/names.js";
import { Routes, PermissionFlagsBits } from "discord-api-types/v10";
import type {
  APIGuild,
  APIGuildMember,
  APIMessage,
  RESTGetAPIGuildMembersSearchResult,
  RESTGetAPIGuildMessagesSearchResult,
} from "discord-api-types/v10";
import type { McpServer } from "@modelcontextprotocol/server";
import type { ServerConfig } from "../config.js";
import {
  getBotUser,
  getChannels,
  getRoles,
  CHANNEL_TYPE_LABELS,
} from "../discord/guildData.js";
import { rankCandidates, resolveOne, type Resolvable, noSingleMatch } from "../discord/resolve.js";
import { compareRolesLowToHigh } from "../discord/preflight.js";
import { boostUnlocks, emojiSlots, missingUnlocks, soundSlots, stickerSlots } from "../discord/limits.js";
import { ok, fail } from "../envelope.js";
import { MEDIA_FILTERS, VERIFICATION_LEVELS, systemMessagesNow } from "./settings.js";

// A setting's value in the words update_server takes.
function settingName(table: Record<string, number>, value: number): string {
  return Object.entries(table).find(([, v]) => v === value)?.[0] ?? String(value);
}
import {
  enter,
  guarded,
  guildParam,
  resolveChannel,
  resolveMember,
  memberDisplayName,
  memberResolvable,
  messageIdParam,
  digestMessage,
  writtenByPeople,
  hiddenChannelSummary,
  TEXT_BEARING_TYPES,
  imagesHint,
} from "./common.js";

// Read-only tools. Everything in this file can be called
// freely; nothing here changes any state on Discord.

// Roles whose permission digests are worth surfacing. The full bitfield is
// sixty-plus flags of noise; these are the ones a human asks about.
const KEY_PERMISSIONS: Array<[bigint, string]> = [
  [PermissionFlagsBits.Administrator, "administrator"],
  [PermissionFlagsBits.ManageGuild, "manage server"],
  [PermissionFlagsBits.ManageRoles, "manage roles"],
  [PermissionFlagsBits.ManageChannels, "manage channels"],
  [PermissionFlagsBits.ManageMessages, "manage messages"],
  [PermissionFlagsBits.ManageWebhooks, "manage webhooks"],
  [PermissionFlagsBits.KickMembers, "kick members"],
  [PermissionFlagsBits.BanMembers, "ban members"],
  [PermissionFlagsBits.ModerateMembers, "timeout members"],
  [PermissionFlagsBits.MentionEveryone, "mention everyone"],
];

function permissionDigest(bitfield: string): string[] {
  const bits = BigInt(bitfield);
  if ((bits & PermissionFlagsBits.Administrator) !== 0n) {
    return ["administrator (implies everything)"];
  }
  return KEY_PERMISSIONS.filter(([bit]) => (bits & bit) !== 0n).map(
    ([, label]) => label
  );
}

export function registerReadTools(
  server: McpServer,
  config: ServerConfig
): void {
  server.registerTool(
    "get_server_overview",
    {
      title: "Get server overview",
      description:
        "Structured snapshot of a server: identity, member counts, boost status, " +
        "channel outline grouped by category, and role count. Use it to see what " +
        "a server contains. The outline holds only channels the bot can see; " +
        "hidden_from_bot says how many others exist when any do. A running pause " +
        "on invites or DMs is reported too, and so are the emoji, sticker, and " +
        "sound slots in use and what the boost level does not unlock yet (a " +
        "banner, role icons, and so on).",
      inputSchema: { guild: guildParam },
      annotations: { readOnlyHint: true },
    },
    guarded(async ({ guild }) => {
      const { rest, guildId } = await enter(config, guild);
      const [guildData, channels, sounds] = await Promise.all([
        rest.get(Routes.guild(guildId), {
          query: new URLSearchParams({ with_counts: "true" }),
        }) as Promise<APIGuild>,
        getChannels(rest, guildId),
        (rest.get(Routes.guildSoundboardSounds(guildId)) as Promise<{ items: unknown[] }>).catch(() => undefined),
      ]);
      // What the boost level allows and what is used of it, so work that
      // uploads or restyles knows the room it has before it starts.
      const features = guildData.features as string[];
      const emojiLimit = emojiSlots(guildData.premium_tier, features);
      const stickerLimit = stickerSlots(guildData.premium_tier, features);
      const soundLimit = soundSlots(guildData.premium_tier, features);
      const animatedEmoji = guildData.emojis.filter((e) => e.animated).length;
      const slots = {
        emoji_static: { used: guildData.emojis.length - animatedEmoji, limit: emojiLimit },
        emoji_animated: { used: animatedEmoji, limit: emojiLimit },
        stickers: { used: guildData.stickers?.length ?? 0, limit: stickerLimit },
        ...(sounds ? { sounds: { used: sounds.items.length, limit: soundLimit } } : {}),
      };
      const of = (x: { used: number; limit: number | null }) => (x.limit === null ? `${x.used}` : `${x.used} of ${x.limit}`);
      const missing = missingUnlocks(features, true);

      const byType: Record<string, number> = {};
      for (const c of channels) {
        const label = CHANNEL_TYPE_LABELS[c.type] ?? `type ${c.type}`;
        byType[label] = (byType[label] ?? 0) + 1;
      }

      const categories = channels
        .filter((c) => c.type === 4)
        .sort((a, b) => (a.position ?? 0) - (b.position ?? 0))
        .map((cat) => ({
          id: cat.id,
          name: cat.name,
          channels: channels
            .filter((c) => c.parent_id === cat.id)
            .sort((a, b) => (a.position ?? 0) - (b.position ?? 0))
            .map((c) => ({
              id: c.id,
              name: c.name,
              type: CHANNEL_TYPE_LABELS[c.type] ?? `type ${c.type}`,
            })),
        }));
      const uncategorized = channels
        .filter((c) => c.type !== 4 && !c.parent_id)
        .map((c) => ({
          id: c.id,
          name: c.name,
          type: CHANNEL_TYPE_LABELS[c.type] ?? `type ${c.type}`,
        }));

      const members = guildData.approximate_member_count ?? 0;
      const online = guildData.approximate_presence_count ?? 0;
      const hidden = hiddenChannelSummary(rest, guildId, channels);

      // A raid pause is a state of the whole server that nothing else here
      // shows, and the tool that lifts it is not one a model guesses from
      // "invites are not working". So a running pause is said, with the
      // tool's name.
      const incidents = guildData.incidents_data;
      const running = (t?: string | null) => (t && new Date(t).getTime() > Date.now() ? new Date(t).toISOString() : null);
      const invitesPaused = running(incidents?.invites_disabled_until);
      const dmsPaused = running(incidents?.dms_disabled_until);
      const paused = [
        invitesPaused ? `new invites are paused until ${invitesPaused}` : "",
        dmsPaused ? `DMs between members who are not friends are paused until ${dmsPaused}` : "",
      ].filter(Boolean);
      const flagged = Boolean(incidents?.raid_detected_at || incidents?.dm_spam_detected_at);

      // Categories are channels to Discord, but not to a person reading this.
      const channelCount = channels.filter((c) => c.type !== 4).length;
      return ok(
        `${quoted(guildData.name)}: ${members} members (${online} online), ` +
          `${channelCount} channel${channelCount === 1 ? "" : "s"} in ${categories.length} ` +
          `categor${categories.length === 1 ? "y" : "ies"}, ` +
          `${guildData.roles.length} roles, boost tier ${guildData.premium_tier}.` +
          ` Slots used: ${of(slots.emoji_static)} static emoji, ${of(slots.emoji_animated)} animated, ${of(slots.stickers)} stickers` +
          (slots.sounds ? `, ${of(slots.sounds)} sounds.` : ".") +
          (missing.length > 0 ? ` Not unlocked at this boost level: ${joinWords(missing)}.` : "") +
          (hidden.count ? ` ${hidden.count} more channel(s) are hidden from the bot.` : "") +
          (paused.length ? ` Right now ${paused.join(" and ")}; set_incident_actions changes that.` : ""),
        {
          id: guildData.id,
          name: guildData.name,
          description: guildData.description,
          owner_id: guildData.owner_id,
          members: { approximate: members, online_approximate: online },
          boost: {
            tier: guildData.premium_tier,
            count: guildData.premium_subscription_count ?? 0,
          },
          channel_counts: byType,
          categories,
          uncategorized,
          role_count: guildData.roles.length,
          emoji_count: guildData.emojis.length,
          slots,
          unlocked: boostUnlocks(features),
          features: guildData.features.slice(0, 10),
          // What update_server sets, in the words it takes.
          settings: {
            verification_level: settingName(VERIFICATION_LEVELS, guildData.verification_level),
            explicit_media_filter: settingName(MEDIA_FILTERS, guildData.explicit_content_filter),
            default_notifications: guildData.default_message_notifications === 1 ? "only_mentions" : "all_messages",
            system_channel_id: guildData.system_channel_id ?? null,
            system_messages: systemMessagesNow(Number(guildData.system_channel_flags ?? 0)),
            rules_channel_id: guildData.rules_channel_id ?? null,
            afk_channel_id: guildData.afk_channel_id ?? null,
            afk_timeout_seconds: guildData.afk_timeout,
          },
          ...(hidden.count === 0 ? {} : { hidden_from_bot: hidden }),
          ...(paused.length > 0 || flagged
            ? {
                incidents: {
                  invites_paused_until: invitesPaused,
                  dms_paused_until: dmsPaused,
                  raid_detected_at: incidents?.raid_detected_at ?? null,
                  dm_spam_detected_at: incidents?.dm_spam_detected_at ?? null,
                },
              }
            : {}),
        }
      );
    })
  );

  server.registerTool(
    "list_channels",
    {
      title: "List channels",
      description:
        "The channels in a server the bot can see, grouped by category, with " +
        "type and topic. Filter by type: text, voice, forum, stage, " +
        "announcement, category. A category with no channel the bot can see is listed in empty_categories. Channels the bot lacks View Channel on are " +
        "left out by Discord; hidden_from_bot says how many when any are.",
      inputSchema: {
        guild: guildParam,
        type: z
          .enum(["text", "voice", "forum", "stage", "announcement", "category"])
          .optional()
          .describe("Only return channels of this type."),
      },
      annotations: { readOnlyHint: true },
    },
    guarded(async ({ guild, type }) => {
      const { rest, guildId } = await enter(config, guild);
      const channels = await getChannels(rest, guildId);

      const typeFilter: Record<string, number[]> = {
        text: [0],
        voice: [2],
        forum: [15],
        stage: [13],
        announcement: [5],
        category: [4],
      };
      const wanted = type ? typeFilter[type] : undefined;
      const visible = channels.filter(
        (c) => !wanted || wanted.includes(c.type)
      );

      const catNames = new Map(
        channels.filter((c) => c.type === 4).map((c) => [c.id, c.name])
      );
      const listed = visible
        .filter((c) => c.type !== 4 || type === "category")
        .sort((a, b) => (a.position ?? 0) - (b.position ?? 0))
        .map((c) => ({
          id: c.id,
          name: c.name,
          type: CHANNEL_TYPE_LABELS[c.type] ?? `type ${c.type}`,
          category: c.parent_id ? catNames.get(c.parent_id) ?? null : null,
          ...(c.topic ? { topic: c.topic } : {}),
        }));

      // A category is named only through the channels in it, so one with
      // none the bot can see is listed on its own; otherwise it would not
      // show at all.
      const empty = type
        ? []
        : channels
            .filter((c) => c.type === 4 && !channels.some((x) => x.parent_id === c.id))
            .sort((a, b) => (a.position ?? 0) - (b.position ?? 0))
            .map((c) => ({ id: c.id, name: c.name }));
      const hidden = hiddenChannelSummary(rest, guildId, channels);
      return ok(
        `${listed.length} channel(s)` +
          (type ? ` of type ${type}` : "") +
          ` in this server.` +
          (empty.length
            ? ` ${empty.length === 1 ? "1 category has" : `${empty.length} categories have`} no channel the bot can see: ` +
              `${empty.slice(0, 10).map((c) => quoted(c.name)).join(", ")}${empty.length > 10 ? ", and more" : ""}.`
            : "") +
          (hidden.count ? ` ${hidden.count} more are hidden from the bot.` : ""),
        {
          channels: listed,
          ...(empty.length ? { empty_categories: empty } : {}),
          ...(hidden.count === 0 ? {} : { hidden_from_bot: hidden }),
        }
      );
    })
  );

  server.registerTool(
    "list_roles",
    {
      title: "List roles",
      description:
        "All roles in a server, highest first, with how many members hold " +
        "each, color (and gradient), icon, position, and a plain-language " +
        "digest of their key permissions.",
      inputSchema: { guild: guildParam },
      annotations: { readOnlyHint: true },
    },
    guarded(async ({ guild }) => {
      const { rest, guildId } = await enter(config, guild);
      const [roles, counts, botRoleIds, features] = await Promise.all([
        getRoles(rest, guildId),
        // Discord's own per-role counts (added December 2025). It leaves out
        // @everyone and roles nobody holds.
        (rest.get(Routes.guildRoleMemberCounts(guildId)) as Promise<Record<string, number>>).catch(() => undefined),
        getBotUser(rest)
          .then((bot) => rest.get(Routes.guildMember(guildId, bot.id)) as Promise<APIGuildMember>)
          .then((m) => m.roles)
          .catch(() => undefined),
        (rest.get(Routes.guild(guildId)) as Promise<APIGuild>).then((g) => g.features as string[]).catch(() => undefined),
      ]);
      // Which styles roles can have here, said before any restyling: an AI
      // asked for a themed look otherwise tries gradients and icons on every
      // role and learns from each refusal (seen live, eight refusals in one
      // overhaul). The same features update_role checks.
      const styles = features
        ? { gradient_colors: features.includes("ENHANCED_ROLE_COLORS"), holographic: features.includes("ENHANCED_ROLE_COLORS"), icons: features.includes("ROLE_ICONS") }
        : undefined;
      const missing = styles
        ? [
            ...(!styles.gradient_colors ? ["gradient or holographic colors (they need the Enhanced Role Colors feature)"] : []),
            ...(!styles.icons ? ["icons (they need boost level 2)"] : []),
          ]
        : [];
      // Which roles the bot cannot change, said up front, so an AI restyling
      // every role does not learn it one refusal at a time: Discord lets a
      // bot change only roles below its own highest one, and nobody changes
      // a role an integration manages.
      const botTop = botRoleIds
        ? roles.filter((r) => botRoleIds.includes(r.id)).sort((a, b) => compareRolesLowToHigh(b, a))[0]
        : undefined;
      const blocked = (r: (typeof roles)[number]): string | undefined => {
        if (r.id === guildId) return undefined;
        if (r.managed) return "managed by an integration";
        if (botRoleIds && (!botTop || compareRolesLowToHigh(r, botTop) >= 0)) return "not below the bot's highest role";
        return undefined;
      };
      const hex = (n: number | null | undefined) => (n ? `#${n.toString(16).padStart(6, "0")}` : null);
      // Each role's place in the list, 1 the lowest and @everyone 0, which is
      // what reorder_roles takes. Discord's own numbers can be shared or
      // have gaps.
      const places = new Map(simulateRoleOrder(roles, guildId, []).map((id, i) => [id, i + 1]));
      const listed = [...roles]
        .sort((a, b) => (places.get(b.id) ?? 0) - (places.get(a.id) ?? 0))
        .map((r) => ({
          id: r.id,
          name: r.name,
          position: places.get(r.id) ?? 0,
          ...(blocked(r) ? { bot_cannot_change: blocked(r) } : {}),
          ...(botRoleIds?.includes(r.id) ? { bot_has: true } : {}),
          ...(counts && r.id !== guildId ? { members: counts[r.id] ?? 0 } : {}),
          color: hex(r.color),
          ...(r.colors?.tertiary_color
            ? { style: "holographic" }
            : r.colors?.secondary_color
              ? { gradient_to: hex(r.colors.secondary_color) }
              : {}),
          ...(r.icon ? { icon: "image" } : r.unicode_emoji ? { icon: r.unicode_emoji } : {}),
          hoisted: r.hoist,
          mentionable: r.mentionable,
          managed: r.managed,
          key_permissions: permissionDigest(r.permissions),
        }));
      const cannot = listed.filter((r) => "bot_cannot_change" in r && r.id !== guildId).length;
      return ok(
        `${listed.length} role(s), listed highest first.` +
          (botRoleIds === undefined || cannot === 0
            ? ""
            : ` The bot cannot change ${cannot} of them (marked bot_cannot_change)` +
              (botTop ? `; it can change only roles below its highest role, ${quoted(botTop.name)}.` : "; it has no role here.")) +
          (missing.length > 0 ? ` Roles here cannot have ${joinWords(missing)}; a solid color works.` : ""),
        { roles: listed, ...(styles ? { role_styles: styles } : {}) },
        counts ? [] : ["Member counts per role were not available."]
      );
    })
  );

  server.registerTool(
    "read_messages",
    {
      title: "Read messages",
      description:
        "Recent messages from a channel as a digest: author, time, content, " +
        "attachments, reactions, and resolved reply references. Returns " +
        "oldest first. Use next_before to page further back. To look at a " +
        "message's pictures, use get_message with include_images.",
      inputSchema: {
        channel: z.string().describe("Channel name or ID."),
        guild: guildParam,
        limit: z.number().int().min(1).max(100).optional()
          .describe("How many messages, 1 to 100. Default 25."),
        before: messageIdParam.optional()
          .describe("Message ID cursor: only messages older than this."),
      },
      annotations: { readOnlyHint: true },
    },
    guarded(async ({ channel, guild, limit, before }) => {
      const { rest, guildId } = await enter(config, guild);
      const target = await resolveChannel(
        rest,
        guildId,
        channel,
        TEXT_BEARING_TYPES
      );

      const query = new URLSearchParams({ limit: String(limit ?? 25) });
      if (before) query.set("before", before);
      const messages = (await rest.get(Routes.channelMessages(target.id), {
        query,
      })) as APIMessage[];

      // Discord returns newest first; oldest first reads naturally.
      const digests = messages.reverse().map(digestMessage);
      const oldest = digests[0]?.created_at;
      const newest = digests[digests.length - 1]?.created_at;

      return ok(
        digests.length === 0
          ? `${channelLabel(target)} has no messages in this range.`
          : `Read ${digests.length} message(s) from ${channelLabel(target)}` +
              ` spanning ${oldest} to ${newest}.` +
              imagesHint(messages),
        {
          channel: { id: target.id, name: target.name },
          messages: digests,
          // Pass this as before to page further back in time.
          next_before: digests[0]?.id ?? null,
        },
        writtenByPeople(digests)
      );
    })
  );

  server.registerTool(
    "search_messages",
    {
      title: "Search messages",
      description:
        "Search the server's message history through Discord's native search " +
        "index. Covers every channel the bot can read, or one channel if you " +
        "name it, and looks inside embeds and polls, not just plain text. " +
        "Matching is whole-word full text, not substring, so search for words " +
        "rather than fragments. Filter by author, by what a message carries " +
        "(image, link, file, and so on), or by pinned state, and order by " +
        "newest first or by relevance.",
      inputSchema: {
        guild: guildParam,
        query: z.string().min(1).max(1024).optional()
          .describe(
            "Words to look for. Whole-word full text match, not substring. " +
              "Optional if you filter by author, has, or pinned instead."
          ),
        channel: z.string().optional()
          .describe("Limit to one channel by name or ID. Default: the whole server."),
        author: z.string().optional()
          .describe("Only messages from this member (name or ID)."),
        has: z.enum([
          "image", "video", "sound", "file", "sticker",
          "embed", "link", "poll", "snapshot",
        ]).optional()
          .describe("Only messages that carry this kind of content."),
        pinned: z.boolean().optional()
          .describe("Only pinned (true) or only unpinned (false) messages."),
        sort: z.enum(["recent", "relevant"]).optional()
          .describe("Order by newest first (recent, the default) or best match (relevant)."),
        limit: z.number().int().min(1).max(25).optional()
          .describe("Max results to return, 1 to 25. Default 10."),
        offset: z.number().int().min(0).max(9975).optional()
          .describe("Skip this many results, for paging. Default 0."),
      },
      annotations: { readOnlyHint: true },
    },
    guarded(async ({ guild, query, channel, author, has, pinned, sort, limit, offset }) => {
      const { rest, guildId } = await enter(config, guild);

      // A search with no filter would return the whole server, so require one.
      if (
        query === undefined &&
        author === undefined &&
        has === undefined &&
        pinned === undefined
      ) {
        return fail("Give at least one of query, author, has, or pinned to search for.");
      }

      const params = new URLSearchParams();
      if (query !== undefined) params.set("content", query);
      params.set("limit", String(limit ?? 10));
      if (offset !== undefined && offset > 0) params.set("offset", String(offset));
      params.set("sort_by", sort === "relevant" ? "relevance" : "timestamp");
      if (has !== undefined) params.append("has", has);
      if (pinned !== undefined) params.set("pinned", String(pinned));

      let channelInfo: { id: string; name: string } | undefined;
      if (channel !== undefined) {
        const target = await resolveChannel(rest, guildId, channel, TEXT_BEARING_TYPES);
        channelInfo = { id: target.id, name: target.name ?? channel };
        params.append("channel_id", target.id);
      }

      let authorInfo: { id: string; name: string } | undefined;
      if (author !== undefined) {
        const member = await resolveMember(rest, guildId, author);
        authorInfo = { id: member.user.id, name: memberDisplayName(member) };
        params.append("author_id", member.user.id);
      }

      const result = (await rest.get(Routes.guildMessagesSearch(guildId), {
        query: params,
      })) as RESTGetAPIGuildMessagesSearchResult;

      // Discord answers with a 202-shaped body while a guild is first indexed.
      if (!("total_results" in result)) {
        const seconds = Math.max(1, Math.ceil(result.retry_after ?? 0));
        return ok(
          `The server's message index is still being built (${result.documents_indexed} ` +
            `message(s) indexed so far). Try again in about ${seconds} second(s).`,
          {
            index_building: true,
            documents_indexed: result.documents_indexed,
            retry_after: result.retry_after,
          }
        );
      }

      // Name each hit's channel; thread hits arrive with their thread listed.
      const channels = await getChannels(rest, guildId);
      const channelName = new Map<string, string>();
      for (const c of channels) {
        if (c.name) channelName.set(c.id, c.name);
      }
      for (const t of result.threads ?? []) {
        if (t.id && t.name) channelName.set(t.id, t.name);
      }

      // Surrounding context is no longer returned, so each group is one hit.
      const matches = result.messages
        .map((group) =>
          (group.find((m) => (m as { hit?: boolean }).hit) ?? group[0]) as
            | APIMessage
            | undefined
        )
        .filter((m): m is APIMessage => m !== undefined)
        .map((m) => ({
          ...digestMessage(m),
          channel: { id: m.channel_id, name: channelName.get(m.channel_id) ?? null },
        }));

      const scope = channelInfo ? `${channelLabel(channelInfo)}` : "the server";
      const warnings: string[] = writtenByPeople(matches);
      if (result.doing_deep_historical_index) {
        warnings.push(
          "Older history is still being indexed, so some matches may be missing. " +
            "Try again later for a complete search."
        );
      }

      return ok(
        `Found ${result.total_results} match(es) in ${scope}` +
          (query !== undefined ? ` for "${query}"` : "") +
          `, showing ${matches.length}.`,
        {
          query: query ?? null,
          channel: channelInfo ?? null,
          author: authorInfo ?? null,
          total_results: result.total_results,
          returned: matches.length,
          offset: offset ?? 0,
          matches,
        },
        warnings
      );
    })
  );

  server.registerTool(
    "search_members",
    {
      title: "Search members",
      description:
        "Find specific members by the start of a username or nickname, or list " +
        "those holding a given role. For the whole roster use list_members; for " +
        "one member's full profile use get_member; to turn a fuzzy name into an " +
        "id use find. Name search uses Discord's member search; role filtering " +
        "walks the member list and reports if it hit the paging cap.",
      inputSchema: {
        guild: guildParam,
        query: z.string().optional()
          .describe("Name prefix to search for (username or nickname)."),
        role: z.string().optional()
          .describe("Role name or ID; returns members holding it."),
        limit: z.number().int().min(1).max(100).optional()
          .describe("Max results. Default 25."),
      },
      annotations: { readOnlyHint: true },
    },
    guarded(async ({ guild, query, role, limit }) => {
      const { rest, guildId } = await enter(config, guild);
      const max = limit ?? 25;

      if (!query && !role) {
        return fail("Provide query (name prefix) or role (role name or ID).");
      }

      let members: APIGuildMember[] = [];
      const warnings: string[] = [];

      // The role is worked out first, because it narrows a name search too.
      let wantedRole: { id: string; name: string } | undefined;
      if (role) {
        const roles = await getRoles(rest, guildId);
        const resolution = resolveOne(
          role,
          roles.map((r) => ({ id: r.id, name: r.name, type: "role" }))
        );
        if (!("match" in resolution)) {
          return fail(noSingleMatch("role", "roles", role, resolution), {
            candidates: "candidates" in resolution ? resolution.candidates : [],
          });
        }
        wantedRole = { id: resolution.match.id, name: resolution.match.name };
      }
      // Everyone holds @everyone, and members do not list it among their roles.
      const holds = (m: APIGuildMember) =>
        wantedRole === undefined || wantedRole.id === guildId || m.roles.includes(wantedRole.id);

      if (query) {
        // With a role as well, more names are asked for than will be listed,
        // since most of them may not hold it.
        const found = (await rest.get(Routes.guildMembersSearch(guildId), {
          query: new URLSearchParams({ query, limit: wantedRole ? "1000" : String(max) }),
        })) as RESTGetAPIGuildMembersSearchResult;
        members = found.filter(holds).slice(0, max);
      } else if (wantedRole) {
        // Walk the member list. Capped at 3 pages (3000 members) to stay
        // polite; the warning says so when the cap bites.
        let after: string | undefined;
        for (let page = 0; page < 3; page += 1) {
          const params = new URLSearchParams({ limit: "1000" });
          if (after) params.set("after", after);
          const batch = (await rest.get(Routes.guildMembers(guildId), {
            query: params,
          })) as APIGuildMember[];
          for (const m of batch) {
            if (holds(m)) members.push(m);
          }
          if (batch.length < 1000) {
            after = undefined;
            break;
          }
          after = batch[batch.length - 1]?.user?.id;
        }
        if (after) {
          warnings.push(
            "Stopped after looking through 3000 members; holders who joined later are not included."
          );
        }
        members = members.slice(0, max);
      }

      const listed = members.map((m) => ({
        id: m.user?.id,
        name: m.user?.username,
        display_name: memberDisplayName(m),
        bot: m.user?.bot ?? false,
        joined_at: m.joined_at,
        role_count: m.roles.length,
      }));

      return ok(
        `Found ${listed.length} member(s)` +
          (query ? ` matching "${query}"` : "") +
          (wantedRole ? ` holding the role ${quoted(wantedRole.name)}` : "") +
          ".",
        { members: listed },
        warnings
      );
    })
  );

  server.registerTool(
    "get_member",
    {
      title: "Get member",
      description:
        "One member in detail: identity, nickname, roles by name, join " +
        "date, and timeout state. Accepts a user ID or a name.",
      inputSchema: {
        user: z.string().describe("Member name or user ID."),
        guild: guildParam,
      },
      annotations: { readOnlyHint: true },
    },
    guarded(async ({ user, guild }) => {
      const { rest, guildId } = await enter(config, guild);
      const member = await resolveMember(rest, guildId, user);
      if (!member.user) return fail(`Could not load member "${user}".`);

      const roles = await getRoles(rest, guildId);
      const roleNames = member.roles
        .map((id) => roles.find((r) => r.id === id)?.name)
        .filter((n): n is string => Boolean(n));

      const timedOut =
        member.communication_disabled_until &&
        new Date(member.communication_disabled_until) > new Date();

      return ok(
        `${quoted(memberDisplayName(member))} (${quoted(member.user.username)}): ` +
          `${roleNames.length} role(s), joined ${member.joined_at}` +
          (timedOut ? ", currently timed out." : "."),
        {
          id: member.user.id,
          username: member.user.username,
          display_name: memberDisplayName(member),
          nickname: member.nick ?? null,
          bot: member.user.bot ?? false,
          joined_at: member.joined_at,
          roles: roleNames,
          timed_out_until: timedOut
            ? member.communication_disabled_until
            : null,
          pending_onboarding: member.pending ?? false,
        }
      );
    })
  );

  server.registerTool(
    "find",
    {
      title: "Find channels, roles, or members",
      description:
        "Look up channels, roles, and members in one server by name or part of a " +
        "name, and get the best matches with their IDs. Use it when it is not " +
        "clear which one the user means, or to get an ID to use again. Members " +
        "are matched by the start of their name.",
      inputSchema: {
        query: z.string().min(1).describe("Name or fragment to look up."),
        guild: guildParam,
        types: z
          .array(z.enum(["channel", "role", "member"]))
          .optional()
          .describe("Restrict the search. Default: all three."),
      },
      annotations: { readOnlyHint: true },
    },
    guarded(async ({ query, guild, types }) => {
      const { rest, guildId } = await enter(config, guild);
      const wanted = new Set(types ?? ["channel", "role", "member"]);
      const pool: Resolvable[] = [];

      if (wanted.has("channel")) {
        const channels = await getChannels(rest, guildId);
        const catNames = new Map(
          channels.filter((c) => c.type === 4).map((c) => [c.id, c.name])
        );
        for (const c of channels) {
          pool.push({
            id: c.id,
            name: c.name ?? "",
            type: `${CHANNEL_TYPE_LABELS[c.type] ?? "channel"} channel`,
            context: c.parent_id
              ? `in ${catNames.get(c.parent_id) ?? "a category"}`
              : undefined,
          });
        }
      }
      if (wanted.has("role")) {
        const roles = await getRoles(rest, guildId);
        for (const r of roles) {
          pool.push({ id: r.id, name: r.name, type: "role" });
        }
      }
      if (wanted.has("member") && !/^\d{17,20}$/.test(query.trim())) {
        const found = (await rest.get(Routes.guildMembersSearch(guildId), {
          query: new URLSearchParams({ query: query.trim(), limit: "25" }),
        })) as RESTGetAPIGuildMembersSearchResult;
        for (const m of found) {
          if (m.user) pool.push(memberResolvable(m));
        }
      }

      // One clear winner is the answer, unless it is a person and a second
      // person carries the name just as exactly: then both are shown.
      const ranked = rankCandidates(query, pool);
      const namesakes = ranked.filter((c) => c.type === "member" && c.score >= 80);
      const first = resolveOne(query, pool);
      const resolution: typeof first =
        "match" in first && first.match.type === "member" && namesakes.length > 1
          ? { candidates: ranked.slice(0, 5) }
          : first;
      const shown = (c: (typeof ranked)[number]) => {
        const { aliases: _aliases, ...rest } = c;
        return rest;
      };
      if ("match" in resolution) {
        return ok(
          `"${query}" resolves to ${resolution.match.type} ` +
            // A member is named as they show, with the username beside it.
            (resolution.match.type === "member" && resolution.match.context && resolution.match.context !== resolution.match.name
              ? `${quoted(resolution.match.context)} (username ${quoted(resolution.match.name)}, ${resolution.match.id}).`
              : `${quoted(resolution.match.name)} (${resolution.match.id}).`),
          { match: shown(resolution.match) }
        );
      }
      if (resolution.candidates.length === 0) {
        return ok(`Nothing matches "${query}" in this server.`, {
          candidates: [],
        });
      }
      return ok(
        `${resolution.candidates.length} candidate(s) for "${query}". ` +
          "Pick one by ID.",
        { candidates: resolution.candidates.map(shown) }
      );
    })
  );
}
