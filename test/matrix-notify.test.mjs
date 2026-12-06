#!/usr/bin/env node
/**
 * Self-contained tests for matrix-notify.js — no dependencies, no network.
 *
 *   make test                        # or:
 *   node test/matrix-notify.test.mjs
 *
 * The Matrix homeserver is mocked by stubbing global.fetch, and the plugin's
 * config directory is redirected to a scratch directory (OPENCODE_CONFIG_DIR /
 * XDG_CONFIG_HOME / TMPDIR), so the suite never touches your real OpenCode
 * configuration — it is safe to run while OpenCode is live.
 *
 * Requires Node.js >= 18.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const PLUGIN_URL = new URL("../matrix-notify.js", import.meta.url);

// ---------------------------------------------------------------- framework

let passed = 0;
let failed = 0;

function check(name, cond, extra = "") {
  if (cond) {
    passed++;
    console.log(`  ok    ${name}`);
  } else {
    failed++;
    console.error(`  FAIL  ${name}${extra ? ` — ${extra}` : ""}`);
  }
}

function section(name) {
  console.log(`\n${name}`);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(pred, timeoutMs, what) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return;
    await sleep(20);
  }
  check(`waited for ${what}`, false, `timed out after ${timeoutMs} ms`);
}

function freshScratch() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "matrix-notify-test-"));
  return { dir, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

/** Set env vars (undefined = delete); returns a restore function. */
function setEnv(vars) {
  const saved = {};
  for (const [k, v] of Object.entries(vars)) {
    saved[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  return () => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };
}

/**
 * Import a fresh module instance. A unique query string bypasses the ESM
 * module cache, so the module-level constants (config paths, lock dir) are
 * re-evaluated against the current environment.
 */
async function loadPlugin() {
  return await import(`${PLUGIN_URL.href}?t=${Date.now()}-${Math.random()}`);
}

/** Mocked Matrix homeserver: records every call, answers login/join/send. */
function mockMatrix() {
  const calls = [];
  const handler = async (url, opts = {}) => {
    calls.push({ url: String(url), method: opts.method, body: opts.body ? JSON.parse(opts.body) : null });
    if (String(url).includes("/login"))
      return { ok: true, status: 200, json: async () => ({ access_token: "tok123" }), text: async () => "" };
    if (String(url).includes("/join/"))
      return { ok: true, status: 200, json: async () => ({ room_id: "!resolved:fake.local" }), text: async () => "" };
    return { ok: true, status: 200, json: async () => ({}), text: async () => "" };
  };
  const sent = () =>
    calls
      .filter((c) => c.method === "PUT" && c.url.includes("/send/m.room.message/"))
      .map((c) => c.body.body);
  return { handler, calls, sent };
}

/** Fake plugin context: event stream, session lookup, log collector. */
function makeCtx(events, projectDir) {
  let i = 0;
  const logs = [];
  return {
    logs,
    location: { directory: projectDir },
    session: { get: async () => ({ data: { title: "Fix the login bug" } }) },
    event: {
      subscribe: async function* () {
        while (i < events.length) {
          yield events[i++];
          await sleep(10);
        }
      },
    },
    log: {
      info: (m, meta) => logs.push(["info", m, meta]),
      warn: (m, meta) => logs.push(["warn", m, meta]),
      error: (m, meta) => logs.push(["error", m, meta]),
    },
  };
}

// ------------------------------------------------------------------- tests

async function testResolveConfigDir(mod) {
  section("resolveConfigDir() unit checks");
  const rc = mod.resolveConfigDir;

  let restore = setEnv({ OPENCODE_CONFIG_DIR: "/custom/dir", XDG_CONFIG_HOME: "/xdg" });
  check("OPENCODE_CONFIG_DIR wins", rc() === "/custom/dir", rc());
  restore();

  restore = setEnv({ OPENCODE_CONFIG_DIR: "", XDG_CONFIG_HOME: "/xdg" });
  check("empty OPENCODE_CONFIG_DIR falls through to XDG", rc() === "/xdg/opencode", rc());
  restore();

  restore = setEnv({ OPENCODE_CONFIG_DIR: undefined, XDG_CONFIG_HOME: "relative/path" });
  check("relative XDG_CONFIG_HOME (OpenCode semantics)", rc() === "relative/path/opencode", rc());
  restore();

  restore = setEnv({ OPENCODE_CONFIG_DIR: undefined, XDG_CONFIG_HOME: undefined });
  check("default is ~/.config/opencode", rc() === path.join(os.homedir(), ".config", "opencode"), rc());
  restore();
}

async function testFullFlow() {
  section("A: full notification flow (config via OPENCODE_CONFIG_DIR)");
  const scratch = freshScratch();
  const configDir = path.join(scratch.dir, "opencode");
  fs.mkdirSync(configDir, { recursive: true });
  fs.writeFileSync(
    path.join(configDir, "matrix-notify.json"),
    JSON.stringify({
      homeserverUrl: "http://fake.local",
      roomId: "#test:fake.local",
      userName: "bot:fake.local",
      password: "pw",
    })
  );
  const lockDir = path.join(scratch.dir, "locks");
  fs.mkdirSync(lockDir, { recursive: true });

  const restore = setEnv({ OPENCODE_CONFIG_DIR: configDir, XDG_CONFIG_HOME: undefined, TMPDIR: lockDir });
  const matrix = mockMatrix();
  globalThis.fetch = matrix.handler;

  const events = [
    { type: "session.created", data: { sessionID: "ses_root" } },
    { type: "session.created", data: { sessionID: "ses_child", parentID: "ses_root" } },
    { type: "form.created", data: { form: { id: "form1", sessionID: "ses_root", title: "Which database to use?", fields: [] } } },
    { type: "question.asked", data: { sessionID: "ses_root", questions: [{ question: "Legacy question?" }] } },
    { type: "permission.asked", data: { id: "perm1", sessionID: "ses_root", action: "shell", resources: ["npm test"] } },
    { type: "session.execution.succeeded", data: { sessionID: "ses_root" } },
    { type: "session.execution.succeeded", data: { sessionID: "ses_child" } }, // child: skip
    { type: "session.execution.failed", data: { sessionID: "ses_root", error: { type: "x", message: "boom failed" } } },
    { type: "session.execution.interrupted", data: { sessionID: "ses_root", reason: "user" } }, // skip
    { type: "session.execution.interrupted", data: { sessionID: "ses_root", reason: "shutdown" } },
  ];
  const ctx = makeCtx(events, "/home/user/Projects/demo-app");

  const mod = await loadPlugin();
  check("module reads config from OPENCODE_CONFIG_DIR", mod.CONFIG_PATH === path.join(configDir, "matrix-notify.json"), mod.CONFIG_PATH);
  const cleanup = mod.default.setup(ctx);
  await waitFor(() => matrix.sent().length === 6, 5000, "6 Matrix messages");
  cleanup();
  await sleep(50);

  const expected = [
    "[demo-app — Fix the login bug] OpenCode has a question for you: Which database to use?",
    "[demo-app — Fix the login bug] OpenCode has a question for you: Legacy question?",
    "[demo-app — Fix the login bug] Permission needed: action",
    "[demo-app — Fix the login bug] OpenCode finished and is waiting for your input.",
    "[demo-app — Fix the login bug] OpenCode stopped due to an error (boom failed).",
    "[demo-app — Fix the login bug] OpenCode turn was interrupted (shutdown).",
  ];
  check("exactly the 6 expected messages, in order (child + user-interrupt skipped)",
    JSON.stringify(matrix.sent()) === JSON.stringify(expected),
    JSON.stringify(matrix.sent()));

  const login = matrix.calls.find((c) => c.url.includes("/login"));
  check("one login, MXID localpart stripped", Boolean(login) && login.body.identifier.user === "bot",
    login ? JSON.stringify(login.body) : "no login call");
  check("one join (room alias resolved)", matrix.calls.filter((c) => c.url.includes("/join/")).length === 1);
  const puts = matrix.calls.filter((c) => c.url.includes("/send/m.room.message/"));
  const encodedRoom = encodeURIComponent("!resolved:fake.local");
  check("all sends target the resolved room ID", puts.length === 6 && puts.every((c) => c.url.includes(encodedRoom)));

  const cache = path.join(configDir, ".matrix-session.json");
  check("session cache written", fs.existsSync(cache));
  if (fs.existsSync(cache)) {
    const data = JSON.parse(fs.readFileSync(cache, "utf8"));
    check("cache stores token + resolved room",
      data.accessToken === "tok123" && data.resolvedRoomId === "!resolved:fake.local" && data.roomAlias === "#test:fake.local",
      JSON.stringify(data));
  }

  restore();
  scratch.cleanup();
}

async function testXdgResolution() {
  section("B: config via XDG_CONFIG_HOME");
  const scratch = freshScratch();
  const configDir = path.join(scratch.dir, "opencode");
  fs.mkdirSync(configDir, { recursive: true });
  fs.writeFileSync(
    path.join(configDir, "matrix-notify.json"),
    JSON.stringify({
      homeserverUrl: "http://fake.local",
      roomId: "!alreadymember:fake.local",
      userName: "bot:fake.local",
      password: "pw",
    })
  );

  const restore = setEnv({ OPENCODE_CONFIG_DIR: undefined, XDG_CONFIG_HOME: scratch.dir, TMPDIR: scratch.dir });
  const matrix = mockMatrix();
  globalThis.fetch = matrix.handler;

  const mod = await loadPlugin();
  check("CONFIG_PATH follows XDG_CONFIG_HOME", mod.CONFIG_PATH === path.join(configDir, "matrix-notify.json"), mod.CONFIG_PATH);

  const ctx = makeCtx(
    [{ type: "form.created", data: { form: { id: "f1", sessionID: "ses_root", title: "XDG question?", fields: [] } } }],
    "/home/user/Projects/demo-app"
  );
  const cleanup = mod.default.setup(ctx);
  await waitFor(() => matrix.sent().length === 1, 5000, "1 Matrix message");
  cleanup();
  await sleep(50);

  check("config was actually read from the XDG dir (message sent)",
    matrix.sent().length === 1 && matrix.sent()[0].includes("XDG question?"),
    JSON.stringify(matrix.sent()));
  check("room ID used as-is (no join)", matrix.calls.filter((c) => c.url.includes("/join/")).length === 0);

  restore();
  scratch.cleanup();
}

async function testDefaultResolution(mod) {
  section("C: default config dir (~/.config/opencode)");
  const restore = setEnv({ OPENCODE_CONFIG_DIR: undefined, XDG_CONFIG_HOME: undefined });
  const fresh = await loadPlugin();
  check("default CONFIG_DIR", fresh.CONFIG_DIR === path.join(os.homedir(), ".config", "opencode"), fresh.CONFIG_DIR);
  check("default CONFIG_PATH",
    fresh.CONFIG_PATH === path.join(os.homedir(), ".config", "opencode", "matrix-notify.json"),
    fresh.CONFIG_PATH);
  restore();
}

async function testLogOnly() {
  section("D: logOnly suppresses sending");
  const scratch = freshScratch();
  const configDir = path.join(scratch.dir, "opencode");
  fs.mkdirSync(configDir, { recursive: true });
  fs.writeFileSync(
    path.join(configDir, "matrix-notify.json"),
    JSON.stringify({
      homeserverUrl: "http://fake.local",
      roomId: "#test:fake.local",
      userName: "bot:fake.local",
      password: "pw",
      logOnly: true,
    })
  );

  const restore = setEnv({ OPENCODE_CONFIG_DIR: configDir, XDG_CONFIG_HOME: undefined, TMPDIR: scratch.dir });
  const matrix = mockMatrix();
  globalThis.fetch = matrix.handler;

  const mod = await loadPlugin();
  const ctx = makeCtx(
    [{ type: "form.created", data: { form: { id: "f1", sessionID: "ses_root", title: "Dry run?", fields: [] } } }],
    "/home/user/Projects/demo-app"
  );
  const cleanup = mod.default.setup(ctx);
  await sleep(300);
  cleanup();

  check("no message sent in logOnly mode", matrix.sent().length === 0, JSON.stringify(matrix.sent()));
  check("no login attempted in logOnly mode", matrix.calls.filter((c) => c.url.includes("/login")).length === 0);
  check("suppression logged", ctx.logs.some(([lvl, msg]) => lvl === "warn" && msg.includes("logOnly enabled")),
    JSON.stringify(ctx.logs));

  restore();
  scratch.cleanup();
}

async function testIncompleteConfig() {
  section("E: incomplete config skips the message");
  const scratch = freshScratch();
  const configDir = path.join(scratch.dir, "opencode");
  fs.mkdirSync(configDir, { recursive: true });
  fs.writeFileSync(
    path.join(configDir, "matrix-notify.json"),
    JSON.stringify({ homeserverUrl: "http://fake.local", roomId: "#test:fake.local", userName: "bot:fake.local" }) // no password
  );

  const restore = setEnv({ OPENCODE_CONFIG_DIR: configDir, XDG_CONFIG_HOME: undefined, TMPDIR: scratch.dir });
  const matrix = mockMatrix();
  globalThis.fetch = matrix.handler;

  const mod = await loadPlugin();
  const ctx = makeCtx(
    [{ type: "form.created", data: { form: { id: "f1", sessionID: "ses_root", title: "Never sent?", fields: [] } } }],
    "/home/user/Projects/demo-app"
  );
  const cleanup = mod.default.setup(ctx);
  await sleep(300);
  cleanup();

  check("no Matrix API calls at all", matrix.calls.length === 0, JSON.stringify(matrix.calls.map((c) => c.url)));
  check("skip logged", ctx.logs.some(([lvl, msg]) => lvl === "warn" && msg.includes("Matrix config incomplete")),
    JSON.stringify(ctx.logs));

  restore();
  scratch.cleanup();
}

// ------------------------------------------------------------------- main

(async () => {
  console.log("matrix-notify test suite");
  console.log(`plugin: ${PLUGIN_URL.href}`);

  const mod = await loadPlugin();
  await testResolveConfigDir(mod);
  await testFullFlow();
  await testXdgResolution();
  await testDefaultResolution(mod);
  await testLogOnly();
  await testIncompleteConfig();

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((err) => {
  console.error("test harness crashed:", err);
  process.exit(1);
});
