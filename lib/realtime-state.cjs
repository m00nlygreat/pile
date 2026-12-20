const stateKey = Symbol.for("pile.realtime.state");
const state = globalThis[stateKey] || (globalThis[stateKey] = {
  boards: new Map(),
  authDb: null,
  wss: null,
});

async function sendServerCommand(command) {
  const token = process.env.PILE_REALTIME_INTERNAL_TOKEN;
  const serverUrl = process.env.PILE_REALTIME_INTERNAL_URL;
  if (!token || !serverUrl) return;
  try {
    const response = await fetch(`${serverUrl}/api/realtime`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-pile-realtime-token": token,
      },
      body: JSON.stringify(command),
    });
    if (!response.ok) console.error("[pile] Realtime command was not accepted", response.status);
  } catch (error) {
    console.error("[pile] Could not deliver realtime command", error);
  }
}

function sendJson(socket, message) {
  if (socket.readyState === 1) socket.send(JSON.stringify(message));
}

function broadcastPresence(boardId, exceptSocket = null) {
  const peers = state.boards.get(boardId);
  if (!peers) return;
  const message = JSON.stringify({ type: "presence", count: peers.size });
  for (const sockets of peers.values()) {
    for (const socket of sockets) {
      if (socket !== exceptSocket && socket.readyState === 1) socket.send(message);
    }
  }
}

function applyBoardChanged(boardId) {
  const peers = state.boards.get(boardId);
  if (!peers) return;
  const message = JSON.stringify({ type: "board.changed" });
  for (const sockets of peers.values()) {
    for (const socket of sockets) {
      if (socket.readyState === 1) socket.send(message);
    }
  }
}

function applyKickBoardUser(boardId, userId) {
  const peers = state.boards.get(boardId);
  const sockets = peers?.get(userId);
  if (!peers || !sockets) return;
  peers.delete(userId);
  if (peers.size === 0) state.boards.delete(boardId);
  for (const socket of sockets) {
    socket.pileSubscription = null;
    sendJson(socket, { type: "kicked" });
    socket.close(4001, "Participant removed");
  }
  broadcastPresence(boardId);
}

function broadcastBoardChanged(boardId) {
  return sendServerCommand({ type: "board.changed", boardId });
}

function kickBoardUser(boardId, userId) {
  return sendServerCommand({ type: "kick", boardId, userId });
}

function applyServerCommand(command) {
  if (command.type === "board.changed") applyBoardChanged(command.boardId);
  else if (command.type === "kick") applyKickBoardUser(command.boardId, command.userId);
}

module.exports = { state, broadcastPresence, broadcastBoardChanged, kickBoardUser, applyServerCommand };
