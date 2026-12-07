// Which mentions in a message's text may ping. The default is none: a model
// echoing someone's text must never be able to mass-ping by accident, and a
// higher mode is chosen on purpose, per message.
export const MENTION_MODES = {
  none: [],
  users: ["users"],
  roles_and_users: ["users", "roles"],
  everything: ["users", "roles", "everyone"],
} as const satisfies Record<string, readonly string[]>;

export type MentionMode = keyof typeof MENTION_MODES;

export const MENTION_MODE_NAMES = Object.keys(MENTION_MODES) as [MentionMode, ...MentionMode[]];

// Discord's allowed_mentions for a mode. A reply pings the person replied to
// only when some mentions are allowed.
export function allowedMentions(mode: MentionMode | undefined, reply = false): { parse: string[]; replied_user?: boolean } {
  const m = mode ?? "none";
  return { parse: [...MENTION_MODES[m]], ...(reply ? { replied_user: m !== "none" } : {}) };
}
