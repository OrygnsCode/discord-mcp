import { plainText, quoted } from "../discord/names.js";
import { z } from "zod";
import { Routes, ApplicationCommandOptionType } from "discord-api-types/v10";
import type {
  APIApplicationCommand,
  APIApplicationCommandOption,
  RESTGetCurrentApplicationResult,
} from "discord-api-types/v10";
import type { REST } from "@discordjs/rest";
import type { McpServer } from "@modelcontextprotocol/server";
import type { ServerConfig } from "../config.js";
import { gateDestructive } from "../safety.js";
import { ok, fail } from "../envelope.js";
import { settingSource } from "../settings.js";
import { enter, enterBot, guarded, botParam, ToolProblem, confirmTokenParam, dryRunParam } from "./common.js";

// Here, unlike every other tool, leaving the server out does not mean the
// default server: it means a global command.
const commandGuildParam = z
  .string()
  .optional()
  .describe(
    "Server name or ID, for that server's own commands (they appear at once). Leave it out for a global command, " +
      "which shows in every server the bot is in and can take up to an hour to appear."
  );

// Slash commands belong to the Discord application, not to a server, so these
// tools authorise on owning the application rather than on a guild permission.
// A command registered without a guild is global: it appears everywhere the
// app is installed but can take up to an hour to propagate, and global
// registrations are rate limited per day. A command registered to a guild
// appears there immediately, which is what you want while iterating.
//
// Subcommands and subcommand groups are out of scope here. They need a nested
// option tree that is awkward to express as a flat tool argument, and a server
// builder rarely needs them. Everything else Discord supports is covered.

const OPTION_TYPES = {
  string: ApplicationCommandOptionType.String,
  integer: ApplicationCommandOptionType.Integer,
  number: ApplicationCommandOptionType.Number,
  boolean: ApplicationCommandOptionType.Boolean,
  user: ApplicationCommandOptionType.User,
  channel: ApplicationCommandOptionType.Channel,
  role: ApplicationCommandOptionType.Role,
  mentionable: ApplicationCommandOptionType.Mentionable,
  attachment: ApplicationCommandOptionType.Attachment,
} as const;

const TYPE_LABELS: Record<number, string> = Object.fromEntries(
  Object.entries(OPTION_TYPES).map(([label, value]) => [value, label])
);

const optionSchema = z.object({
  name: z.string().describe("Option name, lowercase, no spaces."),
  description: z.string().describe("What the option is for."),
  type: z
    .enum(Object.keys(OPTION_TYPES) as [string, ...string[]])
    .default("string")
    .describe("Value type. Defaults to string."),
  required: z.boolean().optional().describe("Whether the user must supply it."),
  choices: z
    .array(z.object({ name: z.string(), value: z.union([z.string(), z.number()]) }))
    .optional()
    .describe("Fixed set of allowed values, for string, integer, and number options."),
});

function toApiOptions(
  options: z.infer<typeof optionSchema>[] | undefined
): APIApplicationCommandOption[] | undefined {
  if (!options?.length) return undefined;
  // Discord requires every required option to come before the optional ones.
  const ordered = [...options].sort(
    (a, b) => Number(Boolean(b.required)) - Number(Boolean(a.required))
  );
  return ordered.map((o) => ({
    name: o.name,
    description: o.description,
    type: OPTION_TYPES[o.type as keyof typeof OPTION_TYPES],
    required: o.required ?? false,
    ...(o.choices?.length ? { choices: o.choices } : {}),
  })) as APIApplicationCommandOption[];
}

function digest(cmd: APIApplicationCommand) {
  return {
    id: cmd.id,
    name: cmd.name,
    description: cmd.description,
    scope: cmd.guild_id ? "guild" : "global",
    guild_id: cmd.guild_id,
    options: (cmd.options ?? []).map((o) => ({
      name: o.name,
      type: TYPE_LABELS[o.type] ?? String(o.type),
      required: Boolean((o as { required?: boolean }).required),
    })),
  };
}

