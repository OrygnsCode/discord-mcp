import { createHash } from "node:crypto";
import { PermissionFlagsBits as P } from "discord-api-types/v10";
import { channelLabel, describePowers, joinWords, powerClause, POWER_PERMISSIONS } from "../discord/grants.js";
import { plainText, quoted } from "../discord/names.js";
import { emojiSlots, soundSlots, stickerSlots } from "../discord/limits.js";
import { ALL_PERMISSIONS, belowRole, communityNeedsAdministrator, computeGuildPermissions, permissionWords, type RoleLite } from "../discord/preflight.js";
import { sortGroup } from "../tools/categoryMove.js";
import {
  canonical,
  CATEGORY,
  COMMUNITY,
  COMMUNITY_TYPES,
  CREATABLE_TYPES,
  IMAGE_SETTINGS,
  madeAt,
  PART_WORDS,
  settingWord,
  type CopiedAutomodRule,
  type CopiedChannel,
  type CopiedEmoji,
  type CopiedOnboarding,
  type CopiedRole,
  type CopiedSettings,
  type CopiedSound,
  type CopiedSticker,
  type CopiedWelcome,
  type ImageSetting,
  type Part,
  type ServerCopy,
} from "./copy.js";
import {
  effective,
  ROLE_FIELDS,
  sameField,
  sameOnboarding,
  sameOverwrites,
  seenByAll,
  wantedAutomod,
  wantedChannel,
  wantedOnboarding,
  wantedRole,
  wantedWelcome,
  type Fields,
  type Ids,
  type Listed,
  type Scene,
  type Withheld,
} from "./want.js";

// What it takes to make a server like its copy again, worked out without
// changing anything. The same plan answers "what changed since?" and is
// what a person agrees to before a restore.
//
// Three rules hold throughout:
//   - what could not be read, then or now, is left alone;
//   - what was made since the copy stays, unless its removal was asked for;
//   - each step stands by itself, so one that fails does not take the rest
//     with it, and planning again finds exactly what is left.

export type Doing = "create" | "change" | "order" | "remove" | "give" | "ban";

// One thing that differs, both ways round: what it is now, and what the
// copy has. For permissions, what putting it back gives and takes.
export interface Difference {
  what: string;
  // The same thing in the same words, where `what` changes with its state or
  // with how somebody is called.
  about?: string;
  now?: string;
  copy?: string;
  gives?: string[];
  takes?: string[];
  // A role's or member's settings in one channel: which permissions, and how
  // they stand there now and in the copy.
  settings?: Array<{ permissions: string[]; now: Setting; copy: Setting }>;
}

export type Setting = "allowed" | "denied" | "not set";

export interface Step {
  part: Part;
  do: Doing;
  // Stable from one planning to the next: which item, by its id in the copy
  // (or, for one to remove, on the server).
  key: string;
  label: string;
  copyId?: string;
  liveId?: string;
  // Discord's field names, for a change.
  fields?: string[];
  differs?: Difference[];
  notes?: string[];
  // Where a channel goes back to, for listing it under its category.
  under?: string;
  // Roles to give a member back, by their ids in the copy.
  roles?: string[];
  // How the item stands now, as a digest: a yes is for changing that, and not
  // for what somebody wrote there in the meantime.
  seen?: string;
}

export interface Plan {
  steps: Step[];
  // What a person should look at before agreeing.
  risks: string[];
  // The same without what changes by itself, such as how many members have a
  // role, and those numbers, by role.
  gist: string[];
  counts: Record<string, number>;
  // What this cannot do, or leaves alone, and why.
  notes: string[];
  // Those of them that are about something that is not as in the copy and
  // will not be. With any of these, not all is as in the backup.
  beyond: string[];
  // Made since the copy and staying.
  newer: Array<{ part: Part; id: string; label: string }>;
  // Id in the copy to id on the server, for what is there.
  pairs: Pairs;
  // Which of them are only by the same name: made since, by somebody.
  remade: ReadonlySet<string>;
  // The keys of everything that differs from the copy, whether or not there
  // is a step for it.
  differing: ReadonlySet<string>;
}

export interface Pairs {
  roles: Map<string, string>;
  channels: Map<string, string>;
  emojis: Map<string, string>;
  stickers: Map<string, string>;
  sounds: Map<string, string>;
  automod: Map<string, string>;
}

export interface PlanInput {
  copy: ServerCopy;
  now: ServerCopy;
  scene: Scene;
  // The bot's highest role; it manages only roles below it.
  botTop: { id: string; position: number } | undefined;
  // Every role on the server with its position, as Discord has it.
  liveRoles: readonly RoleLite[];
  // Where items made again by an earlier undo or restore are now.
  aliases: Readonly<Record<string, string>>;
  // Channels of the copy that exist but are hidden from the bot now, with
  // their ids on the server.
  hidden: ReadonlyMap<string, string>;
  // Channels with messages in them.
  withMessages: ReadonlySet<string>;
  people: ReadonlyMap<string, string>;
  // With more bans than are read: those of the copy that were looked up one
  // by one and are lifted.
  lifted?: ReadonlySet<string>;
  // Who of the people to ban again is in the server, where known.
  present?: ReadonlySet<string>;
  // How many members have each role, where known.
  holders?: Readonly<Record<string, number>>;
  hasFile: (sha: string | undefined) => boolean;
  parts?: ReadonlySet<Part>;
  removeNewer?: boolean;
  // Only to see what differs: what the bot may change does not matter.
  looking?: boolean;
  // Items to leave as they are, by id in the copy or on the server, and
  // settings by name.
  leave?: ReadonlySet<string>;
}

const PLACEHOLDER = "new:";
export const isPlaceholder = (id: string): boolean => id.startsWith(PLACEHOLDER);

// Which item on the server is the copy's: the one with its id, or the one
// that took its place, or, when it is gone, the only one of its kind and
// name, for something a person made again by hand.
function pair<T extends { id: string }>(
  copy: readonly T[],
  now: readonly T[],
  aliases: Readonly<Record<string, string>>,
  keys: ReadonlyArray<(item: T, side: "copy" | "now") => string | undefined>,
  // Whether two of one name can be the same thing at all.
  could: (copy: T, now: T) => boolean = () => true
): { ids: Map<string, string>; byName: Set<string> } {
  const ids = new Map<string, string>();
  const byName = new Set<string>();
  const free = new Map(now.map((x) => [x.id, x]));
  const take = (id: string, live: string) => {
    ids.set(id, live);
    free.delete(live);
  };
  for (const c of copy) if (free.has(c.id)) take(c.id, c.id);
  for (const c of copy) {
    if (ids.has(c.id)) continue;
    let at = c.id;
    for (let hops = 0; hops < 20 && aliases[at]; hops += 1) at = aliases[at]!;
    if (free.has(at)) take(c.id, at);
  }
  for (const key of keys) {
    const group = (list: Iterable<T>, side: "copy" | "now") => {
      const out = new Map<string, T[]>();
      for (const x of list) {
        const k = key(x, side);
        if (k !== undefined) out.set(k, [...(out.get(k) ?? []), x]);
      }
      return out;
    };
    const there = group(free.values(), "now");
    for (const [k, list] of group(copy.filter((c) => !ids.has(c.id)), "copy")) {
      const match = there.get(k);
      if (list.length !== 1 || match?.length !== 1 || !could(list[0]!, match[0]!)) continue;
      take(list[0]!.id, match[0]!.id);
      byName.add(list[0]!.id);
    }
  }
  return { ids, byName };
}

const family = (type: number) => (type === 0 || type === 5 ? "text" : String(type));

export function pairUp(copy: ServerCopy, now: ServerCopy, aliases: Readonly<Record<string, string>>): Pairs & { remade: Set<string> } {
  const roles = pair(copy.roles, now.roles, aliases, [
    (r) => (r.managed ? (r.owner ? `managed:${r.owner}` : undefined) : `role:${r.name}`),
  ]);
  const isCategory = (c: CopiedChannel) => c.type === CATEGORY;
  const categories = pair(copy.channels.filter(isCategory), now.channels.filter(isCategory), aliases, [(c) => c.name]);
  const inside = (c: CopiedChannel, side: "copy" | "now") =>
    c.parent_id === null ? "top" : side === "now" ? c.parent_id : categories.ids.get(c.parent_id);
  const rest = pair(copy.channels.filter((c) => !isCategory(c)), now.channels.filter((c) => !isCategory(c)), aliases, [
    (c, side) => {
      const where = inside(c, side);
      return where === undefined ? undefined : `${family(c.type)}:${where}:${c.name}`;
    },
    (c) => `${family(c.type)}:${c.name}`,
  ]);
  // An emoji is its picture: another one uploaded under the old name is not
  // the one that is gone.
  const sameFile = (a: { file?: string }, b: { file?: string }) => !a.file || !b.file || a.file === b.file;
  const emojis = pair(copy.emojis ?? [], now.emojis ?? [], aliases, [(e) => `${e.animated}:${e.name}`], sameFile);
  const stickers = pair(copy.stickers ?? [], now.stickers ?? [], aliases, [(s) => s.name], sameFile);
  const sounds = pair(copy.sounds ?? [], now.sounds ?? [], aliases, [(s) => s.name], sameFile);
  const automod = pair(copy.automod ?? [], now.automod ?? [], aliases, [
    (r) => `${r.trigger_type}:${r.name}`,
    // Discord allows one rule of each of these kinds, so the one that is
    // there is the one to change.
    (r) => (r.trigger_type === 1 ? undefined : `only:${r.trigger_type}`),
  ]);
  return {
    roles: roles.ids,
    channels: new Map([...categories.ids, ...rest.ids]),
    emojis: emojis.ids,
    stickers: stickers.ids,
    sounds: sounds.ids,
    automod: automod.ids,
    remade: new Set([roles, categories, rest, emojis, stickers, sounds, automod].flatMap((p) => [...p.byName])),
  };
}

// --- words ---

const VERIFICATION = ["none", "low", "medium", "high", "very high"];
const FILTER = ["off", "members without roles", "all members"];
const hex = (n: number | null) => (n === null ? "none" : `#${n.toString(16).padStart(6, "0")}`);
const onOff = (v: unknown) => (v ? "on" : "off");
const TYPE_WORDS: Record<number, string> = { 0: "text", 5: "announcement" };

function colorWords(c: CopiedRole["colors"]): string {
  if (c.primary_color === 0 && c.secondary_color === null) return "no color";
  return [c.primary_color, c.secondary_color, c.tertiary_color].filter((x) => x !== null).map((x) => hex(x)).join(" to ");
}

const seenAs = (...parts: unknown[]): string => createHash("sha256").update(canonical(parts)).digest("hex").slice(0, 12);

function permissionDifference(what: string, now: string, copy: string): Difference {
  const [a, b] = [BigInt(now), BigInt(copy)];
  return { what, gives: permissionWords(b & ~a), takes: permissionWords(a & ~b) };
}

export function roleLabel(name: string): string {
  return name === "@everyone" ? "@everyone" : `the role ${quoted(name)}`;
}

