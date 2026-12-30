// Minimal Tor control-port client (control-spec.txt) for the commands the Tor
// engine needs: cookie authentication, SIGNAL NEWNYM (fresh circuits), and
// GETINFO status/bootstrap-phase (readiness). One connection per session keeps
// protocol state simple; callers retry while Tor is still bootstrapping.
import fs from "node:fs";
import net from "node:net";

const DEFAULT_TIMEOUT_MS = 8000;

function connectControl({ host = "127.0.0.1", port, timeoutMs = DEFAULT_TIMEOUT_MS }) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host, port });
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error(`Tor control connect timed out (${host}:${port})`));
    }, timeoutMs);
    socket.once("connect", () => {
      clearTimeout(timer);
      resolve(socket);
    });
    socket.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

// Buffered line reader that yields complete control replies. A reply ends on a
// status line with a space separator; `-` continues the same reply and `+`
// starts a data block terminated by a lone "." line (control-spec §2.3).
function createReplyReader(socket) {
  const lines = [];
  const waiters = [];
  let partial = "";

  function findReplyEnd() {
    let inData = false;
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      if (inData) {
        if (line === ".") inData = false;
        continue;
      }
      const match = /^(\d{3})([ +-])/.exec(line);
      if (!match) continue;
      if (match[2] === "+") {
        inData = true;
        continue;
      }
      if (match[2] === " ") return i;
    }
    return -1;
  }

  function rejectAll(error) {
    while (waiters.length > 0) {
      const waiter = waiters.shift();
      clearTimeout(waiter.timer);
      waiter.reject(error);
    }
  }

  function pump() {
    while (waiters.length > 0) {
      const end = findReplyEnd();
      if (end === -1) return;
      const reply = lines.splice(0, end + 1);
      const waiter = waiters.shift();
      clearTimeout(waiter.timer);
      waiter.resolve(reply);
    }
  }

  socket.setEncoding("utf8");
  socket.on("data", (chunk) => {
    partial += chunk;
    let index;
    while ((index = partial.indexOf("\n")) >= 0) {
      let line = partial.slice(0, index);
      partial = partial.slice(index + 1);
      if (line.endsWith("\r")) line = line.slice(0, -1);
      lines.push(line);
    }
    pump();
  });
  socket.on("error", rejectAll);
  socket.on("close", () => rejectAll(new Error("Tor control connection closed")));

  return function readReply(timeoutMs = DEFAULT_TIMEOUT_MS) {
    return new Promise((resolve, reject) => {
      const waiter = { resolve, reject, timer: null };
      waiter.timer = setTimeout(() => {
        const index = waiters.indexOf(waiter);
        if (index >= 0) waiters.splice(index, 1);
        reject(new Error("Tor control reply timed out"));
      }, timeoutMs);
      waiters.push(waiter);
      pump();
    });
  };
}

export function isOkReply(lines) {
  if (!Array.isArray(lines) || lines.length === 0) return false;
  return /^250 /.test(lines[lines.length - 1]);
}

/**
 * Send an authenticated sequence of Tor control commands on one connection.
 *
 * Preconditions: `cookiePath` points at the control_auth_cookie written by the
 *   Tor instance listening on `port`.
 * Postconditions: resolves to the reply-line arrays for `commands` in order.
 * Side effects: opens and closes a loopback TCP connection to the control port.
 * Errors: throws when the cookie is unreadable, authentication fails, a command
 *   returns a non-250 reply, or the socket/reply times out.
 */
export async function torControlSession({
  port,
  host = "127.0.0.1",
  cookiePath,
  commands = [],
  timeoutMs = DEFAULT_TIMEOUT_MS,
}) {
  const cookie = fs.readFileSync(cookiePath);
  if (cookie.length === 0) throw new Error("Tor control cookie is empty");
  const socket = await connectControl({ host, port, timeoutMs });
  const readReply = createReplyReader(socket);
  try {
    socket.write(`AUTHENTICATE ${cookie.toString("hex")}\r\n`);
    const authReply = await readReply(timeoutMs);
    if (!isOkReply(authReply)) {
      throw new Error(`Tor control authentication failed: ${authReply.join(" | ")}`);
    }
    const replies = [];
    for (const command of commands) {
      socket.write(`${command}\r\n`);
      const reply = await readReply(timeoutMs);
      if (!isOkReply(reply)) {
        throw new Error(`Tor control command failed (${command}): ${reply.join(" | ")}`);
      }
      replies.push(reply);
    }
    return replies;
  } finally {
    socket.destroy();
  }
}

/**
 * Extract the bootstrap PROGRESS percentage from a GETINFO reply.
 *
 * Preconditions: `replyLines` is a control reply array (may be empty).
 * Postconditions: returns the integer progress 0-100, or null when absent.
 */
export function parseBootstrapProgress(replyLines = []) {
  for (const line of replyLines) {
    const match = /(?:^|[=\s])PROGRESS=(\d+)/.exec(line);
    if (match) return Number(match[1]);
  }
  return null;
}

/**
 * Extract the full bootstrap phase from a GETINFO reply.
 *
 * Preconditions: `replyLines` is a control reply array (may be empty).
 * Postconditions: returns { progress, tag, summary, warning, reason,
 *   recommendation } with null for absent fields, or null when the reply has no
 *   bootstrap phase. Tor formats the value as "NOTICE BOOTSTRAP
 *   PROGRESS=73 TAG=circuit_create SUMMARY=\"...\" [WARNING=\"...\"] [REASON=...]".
 */
export function parseBootstrapPhase(replyLines = []) {
  const line = replyLines.find((entry) => /BOOTSTRAP\b/.test(entry));
  if (!line) return null;
  const field = (name) => {
    const quoted = new RegExp(`(?:^|\\s)${name}="([^"]*)"`).exec(line);
    if (quoted) return quoted[1];
    const plain = new RegExp(`(?:^|\\s)${name}=([^\\s"]+)`).exec(line);
    return plain ? plain[1] : null;
  };
  const progress = Number(field("PROGRESS"));
  return {
    progress: Number.isFinite(progress) ? progress : null,
    tag: field("TAG"),
    summary: field("SUMMARY"),
    warning: field("WARNING"),
    reason: field("REASON"),
    recommendation: field("RECOMMENDATION"),
  };
}
