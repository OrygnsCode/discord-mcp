import type { REST } from "@discordjs/rest";
import { Routes } from "discord-api-types/v10";
import { belowRole, compareRolesLowToHigh, type RoleLite } from "../discord/preflight.js";
import type { CopiedAutomodRule, CopiedOnboarding, CopiedScreening, CopiedWelcome, CopiedWidget } from "./copy.js";
import { mergeOrder } from "./plan.js";
import { automodRules, onboardingOf, screeningOf, welcomeOf, widgetOf } from "./read.js";
import { onboardingBody } from "./want.js";

// Writing the settings that are one document each, and the order of roles,
// for a restore and for undoing one.

type Raw = Record<string, unknown>;

export const DOCUMENTS = ["onboarding", "welcome_screen", "rules_screening", "widget"] as const;
export type DocumentKind = (typeof DOCUMENTS)[number];
export type Documents = {
  onboarding: CopiedOnboarding;
  welcome_screen: CopiedWelcome;
  rules_screening: CopiedScreening;
  widget: CopiedWidget;
};

export const isDocument = (kind: string): kind is DocumentKind => (DOCUMENTS as readonly string[]).includes(kind);

const screeningPath = (guildId: string) => `/guilds/${guildId}/member-verification` as const;

// A document as it is, or undefined when it cannot be read.
export async function readDocument<K extends DocumentKind>(rest: REST, guildId: string, kind: K, features: readonly string[]): Promise<Documents[K] | undefined> {
  try {
    if (kind === "onboarding") return onboardingOf((await rest.get(Routes.guildOnboarding(guildId))) as Raw) as Documents[K];
    if (kind === "widget") return widgetOf((await rest.get(Routes.guildWidgetSettings(guildId))) as Raw) as Documents[K];
    if (kind === "welcome_screen") return welcomeOf((await rest.get(Routes.guildWelcomeScreen(guildId))) as Raw, features) as Documents[K];
    return screeningOf((await rest.get(screeningPath(guildId))) as Raw, features) as Documents[K];
  } catch {
    return undefined;
  }
}

// Writes a document and returns it as Discord has it afterwards.
export async function writeDocument<K extends DocumentKind>(rest: REST, guildId: string, kind: K, doc: Documents[K], now: Documents[K], reason: string): Promise<Documents[K]> {
  if (kind === "onboarding") {
    const answer = (await rest.put(Routes.guildOnboarding(guildId), {
      body: onboardingBody(doc as CopiedOnboarding, now as CopiedOnboarding),
      reason,
    })) as Raw | undefined;
    return (answer?.prompts ? onboardingOf(answer) : doc) as Documents[K];
  }
  if (kind === "widget") {
    await rest.patch(Routes.guildWidgetSettings(guildId), { body: doc, reason });
    return doc;
  }
  if (kind === "welcome_screen") {
    const w = doc as CopiedWelcome;
    await rest.patch(Routes.guildWelcomeScreen(guildId), { body: { ...w, description: w.description ?? "" }, reason });
    return doc;
  }
  const s = doc as CopiedScreening;
  await rest.patch(screeningPath(guildId), { body: { enabled: s.enabled, description: s.description ?? "", form_fields: s.form_fields }, reason });
  return doc;
}

export function automodBody(rule: CopiedAutomodRule, creating: boolean): Raw {
  return {
    name: rule.name,
    event_type: rule.event_type,
    ...(creating ? { trigger_type: rule.trigger_type } : {}),
    trigger_metadata: rule.trigger_metadata,
    actions: rule.actions,
    enabled: rule.enabled,
    exempt_roles: rule.exempt_roles,
    exempt_channels: rule.exempt_channels,
  };
}

export async function readAutomod(rest: REST, guildId: string): Promise<CopiedAutomodRule[] | undefined> {
  try {
    return automodRules((await rest.get(Routes.guildAutoModerationRules(guildId))) as Raw[]);
  } catch {
    return undefined;
  }
}

// The roles a bot may move, low to high: those below its own highest.
export function movableRoles(roles: readonly RoleLite[], guildId: string, botTop: { id: string; position: number } | undefined): RoleLite[] {
  return roles.filter((r) => r.id !== guildId && belowRole(r, botTop)).sort(compareRolesLowToHigh);
}

// Puts the roles a bot may move in this order, low to high. Roles it does
// not name stay right above the one they are above now. Returns the order
// before and after, or undefined when they were in order already.
//
// Discord refuses a position at or above the bot's own role, and roles made
// through its API all arrive at position 1, so a server can have more roles
// below the bot than positions. Any reorder numbers them all anew (seen
// live 2026-12-23), so the lowest role is sent to where it is first, and
// the full order after that.
export async function applyRoleOrder(
  rest: REST,
  guildId: string,
  roles: readonly RoleLite[],
  botRoleIds: readonly string[],
  wanted: readonly string[],
  reason: string
): Promise<{ before: string[]; after: string[]; roles?: RoleLite[] } | undefined> {
  const topOf = (list: readonly RoleLite[]) => [...list].filter((r) => botRoleIds.includes(r.id)).sort(compareRolesLowToHigh).at(-1);
  let live = roles;
  const before = movableRoles(live, guildId, topOf(live)).map((r) => r.id);
  const may = new Set(before);
  const after = mergeOrder(wanted.filter((id) => may.has(id)), before);
  if (after.length < 2 || after.every((id, i) => id === before[i])) return undefined;
  const send = async (body: Array<{ id: string; position: number }>) => {
    const answer = (await rest.patch(Routes.guildRoles(guildId), { body, reason })) as RoleLite[] | undefined;
    if (Array.isArray(answer)) live = answer;
  };
  if (after.length >= (topOf(live)?.position ?? 0)) await send([{ id: before[0]!, position: 1 }]);
  await send(after.map((id, i) => ({ id, position: i + 1 })));
  return { before, after, ...(live === roles ? {} : { roles: [...live] }) };
}