function emojiLabel(e: { name: string }): string {
  return `:${plainText(e.name)}:`;
}

const several = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;
const onboardingWords = (o: CopiedOnboarding) => `${several(o.prompts.length, "question")}, ${several(o.default_channel_ids.length, "default channel")}, ${onOff(o.enabled)}`;
const welcomeWords = (w: CopiedWelcome) => `${several(w.welcome_channels.length, "card")}, ${onOff(w.enabled)}`;
// Two sides in short, or what else is different where those read the same.
const bothSides = (now: string, copy: string, otherwise: string): Difference => (now === copy ? { what: otherwise, about: "it" } : { what: "", about: "it", now, copy });

// One role's or member's settings in a channel, permission by permission.
function settingsDifference(what: string, about: string, now: { allow: string; deny: string } | undefined, copy: { allow: string; deny: string } | undefined): Difference {
  const at = (o: { allow: string; deny: string } | undefined, bit: bigint): Setting =>
    (BigInt(o?.allow ?? 0) & bit) !== 0n ? "allowed" : (BigInt(o?.deny ?? 0) & bit) !== 0n ? "denied" : "not set";
  const by = new Map<string, NonNullable<Difference["settings"]>[number]>();
  const all = (BigInt(now?.allow ?? 0) ^ BigInt(copy?.allow ?? 0)) | (BigInt(now?.deny ?? 0) ^ BigInt(copy?.deny ?? 0));
  for (let bit = 1n; bit <= all; bit <<= 1n) {
    if ((all & bit) === 0n) continue;
    const [is, was] = [at(now, bit), at(copy, bit)];
    const name = permissionWords(bit, "channel")[0] ?? `permission ${bit}`;
    const group = by.get(`${is}>${was}`);
    if (group) group.permissions.push(name);
    else by.set(`${is}>${was}`, { permissions: [name], now: is, copy: was });
  }
  return { what, about, settings: [...by.values()] };
}

// How a difference reads: going back, or having happened.
export function putBackWords(d: Difference): string {
  if (d.settings) return `${d.what} (${d.settings.map((x) => `${x.permissions.join(", ")} from ${x.now} to ${x.copy}`).join("; ")})`;
  if (d.gives || d.takes) {
    const parts = [
      d.gives?.length ? `gives back ${d.gives.join(", ")}` : "",
      d.takes?.length ? `takes away ${d.takes.join(", ")}` : "",
    ].filter(Boolean);
    return `${d.what} (${parts.join("; ") || "no difference that counts"})`;
  }
  if (d.now === undefined && d.copy === undefined) return d.what;
  return `${d.what} ${d.now ?? "none"} back to ${d.copy ?? "none"}`.trimStart();
}

export function changedWords(d: Difference): string {
  if (d.settings) return `${d.what} (${d.settings.map((x) => `${x.permissions.join(", ")} was ${x.copy}, now ${x.now}`).join("; ")})`;
  if (d.gives || d.takes) {
    const parts = [
      d.gives?.length ? `lost ${d.gives.join(", ")}` : "",
      d.takes?.length ? `gained ${d.takes.join(", ")}` : "",
    ].filter(Boolean);
    return `${d.what} (${parts.join("; ") || "no difference that counts"})`;
  }
  if (d.now === undefined && d.copy === undefined) return `${d.what} changed`;
  return `${d.what} was ${d.copy ?? "none"}, now ${d.now ?? "none"}`.trimStart();
}

// --- the plan ---