async function applicationId(rest: REST): Promise<string> {
  const app = (await rest.get(
    Routes.currentApplication()
  )) as RESTGetCurrentApplicationResult;
  return app.id;
}

// Where a command lives. Passing a guild routes through the normal guild
// resolution, so the bot that is actually in that server does the work.
async function scope(
  config: ServerConfig,
  guild: string | undefined,
  bot: string | undefined,
  changes = false
): Promise<{ rest: REST; guildId?: string; where: string }> {
  if (guild) {
    const entered = await enter(config, guild, bot);
    return { rest: entered.rest, guildId: entered.guildId, where: entered.guildName };
  }
  // A global command shows up in every server the bot is in, so an install
  // kept to some servers does not change one.
  if (changes && config.allowedServers) {
    throw new ToolProblem(
      fail(
        `A global command would show up in every server the bot is in, and this install may act only in the servers in ` +
          `${settingSource("ALLOWED_SERVERS")}. Pass guild to change a command in one of them. Nothing was done.`
      )
    );
  }
  const { rest } = enterBot(config, bot);
  return { rest, where: "globally" };
}

function commandsRoute(appId: string, guildId?: string) {
  return guildId
    ? Routes.applicationGuildCommands(appId, guildId)
    : Routes.applicationCommands(appId);
}

function commandRoute(appId: string, commandId: string, guildId?: string) {
  return guildId
    ? Routes.applicationGuildCommand(appId, guildId, commandId)
    : Routes.applicationCommand(appId, commandId);
}

