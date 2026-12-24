import { describePowers, joinWords, POWER_PERMISSIONS } from "../discord/grants.js";
import { quoted } from "../discord/names.js";
import { PART_WORDS, PARTS, type Part, type ServerCopy } from "./copy.js";
import { changedWords, putBackWords, type Plan, type Step } from "./plan.js";

// A plan as a person reads it: every change with what it changes, and the
// things that are simply made again named together.

export interface Section {
  part: Part;
  lines: string[];
}

const NAMED = 60;
const some = (names: string[]) => (names.length > NAMED ? `${names.slice(0, NAMED).join(", ")}, and ${names.length - NAMED} more` : names.join(", "));
const withNotes = (s: Step, line: string) => (s.notes?.length ? `${line} ${s.notes.join(" ")}` : line);
// "the role "Mod"" is "Mod" in a list of roles.
const short = (s: Step) => s.label.replace(/^the (role|sticker|sound|AutoMod rule|category) /, "");
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

export function restoreWords(plan: Plan, copy: ServerCopy): Section[] {
  const out: Section[] = [];
  for (const part of PARTS) {
    const steps = plan.steps.filter((s) => s.part === part);
    if (steps.length === 0) continue;
    const lines: string[] = [];
    const made = steps.filter((s) => s.do === "create");
    if (made.length > 0 && part === "channels") lines.push(...madeChannels(made, copy));
    else if (made.length > 0) {
      const name = (s: Step) => {
        const role = part === "roles" ? copy.roles.find((r) => r.id === s.copyId) : undefined;
        const powers = role ? describePowers(BigInt(role.permissions) & POWER_PERMISSIONS) : [];
        return powers.length > 0 ? `${short(s)} (can ${joinWords(powers)})` : short(s);
      };
      lines.push(`Made again: ${some(made.map(name))}.`);
    }
    for (const s of made) for (const n of s.notes ?? []) lines.push(`${cap(s.label)}: ${n}`);
    for (const s of steps) {
      if (s.do === "change" && part === "settings") lines.push(...(s.differs ?? []).map((d) => `${cap(putBackWords(d))}.`));
      else if (s.do === "change") lines.push(withNotes(s, `${cap(s.label)}: ${(s.differs ?? []).map(putBackWords).join("; ")}.`));
      if (s.do !== "order") continue;
      const orders = (s.differs ?? []).map((d) => d.what);
      if (part === "roles") lines.push(`In order ${orders[0]}.`);
      else if (orders.length > 0) lines.push(...orders.map((o) => `In order again, ${o}.`));
      else lines.push("What is made again goes back to its place in the list.");
    }
    const given = steps.filter((s) => s.do === "give");
    if (given.length > 0) {
      const byRole = new Map<string, string[]>();
      for (const s of given) for (const r of s.roles ?? []) byRole.set(r, [...(byRole.get(r) ?? []), s.label]);
      for (const [id, names] of byRole) lines.push(`${quoted(copy.roles.find((r) => r.id === id)?.name ?? id)} back to ${names.length} member${names.length === 1 ? "" : "s"}: ${some(names)}.`);
    }
    const banned = steps.filter((s) => s.do === "ban");
    if (banned.length > 0) lines.push(`Banned again, ${banned.length}: ${some(banned.map((s) => s.label))}.`);
    const removed = steps.filter((s) => s.do === "remove");
    if (removed.length > 0) lines.push(`Deleted, made since the copy: ${some(removed.map(short))}.`);
    out.push({ part, lines });
  }
  return out;
}

function madeChannels(steps: Step[], copy: ServerCopy): string[] {
  const made = new Set(steps.map((s) => s.copyId));
  const under = new Map<string | null, Step[]>();
  for (const s of steps) {
    const c = copy.channels.find((x) => x.id === s.copyId)!;
    const key = c.type === 4 ? c.id : c.parent_id;
    under.set(key, [...(under.get(key) ?? []), s]);
  }
  return [...under].map(([id, list]) => {
    const category = id === null ? undefined : copy.channels.find((c) => c.id === id);
    const inside = list.filter((s) => s.copyId !== id).map((s) => s.label);
    if (category && made.has(id!)) return `Made again: the category ${quoted(category.name)}${inside.length > 0 ? `, with ${some(inside)}` : ""}.`;
    return `Made again${category ? ` in ${quoted(category.name)}` : ""}: ${some(inside)}.`;
  });
}

// What happened to the server since the copy, from the same plan.
export function sinceWords(plan: Plan): { deleted: string[]; changed: string[]; made: string[] } {
  const deleted: string[] = [];
  const changed: string[] = [];
  for (const s of plan.steps) {
    if (s.do === "create") deleted.push(s.label);
    else if (s.do === "change") changed.push(s.part === "settings" ? (s.differs ?? []).map((d) => cap(changedWords(d))).join("; ") : `${cap(s.label)}: ${(s.differs ?? []).map(changedWords).join("; ")}`);
    else if (s.do === "order" && (s.differs ?? []).length > 0) changed.push(`${cap(s.label)} is another one. In the copy, ${(s.differs ?? []).map((d) => d.what).join("; ")}`);
    else if (s.do === "give") changed.push(`${s.label} lost ${s.roles!.length} role${s.roles!.length === 1 ? "" : "s"}`);
    else if (s.do === "ban") changed.push(`${s.label} is not banned any more`);
  }
  return { deleted, changed, made: plan.newer.map((n) => n.label) };
}

