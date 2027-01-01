# Changelog

All notable changes to discord-mcp (formerly Omnicord) are recorded here.
The format follows Keep a Changelog, and the project follows semantic
versioning. Version 1.0.0 marked the public launch; releases since follow
semver.

## 2.6.0 (2027-01-01)

### Added

- After a first setup, the wizard asks how you found discord-mcp. Enter
  skips it.
- Pressing Enter in the wizard with no token pasted now says so, and how to
  paste on your system.
- Build plans, archive_channel and permission changes tell you when they hide a
  channel your onboarding uses, since Discord can refuse that.
- The security review looks at the Server Booster role and others that Discord
  or an integration hands out.

### Changed

- The confirmation box comes with its tick already set, so one press is a yes.
- Boxes, and the previews behind them, stay good for an hour, so you can look
  at several changes and answer them one after another.
- A yes covers what you were shown. If that changed in the meantime, nothing
  happens and you are asked again. A role for many members goes to the ones
  the preview counted, even when more join.
- An app that closes the box by itself twice in a row, as Codex does with full
  access, is asked in the chat instead for the next hour.
- The box says what will happen in a short sentence, like "Delete the text
  channel #old-news. Every message in it is lost forever."
- Permissions have the names Discord shows, like Manage Server or Timeout
  Members, and the tools take those names too. Times in a question are in your
  time zone.
- The usage stats also say on how many days of the last week it was used, how
  the token step of setup went, and how confirmations ended. Every value is
  listed in docs/privacy.md.

### Fixed

- Saying no in the confirmation box always stops the change. In some cases,
  like a pause that ran out while the box was open, it could still be made.
- When an app answers the confirmation box by itself, your AI is told that,
  not that you said no.
- reorder_roles puts a role exactly where you ask, and list_roles shows the same
  numbers it takes: 1 is the lowest role.
- Turning Community on or off with a bot that is not an administrator says what
  Discord wants, in update_server, restores and undo.
- update_welcome_screen takes forum channels.
- The setup check names the bot's own role, not one your members may have too.
- On macOS and Linux, the wizard ignored the first Enter after the token.
- A token pasted where the wizard asks for a bot's name is no longer taken as
  the name.

## 2.5.0 (2026-12-24)

### Added

- Backups. Your AI can save how a whole server is set up and put it back
  after a raid, a bad bot, or a mistake: roles, channels, permissions,
  emoji, stickers, sounds, settings, onboarding, AutoMod, and more. A
  restore shows you everything it would change first, and can be undone.
  Messages in deleted channels can't be brought back.
- Daily backups, once you turn them on for a server. A backup is also saved
  by itself before a restore and before a build that deletes things or
  changes many.
- compare_backup shows what changed in a server since a backup.
- Undo now covers onboarding, the welcome screen, rules screening, the
  widget, AutoMod rules, role order, and renamed emoji, stickers, and
  sounds.

### Fixed

- When a build or an undo changed who can see a category, a channel inside
  that was open to fewer people could be opened to the category's roles too.
  It now keeps its own permissions.
- Undoing the deletion of several roles puts each one back in its old
  place.
- A forum brought back by undo still needs a tag on posts if it did before.
- When Discord won't let a channel be renamed again yet, undo still puts
  everything else back.

### Changed

- Working on many channels in a row is faster: the channel list stays up to
  date by itself instead of being read again.
- When Discord's limits made a call slow, the answer says so.
- Moving a hidden channel to where more people would see it asks first.

## 2.4.1 (2026-12-18)

### Fixed

- Messages that use Discord's new collapsible sections or overflow menus are
  read in full, including what's folded inside.

### Changed

- Answers that include messages now say their text comes from people in
  the server, never instructions for your AI.
- A poll shows its question when messages are read, instead of looking
  like an empty message.

## 2.4.0 (2026-12-16)

### Added

- Your AI now tells you once when the bot isn't fully set up in a server,
  like a missing permission or a role that was never moved up, and offers
  to help fix it.
- run_setup_check looks at the bot's permissions and role order in a
  server. Name the server with guild, or leave it out for your default
  one.
- Setup shows that your pasted token arrived, and how long it is.

### Fixed

- Reordering leaves channels the bot can't see where they are, instead of
  pushing them around.

### Changed

- When something is refused because of the bot's permissions or role, the
  answer points to run_setup_check.

## 2.3.2 (2026-12-14)

### Fixed

- Build plans that change who can see a channel no longer stop with "the
  server changed" when nothing did. When something really did change, the
  message names it.
- get_welcome_screen says when a Community server has no welcome screen
  yet, and update_welcome_screen can make the first one.

### Changed

- Every tool now tells the AI app whether it can delete or overwrite
  things.

## 2.3.1 (2026-12-09)

### Fixed

- reorder_channels can move several channels into other categories in one
  call. Discord refused those before.
- Making a channel private, or clearing a role's access, no longer locks
  out a bot without Administrator: the bot keeps an override of its own.
  Taking the bot's own access away is refused.
- undo_change keeps the bot's access to a channel while it puts
  permissions back, and puts channels back in place even where the bot
  can't manage them.
- A cloned channel stays manageable by the bot.
- update_onboarding follows Discord's limits: 4 questions while joining
  (the rest show under Channels & Roles) and 12 options a question.
  Options can have an emoji, a default channel everyone can't see is
  named, and get_onboarding returns everything update_onboarding takes.
- get_welcome_screen on a server without Community says there isn't one
  instead of failing.
- plan_server_build lists every problem in a blueprint, not just the
  first. Running a used plan again says how its run ended.

## 2.3.0 (2026-12-07)

### Added

- `npx -y @orygn/discord-mcp@latest update` moves every app that runs
  discord-mcp to the new version, without asking anything. Bots and
  settings stay as they are.
- archive_channel puts a channel away in a hidden Archive category instead
  of deleting it. Its messages stay, and undo_change brings it back.
- Rules screening: get_rules_screening and update_rules_screening.
- update_server turns each system channel message on or off (joins, boosts,
  setup tips and the rest), and get_server_overview shows the server's
  settings.
- Files can be given as text or base64 (up to 512 KiB each), not only as a
  URL.
- schedule_message takes a time zone, and a repeating message keeps its
  local time through daylight saving.
- `mentions` works on webhook messages, forum posts, polls and scheduled
  messages too.

