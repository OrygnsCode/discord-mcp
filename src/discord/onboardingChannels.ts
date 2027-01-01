import { Routes, type APIGuildOnboarding } from "discord-api-types/v10";
import type { REST } from "@discordjs/rest";
import { channelLabel, joinWords } from "./grants.js";
import { seenByAll, type RoleLite } from "./preflight.js";

// The channels a server's onboarding sends new members to. Discord wants
// them visible to everyone: in some servers it refuses a change that hides
// one (350003), in others it takes the change and then refuses the next one
// to the onboarding itself. Both were seen live, so hiding one is said, not
// stopped.

// Discord's number for the refusal.
export const ONBOARDING_REFUSAL = 350003;

// The ids, when onboarding is on. None when it is off, or the bot may not
// read it: then nothing can be said about it.
export async function onboardingChannels(rest: REST, guildId: string): Promise<Set<string>> {
  try {
    const o = (await rest.get(Routes.guildOnboarding(guildId))) as APIGuildOnboarding;
    return channelsOf(o);
  } catch {
    return new Set();
  }
}

export function channelsOf(o: APIGuildOnboarding | undefined): Set<string> {
  if (o?.enabled !== true) return new Set();
  return new Set([
    ...(o.default_channel_ids ?? []),
    ...(o.prompts ?? []).flatMap((p) => (p.options ?? []).flatMap((x) => x.channel_ids ?? [])),
  ]);
}

interface Overwrites {
  id: string;
  name?: string | null;
  type?: number;
  before: ReadonlyArray<{ id: string; allow: string; deny: string }>;
  after: ReadonlyArray<{ id: string; allow: string; deny: string }>;
}

// Which of these channels everyone sees now and would not after the change,
// and onboarding uses. Discord is asked only when a change hides one.
export async function hidesFromOnboarding(
  rest: REST,
  guildId: string,
  roles: readonly RoleLite[],
  changes: readonly Overwrites[],
  rolesAfter: readonly RoleLite[] = roles
): Promise<Overwrites[]> {
  const base = (list: readonly RoleLite[]) => BigInt(list.find((r) => r.id === guildId)?.permissions ?? "0");
  const hidden = changes.filter((c) => seenByAll(guildId, base(roles), c.before) && !seenByAll(guildId, base(rolesAfter), c.after));
  if (hidden.length === 0) return [];
  const used = await onboardingChannels(rest, guildId);
  return hidden.filter((c) => used.has(c.id));
}

// What a plan's step says about one. Not part of what is approved: taking
// the channel out of onboarding is what the plan advises.
export const ONBOARDING_USES_IT = "the server's onboarding uses it, so Discord may refuse to hide it";

const TAKE_OUT = "update_onboarding takes a channel out of it, or Server Settings > Onboarding in Discord";

const MAX_NAMED = 8;
function named(list: ReadonlyArray<{ name?: string | null; type?: number }>): string {
  const shown = list.slice(0, MAX_NAMED).map(channelLabel);
  return joinWords(list.length > MAX_NAMED ? [...shown, `${list.length - MAX_NAMED} more`] : shown);
}

// Before the change.
export function onboardingRisk(list: ReadonlyArray<{ name?: string | null; type?: number }>, stops: string): string {
  const one = list.length === 1;
  return (
    `The server's onboarding sends new members to ${named(list)}, and this hides ${one ? "it" : "them"} from everyone. ` +
    `Discord can refuse that${stops}. Take ${one ? "it" : "them"} out of onboarding first (${TAKE_OUT}), or leave ${one ? "it" : "them"} visible.`
  );
}

// After Discord took it.
export function onboardingLeft(list: ReadonlyArray<{ name?: string | null; type?: number }>): string {
  const one = list.length === 1;
  return `The server's onboarding still sends new members to ${named(list)}, which ${one ? "is" : "are"} hidden from them now. ${TAKE_OUT}.`;
}

// After Discord refused it. What to say for an error, when it is that one.
export function onboardingRefusal(err: unknown): string | undefined {
  return (err as { code?: unknown } | undefined)?.code === ONBOARDING_REFUSAL ? ONBOARDING_REFUSED : undefined;
}
export const ONBOARDING_REFUSED =
  "Discord refused this (350003): a channel the server's onboarding uses has to stay visible to everyone. " +
  `Take it out of onboarding first, then try again: ${TAKE_OUT}.`;
