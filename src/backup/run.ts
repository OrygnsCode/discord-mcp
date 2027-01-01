import { DiscordAPIError, RateLimitError, type REST } from "@discordjs/rest";
import { onboardingRefusal } from "../discord/onboardingChannels.js";
import { Routes } from "discord-api-types/v10";
import { holdCandidates, stuckFrom, stuckWarning, withSyncedHeld } from "../builder/categorySync.js";
import { KEPT_ITS_CATEGORYS, makeChannel as createChannel } from "../builder/makeChannel.js";
import { rolesBelow, type ItemKind, type RecordEntry } from "../builder/records.js";
import { permissionWriteOrder } from "../builder/writeOrder.js";
import { describeRateLimit, isDiscordServerError, isNetworkError, isTimeout, isTokenRejected } from "../discord/client.js";
import { captureEmoji, captureSound, captureSticker, savedImageBefore } from "../discord/images.js";
import { plainText, quoted } from "../discord/names.js";
import { ALL_PERMISSIONS, computeGuildPermissions, type RoleLite } from "../discord/preflight.js";
import {
  canonical,
  CATEGORY,
  COMMUNITY,
  IMAGE_SETTINGS,
  settingWord,
  type CopiedChannel,
  type CopiedRole,
  type CopiedSettings,
  type ImageSetting,
  type Overwrite,
  type Part,
  type ServerCopy,
} from "./copy.js";
import { AUTOMOD_FIELDS, channelOrder, type Pairs, type Step } from "./plan.js";
import { automodOf, bySeenOrder, channelOf, fileKey, roleOf, settingsOf } from "./read.js";
import { applyRoleOrder, automodBody, isDocument, readDocument, writeDocument, type DocumentKind, type Documents } from "./write.js";
import {
  sameField,
  sameOnboarding,
  sameOverwrites,
  seenByAll,
  wantedAutomod,
  wantedChannel,
  wantedOnboarding,
  wantedRole,
  wantedWelcome,
  type Ids,
  type Listed,
  type Scene,
} from "./want.js";

// Carries out the steps of a restore, one after another.
//
// What each step did is recorded the moment it is done, with the new id of
// anything made again, so a run that ends partway (a limit, an app that
// closed) leaves an exact account: undo_change reverses what happened, and
// planning again finds what is left.
//
// A step that Discord refuses does not stop the ones after it. A server
// that has been wrecked is better off with everything but one channel. What
// does stop a run is trouble that every later step would meet too: no
// connection, a refused token, or Discord holding a kind of request back.

type Raw = Record<string, unknown>;
type Body = Record<string, unknown>;

export interface StepResult {
  step: Step;
  status: "done" | "partly" | "failed" | "not_tried";
  notes: string[];
  // The new id of something made again.
  id?: string;
}

export interface RunInput {
  rest: REST;
  guildId: string;
  copy: ServerCopy;
  // The server as it was planned against.
  now: ServerCopy;
  guild: Raw;
  liveRoles: readonly RoleLite[];
  pairs: Pairs;
  scene: Scene;
  // As in the plan (plan.ts).
  hidden: ReadonlyMap<string, string>;
  leave?: ReadonlySet<string>;
  steps: readonly Step[];
  reason: string;
  file: (sha: string | undefined) => { uri: string; type: string; data: Buffer } | undefined;
  // Remembers which saved file a new picture or emoji is.
  noteFile: (key: string, sha: string) => void;
  onRecord: (entries: readonly RecordEntry[]) => void;
  onId: (oldId: string, newId: string) => void;
  onStep?: (done: number, total: number) => void;
  // No step starts after this.
  until?: number;
  clock?: () => number;
}

export interface RunOutcome {
  results: StepResult[];
  entries: RecordEntry[];
  // Why the run ended before the last step, if it did.
  stopped?: { why: string; kind: "time" | "limit" | "trouble" };
  // The server as this run left it, by Discord's own answers. Where it is
  // different a moment later, somebody else did that.
  left: ServerCopy;
}

// This many failures in a row that say the same thing, and the rest of that
// kind is not tried: it would only be refused again. What is refused for one
// channel or one person says little about the next, though, so there it
// takes more.
const SAME_IN_A_ROW = 3;
const SAME_ONE_BY_ONE = 30;
const ONE_BY_ONE: ReadonlySet<Part> = new Set(["channels", "member_roles", "bans"]);
// The server is full of these: true for every one after it.
const FULL: ReadonlySet<number> = new Set([30005, 30008, 30013, 30018, 30039, 30045]);

