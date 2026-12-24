import type { REST } from "@discordjs/rest";
import { Routes } from "discord-api-types/v10";
import type { GuildChannelLite } from "../discord/guildData.js";

// Creates a channel with exactly the permission settings in the body.
//
// A channel created in a category without any gets the category's, and
// Discord takes an empty list for none (checked live 2026-12-23): a channel
// open to everyone, made in a private category, would come out private. So
// when none are wanted and some came, they are taken off again. `kept` says
// that Discord did not let the bot do that.
export async function makeChannel(
  rest: REST,
  guildId: string,
  body: Record<string, unknown>,
  reason: string
): Promise<{ channel: GuildChannelLite; kept: boolean }> {
  const channel = (await rest.post(Routes.guildChannels(guildId), { body, reason })) as GuildChannelLite;
  const wanted = body.permission_overwrites as unknown[] | undefined;
  if (wanted === undefined || wanted.length > 0 || !channel.permission_overwrites?.length) return { channel, kept: false };
  try {
    const open = (await rest.patch(Routes.channel(channel.id), { body: { permission_overwrites: [] }, reason })) as GuildChannelLite | undefined;
    return { channel: { ...channel, ...(open ?? {}), permission_overwrites: open?.permission_overwrites ?? [] }, kept: false };
  } catch {
    return { channel, kept: true };
  }
}

export const KEPT_ITS_CATEGORYS =
  "It has its category's permissions: Discord did not let the bot take them off, so it may be hidden from people who could see it.";
