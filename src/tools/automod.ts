import { z } from "zod";
import {
  Routes,
  PermissionFlagsBits,
  AutoModerationRuleTriggerType,
  AutoModerationRuleEventType,
  AutoModerationActionType,
  AutoModerationRuleKeywordPresetType,
} from "discord-api-types/v10";
import type { APIAutoModerationRule } from "discord-api-types/v10";
import type { REST } from "@discordjs/rest";
import type { McpServer } from "@modelcontextprotocol/server";
import type { ServerConfig } from "../config.js";
import { resolveOne } from "../discord/resolve.js";
import { getRoles } from "../discord/guildData.js";
import { gateDestructive } from "../safety.js";
import { quoted } from "../discord/names.js";
import { CONFIRM_STEPS } from "./grantGate.js";
import { automodOf } from "../backup/read.js";
import { AUTOMOD_FIELDS } from "../backup/plan.js";
import { changeData, recordChange, undoNote } from "./changes.js";
import { ok, fail } from "../envelope.js";
import {
  enter,
  guarded,
  guildParam,
  resolveChannel,
  ToolProblem,
  TEXT_BEARING_TYPES,
  botPermissions,
  requirePermissions,
  confirmTokenParam,
  dryRunParam,
} from "./common.js";

// AutoMod: Discord's server-side automatic moderation rules. These run on
// Discord's infrastructure, so they keep working when this server is offline.

const P = PermissionFlagsBits;

const TRIGGER_LABELS: Record<number, string> = {
  [AutoModerationRuleTriggerType.Keyword]: "keyword",
  [AutoModerationRuleTriggerType.Spam]: "spam",
  [AutoModerationRuleTriggerType.KeywordPreset]: "keyword_preset",
  [AutoModerationRuleTriggerType.MentionSpam]: "mention_spam",
  [AutoModerationRuleTriggerType.MemberProfile]: "member_profile",
};

const ACTION_LABELS: Record<number, string> = {
  [AutoModerationActionType.BlockMessage]: "block",
  [AutoModerationActionType.SendAlertMessage]: "alert",
  [AutoModerationActionType.Timeout]: "timeout",
  [AutoModerationActionType.BlockMemberInteraction]: "block_member_interaction",
};

// Discord-maintained preset word lists for keyword_preset rules. Discord
// owns and updates the lists server-side, so no keyword list ever needs
// to be supplied (or generated) for these categories.
const PRESET_VALUES: Record<string, AutoModerationRuleKeywordPresetType> = {
  profanity: AutoModerationRuleKeywordPresetType.Profanity,
  sexual_content: AutoModerationRuleKeywordPresetType.SexualContent,
  slurs: AutoModerationRuleKeywordPresetType.Slurs,
};

const PRESET_LABELS: Record<number, string> = {
  [AutoModerationRuleKeywordPresetType.Profanity]: "profanity",
  [AutoModerationRuleKeywordPresetType.SexualContent]: "sexual_content",
  [AutoModerationRuleKeywordPresetType.Slurs]: "slurs",
};

function ruleDigest(rule: APIAutoModerationRule) {
  return {
    id: rule.id,
    name: rule.name,
    enabled: rule.enabled,
    trigger: TRIGGER_LABELS[rule.trigger_type] ?? `type ${rule.trigger_type}`,
    keywords: rule.trigger_metadata?.keyword_filter ?? [],
    regex_patterns: rule.trigger_metadata?.regex_patterns ?? [],
    presets: (rule.trigger_metadata?.presets ?? []).map(
      (p) => PRESET_LABELS[p] ?? `type ${p}`
    ),
    allow_list: rule.trigger_metadata?.allow_list ?? [],
    mention_limit: rule.trigger_metadata?.mention_total_limit ?? null,
    actions: rule.actions.map((a) => ACTION_LABELS[a.type] ?? `type ${a.type}`),
    exempt_roles: rule.exempt_roles ?? [],
    exempt_channels: rule.exempt_channels ?? [],
  };
}

const asRaw = (rule: APIAutoModerationRule) => rule as unknown as Record<string, unknown>;