export async function runSteps(input: RunInput): Promise<RunOutcome> {
  const { rest, guildId, copy, scene, reason } = input;
  const clock = input.clock ?? Date.now;
  const readAt = Date.parse(copy.read_at);
  const entries: RecordEntry[] = [];
  const results: StepResult[] = [];

  // The server as the run leaves it, kept current with every step.
  const roleIds = new Map(input.pairs.roles);
  const channelIds = new Map(input.pairs.channels);
  const emojiIds = new Map(input.pairs.emojis);
  const known = new Set([...scene.known]);
  let roles: RoleLite[] = [...input.liveRoles];
  const shapes = new Map(input.now.roles.map((r) => [r.id, r]));
  const lists = {
    emojis: structuredClone(input.now.emojis ?? []) as unknown as Raw[],
    stickers: structuredClone(input.now.stickers ?? []) as unknown as Raw[],
    sounds: structuredClone(input.now.sounds ?? []) as unknown as Raw[],
    automod: structuredClone(input.now.automod ?? []) as unknown as Raw[],
  };
  const channels = new Map(input.now.channels.map((c) => [c.id, c]));
  let guild = input.guild;
  let documents: Partial<Documents> = {
    onboarding: input.now.onboarding,
    welcome_screen: input.now.welcome_screen,
    rules_screening: input.now.rules_screening,
    widget: input.now.widget,
  };
  // What the bot may do changes along with the roles.
  const here = (): Scene => {
    const permissions = computeGuildPermissions([...scene.bot.roles], guildId, roles);
    return { ...scene, roles, known, permissions, administrator: permissions === ALL_PERMISSIONS, features: (guild.features as string[] | undefined) ?? scene.features };
  };
  const leftAlone = (item: { id: string }, liveId?: string) => input.leave !== undefined && (input.leave.has(item.id) || (liveId !== undefined && input.leave.has(liveId)));
  const ids: Ids = {
    role: (id) => (id === guildId ? guildId : roleIds.get(id)),
    channel: (id) => channelIds.get(id) ?? input.hidden.get(id) ?? (channels.has(id) && !inCopy.channels.has(id) ? id : undefined),
    emoji: (id) => emojiIds.get(id),
    hidden: (id) => !channelIds.has(id) && input.hidden.has(id),
  };
  const inCopy = { roles: new Set(copy.roles.map((r) => r.id)), channels: new Set(copy.channels.map((c) => c.id)) };
  const listed: Listed = { role: (id) => inCopy.roles.has(id), channel: (id) => inCopy.channels.has(id) };
  const madeHere = new Set<string>();
  // A channel or emoji a person made again by hand takes the old one's place
  // from here on. Not a role: whoever has one that only has the old name must
  // be asked about every time.
  const touched = new Set(input.steps.map((s) => s.part));
  for (const [part, m] of [["channels", channelIds], ["emojis", emojiIds]] as const) {
    if (touched.has(part)) for (const [then, live] of m) if (then !== live) input.onId(then, live);
  }

  const record = (...more: RecordEntry[]) => {
    entries.push(...more);
    input.onRecord(entries);
  };
  // Something made again. The record comes first: whatever else fails, undo
  // has to know about it.
  const madeAgain = (map: Map<string, string> | undefined, copyId: string, entry: Extract<RecordEntry, { op: "created" }>) => {
    map?.set(copyId, entry.id);
    madeHere.add(entry.id);
    record(entry);
    input.onId(copyId, entry.id);
  };

  // --- one step each ---

  const find = {
    role: (s: Step) => copy.roles.find((r) => r.id === s.copyId)!,
    channel: (s: Step) => copy.channels.find((c) => c.id === s.copyId)!,
  };

  async function makeRole(s: Step): Promise<Done> {
    const role = find.role(s);
    const want = wantedRole(role, undefined, here());
    const file = "icon" in want && role.icon ? input.file(role.icon_file) : undefined;
    const colors = want.colors as CopiedRole["colors"];
    const body: Body = {
      name: role.name,
      permissions: want.permissions,
      hoist: role.hoist,
      mentionable: role.mentionable,
      ...(colors.secondary_color === null ? { color: colors.primary_color } : { colors }),
      ...(file ? { icon: file.uri } : "unicode_emoji" in want && role.unicode_emoji ? { unicode_emoji: role.unicode_emoji } : {}),
    };
    const made = (await rest.post(Routes.guildRoles(guildId), { body, reason })) as Raw & RoleLite;
    roles = [...roles, made];
    const shape = roleOf(made);
    shapes.set(made.id, shape);
    known.add(made.id);
    madeAgain(roleIds, role.id, { op: "created", kind: "role", id: made.id, name: role.name });
    if (file && shape.icon && role.icon_file) input.noteFile(fileKey.roleIcon(shape.icon), role.icon_file);
    return { id: made.id };
  }

  async function changeRole(s: Step): Promise<Done> {
    const role = find.role(s);
    const live = shapes.get(s.liveId!)!;
    const want = wantedRole(role, live, here());
    const body: Body = {};
    for (const field of s.fields!) {
      if (field === "icon" && role.icon) {
        const file = input.file(role.icon_file);
        if (file) body.icon = file.uri;
      } else body[field] = want[field];
    }
    const before = { ...live, ...(await savedImageBefore("role", guildId, live.id, Object.keys(body), live as unknown as Raw)) } as Raw;
    const { answer, refused } = await patchBody(Routes.guildRole(guildId, live.id), body, "role");
    if (answer) {
      const after = roleOf(answer);
      shapes.set(live.id, after);
      roles = roles.map((r) => (r.id === live.id ? { ...r, ...(answer as unknown as RoleLite) } : r));
      const sent = Object.keys(body).filter((f) => !refused.some((r) => r.field === f));
      record({
        op: "updated",
        kind: "role",
        id: live.id,
        name: after.name,
        fields: Object.fromEntries(sent.map((f) => [f, { before: before[f] ?? null, after: (after as unknown as Raw)[f] ?? null }])),
      });
      if (after.icon && role.icon_file && "icon" in body) input.noteFile(fileKey.roleIcon(after.icon), role.icon_file);
    }
    return partly(refused, Object.keys(body).length);
  }

  async function orderRoles(): Promise<Done> {
    roles = (await rest.get(Routes.guildRoles(guildId))) as RoleLite[];
    const wanted = copy.roles.flatMap((r) => (leftAlone(r, roleIds.get(r.id)) ? [] : (roleIds.get(r.id) ?? [])));
    const put = await applyRoleOrder(rest, guildId, roles, scene.bot.roles, wanted, reason);
    if (!put) return {};
    if (put.roles) roles = put.roles;
    record({ op: "updated", kind: "role_order", id: guildId, name: "roles", fields: { order: { before: put.before, after: put.after } } });
    return {};
  }

  async function makeEmoji(s: Step): Promise<Done> {
    const e = copy.emojis!.find((x) => x.id === s.copyId)!;
    const only = e.roles.flatMap((r) => ids.role(r) ?? []);
    if (e.roles.length > 0 && only.length === 0) return { failed: "The roles it was limited to are gone, so it was not made: everyone could have used it." };
    const made = (await rest.post(Routes.guildEmojis(guildId), {
      body: { name: e.name, image: needFile(e.file).uri, ...(only.length > 0 ? { roles: only } : {}) },
      reason,
    })) as { id: string };
    madeAgain(emojiIds, e.id, { op: "created", kind: "emoji", id: made.id, name: e.name });
    lists.emojis.push({ id: made.id, name: e.name, roles: [...only].sort() });
    input.noteFile(fileKey.emoji(made.id), e.file!);
    return { id: made.id };
  }

  async function makeSticker(s: Step): Promise<Done> {
    const x = copy.stickers!.find((y) => y.id === s.copyId)!;
    const file = needFile(x.file);
    const made = (await rest.post(Routes.guildStickers(guildId), {
      appendToFormData: true,
      body: { name: x.name, description: x.description, tags: x.tags },
      files: [{ key: "file", name: `sticker.${file.type === "image/gif" ? "gif" : "png"}`, contentType: file.type, data: file.data }],
      reason,
    })) as { id: string };
    madeAgain(undefined, x.id, { op: "created", kind: "sticker", id: made.id, name: x.name });
    lists.stickers.push({ id: made.id, name: x.name, description: x.description, tags: x.tags });
    input.noteFile(fileKey.sticker(made.id), x.file!);
    return { id: made.id };
  }

  const soundEmoji = (x: { emoji_id: string | null; emoji_name: string | null }) => {
    const id = x.emoji_id ? ids.emoji(x.emoji_id) : undefined;
    return { emoji_id: id ?? null, emoji_name: x.emoji_id ? null : x.emoji_name };
  };

  async function makeSound(s: Step): Promise<Done> {
    const x = copy.sounds!.find((y) => y.id === s.copyId)!;
    const emoji = soundEmoji(x);
    const made = (await rest.post(Routes.guildSoundboardSounds(guildId), {
      body: {
        name: x.name,
        sound: needFile(x.file).uri,
        volume: x.volume,
        ...(emoji.emoji_id ? { emoji_id: emoji.emoji_id } : emoji.emoji_name ? { emoji_name: emoji.emoji_name } : {}),
      },
      reason,
    })) as { sound_id: string };
    madeAgain(undefined, x.id, { op: "created", kind: "sound", id: made.sound_id, name: x.name });
    lists.sounds.push({ id: made.sound_id, name: x.name, volume: x.volume, ...emoji });
    input.noteFile(fileKey.sound(made.sound_id), x.file!);
    return { id: made.sound_id };
  }

  async function changeExpression(s: Step): Promise<Done> {
    const kind = s.part === "emojis" ? "emoji" : s.part === "stickers" ? "sticker" : "sound";
    const list = (s.part === "emojis" ? input.now.emojis : s.part === "stickers" ? input.now.stickers : input.now.sounds) as unknown as Raw[];
    const then = ((s.part === "emojis" ? copy.emojis : s.part === "stickers" ? copy.stickers : copy.sounds) as unknown as Raw[]).find((x) => x.id === s.copyId)!;
    const live = list.find((x) => x.id === s.liveId)!;
    const body: Body = {};
    const limited = s.fields!.includes("roles") ? (then.roles as string[]) : [];
    const only = limited.flatMap((r) => ids.role(r) ?? []).sort();
    if (limited.length > 0 && only.length === 0) return { failed: "The roles it was limited to are gone, so it was left as it is: everyone could have used it." };
    for (const f of s.fields!) {
      if (f === "roles") body.roles = only;
      else if (f === "emoji") Object.assign(body, soundEmoji(then as { emoji_id: string | null; emoji_name: string | null }));
      else body[f] = then[f];
    }
    const mine = lists[s.part as "emojis" | "stickers" | "sounds"].find((x) => x.id === s.liveId);
    const route = kind === "emoji" ? Routes.guildEmoji(guildId, s.liveId!) : kind === "sticker" ? Routes.guildSticker(guildId, s.liveId!) : Routes.guildSoundboardSound(guildId, s.liveId!);
    await rest.patch(route, { body, reason });
    if (mine) Object.assign(mine, body);
    record({
      op: "updated",
      kind,
      id: s.liveId!,
      name: String(then.name),
      fields: Object.fromEntries(Object.keys(body).map((f) => [f, { before: live[f] ?? null, after: body[f] }])),
    });
    return {};
  }

  async function makeChannel(s: Step): Promise<Done> {
    const c = find.channel(s);
    const want = wantedChannel(c, undefined, ids, here(), readAt);
    const body: Body = { type: c.type, position: c.position };
    for (const [field, value] of Object.entries(want.fields)) if (value !== null && !(Array.isArray(value) && value.length === 0)) body[field] = value;
    if (body.flags === 0) delete body.flags;
    // In a category the bot cannot see, Discord makes a channel only with the
    // category's permissions, and the bot is locked out of its own channel.
    // One made outside can be moved there, and keeps its permissions (both
    // checked live 2026-12-24).
    const unseen = c.parent_id && ids.hidden(c.parent_id) ? body.parent_id : undefined;
    if (unseen !== undefined) delete body.parent_id;
    // One that followed its category gets everything from there, the
    // permissions a bot may not set itself included, by being made without
    // any of its own.
    const parent = typeof body.parent_id === "string" ? channels.get(body.parent_id) : undefined;
    const whole = wantedChannel(c, undefined, ids, { ...here(), administrator: true }, readAt).overwrites.list;
    if (!parent || !sameOverwrites(whole, parent.permission_overwrites) || whole.length === 0) body.permission_overwrites = want.overwrites.list;
    const { channel: made, kept: closed } = await createChannel(rest, guildId, body, reason);
    let shape = channelOf(made as unknown as Raw);
    channels.set(shape.id, shape);
    madeAgain(channelIds, c.id, { op: "created", kind: c.type === CATEGORY ? "category" : "channel", id: shape.id, name: c.name, channelType: shape.type });
    const outside: string[] = [];
    if (unseen !== undefined) {
      try {
        shape = channelOf((await rest.patch(Routes.channel(shape.id), { body: { parent_id: unseen }, reason })) as Raw);
        channels.set(shape.id, shape);
      } catch (err) {
        if (endsRun(err)) throw err;
        outside.push("It is outside of its category: the bot cannot see that one, and Discord did not let it move the channel there.");
      }
    }
    // Discord drops a setting for somebody who is not in the server.
    const kept = new Set(shape.permission_overwrites.map((o) => o.id));
    const dropped = want.overwrites.list.filter((o) => o.type === 1 && !kept.has(o.id)).length;
    return {
      id: shape.id,
      notes: [...want.notes, ...outside, ...(closed ? [KEPT_ITS_CATEGORYS] : []), ...(dropped > 0 ? [`${dropped} permission setting${dropped === 1 ? "" : "s"} of people who left the server could not be put back.`] : [])],
    };
  }

  // A channel's permission list, whole for an administrator. For any other
  // bot one setting at a time, in an order that keeps it from shutting
  // itself out, and with the channels that follow a category held so that
  // they do not change along with it (see categorySync.ts).
  async function setPermissions(channel: CopiedChannel, list: readonly Overwrite[]): Promise<string[]> {
    const now = channel.permission_overwrites;
    const [a, b] = [new Map(now.map((o) => [o.id, o])), new Map(list.map((o) => [o.id, o]))];
    const planned = [
      ...list.filter((o) => a.get(o.id)?.allow !== o.allow || a.get(o.id)?.deny !== o.deny).map((o) => ({ put: { ...o } })),
      ...now.filter((o) => !b.has(o.id)).map((o) => ({ remove: o.id })),
    ] as Array<{ put?: Overwrite; remove?: string }>;
    let left = [...now];
    const write = async () => {
      for (const w of permissionWriteOrder(planned, now, { id: scene.bot.id, roles: [...scene.bot.roles] }, guildId, roles)) {
        if (w.put) {
          await rest.put(Routes.channelPermission(channel.id, w.put.id), { body: { type: w.put.type, allow: w.put.allow, deny: w.put.deny }, reason });
          left = [...left.filter((o) => o.id !== w.put!.id), w.put];
        } else {
          await rest.delete(Routes.channelPermission(channel.id, w.remove!), { reason });
          left = left.filter((o) => o.id !== w.remove);
        }
        channel.permission_overwrites = left;
      }
    };
    if (channel.type !== CATEGORY) {
      await write();
      return [];
    }
    const { stuck } = await withSyncedHeld(rest, channel.id, channels.values(), holdCandidates(guildId, scene.bot.id, roles), write, planned);
    return stuckWarning(stuck);
  }

  async function changeChannel(s: Step): Promise<Done> {
    const c = find.channel(s);
    const live = channels.get(s.liveId!)!;
    const want = wantedChannel(c, live, ids, here(), readAt);
    const kind: ItemKind = c.type === CATEGORY ? "category" : "channel";
    const notes = [...(s.notes ?? [])];
    const before = structuredClone(live);
    const fields: Record<string, { before: unknown; after: unknown }> = {};
    const body: Body = {};
    for (const [f, v] of Object.entries(want.fields)) if (!sameField(f, v, live[f as keyof CopiedChannel])) body[f] = v;
    if (body.flags !== undefined) body.flags = Number(body.flags);
    const permissions = !sameOverwrites(want.overwrites.list, live.permission_overwrites);
    const save = () => {
      const after = channels.get(live.id)!;
      const overwrites = !sameOverwrites(before.permission_overwrites, after.permission_overwrites);
      if (Object.keys(fields).length === 0 && !overwrites) return;
      record({
        op: "updated",
        kind,
        id: live.id,
        name: c.name,
        channelType: after.type,
        fields,
        ...(overwrites ? { overwrites: { before: before.permission_overwrites, after: after.permission_overwrites } } : {}),
      });
    };
    let refused: Refused[] = [];
    const whole = here().administrator;
    try {
      // Who can get in comes before what it is called.
      if (permissions && !whole) notes.push(...(await setPermissions(live, want.overwrites.list)));
      else if (permissions) body.permission_overwrites = want.overwrites.list;
      if (Object.keys(body).length > 0) {
        const { answer, refused: no } = await patchBody(Routes.channel(live.id), body, "channel");
        refused = no;
        if (answer) {
          const after = channelOf(answer);
          channels.set(live.id, after);
          for (const f of Object.keys(body)) {
            if (f === "permission_overwrites" || no.some((r) => r.field === f)) continue;
            fields[f] = { before: before[f as keyof CopiedChannel] ?? null, after: after[f as keyof CopiedChannel] ?? null };
          }
        }
      }
    } catch (err) {
      notes.push(...stuckWarning(stuckFrom(err)));
      save();
      // Its permissions went back and the rest did not: that is not nothing.
      if (sameOverwrites(before.permission_overwrites, channels.get(live.id)!.permission_overwrites) || endsRun(err)) throw err;
      return { partly: `Some of it went back. ${whyFailed(err, "The rest was not tried.")}`, notes };
    }
    save();
    return { ...partly(refused, Object.keys(body).length), notes };
  }

  async function orderChannels(): Promise<Done> {
    // From what Discord answered along the way: a channel made or moved
    // shifts no other one's position (checked live 2026-12-23), and the
    // channel list may be read only ten times a minute.
    const list = [...channels.values()].sort(bySeenOrder);
    const there = new Map([...channelIds].filter(([, live]) => channels.has(live)));
    const body: Array<{ id: string; position: number }> = [];
    for (const group of channelOrder(copy, { ...input.now, channels: list }, there, leftAlone)) {
      // The places the group has now, handed out in the new order. A place
      // held by a channel the bot cannot see stays that channel's.
      const places = group.wanted.map((id) => channels.get(id)!.position).sort((x, y) => x - y);
      let last = -1;
      for (const [i, id] of group.wanted.entries()) {
        last = Math.max(places[i]!, last + 1);
        if (channels.get(id)!.position !== last) body.push({ id, position: last });
      }
    }
    if (body.length === 0) return {};
    await rest.patch(Routes.guildChannels(guildId), { body, reason });
    const moved: RecordEntry[] = [];
    for (const { id, position } of body) {
      const c = channels.get(id)!;
      if (!madeHere.has(id)) {
        moved.push({ op: "updated", kind: c.type === CATEGORY ? "category" : "channel", id, name: c.name, channelType: c.type, fields: { position: { before: c.position, after: position } } });
      }
      c.position = position;
    }
    if (moved.length > 0) record(...moved);
    return {};
  }

  // `whole` for fields that only work together.
  async function changeGuild(body: Body, whole = false): Promise<Done> {
    const before = { ...guild, ...(await savedImageBefore("server", guildId, guildId, Object.keys(body), guild)) } as Raw;
    const { answer, refused } = whole ? { answer: (await rest.patch(Routes.guild(guildId), { body, reason })) as Raw, refused: [] } : await patchBody(Routes.guild(guildId), body, "server");
    if (answer) {
      guild = answer;
      record({
        op: "updated",
        kind: "server",
        id: guildId,
        name: String(answer.name ?? copy.name),
        fields: Object.fromEntries(
          // Turning Community off takes its channels out of the settings too.
          [...new Set([...Object.keys(body), ...("features" in body ? COMMUNITY_SETS.filter((f) => canonical(before[f] ?? null) !== canonical(answer[f] ?? null)) : [])])]
            .filter((f) => !refused.some((r) => r.field === f))
            .map((f) => [f, { before: before[f] ?? null, after: answer[f] ?? null }])
        ),
      });
      for (const f of IMAGE_SETTINGS) {
        const sha = copy.images[f];
        if (f in body && typeof answer[f] === "string" && sha) input.noteFile(fileKey.image(f, answer[f] as string), sha);
      }
    }
    return partly(refused, Object.keys(body).length);
  }

  async function setCommunity(on: boolean): Promise<Done> {
    const features = ((guild.features as string[] | undefined) ?? []).filter((f) => f !== COMMUNITY);
    if (!on) {
      const done = await changeGuild({ features });
      // Discord turns onboarding off with it.
      const was = documents.onboarding;
      const is = was?.enabled ? await readDocument(rest, guildId, "onboarding", features) : undefined;
      if (was && is && !sameOnboarding(was, is)) {
        documents = { ...documents, onboarding: is };
        record({ op: "updated", kind: "onboarding", id: guildId, name: "onboarding", fields: { document: { before: was, after: is } } });
      }
      return done;
    }
    const then = copy.settings;
    const [rules, updates] = [then.rules_channel_id, then.public_updates_channel_id].map((id) => (id ? ids.channel(id) : undefined));
    if (!rules || !updates) return { failed: "Its rules channel or updates channel could not be made again, and Discord needs both." };
    const body = { features: [...features, COMMUNITY], rules_channel_id: rules, public_updates_channel_id: updates };
    // Discord wants a verification level and the media filter for everyone.
    // Beyond that they stay as they are, unless putting them back is a step
    // of its own, further on: then it is done here, once.
    const later = new Set(input.steps.find((x) => x.key === "settings")?.fields);
    const level = Number((later.has("verification_level") ? then.verification_level : guild.verification_level) ?? 0);
    const needs: Body = {
      verification_level: Math.max(1, level),
      explicit_content_filter: 2,
      ...(later.has("default_message_notifications") ? { default_message_notifications: then.default_message_notifications } : {}),
    };
    try {
      return await changeGuild({ ...body, ...needs }, true);
    } catch (err) {
      if (!(err instanceof DiscordAPIError) || err.status !== 400) throw err;
      return changeGuild({ ...body, ...needs, default_message_notifications: 1 }, true);
    }
  }

  async function changeSettings(s: Step): Promise<Done> {
    const then = copy.settings;
    const body: Body = {};
    const notes: string[] = [];
    for (const f of s.fields!) {
      if ((IMAGE_SETTINGS as readonly string[]).includes(f)) {
        const field = f as ImageSetting;
        if (then[field] === null) body[f] = null;
        else {
          const file = input.file(copy.images[field]);
          if (file) body[f] = file.uri;
          else notes.push(`The earlier ${f} could not be read from the backup.`);
        }
      } else if (f.endsWith("_channel_id")) {
        const was = then[f as keyof CopiedSettings] as string | null;
        const live = was === null ? null : ids.channel(was);
        if (live !== undefined) body[f] = live;
        else notes.push(`The ${settingWord(f)} is not set: its channel was not made again.`);
      } else body[f] = then[f as keyof CopiedSettings];
    }
    // Turning Community on has set some of them already.
    for (const f of Object.keys(body)) if (canonical(body[f] || null) === canonical(guild[f] || null)) delete body[f];
    if (Object.keys(body).length === 0) return notes.length > 0 ? { failed: notes.join(" ") } : {};
    const done = await changeGuild(body);
    return { ...done, notes: [...(done.notes ?? []), ...notes] };
  }

  async function changeDocument(kind: DocumentKind): Promise<Done> {
    const live = documents[kind] as Documents[typeof kind];
    const notes: string[] = [];
    let doc: Documents[typeof kind];
    if (kind === "onboarding") {
      const base = BigInt(roles.find((r) => r.id === guildId)?.permissions ?? 0);
      const want = wantedOnboarding(copy.onboarding!, ids, (id) => channels.has(id) && seenByAll(guildId, base, channels.get(id)!.permission_overwrites));
      doc = want.doc;
      notes.push(...want.notes);
    } else if (kind === "welcome_screen") {
      const want = wantedWelcome(copy.welcome_screen!, ids);
      doc = want.doc;
      notes.push(...want.notes);
    } else if (kind === "widget") {
      const at = copy.widget!.channel_id;
      doc = { enabled: copy.widget!.enabled, channel_id: at ? (ids.channel(at) ?? (listed.channel(at) ? null : (input.now.widget!.channel_id ?? null))) : null };
    } else doc = copy.rules_screening!;
    let after: Documents[typeof kind];
    let left: string | undefined;
    try {
      after = await writeDocument(rest, guildId, kind, doc, live, reason);
    } catch (err) {
      // Discord turns onboarding on only for a server that meets its rules
      // (enough channels everyone can see and post in). The questions are
      // still worth having back.
      if (kind !== "onboarding" || !(err instanceof DiscordAPIError) || err.status !== 400 || !(doc as Documents["onboarding"]).enabled) throw err;
      after = await writeDocument(rest, guildId, kind, { ...(doc as Documents["onboarding"]), enabled: false }, live as Documents["onboarding"], reason);
      left = `The questions are back, but onboarding stays off: ${err.message}`;
    }
    documents = { ...documents, [kind]: after };
    record({ op: "updated", kind, id: guildId, name: kind, fields: { document: { before: live, after } } });
    // Trying that again changes nothing until the server is another one.
    return { notes: [...notes, ...(left ? [left] : [])] };
  }

  async function putAutomod(s: Step): Promise<Done> {
    const rule = copy.automod!.find((r) => r.id === s.copyId)!;
    const live = s.liveId ? input.now.automod!.find((r) => r.id === s.liveId) : undefined;
    const want = wantedAutomod(rule, ids);
    if (want.rule.actions.length === 0) return { failed: "The only thing it did was send alerts to a channel that is gone." };
    const notes = [...want.notes];
    // Discord may not take a channel the bot cannot see for the alerts. The
    // rule is worth having without them.
    const unseen = new Set([...input.hidden.values()]);
    const quiet = want.rule.actions.filter((a) => !unseen.has(String(a.metadata?.channel_id ?? "")));
    const send = async (put: (rule: typeof want.rule) => Promise<unknown>): Promise<Raw> => {
      try {
        return (await put(want.rule)) as Raw;
      } catch (err) {
        if (!(err instanceof DiscordAPIError) || err.status >= 500 || quiet.length === 0 || quiet.length === want.rule.actions.length) throw err;
        const answer = (await put({ ...want.rule, actions: quiet })) as Raw;
        notes.push("Its alerts are left out: they went to a channel the bot cannot see.");
        return answer;
      }
    };
    if (!live) {
      const made = automodOf(await send((r) => rest.post(Routes.guildAutoModerationRules(guildId), { body: automodBody(r, true), reason })));
      madeAgain(undefined, rule.id, { op: "created", kind: "automod", id: made.id, name: rule.name });
      lists.automod.push(made as unknown as Raw);
      return { id: made.id, notes };
    }
    const after = automodOf(await send((r) => rest.patch(Routes.guildAutoModerationRule(guildId, live.id), { body: automodBody(r, false), reason })));
    if (live.id !== rule.id) input.onId(rule.id, live.id);
    Object.assign(lists.automod.find((x) => x.id === live.id) ?? {}, after);
    record({
      op: "updated",
      kind: "automod",
      id: live.id,
      name: rule.name,
      fields: Object.fromEntries(AUTOMOD_FIELDS.map((f) => [f, { before: live[f], after: after[f] }])),
    });
    return { notes };
  }

  async function giveRoles(s: Step): Promise<Done> {
    const notes: string[] = [];
    let given = 0;
    for (const copyId of s.roles!) {
      const role = ids.role(copyId);
      const name = copy.roles.find((r) => r.id === copyId)!.name;
      if (!role) {
        notes.push(`${quoted(name)} was not made again, so it could not be given back.`);
        continue;
      }
      try {
        await rest.put(Routes.guildMemberRole(guildId, s.liveId!, role), { reason });
      } catch (err) {
        if ((err as { code?: number }).code === 10007) return { notes: ["They have left the server."] };
        throw err;
      }
      given += 1;
      record({ op: "member_role", change: "added", member: s.liveId!, memberName: s.label.replace(/^"|"$/g, ""), role, name });
    }
    return given === 0 ? { failed: notes.join(" ") } : { notes, ...(notes.length > 0 ? { partly: notes.join(" ") } : {}) };
  }

  async function banAgain(s: Step): Promise<Done> {
    const was = copy.bans!.find((b) => b.id === s.liveId)!;
    await rest.put(Routes.guildBan(guildId, was.id), { body: { delete_message_seconds: 0 }, reason: was.reason?.slice(0, 400) || reason });
    record({ op: "banned", member: was.id, name: s.label.replace(/^"|"$/g, "") });
    return {};
  }

  let holders: Map<string, string[]> | null | undefined;
  // Who has a role about to be deleted, so undo can give it back.
  async function holdersOf(roleId: string): Promise<string[] | null> {
    if (holders === undefined) {
      const members = input.now.member_roles ?? (await membersOf(rest, guildId));
      holders = members ? new Map() : null;
      for (const [m, list] of Object.entries(members ?? {})) for (const r of list) holders!.set(r, [...(holders!.get(r) ?? []), m]);
    }
    return holders === null ? null : (holders.get(roleId) ?? []);
  }

  async function remove(s: Step): Promise<Done> {
    const id = s.liveId!;
    const gone = async (route: `/${string}`) => {
      try {
        await rest.delete(route, { reason });
        return true;
      } catch (err) {
        if ((err as { status?: number }).status === 404) return false;
        throw err;
      }
    };
    if (s.part === "channels") {
      const c = channels.get(id)!;
      const g = guild as Record<string, string | null | undefined>;
      const pointsAt = ["system_channel_id", "afk_channel_id", "rules_channel_id", "public_updates_channel_id", "safety_alerts_channel_id"].filter((f) => g[f] === id);
      const children = [...channels.values()].filter((x) => x.parent_id === id).map((x) => x.id);
      if (await gone(Routes.channel(id))) {
        record({
          op: "deleted",
          kind: c.type === CATEGORY ? "category" : "channel",
          id,
          name: c.name,
          snapshot: { ...c },
          ...(c.type === CATEGORY ? { children } : { notes: ["Its messages, threads, pins, invites, and webhooks cannot be brought back."] }),
          settings: pointsAt,
        });
      }
      channels.delete(id);
      guild = { ...guild, ...Object.fromEntries(pointsAt.map((x) => [x, null])) };
      for (const child of children) channels.get(child)!.parent_id = null;
      return {};
    }
    const lost = (file: unknown): Done => (file === null ? { notes: ["Its picture or sound could not be saved, so undo_change cannot bring it back."] } : {});
    if (s.part === "roles") {
      const snapshot = roles.find((r) => r.id === id)!;
      const members = await holdersOf(id);
      const said =
        members === null
          ? ["Who had it could not be read, so undo cannot give it back to them."]
          : members.length > MOST_GIVEN_BACK
            ? [`${members.length} members had it; undo gives it back to the first ${MOST_GIVEN_BACK}.`]
            : [];
      const overwrites = [...channels.values()].flatMap((c) => c.permission_overwrites.filter((o) => o.id === id).map((o) => ({ channel_id: c.id, allow: o.allow, deny: o.deny })));
      if (await gone(Routes.guildRole(guildId, id))) {
        record({
          op: "deleted",
          kind: "role",
          id,
          name: snapshot.name ?? id,
          snapshot: snapshot as unknown as Raw,
          members: members === null ? null : members.slice(0, MOST_GIVEN_BACK),
          memberCount: members?.length ?? null,
          below: rolesBelow(roles, id, guildId),
          overwrites,
          ...(said.length > 0 ? { notes: said } : {}),
        });
      }
      roles = roles.filter((r) => r.id !== id);
      for (const c of channels.values()) c.permission_overwrites = c.permission_overwrites.filter((o) => o.id !== id);
      return { notes: said };
    }
    if (s.part === "automod") {
      const rule = input.now.automod!.find((r) => r.id === id)!;
      if (await gone(Routes.guildAutoModerationRule(guildId, id))) record({ op: "deleted", kind: "automod", id, name: rule.name, snapshot: { ...rule } });
      return {};
    }
    if (s.part === "emojis") {
      const e = input.now.emojis!.find((x) => x.id === id)!;
      const image = (await captureEmoji(id, e.animated)) ?? null;
      if (await gone(Routes.guildEmoji(guildId, id))) record({ op: "deleted", kind: "emoji", id, name: e.name, animated: e.animated, roles: e.roles, image });
      return lost(image);
    }
    if (s.part === "stickers") {
      const x = input.now.stickers!.find((y) => y.id === id)!;
      const file = (await captureSticker(id, x.format_type)) ?? null;
      if (await gone(Routes.guildSticker(guildId, id))) record({ op: "deleted", kind: "sticker", id, name: x.name, description: x.description, tags: x.tags, file });
      return lost(file);
    }
    const x = input.now.sounds!.find((y) => y.id === id)!;
    const file = (await captureSound(id)) ?? null;
    if (await gone(Routes.guildSoundboardSound(guildId, id))) {
      record({ op: "deleted", kind: "sound", id, name: x.name, volume: x.volume, emojiId: x.emoji_id, emojiName: x.emoji_name, file });
    }
    return lost(file);
  }

  // Sends a change in one request. When Discord refuses it for one of its
  // values, or holds a channel's name back, the rest still goes: a setting
  // the server cannot have now must not keep a channel open to everyone.
  async function patchBody(route: `/${string}`, body: Body, of: string): Promise<{ answer?: Raw; refused: Refused[] }> {
    const send = (b: Body) => rest.patch(route, { body: b, reason }) as Promise<Raw>;
    const fieldsOf = Object.keys(body);
    try {
      return { answer: await send(body), refused: [] };
    } catch (err) {
      const slow = fieldsOf.filter((f) => f === "name" || f === "topic");
      const held = describeRateLimit(err, "The rest went through.");
      if (held && of === "channel" && slow.length > 0 && slow.length < fieldsOf.length) {
        const rest_ = Object.fromEntries(Object.entries(body).filter(([f]) => !(slow as string[]).includes(f)));
        const { answer, refused } = await patchBody(route, rest_, of);
        return { answer, refused: [...refused, ...slow.map((field) => ({ field, why: held }))] };
      }
      if (!(err instanceof DiscordAPIError) || err.status !== 400 || fieldsOf.length < 2) throw err;
      let answer: Raw | undefined;
      const refused: Refused[] = [];
      for (const field of fieldsOf) {
        try {
          answer = await send({ [field]: body[field] });
        } catch (one) {
          // What went through before this has to be recorded, so from there
          // on nothing is thrown.
          if (!answer && (!(one instanceof DiscordAPIError) || one.status !== 400) && !(one instanceof RateLimitError)) throw one;
          refused.push({ field, why: onboardingRefusal(one) ?? (one instanceof DiscordAPIError && one.status === 400 ? one.message : whyFailed(one, "")) });
        }
      }
      if (refused.length === fieldsOf.length) throw err;
      return { ...(answer ? { answer } : {}), refused };
    }
  }

  function needFile(sha: string | undefined) {
    const file = input.file(sha);
    if (!file) throw new MissingFile();
    return file;
  }

  const carryOut = (s: Step): Promise<Done> => {
    if (s.do === "remove") return remove(s);
    if (s.do === "give") return giveRoles(s);
    if (s.do === "ban") return banAgain(s);
    if (s.part === "roles") return s.do === "create" ? makeRole(s) : s.do === "order" ? orderRoles() : changeRole(s);
    if (s.part === "channels") return s.do === "create" ? makeChannel(s) : s.do === "order" ? orderChannels() : changeChannel(s);
    if (s.part === "emojis" && s.do === "create") return makeEmoji(s);
    if (s.part === "stickers" && s.do === "create") return makeSticker(s);
    if (s.part === "sounds" && s.do === "create") return makeSound(s);
    if (s.part === "emojis" || s.part === "stickers" || s.part === "sounds") return changeExpression(s);
    if (s.part === "automod") return putAutomod(s);
    if (isDocument(s.part)) return changeDocument(s.part);
    if (s.key === "settings:community") return setCommunity(copy.settings.community);
    return changeSettings(s);
  };

  // --- the run ---

  let stopped: RunOutcome["stopped"];
  const blocked = new Map<string, string>();
  const inARow = new Map<string, { why: string; n: number }>();
  let trouble = 0;
  for (const [i, step] of input.steps.entries()) {
    if (!stopped && input.until !== undefined && clock() > input.until) {
      stopped = { why: "it was taking longer than an app waits for one answer", kind: "time" };
    }
    const kind = `${step.part}:${step.do}`;
    if (stopped || blocked.has(kind)) {
      results.push({ step, status: "not_tried", notes: blocked.has(kind) ? [blocked.get(kind)!] : [] });
      continue;
    }
    const sofar = entries.length;
    try {
      const done = await carryOut(step);
      results.push({
        step,
        status: done.failed ? "failed" : done.partly ? "partly" : "done",
        notes: [...(done.failed ? [done.failed] : []), ...(done.partly ? [done.partly] : []), ...(done.notes ?? []).filter((n) => n !== done.partly)],
        ...(done.id ? { id: done.id } : {}),
      });
      inARow.delete(kind);
      trouble = 0;
    } catch (err) {
      const some = entries.length > sofar;
      const why = whyFailed(err, some ? "" : undefined);
      results.push({ step, status: some ? "partly" : "failed", notes: [some ? `Some of it was done. ${why}` : why] });
      if (isTokenRejected(err) || isNetworkError(err)) stopped = { why, kind: "trouble" };
      else if (isTimeout(err) || isDiscordServerError(err)) {
        trouble += 1;
        if (trouble >= SAME_IN_A_ROW) stopped = { why, kind: "trouble" };
      } else if (err instanceof RateLimitError) {
        // Most of Discord's limits on a channel are that channel's own: the
        // next one may be open to everyone and must not wait for it.
        if (!err.route.startsWith("/channels/:id")) blocked.set(kind, why);
      }
      else {
        const same = inARow.get(kind);
        const n = same?.why === why ? same.n + 1 : 1;
        inARow.set(kind, { why, n });
        const most = err instanceof DiscordAPIError && FULL.has(Number(err.code)) ? 1 : ONE_BY_ONE.has(step.part) ? SAME_ONE_BY_ONE : SAME_IN_A_ROW;
        if (n >= most) blocked.set(kind, `Not tried: the ${n === 1 ? "one" : n} before it ${n === 1 ? "was" : "were"} refused the same way (${why})`);
      }
    }
    input.onStep?.(i + 1, input.steps.length);
  }
  if (!stopped && blocked.size > 0 && results.some((r) => r.status === "not_tried")) {
    stopped = { why: [...blocked.values()][0]!, kind: "limit" };
  }
  const left = {
    ...input.now,
    settings: settingsOf(guild),
    roles: [...shapes.values()].filter((r) => roles.some((x) => x.id === r.id)),
    channels: [...channels.values()],
    ...lists,
    ...documents,
  } as unknown as ServerCopy;
  return { results, entries, ...(stopped ? { stopped } : {}), left };
}