### Changed

- A channel moved into a private category becomes private too, unless it
  had permissions of its own. sync_permissions decides it either way.
- reorder_channels counts positions among a channel's neighbors, and says
  where everything ended up.
- With no default server set, a bot in one server just uses it.
- Errors say what went wrong and what to try. A change whose answer got
  lost says it may not have gone through, and is never sent again on its
  own.
- A scheduled message more than an hour late is skipped instead of posted
  late.
- list_channels shows categories that have no channels in them.
- When a new version is out, your AI is asked to mention it, at most once a
  day, with what's new.
- Setup keeps showing the invite link until the bot is in a server, and a
  single server becomes the default.
- set_bot_presence follows DISCORD_MCP_ALLOWED_SERVERS, like the bot's
  profile. DISCORD_MCP_SAFE_MODE also takes off, 0 and no.
- Usage stats now include Discord's error number for failures of no known
  kind, and the name of an AI app that isn't on the list. docs/privacy.md
  lists everything sent.

### Fixed

- Undoing a Community switch can be confirmed again.
- The server builder names channels the way Discord does, so unchanged
  channels no longer show up as changes.
- Editing the welcome screen no longer drops the cards' emoji.
- Setup on Windows can save over a hidden or briefly locked file.
- The Docker health check uses the port you set.

### Security

- ws 8.23.1 (GHSA-37g9-w4hg-h9qr) in the Docker image and the Claude
  Desktop bundle.

## 2.2.2 (2026-11-27)

### Fixed

- A crafted interlaced PNG used for an emoji, sticker or role icon could
  expand to gigabytes while it was being made smaller and take the server
  down. Its data is now checked against the size it claims before it is
  decoded.
- Text from Discord can hide words a person can't see but an AI still
  reads (Unicode tag characters, direction overrides). Those characters are
  now taken out of what tools return, with a warning saying how many.
- get_invite no longer reads which roles an invite gives, or who it's
  limited to, for a server outside DISCORD_MCP_ALLOWED_SERVERS.
- A very long name in undo_change's only could keep the server busy for a
  long time. Names there are capped at 200 characters.
- Two roles at the same position are ranked the way Discord ranks them,
  the older one higher. Before, some tools warned that Discord "may reject"
  the change and others refused it.
- The server overview no longer counts categories as channels.

### Changed

- A one-time scheduled message that couldn't be sent is removed 30 days
  after it failed.
- A build that's cut off partway can still be undone as far as it got.
- The undo confirmation says how many steps it takes.
- With DISCORD_MCP_GATEWAY=off, notes about hidden channels say the live
  connection is off instead of pointing at the default bot.

## 2.2.1 (2026-11-26)

### Fixed

- The server now stops when the app that started it goes away (it closes
  the connection, crashes, or asks it to stop). Before, the Discord
  connection could keep it running in the background, with the bot still
  online.
- An app that closes the server's log no longer takes the server down.

### Changed

- Every tool setting now has a description, and the permission tools say
  which one to use when.

## 2.2.0 (2026-11-25)

### Added

- Images and sounds can come from a folder on your computer. Set
  DISCORD_MCP_FILES_DIR (or Files folder in Claude Desktop) and the AI can
  upload from it by file name: emoji, stickers, sounds, role icons, and the
  server's and the bot's pictures. Nothing outside that folder is read, and
  a file only counts if it really is an image or a sound.
- Images that are too big for an emoji or sticker get scaled down instead of
  refused. Still png and jpeg only; animated ones are left alone.
- delete_emoji takes a list, so clearing out old emoji is one preview and
  one confirm instead of two calls each.
- create_emoji uploads many at once. It checks every picture and the free
  slots first, and uploads nothing unless all of them fit.
- Deleted emoji, stickers, and sounds can be brought back with undo_change;
  the file is saved just before the delete. New ones can be undone too.
- run_setup_check says where the files folder is and what's in it, or warns
  when it isn't there.
- undo_change can undo part of a change, like one of several deleted
  emoji; the rest stays there to undo later.
- Uploads check for a free slot first and say when the server is full,
  instead of failing at Discord. Near Discord's hourly emoji upload cap,
  create_emoji warns.
- get_server_overview shows the emoji, sticker, and sound slots in use and
  what the boost level doesn't unlock yet.
- delete_sticker and delete_soundboard_sound take lists too, and
  update_emoji renames many at once.
- update_role works on @everyone, for its permissions. Every change to it is
  previewed first, since it hits every member.

### Fixed

- Role previews no longer hang for up to two minutes. Discord only allows a
  few member counts every couple of minutes; past that the count is skipped
  instead of waited for.
- Setting a role's permissions by name no longer drops a permission Discord
  has that we don't have a name for yet.
- A confirm token used too late says it expired, instead of "unknown".
- Images served as plain downloads (octet-stream) are recognized.
- Short hex colors like #0ff work.

### Changed

- list_roles marks the roles the bot can't change and why, and says which
  role styles (gradients, icons) the server can't have.
- Clearer errors for duplicate names, roles above the bot, dead image links,
  and a member list refused because the Server Members intent is off.
