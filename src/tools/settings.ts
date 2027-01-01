import { z } from "zod";
import { Routes, PermissionFlagsBits, GuildFeature } from "discord-api-types/v10";
import type {
  APIGuild,
  APIGuildIntegration,
  APIGuildPreview,
  APIGuildWelcomeScreen,
  APITemplate,
} from "discord-api-types/v10";
import { DiscordAPIError } from "@discordjs/rest";
import type { McpServer } from "@modelcontextprotocol/server";
import type { ServerConfig } from "../config.js";
import { setPresence } from "../discord/gateway.js";
import { gateDestructive } from "../safety.js";
import { plainText, quoted } from "../discord/names.js";
import { channelLabel, grantLines, grantPhrase, grantsForGivingRoles, grantsKey, hasGrants, joinWords } from "../discord/grants.js";
import { CONFIRM_STEPS, loadScene } from "./grantGate.js";
import { changeData, documentEntry, recordChange, undoNote } from "./changes.js";
import { onboardingOf, screeningOf, welcomeOf, widgetOf } from "../backup/read.js";
import { ok, fail } from "../envelope.js";
import { settingSource } from "../settings.js";
import { IMAGE_TYPES, loadAsset, savedImageBefore, toDataUri } from "../discord/images.js";
import { templateCode } from "../builder/template.js";
import { invalidateGuildCaches } from "../discord/guildData.js";
import { communityNeedsAdministrator, computeChannelPermissions } from "../discord/preflight.js";

// Discord does not document a size cap for server images; this server holds
// at most this much in memory for one.
const MAX_SERVER_IMAGE_BYTES = 10 * 1024 * 1024;
import {
  enter,
  guarded,
  guildParam,
  resolveChannel,
  ToolProblem,
  botPermissions,
  requirePermissions,
  confirmTokenParam,
  dryRunParam,
  reasonParam,
} from "./common.js";

// Guild settings: identity, widget, welcome screen, onboarding,
// integrations, templates, pruning, and the bot's own presence.

const P = PermissionFlagsBits;

// A template named by its code or by its link (discord.new/CODE,
// discord.com/template/CODE). The code is taken out by templateCode.
const TEMPLATE_REF =
  /^\s*(?:(?:https?:\/\/)?(?:discord\.new|discord(?:app)?\.com\/template)\/)?[A-Za-z0-9-]{2,64}\s*$/i;

export const VERIFICATION_LEVELS: Record<string, number> = {
  none: 0,
  low: 1,
  medium: 2,
  high: 3,
  very_high: 4,
};

export const MEDIA_FILTERS: Record<string, number> = { off: 0, members_without_roles: 1, all_members: 2 };

function templateDigest(t: APITemplate) {
  return {
    code: t.code,
    name: t.name,
    description: t.description ?? null,
    usage_count: t.usage_count,
    out_of_sync: t.is_dirty ?? false,
    updated_at: t.updated_at,
  };
}

// Discord's answer when a server has no welcome screen.
const NO_WELCOME_SCREEN = 10069;

// Welcome screens only exist on Community servers. Discord answers 403 or
// 404 both when the server is not one and when the bot may not manage it,
// so the server's features decide which to say.
async function welcomeScreenProblem(rest: import("@discordjs/rest").REST, guildId: string, err: unknown): Promise<ReturnType<typeof fail> | null> {
  if (!(err instanceof DiscordAPIError) || (err.status !== 404 && err.status !== 403)) return null;
  const features = await rest
    .get(Routes.guild(guildId))
    .then((g) => (g as APIGuild).features ?? [])
    .catch(() => undefined);
  if (features && !features.includes(GuildFeature.Community)) {
    return fail(
      "This server has no welcome screen: Discord only offers one on Community servers. update_server with " +
        "community true (and a rules and an updates channel) turns Community on.",
      { error_kind: "community_required", discord_error: { code: err.code, status: err.status } }
    );
  }
  return fail(
    `Discord refused (${err.status}${err.code ? `, code ${err.code}` : ""}) on this Community server's welcome screen. ` +
      "The bot needs the Manage Server permission for it.",
    { error_kind: "permission", discord_error: { code: err.code, status: err.status } }
  );
}

// Whether that answer is the one for a server that is not a Community server.
function needsCommunity(problem: ReturnType<typeof fail>): boolean {
  return JSON.parse((problem.content[0] as { text: string }).text).data?.error_kind === "community_required";
}

// The channel types a welcome card can point to.
const WELCOME_CARD_TYPES = [0, 5, 15, 16];

// The channel meant for a card. One of another kind is found only when no
// channel that could be a card fits, so that the refusal can name it.
async function welcomeCardChannel(rest: import("@discordjs/rest").REST, guildId: string, ref: string) {
  try {
    return await resolveChannel(rest, guildId, ref, WELCOME_CARD_TYPES);
  } catch (err) {
    if (!(err instanceof ToolProblem)) throw err;
    const other = await resolveChannel(rest, guildId, ref).catch(() => undefined);
    if (other && !WELCOME_CARD_TYPES.includes(other.type)) return other;
    throw err;
  }
}

// Rules screening (Discord's membership screening): new members accept the
// server's rules before they can talk. Discord shows it on Community
// servers. The form holds one list of rules, and whether it applies is the
// server feature below, which the form's enabled switch sets. Discord's
// limits, measured: 1 to 16 rules of up to 300 characters, and a
// description of up to 300.
const SCREENING_GATE = "MEMBER_VERIFICATION_GATE_ENABLED";
export const MAX_SCREENING_RULES = 16;
const SCREENING_LABEL = "Read and agree to the server rules";

interface ScreeningForm {
  description?: string | null;
  form_fields?: Array<{ field_type: string; label?: string; values?: string[] | null; required?: boolean }>;
}

function screeningPath(guildId: string): `/${string}` {
  return `/guilds/${guildId}/member-verification`;
}

// The form, or undefined when the server has never had one.
async function screeningForm(rest: import("@discordjs/rest").REST, guildId: string): Promise<ScreeningForm | undefined> {
  try {
    return (await rest.get(screeningPath(guildId))) as ScreeningForm;
  } catch (err) {
    if (err instanceof DiscordAPIError && err.code === 10068) return undefined;
    throw err;
  }
}

export function screeningRules(form: ScreeningForm | undefined): string[] {
  return form?.form_fields?.find((f) => f.field_type === "TERMS")?.values ?? [];
}

// A card's emoji as Discord stores it: a Unicode emoji by itself, or one of
// the server's own by its ID (and name). Given as the emoji, <:name:id>, its
// ID, or its name.
type ServerEmoji = { id: string; name: string | null; animated?: boolean };
async function welcomeEmoji(
  rest: import("@discordjs/rest").REST,
  guildId: string,
  value: string,
  // The server's emoji, read once for a call that resolves many.
  cache?: { list?: Promise<ServerEmoji[]> }
): Promise<{ emoji_id: string | null; emoji_name: string | null } | string> {
  const v = value.trim();
  const read = () => rest.get(Routes.guildEmojis(guildId)) as Promise<ServerEmoji[]>;
  const own = async () => (cache ? (cache.list ??= read()) : read());
  // Written out as <:name:id>, it still has to be one of this server's:
  // Discord refuses another server's, or a deleted one (UNKNOWN_EMOJI).
  const custom = /^<a?:(\w{2,32}):(\d{17,20})>$/.exec(v);
  if (custom) {
    const found = (await own()).find((e) => e.id === custom[2]);
    return found ? { emoji_id: found.id, emoji_name: found.name } : `${quoted(v)} is not one of this server's emoji: Discord takes only its own here.`;
  }
  if (/^\d{17,20}$/.test(v)) {
    const found = (await own()).find((e) => e.id === v);
    return found ? { emoji_id: found.id, emoji_name: found.name } : `No emoji with the ID ${v} in this server.`;
  }
  const name = /^:?(\w{2,32}):?$/.exec(v)?.[1];
  if (name && /[a-z_]/i.test(name)) {
    const found = (await own()).find((e) => e.name === name);
    return found ? { emoji_id: found.id, emoji_name: found.name } : `This server has no emoji named ${quoted(name)}. Use a Unicode emoji such as 👋, or one of the server's own.`;
  }
  if (v.length > 0 && v.length <= 16 && !/[\w\s]/.test(v)) return { emoji_id: null, emoji_name: v };
  return `${quoted(v)} is not an emoji. Use one such as 👋, or one of the server's own by name or ID.`;
}

// Onboarding's limits, measured against Discord on 2026-12-09: 15 questions
// in all, at most 4 of them asked while a member joins (in_onboarding; the
// rest show under Channels & Roles), 12 options a question. Discord refuses
// past them (TOO_MANY_ONBOARDING_PROMPTS, TOO_MANY_ONBOARDING_OPTIONS).
export const MAX_PROMPTS = 15;
export const MAX_JOIN_QUESTIONS = 4;
export const MAX_PROMPT_OPTIONS = 12;