const THINGS: Record<Part, [string, string]> = {
  settings: ["server setting", "server settings"],
  roles: ["role", "roles"],
  channels: ["channel", "channels"],
  emojis: ["emoji", "emoji"],
  stickers: ["sticker", "stickers"],
  sounds: ["sound", "sounds"],
  onboarding: ["onboarding", "onboarding"],
  welcome_screen: ["welcome screen", "welcome screen"],
  rules_screening: ["rules screening", "rules screening"],
  automod: ["AutoMod rule", "AutoMod rules"],
  widget: ["widget", "widget"],
  bans: ["ban", "bans"],
  member_roles: ["member", "members"],
};
export const things = (part: Part, n: number): string => `${n} ${THINGS[part][n === 1 ? 0 : 1]}`;

// One line for a whole plan: "3 roles and 14 channels made again, 9 changed
// back, 2 deleted".
export function planLine(steps: readonly Step[]): string {
  const count = (does: Step["do"]) => {
    const by = new Map<Part, number>();
    for (const s of steps) if (s.do === does) by.set(s.part, (by.get(s.part) ?? 0) + (does === "change" && s.part === "settings" ? (s.fields?.length ?? 1) : 1));
    return joinWords([...by].map(([part, n]) => (DOCUMENT_PARTS.has(part) ? PART_WORDS[part] : things(part, n))));
  };
  const [made, changed, removed, given, banned] = [count("create"), count("change"), count("remove"), steps.filter((s) => s.do === "give").length, steps.filter((s) => s.do === "ban").length];
  return [
    made ? `${made} made again` : "",
    changed ? `${changed} changed back` : "",
    given > 0 ? `roles given back to ${given} member${given === 1 ? "" : "s"}` : "",
    banned > 0 ? `${banned} ${banned === 1 ? "person" : "people"} banned again` : "",
    steps.some((s) => s.do === "order") ? "the order put back" : "",
    removed ? `${removed} deleted` : "",
  ].filter(Boolean).join("; ");
}
const DOCUMENT_PARTS: ReadonlySet<Part> = new Set(["onboarding", "welcome_screen", "rules_screening", "widget"]);

// What a copy holds, in numbers.
export function holds(copy: ServerCopy): Record<string, number | boolean> {
  return {
    roles: copy.roles.length,
    channels: copy.channels.filter((c) => c.type !== 4).length,
    categories: copy.channels.filter((c) => c.type === 4).length,
    ...(copy.emojis ? { emoji: copy.emojis.length } : {}),
    ...(copy.stickers ? { stickers: copy.stickers.length } : {}),
    ...(copy.sounds ? { sounds: copy.sounds.length } : {}),
    ...(copy.automod ? { automod_rules: copy.automod.length } : {}),
    ...(copy.onboarding?.prompts.length ? { onboarding_questions: copy.onboarding.prompts.length } : {}),
    ...(copy.bans ? { bans: copy.bans.length } : {}),
    ...(copy.member_roles ? { members_with_their_roles: Object.values(copy.member_roles).filter((r) => r.length > 0).length } : {}),
  };
}

export function holdsLine(copy: ServerCopy): string {
  const h = holds(copy);
  const say = (n: unknown, one: string, many: string) => (typeof n === "number" && n > 0 ? [`${n} ${n === 1 ? one : many}`] : []);
  return joinWords([
    ...say(h.channels, "channel", "channels"),
    ...say(h.categories, "category", "categories"),
    ...say(h.roles, "role", "roles"),
    ...say(h.emoji, "emoji", "emoji"),
    ...say(h.stickers, "sticker", "stickers"),
    ...say(h.sounds, "sound", "sounds"),
    ...say(h.automod_rules, "AutoMod rule", "AutoMod rules"),
    ...say(h.bans, "ban", "bans"),
    ...say(h.members_with_their_roles, "member's roles", "members' roles"),
    "the server's settings",
  ]);
}

// What is not in a copy, or short in it.
export function missingFrom(copy: ServerCopy): string[] {
  return PARTS.flatMap((p) => [
    ...(copy.unread[p] ? [`${cap(PART_WORDS[p])} ${PLURAL_WORDS.has(p) ? "are" : "is"} not in it: ${copy.unread[p]}.`] : []),
    ...(copy.short[p] ? [`${cap(PART_WORDS[p])}: ${copy.short[p]}.`] : []),
  ]);
}
const PLURAL_WORDS: ReadonlySet<Part> = new Set(["settings", "roles", "channels", "emojis", "stickers", "sounds", "automod", "bans", "member_roles"]);