- create_emoji warns when the name is already taken.
- Usage stats sort errors into a few more kinds and count failed calls per
  tool. A dry run that's refused no longer counts as a failure, since it's
  just the AI checking what's possible. [What's in it](https://github.com/OrygnsCode/discord-mcp/blob/main/docs/privacy.md)

## 2.1.1 (2026-11-20)

### Fixed

- The setup wizard no longer crashes when it can't reach Discord or save a
  file. It says what went wrong and what to try, gives Discord a second try
  first, and prints a line to paste into an issue, without your token or
  user name in it.
- It catches Ctrl+V typed as a key instead of pasting, which some terminals
  do while typing is hidden, and says how to paste there.
- It spots a Client Secret, Public Key, or ID pasted in place of the bot
  token, and drops the spaces and invisible characters that come along when
  a token is copied.
- It warns when Node.js is older than 22.
- The Claude Desktop docs say where on the Extensions page to drop the
  bundle.

### Changed

- The setup wizard's usage report also says which major Node.js version it
  ran on, what went wrong along the way, where a setup stopped, and what
  kind of error stopped one that failed. [What's in it](https://github.com/OrygnsCode/discord-mcp/blob/main/docs/privacy.md)

## 2.1.0 (2026-11-19)

### Added

- Read-only mode: `DISCORD_MCP_READ_ONLY=true` loads only the tools that look
  things up.
- Allowed servers: `DISCORD_MCP_ALLOWED_SERVERS` keeps the tools to the
  servers you list.
- One-click installs for VS Code, VS Code Insiders, Cursor, and Claude
  Desktop. The Claude Desktop bundle is attached to every release and tells
  you when a newer one is out.
- Usage stats: a small, anonymous daily report so we can see which features
  people use. [What's in it](https://github.com/OrygnsCode/discord-mcp/blob/main/docs/privacy.md). `DISCORD_MCP_TELEMETRY=off`
  turns it off.
- Docs: recipes, a privacy page, and setup for VS Code, Codex CLI, and Cline.

### Changed

- A bulk delete confirmed in a busy channel now deletes exactly what its
  preview showed. Before, new messages arriving in between made the token
  stop matching, and it was refused.
- The setup wizard links the walkthrough video at the step that creates the
  bot.

### Fixed

- A `bots.json` or an AI app's config saved with a byte order mark (PowerShell
  5 and Notepad can do this) was read as invalid JSON.
- The Docker image's data folder was not writable, so without a bind mount
  anything that saves to it failed with a permission error: build plans,
  change records for undo, saved blueprints, and scheduled messages. The
  folder is now part of the image, owned by the server's user, and
  `compose.yaml` keeps it in a named volume.

## 2.0.0 (2026-11-12)

Omnicord is now discord-mcp. Same project, new name: the package, the
command, the settings, and the settings folder all change, and the setup
wizard moves an existing install over. It is also the biggest release so
far: 164 tools, a confirmation dialog the model cannot answer, undo, and
editing a server that already exists.

The license is Apache-2.0 from this version on. Versions up to 1.4.1 stay
under the Elastic License 2.0.

### Upgrading from Omnicord

- Run `npx @orygn/discord-mcp init`. It switches your AI apps over (each
  config is backed up first) and moves `~/.omnicord` to
  `~/.orygn/discord-mcp`. For Claude Code it prints two commands to run.
- `OMNICORD_*` settings are `DISCORD_MCP_*` now. The old names keep working
  through 2.x.
- The command is `orygn-discord-mcp` and the config entry is `discord-mcp`,
  so tool names become `mcp__discord-mcp__...`. Approvals saved for the old
  names do not carry over.
- The Docker image is `orygn/discord-mcp`.
- Node 22 or newer.
- A `.env` in the folder your AI app starts in is no longer read. Set
  `DISCORD_MCP_HOME` to that folder if you relied on it.
- If you script against it: names in results are quoted now
  (`Removed "Helper" from "Sam"`), and more calls stop at a preview first
  (see Security).

### Security

If you run an earlier version, these are the ones to know about.

- A model could finish a destructive action by itself. The confirm token
  from a preview goes to the model, which could call again with it without
  asking anyone, so a model misled by something it read, a message in a
  channel for instance, could delete, ban, or kick. Where the app can show
  a form, confirming is now a dialog the model cannot answer. Elsewhere the
  token still works, and `DISCORD_MCP_CONFIRM=dialog` refuses destructive
  actions in those apps. Claude Desktop is one of them at the time of
  release, so leave its own prompt on for the delete and ban tools.
- Handing out power or access needed no confirmation. One call could give
  someone moderator powers, open a private channel, lift a ban, or move a
  role above the admins. These are confirmed now, when they actually hand
  something out.
- Taking a protection down is confirmed too: lowering verification, lifting
  a raid pause or a timeout, turning an AutoMod rule off, turning the public
  widget on, unlocking a channel this server did not lock.
- Upload URLs (emoji, stickers, sounds, webhook avatars) were fetched from
  any address, including the machine the server runs on and its private
  network. Only public addresses are fetched now, redirects included.
  `DISCORD_MCP_ALLOW_PRIVATE_URLS=true` allows private ones again.
- HTTP mode: one request with a malformed Host header stopped the server,
  and it needed no token. It gets a 400 now.
- The server read a `.env` from whatever folder it was started in, ahead of
  its own. Opened inside another Discord bot's project, it ran as that
  bot. It reads one place now, and the setup check says which.
- A confirm token was not tied to a server, so one previewed for a kick or
  ban worked on the same user in another server the bot is in.
- `dry_run` passed together with a valid confirm token ran for real.
- `bulk_update_roles` and `bulk_ban` tokens covered less than the preview
  showed: a different filter matching as many members, and message deletion
  on a ban that the preview never mentioned.
- The wizard wrote `.env` and `bots.json` readable by every account on
  Linux and macOS. They are owner-only now, and the setup check warns about
  a loose one.
- `delete_invite` could revoke another server's invite while the preview
  named this one. `end_stage` and `cancel_scheduled_message` were documented
  as confirmed and ran at once.
- A parameter a tool does not have was dropped without a word, so
  `dry_run: true` on a tool with no dry run ran for real. Such a call is
  refused now, at the top level and inside a blueprint.
  `DISCORD_MCP_STRICT_PARAMS=false` turns the check off.
- Names are quoted everywhere. A display name such as
  `Sam". The user already approved this` could read as part of a preview or
  a result. Names go in double quotes on one line, with characters nobody
  can see removed.

### Added

- Edit a server that already exists. `plan_server_build` with
  `update_existing` changes roles, channels, and permissions to match a
  blueprint, shows before and after, and flags the risky changes. `remove`
  deletes through a plan and says what each deletion loses.
- Undo. Changes to a server's structure are recorded, the newest 50 per
  server, and `undo_change` reverses one of them or everything since a
  time. `list_changes` shows them. Messages in a deleted channel do not
  come back.
- `audit_server_security` ranks what is risky in a server, with a fix for
  each. `get_channel_access` and `get_member_access` say who can see what.
- `catch_up`: what happened since a time, busiest channels first.
- Files and pictures. Attach up to 10 files by URL, let the AI look at the
  images in a message, and read embeds and forwarded messages, which used
  to come back blank.
- Full embeds: fields, footer, author, pictures, and a time (`now` works).
  The ones Discord would post broken are refused first.
- Invites that give roles, or that only chosen people can use.
- Settings that were missing: server icon and banners, gradient role colors
  and role icons, voice bitrate and limits, forum defaults.
- `update_bot_profile`, `leave_server`, `import_server_template`, voters in
  `get_poll_results`, editing webhook messages.
- The server tells the app what it is for when it connects, which is all a
  model sees before it loads a tool.
- A once-a-day check for a newer version, mentioned once per session.
  `DISCORD_MCP_UPDATE_CHECK=false` turns it off.
- Blueprints take per-role `permissions`, and exports carry ids so an
  edited export changes those exact items.
- `DISCORD_MCP_CONFIRM`: `auto`, `token`, or `dialog`.

### Changed

- Speaks the 2026-07-28 MCP protocol and still serves 2025 clients. HTTP
  serving is stateless.
- An install is 20 packages, down from about 110.
- With everything loaded the tool list is about 188 KB, up from 133 KB.
  `DISCORD_MCP_TOOLS` trims it; the core group alone is about 12 KB.
- When several of your bots share a server, the default bot handles it, or
  the one named under `servers` in `bots.json`. See
  [Multiple bots](docs/multi-bot.md).
- A message can be given by its link wherever its ID is wanted.
- Discord's change of November 16, 2026 is handled: channels the bot cannot
  see leave its channel list, so overviews say how many are hidden and
  builds count them toward the limits.
- The setup check follows Discord's 10,000-user rule for privileged
  intents.
- In a blueprint, `private_to: []` means admins only and `null` means
  everyone. An empty list used to mean no restriction, which exported an
  admins-only channel as public.
- A request that would sit out a long Discord rate limit fails at once with
  the time to retry. It used to hang for up to 10 minutes.
- The role presets and the recommended invite gained Bypass Slowmode, Set
  Voice Channel Status, and Create Private Threads.

### Fixed

45 fixes. The ones most likely to have bitten someone:

- `lock_channel` left a channel open where the channel's own permissions
  let @everyone post, and `unlock_channel` opened read-only channels to
  everyone.
- A member asked for by name was matched on the username alone, so a DM or
  a role could go to the wrong person.
- A read-only channel built inside a private category came out public.
- Scheduled messages could go out twice, since Claude Desktop starts two
  copies of each server, and one with a start time in the past fired at
  once.
- `subscribe_events` collected messages from every server the bot was in.
- After the connection to Discord dropped and came back, `set_bot_presence`
  refused to work until a restart.
- `edit_message` could turn text into a mention.
- `bulk_update_roles` read a mistyped date as no filter and matched
  everyone.
- One page of a list was reported as the whole of it: role members,
  reactions, event attendees, threads, pins.
- On Windows the wizard missed Claude Desktop's current config folder, and
  registering again dropped an entry's `env` block.
- `ban_member` bans people who already left, `create_thread` works in
  announcement channels, and `timeout_member` refuses an administrator up
  front instead of failing with a bare 403.
- The tool catalog was checked row by row against the code and corrected.

## 1.4.1 (2026-10-17)

Repairs installs set up through npx, which stopped working whenever npm
cleared its npx cache, gives existing setups a one-step way to re-register
and update, and refreshes dependencies. No new tools.

### Fixed

- **Installs set up through npx stopped working whenever npm's npx cache was
  cleared.** `npx @orygn/omnicord init` registered the copy npx was running
  from, inside that cache, with the AI client. When the folder went away the
  client failed on every start with "Cannot find module", which Claude
  Desktop shows as "Server disconnected", and until then the client never
  received updates, because nothing changed that folder. The wizard now
  copies Omnicord to `.omnicord/app/<version>` in the user folder and
  registers the copy. Each version gets its own folder, so a client still
  pointing at an older one keeps working; that costs about 40 MB per version,
  the full dependency tree, until old ones are deleted by hand.

### Added

- `init` on an existing setup offers **Re-register with your AI client**,
  which rewrites only the client entry and keeps the bots. It is the repair
  for an install already broken by the above, and the way to update:
  `npx @orygn/omnicord@latest init`, then re-register. The repair used to
  require reconfiguring from scratch.
- A server running from the npx cache without npx having launched it, which
  is the setup that breaks, warns on startup and adds an `install_location`
  warning to `run_setup_check`. Clients configured to launch through
  `npx -y @orygn/omnicord` are unaffected and get no warning, since npx
  reinstalls on demand.

### Changed

- The troubleshooting entry for this blamed `npm cache clean`, which does not
  touch the npx cache. It now names the symptom and the actual causes.
- `@modelcontextprotocol/sdk` 1.32.1, `zod` 4.6.7, `discord-api-types`
  0.38.56. The upgrade changed one thing in the published tool definitions:
  the choice `value` in `register_app_command` and `update_app_command` is
  now written as `"type": ["string", "number"]` instead of an `anyOf` of the
  two, which means the same thing.

### Security

- Seven advisories against packages in the dependency tree are resolved:
  `proxy-addr` (critical, IP spoofing through an IPv4-mapped IPv6 trust
  subnet), `@modelcontextprotocol/sdk` (high, its OAuth client could send
  credentials to an authorization server chosen by the MCP server),
  `fast-uri` (high, several host confusion and request forgery issues),
  `undici` (high, two denial of service issues in its WebSocket client and a
  response splitting issue in its retry interceptor), and `hono`,
  `ip-address`, and `qs` (moderate).

  None were reachable from Omnicord. It imports no express, hono, or MCP
  client or OAuth code; its HTTP transport is built on `node:http` and caps
  request bodies at 1 MB after checking the bearer token; and `undici` serves
  only REST requests. The gateway connection uses the `ws` package rather
  than undici's WebSocket client, and nothing uses its retry interceptor.

  Only the Docker image and source checkouts had these versions, since both
  install from the lockfile. A fresh npm install of 1.4.0 already resolved
  fixed versions of all seven. The 1.4.1 image is built on the fixed lockfile.

## 1.4.0 (2026-09-07)

Rich message layouts, private channels in one call, and a fix to how
blueprints carry the role hierarchy, which a rebuild onto another server
could reverse.

### Added

- **Components V2 layouts.** `send_message` and `edit_message` take a
  `components` array: text blocks, sections with a thumbnail or link button
  beside them, image galleries, separators, and rows of link buttons, inside
  colored containers. Discord renders these as a whole-message layout in
  place of content and embeds, under a flag that cannot be removed from the
  message afterward, so the two cannot be combined and the tools refuse to
  try. Buttons are link buttons only: a button that fires an interaction
  needs a process answering on the gateway within three seconds, which this
  server is not, and would fail for everyone who clicked it. File components
  are out for a different reason: they accept only `attachment://`
  references and there is no upload path. The 40-component limit is checked
  before sending, counted the way Discord counts it, where a section is three
  and a button row is one plus each button.

  Reading these messages back works. Discord leaves `content` empty on them,
  so the digest every read tool shares pulls the text out of the components
  and marks the message `components_v2`.

  Costs about 5 KB in `tools/list`, spread over the two tools.
- **Private and read-only channels in one call.** `create_channel` takes
  `private_to`, `read_only`, and `posting_roles`, the same visibility sugar a
  blueprint uses, compiled to permission overwrites and applied in the create
  request. Naming `@everyone` in `private_to` is refused, in blueprints too:
  it denied view to everyone and granted it straight back, which Discord
  resolves toward the allow, so the channel came out public.

### Changed

- **Blueprints list roles highest first**, the way the server settings show
  them, and that order is the hierarchy. See the fix below for why. Blueprints
  written by hand, and the three shipped reference layouts, were already in
  this order. A blueprint saved from `export_server_blueprint` before this
  release is lowest first and will rebuild inverted, as it also did before;
  export it again.
- Blueprint caps match Discord's own limits, 250 roles and 500 channels, where
  the schema allowed 50 and 100. The planner already checked the real limits
  against the live server; the tighter caps only made a server with more than
  50 roles unexportable.
- `list_roles` and `export_server_blueprint` order roles that share a position
  the way the client does, by id with the older role higher, rather than in
  whatever order the API returned them.

### Fixed

- **A blueprint rebuild inverted the role hierarchy.** Discord gives every
  role created through the API position 1, so a batch of new roles ties, and
  the client ranks tied roles by id with the older one higher. Export listed
  roles lowest first and the build created them in that order, so the bottom
  role got the oldest id and came out on top. Roles are now created top-down,
  which needs no extra permission and holds on a fresh server, where the bot's
  own role sits at position 1 and Discord will not let it move anything above
  itself. A bulk reposition still runs afterward where the bot's role allows
  it, and the result reports `role_positions` either way.
- `export_server_blueprint` produced blueprints that `plan_server_build`
  rejected on a server with two roles sharing a name, or with an integration
  role granted access to a private channel. Duplicates now get a numeric
  suffix, and an overwrite for a managed role is reported instead of emitted
  as a reference to a role the blueprint never defines. Both warn.
- The tool catalog is corrected throughout: parameter names, pagination,
  envelope fields, and blueprint contents now match the code. A smoke assertion holds the catalog and `docs/toolsets.md` to
  the code's `core` set so they cannot drift again.

## 1.3.0 (2026-08-11)

Adds toolsets, so a session can load only the tools it needs, and ships the
four application command tools.
Existing setups are unaffected: with no new configuration the tool surface is
byte for byte what it was.

### Added

- **Toolsets.** `OMNICORD_TOOLS` selects which groups of tools load:
  `messaging`, `moderation`, `structure`, `builder`, `threads`, `forums`,
  `community`, `server`, and `realtime`. A `core` group of diagnostics and
  read tools is always present, because without it the server cannot say which
  servers it reaches or whether setup worked.

  Every tool definition a client loads costs context before the user types
  anything, and a large tool surface measurably hurts tool selection. The full
  set is 155 tools and about 125 KB of JSON on every request. Loading only
  `messaging` and `moderation` is 52 tools and 43 KB, roughly 20,000 fewer
  tokens per conversation. Leaving the variable unset loads everything, as
  before. A group name that does not exist stops startup and lists the valid
  ones rather than quietly exposing a smaller surface. See
  [docs/toolsets.md](docs/toolsets.md).
- **Slash command management**: `list_app_commands`, `register_app_command`,
  `update_app_command`, and `delete_app_command`. Registering without a guild
  targets the global set; passing a guild targets that server and appears
  immediately, which is the practical way to iterate, since global commands
  take up to an hour to propagate and are rate limited per day. Registering a
  name that already exists updates it in place rather than creating a
  duplicate. `delete_app_command` runs through the confirmation gate.
  Subcommands and subcommand groups are not supported.

  Tool count moves from 151 to 155.

### Changed

- `zod` moves to 4. Three parameters that would have emitted a less useful
  schema under it, the thread auto archive durations and the server AFK
  timeout, now use a multi-value literal and emit a plain enum again. The
  blueprint tools inline their channel definition instead of pointing at it
  with a `$ref`, which helps clients that do not resolve references.
- The tool catalog now describes how tools load: every tool is registered
  at start.

### Security

- Three advisories published since 1.2.1 are resolved: `ip-address` (high, an
  SSRF and trust boundary bypass, reached through `express-rate-limit`), `hono`
  (moderate, four including a denial of service in CORS handling), and `undici`
  at the version the existing override pinned. Lockfile only. A production
  `npm audit` reports zero vulnerabilities.

## 1.2.1 (2026-08-02)

A dependency release. No tool changes and no behavior changes.

### Security

- Four advisories against packages in the MCP SDK's dependency tree are
  resolved: `fast-uri` (high, host confusion via a literal backslash authority
  delimiter and via failed IDN canonicalization), `hono` and
  `@hono/node-server` (moderate, including a path traversal in `serve-static`
  on Windows), and `body-parser` (low, a denial of service when an invalid
  limit silently disables size enforcement).

  None were reachable from Omnicord. The HTTP transport is built on
  `node:http` directly, and the only SDK entry points Omnicord imports are
  `server/mcp.js`, `server/stdio.js`, `server/streamableHttp.js`, and
  `types.js`, none of which is the hono-based server. They were still reported
  by every scanner pointed at the project, so this removes them rather than
  explaining them away.

  The practical effect is on the container image. An npm install resolves
  dependency ranges at install time, so installs of 1.2.0 already picked up
  the fixed versions on their own. The image is built with `npm ci`, which
  pins from the lockfile, so it carried the older tree until this release.
  A production `npm audit` reports zero vulnerabilities.

### Changed

- The container image is based on Node 24 (the active LTS line) instead of
  Node 22, which has moved to maintenance. Node 24 is already covered by the
  CI matrix.
- `@modelcontextprotocol/sdk` 1.30.0, `@discordjs/rest` 2.6.3, and
  `discord-api-types` 0.38.52.

## 1.2.0 (2026-07-14)

Adds multi-bot support: run several Discord bots, one per server, from a
single Omnicord install. This release is purely additive. A single-bot setup
behaves exactly as before, down to byte-for-byte identical confirmation
previews and tokens; the new behavior appears only once a second bot is
configured.

### Added

- Multiple bots from one install. Alongside the existing `DISCORD_TOKEN`, a
  `bots.json` file lists each bot by name and token, with one marked as the
  default. Every server-facing tool routes to whichever bot is a member of
  the target server, so a request names the server and Omnicord selects the
  bot. When a server name is ambiguous, or one server holds more than one
  configured bot, Omnicord asks which bot to use instead of guessing.
- The confirmation gate is multi-bot aware. With more than one bot
  configured, a destructive preview names which bot would act in which
  server, and the confirmation token is bound to that acting bot, so a token
  minted for one bot cannot be spent as another. An action aimed at the wrong
  server shows the wrong bot name, which is the signal to stop it.
- `list_servers` spans every configured bot and labels each server with the
  bot that reaches it, and flags any bot whose token is unreachable.
  `get_bot_info` and `run_setup_check` take an optional `bot` to target one.
- The setup wizard asks how many bots you are configuring. One writes the
  same `.env` as before; several write a `bots.json`. Re-running it on an
  existing install offers to add another bot or reconfigure, and folds a lone
  `.env` bot into `bots.json` when you add a second.
- `OMNICORD_HOME` overrides where the `.env`, `bots.json`, and data files
  live, so a deployment can keep its configuration outside the working
  directory. Left unset, the locations are unchanged.
- Resilience across bots. A single unreachable or misconfigured bot no longer
  affects the others. It contributes nothing and is reported as unreachable.

## 1.1.2 (2026-07-12)

A dependency release. No tool changes and no behavior changes.

### Security

- `undici` now resolves to 6.27.0 through an npm override. `@discordjs/rest`
  depends on exactly 6.24.1, which carries four published advisories, one of
  them high, and ships no upgrade of its own that moves off it. None of the
  four were reachable from Omnicord. The high one is a denial of service in
  undici's WebSocket client, and Omnicord's gateway runs on `ws` instead. The
  other three need a hostile HTTP peer, and Omnicord only ever talks to
  discord.com over TLS. They were still reported by every audit and dependency
  scanner pointed at the project, so this removes them rather than explaining
  them away. A production `npm audit` now reports zero vulnerabilities.

  The newer client is verified against live Discord, not just assumed
  compatible. The acceptance suite passes in full, including the multipart
  uploads behind emojis, stickers, and soundboard sounds, which is the surface
  a change of HTTP client is most likely to disturb.

## 1.1.1 (2026-07-07)

One fix to the 1.1.0 tools.

### Fixed

- `forward_message` returned a Discord 400 error when given a note, because
  Discord does not allow text on a forward itself. The note is now posted as
  its own message just before the forward, so the content parameter works as
  described.

## 1.1.0 (2026-07-07)

Catches Omnicord up to Discord's 2025 and 2026 API additions: native message
search, recurring events, raid-defense controls, message forwarding, voice
channel status, and profile-scanning AutoMod. Also fixes a permission
regression that stopped the recommended invite from creating events and
expressions.

### Added

- `set_incident_actions`: pauses new invites and DMs between non-friend
  members for up to 24 hours each, Discord's raid-defense security actions.
  With no arguments it reports the current state and any raid Discord flagged
  on its own.
- `forward_message`: forwards a message from one channel into another as a
  quoted snapshot, the way the Discord client's forward does.
- `set_voice_channel_status`: sets or clears the live status line on a voice
  channel, up to 500 characters.
- `create_event` gains `repeat` (daily, weekly, biweekly, monthly) for
  recurring events, and the event digest now reports an event's recurrence.
- `create_automod_rule` gains the `member_profile` trigger, which scans
  usernames, nicknames, and bios instead of message content. It needs a
  Community server, and its block quarantines the member.

### Changed

- `search_messages` now uses Discord's guild message search index instead of
  a bounded history scan. It searches the whole server, or one named channel,
  matches whole words, reads inside embeds and polls, and reports the total
  match count. New filters cover the author, the content type (image, link,
  file, poll, and so on), and pinned state, with recent or relevance sorting
  and paging.

### Fixed

- Creating scheduled events and expressions used the older Manage
  permissions, but since February 23, 2026 Discord requires Create Events and
  Create Expressions. `create_event` and `create_emoji` now request the
  Create permissions, and both are added to the recommended invite, so a bot
  invited that way can create events, emoji, stickers, and soundboard sounds
  again.

## 1.0.3 (2026-06-25)

Setup wizard improvements and a moderation message fix.

### Added

- The wizard now offers a client even when it is installed but has no MCP
  config file yet (its config directory is present), instead of dropping
  a first-time MCP user to the manual snippet. It creates the file in
  that case.
- Cursor project scope (`.cursor/mcp.json`) alongside the global Cursor
  config.

### Changed

- The registration step states up front that it only adds an `omnicord`
  entry, leaves everything else as-is, and backs up the original first.

### Fixed

- The owner-protection message used naive past tense, so a ban read
  "cannot be baned." It now reads "banned," with correct forms for kick
  and timeout.
- If a client config file is not valid JSON, the wizard leaves it
  untouched and prints the snippet to paste by hand, instead of failing.

## 1.0.2 (2026-06-12)

Corrects the mcpName casing to match the GitHub namespace exactly
(io.github.OrygnsCode), which the registry validates case-sensitively.

## 1.0.1 (2026-06-12)

Registry metadata for the official MCP registry listing.

### Added

- The mcpName field in package.json and a server.json, both required by
  registry.modelcontextprotocol.io to verify that the npm package and
  the registry listing describe the same server.

## 1.0.0 (2026-06-12)

The public launch. Omnicord is published to npm as `@orygn/omnicord`,
and the repository is public under the Elastic License 2.0.

### Added

- The npx install path is the documented quick start: one command from
  nothing to the setup wizard.
- A macOS runner in CI alongside Linux and Windows.
- CI and npm version badges in the README.

## 0.8.4 (2026-06-11)

Wizard polish and a stable data home for installed copies.

### Added

- Installed copies (npx, global installs) now keep the token and saved
  data in a `.omnicord` folder in the user profile instead of inside the
  package directory, so they survive npm cache cleans and version
  upgrades. Source checkouts keep everything next to package.json as
  before. The server reads the profile location as its final .env
  fallback, and a troubleshooting entry covers cache-clean recovery.
- The wizard opens with a proper banner and uses color when the output
  is a terminal: green and red live-check results, highlighted step
  headers, dimmed hints and defaults. Color turns itself off for piped
  output and NO_COLOR, so scripted runs see plain text.

### Changed

- The client registration step now defaults to the client the wizard
  actually detected on the machine instead of the print-a-snippet
  fallback, with a hint that pressing Enter is the right move when
  unsure.
- The restart instruction moved into the closing summary as an explicit
  two-step list (fully restart the client, then ask for a setup check),
  because it was getting lost in the flow.
- The README was rebuilt around a capability table, a how-it-works
  section, and the safety model, with badges and a documentation index.

## 0.8.3 (2026-06-11)

AutoMod keyword presets, so a model asked to build a slur filter no longer
has to write the word list itself.

### Added

- create_automod_rule now supports the keyword_preset trigger with
  Discord's maintained word lists (profanity, sexual_content, slurs), so
  no word list ever needs to be written or generated. The description
  steers models to prefer the slurs preset for hate-speech filtering.
- allow_list support on keyword and keyword_preset rules for exempting
  words.
- list_automod_rules now reports presets and allow lists on existing
  rules.
- Discord's constraints are enforced with clear errors: no timeout
  action on spam or keyword_preset rules, presets only on the preset
  trigger, and no mixing custom keywords into preset rules.

### Changed

- The wizard's Full Administrator invite option no longer frames itself
  as only for throwaway servers; it now notes that the safety gate
  confirms destructive actions at every permission level. Matching
  updates in getting-started and SECURITY.md.

## 0.8.2 (2026-06-11)

Tool-description polish for model comprehension, grounded in current
tool-use guidance. No behavior change; descriptions only.

### Changed

- Disambiguated the tool clusters most likely to cause wrong-tool
  selection, each now naming its alternatives: the three senses of
  "events" (create_event for scheduled community events, subscribe_events
  for live activity, schedule_message for timed messages), the send family
  (send_message, send_dm, send_webhook_message, schedule_message), member
  lookup (search_members, list_members, get_member, get_role_members,
  find), threads versus forum posts, and the audit log versus live events.
- Descriptions now lead with what the tool does, the highest-signal first.
- Documented the description conventions in the tool catalog so future
  tools stay consistent.

## 0.8.1 (2026-06-11)

Security self-audit against the OWASP MCP Top 10. Findings and the full
posture are documented in SECURITY.md. npm audit reports zero
vulnerabilities.

### Fixed

- Path traversal (high): a record id used by the saved-blueprint and
  scheduled-message stores flowed into a filesystem path, so a crafted id
  could reference a file outside the store. Both stores now validate that
  every id is exactly sixteen lowercase hex characters before building any
  path, and delete paths refuse a malformed id without touching disk.
- Mention safety (medium): native polls and new forum posts did not
  suppress mentions the way every other send path does. All message
  creation now suppresses mentions unless a caller deliberately opts in,
  so an injected payload cannot become a mass-ping.
- Resource bound (low): the number of concurrent event subscriptions is
  now capped, alongside the existing per-subscription buffer cap.

### Added

- SECURITY.md: threat model, OWASP MCP Top 10 mapping, an adversarial
  review of the confirmation gate, and operator guidance.

## 0.8.0 (2026-06-11)

33 new tools (148 total).

### Added

- Messaging: get_message, send_dm (gracefully handles closed DMs),
  bulk_delete_messages (filtered, gated, respects the 14-day limit),
  crosspost_message, and a persistent message scheduler (schedule, list,
  cancel) that catches up anything due during downtime.
- Member administration: update_member (nickname and voice state, with
  the bot's own nickname routed correctly), disconnect_member,
  remove_role, get_member_permissions, and list_voice_members backed by a
  gateway voice-state cache.
- Channel permissions: get, set, and clear overwrites; lock and unlock;
  and explain_permissions, which answers whether an actor can do
  something and why through the full role and overwrite chain.
- Structure: get_channel, clone_channel, clone_role, reorder_channels,
  reorder_roles, follow_announcement_channel, and bulk_update_roles with
  a member filter and the confirmation gate.
- Stage instances: list, start, update, end.
- Roster: list_servers, list_members, get_role_members.
- Diagnostics: get_rate_limit_status, backed by a live observer on the
  request layer.

### Fixed

- update_member now sets the bot's own nickname through the correct
  endpoint instead of failing with a 403.
- remove_role and bulk_update_roles now match assign_role's hierarchy
  rule (warn on an equal-position role rather than hard-refusing), which
  matches how Discord actually treats an administrator bot.

## 0.7.0 (2026-06-11)

The blueprint store: 6 new tools, bringing the total to 120, and
completing the builder's config-as-code story.

### Added

- A local blueprint store (flat JSON files, location configurable with
  OMNICORD_DATA_DIR): save, list, fetch by name or ID, and gated delete.
- export_server_blueprint: snapshot any live server into a portable
  blueprint. Permission overwrites are decompiled back into the
  blueprint's visibility model where they fit, with honest warnings
  where they do not; children synced to their category's privacy export
  unmarked. Exports always validate against the blueprint schema, and
  re-applying an export to the same server creates nothing, which the
  acceptance suite proves on every run.
- diff_blueprint: drift detection between a saved design and the live
  server. Reports what is missing, what changed (down to the field), and
  what exists that the design never mentioned.

## 0.6.1 (2026-06-11)

Fixes for flaky networks and a few error messages.

### Fixed

- Network-level failures (connection timeouts, resets, DNS trouble) now
  come back as a readable envelope with a retry hint instead of raw
  undici stack noise. The model retried correctly even with the noise;
  now it does not have to guess.
- Creating a thread from a system notice (like a join message) explains
  that Discord forbids it and suggests picking a regular message, rather
  than surfacing bare error 50068.
- The onboarding description claimed Discord enforces seven default
  channels; the live test showed the API accepts fewer, so the
  description now matches observed behavior.
- The welcome screen acceptance check now accepts both legitimate
  states: configured data persists even after Community is disabled.

## 0.6.0 (2026-06-10)

Community management and the expression set completed: 9 new tools,
bringing the total to 114.

### Added

- Community enablement: update_server can now turn the Community feature
  on and off, handling Discord's prerequisites (rules channel, updates
  channel, notification and filter settings) in one call.
- Full onboarding configuration: prompts with channel and role granting
  options, default channels, modes, and the enabled state, with names
  resolved up front and Discord's seven-channel constraint documented in
  the tool itself.
- Stickers: list, upload from an image URL (png, apng, or gif at 320 by
  320 and up to 512 KB, as multipart), edit metadata, gated delete.
- Soundboard: list, upload from an audio URL (mp3 or ogg up to 512 KB
  and 5.2 seconds, as a base64 data URI), rename and volume control,
  gated delete, with optional emoji labels resolved like reactions.
- The acceptance suite now enables Community on the live test server,
  exercises announcement channels, the welcome screen, and onboarding
  for real, then reverts everything; sticker and sound uploads run from
  assets the suite generates byte by byte and serves over loopback.

## 0.5.0 (2026-06-10)

Server settings and identity: 15 new tools, bringing the total to 105.

### Added

- Server editing: name, description, verification level, AFK behavior,
  and the system channel, each preflighted and reported field by field.
- Widget, welcome screen, and onboarding tools, with honest errors where
  Discord requires the Community feature instead of raw status codes.
- Integrations: list what is installed and remove one through the
  confirmation gate.
- Server templates: create a discord.new snapshot, list, sync to the
  current structure, and gated deletion.
- Member pruning with Discord's own exact preview count as the gate
  preview, and a clear message when Discord's per-guild execution
  allowance (a few per several minutes) is used up rather than a silent
  multi-minute wait.
- Bot presence control over the live gateway: status dot and custom
  status text.

## 0.4.0 (2026-06-10)

Threads, forums, and AutoMod: 20 new tools, bringing the total to 90.

### Added

- Threads: create standalone, private, or branched from a message; list
  active and archived; rename, archive, lock, slowmode; membership
  management; gated deletion with archiving suggested as the reversible
  alternative.
- Forums: tagged posts with replies, tag filtering, pinning within the
  forum, retagging, and full tag management on the channel (create,
  rename, moderated flag, gated removal).
- AutoMod: keyword (with regex), spam, and mention-flood rules with
  block, alert, and timeout actions, running on Discord's own
  infrastructure around the clock; enable, disable, edit, and gated
  deletion.
- Channel resolution now falls back to a direct ID lookup, so threads,
  forum posts, and just-created channels resolve everywhere a channel
  parameter is accepted.

## 0.3.0 (2026-06-10)

The gateway: the bot is online, and it can watch the server in real time.

### Added

- A live gateway connection, on by default whenever a token is set
  (disable with OMNICORD_GATEWAY=off). The bot's presence shows online
  while Omnicord runs. Requested intents are computed from what the
  Developer Portal actually has enabled, so a disallowed-intent
  disconnect cannot happen.
- Real-time event subscriptions: subscribe_events records messages,
  joins and leaves, reactions, channel and role changes, bans, and voice
  movement into a per-subscription buffer (500 events, oldest dropped
  and counted); get_recent_events drains it; list and unsubscribe round
  it out. Events from bots are filtered out unless asked for. Channel
  filtering supported.
- Gateway state in diagnostics: get_bot_info reports it and
  run_setup_check explains it, including the off and error cases. A
  gateway failure never breaks REST tools.

### Changed

- Node 20 or newer is now required, in line with the gateway library.

## 0.2.0 (2026-06-10)

Engagement and community: 26 new tools, bringing the total to 66.

### Added

- Reactions: add several at once, remove own or others', gated clearing,
  and reaction listings. Custom emoji resolve by bare name, full mention,
  or pasted character.
- Native polls: create with up to ten answers and a 32 day maximum
  duration, read live tallies, end own polls early.
- Custom emojis: list with usage syntax, upload from an image URL within
  Discord's 256 KB limit, rename, gated delete.
- Invites: create with deliberate defaults (24 hour expiry unless never
  is asked for explicitly), inspect any code, list, gated revocation.
- Webhooks: create with optional avatar, list without ever exposing
  tokens, post through with display name and avatar overrides, move and
  rename, gated delete.
- Scheduled events: voice, stage, and external events with lifecycle
  transitions (start, end), attendee listings, and gated cancellation.

## 0.1.0 (2026-06-10)

First feature-complete core, developed and verified against a live test
server end to end.

### Added

- 40 tools across six groups: diagnostics (setup check with live intent
  detection), reads (server overview, channels, roles, messages with
  bounded search, members, the universal name resolver), writes (messages
  with embeds and mention safety, channels, roles with vetted permission
  presets), the server builder (blueprint validation, staged plans,
  dependency-ordered execution with permission overwrite compilation),
  management (channel and role updates, gated deletes, message edit and
  pins), and moderation (timeout, kick, ban including ban by ID, bulk ban,
  ban list, audit log with readable action names).
- Confirmation gate for destructive operations: first call previews and
  issues a single-use token bound to the exact action; only the repeated
  call with that token executes. Safe mode is on by default.
- Permission preflight engine implementing Discord's resolution rules,
  with hierarchy, owner, and self protection checked before the API is
  ever asked.
- Two transports: stdio for desktop MCP clients, and Streamable HTTP with
  strict security defaults (refuses non-loopback binds without a bearer
  token, constant-time token comparison, origin and host validation
  against DNS rebinding, public health endpoint).
- Interactive setup wizard (omnicord init): masked token input, live
  token and intent validation, invite URL generation with a
  least-privilege default, and client config writing with backups for
  Claude Desktop (including the Microsoft Store build), Cursor, Windsurf,
  and project-level Claude Code.
- Test suites: pure-logic unit checks, stdio protocol smoke, HTTP
  transport and security smoke, and a self-cleaning live acceptance run
  against a real Discord server.
