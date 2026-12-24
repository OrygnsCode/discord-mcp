import { createHash } from "node:crypto";
import { PermissionFlagsBits as P } from "discord-api-types/v10";
import { channelLabel, describePowers, joinWords, POWER_PERMISSIONS } from "../discord/grants.js";
import { plainText, quoted } from "../discord/names.js";
import { belowRole, describePermissions, type RoleLite } from "../discord/preflight.js";
import { hiddenFromEveryone, sortGroup } from "../tools/categoryMove.js";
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
  type CopiedChannel,
  type CopiedEmoji,
  type CopiedRole,
  type CopiedSettings,
  type CopiedSound,
  type CopiedSticker,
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
  wantedAutomod,
  wantedChannel,
  wantedOnboarding,
  wantedRole,
  wantedWelcome,
  type Ids,
  type Listed,
  type Scene,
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
}

export interface Plan {
  steps: Step[];
  // What a person should look at before agreeing.
  risks: string[];
  // What this cannot do, or leaves alone, and why.
  notes: string[];
  // Made since the copy and staying.
  newer: Array<{ part: Part; id: string; label: string }>;
  // Id in the copy to id on the server, for what is there.
  pairs: Pairs;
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
  // Channels of the copy that exist but are hidden from the bot now.
  hidden: ReadonlySet<string>;
  // Channels with messages in them.
  withMessages: ReadonlySet<string>;
  people: ReadonlyMap<string, string>;
  // How many members have each role, where known.
  holders?: Readonly<Record<string, number>>;
  hasFile: (sha: string | undefined) => boolean;
  parts?: ReadonlySet<Part>;
  removeNewer?: boolean;
  // Only to see what differs: what the bot may change does not matter.
  looking?: boolean;
  // Items to leave as they are: ids, and names in lower case.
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
  keys: ReadonlyArray<(item: T, side: "copy" | "now") => string | undefined>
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
      if (list.length !== 1 || match?.length !== 1) continue;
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
  const emojis = pair(copy.emojis ?? [], now.emojis ?? [], aliases, [(e) => `${e.animated}:${e.name}`]);
  const stickers = pair(copy.stickers ?? [], now.stickers ?? [], aliases, [(s) => s.name]);
  const sounds = pair(copy.sounds ?? [], now.sounds ?? [], aliases, [(s) => s.name]);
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
    remade: new Set([...roles.byName, ...categories.byName, ...rest.byName]),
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

function permissionDifference(what: string, now: string, copy: string): Difference {
  const [a, b] = [BigInt(now), BigInt(copy)];
  return { what, gives: describePermissions(b & ~a), takes: describePermissions(a & ~b) };
}

export function roleLabel(name: string): string {
  return name === "@everyone" ? "@everyone" : `the role ${quoted(name)}`;
}

function emojiLabel(e: { name: string }): string {
  return `:${plainText(e.name)}:`;
}

// One role's or member's settings in a channel, permission by permission.
function settingsDifference(what: string, now: { allow: string; deny: string } | undefined, copy: { allow: string; deny: string } | undefined): Difference {
  const at = (o: { allow: string; deny: string } | undefined, bit: bigint): Setting =>
    (BigInt(o?.allow ?? 0) & bit) !== 0n ? "allowed" : (BigInt(o?.deny ?? 0) & bit) !== 0n ? "denied" : "not set";
  const by = new Map<string, NonNullable<Difference["settings"]>[number]>();
  const all = (BigInt(now?.allow ?? 0) ^ BigInt(copy?.allow ?? 0)) | (BigInt(now?.deny ?? 0) ^ BigInt(copy?.deny ?? 0));
  for (let bit = 1n; bit <= all; bit <<= 1n) {
    if ((all & bit) === 0n) continue;
    const [is, was] = [at(now, bit), at(copy, bit)];
    const name = describePermissions(bit)[0] ?? `permission ${bit}`;
    const group = by.get(`${is}>${was}`);
    if (group) group.permissions.push(name);
    else by.set(`${is}>${was}`, { permissions: [name], now: is, copy: was });
  }
  return { what, settings: [...by.values()] };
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
  return `${d.what} ${d.now ?? "none"} back to ${d.copy ?? "none"}`;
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
  if (d.now === undefined && d.copy === undefined) return d.what;
  return `${d.what} was ${d.copy ?? "none"}, now ${d.now ?? "none"}`;
}

// --- the plan ---

export function planRestore(input: PlanInput): Plan {
  const { copy, now, scene, aliases } = input;
  const readAt = Date.parse(copy.read_at);
  const wants = (part: Part) => !input.parts || input.parts.has(part);
  const left = (item: { id: string; name?: string }, liveId?: string) =>
    input.leave !== undefined &&
    (input.leave.has(item.id) || (liveId !== undefined && input.leave.has(liveId)) || (item.name !== undefined && input.leave.has(item.name.toLowerCase())));
  const steps: Step[] = [];
  const risks: string[] = [];
  const notes: string[] = [];
  const newer: Plan["newer"] = [];
  const pairs = pairUp(copy, now, aliases);
  const everyone = scene.guildId;

  // Parts the copy lacks, or the server would not show now.
  const usable = (part: Part): boolean => {
    if (!wants(part)) return false;
    const inCopy = part === "settings" || part === "roles" || part === "channels" || copy[part as keyof ServerCopy] !== undefined;
    const optional = part === "bans" || part === "member_roles";
    if (!inCopy) {
      const why = copy.unread[part];
      if (why) notes.push(`${cap(PART_WORDS[part])}: not in this copy (${why}), so left as ${PLURAL.has(part) ? "they are" : "it is"}.`);
      else if (optional && input.parts) notes.push(`${cap(PART_WORDS[part])}: not in this copy, which was made without them.`);
      return false;
    }
    // Said up front rather than refused one step at a time, and nothing else
    // may count on something here being made.
    const missing = input.looking || scene.administrator ? [] : NEEDS[part].filter(([bit]) => (scene.permissions & bit) === 0n).map(([, name]) => name);
    if (missing.length > 0) {
      notes.push(`${cap(PART_WORDS[part])}: left as ${PLURAL.has(part) ? "they are" : "it is"}, since the bot is missing ${joinWords(missing)}.`);
      return false;
    }
    if (now.unread[part]) {
      notes.push(`${cap(PART_WORDS[part])}: cannot be compared (${now.unread[part]}), so left as ${PLURAL.has(part) ? "they are" : "it is"}.`);
      return false;
    }
    if (copy.short[part]) notes.push(`${cap(PART_WORDS[part])}: ${copy.short[part]}.`);
    return true;
  };

  // What each item of the copy will be on the server. Something that will
  // be made has a placeholder; something that will not has nothing.
  const planned = { roles: new Map(pairs.roles), channels: new Map(pairs.channels), emojis: new Map(pairs.emojis) };
  const ids: Ids = {
    role: (id) => (id === everyone ? everyone : planned.roles.get(id)),
    channel: (id) => planned.channels.get(id),
    emoji: (id) => planned.emojis.get(id),
  };
  const listed: Listed = {
    role: ((set) => (id: string) => set.has(id))(new Set(copy.roles.map((r) => r.id))),
    channel: ((set) => (id: string) => set.has(id))(new Set(copy.channels.map((c) => c.id))),
  };
  const nowRoles = new Map(now.roles.map((r) => [r.id, r]));
  const nowChannels = new Map(now.channels.map((c) => [c.id, c]));
  const position = new Map(input.liveRoles.map((r) => [r.id, r.position]));
  const manageable = (id: string) => scene.guildId === id || belowRole({ id, position: position.get(id) ?? 0 }, input.botTop);
  const roleName = (id: string) => (id === everyone ? "@everyone" : quoted(copy.roles.find((r) => planned.roles.get(r.id) === id)?.name ?? nowRoles.get(id)?.name ?? id));

  // Discord lets a bot set only permissions it has itself. Which ones it
  // would have needed, and in how many places.
  let lacking = 0n;
  let places = 0;
  const lacks = (bits: bigint) => {
    if (bits === 0n) return;
    lacking |= bits;
    places += 1;
  };

  // ----- roles
  const doesRoles = usable("roles");
  const roleSteps: Step[] = [];
  if (doesRoles) {
    for (const role of [...copy.roles].reverse()) {
      const liveId = role.id === everyone ? everyone : pairs.roles.get(role.id);
      const live = liveId ? nowRoles.get(liveId) : undefined;
      if (left(role, liveId)) continue;
      const label = roleLabel(role.name);
      if (!live) {
        if (role.managed) {
          const whose = role.owner?.startsWith("bot:") ? "a bot that is no longer in the server; add the bot again and it comes with it" : role.owner === "boosters" ? "server boosting; Discord makes it with the first boost" : "an integration; adding that again brings it";
          notes.push(`${cap(label)} is not made again: it belongs to ${whose}.`);
          continue;
        }
        planned.roles.set(role.id, PLACEHOLDER + role.id);
        const want = wantedRole(role, undefined, scene);
        const withheld = BigInt(role.permissions) & ~BigInt(want.permissions as string);
        const extra: string[] = [];
        lacks(withheld);
        if (role.icon && !("icon" in want)) extra.push("Without its icon: this server's boosts do not allow role icons now.");
        else if (role.icon && !input.hasFile(role.icon_file)) extra.push("Without its icon, which could not be saved.");
        if (role.colors.secondary_color !== null && (want.colors as CopiedRole["colors"]).secondary_color === null) extra.push("In one color: this server's boosts do not allow gradients now.");
        roleSteps.push({ part: "roles", do: "create", key: `role:${role.id}`, label, copyId: role.id, ...(extra.length ? { notes: extra } : {}) });
        continue;
      }
      const want = wantedRole(role, live, scene);
      const fields: string[] = [];
      const differs: Difference[] = [];
      const extra: string[] = [];
      for (const field of ROLE_FIELDS) {
        if (!(field in want)) continue;
        const before = live[field as keyof CopiedRole];
        if (sameField(field, want[field], before)) continue;
        if (field === "icon") {
          if (role.icon && live.icon_file && live.icon_file === role.icon_file) continue;
          if (role.icon && !input.hasFile(role.icon_file)) {
            notes.push(`${cap(label)}: its earlier icon could not be saved, so it cannot be put back.`);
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
      const withheld = (BigInt(role.permissions) ^ BigInt(want.permissions as string)) & ~scene.permissions;
      if (fields.length === 0 && withheld === 0n) continue;
      if (!manageable(live.id)) {
        if (fields.length > 0) notes.push(`${cap(label)} is not as it was (${joinWords(differs.map((d) => d.what))}), but it is at or above the bot's own role, so the bot cannot change it. Move the bot's role above it first.`);
        continue;
      }
      lacks(withheld);
      if (fields.length === 0) continue;
      roleSteps.push({ part: "roles", do: "change", key: `role:${role.id}`, label, copyId: role.id, liveId: live.id, fields, differs, ...(extra.length ? { notes: extra } : {}) });
      const powers = BigInt(want.permissions as string) & ~BigInt(live.permissions) & POWER_PERMISSIONS;
      if (powers !== 0n) {
        const n = input.holders?.[live.id];
        const who = role.id === everyone ? "everyone in the server" : n === undefined ? "whoever has it" : `the ${n} member${n === 1 ? "" : "s"} who ${n === 1 ? "has" : "have"} it now`;
        risks.push(
          `${cap(label)} gets powers back: ${joinWords(describePowers(powers))}. That goes to ${who}.` +
            (pairs.remade.has(role.id) ? " This role was made since the copy and only has the same name, so check who has it." : "")
        );
      }
    }
    const order = roleOrder(input, planned.roles, manageable);
    if (order.differs) {
      roleSteps.push({
        part: "roles",
        do: "order",
        key: "role-order",
        label: "the order of the roles",
        differs: [{ what: `from the top: ${[...order.wanted].reverse().map((id) => (isPlaceholder(id) ? quoted(copy.roles.find((r) => PLACEHOLDER + r.id === id)?.name) : roleName(id))).join(", ")}` }],
      });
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
        if (!input.hasFile(e.file)) {
          notes.push(`${emojiLabel(e)} cannot be made again: its picture is not in the copy.`);
          continue;
        }
        // Limited to roles that are all gone, it would be open to everyone.
        if (e.roles.length > 0 && roles.length === 0) {
          notes.push(`${emojiLabel(e)} is not made again: the roles it was limited to are gone.`);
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
      if (canonical(roles) !== canonical(live.roles) && (roles.length > 0 || e.roles.length === 0)) {
        fields.push("roles");
        differs.push({ what: "who can use it", now: live.roles.length ? live.roles.map(roleName).join(", ") : "everyone", copy: roles.length ? roles.map((r) => (isPlaceholder(r) ? quoted(copy.roles.find((x) => PLACEHOLDER + x.id === r)?.name) : roleName(r))).join(", ") : "everyone" });
      }
      if (fields.length > 0) expressionSteps.push({ ...step, do: "change", liveId: live.id, fields, differs });
    }
  }
  if (usable("stickers")) {
    const there = new Map((now.stickers ?? []).map((s) => [s.id, s]));
    for (const s of copy.stickers ?? []) {
      const live = there.get(pairs.stickers.get(s.id) ?? "");
      if (left(s, live?.id)) continue;
      const step = { part: "stickers" as const, key: `sticker:${s.id}`, label: `the sticker ${quoted(s.name)}`, copyId: s.id };
      if (!live) {
        if (input.hasFile(s.file)) expressionSteps.push({ ...step, do: "create" });
        else notes.push(`${cap(step.label)} cannot be made again: its picture is not in the copy.`);
        continue;
      }
      const changed = (["name", "description", "tags"] as const).filter((f) => live[f] !== s[f]);
      if (changed.length > 0) {
        expressionSteps.push({ ...step, do: "change", liveId: live.id, fields: [...changed], differs: changed.map((f) => ({ what: f, now: quoted(live[f]), copy: quoted(s[f]) })) });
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
        if (input.hasFile(s.file)) expressionSteps.push({ ...step, do: "create" });
        else notes.push(`${cap(step.label)} cannot be made again: its file is not in the copy.`);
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
          differs: fields.map((f) => (f === "name" ? { what: f, now: quoted(live.name), copy: quoted(s.name) } : f === "volume" ? { what: f, now: String(live.volume), copy: String(s.volume) } : { what: "its emoji" })),
        });
      }
    }
  }

  // ----- the server's own settings, first the part others wait for
  const settings = usable("settings");
  const turnsCommunityOn = settings && copy.settings.community && !now.settings.community && !leftSetting(input.leave, "community");
  const turnsCommunityOff = settings && !copy.settings.community && now.settings.community && !leftSetting(input.leave, "community");
  const communityThen = now.settings.community || turnsCommunityOn;

  // ----- channels
  const doesChannels = usable("channels");
  const channelSteps: Step[] = [];
  const opened: string[] = [];
  // What the server can have by the time its channels are made.
  const then: Scene = turnsCommunityOn ? { ...scene, features: [...scene.features, COMMUNITY] } : scene;
  if (doesChannels) {
    // What will be there is settled first: a channel can be in a category
    // that comes later in the list.
    const absent = new Map<string, string[]>();
    for (const c of copy.channels) {
      if (planned.channels.has(c.id) || left(c)) continue;
      if (input.hidden.has(c.id)) {
        notes.push(`${cap(channelLabel(c))} is there but hidden from the bot now, so it is left as it is. Give the bot View Channel on it first.`);
        continue;
      }
      if (!CREATABLE_TYPES.has(c.type)) {
        notes.push(`${cap(channelLabel(c))} cannot be made again: Discord does not let bots make this kind of channel.`);
        continue;
      }
      if (COMMUNITY_TYPES.has(c.type) && c.type !== 5 && !communityThen) {
        notes.push(`${cap(channelLabel(c))} cannot be made again: ${c.type === 13 ? "stage" : "media"} channels need a Community server, and this one is not.`);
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
      const under = parent?.name;
      const extra = [...want.notes];
      lacks(want.overwrites.withheld);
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
        differs.push(channelDifference(field, value, before, copy, now, planned));
      }
      if (!sameOverwrites(want.overwrites.list, live.permission_overwrites)) {
        fields.push("permission_overwrites");
        const a = effective(live.permission_overwrites);
        const b = effective(want.overwrites.list);
        const who = [...new Set([...b.keys(), ...a.keys()])].filter((id) => a.get(id)?.allow !== b.get(id)?.allow || a.get(id)?.deny !== b.get(id)?.deny);
        for (const id of who) {
          const [x, y] = [a.get(id), b.get(id)];
          const name =
            (x ?? y)!.type === 1
              ? id === scene.bot.id
                ? "the bot"
                : quoted(input.people.get(id) ?? `member ${id}`)
              : isPlaceholder(id)
                ? quoted(copy.roles.find((r) => PLACEHOLDER + r.id === id)?.name)
                : roleName(id);
          differs.push(settingsDifference(`permissions of ${name}`, x, y));
        }
        if (hiddenFromEveryone(live.permission_overwrites, everyone) && !hiddenFromEveryone(want.overwrites.list, everyone)) opened.push(label);
      }
      if (fields.length === 0) continue;
      channelSteps.push({ part: "channels", do: "change", key: `channel:${c.id}`, label, copyId: c.id, liveId: live.id, fields, differs, ...(under !== undefined ? { under } : {}), ...(extra.length ? { notes: extra } : {}) });
    }
    if (opened.length > 0) {
      risks.push(`${opened.length === 1 ? "This is" : "These are"} hidden from everyone now and would be open again: ${opened.join(", ")}.`);
    }
    const groups = channelOrder(copy, now, planned.channels);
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

  // ----- the rest of the settings
  const settingSteps: { on?: Step; rest?: Step; off?: Step } = {};
  if (settings) {
    const { rest, lowers, said } = settingDifferences(input, ids, listed, { on: turnsCommunityOn, off: turnsCommunityOff });
    notes.push(...said);
    if (turnsCommunityOn) {
      const rules = copy.settings.rules_channel_id && ids.channel(copy.settings.rules_channel_id);
      const updates = copy.settings.public_updates_channel_id && ids.channel(copy.settings.public_updates_channel_id);
      if (rules && updates) {
        settingSteps.on = { part: "settings", do: "change", key: "settings:community", label: "Community", fields: ["community"], differs: [{ what: "Community", now: "off", copy: "on" }] };
      } else notes.push("Community cannot be turned on again: its rules channel or updates channel is gone and not coming back.");
    }
    if (rest.length > 0) {
      settingSteps.rest = { part: "settings", do: "change", key: "settings", label: "the server settings", fields: rest.map((r) => r.field), differs: rest.map((r) => r.differs) };
    }
    if (turnsCommunityOff) {
      settingSteps.off = { part: "settings", do: "change", key: "settings:community", label: "Community", fields: ["community"], differs: [{ what: "Community", now: "on", copy: "off" }] };
      lowers.push("Community goes off, which stops onboarding, rules screening, and Discord's safety alerts");
    }
    if (lowers.length > 0) risks.push(`Lowers the server's protection: ${lowers.join("; ")}.`);
  }

  // ----- what only Community servers have
  const late: Step[] = [];
  const community = copy.settings.community && communityThen;
  if (community && usable("onboarding")) {
    const { doc, notes: said } = wantedOnboarding(copy.onboarding!, now.onboarding!, ids, listed);
    if (!sameOnboarding(doc, now.onboarding!)) {
      late.push({
        part: "onboarding",
        do: "change",
        key: "onboarding",
        label: "onboarding",
        differs: [{ what: `${doc.prompts.length} question${doc.prompts.length === 1 ? "" : "s"}, ${doc.default_channel_ids.length} default channel${doc.default_channel_ids.length === 1 ? "" : "s"}, ${onOff(doc.enabled)}` }],
        ...(said.length ? { notes: said } : {}),
      });
      const offered = [...new Set(doc.prompts.flatMap((p) => p.options.flatMap((o) => o.role_ids)))];
      for (const id of offered) {
        const role = copy.roles.find((r) => planned.roles.get(r.id) === id) ?? nowRoles.get(id);
        const powers = role ? BigInt(role.permissions) & POWER_PERMISSIONS : 0n;
        const already = now.onboarding!.enabled && now.onboarding!.prompts.some((p) => p.options.some((o) => o.role_ids.includes(id)));
        if (role && powers !== 0n && doc.enabled && !already) risks.push(`Onboarding lets anyone pick ${quoted(role.name)}, which can ${joinWords(describePowers(powers))}.`);
      }
    }
  }
  if (community && usable("welcome_screen")) {
    const { doc, notes: said } = wantedWelcome(copy.welcome_screen!, now.welcome_screen!, ids, listed);
    if (canonical(doc) !== canonical(now.welcome_screen!)) {
      late.push({
        part: "welcome_screen",
        do: "change",
        key: "welcome_screen",
        label: "the welcome screen",
        differs: [{ what: `${doc.welcome_channels.length} card${doc.welcome_channels.length === 1 ? "" : "s"}, ${onOff(doc.enabled)}` }],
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
        label: "rules screening",
        differs: [today.enabled === then.enabled ? { what: "its rules" } : { what: "it", now: onOff(today.enabled), copy: onOff(then.enabled) }],
      });
      if (today.enabled && !then.enabled) risks.push("Rules screening goes off: new members could talk without accepting the rules.");
    }
  }
  if (usable("automod")) {
    const there = new Map((now.automod ?? []).map((r) => [r.id, r]));
    for (const rule of copy.automod ?? []) {
      const live = there.get(pairs.automod.get(rule.id) ?? "");
      if (left(rule, live?.id)) continue;
      const { rule: want, notes: said } = wantedAutomod(rule, live, ids, listed);
      const label = `the AutoMod rule ${quoted(rule.name)}`;
      const step = { part: "automod" as const, key: `automod:${rule.id}`, label, copyId: rule.id, ...(said.length ? { notes: said } : {}) };
      if (want.actions.length === 0) {
        notes.push(`${cap(label)} is left out: the only thing it did was send alerts to a channel that is gone.`);
        continue;
      }
      if (!live) {
        late.push({ ...step, do: "create" });
        continue;
      }
      const changed = AUTOMOD_FIELDS.filter((f) => canonical(want[f]) !== canonical(live[f]));
      if (changed.length === 0) continue;
      late.push({
        ...step,
        do: "change",
        liveId: live.id,
        fields: [...changed],
        differs: changed.map((f) => (f === "enabled" ? { what: "it", now: onOff(live.enabled), copy: onOff(want.enabled) } : f === "name" ? { what: "name", now: quoted(live.name), copy: quoted(want.name) } : { what: AUTOMOD_WORDS[f] })),
      });
      if (live.enabled && !want.enabled) risks.push(`${cap(label)} is on now and off in the copy, so it would stop catching anything.`);
    }
  }
  if (usable("widget")) {
    const [then, today] = [copy.widget!, now.widget!];
    const channel = then.channel_id ? (ids.channel(then.channel_id) ?? (listed.channel(then.channel_id) ? null : today.channel_id)) : null;
    if (then.enabled !== today.enabled || channel !== today.channel_id) {
      late.push({ part: "widget", do: "change", key: "widget", label: "the server widget", differs: [today.enabled === then.enabled ? { what: "its channel" } : { what: "it", now: onOff(today.enabled), copy: onOff(then.enabled) }] });
    }
  }

  // ----- people
  const peopleSteps: Step[] = [];
  if (usable("member_roles")) {
    const today = now.member_roles!;
    const given = new Map<string, string[]>();
    for (const [member, had] of Object.entries(copy.member_roles!)) {
      if (!(member in today) || left({ id: member, name: input.people.get(member) })) continue;
      const back = had.filter((id) => {
        const role = copy.roles.find((r) => r.id === id);
        const live = ids.role(id);
        if (!role || role.managed || !live || today[member]!.includes(live)) return false;
        return isPlaceholder(live) || manageable(live);
      });
      if (back.length === 0) continue;
      const name = quoted(input.people.get(member) ?? `member ${member}`);
      peopleSteps.push({ part: "member_roles", do: "give", key: `member:${member}`, label: name, liveId: member, roles: back });
      for (const id of back) given.set(id, [...(given.get(id) ?? []), name]);
    }
    for (const [id, names] of given) {
      const role = copy.roles.find((r) => r.id === id)!;
      const powers = BigInt(role.permissions) & POWER_PERMISSIONS;
      if (powers !== 0n) risks.push(`${cap(roleLabel(role.name))}, which can ${joinWords(describePowers(powers))}, goes back to ${names.length} member${names.length === 1 ? "" : "s"}: ${names.slice(0, 50).join(", ")}${names.length > 50 ? `, and ${names.length - 50} more` : ""}.`);
    }
  }
  if (usable("bans")) {
    const today = new Set(now.bans!.map((b) => b.id));
    const here: string[] = [];
    for (const b of copy.bans!) {
      if (today.has(b.id) || b.id === scene.bot.id || left({ id: b.id })) continue;
      peopleSteps.push({ part: "bans", do: "ban", key: `ban:${b.id}`, label: quoted(input.people.get(b.id) ?? `user ${b.id}`), liveId: b.id });
      if (now.member_roles && b.id in now.member_roles) here.push(quoted(input.people.get(b.id) ?? b.id));
    }
    if (here.length > 0) risks.push(`${here.length} of the people banned again ${here.length === 1 ? "is" : "are"} in the server now and would be removed: ${here.join(", ")}.`);
  }

  // ----- made since the copy
  const removals: Step[] = [];
  const since = (part: Part, item: { id: string; name: string }, label: string, extra?: string) => {
    if (madeAt(item.id) <= readAt) return;
    if (input.removeNewer && !left(item, item.id)) removals.push({ part, do: "remove", key: `remove:${item.id}`, label, liveId: item.id, ...(extra ? { notes: [extra] } : {}) });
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
        if (madeAt(r.id) > readAt) {
          newer.push({ part: "roles", id: r.id, label: roleLabel(r.name) });
          if (input.removeNewer) notes.push(`${cap(roleLabel(r.name))} was made since the copy, but it is at or above the bot's own role, so the bot cannot delete it.`);
        }
        continue;
      }
      since("roles", r, roleLabel(r.name), n ? `${n} member${n === 1 ? " has" : "s have"} it and lose${n === 1 ? "s" : ""} it.` : undefined);
    }
    // Someone who broke in may have left themselves a way back.
    for (const x of newer) {
      if (x.part !== "roles") continue;
      const powers = BigInt(nowRoles.get(x.id)!.permissions) & POWER_PERMISSIONS;
      if (powers === 0n) continue;
      const n = input.holders?.[x.id];
      risks.push(`${cap(x.label)} was made since the copy and stays: it can ${joinWords(describePowers(powers))}${n === undefined ? "" : `, and ${n} member${n === 1 ? " has" : "s have"} it`}. remove_newer takes it away.`);
    }
  }
  if (removals.length > 0) {
    const withMessages = removals.filter((r) => r.part === "channels" && r.notes?.length);
    risks.push(
      `Deletes ${removals.length} thing${removals.length === 1 ? "" : "s"} made since the copy` +
        (withMessages.length > 0 ? `, ${withMessages.length} of them channels with messages, which are gone for good: ${withMessages.map((r) => r.label).join(", ")}` : "") +
        "."
    );
  }

  if (lacking !== 0n) {
    notes.push(
      `${describePermissions(lacking).join(", ")} cannot be put back on ${places} role${places === 1 ? "" : "s"} or channel${places === 1 ? "" : "s"}: ` +
        "the bot does not have that itself, and Discord lets a bot set only what it has. Give the bot's role those permissions first for a full restore."
    );
  }

  // ----- in an order where each step finds what it needs
  const early = channelSteps.filter((s) => s.do !== "order");
  const waits = (s: Step) => {
    const c = copy.channels.find((x) => x.id === s.copyId)!;
    return turnsCommunityOn && COMMUNITY_TYPES.has(c.type) && (s.do === "create" || s.fields?.includes("type"));
  };
  const isCat = (s: Step) => copy.channels.find((x) => x.id === s.copyId)!.type === CATEGORY;
  steps.push(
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
    ...removals
  );
  return { steps, risks, notes: [...new Set(notes)], newer, pairs };
}

const NEEDS: Record<Part, Array<[bigint, string]>> = {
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

const PLURAL: ReadonlySet<Part> = new Set(["settings", "roles", "channels", "emojis", "stickers", "sounds", "automod", "bans", "member_roles"]);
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

function leftSetting(leave: ReadonlySet<string> | undefined, field: string): boolean {
  return leave !== undefined && (leave.has(field) || leave.has(settingWord(field).toLowerCase()));
}

function channelDifference(field: string, wanted: unknown, before: unknown, copy: ServerCopy, now: ServerCopy, planned: { channels: ReadonlyMap<string, string>; emojis: ReadonlyMap<string, string> }): Difference {
  const seconds = (v: unknown) => (Number(v ?? 0) === 0 ? "off" : `${v}s`);
  const show = (v: unknown) => (v === null || v === undefined || v === "" ? "none" : quoted(String(v), 60));
  const category = (id: unknown) => {
    if (!id) return "none";
    const then = copy.channels.find((c) => planned.channels.get(c.id) === id);
    return quoted(then?.name ?? now.channels.find((c) => c.id === id)?.name ?? String(id));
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
      return tags(before) === tags(wanted) ? { what: "how its tags are set up" } : { what: "tags", now: tags(before), copy: tags(wanted) };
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
  manageable: (id: string) => boolean
): { wanted: string[]; differs: boolean } {
  const { copy, now, scene } = input;
  const movable = (id: string) => id !== scene.guildId && (isPlaceholder(id) || manageable(id));
  const today = now.roles.map((r) => r.id).filter(movable);
  const there = new Set(today);
  const mine = copy.roles.flatMap((r) => planned.get(r.id) ?? []).filter((id) => movable(id) && (isPlaceholder(id) || there.has(id)));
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
export function channelOrder(copy: ServerCopy, now: ServerCopy, planned: ReadonlyMap<string, string>): OrderedGroup[] {
  const today = new Map<string, string[]>();
  for (const c of now.channels) today.set(sortGroup(c), [...(today.get(sortGroup(c)) ?? []), c.id]);
  const groupNow = new Map(now.channels.map((c) => [c.id, sortGroup(c)]));
  const wanted = new Map<string, string[]>();
  for (const c of copy.channels) {
    const id = planned.get(c.id);
    if (!id) continue;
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
): { rest: Array<{ field: string; differs: Difference }>; lowers: string[]; said: string[] } {
  const { copy, now, scene } = input;
  const [then, today] = [copy.settings, now.settings];
  const rest: Array<{ field: string; differs: Difference }> = [];
  const lowers: string[] = [];
  const said: string[] = [];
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
      if (was !== today[field]) said.push(`The ${settingWord(field)} is left as it is: the channel it was ${listed.channel(was!) ? "is gone and not coming back" : "was not one the bot could see"}.`);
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
        said.push(`The earlier ${settingWord(field)} could not be saved, so it cannot be put back.`);
        continue;
      }
      const feature = IMAGE_FEATURES[field];
      if (feature && !scene.features.includes(feature)) {
        said.push(`The earlier ${settingWord(field)} is not put back: this server cannot have one now.`);
        continue;
      }
    }
    rest.push({ field, differs: { what: settingWord(field), ...(then[field] === null ? { copy: "none" } : today[field] === null ? { now: "none", copy: "the earlier picture" } : { now: "another picture", copy: "the earlier one" }) } });
  }
  if (then.vanity_url_code !== today.vanity_url_code && then.vanity_url_code) {
    said.push(`The custom invite link was ${quoted(then.vanity_url_code)}; only the server's owner can set it, in Server Settings.`);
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

// Exactly what a preview showed: a plan with another digest does something
// else, and needs another yes.
export function planDigest(plan: Pick<Plan, "steps" | "risks">): string {
  return createHash("sha256").update(canonical([plan.steps, plan.risks])).digest("hex").slice(0, 24);
}
