// What a backup of a server holds: how the server is set up, in Discord's
// own field names, so a setting goes back the way it was read. Never
// messages, events, webhooks, or invite links.

// The parts a copy is made of, by the names the tools take.
export const PARTS = [
  "settings",
  "roles",
  "channels",
  "emojis",
  "stickers",
  "sounds",
  "onboarding",
  "welcome_screen",
  "rules_screening",
  "automod",
  "widget",
  "bans",
  "member_roles",
] as const;
export type Part = (typeof PARTS)[number];

export const PART_WORDS: Record<Part, string> = {
  settings: "the server settings",
  roles: "roles",
  channels: "channels",
  emojis: "emoji",
  stickers: "stickers",
  sounds: "soundboard sounds",
  onboarding: "onboarding",
  welcome_screen: "the welcome screen",
  rules_screening: "rules screening",
  automod: "AutoMod rules",
  widget: "the server widget",
  bans: "bans",
  member_roles: "members' roles",
};

export type Overwrite = { id: string; type: number; allow: string; deny: string };

export interface CopiedRole {
  id: string;
  name: string;
  permissions: string;
  colors: { primary_color: number; secondary_color: number | null; tertiary_color: number | null };
  hoist: boolean;
  mentionable: boolean;
  icon: string | null;
  // The saved icon picture, by its content (see store.ts).
  icon_file?: string;
  unicode_emoji: string | null;
  // Belongs to a bot, an integration, or boosting: Discord makes and removes
  // it, nobody else can.
  managed: boolean;
  // Whose it is, when managed.
  owner?: string;
}

export interface CopiedTag {
  id: string;
  name: string;
  moderated: boolean;
  emoji_id: string | null;
  emoji_name: string | null;
}

export interface CopiedChannel {
  id: string;
  type: number;
  name: string;
  parent_id: string | null;
  position: number;
  permission_overwrites: Overwrite[];
  topic?: string | null;
  nsfw?: boolean;
  rate_limit_per_user?: number;
  bitrate?: number;
  user_limit?: number;
  rtc_region?: string | null;
  video_quality_mode?: number;
  default_auto_archive_duration?: number | null;
  default_thread_rate_limit_per_user?: number;
  available_tags?: CopiedTag[];
  default_reaction_emoji?: { emoji_id: string | null; emoji_name: string | null } | null;
  default_sort_order?: number | null;
  default_forum_layout?: number;
  // Only the two a server owner sets: posts need a tag, and no download
  // button on media.
  flags?: number;
}

export interface CopiedEmoji {
  id: string;
  name: string;
  animated: boolean;
  roles: string[];
  managed: boolean;
  file?: string;
}

export interface CopiedSticker {
  id: string;
  name: string;
  description: string;
  tags: string;
  format_type: number;
  file?: string;
}

export interface CopiedSound {
  id: string;
  name: string;
  volume: number;
  emoji_id: string | null;
  emoji_name: string | null;
  file?: string;
}

export interface CopiedOnboarding {
  enabled: boolean;
  mode: number;
  default_channel_ids: string[];
  prompts: Array<{
    id: string;
    type: number;
    title: string;
    single_select: boolean;
    required: boolean;
    in_onboarding: boolean;
    options: Array<{
      id: string;
      title: string;
      description: string | null;
      emoji_id: string | null;
      emoji_name: string | null;
      emoji_animated: boolean;
      role_ids: string[];
      channel_ids: string[];
    }>;
  }>;
}

export interface CopiedWelcome {
  enabled: boolean;
  description: string | null;
  welcome_channels: Array<{ channel_id: string; description: string; emoji_id: string | null; emoji_name: string | null }>;
}

export interface CopiedScreening {
  enabled: boolean;
  description: string | null;
  form_fields: Array<Record<string, unknown>>;
}

export interface CopiedAutomodRule {
  id: string;
  name: string;
  event_type: number;
  trigger_type: number;
  trigger_metadata: Record<string, unknown>;
  actions: Array<{ type: number; metadata?: Record<string, unknown> }>;
  enabled: boolean;
  exempt_roles: string[];
  exempt_channels: string[];
}

export interface CopiedWidget {
  enabled: boolean;
  channel_id: string | null;
}

