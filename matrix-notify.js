import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Mirror the OpenCode server's own config-directory resolution
// (OPENCODE_CONFIG_DIR override, then XDG_CONFIG_HOME, then ~/.config),
// so the plugin always finds the same directory OpenCode uses.
function resolveConfigDir() {
  const override = process.env.OPENCODE_CONFIG_DIR;
  if (override && override.trim() !== "") return override;
  const base = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config");
  return path.join(base, "opencode");
}

const CONFIG_DIR = resolveConfigDir();
const CONFIG_PATH = path.join(CONFIG_DIR, "matrix-notify.json");
const SESSION_CACHE_PATH = path.join(CONFIG_DIR, ".matrix-session.json");
const LOCK_DIR = path.join(os.tmpdir(), "opencode-matrix-notify-locks");

// Named exports exist for the test suite (test/matrix-notify.test.mjs);
// the OpenCode plugin loader only uses the default export.
export { resolveConfigDir, CONFIG_DIR, CONFIG_PATH, SESSION_CACHE_PATH };

function createLogger(ctx) {
  const write = (level, message, meta = {}) => {
    const log = ctx?.log;
    if (log && typeof log[level] === "function") {
      log[level](message, { plugin: "matrix-notify", ...meta });
      return;
    }
    if (log && typeof log.write === "function") {
      log.write(level, message, { plugin: "matrix-notify", ...meta });
      return;
    }
    const extra = Object.entries(meta)
      .map(([k, v]) => `${k}=${JSON.stringify(v)}`)
      .join(" ");
    const line = `timestamp=${new Date().toISOString()} level=${level.toUpperCase()} plugin=matrix-notify message=${JSON.stringify(message)}${extra ? ` ${extra}` : ""}`;
    (level === "error" || level === "warn" ? console.error : console.log)(line);
  };

  return {
    info: (msg, meta) => write("info", msg, meta),
    warn: (msg, meta) => write("warn", msg, meta),
    error: (msg, meta) => write("error", msg, meta),
  };
}

function acquireEventLock(key) {
  try {
    fs.mkdirSync(LOCK_DIR, { recursive: true });
    const safeName = key.replace(/[^a-zA-Z0-9._-]/g, "_");
    const lockFile = path.join(LOCK_DIR, `${safeName}.lock`);
    const fd = fs.openSync(lockFile, "wx");
    fs.closeSync(fd);

    const cutoff = Date.now() - 120_000;
    for (const entry of fs.readdirSync(LOCK_DIR)) {
      const full = path.join(LOCK_DIR, entry);
      try {
        if (fs.statSync(full).mtimeMs < cutoff) fs.unlinkSync(full);
      } catch {}
    }
    return true;
  } catch (err) {
    if (err.code === "EEXIST") return false;
    return true;
  }
}

async function withLoginLock(fn) {
  fs.mkdirSync(LOCK_DIR, { recursive: true });
  const lockFile = path.join(LOCK_DIR, "matrix-auth.lock");

  for (let i = 0; i < 40; i++) {
    try {
      const fd = fs.openSync(lockFile, "wx");
      fs.closeSync(fd);
      try {
        return await fn();
      } finally {
        try {
          fs.unlinkSync(lockFile);
        } catch {}
      }
    } catch (err) {
      if (err.code !== "EEXIST") return await fn();
      try {
        if (Date.now() - fs.statSync(lockFile).mtimeMs > 15_000) {
          fs.unlinkSync(lockFile);
          continue;
        }
      } catch {}
      await new Promise((r) => setTimeout(r, 250));
    }
  }
  return await fn();
}

function loadConfig(logger) {
  try {
    const raw = fs.readFileSync(CONFIG_PATH, "utf8");
    return JSON.parse(raw);
  } catch (err) {
    logger.error("Failed to read config file", { path: CONFIG_PATH, error: err.message });
    return null;
  }
}

function readSessionCache() {
  try {
    return JSON.parse(fs.readFileSync(SESSION_CACHE_PATH, "utf8"));
  } catch {
    return {};
  }
}