async function resolveCommand(
  rest: REST,
  appId: string,
  guildId: string | undefined,
  wanted: string
): Promise<APIApplicationCommand> {
  const all = (await rest.get(commandsRoute(appId, guildId))) as APIApplicationCommand[];
  const needle = wanted.trim().toLowerCase().replace(/^\//, "");
  const found =
    all.find((c) => c.id === wanted) ??
    all.find((c) => c.name.toLowerCase() === needle);
  if (!found) {
    const names = all.map((c) => `/${plainText(c.name)}`).join(", ") || "none";
    throw new ToolProblem(
      fail(
        `No ${guildId ? "guild" : "global"} command matches "${wanted}". ` +
          `Registered: ${names}.`
      )
    );
  }
  return found;
}

export function registerAppCommandTools(server: McpServer, config: ServerConfig) {
  server.registerTool(
    "list_app_commands",
    {
      title: "List app commands",
      description:
        "The slash commands this bot's application has registered. Omit " +
        "guild for the global set, or pass a guild for that server's set. " +
        "Guild commands and global commands are separate lists; a name can " +
        "exist in both.",
      inputSchema: { guild: commandGuildParam, bot: botParam },
      annotations: { readOnlyHint: true },
    },
    guarded(async ({ guild, bot }) => {
      const { rest, guildId, where } = await scope(config, guild, bot);
      const appId = await applicationId(rest);
      const all = (await rest.get(
        commandsRoute(appId, guildId)
      )) as APIApplicationCommand[];
      return ok(
        all.length
          ? `${all.length} command${all.length === 1 ? "" : "s"} registered ` +
              `${guildId ? `in ${quoted(where)}` : "globally"}.`
          : `No commands registered ${guildId ? `in ${quoted(where)}` : "globally"}.`,
        { scope: guildId ? "guild" : "global", commands: all.map(digest) }
      );
    })
  );

  server.registerTool(
    "register_app_command",
    {
      title: "Register app command",
      description:
        "Register a slash command, or update it in place if the name is " +
        "already taken. Pass a guild while iterating: guild commands appear " +
        "immediately, while global commands can take up to an hour to show " +
        "up everywhere and are rate limited per day. Subcommands and " +
        "subcommand groups are not supported here.",
      inputSchema: {
        name: z
          .string()
          .describe("Command name without the slash, lowercase, no spaces."),
        description: z.string().describe("Shown to users in the command picker."),
        options: z.array(optionSchema).optional().describe("Arguments the command takes."),
        guild: commandGuildParam,
        bot: botParam,
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    guarded(async ({ name, description, options, guild, bot }) => {
      const { rest, guildId, where } = await scope(config, guild, bot, true);
      const appId = await applicationId(rest);
      const clean = name.trim().replace(/^\//, "").toLowerCase();
      const created = (await rest.post(commandsRoute(appId, guildId), {
        body: { name: clean, description, options: toApiOptions(options) },
      })) as APIApplicationCommand;
      return ok(
        `/${plainText(created.name)} is registered ${guildId ? `in ${quoted(where)}` : "globally"}.`,
        digest(created),
        guildId
          ? undefined
          : ["Global commands can take up to an hour to appear in every server."]
      );
    })
  );

  server.registerTool(
    "update_app_command",
    {
      title: "Update app command",
      description:
        "Change a registered command's description or options. Anything not " +
        "passed is left as it is. Replacing options replaces the whole list, " +
        "so send every option you want to keep.",
      inputSchema: {
        command: z.string().describe("Command name or ID."),
        description: z.string().optional().describe("New description."),
        options: z
          .array(optionSchema)
          .optional()
          .describe("Replacement option list, replacing the existing one entirely."),
        guild: commandGuildParam,
        bot: botParam,
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    guarded(async ({ command, description, options, guild, bot }) => {
      const { rest, guildId, where } = await scope(config, guild, bot, true);
      const appId = await applicationId(rest);
      const found = await resolveCommand(rest, appId, guildId, command);

      const body: Record<string, unknown> = {};
      if (description !== undefined) body.description = description;
      if (options !== undefined) body.options = toApiOptions(options) ?? [];
      if (Object.keys(body).length === 0) {
        return fail(
          "Nothing to change. Pass description, options, or both."
        );
      }

      const updated = (await rest.patch(commandRoute(appId, found.id, guildId), {
        body,
      })) as APIApplicationCommand;
      return ok(
        `/${plainText(updated.name)} updated ${guildId ? `in ${quoted(where)}` : "globally"}.`,
        digest(updated)
      );
    })
  );

  server.registerTool(
    "delete_app_command",
    {
      title: "Delete app command",
      description:
        "Unregister a slash command so it no longer appears for users. Safe " +
        "to call directly: the first call changes nothing and returns a " +
        "preview plus a confirm_token; repeating the call with the token " +
        "removes it.",
      inputSchema: {
        command: z.string().describe("Command name or ID."),
        guild: commandGuildParam,
        bot: botParam,
        dry_run: dryRunParam,
        confirm_token: confirmTokenParam,
      },
      annotations: { readOnlyHint: false, destructiveHint: true },
    },
    guarded(async ({ command, guild, bot, dry_run, confirm_token }) => {
      const { rest, guildId, where } = await scope(config, guild, bot, true);
      const appId = await applicationId(rest);
      const found = await resolveCommand(rest, appId, guildId, command);

      const gate = gateDestructive({
        tool: "delete_app_command",
        args: { command: found.id, guild: guildId ?? "global" },
        dryRun: dry_run,
        confirmToken: confirm_token,
        previewSummary:
          `Would unregister /${plainText(found.name)} ` +
          `${guildId ? `in ${quoted(where)}` : "globally"}; it stops appearing for ` +
          "users. Registering it again restores it.",
        previewDetails: digest(found),
        state: { name: found.name },
      });
      if (gate) return gate;

      await rest.delete(commandRoute(appId, found.id, guildId));
      return ok(
        `/${plainText(found.name)} is unregistered ${guildId ? `in ${quoted(where)}` : "globally"}.`,
        digest(found)
      );
    })
  );
}