// What Discord sets by itself when Community goes on or off.
const COMMUNITY_SETS = ["rules_channel_id", "public_updates_channel_id", "safety_alerts_channel_id", "verification_level", "explicit_content_filter", "default_message_notifications"];
// Undo gives a role back to at most this many people.
const MOST_GIVEN_BACK = 1000;

// Trouble the next step would only meet again.
const endsRun = (err: unknown): boolean => isTokenRejected(err) || isNetworkError(err) || isTimeout(err) || isDiscordServerError(err);

interface Done {
  id?: string;
  notes?: string[];
  // Done but for something, said.
  partly?: string;
  // Not done, for a reason known here.
  failed?: string;
}

interface Refused {
  field: string;
  why: string;
}

class MissingFile extends Error {
  constructor() {
    super("Its saved file is missing from the backup.");
  }
}

function partly(refused: readonly Refused[], of: number): Done {
  if (refused.length === 0) return {};
  const said = refused.map((r) => `${plainText(r.field.replace(/_/g, " "))}: ${r.why}`).join(" ");
  return of === refused.length ? { failed: said } : { partly: `All but this went back. ${said}` };
}

function whyFailed(err: unknown, sofar?: string): string {
  const held = describeRateLimit(err, sofar);
  if (held) return held;
  const onboarding = onboardingRefusal(err);
  if (onboarding) return onboarding;
  if (err instanceof DiscordAPIError) {
    if (err.status === 403) return `Discord refused (403, code ${err.code}): the bot is missing a permission for this, or it is above the bot's role.`;
    return `Discord refused (${err.status}): ${err.message.split("\n").slice(0, 3).join(" ")}`;
  }
  if (isTimeout(err)) return "Discord did not answer in time, so whether this was done is not known.";
  if (isNetworkError(err)) return "The connection to Discord was lost, so whether this was done is not known.";
  return err instanceof Error ? err.message.split("\n")[0]!.slice(0, 300) : String(err);
}

// Every member's roles, or undefined when the bot may not list them.
async function membersOf(rest: REST, guildId: string): Promise<Record<string, string[]> | undefined> {
  const out: Record<string, string[]> = {};
  let after = "0";
  try {
    for (let page = 0; page < 100; page += 1) {
      const list = (await rest.get(Routes.guildMembers(guildId), { query: new URLSearchParams({ limit: "1000", after }) })) as Array<{ roles: string[]; user?: { id: string } }>;
      for (const m of list) if (m.user) out[m.user.id] = m.roles;
      if (list.length < 1000) return out;
      after = list[list.length - 1]!.user?.id ?? after;
    }
    return out;
  } catch {
    return undefined;
  }
}

// Which parts a step list touches, for a sentence.
export function partsOf(steps: readonly Step[]): Part[] {
  return [...new Set(steps.map((s) => s.part))];
}