// The server's own settings, plus whether it is a Community server, which
// Discord keeps in its list of features.
export interface CopiedSettings {
  name: string;
  description: string | null;
  icon: string | null;
  banner: string | null;
  splash: string | null;
  discovery_splash: string | null;
  verification_level: number;
  explicit_content_filter: number;
  default_message_notifications: number;
  afk_channel_id: string | null;
  afk_timeout: number;
  system_channel_id: string | null;
  system_channel_flags: number;
  rules_channel_id: string | null;
  public_updates_channel_id: string | null;
  safety_alerts_channel_id: string | null;
  preferred_locale: string;
  premium_progress_bar_enabled: boolean;
  community: boolean;
  // Only the server's owner can change these; kept to be said.
  vanity_url_code: string | null;
}

export const IMAGE_SETTINGS = ["icon", "banner", "splash", "discovery_splash"] as const;
export type ImageSetting = (typeof IMAGE_SETTINGS)[number];

export interface ServerCopy {
  format: 1;
  guild: string;
  name: string;
  // When it was read, by the server's clock.
  read_at: string;
  // The bot that read it.
  bot: string;
  // Parts not in the copy because they could not be read, and why. A part
  // that is missing is never taken for an empty one.
  unread: Partial<Record<Part, string>>;
  // What is short in a part that is there, such as channels hidden from
  // the bot.
  short: Partial<Record<Part, string>>;
  settings: CopiedSettings;
  // The saved pictures of the server, by setting.
  images: Partial<Record<ImageSetting, string>>;
  // Low to high.
  roles: CopiedRole[];
  // In the order people see them.
  channels: CopiedChannel[];
  emojis?: CopiedEmoji[];
  stickers?: CopiedSticker[];
  sounds?: CopiedSound[];
  onboarding?: CopiedOnboarding;
  welcome_screen?: CopiedWelcome;
  rules_screening?: CopiedScreening;
  automod?: CopiedAutomodRule[];
  widget?: CopiedWidget;
  // Only when asked for.
  bans?: Array<{ id: string; reason: string | null }>;
  // Member id to the ids of their roles, for members who have any.
  member_roles?: Record<string, string[]>;
}

export const COMMUNITY = "COMMUNITY";
export const EDITABLE_FLAGS = (1 << 4) | (1 << 15);

// When an item was made, from its id.
export function madeAt(id: string): number {
  return Number((BigInt(id) >> 22n) + 1420070400000n);
}

// Values as text, whatever order their keys came in.
export function canonical(value: unknown): string {
  const sort = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(sort);
    if (v && typeof v === "object") {
      return Object.fromEntries(
        Object.keys(v as Record<string, unknown>)
          .sort()
          .filter((k) => (v as Record<string, unknown>)[k] !== undefined)
          .map((k) => [k, sort((v as Record<string, unknown>)[k])])
      );
    }
    return v;
  };
  return JSON.stringify(sort(value)) ?? "null";
}

export const VOICE_TYPES: ReadonlySet<number> = new Set([2, 13]);
export const FORUM_TYPES: ReadonlySet<number> = new Set([15, 16]);
export const CATEGORY = 4;
// The kinds a bot can create.
export const CREATABLE_TYPES: ReadonlySet<number> = new Set([0, 2, 4, 5, 13, 15, 16]);
// Kinds Discord only has on Community servers.
export const COMMUNITY_TYPES: ReadonlySet<number> = new Set([5, 13, 16]);

const SETTING_WORDS: Record<string, string> = {
  name: "name",
  description: "description",
  icon: "icon",
  banner: "banner",
  splash: "invite background",
  discovery_splash: "discovery background",
  verification_level: "verification level",
  explicit_content_filter: "explicit media filter",
  default_message_notifications: "default notifications",
  afk_channel_id: "AFK channel",
  afk_timeout: "AFK timeout",
  system_channel_id: "system messages channel",
  system_channel_flags: "system messages",
  rules_channel_id: "rules channel",
  public_updates_channel_id: "community updates channel",
  safety_alerts_channel_id: "safety alerts channel",
  preferred_locale: "server language",
  premium_progress_bar_enabled: "boost progress bar",
  community: "Community",
};
export const settingWord = (field: string): string => SETTING_WORDS[field] ?? field;
