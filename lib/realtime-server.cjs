const { DatabaseSync } = require("node:sqlite");
const { timingSafeEqual } = require("node:crypto");
const { join } = require("node:path");
const { WebSocket, WebSocketServer } = require("ws");
const { state, broadcastPresence, applyServerCommand } = require("./realtime-state.cjs");

const dbPath = process.env.PILE_DB_PATH || join(process.cwd(), "data", "pile.sqlite");

function wasRemoved(boardId, userId) {
  state.authDb ??= new DatabaseSync(dbPath, { readOnly: true });
  return Boolean(
    state.authDb
      .prepare("SELECT 1 FROM board_removed_users WHERE board_id = ? AND user_id = ?")
      .get(boardId, userId),
  );
}

function boardPeers(boardId) {
  let peers = state.boards.get(boardId);
  if (!peers) {
    peers = new Map();
    state.boards.set(boardId, peers);
  }
  return peers;
}

function removeSocket(socket) {
  const { boardId, userId } = socket.pileSubscription || {};
  if (!boardId || !userId) return;
  const peers = state.boards.get(boardId);
  const sockets = peers?.get(userId);
  if (!sockets || !sockets.delete(socket) || sockets.size > 0) return;
  peers.delete(userId);
  if (peers.size === 0) state.boards.delete(boardId);
  broadcastPresence(boardId);
}

function rejectUpgrade(socket, status, reason) {
  socket.write(`HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\n\r\n`);
  socket.destroy();
}

function installInternalCommandHandler(server) {
  server.prependListener("request", (request, response) => {
    if (request.method !== "POST") return;
    let pathname = "";
    try {
      pathname = new URL(request.url || "/", "http://localhost").pathname;
    } catch {
      return;
    }
    if (pathname !== "/api/realtime") return;

    const expectedToken = process.env.PILE_REALTIME_INTERNAL_TOKEN || "";
    const suppliedToken = request.headers["x-pile-realtime-token"];
    const expected = Buffer.from(expectedToken);
    const supplied = Buffer.from(typeof suppliedToken === "string" ? suppliedToken : "");
    if (!expectedToken || expected.length !== supplied.length || !timingSafeEqual(expected, supplied)) {
      response.writeHead(404).end();
      return;
    }

    const chunks = [];
    let size = 0;
    let rejected = false;
    request.on("data", (chunk) => {
      size += chunk.length;
      if (size > 4096) {
        rejected = true;
        response.writeHead(413).end();
        request.destroy();
      } else {
        chunks.push(chunk);
      }
    });
    request.on("end", () => {
      if (rejected) return;
      let command;
      try {
        command = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      } catch {
        response.writeHead(400).end();
        return;
      }
      if (
        !command || typeof command !== "object" ||
        (command.type !== "board.changed" && command.type !== "kick") ||
        typeof command.boardId !== "string" || !command.boardId || command.boardId.length > 200 ||
        (command.type === "kick" && (typeof command.userId !== "string" || !command.userId || command.userId.length > 200))
      ) {
        response.writeHead(400).end();
        return;
      }
      applyServerCommand(command);
      response.writeHead(204).end();
    });
  });
}

function sameOrigin(req, requestUrl) {
  const rawOrigin = req.headers.origin;
  const rawHost = req.headers.host;
  if (typeof rawOrigin !== "string" || typeof rawHost !== "string") return false;
  try {
    const origin = new URL(rawOrigin);
    const forwardedProto = req.headers["x-forwarded-proto"];
    const expectedProtocol = typeof forwardedProto === "string"
      ? forwardedProto.split(",")[0].trim().toLowerCase()
      : req.socket.encrypted
        ? "https"
        : "http";
    return origin.host.toLowerCase() === rawHost.trim().toLowerCase() && origin.protocol === `${expectedProtocol}:`;
  } catch {
    return false;
  }
}

function attachRealtimeServer(server) {
  if (state.wss) return state.wss;
  const wss = new WebSocketServer({ noServer: true, maxPayload: 1024, perMessageDeflate: false });
  state.wss = wss;
  installInternalCommandHandler(server);

  server.prependListener("upgrade", (req, socket, head) => {
    let requestUrl;
    try {
      requestUrl = new URL(req.url || "/", "http://localhost");
    } catch {
      return;
    }
    if (requestUrl.pathname !== "/api/realtime") return;
    if (!sameOrigin(req, requestUrl)) {
      rejectUpgrade(socket, 403, "Forbidden");
      return;
    }

    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit("connection", ws, requestUrl);
    });
  });

  wss.on("connection", (socket, requestUrl) => {
    const boardId = requestUrl.searchParams.get("boardId") || "";
    const userId = requestUrl.searchParams.get("userId") || "";
    if (!boardId || boardId.length > 200 || !userId || userId.length > 200) {
      socket.close(1008, "Invalid subscription");
      return;
    }
    try {
      if (wasRemoved(boardId, userId)) {
        socket.send(JSON.stringify({ type: "kicked" }));
        socket.close(4001, "Participant removed");
        return;
      }
    } catch (error) {
      console.error("[pile] Could not verify realtime participant", error);
      socket.close(1011, "Unable to verify participant");
      return;
    }

    const peers = boardPeers(boardId);
    let sockets = peers.get(userId);
    const isNewUser = !sockets;
    if (!sockets) {
      sockets = new Set();
      peers.set(userId, sockets);
    }
    sockets.add(socket);
    socket.pileSubscription = { boardId, userId, isAlive: true };
    socket.on("pong", () => {
      if (socket.pileSubscription) socket.pileSubscription.isAlive = true;
    });
    socket.on("close", () => removeSocket(socket));
    socket.on("error", () => removeSocket(socket));
    socket.send(JSON.stringify({ type: "presence", count: peers.size }));
    if (isNewUser) broadcastPresence(boardId, socket);
  });

  const heartbeat = setInterval(() => {
    for (const socket of wss.clients) {
      const subscription = socket.pileSubscription;
      if (!subscription) continue;
      if (!subscription.isAlive) {
        socket.terminate();
        continue;
      }
      subscription.isAlive = false;
      socket.ping();
    }
  }, 30_000);
  heartbeat.unref();

  server.on("close", () => {
    clearInterval(heartbeat);
    for (const socket of wss.clients) socket.terminate();
    wss.close();
    state.authDb?.close();
    state.authDb = null;
    state.wss = null;
    state.boards.clear();
  });
  return wss;
}

module.exports = { attachRealtimeServer };