async function fetchRules(
  rest: REST,
  guildId: string
): Promise<APIAutoModerationRule[]> {
  return (await rest.get(
    Routes.guildAutoModerationRules(guildId)
  )) as APIAutoModerationRule[];
}

async function resolveRule(
  rest: REST,
  guildId: string,
  query: string
): Promise<APIAutoModerationRule> {
  const rules = await fetchRules(rest, guildId);
  const resolution = resolveOne(
    query,
    rules.map((r) => ({ id: r.id, name: r.name, type: "automod rule" }))
  );
  if ("match" in resolution) {
    const rule = rules.find((r) => r.id === resolution.match.id);
    if (rule) return rule;
  }
  const candidates = "candidates" in resolution ? resolution.candidates : [];
  throw new ToolProblem(
    candidates.length === 0
      ? fail(`No AutoMod rule matching "${query}".`)
      : fail(`Multiple rules match "${query}". Pick one by ID.`, { candidates })
  );
}

export function registerAutomodTools(
  server: McpServer,
  config: ServerConfig
): void {
  server.registerTool(
    "list_automod_rules",
    {
      title: "List AutoMod rules",
      description:
        "The server's AutoMod rules: what each one looks for, what it does about " +
        "it, and whether it is on. Needs Manage Server.",
      inputSchema: { guild: guildParam },
      annotations: { readOnlyHint: true },
    },
    guarded(async ({ guild }) => {
      const { rest, guildId } = await enter(config, guild);
      const perms = await botPermissions(rest, guildId);
      requirePermissions(perms, [[P.ManageGuild, "Manage Server"]], "in this server");

      const rules = await fetchRules(rest, guildId);
      return ok(`${rules.length} AutoMod rule(s).`, {
        rules: rules.map(ruleDigest),
      });
    })
  );

  server.registerTool(
    "create_automod_rule",
    {
      title: "Create AutoMod rule",
      description:
        "Create a server-side moderation rule that runs on Discord's own " +
        "infrastructure: Discord-maintained preset word lists (slurs, profanity, " +
        "sexual content), custom keyword filters (with optional regex), spam " +
        "detection, mention-flood limits, or member_profile checks on usernames, " +
        "nicknames, and bios (Community servers only). For slurs, trigger " +
        "keyword_preset with the slurs preset uses a word list Discord maintains, " +
        "so none needs to be written. Actions: block the message, alert a " +
        "channel, and/or time the sender out (timeout is not available on spam, " +
        "keyword_preset, or member_profile rules). On member_profile rules block " +
        "quarantines the member until they fix their profile.",
      inputSchema: {
        guild: guildParam,
        name: z.string().min(1).max(100).describe("The rule's name, shown in the server's AutoMod settings."),
        trigger: z.enum(["keyword", "keyword_preset", "spam", "mention_spam", "member_profile"]).describe("What the rule catches: keyword (your own words and patterns), keyword_preset (Discord's word lists), spam (suspected spam), mention_spam (too many mentions in one message), or member_profile (words in member names)."),
        keywords: z.array(z.string().max(60)).max(1000).optional()
          .describe("For keyword and member_profile rules. Wildcards: word* matches prefixes."),
        regex_patterns: z.array(z.string().max(260)).max(10).optional()
          .describe("For keyword and member_profile rules; Rust-flavored regex."),
        presets: z.array(z.enum(["profanity", "sexual_content", "slurs"]))
          .min(1).max(3).optional()
          .describe("For keyword_preset rules: Discord-maintained lists."),
        allow_list: z.array(z.string().max(60)).max(1000).optional()
          .describe("Words exempt from keyword and keyword_preset rules."),
        mention_limit: z.number().int().min(1).max(50).optional()
          .describe("For mention_spam rules: max unique mentions per message."),
        actions: z.array(z.enum(["block", "alert", "timeout"])).min(1)
          .describe("What happens on a match."),
        alert_channel: z.string().optional()
          .describe("Where alert actions post."),
        timeout_minutes: z.number().int().min(1).max(40320).optional()
          .describe("How long timeout actions last."),
        exempt_roles: z.array(z.string()).max(20).optional().describe("Roles the rule does not apply to, by name or ID."),
        exempt_channels: z.array(z.string()).max(50).optional().describe("Channels the rule does not apply to, by name or ID."),
        enabled: z.boolean().optional().describe("Default true."),
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    guarded(async ({
      guild,
      name,
      trigger,
      keywords,
      regex_patterns,
      presets,
      allow_list,
      mention_limit,
      actions,
      alert_channel,
      timeout_minutes,
      exempt_roles,
      exempt_channels,
      enabled,
    }) => {
      const { rest, guildId } = await enter(config, guild);
      const perms = await botPermissions(rest, guildId);
      requirePermissions(perms, [[P.ManageGuild, "Manage Server"]], "in this server");

      if (trigger === "keyword" && !keywords?.length && !regex_patterns?.length) {
        return fail("Keyword rules need keywords or regex_patterns.");
      }
      if (trigger === "keyword_preset" && !presets?.length) {
        return fail(
          "keyword_preset rules need presets: profanity, sexual_content, " +
            "and/or slurs."
        );
      }
      if (presets?.length && trigger !== "keyword_preset") {
        return fail("presets only apply to keyword_preset rules.");
      }
      if (trigger === "keyword_preset" && (keywords?.length || regex_patterns?.length)) {
        return fail(
          "keyword_preset rules use Discord's own word lists; pass " +
            "allow_list to exempt words, not keywords or regex_patterns."
        );
      }
      if (trigger === "mention_spam" && !mention_limit) {
        return fail("mention_spam rules need a mention_limit.");
      }
      if (trigger === "member_profile" && !keywords?.length && !regex_patterns?.length) {
        return fail(
          "member_profile rules need keywords or regex_patterns to match " +
            "against member profiles."
        );
      }
      if (actions.includes("alert") && !alert_channel) {
        return fail("The alert action needs an alert_channel.");
      }

      // Exempt roles and channels by name or id, like every other
      // reference. Discord itself takes only ids.
      const exemptRoleIds: string[] = [];
      if (exempt_roles?.length) {
        const roles = await getRoles(rest, guildId);
        for (const ref of exempt_roles) {
          const found = resolveOne(ref, roles.map((r) => ({ id: r.id, name: r.name, type: "role" })));
          if (!("match" in found)) {
            return fail(`No single role matches "${ref}" in exempt_roles. Nothing was created.`, {
              candidates: "candidates" in found ? found.candidates : [],
            });
          }
          exemptRoleIds.push(found.match.id);
        }
      }
      const exemptChannelIds: string[] = [];
      for (const ref of exempt_channels ?? []) {
        exemptChannelIds.push((await resolveChannel(rest, guildId, ref)).id);
      }
      if (actions.includes("timeout") && !timeout_minutes) {
        return fail("The timeout action needs timeout_minutes.");
      }
      if (actions.includes("timeout") && trigger === "spam") {
        return fail("Discord does not allow timeout actions on spam rules.");
      }
      if (actions.includes("timeout") && trigger === "keyword_preset") {
        return fail(
          "Discord does not allow timeout actions on keyword_preset rules; " +
            "use block and/or alert."
        );
      }
      if (actions.includes("timeout") && trigger === "member_profile") {
        return fail(
          "Discord does not allow timeout on member_profile rules; use block " +
            "to quarantine the member, or alert."
        );
      }

      const builtActions: Array<Record<string, unknown>> = [];
      for (const action of actions) {
        if (action === "block") {
          builtActions.push({
            type:
              trigger === "member_profile"
                ? AutoModerationActionType.BlockMemberInteraction
                : AutoModerationActionType.BlockMessage,
          });
        } else if (action === "alert") {
          const channel = await resolveChannel(
            rest,
            guildId,
            alert_channel as string,
            TEXT_BEARING_TYPES
          );
          builtActions.push({
            type: AutoModerationActionType.SendAlertMessage,
            metadata: { channel_id: channel.id },
          });
        } else {
          builtActions.push({
            type: AutoModerationActionType.Timeout,
            metadata: { duration_seconds: (timeout_minutes as number) * 60 },
          });
        }
      }

      const triggerType =
        trigger === "keyword"
          ? AutoModerationRuleTriggerType.Keyword
          : trigger === "keyword_preset"
            ? AutoModerationRuleTriggerType.KeywordPreset
            : trigger === "spam"
              ? AutoModerationRuleTriggerType.Spam
              : trigger === "mention_spam"
                ? AutoModerationRuleTriggerType.MentionSpam
                : AutoModerationRuleTriggerType.MemberProfile;

      const rule = (await rest.post(Routes.guildAutoModerationRules(guildId), {
        body: {
          name,
          event_type:
            trigger === "member_profile"
              ? AutoModerationRuleEventType.MemberUpdate
              : AutoModerationRuleEventType.MessageSend,
          trigger_type: triggerType,
          trigger_metadata: {
            ...(keywords?.length ? { keyword_filter: keywords } : {}),
            ...(regex_patterns?.length ? { regex_patterns } : {}),
            ...(presets?.length
              ? { presets: presets.map((p) => PRESET_VALUES[p]) }
              : {}),
            ...(allow_list?.length ? { allow_list } : {}),
            ...(mention_limit ? { mention_total_limit: mention_limit } : {}),
          },
          actions: builtActions,
          enabled: enabled ?? true,
          ...(exemptRoleIds.length ? { exempt_roles: exemptRoleIds } : {}),
          ...(exemptChannelIds.length ? { exempt_channels: exemptChannelIds } : {}),
        },
        reason: "Created via discord-mcp",
      })) as APIAutoModerationRule;
      const recorded = await recordChange(rest, guildId, "create_automod_rule", [{ op: "created", kind: "automod", id: rule.id, name: rule.name }]);

      return ok(
        `AutoMod rule ${quoted(rule.name)} is live: ${trigger} trigger, ` +
          `${actions.join(" + ")} action(s). It runs on Discord's side ` +
          "around the clock." +
          undoNote(recorded),
        { ...ruleDigest(rule), ...changeData(recorded) },
        recorded.warning ? [recorded.warning] : []
      );
    })
  );

  server.registerTool(
    "update_automod_rule",
    {
      title: "Update AutoMod rule",
      description:
        "Rename a rule, enable or disable it, or replace its keyword list. " +
        "Turning a rule off, or a new list that leaves out keywords the rule " +
        `has now, stops it catching what it caught, so that needs confirming: ${CONFIRM_STEPS}. ` +
        "Renaming, turning a rule on, and adding keywords happen at once.",
      inputSchema: {
        rule: z.string().describe("Rule name or ID."),
        guild: guildParam,
        name: z.string().min(1).max(100).optional().describe("New rule name."),
        enabled: z.boolean().optional().describe("true turns the rule on, false turns it off."),
        keywords: z.array(z.string().max(60)).max(1000).optional()
          .describe("Replaces the keyword list on keyword rules."),
        confirm_token: confirmTokenParam,
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    guarded(async ({ rule, guild, name, enabled, keywords, confirm_token }) => {
      const { rest, guildId } = await enter(config, guild);
      const perms = await botPermissions(rest, guildId);
      requirePermissions(perms, [[P.ManageGuild, "Manage Server"]], "in this server");

      const found = await resolveRule(rest, guildId, rule);
      const changes: string[] = [];
      if (name !== undefined) changes.push(`name to ${quoted(name)}`);
      if (enabled !== undefined) changes.push(enabled ? "enabled" : "disabled");
      if (keywords !== undefined) {
        if (found.trigger_type !== AutoModerationRuleTriggerType.Keyword) {
          return fail("Only keyword rules carry a keyword list.");
        }
        changes.push(`${keywords.length} keyword(s)`);
      }
      if (changes.length === 0) return fail("Pass at least one field to change.");

      // What the change would stop the rule doing. Keywords are compared the
      // way Discord matches them, without regard to case.
      const lowered: string[] = [];
      let offIt: string[] = [];
      if (enabled === false && found.enabled) {
        lowered.push("turn it off, so nothing it catches now is caught until it is turned on again");
      }
      if (keywords !== undefined) {
        const kept = new Set(keywords.map((k) => k.trim().toLowerCase()));
        const dropped = (found.trigger_metadata?.keyword_filter ?? []).filter((k) => !kept.has(k.trim().toLowerCase()));
        offIt = dropped;
        if (dropped.length > 0) {
          const shown = dropped.slice(0, 5).map((k) => quoted(k)).join(", ");
          lowered.push(
            `take ${dropped.length} keyword(s) off it (${shown}${dropped.length > 5 ? `, and ${dropped.length - 5} more` : ""}), ` +
              "so messages with them are no longer caught"
          );
        }
      }
      if (lowered.length > 0) {
        const gate = gateDestructive({
          tool: "update_automod_rule",
          args: { rule: found.id, name: name ?? null, enabled: enabled ?? null, keywords: keywords ?? null },
          confirmToken: confirm_token,
          previewSummary: `Would change the AutoMod rule ${quoted(found.name)}: ${lowered.join("; and ")}.`,
          previewDetails: { rule: { id: found.id, name: found.name, enabled: found.enabled }, changes },
          state: { offIt, turnsOff: enabled === false && found.enabled },
        });
        if (gate) return gate;
      }

      const updated = (await rest.patch(
        Routes.guildAutoModerationRule(guildId, found.id),
        {
          body: {
            ...(name !== undefined ? { name } : {}),
            ...(enabled !== undefined ? { enabled } : {}),
            ...(keywords !== undefined
              ? {
                  trigger_metadata: {
                    ...found.trigger_metadata,
                    keyword_filter: keywords,
                  },
                }
              : {}),
          },
          reason: "Updated via discord-mcp",
        }
      )) as APIAutoModerationRule;
      const [was, is] = [automodOf(asRaw(found)), automodOf(asRaw(updated))];
      const recorded = await recordChange(rest, guildId, "update_automod_rule", [
        { op: "updated", kind: "automod", id: found.id, name: updated.name, fields: Object.fromEntries(AUTOMOD_FIELDS.map((f) => [f, { before: was[f], after: is[f] }])) },
      ]);

      return ok(
        `Updated the rule ${quoted(updated.name)}: ${changes.join(", ")}.` + undoNote(recorded),
        { ...ruleDigest(updated), ...changeData(recorded) },
        recorded.warning ? [recorded.warning] : []
      );
    })
  );

  server.registerTool(
    "delete_automod_rule",
    {
      title: "Delete AutoMod rule",
      description:
        "Delete an AutoMod rule; its protection stops immediately. Safe " +
        "to call directly: the first call changes nothing and returns a " +
        "preview plus a confirm_token; repeating the call with the token " +
        "deletes it. Turning it off with update_automod_rule is the " +
        "reversible alternative.",
      inputSchema: {
        rule: z.string().describe("Rule name or ID."),
        guild: guildParam,
        dry_run: dryRunParam,
        confirm_token: confirmTokenParam,
      },
      annotations: { readOnlyHint: false, destructiveHint: true },
    },
    guarded(async ({ rule, guild, dry_run, confirm_token }) => {
      const { rest, guildId } = await enter(config, guild);
      const perms = await botPermissions(rest, guildId);
      requirePermissions(perms, [[P.ManageGuild, "Manage Server"]], "in this server");

      const found = await resolveRule(rest, guildId, rule);
      const gate = gateDestructive({
        tool: "delete_automod_rule",
        args: { rule: found.id },
        dryRun: dry_run,
        confirmToken: confirm_token,
        previewSummary:
          `Would delete the AutoMod rule ${quoted(found.name)} ` +
          `(${TRIGGER_LABELS[found.trigger_type]}); its protection stops ` +
          "immediately. Disabling it instead is reversible.",
        previewDetails: ruleDigest(found),
        state: { name: found.name, catches: found.trigger_metadata?.keyword_filter?.length ?? 0 },
      });
      if (gate) return gate;

      await rest.delete(Routes.guildAutoModerationRule(guildId, found.id), {
        reason: "Deleted via discord-mcp",
      });
      const recorded = await recordChange(rest, guildId, "delete_automod_rule", [
        { op: "deleted", kind: "automod", id: found.id, name: found.name, snapshot: { ...automodOf(asRaw(found)) } },
      ]);
      return ok(
        `Deleted the AutoMod rule ${quoted(found.name)}.` + undoNote(recorded),
        { deleted: true, id: found.id, ...changeData(recorded) },
        recorded.warning ? [recorded.warning] : []
      );
    })
  );
}