export function planRestore(input: PlanInput): Plan {
  const { copy, now, scene, aliases } = input;
  const readAt = Date.parse(copy.read_at);
  const wants = (part: Part) => !input.parts || input.parts.has(part);
  const left = (item: { id: string }, liveId?: string) => input.leave !== undefined && (input.leave.has(item.id) || (liveId !== undefined && input.leave.has(liveId)));
  const steps: Step[] = [];
  const risks: string[] = [];
  const gist: string[] = [];
  const counts: Record<string, number> = {};
  const risk = (text: string, same = text) => {
    risks.push(text);
    gist.push(same);
  };
  const notes: string[] = [];
  // Said about something that is not as in the copy and stays that way, by
  // the item it is about.
  const beyond = new Map<string, string>();
  const stays = (key: string, text: string) => {
    notes.push(text);
    beyond.set(key, text);
  };
  const newer: Plan["newer"] = [];
  const { remade, ...pairs } = pairUp(copy, now, aliases);
  const everyone = scene.guildId;
  // What the bot can do once the roles are as in the copy. Whoever wrecked a
  // server may have given everyone Administrator, the bot with it, and that
  // is gone by the time the channels are due.
  const asIs: Scene = input.looking
    ? { ...scene, administrator: true, permissions: ALL_PERMISSIONS, features: [...scene.features, "ENHANCED_ROLE_COLORS", "ROLE_ICONS", "VIP_REGIONS"], boosts: 3 }
    : scene;
  let acting: Scene = asIs;

  // Everything that differs, whoever may change it. What the steps below
  // leave of it is said at the end.
  const truth: Pick<Plan, "steps"> = input.looking ? { steps } : planRestore({ ...input, looking: true, removeNewer: false });

  // Parts left alone, by why.
  const leftAlone = new Map<string, Part[]>();
  const alone = (why: string, part: Part) => leftAlone.set(why, [...(leftAlone.get(why) ?? []), part]);

  // Parts the copy lacks, or the server would not show now.
  const mayNot = new Map<Part, string>();
  const usable = (part: Part): boolean => {
    if (!wants(part)) return false;
    const inCopy = part === "settings" || part === "roles" || part === "channels" || copy[part as keyof ServerCopy] !== undefined;
    const optional = part === "bans" || part === "member_roles";
    if (!inCopy) {
      const why = copy.unread[part];
      if (why) alone(`not in this backup, since ${why}`, part);
      else if (optional && input.parts) alone("not in this backup, which was made without them", part);
      return false;
    }
    if (now.unread[part]) {
      alone(`cannot be compared, since ${now.unread[part]}`, part);
      return false;
    }
    // Said up front rather than refused one step at a time, and nothing else
    // may count on something here being made.
    const missing = input.looking || acting.administrator ? [] : NEEDS[part].filter(([bit]) => (acting.permissions & bit) === 0n);
    if (missing.length > 0) {
      mayNot.set(part, joinWords(missing.map(([, name]) => name)));
      // Only worth saying when there is something to put back there.
      if (truth.steps.some((s) => s.part === part)) {
        const once = missing.some(([bit]) => (scene.permissions & bit) !== 0n) ? " once the roles are as in the backup" : "";
        alone(`not as in the backup, but the bot is missing ${joinWords(missing.map(([, name]) => name))}${once}`, part);
      }
      return false;
    }
    if (copy.short[part]) notes.push(`${cap(PART_WORDS[part])}: ${copy.short[part]}.`);
    return true;
  };

  const nowChannels = new Map(now.channels.map((c) => [c.id, c]));
  // What each item of the copy will be on the server. Something that will
  // be made has a placeholder; something that will not has nothing.
  const planned = { roles: new Map(pairs.roles), channels: new Map(pairs.channels), emojis: new Map(pairs.emojis) };
  const ids: Ids = {
    role: (id) => (id === everyone ? everyone : planned.roles.get(id)),
    channel: (id) => planned.channels.get(id) ?? input.hidden.get(id) ?? (nowChannels.has(id) && !listed.channel(id) ? id : undefined),
    emoji: (id) => planned.emojis.get(id),
    hidden: (id) => !planned.channels.has(id) && input.hidden.has(id),
  };
  const listed: Listed = {
    role: ((set) => (id: string) => set.has(id))(new Set(copy.roles.map((r) => r.id))),
    channel: ((set) => (id: string) => set.has(id))(new Set(copy.channels.map((c) => c.id))),
  };
  const nowRoles = new Map(now.roles.map((r) => [r.id, r]));
  const position = new Map(input.liveRoles.map((r) => [r.id, r.position]));
  const nameAll = (names: readonly string[]) => `${names.slice(0, 50).join(", ")}${names.length > 50 ? `, and ${names.length - 50} more` : ""}`;
  const manageable = (id: string) => input.looking || scene.guildId === id || belowRole({ id, position: position.get(id) ?? 0 }, input.botTop);
  const roleName = (id: string) => (id === everyone ? "@everyone" : quoted(copy.roles.find((r) => planned.roles.get(r.id) === id)?.name ?? nowRoles.get(id)?.name ?? id));

  // Discord lets a bot set only permissions it has itself, so some may stay
  // as they are. Said with where and which way: whether more people can do
  // something than in the copy is what matters most.
  const short = { opens: new Map<string, string[]>(), closes: new Map<string, string[]>() };
  const lacks = (where: string, who: string, w: Pick<Withheld, "opens" | "closes">) => {
    for (const way of ["opens", "closes"] as const) {
      if (w[way] === 0n) continue;
      const what = `${who} ${way === "opens" ? "can do more than" : "gets less than"} in the backup (${permissionWords(w[way], "channel").join(", ")})`;
      short[way].set(what, [...(short[way].get(what) ?? []), where]);
    }
  };

  // ----- roles
  const doesRoles = usable("roles");
  const roleSteps: Step[] = [];
  // Changes that take something away from the bot itself, for the end.
  const roleStepsLast: Step[] = [];
  if (doesRoles) {
    const botAt = copy.roles.findIndex((r) => r.id === input.botTop?.id);
    const then = new Map<string, string>();
    for (const [at, role] of [...copy.roles.entries()].reverse()) {
      const liveId = role.id === everyone ? everyone : pairs.roles.get(role.id);
      const live = liveId ? nowRoles.get(liveId) : undefined;
      if (left(role, liveId)) continue;
      const label = roleLabel(role.name);
      const key = `role:${role.id}`;
      const lost = (had: bigint, gets: bigint, comes: string) => {
        const why = "the bot does not have that itself, and Discord lets a bot set only what it has";
        const [less, more] = [had & ~gets, gets & ~had];
        if (less !== 0n) stays(`${key}:less`, `${cap(label)} ${comes} without ${permissionWords(less).join(", ")}, which it had in the backup: ${why}.`);
        if (more === 0n) return;
        const text = `${cap(label)} keeps ${permissionWords(more).join(", ")}, which it did not have in the backup: ${why}. Somebody with those permissions has to take it away.`;
        stays(`${key}:more`, text);
        if ((more & POWER_PERMISSIONS) !== 0n) risk(text);
      };
      if (!live) {
        if (role.managed && !input.looking) {
          const whose = role.owner?.startsWith("bot:") ? "a bot that is no longer in the server; add the bot again and it comes with it" : role.owner === "boosters" ? "server boosting; Discord makes it with the first boost" : "an integration; adding that again brings it";
          stays(key, `${cap(label)} is not made again: it belongs to ${whose}.`);
          continue;
        }
        planned.roles.set(role.id, PLACEHOLDER + role.id);
        const want = wantedRole(role, undefined, asIs);
        const extra: string[] = [];
        lost(BigInt(role.permissions), BigInt(want.permissions as string), "comes back");
        if (role.icon && !("icon" in want)) extra.push("Without its icon: this server's boosts do not allow role icons now.");
        else if (role.icon && !input.hasFile(role.icon_file)) extra.push("Without its icon, which could not be saved.");
        if (role.colors.secondary_color !== null && (want.colors as CopiedRole["colors"]).secondary_color === null) extra.push("In one color: this server's boosts do not allow gradients now.");
        if (botAt >= 0 && at > botAt) extra.push("It was above the bot's own role and comes back below it; a person can drag it up.");
        roleSteps.push({ part: "roles", do: "create", key, label, copyId: role.id, ...(extra.length ? { notes: extra } : {}) });
        continue;
      }
      const want = wantedRole(role, live, asIs);
      const fields: string[] = [];
      const differs: Difference[] = [];
      for (const field of ROLE_FIELDS) {
        if (!(field in want)) continue;
        const before = live[field as keyof CopiedRole];
        if (sameField(field, want[field], before)) continue;
        if (field === "icon") {
          if (role.icon && live.icon_file && live.icon_file === role.icon_file) continue;
          if (role.icon && !input.hasFile(role.icon_file) && !input.looking) {
            stays(`${key}:icon`, `${cap(label)}: its earlier icon could not be saved, so it cannot be put back.`);
            continue;
          }
          differs.push({ what: "icon" });
        } else if (field === "permissions") differs.push(permissionDifference("permissions", live.permissions, want.permissions as string));
        else if (field === "name") differs.push({ what: "name", now: quoted(live.name), copy: quoted(role.name) });
        else if (field === "colors") differs.push({ what: "color", now: colorWords(live.colors), copy: colorWords(want.colors as CopiedRole["colors"]) });
        else if (field === "hoist") differs.push({ what: "shown separately", now: onOff(live.hoist), copy: onOff(role.hoist) });
        else if (field === "mentionable") differs.push({ what: "mentionable", now: onOff(live.mentionable), copy: onOff(role.mentionable) });
        else differs.push({ what: "emoji", now: live.unicode_emoji ?? "none", copy: role.unicode_emoji ?? "none" });
        fields.push(field);
      }
      const same = BigInt(role.permissions) === BigInt(want.permissions as string);
      if (fields.length === 0 && same) continue;
      if (!manageable(live.id)) {
        const what = joinWords([...new Set([...differs.map((d) => d.what), ...(same ? [] : ["permissions"])])]);
        if (live.managed && scene.bot.roles.includes(live.id)) stays(key, `The bot's own role is not as it was (${what}). It cannot change that itself; a person can, in Server Settings.`);
        else stays(key, `${cap(label)} is not as it was (${what}), but it is at or above the bot's own role, so the bot cannot change it. Move the bot's role above it first.`);
        continue;
      }
      lost(BigInt(role.permissions), BigInt(want.permissions as string), "stays");
      if (fields.length === 0) continue;
      const step: Step = { part: "roles", do: "change", key, label, copyId: role.id, liveId: live.id, fields, differs, seen: seenAs(...fields.map((x) => live[x as keyof CopiedRole])) };
      const takes = BigInt(live.permissions) & ~BigInt(want.permissions as string);
      if (!input.looking && live.id !== everyone && scene.bot.roles.includes(live.id) && takes !== 0n) roleStepsLast.push(step);
      else {
        roleSteps.push(step);
        if (fields.includes("permissions")) then.set(live.id, want.permissions as string);
      }
      const powers = BigInt(want.permissions as string) & ~BigInt(live.permissions) & POWER_PERMISSIONS;
      if (powers !== 0n) {
        const n = input.holders?.[live.id];
        if (n !== undefined && live.id !== everyone) counts[live.id] = n;
        const text = (who: string) => `${cap(label)} gets powers back: ${joinWords(describePowers(powers))}. That goes to ${who}.`;
        if (role.id === everyone) risk(text("everyone in the server"));
        else risk(text(n === undefined ? "whoever has it" : `the ${n} member${n === 1 ? "" : "s"} who ${n === 1 ? "has" : "have"} it now`), text("whoever has it"));
      }
    }
    if (then.size > 0 && !input.looking) {
      const roles = scene.roles.map((r) => (then.has(r.id) ? { ...r, permissions: then.get(r.id)! } : r));
      const permissions = computeGuildPermissions([...scene.bot.roles], everyone, roles);
      acting = { ...scene, roles, permissions, administrator: permissions === ALL_PERMISSIONS };
    }
    const order = roleOrder(input, planned.roles, manageable, left);
    const nameOf = (id: string) => (isPlaceholder(id) ? quoted(copy.roles.find((r) => PLACEHOLDER + r.id === id)?.name) : roleName(id));
    if (order.differs) {
      roleSteps.push({
        part: "roles",
        do: "order",
        key: "role-order",
        label: "the order of the roles",
        differs: [{ what: `from the top: ${[...order.wanted].reverse().map(nameOf).join(", ")}` }],
      });
    }
    // The bot cannot move roles from its own up. Its own place does not
    // count: moving it up is what makes a restore work.
    if (!input.looking) {
      const movable = new Set(order.wanted);
      const after = [...order.wanted, ...now.roles.map((r) => r.id).filter((id) => id !== everyone && !movable.has(id))].filter((id) => id !== input.botTop?.id);
      const known = copy.roles.flatMap((r) => (left(r, planned.roles.get(r.id)) ? [] : (planned.roles.get(r.id) ?? []))).filter((id) => after.includes(id));
      const wanted = mergeOrder(known, after);
      if (canonical(wanted) !== canonical(after)) {
        const lifted = known.filter((id) => !movable.has(id) && wanted.slice(wanted.indexOf(id) + 1).some((x) => movable.has(x)));
        stays(
          "role-order:above",
          lifted.length > 0
            ? `${cap(joinWords(lifted.map(nameOf)))} ${lifted.length === 1 ? "is" : "are"} at or above the bot's own role now, so the bot cannot move ${lifted.length === 1 ? "it" : "them"} back down.`
            : "The roles above the bot's own are in another order than in the backup, and the bot cannot move those."
        );
      }
    }
  }

  // ----- emoji, stickers, sounds
  const expressionSteps: Step[] = [];
  if (usable("emojis")) {
    const there = new Map((now.emojis ?? []).map((e) => [e.id, e]));
    for (const e of copy.emojis ?? []) {
      const live = there.get(pairs.emojis.get(e.id) ?? "");
      if (e.managed || left(e, live?.id)) continue;
      const step = { part: "emojis" as const, key: `emoji:${e.id}`, label: emojiLabel(e), copyId: e.id };
      const roles = e.roles.flatMap((r) => ids.role(r) ?? []).sort();
      if (!live) {
        if (!input.hasFile(e.file) && !input.looking) {
          stays(step.key, `${emojiLabel(e)} cannot be made again: its picture could not be saved, or the saved one is damaged.`);
          continue;
        }
        // Limited to roles that are all gone, it would be open to everyone.
        if (e.roles.length > 0 && roles.length === 0 && !input.looking) {
          stays(step.key, `${emojiLabel(e)} is not made again: the roles it was limited to are gone.`);
          continue;
        }
        planned.emojis.set(e.id, PLACEHOLDER + e.id);
        expressionSteps.push({ ...step, do: "create" });
        continue;
      }
      const differs: Difference[] = [];
      const fields: string[] = [];
      if (live.name !== e.name) {
        fields.push("name");
        differs.push({ what: "name", now: emojiLabel(live), copy: emojiLabel(e) });
      }
      if (roles.length === 0 && e.roles.length > 0) {
        stays(`${step.key}:roles`, `${emojiLabel(e)} was limited to roles that are gone, so ${live.roles.length > 0 ? "who can use it stays as it is" : "everyone can use it"}.`);
      } else if (canonical(roles) !== canonical(live.roles)) {
        fields.push("roles");
        differs.push({ what: "who can use it", now: live.roles.length ? live.roles.map(roleName).join(", ") : "everyone", copy: roles.length ? roles.map((r) => (isPlaceholder(r) ? quoted(copy.roles.find((x) => PLACEHOLDER + x.id === r)?.name) : roleName(r))).join(", ") : "everyone" });
      }
      if (fields.length > 0) expressionSteps.push({ ...step, do: "change", liveId: live.id, fields, differs, seen: seenAs(live.name, live.roles) });
    }
  }
  if (usable("stickers")) {
    const there = new Map((now.stickers ?? []).map((s) => [s.id, s]));
    for (const s of copy.stickers ?? []) {
      const live = there.get(pairs.stickers.get(s.id) ?? "");
      if (left(s, live?.id)) continue;
      const step = { part: "stickers" as const, key: `sticker:${s.id}`, label: `the sticker ${quoted(s.name)}`, copyId: s.id };
      if (!live) {
        if (input.hasFile(s.file) || input.looking) expressionSteps.push({ ...step, do: "create" });
        else stays(step.key, `${cap(step.label)} cannot be made again: its picture could not be saved, or the saved one is damaged.`);
        continue;
      }
      const changed = (["name", "description", "tags"] as const).filter((f) => live[f] !== s[f]);
      if (changed.length > 0) {
        expressionSteps.push({ ...step, do: "change", liveId: live.id, fields: [...changed], differs: changed.map((f) => ({ what: f, now: quoted(live[f]), copy: quoted(s[f]) })), seen: seenAs(...changed.map((x) => live[x])) });
      }
    }
  }
  if (usable("sounds")) {
    const there = new Map((now.sounds ?? []).map((s) => [s.id, s]));
    for (const s of copy.sounds ?? []) {
      const live = there.get(pairs.sounds.get(s.id) ?? "");
      if (left(s, live?.id)) continue;
      const step = { part: "sounds" as const, key: `sound:${s.id}`, label: `the sound ${quoted(s.name)}`, copyId: s.id };
      if (!live) {
        if (input.hasFile(s.file) || input.looking) expressionSteps.push({ ...step, do: "create" });
        else stays(step.key, `${cap(step.label)} cannot be made again: its file could not be saved, or the saved one is damaged.`);
        continue;
      }
      const emoji = s.emoji_id ? ids.emoji(s.emoji_id) : undefined;
      const wanted: Pick<CopiedSound, "name" | "volume" | "emoji_id" | "emoji_name"> = {
        name: s.name,
        volume: s.volume,
        emoji_id: emoji ?? null,
        emoji_name: s.emoji_id && !emoji ? null : s.emoji_name,
      };
      const fields = (["name", "volume"] as const).filter((f) => live[f] !== wanted[f]) as string[];
      if (live.emoji_id !== wanted.emoji_id || (wanted.emoji_id === null && live.emoji_name !== wanted.emoji_name)) fields.push("emoji");
      if (fields.length > 0) {
        expressionSteps.push({
          ...step,
          do: "change",
          liveId: live.id,
          fields,
          seen: seenAs(live.name, live.volume, live.emoji_id, live.emoji_name),
          differs: fields.map((f) => (f === "name" ? { what: f, now: quoted(live.name), copy: quoted(s.name) } : f === "volume" ? { what: f, now: String(live.volume), copy: String(s.volume) } : { what: "its emoji" })),
        });
      }
    }
  }

  // ----- the server's own settings, first the part others wait for
  const settings = usable("settings");
  const switchesCommunity = settings && copy.settings.community !== now.settings.community && !leftSetting(input.leave, "community");
  const maySwitch = input.looking || acting.administrator;
  if (switchesCommunity && !maySwitch) {
    const on = copy.settings.community;
    stays("settings:community", `Community stays ${on ? "off" : "on"}: ${communityNeedsAdministrator(on)}${on ? " Turn it on in Server Settings under Enable Community, then restore again." : ""}`);
  }
  const wasCommunity = switchesCommunity && maySwitch && copy.settings.community;
  // Discord turns it on only with both of its channels there.
  const willBe = (id: string | null) =>
    id !== null && (ids.channel(id) !== undefined || (wants("channels") && copy.channels.some((c) => c.id === id && CREATABLE_TYPES.has(c.type) && !left(c))));
  const turnsCommunityOn = wasCommunity && (input.looking || (willBe(copy.settings.rules_channel_id) && willBe(copy.settings.public_updates_channel_id)));
  if (wasCommunity && !turnsCommunityOn) stays("settings:community", "Community cannot be turned on again: its rules channel or updates channel is gone and not coming back.");
  const turnsCommunityOff = switchesCommunity && maySwitch && !copy.settings.community;
  const communityThen = now.settings.community || turnsCommunityOn;

  // ----- channels
  const doesChannels = usable("channels");
  const channelSteps: Step[] = [];
  // What the server can have by the time its channels are made.
  const then: Scene = turnsCommunityOn ? { ...acting, features: [...acting.features, COMMUNITY] } : acting;
  const everyoneMay = (role: { permissions: string } | undefined) => BigInt(role?.permissions ?? 0);
  const everyoneNow = everyoneMay(nowRoles.get(everyone));
  const everyoneThen = everyoneMay(doesRoles ? acting.roles.find((r) => r.id === everyone) : nowRoles.get(everyone));
  // The permissions of the channels this makes or changes, as they will be.
  const listThen = new Map<string, readonly { id: string; allow: string; deny: string }[]>();
  // Channels that had a setting for a role that is gone for good.
  const without = new Map<string, string[]>();
  // Where a role that only has the old one's name would get in.
  const letsIn = new Map<string, string[]>();
  if (doesChannels) {
    // What will be there is settled first: a channel can be in a category
    // that comes later in the list.
    const absent = new Map<string, string[]>();
    for (const c of copy.channels) {
      if (planned.channels.has(c.id) || left(c, input.hidden.get(c.id))) continue;
      const key = `channel:${c.id}`;
      if (input.hidden.has(c.id)) {
        stays(key, `${cap(channelLabel(c))} is there but hidden from the bot now, so it is left as it is. Give the bot View Channel on it first.`);
        continue;
      }
      if (!CREATABLE_TYPES.has(c.type) && !input.looking) {
        stays(key, `${cap(channelLabel(c))} cannot be made again: Discord does not let bots make this kind of channel.`);
        continue;
      }
      if (COMMUNITY_TYPES.has(c.type) && c.type !== 5 && !communityThen && !input.looking) {
        stays(key, `${cap(channelLabel(c))} cannot be made again: ${c.type === 13 ? "stage" : "media"} channels need a Community server, and this one is not.`);
        continue;
      }
      absent.set(c.id, []);
      planned.channels.set(c.id, PLACEHOLDER + c.id);
    }
    for (const c of copy.channels) {
      const liveId = pairs.channels.get(c.id);
      const live = liveId ? nowChannels.get(liveId) : undefined;
      if (!live && !absent.has(c.id)) continue;
      if (left(c, liveId)) continue;
      const label = channelLabel(c);
      const parent = c.parent_id ? copy.channels.find((x) => x.id === c.parent_id) : undefined;
      const want = wantedChannel(c, live, ids, then, readAt);
      listThen.set(planned.channels.get(c.id)!, want.overwrites.list);
      const under = ids.channel(c.parent_id ?? "") !== undefined ? parent?.name : undefined;
      const extra = [...want.notes];
      const whose = (o: { id: string; type: number }) =>
        o.type === 1 ? (o.id === scene.bot.id ? "the bot" : quoted(input.people.get(o.id) ?? `member ${o.id}`)) : isPlaceholder(o.id) ? quoted(copy.roles.find((r) => PLACEHOLDER + r.id === o.id)?.name) : roleName(o.id);
      for (const w of want.overwrites.withheld) lacks(label, whose(w), w);
      for (const o of c.permission_overwrites) {
        if (o.type === 0 && (o.allow !== "0" || o.deny !== "0") && listed.role(o.id) && ids.role(o.id) === undefined) without.set(o.id, [...(without.get(o.id) ?? []), label]);
      }
      for (const o of want.overwrites.list) {
        const role = copy.roles.find((r) => remade.has(r.id) && pairs.roles.get(r.id) === o.id);
        if (!role) continue;
        const had = BigInt(live?.permission_overwrites.find((x) => x.id === o.id)?.allow ?? 0);
        if ((BigInt(o.allow) & ~had) !== 0n) letsIn.set(role.id, [...(letsIn.get(role.id) ?? []), label]);
      }
      if (!live) {
        channelSteps.push({ part: "channels", do: "create", key: `channel:${c.id}`, label, copyId: c.id, ...(under !== undefined ? { under } : {}), ...(extra.length ? { notes: extra } : {}) });
        continue;
      }
      const fields: string[] = [];
      const differs: Difference[] = [];
      for (const [field, value] of Object.entries(want.fields)) {
        const before = field === "type" ? live.type : live[field as keyof CopiedChannel];
        if (sameField(field, value, before)) continue;
        fields.push(field);
        differs.push(channelDifference(field, value, before, copy, now, planned, input.hidden));
      }
      if (!sameOverwrites(want.overwrites.list, live.permission_overwrites)) {
        fields.push("permission_overwrites");
        const a = effective(live.permission_overwrites);
        const b = effective(want.overwrites.list);
        const who = [...new Set([...b.keys(), ...a.keys()])].filter((id) => a.get(id)?.allow !== b.get(id)?.allow || a.get(id)?.deny !== b.get(id)?.deny);
        for (const id of who) {
          const [x, y] = [a.get(id), b.get(id)];
          // By its id in the copy, which stays when a role is made again.
          const own = isPlaceholder(id) ? id.slice(PLACEHOLDER.length) : (copy.roles.find((r) => pairs.roles.get(r.id) === id)?.id ?? id);
          differs.push(settingsDifference(`permissions of ${whose((x ?? y)!)}`, `permissions:${own}`, x, y));
        }
      }
      if (fields.length === 0) continue;
      channelSteps.push({ part: "channels", do: "change", key: `channel:${c.id}`, label, copyId: c.id, liveId: live.id, fields, differs, seen: seenAs(...fields.map((x) => (x === "permission_overwrites" ? effectiveList(live.permission_overwrites) : live[x as keyof CopiedChannel]))), ...(under !== undefined ? { under } : {}), ...(extra.length ? { notes: extra } : {}) });
    }
    for (const [id, where] of without) {
      const role = copy.roles.find((r) => r.id === id)!;
      if (!role.managed) stays(`without:${id}`, `${cap(roleLabel(role.name))} is gone, and with it its permissions in ${nameAll(where)}.${!wants("roles") ? " Restore the roles too to get them back." : ""}`);
    }
    const groups = channelOrder(copy, now, planned.channels, left);
    if (groups.length > 0) {
      const nameOf = (id: string) => (isPlaceholder(id) ? copy.channels.find((c) => PLACEHOLDER + c.id === id)!.name : (nowChannels.get(id)?.name ?? id));
      channelSteps.push({
        part: "channels",
        do: "order",
        key: "channel-order",
        label: "the order of the channels",
        differs: groups.filter((g) => !g.onlyNew).map((g) => ({ what: `${groupWords(g.key, nameOf)}: ${g.wanted.map((id) => plainText(nameOf(id))).join(", ")}` })),
      });
    }
  }

  const openThen = (id: string) => {
    const list = listThen.get(id) ?? nowChannels.get(id)?.permission_overwrites;
    return list !== undefined && seenByAll(everyone, everyoneThen, list);
  };
  if (!input.looking) {
    // By what everyone sees before and after, whichever step does it: a
    // channel can open up without being touched, when @everyone gets View
    // Channel back.
    const opened = now.channels.filter((c) => !seenByAll(everyone, everyoneNow, c.permission_overwrites) && openThen(c.id));
    const names = opened.map((c) => channelLabel(c));
    if (names.length > 0) {
      risk(`${names.length === 1 ? "This is" : "These are"} hidden from everyone now and would be open again: ${names.slice(0, 50).join(", ")}${names.length > 50 ? `, and ${names.length - 50} more` : ""}.`);
    }
  }

  // ----- the rest of the settings
  const settingSteps: { on?: Step; rest?: Step; off?: Step } = {};
  if (settings) {
    const { rest, lowers, said } = settingDifferences(input, ids, listed, { on: turnsCommunityOn, off: turnsCommunityOff });
    for (const [field, text] of said) stays(`settings:${field}`, text);
    if (turnsCommunityOn) {
      settingSteps.on = { part: "settings", do: "change", key: "settings:community", label: "Community", fields: ["community"], differs: [{ what: "Community", now: "off", copy: "on" }] };
    }
    if (rest.length > 0) {
      settingSteps.rest = { part: "settings", do: "change", key: "settings", label: "the server settings", fields: rest.map((r) => r.field), differs: rest.map((r) => r.differs), seen: seenAs(...rest.map((r) => now.settings[r.field as keyof CopiedSettings])) };
    }
    if (turnsCommunityOff) {
      settingSteps.off = { part: "settings", do: "change", key: "settings:community", label: "Community", fields: ["community"], differs: [{ what: "Community", now: "on", copy: "off" }] };
      lowers.push("Community goes off, which stops onboarding, rules screening, and Discord's safety alerts");
    }
    if (lowers.length > 0) risk(`Lowers the server's protection: ${lowers.join("; ")}.`);
  }

  // ----- what only Community servers have
  const late: Step[] = [];
  const community = copy.settings.community && communityThen;
  if (copy.settings.community && !communityThen) {
    const off = (["onboarding", "welcome_screen", "rules_screening"] as const).filter((p) => wants(p) && copy[p] !== undefined && canonical(copy[p]) !== canonical(now[p]));
    if (off.length > 0) stays("community", `${cap(joinWords(off.map((p) => PART_WORDS[p])))} ${off.length === 1 ? "is" : "are"} not as in the backup: that takes a Community server, and this one is not now.`);
  }
  if (community && usable("onboarding")) {
    const { doc, notes: said } = wantedOnboarding(copy.onboarding!, ids, input.looking ? undefined : openThen);
    if (said.length > 0 && sameOnboarding(doc, now.onboarding!)) stays("onboarding", `Onboarding: ${said.join(" ")}`);
    if (!sameOnboarding(doc, now.onboarding!)) {
      late.push({
        part: "onboarding",
        do: "change",
        key: "onboarding",
        label: "onboarding",
        seen: seenAs(now.onboarding),
        differs: [bothSides(onboardingWords(now.onboarding!), onboardingWords(doc), "its questions and answers")],
        ...(said.length ? { notes: said } : {}),
      });
      const offered = [...new Set(doc.prompts.flatMap((p) => p.options.flatMap((o) => o.role_ids)))];
      for (const id of offered) {
        const role = copy.roles.find((r) => planned.roles.get(r.id) === id) ?? nowRoles.get(id);
        const powers = role ? BigInt(role.permissions) & POWER_PERMISSIONS : 0n;
        const already = now.onboarding!.enabled && now.onboarding!.prompts.some((p) => p.options.some((o) => o.role_ids.includes(id)));
        if (role && powers !== 0n && doc.enabled && !already) risk(`Onboarding lets anyone pick ${quoted(role.name)}, which ${powerClause(powers)}.`);
      }
    }
  }
  if (community && usable("welcome_screen")) {
    const { doc, notes: said } = wantedWelcome(copy.welcome_screen!, ids);
    if (said.length > 0 && canonical(doc) === canonical(now.welcome_screen!)) stays("welcome_screen", `The welcome screen: ${said.join(" ")}`);
    if (canonical(doc) !== canonical(now.welcome_screen!)) {
      late.push({
        part: "welcome_screen",
        do: "change",
        key: "welcome_screen",
        seen: seenAs(now.welcome_screen),
        label: "the welcome screen",
        differs: [bothSides(welcomeWords(now.welcome_screen!), welcomeWords(doc), "its text and cards")],
        ...(said.length ? { notes: said } : {}),
      });
    }
  }
  if (community && usable("rules_screening")) {
    const [then, today] = [copy.rules_screening!, now.rules_screening!];
    if (canonical(then) !== canonical(today)) {
      late.push({
        part: "rules_screening",
        do: "change",
        key: "rules_screening",
        seen: seenAs(now.rules_screening),
        label: "rules screening",
        differs: [today.enabled === then.enabled ? { what: "its rules", about: "it" } : { what: "it", now: onOff(today.enabled), copy: onOff(then.enabled) }],
      });
      if (today.enabled && !then.enabled) risk("Rules screening goes off: new members could talk without accepting the rules.");
    }
  }
  if (usable("automod")) {
    const there = new Map((now.automod ?? []).map((r) => [r.id, r]));
    for (const rule of copy.automod ?? []) {
      const live = there.get(pairs.automod.get(rule.id) ?? "");
      if (left(rule, live?.id)) continue;
      const { rule: want, notes: said } = wantedAutomod(rule, ids);
      const label = `the AutoMod rule ${quoted(rule.name)}`;
      const step = { part: "automod" as const, key: `automod:${rule.id}`, label, copyId: rule.id, ...(said.length ? { notes: said } : {}) };
      if (want.actions.length === 0) {
        stays(step.key, `${cap(label)} is left out: the only thing it did was send alerts to a channel that is gone.`);
        continue;
      }
      if (!live) {
        late.push({ ...step, do: "create" });
        continue;
      }
      const changed = AUTOMOD_FIELDS.filter((f) => canonical(want[f]) !== canonical(live[f]));
      if (changed.length === 0) {
        if (said.length > 0) stays(step.key, `${cap(label)}: ${said.join(" ")}`);
        continue;
      }
      late.push({
        ...step,
        do: "change",
        liveId: live.id,
        fields: [...changed],
        seen: seenAs(...changed.map((x) => live[x])),
        differs: changed.map((f) => (f === "enabled" ? { what: "it", now: onOff(live.enabled), copy: onOff(want.enabled) } : f === "name" ? { what: "name", now: quoted(live.name), copy: quoted(want.name) } : { what: AUTOMOD_WORDS[f] })),
      });
      if (live.enabled && !want.enabled) risk(`${cap(label)} is on now and off in the copy, so it would stop catching anything.`);
    }
  }
  if (usable("widget")) {
    const [then, today] = [copy.widget!, now.widget!];
    const channel = then.channel_id ? (ids.channel(then.channel_id) ?? (listed.channel(then.channel_id) ? null : today.channel_id)) : null;
    if (then.enabled !== today.enabled || channel !== today.channel_id) {
      late.push({ part: "widget", do: "change", key: "widget", label: "the server widget", seen: seenAs(now.widget), differs: [today.enabled === then.enabled ? { what: "its channel", about: "it" } : { what: "it", now: onOff(today.enabled), copy: onOff(then.enabled) }] });
    }
  }

  // ----- people
  const peopleSteps: Step[] = [];
  const personName = (id: string) => quoted(input.people.get(id) ?? `member ${id}`);
  if (usable("member_roles")) {
    const today = now.member_roles!;
    const given = new Map<string, string[]>();
    const cannot = { gone: new Map<string, string[]>(), above: new Map<string, string[]>() };
    for (const [member, had] of Object.entries(copy.member_roles!)) {
      if (!(member in today) || left({ id: member })) continue;
      const name = personName(member);
      const back = had.filter((id) => {
        const role = copy.roles.find((r) => r.id === id);
        const live = ids.role(id);
        if (!role || role.managed || (live && today[member]!.includes(live))) return false;
        const why = !live ? cannot.gone : isPlaceholder(live) || manageable(live) ? undefined : cannot.above;
        why?.set(id, [...(why.get(id) ?? []), name]);
        return why === undefined;
      });
      if (back.length === 0) continue;
      peopleSteps.push({ part: "member_roles", do: "give", key: `member:${member}`, label: name, liveId: member, roles: back });
      for (const id of back) given.set(id, [...(given.get(id) ?? []), name]);
    }
    const nameThen = (id: string) => quoted(copy.roles.find((r) => r.id === id)?.name ?? id);
    for (const [id, names] of cannot.gone) stays(`members:${id}`, `${nameThen(id)} is gone, so ${names.length} member${names.length === 1 ? "" : "s"} who had it cannot get it back${wants("roles") ? "" : "; restore the roles too for that"}: ${nameAll(names)}.`);
    for (const [id, names] of cannot.above) stays(`members:${id}`, `${nameThen(id)} is at or above the bot's own role, so the bot cannot give it back to ${names.length} member${names.length === 1 ? "" : "s"} who had it: ${nameAll(names)}.`);
    for (const [id, names] of given) {
      const role = copy.roles.find((r) => r.id === id)!;
      const powers = BigInt(role.permissions) & POWER_PERMISSIONS;
      const text = (who: string) => `${cap(roleLabel(role.name))}, which ${powerClause(powers)}, goes back to ${names.length} member${names.length === 1 ? "" : "s"}${who}.`;
      if (powers !== 0n) risk(text(`: ${nameAll(names)}`), text(""));
    }
    // The other way round: who has a role now and had not. That stays, as
    // everything made since does, but a role with powers is said.
    const more = new Map<string, string[]>();
    const then = new Map(copy.roles.map((r) => [planned.roles.get(r.id), r]));
    for (const [member, has] of Object.entries(today)) {
      const had = copy.member_roles![member];
      for (const id of has) {
        const role = then.get(id);
        if (!role || role.managed || had?.includes(role.id)) continue;
        // Somebody who joined since has the roles everybody gets.
        if (!had && (BigInt(nowRoles.get(id)!.permissions) & POWER_PERMISSIONS) === 0n) continue;
        // Not read then, so not known.
        if (!had && copy.short.member_roles) continue;
        more.set(id, [...(more.get(id) ?? []), personName(member)]);
      }
    }
    const plain: string[] = [];
    for (const [id, names] of more) {
      const powers = BigInt(nowRoles.get(id)!.permissions) & POWER_PERMISSIONS;
      const n = `${names.length} member${names.length === 1 ? "" : "s"}`;
      if (powers === 0n) {
        plain.push(`${roleName(id)} (${n})`);
        continue;
      }
      const text = (who: string) => `${cap(roleName(id))}, which ${powerClause(powers)}, was given to ${n} since the copy, who keep${names.length === 1 ? "s" : ""} it${who}. remove_role takes it away.`;
      stays(`given:${id}`, text(`: ${nameAll(names)}`));
      if (!input.looking) risk(text(`: ${nameAll(names)}`), text(""));
    }
    if (plain.length > 0) stays("given", `Some members have a role now that they did not have in the copy, and keep it: ${nameAll(plain)}.`);
  }
  if (usable("bans")) {
    const today = new Set(now.bans!.map((b) => b.id));
    const here: string[] = [];
    let unknown = 0;
    for (const b of copy.bans!) {
      if (today.has(b.id) || b.id === scene.bot.id || left({ id: b.id })) continue;
      // Past what was read, a ban that is still there looks lifted.
      if (now.short.bans && !input.lifted?.has(b.id)) {
        unknown += 1;
        continue;
      }
      peopleSteps.push({ part: "bans", do: "ban", key: `ban:${b.id}`, label: quoted(input.people.get(b.id) ?? `user ${b.id}`), liveId: b.id });
      if (input.present?.has(b.id) || (now.member_roles && b.id in now.member_roles)) here.push(quoted(input.people.get(b.id) ?? b.id));
    }
    if (here.length > 0) {
      const text = (who: string) => `${here.length} of the people banned again ${here.length === 1 ? "is" : "are"} in the server now and would be removed${who}.`;
      risk(text(`: ${nameAll(here)}`), text(""));
    }
    if (unknown > 0) notes.push("This server has more bans than are compared, so not every lifted ban may be found.");
    const then = new Set(copy.bans!.map((b) => b.id));
    const since = copy.short.bans ? [] : now.bans!.filter((b) => !then.has(b.id));
    if (since.length > 0) stays("bans-since", `${since.length} ${since.length === 1 ? "person was" : "people were"} banned since the copy and stay${since.length === 1 ? "s" : ""} banned: ${nameAll(since.map((b) => quoted(input.people.get(b.id) ?? `user ${b.id}`)))}.`);
  }

  // ----- made since the copy
  const removals: Step[] = [];
  const since = (part: Part, item: { id: string; name: string }, label: string, extra?: string) => {
    // A channel that is not in the copy may have been out of the bot's sight
    // then, and must not go for new. Nothing else is ever hidden, so there it
    // does not depend on this computer's clock.
    if (part === "channels" && madeAt(item.id) <= readAt) {
      stays(`unlisted:${item.id}`, `${cap(label)} is not in the backup, though it seems to be older: the bot could not see it then, or this computer's clock was ahead. It stays.`);
      return;
    }
    const cannot = mayNot.get(part);
    if (input.removeNewer && cannot) stays(`remove:${part}`, `What was made since stays among the ${PART_WORDS[part].replace(/^the /, "")}: the bot is missing ${cannot}.`);
    if (input.removeNewer && !cannot && !left(item, item.id)) removals.push({ part, do: "remove", key: `remove:${item.id}`, label, liveId: item.id, ...(extra ? { notes: [extra] } : {}) });
    else newer.push({ part, id: item.id, label });
  };
  const paired = (m: ReadonlyMap<string, string>) => new Set(m.values());
  if (wants("automod") && copy.automod && now.automod) {
    const used = paired(pairs.automod);
    for (const r of now.automod) if (!used.has(r.id)) since("automod", r, `the AutoMod rule ${quoted(r.name)}`);
  }
  for (const [part, list, m, label] of [
    ["emojis", now.emojis, pairs.emojis, (x: CopiedEmoji) => emojiLabel(x)],
    ["stickers", now.stickers, pairs.stickers, (x: CopiedSticker) => `the sticker ${quoted(x.name)}`],
    ["sounds", now.sounds, pairs.sounds, (x: CopiedSound) => `the sound ${quoted(x.name)}`],
  ] as Array<[Part, Array<{ id: string; name: string }> | undefined, Map<string, string>, (x: never) => string]>) {
    if (!wants(part) || copy[part as "emojis"] === undefined || !list) continue;
    const used = paired(m);
    for (const x of list) if (!used.has(x.id)) since(part, x, label(x as never));
  }
  if (doesChannels) {
    const used = paired(pairs.channels);
    const fresh = now.channels.filter((c) => !used.has(c.id));
    for (const c of [...fresh.filter((x) => x.type !== CATEGORY), ...fresh.filter((x) => x.type === CATEGORY)]) {
      since("channels", c, channelLabel(c), input.withMessages.has(c.id) ? "It has messages, which are deleted with it for good." : undefined);
    }
  }
  if (doesRoles) {
    const used = paired(pairs.roles);
    // From the top down: undo makes them again in this order, and each new
    // role arrives below the ones before it.
    for (const r of [...now.roles].reverse()) {
      if (used.has(r.id) || r.managed || r.id === everyone) continue;
      const n = input.holders?.[r.id];
      if (!manageable(r.id)) {
        newer.push({ part: "roles", id: r.id, label: roleLabel(r.name) });
        if (input.removeNewer) stays(`remove:${r.id}`, `${cap(roleLabel(r.name))} was made since the copy, but it is at or above the bot's own role, so the bot cannot delete it.`);
        continue;
      }
      if (n !== undefined && input.removeNewer) counts[r.id] = n;
      since("roles", r, roleLabel(r.name), n ? `${n} member${n === 1 ? " has" : "s have"} it and lose${n === 1 ? "s" : ""} it.` : undefined);
    }
    // Someone who broke in may have left themselves a way back.
    for (const x of newer) {
      if (x.part !== "roles") continue;
      const powers = BigInt(nowRoles.get(x.id)!.permissions) & POWER_PERMISSIONS;
      if (powers === 0n) continue;
      const n = input.holders?.[x.id];
      if (n !== undefined) counts[x.id] = n;
      const text = (who: string) => `${cap(x.label)} was made since the copy and stays: it ${powerClause(powers)}${who}. remove_newer takes it away.`;
      risk(text(n === undefined ? "" : `, and ${n} member${n === 1 ? " has" : "s have"} it`), text(""));
    }
  }
  // A role that only has the old one's name is whoever's made it. It takes
  // the old one's place, with all that comes with it, so it is said.
  if (wants("roles") || wants("channels") || wants("member_roles")) {
    for (const role of copy.roles) {
      const live = remade.has(role.id) ? nowRoles.get(pairs.roles.get(role.id)!) : undefined;
      if (!live || left(role, live.id)) continue;
      // A yes is for this one, not for any by that name.
      gist.push(`${role.id} is ${live.id}`);
      const change = [...roleSteps, ...roleStepsLast].find((s) => s.copyId === role.id && s.fields?.includes("permissions"));
      const has = BigInt(live.permissions) & POWER_PERMISSIONS;
      const gets = change ? BigInt(wantedRole(role, live, asIs).permissions as string) & POWER_PERMISSIONS : 0n;
      const rooms = letsIn.get(role.id) ?? [];
      if (has === 0n && gets === 0n && rooms.length === 0) continue;
      const n = input.holders?.[live.id];
      if (n !== undefined) counts[live.id] = n;
      const text = (who: string) =>
        `${cap(roleLabel(live.name))} is not the one from the backup: that one is gone, and this one was made since with the same name${who}.` +
        (has !== 0n ? ` It ${powerClause(has)}.` : "") +
        (rooms.length > 0 ? ` It would be let in where the old one was: ${nameAll(rooms)}.` : "") +
        " If it is not meant to take the old one's place, delete it first, and the old one is made again.";
      const [said, same] = [text(n === undefined ? "" : `; ${n} member${n === 1 ? " has" : "s have"} it`), text("")];
      stays(`standin:${role.id}`, said);
      if (!input.looking) risk(said, same);
    }
  }
  if (removals.length > 0) {
    const withMessages = removals.filter((r) => r.part === "channels" && r.notes?.length);
    risk(
      `Deletes ${removals.length} thing${removals.length === 1 ? "" : "s"} made since the copy` +
        (withMessages.length > 0 ? `, ${withMessages.length} of them channels with messages, which are gone for good: ${withMessages.map((r) => r.label).join(", ")}` : "") +
        "."
    );
  }

  // ----- what the bot may not set
  const why = `Discord lets a bot set only permissions it has itself${then.administrator ? "" : ", and Manage Permissions in a channel only when it is an administrator"}`;
  for (const way of ["opens", "closes"] as const) {
    for (const [what, where] of short[way]) {
      const text = `${cap(what)} in ${nameAll(where)}: ${why}.`;
      stays(`short:${way}:${what}`, text);
      if (way === "opens") risk(text, `${way} ${where.length} ${what.slice(what.indexOf("("))}`);
    }
  }

  // ----- whether it all fits
  // A server that was filled up has no room for what is made again until
  // what filled it is gone.
  const crowded = new Set<Part>();
  const makes = (part: Part) => [...roleSteps, ...expressionSteps, ...channelSteps].filter((s) => s.part === part && s.do === "create");
  const fits = (part: Part, most: number | null, has: number, n: number, goes: number, what: string, which = "") => {
    if (most === null || n === 0 || has + n <= most) return;
    if (goes > 0) crowded.add(part);
    if (has - goes + n <= most) return;
    stays(`room:${part}${which}`, `Only ${Math.max(0, most - has + goes)} of the ${n} ${what} to make again fit: this server can have ${most} and has ${has}.${goes > 0 ? "" : " Delete some first, or use remove_newer to delete what was made since."}`);
  };
  if (!input.looking) {
    const goes = (part: Part) => removals.filter((r) => r.part === part);
    fits("channels", MOST_CHANNELS, now.channels.length + input.hidden.size, makes("channels").length, goes("channels").length, "channels");
    // A category has room for 50.
    const inCategory = new Map<string, CopiedChannel[]>();
    for (const c of copy.channels) if (c.parent_id !== null && planned.channels.has(c.id)) inCategory.set(c.parent_id, [...(inCategory.get(c.parent_id) ?? []), c]);
    for (const [parent, list] of inCategory) {
      const at = planned.channels.get(parent);
      if (!at) continue;
      const inside = now.channels.filter((c) => c.parent_id === at);
      const there = new Set(inside.map((c) => c.id));
      const coming = list.filter((c) => !there.has(planned.channels.get(c.id)!)).length;
      const going = goes("channels").filter((s) => there.has(s.liveId!)).length;
      fits("channels", MOST_IN_CATEGORY, inside.length, coming, going, `channels in the category ${quoted(copy.channels.find((c) => c.id === parent)?.name)}`, `:${parent}`);
    }
    const byWords = (id: string | undefined, list: CopiedAutomodRule[] | undefined) => list?.find((r) => r.id === id)?.trigger_type === 1;
    fits("automod", MOST_WORD_RULES, (now.automod ?? []).filter((r) => r.trigger_type === 1).length, late.filter((s) => s.part === "automod" && s.do === "create" && byWords(s.copyId, copy.automod)).length, goes("automod").filter((s) => byWords(s.liveId, now.automod)).length, "AutoMod word rules");
    fits("roles", MOST_ROLES, input.liveRoles.length, makes("roles").length, goes("roles").length, "roles");
    const moves = (id: string | undefined, list: CopiedEmoji[] | undefined) => list?.find((e) => e.id === id)?.animated === true;
    for (const animated of [false, true]) {
      const n = makes("emojis").filter((s) => moves(s.copyId, copy.emojis) === animated).length;
      const gone = goes("emojis").filter((s) => moves(s.liveId, now.emojis) === animated).length;
      fits("emojis", emojiSlots(scene.boosts, [...scene.features]), (now.emojis ?? []).filter((e) => !e.managed && e.animated === animated).length, n, gone, animated ? "animated emoji" : "emoji");
    }
    fits("stickers", stickerSlots(scene.boosts, [...scene.features]), (now.stickers ?? []).length, makes("stickers").length, goes("stickers").length, "stickers");
    fits("sounds", soundSlots(scene.boosts, [...scene.features]), (now.sounds ?? []).length, makes("sounds").length, goes("sounds").length, "sounds");
  }

  for (const [reason, parts] of leftAlone) {
    const one = parts.length === 1 && !PLURAL.has(parts[0]!);
    const text = `${cap(joinWords(parts.map((p) => PART_WORDS[p])))} ${one ? "is" : "are"} left as ${one ? "it is" : "they are"}: ${reason}.`;
    notes.unshift(text);
    // What the copy never had is not something that differs from it.
    if (!reason.startsWith("not in this backup")) beyond.set(`part:${parts.join()}`, text);
  }

  // ----- what is left of the difference after all that
  if (!input.looking) {
    const planned = new Map([...roleSteps, ...roleStepsLast, ...expressionSteps, ...channelSteps, ...Object.values(settingSteps), ...late, ...peopleSteps].map((s) => [s!.key, s!]));
    const alone = new Set([...leftAlone.values()].flat());
    const said = [...beyond.keys()];
    for (const t of truth.steps) {
      // These are gone through one by one above.
      if (alone.has(t.part) || t.part === "member_roles" || (beyond.has("community") && NEEDS_COMMUNITY.has(t.part)) || t.key === "role-order" || said.some((k) => k === t.key || k.startsWith(`${t.key}:`))) continue;
      const p = planned.get(t.key);
      if (p && t.do !== "change") continue;
      // What the bot may not set in a channel is said above, by who and what.
      const missing = t.do === "change" ? (t.differs ?? []).filter((d) => !d.what.startsWith("permissions of ") && !p?.differs?.some((x) => x.what === d.what)) : t.differs;
      if (t.do === "change" && missing!.length === 0) continue;
      const { deleted, changed } = happened({ ...t, ...(missing ? { differs: missing } : {}) });
      if (deleted === undefined && changed === undefined) continue;
      stays(t.key, deleted !== undefined ? `${cap(deleted)} is gone and is not made again.` : `${changed}. That stays.`);
    }
  }

  // ----- in an order where each step finds what it needs
  const early = channelSteps.filter((s) => s.do !== "order");
  const waits = (s: Step) => {
    const c = copy.channels.find((x) => x.id === s.copyId)!;
    return turnsCommunityOn && COMMUNITY_TYPES.has(c.type) && (s.do === "create" || s.fields?.includes("type"));
  };
  const isCat = (s: Step) => copy.channels.find((x) => x.id === s.copyId)!.type === CATEGORY;
  // Roles made since go first: whoever broke in holds on through them. One
  // the bot itself has goes last, since what the bot can do may hang on it.
  const pointedAt = new Set(CHANNEL_SETTINGS.map((f) => now.settings[f]));
  const first = removals.filter((r) => (r.part === "roles" ? !scene.bot.roles.includes(r.liveId!) : crowded.has(r.part) && !pointedAt.has(r.liveId!)));
  steps.push(
    ...first,
    ...roleSteps,
    ...expressionSteps,
    ...early.filter(isCat),
    ...early.filter((s) => !isCat(s) && !waits(s)),
    ...(settingSteps.on ? [settingSteps.on] : []),
    ...early.filter((s) => !isCat(s) && waits(s)),
    ...channelSteps.filter((s) => s.do === "order"),
    // A Community server may not have every setting another may.
    ...(settingSteps.off ? [settingSteps.off] : []),
    ...(settingSteps.rest ? [settingSteps.rest] : []),
    ...late,
    ...peopleSteps,
    ...roleStepsLast,
    ...removals.filter((r) => !first.includes(r))
  );
  return { steps, risks, gist, counts, notes: [...new Set(notes)], beyond: [...new Set(beyond.values())], newer, pairs, remade, differing: new Set(truth.steps.map((s) => s.key)) };
}