function writeSessionCache(data, logger) {
  try {
    fs.mkdirSync(path.dirname(SESSION_CACHE_PATH), { recursive: true });
    const tmpFile = `${SESSION_CACHE_PATH}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmpFile, JSON.stringify(data, null, 2), { mode: 0o600 });
    fs.renameSync(tmpFile, SESSION_CACHE_PATH);
  } catch (err) {
    logger.error("Failed to persist Matrix session token", {
      path: SESSION_CACHE_PATH,
      error: err.message,
    });
  }
}

function clearSessionToken(logger) {
  const existing = readSessionCache();
  delete existing.accessToken;
  writeSessionCache(existing, logger);
}

async function getAuthAndRoom(config, logger) {
  const baseUrl = config.homeserverUrl.replace(/\/$/, "");

  const initial = readSessionCache();
  if (
    initial.baseUrl === baseUrl &&
    initial.userName === config.userName &&
    initial.roomAlias === config.roomId &&
    initial.accessToken &&
    initial.resolvedRoomId
  ) {
    return {
      baseUrl,
      token: initial.accessToken,
      resolvedRoomId: initial.resolvedRoomId,
    };
  }

  return await withLoginLock(async () => {
    const cache = readSessionCache();
    let token =
      cache.baseUrl === baseUrl && cache.userName === config.userName ? cache.accessToken : null;
    let resolvedRoomId =
      cache.baseUrl === baseUrl && cache.roomAlias === config.roomId ? cache.resolvedRoomId : null;

    if (!token) {
      logger.info("Logging into Matrix to acquire persistent access token", {
        homeserver: baseUrl,
        userName: config.userName,
      });

      const localpart = config.userName.replace(/^@/, "").split(":")[0];
      const loginUrl = baseUrl + "/_matrix/client/v3/login";
      const loginRes = await fetch(loginUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          type: "m.login.password",
          identifier: {
            type: "m.id.user",
            user: localpart,
          },
          password: config.password,
          initial_device_display_name: "OpenCode Notifier",
        }),
      });

      if (!loginRes.ok) {
        const errText = await loginRes.text();
        throw new Error(`Matrix login failed (${loginRes.status}): ${errText}`);
      }

      const loginData = await loginRes.json();
      token = loginData.access_token;

      writeSessionCache(
        {
          baseUrl,
          userName: config.userName,
          roomAlias: config.roomId,
          accessToken: token,
          resolvedRoomId: resolvedRoomId || null,
        },
        logger
      );
    }

    if (!resolvedRoomId) {
      if (config.roomId.startsWith("#")) {
        const joinUrl = baseUrl + "/_matrix/client/v3/join/" + encodeURIComponent(config.roomId);
        const joinRes = await fetch(joinUrl, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: "Bearer " + token,
          },
          body: JSON.stringify({}),
        });

        if (!joinRes.ok) {
          const errText = await joinRes.text();
          throw new Error(`Failed to join room ${config.roomId} (${joinRes.status}): ${errText}`);
        }

        const joinData = await joinRes.json();
        resolvedRoomId = joinData.room_id;
      } else {
        resolvedRoomId = config.roomId;
      }

      writeSessionCache(
        {
          baseUrl,
          userName: config.userName,
          roomAlias: config.roomId,
          accessToken: token,
          resolvedRoomId,
        },
        logger
      );
    }

    return { baseUrl, token, resolvedRoomId };
  });
}

async function sendMatrixMessage(body, logger, attempt = 0) {
  const config = loadConfig(logger);
  if (!config) return;

  if (config.logOnly === true) {
    logger.warn("logOnly enabled; Matrix message suppressed", {
      roomId: config.roomId || null,
      body,
    });
    return;
  }

  if (!config.homeserverUrl || !config.roomId || !config.userName || !config.password) {
    logger.warn("Matrix config incomplete; message skipped", { body });
    return;
  }

  try {
    const { baseUrl, token, resolvedRoomId } = await getAuthAndRoom(config, logger);
    const txnId = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const sendUrl =
      baseUrl +
      "/_matrix/client/v3/rooms/" +
      encodeURIComponent(resolvedRoomId) +
      "/send/m.room.message/" +
      txnId;

    const res = await fetch(sendUrl, {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer " + token,
      },
      body: JSON.stringify({
        msgtype: "m.text",
        body,
      }),
    });

    if (res.status === 401 && attempt === 0) {
      logger.warn("Stored Matrix token rejected (401); clearing cache and re-authenticating");
      clearSessionToken(logger);
      return sendMatrixMessage(body, logger, attempt + 1);
    }

    if (res.status === 429 && attempt < 2) {
      const errJson = await res.json().catch(() => ({}));
      const waitMs = Math.min(errJson.retry_after_ms ?? 3000, 15000);
      logger.warn("Matrix rate limited (429), retrying after backoff", { waitMs });
      await new Promise((r) => setTimeout(r, waitMs));
      return sendMatrixMessage(body, logger, attempt + 1);
    }

    if (!res.ok) {
      logger.error("Matrix API error", { status: res.status, response: await res.text() });
    }
  } catch (err) {
    logger.error("Error sending Matrix message", { error: err.message });
  }
}

export default {
  id: "matrix-notify",
  setup(ctx) {
    const logger = createLogger(ctx);
    const controller = new AbortController();
    const myDir = ctx.location?.directory || "";
    const mySessionID = ctx.session?.id || ctx.sessionID || null;
    const project = myDir ? path.basename(myDir) : "unknown";

    const childSessions = new Set();

    const WATCHED_EVENTS = new Set([
      "session.execution.succeeded",
      "session.execution.failed",
      "session.execution.interrupted",
      "permission.asked",
      "form.created",
      "question.asked",
    ]);

    async function getRootSessionInfo(sessionID) {
      if (!sessionID) return { isChild: false, title: null };
      if (childSessions.has(sessionID)) return { isChild: true, title: null };

      try {
        if (ctx.session?.get) {
          const info = await ctx.session.get({ sessionID });
          const session = info?.data ?? info;
          if (session?.parentID) {
            childSessions.add(sessionID);
            return { isChild: true, title: session.title || null };
          }
          return { isChild: false, title: session?.title || null };
        }
      } catch {}
      return { isChild: false, title: null };
    }

    void (async () => {
      for await (const event of ctx.event.subscribe({
        types: [...WATCHED_EVENTS, "session.created"],
        signal: controller.signal,
      })) {
        const props = event.properties ?? event.data ?? {};
        if (event.type === "session.created") {
          const info = props.info ?? props;
          const id = info?.sessionID ?? info?.id;
          if (id && info?.parentID) {
            childSessions.add(id);
          }
          continue;
        }
        if (!WATCHED_EVENTS.has(event.type)) continue;
        const sessionID = props.sessionID ?? props.form?.sessionID ?? props.id;
        if (!sessionID) continue;
        if (mySessionID && sessionID !== mySessionID) continue;
        if (event.type === "session.execution.interrupted" && props.reason === "user") {
          continue;
        }
        const lockKey = `${event.type}_${sessionID}_${props.id ?? Math.floor(Date.now() / 10000)}`;
        if (!acquireEventLock(lockKey)) continue;
        const { isChild, title } = await getRootSessionInfo(sessionID);
        const label = title ? `[${project} — ${title}]` : `[${project}]`;
        if (event.type === "session.execution.succeeded") {
          if (isChild) continue;
          await sendMatrixMessage(`${label} OpenCode finished and is waiting for your input.`, logger);
        } else if (event.type === "session.execution.failed") {
          if (isChild) continue;
          const errMsg = props.error?.message || props.error || "";
          const suffix = errMsg ? ` (${String(errMsg).slice(0, 140)})` : "";
          await sendMatrixMessage(`${label} OpenCode stopped due to an error${suffix}.`, logger);
        } else if (event.type === "permission.asked") {
          const permType = props.permission || props.type || "action";
          const pattern = Array.isArray(props.patterns) ? props.patterns.join(", ") : (props.pattern || "");
          const detail = pattern ? `: ${permType} (${pattern})` : `: ${permType}`;
          await sendMatrixMessage(`${label} Permission needed${detail}`, logger);
        } else if (event.type === "form.created") {
          const title = props.form?.title || "";
          const detail = title ? `: ${title}` : "";
          await sendMatrixMessage(`${label} OpenCode has a question for you${detail}`, logger);
        } else if (event.type === "question.asked") {
          const firstQuestion = Array.isArray(props.questions) ? props.questions[0]?.question : "";
          const detail = firstQuestion ? `: ${firstQuestion}` : "";
          await sendMatrixMessage(`${label} OpenCode has a question for you${detail}`, logger);
        } else if (event.type === "session.execution.interrupted") {
          if (isChild) continue;
          const reason = props.reason ? ` (${props.reason})` : "";
          await sendMatrixMessage(`${label} OpenCode turn was interrupted${reason}.`, logger);
        }
      }
    })();
    return () => controller.abort();
},
};