// The messages Discord posts in the system channel. Discord stores each as
// a flag that turns it off (system_channel_flags), so showing one clears it.
export const SYSTEM_MESSAGES = {
  join: { bit: 1 << 0, label: "join messages" },
  boosts: { bit: 1 << 1, label: "boost messages" },
  setup_tips: { bit: 1 << 2, label: "setup tips" },
  join_sticker_replies: { bit: 1 << 3, label: "sticker replies to join messages" },
  role_purchases: { bit: 1 << 4, label: "role purchase messages" },
  role_purchase_sticker_replies: { bit: 1 << 5, label: "sticker replies to role purchase messages" },
} as const;
export type SystemMessage = keyof typeof SYSTEM_MESSAGES;

export function shown(flags: number, key: SystemMessage): boolean {
  return (flags & SYSTEM_MESSAGES[key].bit) === 0;
}

// The flags with each given message shown or turned off; the rest as they were.
export function systemFlags(flags: number, given: ReadonlyArray<readonly [SystemMessage, boolean]>): number {
  let next = flags;
  for (const [key, show] of given) next = show ? next & ~SYSTEM_MESSAGES[key].bit : next | SYSTEM_MESSAGES[key].bit;
  return next;
}

// Which system messages are shown, for reading back.
export function systemMessagesNow(flags: number): Record<SystemMessage, boolean> {
  return Object.fromEntries((Object.keys(SYSTEM_MESSAGES) as SystemMessage[]).map((k) => [k, shown(flags, k)])) as Record<SystemMessage, boolean>;
}