// Discord's limits for one server.
const MOST_CHANNELS = 500;
const MOST_IN_CATEGORY = 50;
const MOST_WORD_RULES = 6;
const MOST_ROLES = 250;

export const NEEDS: Record<Part, Array<[bigint, string]>> = {
  settings: [[P.ManageGuild, "Manage Server"]],
  roles: [[P.ManageRoles, "Manage Roles"]],
  channels: [
    [P.ManageChannels, "Manage Channels"],
    [P.ManageRoles, "Manage Roles"],
  ],
  emojis: [
    [P.ManageGuildExpressions, "Manage Expressions"],
    [P.CreateGuildExpressions, "Create Expressions"],
  ],
  stickers: [
    [P.ManageGuildExpressions, "Manage Expressions"],
    [P.CreateGuildExpressions, "Create Expressions"],
  ],
  sounds: [
    [P.ManageGuildExpressions, "Manage Expressions"],
    [P.CreateGuildExpressions, "Create Expressions"],
  ],
  onboarding: [
    [P.ManageGuild, "Manage Server"],
    [P.ManageRoles, "Manage Roles"],
  ],
  welcome_screen: [[P.ManageGuild, "Manage Server"]],
  rules_screening: [[P.ManageGuild, "Manage Server"]],
  automod: [[P.ManageGuild, "Manage Server"]],
  widget: [[P.ManageGuild, "Manage Server"]],
  bans: [[P.BanMembers, "Ban Members"]],
  member_roles: [[P.ManageRoles, "Manage Roles"]],
};

