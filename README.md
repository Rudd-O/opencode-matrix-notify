# OpenCode Matrix Notify

A single-file [OpenCode](https://opencode.ai) plugin that pings you on **Matrix** whenever an OpenCode session needs your attention — when a turn finishes, fails, gets interrupted, or when the agent is waiting for a permission or a question.

Run OpenCode in the background (or step away from a long session) and still know, from your phone or desktop client, that something needs you.

## How it works

`matrix-notify.js` is an OpenCode **server plugin**: it runs inside OpenCode's background service, subscribes to the server's event stream, and posts a plain-text `m.room.message` to a Matrix room of your choice using the standard Matrix Client-Server API (v3).

- It handles Matrix authentication itself: password login on first use, with the access token cached locally. An expired token (HTTP 401) triggers an automatic re-login.
- If you configure a room **alias** (`#name:server`), the plugin joins the room automatically on first use. If you configure a room **ID** (`!id:server`), the account must already be a member.
- It retries on rate limits (HTTP 429) with backoff, and uses file locks in your temp directory so multiple OpenCode processes/sessions can't deliver the same event twice.

### What you get notified about

| OpenCode event | When it fires | Matrix message |
| --- | --- | --- |
| `session.execution.succeeded` | A turn finished successfully | `[project] OpenCode finished and is waiting for your input.` |
| `session.execution.failed` | A turn ended with an error | `[project] OpenCode stopped due to an error (short error message).` |
| `session.execution.interrupted` | A turn was interrupted, **except** when you interrupted it yourself (`reason: user`) | `[project] OpenCode turn was interrupted (reason).` |
| `permission.asked` | A tool or action is waiting for your permission | `[project] Permission needed: <action>` |
| `form.created` | The agent asks you a question (V2 question mechanism; the legacy V1 name `question.asked` is also watched) | `[project] OpenCode has a question for you: <question>` |

Every message is prefixed with the name of the project directory the session runs in, plus the session title when available, e.g.

```
[myapp — Fix the login bug] OpenCode finished and is waiting for your input.
```

Notes:

- **Sub-agents (child sessions)**: finished/failed/interrupted events from child sessions are skipped, so you don't get a message for every sub-agent turn. Permission requests are notified even when they come from a sub-agent.
- Manually interrupting a turn (e.g. `Ctrl+C` in the TUI) does **not** notify; interruptions caused by other reasons (`shutdown`, `superseded`, `inactivity`) do.
- The plugin is only active while the OpenCode background service is running. If OpenCode is shut down completely, no notifications are sent.

## Requirements

- OpenCode **V2** (tested with 2.3.2)
- A Matrix homeserver (Synapse, Conduit, Dendrite, …) reachable over HTTP(S) from the machine running OpenCode
- A Matrix account with a password — ideally a **dedicated bot account** created for this purpose
- The account must be able to access the target room (see setup below)

## Installation

The plugin is a single ES-module JavaScript file — no build step, no dependencies. OpenCode discovers `.js`/`.ts` files in its plugin directories automatically, so there is nothing to add to `opencode.json`.

### Global (recommended)

Installs the plugin for every project on your machine:

```sh
make install
# or:
#   mkdir -p ~/.config/opencode/plugins
#   cp matrix-notify.js ~/.config/opencode/plugins/
```

### Per-project

Only active while OpenCode is used in that project:

```sh
mkdir -p .opencode/plugins
cp matrix-notify.js .opencode/plugins/
```

OpenCode watches the plugin directories and reloads automatically — no restart needed. To force a reload:

```sh
opencode service restart
```

### Verify it loaded

Check the OpenCode log for the plugin being loaded:

```sh
grep "loading plugin.*matrix-notify" ~/.local/share/opencode/log/opencode.log | tail -1
```

You may also see this warning:

```
ignoring unknown event types pluginID=matrix-notify types=["question.asked"]
```

That is **expected and harmless** — `question.asked` is a legacy event name the plugin keeps watching for compatibility. See [Compatibility notes](#compatibility-notes).

## Setting up the Matrix side

1. **Create a Matrix account for the bot.** Prefer a dedicated user (e.g. `@opencode:example.org`) over using your personal account. Use your homeserver's normal signup, or an admin tool such as `register_new_matrix_user` (Synapse).
   - If your homeserver requires 2FA for password logins, create an **app password** for the bot and use it in the config — it works with the standard password login type.
2. **Create a room** for the notifications (e.g. `#opencode`), and **add the bot** to it as a member (`/invite @bot-user-account:server.name`).  *Do not enable encryption on the room.*
3. Note down the room's **alias** (`#opencode:example.org`) — preferred, because the plugin will join the room automatically on first use. Alternatively use the room's **ID** (`!abc123…:example.org`), in which case the bot must already be a member (step 2 is mandatory).

You can find both in any Matrix client: the alias is shown as `#name:server`, and the room ID is visible in the room's settings/identity.

## Configuration

Create the config file inside the OpenCode config directory. The plugin resolves that directory exactly the way OpenCode itself does, so it always finds the same place OpenCode keeps its config:

```
$OPENCODE_CONFIG_DIR/matrix-notify.json      (if OPENCODE_CONFIG_DIR is set)
$XDG_CONFIG_HOME/opencode/matrix-notify.json (if XDG_CONFIG_HOME is set)
~/.config/opencode/matrix-notify.json        (default)
```

In the common case that is simply `~/.config/opencode/matrix-notify.json`.

```json
{
  "homeserverUrl": "https://matrix.myserver.org",
  "roomId": "#opencodesessions:myserver.org",
  "userName": "@opencodebot:myserver.org",
  "password": "s3cret"
}
```

| Field | Required | Description |
| --- | --- | --- |
| `homeserverUrl` | yes | Full URL of your Matrix homeserver, e.g. `https://matrix.example.org`. A trailing slash is fine. |
| `roomId` | yes | Room alias `#name:server` (joined automatically) or room ID `!id:server` (the account must already be a member). |
| `userName` | yes | The Matrix user, preferably the full MXID `@localpart:server`. The bare local part (with or without `@`) also works. |
| `password` | yes | Password (or app password) for that user. |
| `logOnly` | no | When `true`, messages are **not** sent; they are only written to the OpenCode log. Useful for testing the wiring before anything reaches your room. Defaults to `false`. |

All four required fields must be present, otherwise every message is skipped with a `Matrix config incomplete` log entry.

**Security notes**

- The file contains a password: lock it down with `chmod 600` on `matrix-notify.json` (in your config directory).
- The cached access token is written to `.matrix-session.json` in the same config directory, with mode `0600`.
- Consider a dedicated bot account (as above) so you can revoke its access independently of your personal account.

The config is re-read on every message, so **edits take effect immediately** — no restart. Changing the homeserver, user, or room automatically re-authenticates (the cached token only applies when all three match).

## Usage

There is nothing to run. With the plugin installed and configured, every OpenCode session is observed:

- Start OpenCode as you normally do (TUI, Desktop, or headless `opencode run` / background service).
- When an event from the table above occurs, a message appears in your configured Matrix room, prefixed with the project directory name (and session title).
- Because a global plugin instance runs per project location, you can receive notifications from **all** projects you run — the `[project]` prefix tells you which one needs you.

### Files the plugin manages

All paths below are in your OpenCode config directory (see [Configuration](#configuration)).

| Path | Purpose |
| --- | --- |
| `matrix-notify.json` | Your configuration (you create this). |
| `.matrix-session.json` | Cached Matrix access token + resolved room ID. Created automatically (mode `0600`); delete it to force a fresh login. |
| `${TMPDIR:-/tmp}/opencode-matrix-notify-locks/` (outside the config dir) | File locks used for event de-duplication and login serialization. Created and pruned automatically (stale locks older than 2 minutes are removed). |

## Verifying the setup

1. Set `"logOnly": true` in the config and trigger an event — the easiest is to let a normal session turn finish, or to start one that asks for a tool permission.
2. Check the log for the suppressed message:

   ```sh
   grep "matrix-notify" ~/.local/share/opencode/log/opencode.log | tail
   ```

   You should see `logOnly enabled; Matrix message suppressed` with the message body.
3. Remove `logOnly` (or set it to `false`) and trigger the event again — the message should now appear in your Matrix room.
4. For a real login test, delete `.matrix-session.json` from your config directory and let the plugin log in again; the log will show `Logging into Matrix to acquire persistent access token`.

## Troubleshooting

All diagnostic output goes to the OpenCode log (`~/.local/share/opencode/log/opencode.log`); filter with `grep "matrix-notify"`.

| Symptom (log entry) | Cause / fix |
| --- | --- |
| `Failed to read config file` | `matrix-notify.json` is missing or contains invalid JSON. Fix the file — it is re-read on every send. |
| `Matrix config incomplete; message skipped` | One of `homeserverUrl`, `roomId`, `userName`, `password` is missing. |
| `Matrix login failed (401)` | Wrong username or password. Note the user is sent as the part before `:` (e.g. `@opencode:example.org` → `opencode`). |
| `Matrix login failed (403/404)` | Homeserver URL wrong, or the server rejects password logins (check app passwords / login types in your Synapse config). |
| `Failed to join room … (403)` | The room is invite-only or the bot isn't allowed to join. Invite the bot to the room first; once it's a member the plugin won't need to join again (the resolved room ID is cached). |
| `Matrix API error … 403` | The bot is not a member of the room. If you used a room ID (`!…`) it must already be a member. |
| `Matrix rate limited (429), retrying after backoff` | Transient — the plugin waits (up to 15 s, max 2 retries). Repeated occurrences mean your bot is hitting homeserver limits. |
| `Stored Matrix token rejected (401); clearing cache and re-authenticating` | Normal self-healing behavior — the token expired and a fresh login is performed automatically. |
| `ignoring unknown event types … question.asked` | Expected, see [Compatibility notes](#compatibility-notes). |
| No notifications at all, but OpenCode is running | Make sure the plugin file is in a discovered plugin directory (`~/.config/opencode/plugins/` or `.opencode/plugins/`), check the log for the `loading plugin` line, and verify the config. Also remember: notifications only happen while the OpenCode service is up. |
| The plugin finds no config although one exists | The config is looked up in OpenCode's own config directory (`$OPENCODE_CONFIG_DIR`, then `$XDG_CONFIG_HOME/opencode`, then `~/.config/opencode`). Note that these variables are read from the **server process** — set them where the OpenCode service runs. |

## Compatibility notes

This plugin targets OpenCode **V2** and was tested with version 2.3.2. A few details worth knowing:

- **Question notifications use `form.created`.** In OpenCode V2, questions posed to the user are delivered as `form.created` events (payload `{ form: { sessionID, title, fields } }`). The plugin handles them and uses the form title as the question text. The legacy V1 name `question.asked` is still watched for compatibility — on current V2 releases it never fires and only produces the harmless `ignoring unknown event types` log entry at startup.
- **Config directory.** The plugin resolves its config directory the same way the OpenCode server does (`$OPENCODE_CONFIG_DIR`, then `$XDG_CONFIG_HOME/opencode`, then `~/.config/opencode`), so it follows whatever OpenCode itself uses.
- **Permission details.** The V2 `permission.asked` payload carries `action` and `resources`; the plugin currently renders the permission label generically (`Permission needed: action`) because it looks for the older field names. The notification still fires; only the detail is coarse.
- **Session scoping.** On V2 the plugin instance is not bound to a single session (`ctx.session.id` is a V1 concept), so events from any session the server handles are eligible for notification — combined with the file-based de-duplication lock, this is what allows a global install to cover all projects without double-posting.

## Uninstalling

```sh
# remove the plugin (global or per-project copy)
rm ~/.config/opencode/plugins/matrix-notify.js

# optional: remove config and cached token
rm ~/.config/opencode/matrix-notify.json ~/.config/opencode/.matrix-session.json

# optional: remove lock files
rm -rf "${TMPDIR:-/tmp}/opencode-matrix-notify-locks"
```

If you also created a dedicated bot account for this, revoke its access from your homeserver and delete the room membership.

## Developments

See [AGENTS.md](./AGENTS.md).

## Project layout

```
opencode-matrix-notify/
├── README.md                      ← this file
├── TODO.md                        ← known follow-ups
├── Makefile                       ← `make test`
├── matrix-notify.js               ← the entire plugin (single file, no dependencies)
└── test/
    └── matrix-notify.test.mjs     ← test suite (mocked Matrix API)
```