export function registerSettingsTools(
  server: McpServer,
  config: ServerConfig
): void {
  server.registerTool(
    "update_server",
    {
      title: "Update server",
      description:
        "Edit server settings: name, description, icon, banner, invite " +
        "background, AFK behavior, system channel, verification level, explicit " +
        "media filter, and default notifications. Images come from public URLs. " +
        "Only passed fields change, except that turning Community on also sets " +
        "the media filter to all members, notifications to mentions only, and " +
        "verification to at least low, as Discord requires. Turning it on needs " +
        "rules_channel and public_updates_channel. Descriptions need a Community " +
        "server; the banner and invite background need boosts. A lower " +
        "verification level, a weaker media filter, or turning Community off " +
        "lowers the server's protection, so that needs confirming: " +
        `${CONFIRM_STEPS}. Raising them, and every other setting, happens at ` +
        "once.",
      inputSchema: {
        guild: guildParam,
        name: z.string().min(2).max(100).optional().describe("New server name."),
        description: z.string().max(300).optional().describe("The server's description, shown in Server Discovery and on invites (Community servers)."),
        verification_level: z
          .enum(["none", "low", "medium", "high", "very_high"])
          .optional().describe("What members need before they can talk: none; low, a verified email; medium, also registered for 5 minutes; high, also a member for 10 minutes; very_high, a verified phone."),
        afk_timeout_seconds: z
          .literal([60, 300, 900, 1800, 3600])
          .optional().describe("How long a member can be idle in voice before being moved to the AFK channel."),
        afk_channel: z.string().optional()
          .describe("Voice channel name or ID, or none to clear."),
        system_channel: z.string().optional()
          .describe("Channel for join notices, or none to clear."),
        system_messages: z
          .object({
            join: z.boolean().optional().describe("A message when someone joins."),
            join_sticker_replies: z.boolean().optional().describe("The button under a join message to wave back with a sticker."),
            boosts: z.boolean().optional().describe("A message when someone boosts the server."),
            setup_tips: z.boolean().optional().describe("Discord's tips for setting up the server."),
            role_purchases: z.boolean().optional().describe("A message when someone buys a role subscription."),
            role_purchase_sticker_replies: z.boolean().optional().describe("The sticker reply button under those."),
          })
          .optional()
          .describe("Which messages Discord posts in the system channel: true shows one, false turns it off. Only those passed change."),
        community: z.boolean().optional()
          .describe(
            "Enable or disable the Community feature. Enabling needs " +
            "rules_channel and public_updates_channel."
          ),
        rules_channel: z.string().optional()
          .describe("Text channel for the rules, when enabling Community."),
        public_updates_channel: z.string().optional()
          .describe("Text channel for Discord's mod updates, when enabling Community."),
        icon_url: z.string().optional()
          .describe("Public URL of the new server icon (png, jpeg, gif, webp), or none to remove it. A gif needs the animated icon feature."),
        banner_url: z.string().optional()
          .describe("Public URL of the banner shown at the top of the channel list, or none. Needs boost level 2."),
        icon_file: z.string().min(1).optional()
          .describe("The new icon from the local files folder (DISCORD_MCP_FILES_DIR), by name, instead of icon_url."),
        banner_file: z.string().min(1).optional()
          .describe("The banner from the local files folder, by name, instead of banner_url. Needs boost level 2."),
        invite_background_url: z.string().optional()
          .describe("Public URL of the invite page background (the splash), or none. Needs boost level 1."),
        discovery_background_url: z.string().optional()
          .describe("Public URL of the Server Discovery background, or none. Needs a discoverable server."),
        explicit_media_filter: z.enum(["off", "members_without_roles", "all_members"]).optional()
          .describe("Which members' images Discord scans for explicit content."),
        default_notifications: z.enum(["all_messages", "only_mentions"]).optional()
          .describe("What new members are notified of by default."),
        dry_run: dryRunParam,
        confirm_token: confirmTokenParam,
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    guarded(async ({
      guild,
      name,
      description,
      verification_level,
      afk_timeout_seconds,
      afk_channel,
      system_channel,
      system_messages,
      community,
      rules_channel,
      public_updates_channel,
      icon_url,
      banner_url,
      icon_file,
      banner_file,
      invite_background_url,
      discovery_background_url,
      explicit_media_filter,
      default_notifications,
      dry_run,
      confirm_token,
    }) => {
      const { rest, guildId } = await enter(config, guild);
      const perms = await botPermissions(rest, guildId);
      requirePermissions(perms, [[P.ManageGuild, "Manage Server"]], "in this server");

      const changes: string[] = [];
      const body: Record<string, unknown> = {};
      // The server as it is now, read once, by whichever check needs it first.
      let loaded: APIGuild | undefined;
      const serverNow = async (): Promise<APIGuild> => (loaded ??= (await rest.get(Routes.guild(guildId))) as APIGuild);

      // Images: each needs a server feature Discord grants with boosts or
      // Discovery, checked first so a missing one is named instead of
      // failing with a bare form error.
      // [field, link, file in the files folder, label, feature, what it needs]
      const images: Array<[string, string | undefined, string | undefined, string, string | undefined, string]> = [
        ["icon", icon_url, icon_file, "icon", undefined, "icon"],
        ["banner", banner_url, banner_file, "banner", "BANNER", "banner (it needs boost level 2)"],
        ["splash", invite_background_url, undefined, "invite background", "INVITE_SPLASH", "invite background (it needs boost level 1)"],
        ["discovery_splash", discovery_background_url, undefined, "discovery background", "DISCOVERABLE", "discovery background (it needs a server in Server Discovery)"],
      ];
      if (images.some(([, url, file]) => url !== undefined || file !== undefined)) {
        const current = await serverNow();
        for (const [field, url, file, label, feature, need] of images) {
          if (url === undefined && file === undefined) continue;
          if (url !== undefined && file !== undefined) {
            return fail(`Pass ${field === "icon" ? "icon" : "banner"}_url or ${field === "icon" ? "icon" : "banner"}_file, one of them. Nothing was changed.`);
          }
          if (url !== undefined && /^none$/i.test(url.trim())) {
            body[field] = null;
            changes.push(`${label} removed`);
            continue;
          }
          if (feature && !current.features.includes(feature as GuildFeature)) {
            return fail(`This server cannot have a ${need}. Nothing was changed.`);
          }
          const loadedImage = await loadAsset({ url, file }, MAX_SERVER_IMAGE_BYTES, IMAGE_TYPES, label);
          if (!loadedImage.ok) return fail(`The ${label}: ${loadedImage.error} Nothing was changed.`);
          const image = { dataUri: toDataUri(loadedImage.contentType, loadedImage.data) };
          if (image.dataUri.startsWith("data:image/gif") && field === "icon" && !current.features.includes("ANIMATED_ICON" as GuildFeature)) {
            return fail("An animated icon needs boost level 1 (the animated icon feature). Use a still image. Nothing was changed.");
          }
          if (image.dataUri.startsWith("data:image/gif") && field === "banner" && !current.features.includes("ANIMATED_BANNER" as GuildFeature)) {
            return fail("An animated banner needs boost level 3. Use a still image. Nothing was changed.");
          }
          body[field] = image.dataUri;
          changes.push(`new ${label}`);
        }
      }
      if (explicit_media_filter !== undefined) {
        body.explicit_content_filter = MEDIA_FILTERS[explicit_media_filter];
        changes.push(`explicit media filter ${explicit_media_filter.replace(/_/g, " ")}`);
      }
      if (default_notifications !== undefined) {
        body.default_message_notifications = default_notifications === "only_mentions" ? 1 : 0;
        changes.push(`default notifications ${default_notifications.replace(/_/g, " ")}`);
      }

      // The Community feature is toggled through the features array and
      // carries prerequisites Discord enforces: a rules channel, a public
      // updates channel, members-only notifications, full content
      // filtering, and at least low verification.
      if (community !== undefined) {
        const current = await serverNow();
        // Discord asks Administrator of whoever turns Community on or off,
        // and refuses a bot without it with a bare "Missing Access".
        if (community !== current.features.includes(GuildFeature.Community) && (perms & P.Administrator) === 0n) {
          return fail(
            `${communityNeedsAdministrator(community)} ` +
              "The server's owner or an administrator can do it in Discord, in Server Settings under " +
              `${community ? "Enable Community" : "Community"}. Nothing was changed.`,
            { error_kind: "permission" }
          );
        }
        if (community) {
          if (!rules_channel || !public_updates_channel) {
            return fail(
              "Enabling Community needs rules_channel and " +
                "public_updates_channel (text channels)."
            );
          }
          // Discord requires these three of a Community server, so enabling
          // it sets them. A different value passed in the same call cannot
          // hold, so it is refused rather than overridden. And a setting
          // changed only because Community needs it is
          // named, since the caller did not ask for it.
          if (explicit_media_filter !== undefined && explicit_media_filter !== "all_members") {
            return fail(
              "A Community server has to scan everyone's media, so explicit_media_filter can only be " +
                "all_members when enabling Community. Nothing was changed."
            );
          }
          if (default_notifications !== undefined && default_notifications !== "only_mentions") {
            return fail(
              "A Community server has to notify on mentions only by default, so default_notifications can only be " +
                "only_mentions when enabling Community. Nothing was changed."
            );
          }
          if (verification_level === "none") {
            return fail(
              "A Community server needs at least low verification, so verification_level cannot be none when " +
                "enabling Community. Nothing was changed.",
              { error_kind: "validation" }
            );
          }
          const rules = await resolveChannel(rest, guildId, rules_channel, [0]);
          const updates = await resolveChannel(
            rest,
            guildId,
            public_updates_channel,
            [0]
          );
          body.features = [...new Set([...current.features, "COMMUNITY"])];
          body.rules_channel_id = rules.id;
          body.public_updates_channel_id = updates.id;
          body.explicit_content_filter = 2;
          body.default_message_notifications = 1;
          changes.push("Community enabled");
          if (explicit_media_filter === undefined && current.explicit_content_filter !== 2) {
            changes.push("explicit media filter all members (Community requires it)");
          }
          if (default_notifications === undefined && current.default_message_notifications !== 1) {
            changes.push("default notifications only mentions (Community requires it)");
          }
          if (current.verification_level < 1) {
            body.verification_level = 1;
            if (verification_level === undefined) changes.push("verification level low (Community requires it)");
          }
        } else {
          body.features = current.features.filter((f) => f !== "COMMUNITY");
          changes.push("Community disabled");
        }
      }
      if (name !== undefined) {
        body.name = name;
        changes.push(`name to ${quoted(name)}`);
      }
      if (description !== undefined) {
        body.description = description;
        changes.push("description");
      }
      if (verification_level !== undefined) {
        body.verification_level = VERIFICATION_LEVELS[verification_level];
        changes.push(`verification to ${verification_level}`);
      }
      if (afk_timeout_seconds !== undefined) {
        body.afk_timeout = afk_timeout_seconds;
        changes.push(`afk timeout to ${afk_timeout_seconds}s`);
      }
      if (afk_channel !== undefined) {
        if (afk_channel.toLowerCase() === "none") {
          body.afk_channel_id = null;
          changes.push("afk channel cleared");
        } else {
          const target = await resolveChannel(rest, guildId, afk_channel, [2]);
          body.afk_channel_id = target.id;
          changes.push(`afk channel to ${quoted(target.name)}`);
        }
      }
      if (system_channel !== undefined) {
        if (system_channel.toLowerCase() === "none") {
          body.system_channel_id = null;
          changes.push("system channel cleared");
        } else {
          const target = await resolveChannel(rest, guildId, system_channel, [0]);
          body.system_channel_id = target.id;
          changes.push(`system channel to ${channelLabel(target)}`);
        }
      }
      let sameMessages = false;
      if (system_messages !== undefined) {
        const given = Object.entries(system_messages).filter(([, v]) => v !== undefined) as Array<[SystemMessage, boolean]>;
        if (given.length === 0) return fail("system_messages needs at least one of its switches, such as join: false.", { error_kind: "validation" });
        const flagsNow = Number((await serverNow()).system_channel_flags ?? 0);
        const next = systemFlags(flagsNow, given);
        const turned = given.filter(([key, show]) => shown(flagsNow, key) !== show);
        if (turned.length > 0) {
          body.system_channel_flags = next;
          changes.push(...turned.map(([key, show]) => `${SYSTEM_MESSAGES[key].label} ${show ? "on" : "off"}`));
        } else {
          sameMessages = true;
        }
      }
      if (changes.length === 0 && sameMessages) {
        return ok("The system messages are already as asked. Nothing was changed.", { changed: [] });
      }
      if (changes.length === 0) return fail("Pass at least one field to change.");

      // Settings that guard the server can be raised at once. Lowering one
      // waits for the user: it is how a server is opened up for a raid.
      const lowered: string[] = [];
      if (body.verification_level !== undefined || body.explicit_content_filter !== undefined || community === false) {
        const now = await serverNow();
        const nameOf = (table: Record<string, number>, value: number) =>
          (Object.entries(table).find(([, v]) => v === value)?.[0] ?? String(value)).replace(/_/g, " ");
        const verification = body.verification_level as number | undefined;
        if (verification !== undefined && verification < now.verification_level) {
          lowered.push(
            `verification goes down from ${nameOf(VERIFICATION_LEVELS, now.verification_level)} to ${nameOf(VERIFICATION_LEVELS, verification)}`
          );
        }
        const filter = body.explicit_content_filter as number | undefined;
        if (filter !== undefined && filter < now.explicit_content_filter) {
          lowered.push(
            `the explicit media filter goes down from ${nameOf(MEDIA_FILTERS, now.explicit_content_filter)} to ${nameOf(MEDIA_FILTERS, filter)}`
          );
        }
        if (community === false && now.features.includes("COMMUNITY" as GuildFeature)) {
          lowered.push(
            "Community goes off, which stops what needs a Community server (onboarding, membership screening, " +
              "Server Discovery, Discord's safety alerts) and clears the rules channel and the moderator updates " +
              "channel, so turning it back on needs both set again"
          );
        }
      }
      if (lowered.length > 0) {
        const gate = gateDestructive({
          tool: "update_server",
          args: {
            name: name ?? null,
            description: description ?? null,
            verification_level: verification_level ?? null,
            afk_timeout_seconds: afk_timeout_seconds ?? null,
            afk_channel: afk_channel ?? null,
            system_channel: system_channel ?? null,
            system_messages: system_messages ?? null,
            community: community ?? null,
            rules_channel: rules_channel ?? null,
            public_updates_channel: public_updates_channel ?? null,
            icon_url: icon_url ?? null,
            banner_url: banner_url ?? null,
            icon_file: icon_file ?? null,
            banner_file: banner_file ?? null,
            invite_background_url: invite_background_url ?? null,
            discovery_background_url: discovery_background_url ?? null,
            explicit_media_filter: explicit_media_filter ?? null,
            default_notifications: default_notifications ?? null,
          },
          dryRun: dry_run,
          confirmToken: confirm_token,
          previewSummary:
            `Would change ${changes.join(", ")}. That lowers the server's protection: ${lowered.join("; ")}.`,
          previewDetails: { changes, lowers: lowered },
          state: { lowered },
        });
        if (gate) return gate;
      }

      if (dry_run) {
        return ok(
          `Dry run: would change ${changes.join(", ")}. Nothing was changed.`,
          { executed: false }
        );
      }

      const guildBefore = { ...(await serverNow()) } as unknown as Record<string, unknown>;
      // Images are saved now: once replaced, Discord no longer serves them.
      Object.assign(guildBefore, await savedImageBefore("server", guildId, guildId, Object.keys(body), guildBefore));
      const updated = (await rest.patch(Routes.guild(guildId), {
        body,
        reason: "Updated via discord-mcp",
      })) as APIGuild;
      const guildAfter = updated as unknown as Record<string, unknown>;
      const recorded = await recordChange(rest, guildId, "update_server", [
        {
          op: "updated",
          kind: "server",
          id: guildId,
          name: updated.name,
          fields: Object.fromEntries(
            Object.keys(body).map((k) => [k, { before: guildBefore[k] ?? null, after: guildAfter[k] ?? body[k] }])
          ),
        },
      ]);
      return ok(`Updated the server: ${changes.join(", ")}.` + undoNote(recorded), {
        id: updated.id,
        name: updated.name,
        changed: changes,
        ...changeData(recorded),
      }, recorded.warning ? [recorded.warning] : []);
    })
  );

  server.registerTool(
    "get_server_preview",
    {
      title: "Get server preview",
      description:
        "A server's preview: name, description, and approximate member " +
        "counts. Works for servers the bot is in; other servers need to " +
        "be discoverable.",
      inputSchema: { guild: guildParam },
      annotations: { readOnlyHint: true },
    },
    guarded(async ({ guild }) => {
      const { rest, guildId } = await enter(config, guild);
      try {
        const preview = (await rest.get(
          Routes.guildPreview(guildId)
        )) as APIGuildPreview;
        return ok(
          `${quoted(preview.name)}: about ${preview.approximate_member_count} members.`,
          {
            id: preview.id,
            name: preview.name,
            description: preview.description ?? null,
            members_approximate: preview.approximate_member_count,
            online_approximate: preview.approximate_presence_count,
          }
        );
      } catch (err) {
        if (err instanceof DiscordAPIError && err.status === 404) {
          return fail(
            "This server has no public preview; previews exist only for " +
              "discoverable servers."
          );
        }
        throw err;
      }
    })
  );

  server.registerTool(
    "get_server_widget",
    {
      title: "Get server widget",
      description:
        "Whether the server's public web widget (a box for websites showing its " +
        "name, who is online, and its voice channels) is on, and which channel " +
        "its invite opens.",
      inputSchema: { guild: guildParam },
      annotations: { readOnlyHint: true },
    },
    guarded(async ({ guild }) => {
      const { rest, guildId } = await enter(config, guild);
      const perms = await botPermissions(rest, guildId);
      requirePermissions(perms, [[P.ManageGuild, "Manage Server"]], "in this server");

      const widget = (await rest.get(Routes.guildWidgetSettings(guildId))) as {
        enabled: boolean;
        channel_id: string | null;
      };
      return ok(
        `Widget is ${widget.enabled ? "enabled" : "disabled"}.`,
        widget
      );
    })
  );

  server.registerTool(
    "update_server_widget",
    {
      title: "Update server widget",
      description:
        "Enable or disable the widget, or point its invite channel. An " +
        "enabled widget shows the server's name, who is online, and its " +
        "voice channels to anyone on the web, and with an invite channel " +
        "it lets anyone join. So turning it on, or pointing it at an " +
        `invite channel while it is on, needs confirming: ${CONFIRM_STEPS}. ` +
        "Turning it off or clearing the channel happens at once.",
      inputSchema: {
        guild: guildParam,
        enabled: z.boolean().optional().describe("true turns the public widget on, false turns it off."),
        channel: z.string().optional()
          .describe("Invite channel name or ID, or none to clear."),
        confirm_token: confirmTokenParam,
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    guarded(async ({ guild, enabled, channel, confirm_token }) => {
      const { rest, guildId } = await enter(config, guild);
      const perms = await botPermissions(rest, guildId);
      requirePermissions(perms, [[P.ManageGuild, "Manage Server"]], "in this server");
      if (enabled === undefined && channel === undefined) {
        return fail("Pass enabled or channel to change.");
      }

      let channelId: string | null | undefined;
      let channelName: string | undefined;
      if (channel !== undefined) {
        if (channel.toLowerCase() === "none") {
          channelId = null;
        } else {
          const target = await resolveChannel(rest, guildId, channel);
          channelId = target.id;
          channelName = target.name ?? undefined;
        }
      }

      // The widget is a public page. Switching it on, or giving a page that
      // is on an invite to hand out, opens the server to people nobody
      // invited, so the user is asked. Closing it is never asked.
      const now = (await rest.get(Routes.guildWidgetSettings(guildId))) as { enabled: boolean; channel_id: string | null };
      const onAfter = enabled ?? now.enabled;
      const inviteAfter = channelId !== undefined ? channelId : now.channel_id;
      const turnsOn = onAfter && !now.enabled;
      const newInvite = onAfter && inviteAfter !== null && inviteAfter !== now.channel_id;
      if (turnsOn || newInvite) {
        // The invite channel may be one set earlier, which this call did
        // not name.
        if (inviteAfter !== null && channelName === undefined) {
          channelName = (await resolveChannel(rest, guildId, inviteAfter).catch(() => undefined))?.name ?? undefined;
        }
        const invite =
          inviteAfter === null
            ? undefined
            : channelName !== undefined
              ? `#${plainText(channelName)}`
              : `the channel with id ${inviteAfter}`;
        const gate = gateDestructive({
          tool: "update_server_widget",
          args: { enabled: enabled ?? null, channel: channelId === undefined ? null : channelId ?? "none" },
          confirmToken: confirm_token,
          previewSummary: turnsOn
            ? "Would turn the server widget on. Anyone on the web with the server's id could then see its name, " +
              "who is online, and its voice channels" +
              (invite ? `, and join through an invite to ${invite} that the widget hands out.` : ". It would hand out no invite.")
            : `Would make the server widget, which is on, hand out an invite to ${invite} to anyone on the web who opens it.`,
          previewDetails: { now, after: { enabled: onAfter, channel_id: inviteAfter } },
          state: { on: now.enabled, invite: inviteAfter },
        });
        if (gate) return gate;
      }

      const widget = (await rest.patch(Routes.guildWidgetSettings(guildId), {
        body: {
          ...(enabled !== undefined ? { enabled } : {}),
          ...(channelId !== undefined ? { channel_id: channelId } : {}),
        },
        reason: "Updated via discord-mcp",
      })) as { enabled: boolean; channel_id: string | null };
      const entry = documentEntry("widget", guildId, widgetOf({ ...now }), widgetOf({ ...now, ...widget }));
      const recorded = await recordChange(rest, guildId, "update_server_widget", entry ? [entry] : []);

      return ok(
        `Widget is now ${widget.enabled ? "enabled" : "disabled"}.` + undoNote(recorded),
        { ...widget, ...changeData(recorded) },
        recorded.warning ? [recorded.warning] : []
      );
    })
  );

  server.registerTool(
    "get_rules_screening",
    {
      title: "Get rules screening",
      description:
        "Rules screening (membership screening): whether new members must accept the server's rules before " +
        "they can talk, and the rules and description they are shown.",
      inputSchema: { guild: guildParam },
      annotations: { readOnlyHint: true },
    },
    guarded(async ({ guild }) => {
      const { rest, guildId } = await enter(config, guild);
      const server = (await rest.get(Routes.guild(guildId))) as APIGuild;
      const community = server.features.includes(GuildFeature.Community);
      const enabled = server.features.includes(SCREENING_GATE as GuildFeature);
      const form = await screeningForm(rest, guildId);
      const rules = screeningRules(form);
      const summary = enabled
        ? `Rules screening is on: new members accept ${rules.length} rule${rules.length === 1 ? "" : "s"} before they can talk.`
        : rules.length > 0
          ? `Rules screening is off; ${rules.length} rule${rules.length === 1 ? " is" : "s are"} saved for when it is turned on.`
          : "Rules screening is off, and no rules are set.";
      return ok(
        summary + (community ? "" : " Discord shows it on Community servers, and this one is not."),
        { enabled, community, description: form?.description ?? "", rules }
      );
    })
  );

  server.registerTool(
    "update_rules_screening",
    {
      title: "Update rules screening",
      description:
        "Set rules screening (membership screening): the rules new members must accept before they can talk, " +
        "the description above them, and whether it is on. Passing rules replaces the list. Turning it off " +
        `lowers the server's protection, so that needs confirming: ${CONFIRM_STEPS}. Needs a Community server.`,
      inputSchema: {
        guild: guildParam,
        enabled: z.boolean().optional().describe("true makes new members accept the rules first; false stops it."),
        rules: z.array(z.string().trim().min(1).max(300)).min(1).max(MAX_SCREENING_RULES).optional()
          .describe("The rules, in order, 1 to 16 of up to 300 characters each. Replaces the list."),
        description: z.string().max(300).optional().describe("Text shown above the rules; an empty string clears it."),
        dry_run: dryRunParam,
        confirm_token: confirmTokenParam,
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
    },
    guarded(async ({ guild, enabled, rules, description, dry_run, confirm_token }) => {
      if (enabled === undefined && rules === undefined && description === undefined) {
        return fail("Pass enabled, rules, description, or more than one of them.", { error_kind: "validation" });
      }
      const { rest, guildId } = await enter(config, guild);
      const perms = await botPermissions(rest, guildId);
      requirePermissions(perms, [[P.ManageGuild, "Manage Server"]], "in this server");
      const server = (await rest.get(Routes.guild(guildId))) as APIGuild;
      if (!server.features.includes(GuildFeature.Community)) {
        return fail(
          "Rules screening works on Community servers, and this one is not. update_server with community true " +
            "(and a rules and an updates channel) turns Community on. Nothing was changed.",
          { error_kind: "community_required" }
        );
      }
      const wasOn = server.features.includes(SCREENING_GATE as GuildFeature);
      const form = await screeningForm(rest, guildId);
      const rulesBefore = screeningRules(form);
      const rulesAfter = rules ?? rulesBefore;
      if (enabled === true && rulesAfter.length === 0) {
        return fail("Rules screening shows new members a list of rules to accept, and none is set. Pass rules too.", { error_kind: "validation" });
      }

      const changes: string[] = [];
      if (enabled !== undefined && enabled !== wasOn) changes.push(enabled ? "turned on" : "turned off");
      if (rules !== undefined && JSON.stringify(rules) !== JSON.stringify(rulesBefore)) changes.push(`${rules.length} rule${rules.length === 1 ? "" : "s"}`);
      if (description !== undefined && description !== (form?.description ?? "")) changes.push(description === "" ? "description cleared" : "description");
      const before = { enabled: wasOn, description: form?.description ?? "", rules: rulesBefore };
      if (changes.length === 0) {
        return ok("Rules screening is already as asked. Nothing was changed.", { changed: [], before });
      }

      // Turning it off lets new members talk without accepting anything.
      if (enabled === false && wasOn) {
        const gate = gateDestructive({
          tool: "update_rules_screening",
          args: { enabled, rules: rules ?? null, description: description ?? null },
          dryRun: dry_run,
          confirmToken: confirm_token,
          previewSummary:
            `Would turn rules screening off${changes.length > 1 ? ` and set ${changes.filter((c) => c !== "turned off").join(", ")}` : ""}: ` +
            "new members could talk without accepting the rules first.",
          previewDetails: { changes, before },
        });
        if (gate) return gate;
      }
      if (dry_run) {
        return ok(`Dry run: would set rules screening: ${changes.join(", ")}. Nothing was changed.`, { executed: false, before });
      }

      const body: Record<string, unknown> = {};
      if (rules !== undefined) body.form_fields = [{ field_type: "TERMS", label: SCREENING_LABEL, values: rules, required: true }];
      if (description !== undefined) body.description = description;
      if (enabled !== undefined) body.enabled = enabled;
      const saved = (await rest.patch(screeningPath(guildId), { body, reason: "Rules screening set via discord-mcp" })) as ScreeningForm;
      const featuresNow = ((await rest.get(Routes.guild(guildId))) as APIGuild).features;
      const isOn = featuresNow.includes(SCREENING_GATE as GuildFeature);
      const entry = documentEntry("rules_screening", guildId, screeningOf({ ...form }, server.features), screeningOf({ ...form, ...saved }, featuresNow));
      const recorded = await recordChange(rest, guildId, "update_rules_screening", entry ? [entry] : []);
      return ok(
        `Rules screening set: ${changes.join(", ")}. It is ${isOn ? "on" : "off"}.` + undoNote(recorded),
        { enabled: isOn, description: saved.description ?? "", rules: screeningRules(saved), changed: changes, before, ...changeData(recorded) },
        recorded.warning ? [recorded.warning] : []
      );
    })
  );

  server.registerTool(
    "get_welcome_screen",
    {
      title: "Get welcome screen",
      description:
        "The welcome screen new members see on a Community server: its text and " +
        "the channels it points to.",
      inputSchema: { guild: guildParam },
      annotations: { readOnlyHint: true },
    },
    guarded(async ({ guild }) => {
      const { rest, guildId } = await enter(config, guild);
      try {
        const screen = (await rest.get(
          Routes.guildWelcomeScreen(guildId)
        )) as APIGuildWelcomeScreen;
        // A server that left Community keeps its old screen, readable but
        // not shown and not changeable.
        const features = await rest.get(Routes.guild(guildId)).then((g) => (g as APIGuild).features ?? []).catch(() => undefined);
        const stale = features !== undefined && !features.includes(GuildFeature.Community);
        return ok(
          `Welcome screen with ${screen.welcome_channels.length} channel card(s)` +
            (stale ? ", kept from when this was a Community server: new members do not see it, and it cannot be changed until Community is on again." : "."),
          {
            description: screen.description ?? null,
            channels: screen.welcome_channels.map((c) => ({
              channel_id: c.channel_id,
              description: c.description,
              emoji: c.emoji_id ? `<:${c.emoji_name ?? "emoji"}:${c.emoji_id}>` : (c.emoji_name ?? null),
            })),
          }
        );
      } catch (err) {
        const problem = await welcomeScreenProblem(rest, guildId, err);
        // No welcome screen because the server is not a Community server is
        // the answer, not a failure: said as one, so an AI does not try
        // again.
        if (problem && needsCommunity(problem)) {
          return ok(
            "This server has no welcome screen: Discord shows one only on Community servers, and this one is not. " +
              "update_server with community true (and a rules and an updates channel) turns Community on.",
            { welcome_screen: null, community: false }
          );
        }
        // A Community server that never set one up.
        if (problem && err instanceof DiscordAPIError && err.code === NO_WELCOME_SCREEN) {
          const mayManage = ((await botPermissions(rest, guildId)) & (P.ManageGuild | P.Administrator)) !== 0n;
          if (mayManage) {
            return ok("This server has no welcome screen yet. update_welcome_screen makes one.", { welcome_screen: null, community: true });
          }
        }
        if (problem) return problem;
        throw err;
      }
    })
  );

  server.registerTool(
    "update_welcome_screen",
    {
      title: "Update welcome screen",
      description:
        "Edit the Community welcome screen: the description and up to " +
        "five channel cards, each a text, announcement or forum channel with " +
        "a short line and an optional emoji. Passing channels replaces the " +
        "cards; a card for a channel that already had one keeps its emoji " +
        "unless a new one is given. undo_change puts the earlier screen back.",
      inputSchema: {
        guild: guildParam,
        enabled: z.boolean().optional().describe("Whether new members see the welcome screen."),
        description: z.string().max(140).optional().describe("The text at the top of the welcome screen."),
        channels: z
          .array(
            z.object({
              channel: z.string().describe("Text, announcement or forum channel name or ID."),
              description: z.string().min(1).max(50).describe("The short line on the card."),
              emoji: z.string().max(64).optional()
                .describe("The card's emoji: one such as 👋, or one of the server's own by name, ID or <:name:id>. \"none\" removes it. Leave out to keep the card's current emoji."),
            })
          )
          .max(5)
          .optional().describe("Up to five channel cards. Replaces the current cards."),
      },
      annotations: { readOnlyHint: false, destructiveHint: true },
    },
    guarded(async ({ guild, enabled, description, channels }) => {
      const { rest, guildId } = await enter(config, guild);
      const perms = await botPermissions(rest, guildId);
      requirePermissions(perms, [[P.ManageGuild, "Manage Server"]], "in this server");
      if (enabled === undefined && description === undefined && channels === undefined) {
        return fail("Pass at least one field to change.");
      }

      // Whether it shows is one of the server's features, not part of it.
      const featuresOf = () => rest.get(Routes.guild(guildId)).then((g) => (g as APIGuild).features ?? [], () => undefined);
      const featuresBefore = await featuresOf();
      let before: APIGuildWelcomeScreen;
      try {
        before = (await rest.get(Routes.guildWelcomeScreen(guildId))) as APIGuildWelcomeScreen;
      } catch (err) {
        const problem = await welcomeScreenProblem(rest, guildId, err);
        const none = err instanceof DiscordAPIError && err.code === NO_WELCOME_SCREEN;
        if (problem && !(none && !needsCommunity(problem))) return problem;
        if (!problem) throw err;
        // A Community server with no welcome screen yet: this makes its first.
        before = { description: null, welcome_channels: [] };
      }
      const emojiBefore = new Map(before.welcome_channels.map((c) => [c.channel_id, { emoji_id: c.emoji_id ?? null, emoji_name: c.emoji_name ?? null }]));

      const warnings: string[] = [];
      let welcomeChannels:
        | Array<{ channel_id: string; description: string; emoji_id: string | null; emoji_name: string | null }>
        | undefined;
      if (channels) {
        welcomeChannels = [];
        for (const entry of channels) {
          const target = await welcomeCardChannel(rest, guildId, entry.channel);
          if (!WELCOME_CARD_TYPES.includes(target.type)) {
            return fail(
              `${channelLabel(target)} cannot be a welcome card: Discord takes text, announcement and forum channels only.`,
              { error_kind: "validation" }
            );
          }
          let emoji = emojiBefore.get(target.id) ?? { emoji_id: null, emoji_name: null };
          if (entry.emoji !== undefined) {
            if (["none", ""].includes(entry.emoji.trim().toLowerCase())) emoji = { emoji_id: null, emoji_name: null };
            else {
              const found = await welcomeEmoji(rest, guildId, entry.emoji);
              if (typeof found === "string") return fail(found, { error_kind: "validation" });
              emoji = found;
            }
          }
          const everyone = (target.permission_overwrites ?? []).find((o) => o.id === guildId);
          if (everyone && (BigInt(everyone.deny) & P.ViewChannel) !== 0n) {
            warnings.push(`${channelLabel(target)} is hidden from @everyone, so new members cannot open its card.`);
          }
          welcomeChannels.push({ channel_id: target.id, description: entry.description, ...emoji });
        }
      }

      try {
        await rest.patch(Routes.guildWelcomeScreen(guildId), {
          body: {
            ...(enabled !== undefined ? { enabled } : {}),
            ...(description !== undefined ? { description } : {}),
            ...(welcomeChannels !== undefined
              ? { welcome_channels: welcomeChannels }
              : {}),
          },
          reason: "Updated via discord-mcp",
        });
      } catch (err) {
        const problem = await welcomeScreenProblem(rest, guildId, err);
        if (problem) return problem;
        throw err;
      }
      const after = {
        description: description ?? before.description,
        welcome_channels: welcomeChannels ?? before.welcome_channels,
      };
      const featuresAfter = enabled === undefined ? featuresBefore : await featuresOf();
      const entry =
        featuresBefore && featuresAfter
          ? documentEntry("welcome_screen", guildId, welcomeOf({ ...before }, featuresBefore), welcomeOf(after, featuresAfter))
          : null;
      const recorded = await recordChange(rest, guildId, "update_welcome_screen", entry ? [entry] : []);
      if (recorded.warning) warnings.push(recorded.warning);
      return ok(
        "Updated the welcome screen." + undoNote(recorded),
        {
          updated: true,
          ...changeData(recorded),
          before: {
            description: before.description ?? null,
            channels: before.welcome_channels.map((c) => ({
              channel_id: c.channel_id,
              description: c.description,
              emoji: c.emoji_id ? `<:${c.emoji_name ?? "emoji"}:${c.emoji_id}>` : (c.emoji_name ?? null),
            })),
          },
        },
        warnings
      );
    })
  );

  server.registerTool(
    "get_onboarding",
    {
      title: "Get onboarding",
      description:
        "The new-member onboarding flow: whether it is on, the default channels, and every question with its " +
        "options, in the shape update_onboarding takes (it replaces all questions, so send back the ones to keep).",
      inputSchema: { guild: guildParam },
      annotations: { readOnlyHint: true },
    },
    guarded(async ({ guild }) => {
      const { rest, guildId } = await enter(config, guild);
      const onboarding = (await rest.get(Routes.guildOnboarding(guildId))) as {
        enabled: boolean;
        mode?: number;
        prompts: Array<{
          title: string;
          type?: number;
          required?: boolean;
          single_select?: boolean;
          in_onboarding?: boolean;
          options: Array<{
            title: string;
            description?: string | null;
            emoji?: { id?: string | null; name?: string | null; animated?: boolean } | null;
            channel_ids?: string[];
            role_ids?: string[];
          }>;
        }>;
        default_channel_ids: string[];
      };
      const emojiOf = (e: { id?: string | null; name?: string | null; animated?: boolean } | null | undefined) =>
        e?.id ? `<${e.animated ? "a" : ""}:${e.name ?? "emoji"}:${e.id}>` : e?.name || undefined;
      const later = onboarding.prompts.filter((p) => p.in_onboarding === false).length;
      return ok(
        `Onboarding is ${onboarding.enabled ? "enabled" : "disabled"} with ` +
          `${onboarding.prompts.length} prompt(s)` +
          (later > 0 ? `, ${later} of them shown under Channels & Roles rather than while joining.` : "."),
        {
          enabled: onboarding.enabled,
          mode: onboarding.mode === 1 ? "advanced" : "default",
          default_channel_ids: onboarding.default_channel_ids,
          prompts: onboarding.prompts.map((p) => ({
            title: p.title,
            type: p.type === 1 ? "dropdown" : "multiple_choice",
            required: p.required ?? false,
            single_select: p.single_select ?? false,
            in_onboarding: p.in_onboarding !== false,
            options: p.options.map((o) => ({
              title: o.title,
              ...(o.description ? { description: o.description } : {}),
              ...(emojiOf(o.emoji) ? { emoji: emojiOf(o.emoji) } : {}),
              channels: o.channel_ids ?? [],
              roles: o.role_ids ?? [],
            })),
          })),
        }
      );
    })
  );

  server.registerTool(
    "update_onboarding",
    {
      title: "Update onboarding",
      description:
        "Configure the new-member onboarding flow on a Community server: prompts " +
        "with options that grant channels and roles, the default channels every " +
        "member sees, and the enabled state. Passing prompts replaces every " +
        "current question. Members pick these options themselves, so offering a " +
        "role that gives moderator or admin powers, or opens channels hidden from " +
        "everyone, needs confirming: the first call changes nothing and returns a " +
        "preview and a confirm_token, and repeating the call with the token saves " +
        "it.",
      inputSchema: {
        guild: guildParam,
        enabled: z.boolean().optional().describe("true turns onboarding on, false turns it off."),
        mode: z.enum(["default", "advanced"]).optional()
          .describe(
            "default counts only default channels toward the constraints; " +
            "advanced counts prompt option channels too."
          ),
        default_channels: z.array(z.string()).max(50).optional()
          .describe("Channel names or IDs every new member gets. Each must be one @everyone can see."),
        prompts: z
          .array(
            z.object({
              title: z.string().min(1).max(100),
              type: z.enum(["multiple_choice", "dropdown"]).optional()
                .describe("Default multiple_choice."),
              required: z.boolean().optional(),
              single_select: z.boolean().optional(),
              in_onboarding: z.boolean().optional()
                .describe(
                  `Asked while a new member joins (true), or only later under Channels & Roles (false). Discord asks at most ` +
                    `${MAX_JOIN_QUESTIONS} while joining; left out, the first ${MAX_JOIN_QUESTIONS} are.`
                ),
              options: z
                .array(
                  z.object({
                    title: z.string().min(1).max(50),
                    description: z.string().max(100).optional(),
                    emoji: z.string().max(100).optional()
                      .describe("Shown with the option: a Unicode emoji such as 🎮, or one of this server's own by name, <:name:id> or ID."),
                    channels: z.array(z.string()).optional()
                      .describe("Channels this option grants."),
                    roles: z.array(z.string()).optional()
                      .describe("Roles this option grants."),
                  })
                )
                .min(1)
                .max(MAX_PROMPT_OPTIONS)
                .describe(`1 to ${MAX_PROMPT_OPTIONS} options, Discord's limit; each grants at least one channel or role.`),
            })
          )
          .max(MAX_PROMPTS)
          .optional().describe("The questions new members answer; each option grants channels and roles. Replaces the current prompts."),
        confirm_token: confirmTokenParam,
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    guarded(async ({ guild, enabled, mode, default_channels, prompts, confirm_token }) => {
      const { rest, guildId } = await enter(config, guild);
      const perms = await botPermissions(rest, guildId);
      requirePermissions(
        perms,
        [
          [P.ManageGuild, "Manage Server"],
          [P.ManageRoles, "Manage Roles"],
          [P.ManageChannels, "Manage Channels"],
        ],
        "in this server"
      );
      if (
        enabled === undefined &&
        mode === undefined &&
        default_channels === undefined &&
        prompts === undefined
      ) {
        return fail("Pass at least one field to change.");
      }

      // Names resolve to IDs up front so a typo fails the whole call
      // instead of producing a half-configured flow.
      let defaultChannelIds: string[] | undefined;
      if (default_channels) {
        const picked = [];
        for (const entry of default_channels) picked.push(await resolveChannel(rest, guildId, entry));
        defaultChannelIds = picked.map((c) => c.id);
        // Discord takes as default channels only ones @everyone can see,
        // and its refusal names none of them
        // (DEFAULT_CHANNEL_REQUIRES_EVERYONE_ACCESS, seen live), so the
        // ones it would refuse are named here, before anything is sent.
        const { getRoles } = await import("../discord/guildData.js");
        const everyoneRoles = await getRoles(rest, guildId);
        const closed = picked.filter(
          (c) =>
            (computeChannelPermissions(
              "0",
              [],
              guildId,
              everyoneRoles,
              (c.permission_overwrites ?? []).map((o) => ({ ...o, type: Number(o.type) }))
            ) &
              P.ViewChannel) ===
            0n
        );
        if (closed.length > 0) {
          const one = closed.length === 1;
          return fail(
            `Discord takes as default channels only ones everyone can see, and ${joinWords(closed.map((c) => channelLabel(c)))} ` +
              `${one ? "is" : "are"} hidden from @everyone. Leave ${one ? "it" : "them"} out, or let @everyone see ` +
              `${one ? "it" : "them"} first. Nothing was changed.`,
            { error_kind: "validation", hidden: closed.map((c) => ({ id: c.id, name: c.name })) }
          );
        }
      }

      let builtPrompts:
        | Array<Record<string, unknown>>
        | undefined;
      // Questions that go under Channels & Roles because Discord asks only
      // MAX_JOIN_QUESTIONS while a member joins, said with the result.
      const laterOnes: string[] = [];
      if (prompts) {
        const { getRoles } = await import("../discord/guildData.js");
        const { resolveOne, noSingleMatch } = await import("../discord/resolve.js");
        const roles = await getRoles(rest, guildId);
        const asked = prompts.filter((p) => p.in_onboarding === true).length;
        if (asked > MAX_JOIN_QUESTIONS) {
          return fail(
            `${asked} questions are set to be asked while a member joins, and Discord asks at most ${MAX_JOIN_QUESTIONS} then. ` +
              "Set in_onboarding false on the others: they show under Channels & Roles. Nothing was changed.",
            { error_kind: "validation" }
          );
        }
        // Left out: asked while joining while there is room, else later.
        let room = MAX_JOIN_QUESTIONS - asked;
        const whileJoining = prompts.map((p) => {
          if (p.in_onboarding !== undefined) return p.in_onboarding;
          if (room > 0) {
            room -= 1;
            return true;
          }
          laterOnes.push(p.title);
          return false;
        });
        builtPrompts = [];
        const serverEmoji: { list?: Promise<ServerEmoji[]> } = {};
        for (const [promptIndex, prompt] of prompts.entries()) {
          const options: Array<Record<string, unknown>> = [];
          for (const [optionIndex, option] of prompt.options.entries()) {
            if (!option.channels?.length && !option.roles?.length) {
              return fail(
                `Option "${option.title}" grants nothing; every option ` +
                  "needs at least one channel or role.",
                { error_kind: "validation" }
              );
            }
            let emoji: Record<string, unknown> = {};
            if (option.emoji !== undefined) {
              const found = await welcomeEmoji(rest, guildId, option.emoji, serverEmoji);
              if (typeof found === "string") {
                return fail(`Option "${option.title}": ${found} Nothing was changed.`, { error_kind: "validation" });
              }
              emoji = {
                ...(found.emoji_id ? { emoji_id: found.emoji_id } : {}),
                ...(found.emoji_name ? { emoji_name: found.emoji_name } : {}),
                ...(found.emoji_id && (await serverEmoji.list)?.find((e) => e.id === found.emoji_id)?.animated === true ? { emoji_animated: true } : {}),
              };
            }
            const channelIds: string[] = [];
            for (const entry of option.channels ?? []) {
              channelIds.push((await resolveChannel(rest, guildId, entry)).id);
            }
            const roleIds: string[] = [];
            for (const entry of option.roles ?? []) {
              const resolution = resolveOne(
                entry,
                roles.map((r) => ({ id: r.id, name: r.name, type: "role" }))
              );
              if (!("match" in resolution)) {
                return fail(noSingleMatch("role", "roles", entry, resolution));
              }
              roleIds.push(resolution.match.id);
            }
            // New prompts and options still need id fields; Discord
            // replaces placeholder values with real snowflakes.
            options.push({
              id: String(optionIndex),
              title: option.title,
              ...(option.description ? { description: option.description } : {}),
              ...emoji,
              channel_ids: channelIds,
              role_ids: roleIds,
            });
          }
          builtPrompts.push({
            id: String(promptIndex),
            type: prompt.type === "dropdown" ? 1 : 0,
            title: prompt.title,
            options,
            single_select: prompt.single_select ?? false,
            required: prompt.required ?? false,
            in_onboarding: whileJoining[promptIndex],
          });
        }
      }

      // Roles anyone can now pick for themselves, in onboarding and later
      // under Channels & Roles. One that gives powers, or opens channels
      // hidden from everyone, hands that to whoever picks it. Prompts count
      // as on offer whenever onboarding is not being turned off, in case
      // Discord shows them while it is off.
      type Prompts = Array<{ options?: Array<{ role_ids?: string[] }> }>;
      const current = (await rest.get(Routes.guildOnboarding(guildId))) as { enabled?: boolean; prompts?: Prompts };
      const offered = (list: Prompts | undefined) =>
        new Set((list ?? []).flatMap((p) => (p.options ?? []).flatMap((o) => o.role_ids ?? [])));
      const before = current.enabled ? offered(current.prompts) : new Set<string>();
      const after = enabled === false ? new Set<string>() : offered((builtPrompts as Prompts | undefined) ?? current.prompts);
      const newly = [...after].filter((id) => !before.has(id));
      if (newly.length > 0) {
        const scene = await loadScene(rest, guildId);
        const offers = newly.flatMap((id) => {
          const role = scene.roles.find((r) => r.id === id);
          const grants = grantsForGivingRoles(scene, [id]);
          return role && hasGrants(grants) ? [{ role, grants }] : [];
        });
        if (offers.length > 0) {
          const names = offers.map((o) => quoted(String(o.role.name)));
          const said = offers.map((o) => `${quoted(String(o.role.name))} would let them ${grantPhrase(o.grants)}.`);
          const gate = gateDestructive({
            tool: "update_onboarding",
            args: {
              enabled: enabled ?? null,
              mode: mode ?? null,
              default_channels: defaultChannelIds ?? null,
              prompts: builtPrompts ? JSON.stringify(builtPrompts) : null,
              offers: offers.map((o) => `${o.role.id}:${grantsKey(o.grants)}`).sort(),
            },
            confirmToken: confirm_token,
            previewSummary:
              `Would let anyone in the server pick ${joinWords(names)} for themselves, in onboarding ` +
              `and later under Channels & Roles. ${said.join(" ")}`,
            dialogLines: offers.length > 1 ? offers.flatMap((o) => [`${quoted(String(o.role.name))}:`, ...grantLines(o.grants)]) : grantLines(offers[0].grants),
            previewDetails: {
              roles: offers.map((o) => ({ id: o.role.id, name: o.role.name, grants: grantLines(o.grants) })),
            },
          });
          if (gate) return gate;
        }
      }

      const onboarding = (await rest.put(Routes.guildOnboarding(guildId), {
        body: {
          ...(builtPrompts !== undefined ? { prompts: builtPrompts } : {}),
          ...(defaultChannelIds !== undefined
            ? { default_channel_ids: defaultChannelIds }
            : {}),
          ...(enabled !== undefined ? { enabled } : {}),
          ...(mode !== undefined ? { mode: mode === "advanced" ? 1 : 0 } : {}),
        },
        reason: "Onboarding updated via discord-mcp",
      })) as { enabled: boolean; prompts: Array<{ title: string; in_onboarding?: boolean }> };
      const entry = documentEntry(
        "onboarding",
        guildId,
        onboardingOf(current as Record<string, unknown>),
        onboardingOf({ ...current, ...onboarding } as Record<string, unknown>)
      );
      const recorded = await recordChange(rest, guildId, "update_onboarding", entry ? [entry] : []);

      return ok(
        `Onboarding is now ${onboarding.enabled ? "enabled" : "disabled"} ` +
          `with ${onboarding.prompts.length} prompt(s).` +
          undoNote(recorded) +
          (laterOnes.length > 0
            ? ` Discord asks at most ${MAX_JOIN_QUESTIONS} questions while a member joins, so ${joinWords(laterOnes.map((t) => quoted(t)))} ` +
              `${laterOnes.length === 1 ? "shows" : "show"} under Channels & Roles instead.`
            : ""),
        {
          enabled: onboarding.enabled,
          prompts: onboarding.prompts.map((p) => p.title),
          asked_while_joining: onboarding.prompts.filter((p) => p.in_onboarding !== false).map((p) => p.title),
          ...(onboarding.prompts.some((p) => p.in_onboarding === false)
            ? { under_channels_and_roles: onboarding.prompts.filter((p) => p.in_onboarding === false).map((p) => p.title) }
            : {}),
          ...changeData(recorded),
        },
        recorded.warning ? [recorded.warning] : []
      );
    })
  );

  server.registerTool(
    "list_integrations",
    {
      title: "List integrations",
      description:
        "The bots, apps, and Twitch or YouTube links installed on the server, and " +
        "whether each is on. Needs Manage Server.",
      inputSchema: { guild: guildParam },
      annotations: { readOnlyHint: true },
    },
    guarded(async ({ guild }) => {
      const { rest, guildId } = await enter(config, guild);
      const perms = await botPermissions(rest, guildId);
      requirePermissions(perms, [[P.ManageGuild, "Manage Server"]], "in this server");

      const integrations = (await rest.get(
        Routes.guildIntegrations(guildId)
      )) as APIGuildIntegration[];
      return ok(`${integrations.length} integration(s).`, {
        integrations: integrations.map((i) => ({
          id: i.id,
          name: i.name,
          type: i.type,
          enabled: i.enabled ?? null,
          application: i.application?.name ?? null,
        })),
      });
    })
  );

  server.registerTool(
    "delete_integration",
    {
      title: "Delete integration",
      description:
        "Remove an integration from the server. Safe to call directly: " +
        "the first call changes nothing and returns a preview plus a " +
        "confirm_token; repeating the call with the token removes it.",
      inputSchema: {
        integration_id: z.string().regex(/^\d{17,20}$/, "An integration ID is 17 to 20 digits.").describe("Integration ID from list_integrations."),
        guild: guildParam,
        reason: reasonParam,
        dry_run: dryRunParam,
        confirm_token: confirmTokenParam,
      },
      annotations: { readOnlyHint: false, destructiveHint: true },
    },
    guarded(async ({ integration_id, guild, reason, dry_run, confirm_token }) => {
      const { rest, guildId } = await enter(config, guild);
      const perms = await botPermissions(rest, guildId);
      requirePermissions(perms, [[P.ManageGuild, "Manage Server"]], "in this server");

      const integrations = (await rest.get(
        Routes.guildIntegrations(guildId)
      )) as APIGuildIntegration[];
      const target = integrations.find((i) => i.id === integration_id.trim());
      if (!target) {
        return fail(`No integration ${integration_id}. See list_integrations.`);
      }

      const gate = gateDestructive({
        tool: "delete_integration",
        args: { integration: target.id },
        dryRun: dry_run,
        confirmToken: confirm_token,
        previewSummary:
          `Would remove the ${plainText(target.type)} integration ${quoted(target.name)}. ` +
          "Anything it powers stops working.",
        previewDetails: { id: target.id, name: target.name, type: target.type },
        state: { name: target.name },
      });
      if (gate) return gate;

      await rest.delete(Routes.guildIntegration(guildId, target.id), {
        reason: reason ?? "Removed via discord-mcp",
      });
      // Discord takes the role it made for the integration along.
      invalidateGuildCaches(guildId);
      return ok(`Removed the integration ${quoted(target.name)}.`, {
        deleted: true,
        id: target.id,
      });
    })
  );

  server.registerTool(
    "list_server_templates",
    {
      title: "List server templates",
      description:
        "The templates made from this server, whose links start a new server with " +
        "the same layout. Needs Manage Server.",
      inputSchema: { guild: guildParam },
      annotations: { readOnlyHint: true },
    },
    guarded(async ({ guild }) => {
      const { rest, guildId } = await enter(config, guild);
      const perms = await botPermissions(rest, guildId);
      requirePermissions(perms, [[P.ManageGuild, "Manage Server"]], "in this server");

      const templates = (await rest.get(
        Routes.guildTemplates(guildId)
      )) as APITemplate[];
      return ok(`${templates.length} template(s).`, {
        templates: templates.map(templateDigest),
      });
    })
  );

  server.registerTool(
    "create_server_template",
    {
      title: "Create server template",
      description:
        "Snapshot this server's structure as a Discord template others " +
        "can create servers from. One template per server.",
      inputSchema: {
        guild: guildParam,
        name: z.string().min(1).max(100).describe("The template's name."),
        description: z.string().max(120).optional().describe("A short description shown with the template."),
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    guarded(async ({ guild, name, description }) => {
      const { rest, guildId } = await enter(config, guild);
      const perms = await botPermissions(rest, guildId);
      requirePermissions(perms, [[P.ManageGuild, "Manage Server"]], "in this server");

      const template = (await rest.post(Routes.guildTemplates(guildId), {
        body: { name, ...(description ? { description } : {}) },
      })) as APITemplate;
      return ok(
        `Template ${quoted(template.name)} created: ` +
          `https://discord.new/${template.code}`,
        templateDigest(template)
      );
    })
  );

  server.registerTool(
    "sync_server_template",
    {
      title: "Sync server template",
      description:
        "Update a template to match the server's roles, channels, and settings as " +
        "they are now. Whoever uses its link from then on gets the new layout.",
      inputSchema: {
        code: z.string().regex(TEMPLATE_REF, "A template code is letters, digits, and dashes, or a discord.new link.").describe("Template code from list_server_templates, or its discord.new link."),
        guild: guildParam,
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    guarded(async ({ code, guild }) => {
      const { rest, guildId } = await enter(config, guild);
      const perms = await botPermissions(rest, guildId);
      requirePermissions(perms, [[P.ManageGuild, "Manage Server"]], "in this server");

      const template = (await rest.put(
        Routes.guildTemplate(guildId, templateCode(code) ?? code.trim())
      )) as APITemplate;
      return ok(`Template ${quoted(template.name)} synced to the current server state.`, templateDigest(template));
    })
  );

  server.registerTool(
    "delete_server_template",
    {
      title: "Delete server template",
      description:
        "Delete a server template; its share link stops working. Safe to " +
        "call directly: the first call changes nothing and returns a " +
        "preview plus a confirm_token; repeating the call with the token " +
        "deletes it.",
      inputSchema: {
        code: z.string().regex(TEMPLATE_REF, "A template code is letters, digits, and dashes, or a discord.new link.").describe("Template code, or its discord.new link."),
        guild: guildParam,
        dry_run: dryRunParam,
        confirm_token: confirmTokenParam,
      },
      annotations: { readOnlyHint: false, destructiveHint: true },
    },
    guarded(async ({ code, guild, dry_run, confirm_token }) => {
      const { rest, guildId } = await enter(config, guild);
      const perms = await botPermissions(rest, guildId);
      requirePermissions(perms, [[P.ManageGuild, "Manage Server"]], "in this server");

      // The code, whether it came bare or inside its link.
      const clean = templateCode(code) ?? code.trim();
      const gate = gateDestructive({
        tool: "delete_server_template",
        args: { code: clean },
        dryRun: dry_run,
        confirmToken: confirm_token,
        previewSummary:
          `Would delete the template ${clean}; anyone holding its ` +
          "discord.new link can no longer use it.",
        previewDetails: { code: clean },
      });
      if (gate) return gate;

      await rest.delete(Routes.guildTemplate(guildId, clean));
      return ok(`Deleted the template ${clean}.`, {
        deleted: true,
        code: clean,
      });
    })
  );

  server.registerTool(
    "prune_members",
    {
      title: "Remove inactive members",
      description:
        "Remove members inactive for a number of days who hold no roles. " +
        "Needs Kick Members and Manage Server, or Administrator where the " +
        "owner has made pruning admin-only. " +
        "Safe to call directly: the first call counts who would go using " +
        "Discord's own preview and returns a confirm_token; repeating the " +
        "call with the token prunes for real.",
      inputSchema: {
        guild: guildParam,
        days: z.number().int().min(1).max(30)
          .describe("Inactivity threshold in days."),
        reason: reasonParam,
        dry_run: dryRunParam,
        confirm_token: confirmTokenParam,
      },
      annotations: { readOnlyHint: false, destructiveHint: true },
    },
    guarded(async ({ guild, days, reason, dry_run, confirm_token }) => {
      const { rest, guildId } = await enter(config, guild);
      const perms = await botPermissions(rest, guildId);
      requirePermissions(
        perms,
        [
          [P.KickMembers, "Kick Members"],
          [P.ManageGuild, "Manage Server"],
        ],
        "in this server"
      );

      // Since August 2026 a server owner can require Administrator for
      // pruning (the PRUNE_REQUIRES_ADMIN feature), and then Discord refuses
      // even the count. Checked first so the answer names that setting
      // instead of relaying a bare permission error.
      const guildInfo = (await rest.get(Routes.guild(guildId))) as APIGuild;
      if (
        guildInfo.features.includes(GuildFeature.PruneRequiresAdmin) &&
        (perms & P.Administrator) !== P.Administrator
      ) {
        return fail(
          "This server's owner has set pruning to require Administrator, and the bot " +
            "does not have Administrator here, so Discord refuses both the preview and " +
            "the prune. The owner can grant it, or turn that setting off.",
          { required_permission: "Administrator" }
        );
      }

      // Discord's native prune-count endpoint makes the preview exact.
      const count = (await rest.get(Routes.guildPrune(guildId), {
        query: new URLSearchParams({ days: String(days) }),
      })) as { pruned: number };

      const gate = gateDestructive({
        tool: "prune_members",
        args: { guild: guildId, days },
        dryRun: dry_run,
        confirmToken: confirm_token,
        previewSummary:
          `Would prune exactly ${count.pruned} member(s) inactive for ` +
          `${days}+ day(s) holding no roles. They can rejoin with invites.`,
        previewDetails: { would_prune: count.pruned, days },
        // A yes can be an hour old when it is used. A few more members
        // by then is what was agreed to; many more is not.
        state: { members: count.pruned },
        stillCovers: (then) => {
          const was = (then as { members: number }).members;
          return count.pruned <= was + Math.max(5, was * 0.1);
        },
      });
      if (gate) return gate;

      // Discord allows only a few prune executions per guild in a several
      // minute window (error 30040), and the rate limiter would otherwise
      // quietly queue the request for that entire window. A short abort
      // turns the wait into an answer.
      try {
        const result = (await rest.post(Routes.guildPrune(guildId), {
          body: { days, compute_prune_count: true },
          reason: reason ?? "Pruned via discord-mcp",
          signal: AbortSignal.timeout(15_000),
        })) as { pruned: number | null };
        return ok(`Pruned ${result.pruned ?? "an unknown number of"} member(s).`, {
          pruned: result.pruned,
          days,
        });
      } catch (err) {
        if (err instanceof Error && err.name === "AbortError") {
          // No answer in 15 seconds has two causes that look the same from
          // here, and only one of them means nothing happened.
          return fail(
            "Discord did not answer the prune within 15 seconds, so whether it ran is not known. " +
              "Either the server is large and the prune is still running, or Discord's allowance of a " +
              "few prunes per server every several minutes is used up and it never started. " +
              "Preview again in a few minutes: a count of 0 means it went through.",
            { outcome: "unknown" }
          );
        }
        throw err;
      }
    })
  );

  server.registerTool(
    "set_bot_presence",
    {
      title: "Set bot presence",
      description:
        "Change the bot's status dot and custom status text, which show in every server the bot is in. Needs " +
        "the gateway connection this server keeps by default.",
      inputSchema: {
        status: z.enum(["online", "idle", "dnd", "invisible"]).describe("online, idle, dnd (do not disturb), or invisible (shows as offline)."),
        activity_text: z.string().max(128).optional()
          .describe("Custom status text shown under the bot's name."),
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    guarded(async ({ status, activity_text }) => {
      // Like the bot's own profile, its presence shows everywhere it is.
      if (config.allowedServers) {
        return fail(
          "The bot's presence shows in every server it is in, and this install may act only in the servers in " +
            `${settingSource("ALLOWED_SERVERS")}. Nothing was changed.`,
          { error_kind: "permission" }
        );
      }
      const problem = await setPresence({ status, activityText: activity_text });
      if (problem) return fail(problem);
      return ok(
        `Presence set to ${status}` +
          (activity_text ? ` with status ${quoted(activity_text, 128)}` : "") +
          ".",
        { status, activity_text: activity_text ?? null }
      );
    })
  );
}