const NEEDS_COMMUNITY: ReadonlySet<Part> = new Set(["onboarding", "welcome_screen", "rules_screening"]);
export const PLURAL: ReadonlySet<Part> = new Set(["settings", "roles", "channels", "emojis", "stickers", "sounds", "automod", "bans", "member_roles"]);
export const AUTOMOD_FIELDS = ["name", "enabled", "trigger_metadata", "actions", "exempt_roles", "exempt_channels"] as const;
const AUTOMOD_WORDS: Record<(typeof AUTOMOD_FIELDS)[number], string> = {
  name: "name",
  enabled: "whether it is on",
  trigger_metadata: "what it looks for",
  actions: "what it does",
  exempt_roles: "the roles it leaves alone",
  exempt_channels: "the channels it leaves alone",
};

function cap(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}

const effectiveList = (list: readonly { id: string; allow: string; deny: string }[]) =>
  list.filter((o) => o.allow !== "0" || o.deny !== "0").map((o) => [o.id, o.allow, o.deny]).sort((a, b) => (a[0]! < b[0]! ? -1 : 1));

function leftSetting(leave: ReadonlySet<string> | undefined, field: string): boolean {
  return leave !== undefined && (leave.has(field) || leave.has(settingWord(field).toLowerCase()));
}

function channelDifference(field: string, wanted: unknown, before: unknown, copy: ServerCopy, now: ServerCopy, planned: { channels: ReadonlyMap<string, string>; emojis: ReadonlyMap<string, string> }, hidden: ReadonlyMap<string, string>): Difference {
  const seconds = (v: unknown) => (Number(v ?? 0) === 0 ? "off" : `${v}s`);
  const show = (v: unknown) => (v === null || v === undefined || v === "" ? "none" : quoted(String(v), 60));
  const category = (id: unknown) => {
    if (!id) return "none";
    const name = copy.channels.find((c) => planned.channels.get(c.id) === id || hidden.get(c.id) === id)?.name ?? now.channels.find((c) => c.id === id)?.name;
    return name === undefined ? "a category the bot cannot see" : quoted(name);
  };
  const emoji = (v: unknown) => {
    const e = v as { emoji_id?: string | null; emoji_name?: string | null } | null | undefined;
    if (!e || (!e.emoji_id && !e.emoji_name)) return "none";
    if (!e.emoji_id) return plainText(e.emoji_name);
    const own = copy.emojis?.find((x) => planned.emojis.get(x.id) === e.emoji_id) ?? now.emojis?.find((x) => x.id === e.emoji_id);
    return own ? emojiLabel(own) : "an emoji that is gone";
  };
  const tags = (v: unknown) => ((v as Array<{ name: string }> | undefined) ?? []).map((t) => quoted(t.name)).join(", ") || "none";
  switch (field) {
    case "name":
    case "topic":
      return { what: field, now: show(before), copy: show(wanted) };
    case "type":
      return { what: "kind", now: TYPE_WORDS[Number(before)] ?? String(before), copy: TYPE_WORDS[Number(wanted)] ?? String(wanted) };
    case "parent_id":
      return { what: "category", now: category(before), copy: category(wanted) };
    case "nsfw":
      return { what: "age-restricted", now: onOff(before), copy: onOff(wanted) };
    case "rate_limit_per_user":
      return { what: "slowmode", now: seconds(before), copy: seconds(wanted) };
    case "default_thread_rate_limit_per_user":
      return { what: "slowmode in new threads", now: seconds(before), copy: seconds(wanted) };
    case "bitrate":
      return { what: "audio quality", now: `${Number(before) / 1000} kbps`, copy: `${Number(wanted) / 1000} kbps` };
    case "user_limit":
      return { what: "user limit", now: String(before || "none"), copy: String(wanted || "none") };
    case "rtc_region":
      return { what: "voice region", now: String(before ?? "automatic"), copy: String(wanted ?? "automatic") };
    case "available_tags":
      // The same names can still differ in who may use them or their emoji.
      return tags(before) === tags(wanted) ? { what: "how its tags are set up", about: "tags" } : { what: "tags", now: tags(before), copy: tags(wanted) };
    case "default_reaction_emoji":
      return { what: "default reaction", now: emoji(before), copy: emoji(wanted) };
    case "default_sort_order":
      return { what: "sort order", now: SORTS[Number(before ?? -1)] ?? "not set", copy: SORTS[Number(wanted ?? -1)] ?? "not set" };
    case "default_forum_layout":
      return { what: "layout", now: LAYOUTS[Number(before ?? 0)] ?? "not set", copy: LAYOUTS[Number(wanted ?? 0)] ?? "not set" };
    case "default_auto_archive_duration":
      return { what: "threads archive after", now: before ? `${before} minutes` : "the usual time", copy: wanted ? `${wanted} minutes` : "the usual time" };
    case "video_quality_mode":
      return { what: "video quality", now: Number(before) === 2 ? "full" : "auto", copy: Number(wanted) === 2 ? "full" : "auto" };
    case "flags":
      return { what: "posts need a tag", now: onOff(Number(before) & REQUIRE_TAG), copy: onOff(Number(wanted) & REQUIRE_TAG) };
    default:
      return { what: field };
  }
}

