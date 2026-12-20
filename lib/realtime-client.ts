export type RealtimeStatus = "connecting" | "live" | "reconnecting" | "kicked";
export type RealtimeSnapshot = { status: RealtimeStatus; count: number | null };
export type RealtimeEvent =
  | { type: "state"; snapshot: RealtimeSnapshot }
  | { type: "connected" }
  | { type: "board.changed" };

type Listener = (event: RealtimeEvent) => void;
type Entry = {
  boardId: string;
  userId: string;
  socket: WebSocket | null;
  listeners: Set<Listener>;
  references: number;
  closeTimer: number | null;
  reconnectTimer: number | null;
  retryDelay: number;
  opened: boolean;
  terminal: boolean;
  snapshot: RealtimeSnapshot;
};

const entries = new Map<string, Entry>();

function disposeEntry(key: string, entry: Entry) {
  if (entry.closeTimer !== null) window.clearTimeout(entry.closeTimer);
  if (entry.reconnectTimer !== null) window.clearTimeout(entry.reconnectTimer);
  entry.closeTimer = null;
  entry.reconnectTimer = null;
  entry.socket?.close(1000, "Board view changed");
  entry.socket = null;
  entries.delete(key);
}

function keyFor(boardId: string, userId: string) {
  return JSON.stringify([boardId, userId]);
}

function publish(entry: Entry, event: RealtimeEvent) {
  for (const listener of entry.listeners) listener(event);
}

function setSnapshot(entry: Entry, snapshot: RealtimeSnapshot) {
  entry.snapshot = snapshot;
  publish(entry, { type: "state", snapshot });
}

function connect(entry: Entry) {
  if (entry.references === 0 || entry.terminal || entry.socket) return;

  setSnapshot(entry, {
    status: entry.opened ? "reconnecting" : "connecting",
    count: null,
  });
  const url = new URL("/api/realtime", window.location.href);
  url.protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
  url.searchParams.set("boardId", entry.boardId);
  url.searchParams.set("userId", entry.userId);

  let socket: WebSocket;
  try {
    socket = new WebSocket(url);
  } catch {
    scheduleReconnect(entry);
    return;
  }
  entry.socket = socket;

  socket.addEventListener("open", () => {
    if (entry.socket !== socket || entry.terminal) return;
    entry.opened = true;
    publish(entry, { type: "connected" });
  });
  socket.addEventListener("message", (message) => {
    if (entry.socket !== socket || typeof message.data !== "string") return;
    let event: { type?: string; count?: number };
    try {
      event = JSON.parse(message.data) as { type?: string; count?: number };
    } catch {
      return;
    }
    if (event.type === "presence" && Number.isInteger(event.count) && (event.count ?? -1) >= 0) {
      entry.retryDelay = 1000;
      setSnapshot(entry, { status: "live", count: event.count as number });
    } else if (event.type === "board.changed") {
      publish(entry, { type: "board.changed" });
    } else if (event.type === "kicked") {
      entry.terminal = true;
      if (entry.reconnectTimer !== null) window.clearTimeout(entry.reconnectTimer);
      entry.reconnectTimer = null;
      setSnapshot(entry, { status: "kicked", count: null });
    }
  });
  socket.addEventListener("close", (event) => {
    if (entry.socket !== socket) return;
    entry.socket = null;
    if (event.code === 4001) entry.terminal = true;
    if (entry.terminal) {
      setSnapshot(entry, { status: "kicked", count: null });
      return;
    }
    if (entry.references > 0) {
      setSnapshot(entry, { status: entry.opened ? "reconnecting" : "connecting", count: null });
      scheduleReconnect(entry);
    }
  });
  socket.addEventListener("error", () => socket.close());
}

function scheduleReconnect(entry: Entry) {
  if (entry.references === 0 || entry.terminal || entry.reconnectTimer !== null) return;
  const delay = entry.retryDelay;
  entry.retryDelay = Math.min(entry.retryDelay * 2, 30_000);
  entry.reconnectTimer = window.setTimeout(() => {
    entry.reconnectTimer = null;
    connect(entry);
  }, delay);
}

export function subscribeRealtime(boardId: string, userId: string, listener: Listener) {
  const key = keyFor(boardId, userId);
  for (const [otherKey, otherEntry] of entries) {
    if (otherKey !== key && otherEntry.boardId !== boardId && otherEntry.references === 0) {
      disposeEntry(otherKey, otherEntry);
    }
  }
  let entry = entries.get(key);
  if (!entry) {
    entry = {
      boardId,
      userId,
      socket: null,
      listeners: new Set(),
      references: 0,
      closeTimer: null,
      reconnectTimer: null,
      retryDelay: 1000,
      opened: false,
      terminal: false,
      snapshot: { status: "connecting", count: null },
    };
    entries.set(key, entry);
  }
  if (entry.closeTimer !== null) {
    window.clearTimeout(entry.closeTimer);
    entry.closeTimer = null;
  }
  entry.references += 1;
  entry.listeners.add(listener);
  listener({ type: "state", snapshot: entry.snapshot });
  connect(entry);

  return () => {
    entry?.listeners.delete(listener);
    if (!entry || entry.references === 0) return;
    entry.references -= 1;
    if (entry.references !== 0) return;
    entry.closeTimer = window.setTimeout(() => {
      if (entry?.references !== 0) return;
      if (entry.reconnectTimer !== null) window.clearTimeout(entry.reconnectTimer);
      entry.reconnectTimer = null;
      disposeEntry(key, entry);
    }, 30_000);
  };
}
