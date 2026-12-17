import { PermissionFlagsBits } from "discord-api-types/v10";
import { PERMISSION_PRESETS, belowRole, highestRole } from "./preflight.js";

// Where the bot stands in a server: the permissions its tools use that it
// lacks, and the roles above its own, which it cannot manage. Pure, so the
// rules are tested without a network.

// What the bot is invited with: everything the tools use, without
// Administrator.
export const RECOMMENDED_PERMISSIONS: bigint = PERMISSION_PRESETS.admin!;
const ADMINISTRATOR = PermissionFlagsBits.Administrator;

// Permission names as Discord's server settings show them, where the
// library's names differ.
const SHOWN: Record<string, string> = {
  ManageGuild: "Manage Server",
  ManageGuildExpressions: "Manage Expressions",
  CreateGuildExpressions: "Create Expressions",
  CreateInstantInvite: "Create Invite",
  ViewChannel: "View Channels",
  ModerateMembers: "Timeout Members",
  UseVAD: "Use Voice Activity",
  Stream: "Video",
  SendMessagesInThreads: "Send Messages in Threads",
  UseExternalEmojis: "Use External Emoji",
};

// Some permissions have two names in the library (an old one kept for
// compatibility); each is listed once, under the newer name.
const NAME_OF = new Map<bigint, string>();
for (const [name, bit] of Object.entries(PermissionFlagsBits)) NAME_OF.set(bit, name);

export function permissionName(bit: bigint): string {
  const flag = NAME_OF.get(bit) ?? "";
  return SHOWN[flag] ?? flag.replace(/([a-z])([A-Z])/g, "$1 $2");
}

export interface RoleHere {
  id: string;
  name: string;
  position: number;
  permissions: string;
  managed?: boolean;
  tags?: { bot_id?: string };
}

export interface BotPlace {
  // The bot's highest role, when it has one.
  top: RoleHere | undefined;
  administrator: boolean;
  // The recommended permissions it lacks in the server, as bits and as
  // Discord names them. A channel can still take more away.
  missingBits: bigint[];
  missing: string[];
  // The roles it cannot manage: those at or above its own highest, other
  // than its own and other apps' roles (which nobody can hand out anyway).
  above: RoleHere[];
  // Whether its role sits too low, and the count that says so: how many of
  // the roles it could manage are above it, leaving out roles with
  // Administrator, which belong at the top.
  low: boolean;
  over: number;
  of: number;
}

const isAdmin = (r: RoleHere) => (BigInt(r.permissions) & ADMINISTRATOR) === ADMINISTRATOR;

// Discord puts a bot's role at the bottom of the list when it joins, and
// somebody has to drag it up. A bot below one or two roles is usually meant
// to be: owners keep their own role on top. So it sits too low only when at
// least half of the roles it could manage are above it.
const tooLow = (over: number, of: number) => over > 0 && over * 2 >= of;

export function botPlace(guildId: string, roles: RoleHere[], botRoleIds: string[]): BotPlace {
  const top = highestRole(botRoleIds, roles);
  // The @everyone role shares its ID with the server and applies to all.
  let have = BigInt(roles.find((r) => r.id === guildId)?.permissions ?? "0");
  for (const r of roles) if (botRoleIds.includes(r.id)) have |= BigInt(r.permissions);
  const administrator = (have & ADMINISTRATOR) === ADMINISTRATOR;
  const missingBits = administrator
    ? []
    : [...NAME_OF.keys()].filter((bit) => (RECOMMENDED_PERMISSIONS & bit) === bit && (have & bit) !== bit);
  const ordinary = roles.filter((r) => r.id !== guildId && !botRoleIds.includes(r.id) && !r.managed && !r.tags?.bot_id);
  const above = ordinary.filter((r) => !belowRole(r, top)).sort((a, b) => b.position - a.position);
  const over = above.filter((r) => !isAdmin(r)).length;
  const of = ordinary.filter((r) => !isAdmin(r)).length;
  return {
    top,
    administrator,
    missingBits,
    missing: missingBits.map(permissionName),
    above,
    low: top === undefined || tooLow(over, of),
    over,
    of,
  };
}

// The permissions a tool cannot do without, with the tools that need each
// one. The rest of the recommended set (embeds, files, voice, slash commands
// and the like) matters only for some uses: the setup check lists it and
// leaves it at that. An install that loads only some tools is told only
// about theirs.
const P = PermissionFlagsBits;
export const NEEDED_BY: ReadonlyArray<readonly [bigint, readonly string[]]> = [
  [P.ViewChannel, ["list_channels"]],
  [P.SendMessages, ["send_message", "schedule_message", "create_poll", "create_forum_post"]],
  [P.SendMessagesInThreads, ["reply_to_forum_post"]],
  [P.ReadMessageHistory, ["search_messages", "forward_message", "add_reactions"]],
  [P.AddReactions, ["add_reactions"]],
  [P.ManageChannels, ["create_channel", "update_channel", "delete_channel", "reorder_channels"]],
  [P.ManageRoles, ["create_role", "update_role", "assign_role", "set_channel_permissions"]],
  [P.ManageGuild, ["update_server", "create_automod_rule", "update_welcome_screen", "create_server_template"]],
  [P.ManageMessages, ["delete_message", "bulk_delete_messages"]],
  [P.PinMessages, ["pin_message", "unpin_message"]],
  [P.CreatePublicThreads, ["create_thread"]],
  [P.ManageThreads, ["update_thread", "delete_thread", "delete_forum_post"]],
  [P.ManageWebhooks, ["create_webhook", "list_webhooks"]],
  [P.CreateEvents, ["create_event"]],
  [P.ManageEvents, ["update_event", "cancel_event"]],
  [P.CreateGuildExpressions, ["create_emoji", "create_sticker", "create_soundboard_sound"]],
  [P.ManageGuildExpressions, ["update_emoji", "delete_emoji", "delete_sticker"]],
  [P.KickMembers, ["kick_member", "prune_members"]],
  [P.BanMembers, ["ban_member", "unban_member", "bulk_ban"]],
  [P.ModerateMembers, ["timeout_member", "remove_timeout"]],
  [P.ManageNicknames, ["update_member"]],
  [P.MoveMembers, ["disconnect_member"]],
  [P.ViewAuditLog, ["get_audit_log"]],
  [P.CreateInstantInvite, ["create_invite"]],
  [P.SetVoiceChannelStatus, ["set_voice_channel_status"]],
  [P.Connect, ["set_voice_channel_status"]],
];

// Of the permissions given by name, the ones these tools cannot do without,
// or with no tools given, any tool.
export function neededFrom(missing: readonly string[], tools?: ReadonlySet<string>): string[] {
  return NEEDED_BY.filter(([bit, by]) => missing.includes(permissionName(bit)) && (!tools || by.some((t) => tools.has(t)))).map(([bit]) => permissionName(bit));
}

// The tools a role that sits too low gets in the way of.
const RANKED = ["create_role", "update_role", "delete_role", "reorder_roles", "bulk_update_roles", "assign_role", "remove_role", "kick_member", "ban_member", "timeout_member", "update_member"];
export function rankMatters(tools: ReadonlySet<string>): boolean {
  return RANKED.some((t) => tools.has(t));
}