const SORTS: Record<number, string> = { 0: "latest activity", 1: "creation date" };
const LAYOUTS: Record<number, string> = { 1: "list", 2: "gallery" };
const REQUIRE_TAG = 1 << 4;

function groupWords(key: string, nameOf: (id: string) => string): string {
  if (key === "categories") return "the categories";
  const at = key.lastIndexOf(":");
  const parent = key.slice(0, at);
  const kind = key.slice(at + 1) === "voice" ? "voice channels" : "channels";
  return parent === "top" ? `the ${kind} outside any category` : `the ${kind} of ${quoted(nameOf(parent))}`;
}

// --- order ---

// A list in the copy's order. What the copy does not know stays right
// behind the one it is behind now.
export function mergeOrder(wanted: readonly string[], now: readonly string[]): string[] {
  const known = new Set(wanted);
  const out = [...wanted];
  let before: string | undefined;
  for (const id of now) {
    if (!known.has(id)) out.splice(before === undefined ? 0 : out.indexOf(before) + 1, 0, id);
    before = id;
  }
  return out;
}

// The roles the bot may move, low to high, as the copy has them. A new one
// arrives at the bottom, below everything.
export function roleOrder(
  input: Pick<PlanInput, "copy" | "now" | "scene">,
  planned: ReadonlyMap<string, string>,
  manageable: (id: string) => boolean,
  left: (item: { id: string }, liveId?: string) => boolean = () => false
): { wanted: string[]; differs: boolean } {
  const { copy, now, scene } = input;
  const movable = (id: string) => id !== scene.guildId && (isPlaceholder(id) || manageable(id));
  const today = now.roles.map((r) => r.id).filter(movable);
  const there = new Set(today);
  // One to leave alone keeps its place right above the one it is above now.
  const mine = copy.roles.flatMap((r) => (left(r, planned.get(r.id)) ? [] : (planned.get(r.id) ?? []))).filter((id) => movable(id) && (isPlaceholder(id) || there.has(id)));
  // Made highest first, so among themselves they are already in order.
  const arrived = [...mine.filter(isPlaceholder), ...today];
  const wanted = mergeOrder(mine, today);
  return { wanted, differs: canonical(wanted) !== canonical(arrived) };
}

