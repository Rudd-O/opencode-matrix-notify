# AGENTS.md

Single-file OpenCode **V2** server plugin (`matrix-notify.js`) that posts Matrix notifications for session events. No dependencies, no build step. `README.md` is the detailed user-facing doc — update it whenever behavior changes.

## Deployed copy ≠ repo file

- The live plugin is a **copy** at `~/.config/opencode/plugins/matrix-notify.js`. Editing the repo file does not affect the running OpenCode; sync with `cp matrix-notify.js ~/.config/opencode/plugins/` (the plugin watcher reloads automatically — no restart needed).
- This machine runs OpenCode with that plugin loaded. **Do not** drop temporary/debug plugins or modify anything under `~/.config/opencode/` or `~/.local/share/opencode/` while the user is active — the plugins dir is watched, and changes load into the running service immediately.

## Testing

A self-contained test suite (`test/matrix-notify.test.mjs`, no dependencies, no network) covers every notification branch, child-session and user-interrupt skipping, config-directory resolution (`OPENCODE_CONFIG_DIR` / `XDG_CONFIG_HOME` / default), the Matrix login + auto-join + token-cache flow, `logOnly`, and incomplete-config handling. The Matrix API is mocked and all files land in scratch directories, so it is safe to run while OpenCode is live:

```sh
make test                    # or:
node test/matrix-notify.test.mjs
```

Requires Node.js >= 18.


## Commands

- `make test` — syntax check + full suite (`test/matrix-notify.test.mjs`). Node >= 18, no deps, no network (Matrix API is mocked). Safe to run while OpenCode is live.
- No per-test runner: the test file's `main` block lists named `test*()` functions — comment the others out to run one scenario.
- No lint/format/typecheck setup exists; don't add one without asking.

## Codebase notes (verified against OpenCode 2.3.2)

- The plugin API is V2-only (`ctx.event.subscribe`). Event payloads arrive in `event.data` (code also falls back to `event.properties` for V1 shape). The authoritative V2 event list is the `V2Event` schema in <https://opencode.ai/docs/openapi.json> — it is **not** in this repo.
- V2 payload quirks that the code depends on: `form.created` nests the session ID (`{form: {sessionID, title, fields}}`); `session.created` is flat (`{sessionID, parentID, …}`); `permission.asked` uses `action`/`resources` (the handler still reads legacy field names — see `TODO.md`).
- `question.asked` is a dead V1 name kept intentionally; it only causes a harmless `ignoring unknown event types` log line at load. Don't "clean it up" without updating the README.
- Config dir resolution mirrors the OpenCode server itself: `OPENCODE_CONFIG_DIR` → `XDG_CONFIG_HOME/opencode` → `~/.config/opencode` (`resolveConfigDir`). Env vars are read from the **server process**.
- Module-level path constants are evaluated at import time. Tests get a fresh module instance per env scenario via a query-string cache-bust on the import URL — keep that pattern if you add env-dependent tests.
- Test hygiene (the suite must stay safe next to a live OpenCode): all fs writes inside `mkdtemp` scratch dirs, redirect `TMPDIR` so plugin lock files can't collide with the live instance, restore env with the `setEnv` helper.
- No `package.json` on purpose — installation is copying the single `.js` file into a plugins dir.

## TODO.md

Has open to-do items with rationale and sometimes detailed specs.

Check it before starting work (several items are deliberate, not bugs), and delete items as their finished work lands.

## CHANGES.md

Any changes you made must be listed there as brief bullet points.  The subheadings of the file correspond to the release version of the program (or "Unreleased" at the top for changes not yet released).

## Release process

1. Run tests.
2. Verify TODO.md has no completed items.
3. Verify CHANGES.md is updated with latest changes.
4. Verify user documentation in README.md is still valid.
5. Verify no credentials are in any files on the repo.
6. Commit anything that needs to be committed.
7. Tag version with `v<MAJOR>.<MINOR>.<MICRO>`.  Use plain unannotated tags.
8. Push master branch to `origin` and push tags.