export interface OrderedGroup {
  // As sortGroup names it, with the category's id on the server.
  key: string;
  wanted: string[];
  // Nothing that is there now moves: only what is made again needs a place.
  onlyNew: boolean;
}

// Each group of channels that is not in the copy's order, or will not be
// once the missing ones are made. A group is what Discord sorts together:
// the categories, or one kind of channel within a category.
export function channelOrder(copy: ServerCopy, now: ServerCopy, planned: ReadonlyMap<string, string>, left: (item: { id: string }, liveId?: string) => boolean = () => false): OrderedGroup[] {
  const today = new Map<string, string[]>();
  for (const c of now.channels) today.set(sortGroup(c), [...(today.get(sortGroup(c)) ?? []), c.id]);
  const groupNow = new Map(now.channels.map((c) => [c.id, sortGroup(c)]));
  const wanted = new Map<string, string[]>();
  for (const c of copy.channels) {
    const id = planned.get(c.id);
    if (!id || left(c, id)) continue;
    const parent = c.parent_id ? planned.get(c.parent_id) : null;
    // With its category gone for good, it stays where it is.
    const live = groupNow.get(id);
    const key = c.type === CATEGORY ? "categories" : parent === undefined ? (live ?? sortGroup({ type: c.type, parent_id: null })) : sortGroup({ type: c.type, parent_id: parent });
    wanted.set(key, [...(wanted.get(key) ?? []), id]);
  }
  const out: OrderedGroup[] = [];
  for (const [key, mine] of wanted) {
    // Channels on their way to another group are not in this one any more.
    const claimed = new Set([...wanted].flatMap(([k, list]) => (k === key ? [] : list)));
    const here = (today.get(key) ?? []).filter((id) => !claimed.has(id));
    const order = mergeOrder(mine, here);
    if (order.length < 2 || canonical(order) === canonical(here)) continue;
    const known = new Set(here);
    out.push({ key, wanted: order, onlyNew: canonical(order.filter((id) => known.has(id))) === canonical(here) });
  }
  return out;
}

// --- settings ---

const CHANNEL_SETTINGS = ["afk_channel_id", "system_channel_id", "rules_channel_id", "public_updates_channel_id", "safety_alerts_channel_id"] as const;
const COMMUNITY_CHANNELS: ReadonlySet<string> = new Set(["rules_channel_id", "public_updates_channel_id", "safety_alerts_channel_id"]);
const PLAIN_SETTINGS = [
  "name",
  "description",
  "verification_level",
  "explicit_content_filter",
  "default_message_notifications",
  "afk_timeout",
  "system_channel_flags",
  "preferred_locale",
  "premium_progress_bar_enabled",
] as const;
const IMAGE_FEATURES: Partial<Record<ImageSetting, string>> = { banner: "BANNER", splash: "INVITE_SPLASH", discovery_splash: "DISCOVERABLE" };

function settingDifferences(
  input: PlanInput,
  ids: Ids,
  listed: Listed,
  community: { on: boolean; off: boolean }
): { rest: Array<{ field: string; differs: Difference }>; lowers: string[]; said: Array<[field: string, text: string]> } {
  const { copy, now, scene } = input;
  const [then, today] = [copy.settings, now.settings];
  const rest: Array<{ field: string; differs: Difference }> = [];
  const lowers: string[] = [];
  const said: Array<[string, string]> = [];
  const add = (field: keyof CopiedSettings, was: string, is: string) => rest.push({ field, differs: { what: settingWord(field), now: is, copy: was } });
  const words = (field: string, v: unknown): string => {
    if (field === "verification_level") return VERIFICATION[Number(v)] ?? String(v);
    if (field === "explicit_content_filter") return FILTER[Number(v)] ?? String(v);
    if (field === "default_message_notifications") return Number(v) === 1 ? "only mentions" : "all messages";
    if (field === "afk_timeout") return `${v}s`;
    if (field === "premium_progress_bar_enabled") return onOff(v);
    return v === null || v === "" ? "none" : quoted(String(v), 60);
  };
  const isCommunity = (today.community || community.on) && !community.off;
  for (const field of PLAIN_SETTINGS) {
    if (then[field] === today[field] || leftSetting(input.leave, field)) continue;
    // Discord holds a Community server to these.
    if (isCommunity && !then.community) {
      if (field === "verification_level" && then.verification_level < 1) continue;
      if (field === "explicit_content_filter" && then.explicit_content_filter < 2) continue;
    }
    if (field === "system_channel_flags") rest.push({ field, differs: { what: settingWord(field) } });
    else add(field, words(field, then[field]), words(field, today[field]));
    if (field === "verification_level" && then[field] < today[field]) lowers.push(`verification goes down from ${words(field, today[field])} to ${words(field, then[field])}`);
    if (field === "explicit_content_filter" && then[field] < today[field]) lowers.push(`the explicit media filter goes down from ${words(field, today[field])} to ${words(field, then[field])}`);
  }
  const channelWords = (id: string | null) => {
    if (id === null) return "none";
    const c = copy.channels.find((x) => ids.channel(x.id) === id) ?? now.channels.find((x) => x.id === id);
    return c ? channelLabel(c) : `channel ${id}`;
  };
  for (const field of CHANNEL_SETTINGS) {
    if (leftSetting(input.leave, field)) continue;
    // Turning Community on or off sets these itself.
    if (COMMUNITY_CHANNELS.has(field) && (!isCommunity || (community.on && field !== "safety_alerts_channel_id") || (!then.community && field !== "safety_alerts_channel_id"))) continue;
    const was = then[field];
    const want = was === null ? null : ids.channel(was);
    if (want === undefined) {
      if (was !== today[field]) said.push([field, `The ${settingWord(field)} is left as it is: the channel it was ${listed.channel(was!) ? "is gone and not coming back" : "was not one the bot could see"}.`]);
      continue;
    }
    if (want !== today[field]) add(field, channelWords(want), channelWords(today[field]));
  }
  for (const field of IMAGE_SETTINGS) {
    if (then[field] === today[field] || leftSetting(input.leave, field)) continue;
    if (then[field] !== null) {
      // The same picture under another hash.
      if (copy.images[field] && copy.images[field] === now.images[field]) continue;
      if (!input.hasFile(copy.images[field])) {
        said.push([field, `The earlier ${settingWord(field)} could not be saved, so it cannot be put back.`]);
        continue;
      }
      const feature = IMAGE_FEATURES[field];
      if (feature && !scene.features.includes(feature)) {
        said.push([field, `The earlier ${settingWord(field)} is not put back: this server cannot have one now.`]);
        continue;
      }
    }
    rest.push({ field, differs: { what: settingWord(field), ...(then[field] === null ? { copy: "none" } : today[field] === null ? { now: "none", copy: "the earlier picture" } : { now: "another picture", copy: "the earlier one" }) } });
  }
  if (then.vanity_url_code !== today.vanity_url_code && then.vanity_url_code) {
    said.push(["vanity_url_code", `The custom invite link was ${quoted(then.vanity_url_code)}; only the server's owner can set it, in Server Settings.`]);
  }
  return { rest, lowers, said };
}

// --- as text ---

// What a step does, in one line, for the record of a run.
export function stepWords(s: Step): string {
  const details = (s.differs ?? []).map(putBackWords).join("; ");
  switch (s.do) {
    case "create":
      return `Make ${s.label} again`;
    case "remove":
      return `Delete ${s.label}`;
    case "order":
      return `Put ${s.label} back${details ? ` (${details})` : ""}`;
    case "give":
      return `Give ${s.label} their roles back`;
    case "ban":
      return `Ban ${s.label} again`;
    default:
      return `Change ${s.label} back${details ? `: ${details}` : ""}`;
  }
}

// What a step puts back, as something that happened since the copy.
export function happened(s: Step): { deleted?: string; changed?: string } {
  const lines = (s.differs ?? []).map(changedWords);
  if (s.do === "create") return { deleted: s.label };
  if (s.do === "give") return { changed: `${s.label} lost ${s.roles!.length} role${s.roles!.length === 1 ? "" : "s"}` };
  if (s.do === "ban") return { changed: `${s.label} is not banned any more` };
  if (s.do === "order") return lines.length > 0 ? { changed: `${cap(s.label)} is another one. In the copy, ${(s.differs ?? []).map((d) => d.what).join("; ")}` } : {};
  if (s.do === "change") return { changed: s.part === "settings" ? lines.map(cap).join("; ") : `${cap(s.label)}: ${lines.join("; ")}` };
  return {};
}

// What was shown and agreed to, step by step: for a change, which
// differences, since only those were seen.
const about = (d: Difference) => d.about ?? d.what;
export type Agreed = Record<string, true | string[]>;
export function agreedTo(steps: readonly Step[]): Agreed {
  return Object.fromEntries(steps.map((s) => [s.key, s.do === "change" ? (s.differs ?? []).map(about) : s.do === "give" ? s.roles! : true]));
}

// What a change is about as it stands in a copy of the server: the fields it
// changes, and nothing of what the copy knows besides.
export function itemOf(at: ServerCopy, s: Step): unknown {
  const there = at[s.part as keyof ServerCopy];
  const item = (Array.isArray(there) ? (there as Array<{ id: string }>).find((x) => x.id === s.liveId) : there) as Record<string, unknown> | undefined;
  if (!item || !s.fields) return item;
  const of = (field: string) => {
    if (field === "permission_overwrites") return effectiveList((item[field] as Parameters<typeof effectiveList>[0] | undefined) ?? []);
    if (field === "emoji") return [item.emoji_id, item.emoji_name];
    return item[field] ?? null;
  };
  return s.fields.map(of);
}

// Whether a step of a later plan does no more than what was agreed to.
export function covers(agreed: Agreed, s: Step, remade: ReadonlySet<string>): boolean {
  const yes = agreed[s.key];
  // What was made again takes its place in the list, whether or not that
  // was a step of its own then: it depends on what else was there.
  if (yes === undefined && s.do === "order") return Object.entries(agreed).some(([key, was]) => was === true && key.startsWith(s.part === "roles" ? "role:" : "channel:"));
  if (yes === undefined) return false;
  if (yes !== true) {
    if (s.do === "give") return s.roles!.every((r) => yes.includes(r));
    return s.do === "change" && (s.differs ?? []).every((d) => yes.includes(about(d)));
  }
  // It was to be made again. When there is one by its name now that this did
  // not make, it is somebody else's.
  return s.do !== "change" || !remade.has(s.copyId ?? "");
}

// Exactly what a preview showed: a plan with another digest does something
// else, and needs another yes. How many members have a role is left out, and
// looked at apart from it (sameShown).
export function planDigest(plan: Pick<Plan, "steps" | "gist">): string {
  // What is done to what, by ids: how somebody is called can read differently
  // from one look to the next.
  const steps = plan.steps.map((s) => ({
    key: s.key,
    do: s.do,
    fields: s.fields,
    roles: s.roles,
    seen: s.seen,
    differs: s.differs?.map((d) => ({ ...d, what: d.about ?? d.what })),
    ...(s.do === "remove" && s.part === "roles" ? {} : { notes: s.notes }),
  }));
  return createHash("sha256").update(canonical([steps, plan.gist])).digest("hex").slice(0, 24);
}

export interface Shown {
  digest: string;
  counts: Record<string, number>;
}
// No role that matters here has more members than when it was agreed to.
// Discord does not always give the numbers; one that is missing says nothing.
export const noMore = (then: Record<string, number>, now: Record<string, number>): boolean => Object.entries(now).every(([role, n]) => (then[role] ?? Infinity) >= n);
export const shownOf = (plan: Plan): Shown => ({ digest: planDigest(plan), counts: plan.counts });

// The same plan, and no role about to get powers has more members than was
// said. Discord does not always give the numbers; one that is missing now
// changes nothing.
export function sameShown(then: unknown, now: Shown): boolean {
  const before = then as Shown | undefined;
  return before?.digest === now.digest && noMore(before.counts, now.counts);
}
