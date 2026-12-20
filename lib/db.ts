import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { cookies } from "next/headers";
import { DatabaseSync } from "node:sqlite";
import { DEFAULT_CHANNELS, seedChannels } from "@/lib/seed";
import { deleteStoredFileSync } from "@/lib/file-storage";
import { toggleMarkdownChecklist } from "@/lib/markdown-checklist";
import { isReservedBoardId, isReservedChannelSlug, slugFromChannelName, uniqueSlug } from "@/lib/slug";
import type { BoardPayload, BoardSummary, ChannelRecord, FilePayload, ItemRecord, LinkPayload, UserRecord } from "@/lib/types";

const DB_PATH = process.env.PILE_DB_PATH || join(process.cwd(), "data", "pile.sqlite");
let db: DatabaseSync | null = null;

function getDb() {
  if (!db) {
    const dbDir = dirname(DB_PATH);
    try {
      mkdirSync(dbDir, { recursive: true });
      db = new DatabaseSync(DB_PATH);
    } catch (error) {
      console.error("[pile] Failed to open SQLite database", { dbPath: DB_PATH, dbDir });
      throw error;
    }
    db.exec("PRAGMA journal_mode = WAL");
    db.exec("PRAGMA busy_timeout = 5000");
    db.exec(`
      CREATE TABLE IF NOT EXISTS boards (
        id TEXT PRIMARY KEY,
        display_name TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS channels (
        id TEXT NOT NULL,
        board_id TEXT NOT NULL,
        slug TEXT NOT NULL DEFAULT '',
        name TEXT NOT NULL,
        type TEXT NOT NULL DEFAULT 'standard',
        archived INTEGER NOT NULL DEFAULT 0,
        archived_at INTEGER,
        hidden INTEGER NOT NULL DEFAULT 0,
        hidden_at INTEGER,
        is_live INTEGER NOT NULL DEFAULT 0,
        live_active INTEGER NOT NULL DEFAULT 0,
        live_archived_at INTEGER,
        position INTEGER NOT NULL,
        PRIMARY KEY (board_id, id)
      );
      CREATE TABLE IF NOT EXISTS items (
        id TEXT PRIMARY KEY,
        board_id TEXT NOT NULL,
        channel TEXT NOT NULL,
        type TEXT NOT NULL,
        user_id TEXT,
        user_json TEXT NOT NULL,
        session INTEGER NOT NULL,
        t INTEGER NOT NULL,
        body TEXT,
        link_json TEXT,
        file_json TEXT,
        pinned INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS reactions (
        item_id TEXT NOT NULL,
        emoji TEXT NOT NULL,
        user_id TEXT NOT NULL,
        PRIMARY KEY (item_id, emoji, user_id)
      );
      CREATE TABLE IF NOT EXISTS board_users (
        board_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        nick TEXT NOT NULL,
        display TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (board_id, user_id)
      );
      CREATE TABLE IF NOT EXISTS board_removed_users (
        board_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        removed_at INTEGER NOT NULL,
        PRIMARY KEY (board_id, user_id)
      );
    `);
    migrateChannelSlugs(db);
    migrateChannelTypes(db);
    migrateChannelArchived(db);
    migrateChannelHidden(db);
    migrateChannelLive(db);
    migrateUserProfiles(db);
  }
  return db;
}

function json<T>(value: unknown): T {
  return JSON.parse(String(value)) as T;
}

function tryJson<T>(value: unknown): T | null {
  try {
    return json<T>(value);
  } catch {
    return null;
  }
}

function migrateChannelSlugs(conn: DatabaseSync) {
  const columns = conn.prepare("PRAGMA table_info(channels)").all() as { name: string }[];
  if (!columns.some((column) => column.name === "slug")) {
    conn.exec("ALTER TABLE channels ADD COLUMN slug TEXT NOT NULL DEFAULT ''");
  }
  const rows = conn
    .prepare("SELECT id, board_id as boardId, name, slug, position FROM channels ORDER BY board_id ASC, position ASC")
    .all() as { id: string; boardId: string; name: string; slug: string; position: number }[];
  const usedByBoard = new Map<string, Set<string>>();
  const update = conn.prepare("UPDATE channels SET slug = ? WHERE board_id = ? AND id = ?");
  rows.forEach((row) => {
    const used = usedByBoard.get(row.boardId) ?? new Set(["c", "p"]);
    usedByBoard.set(row.boardId, used);
    const base = row.id === "default" ? "default" : slugFromChannelName(row.name);
    const current = row.slug?.trim();
    const slug = current && !used.has(current.toLowerCase()) ? current : uniqueSlug(base, used);
    used.add(slug.toLowerCase());
    if (slug !== current) update.run(slug, row.boardId, row.id);
  });
}

function migrateChannelTypes(conn: DatabaseSync) {
  const columns = conn.prepare("PRAGMA table_info(channels)").all() as { name: string }[];
  if (!columns.some((column) => column.name === "type")) {
    conn.exec("ALTER TABLE channels ADD COLUMN type TEXT NOT NULL DEFAULT 'standard'");
  }
}

function migrateChannelArchived(conn: DatabaseSync) {
  const columns = conn.prepare("PRAGMA table_info(channels)").all() as { name: string }[];
  if (!columns.some((column) => column.name === "archived")) {
    conn.exec("ALTER TABLE channels ADD COLUMN archived INTEGER NOT NULL DEFAULT 0");
  }
  if (!columns.some((column) => column.name === "archived_at")) {
    conn.exec("ALTER TABLE channels ADD COLUMN archived_at INTEGER");
  }
}

function migrateChannelHidden(conn: DatabaseSync) {
  const columns = conn.prepare("PRAGMA table_info(channels)").all() as { name: string }[];
  if (!columns.some((column) => column.name === "hidden")) {
    conn.exec("ALTER TABLE channels ADD COLUMN hidden INTEGER NOT NULL DEFAULT 0");
  }
  if (!columns.some((column) => column.name === "hidden_at")) {
    conn.exec("ALTER TABLE channels ADD COLUMN hidden_at INTEGER");
  }
}

function migrateChannelLive(conn: DatabaseSync) {
  const columns = conn.prepare("PRAGMA table_info(channels)").all() as { name: string }[];
  if (!columns.some((column) => column.name === "is_live")) {
    conn.exec("ALTER TABLE channels ADD COLUMN is_live INTEGER NOT NULL DEFAULT 0");
  }
  if (!columns.some((column) => column.name === "live_active")) {
    conn.exec("ALTER TABLE channels ADD COLUMN live_active INTEGER NOT NULL DEFAULT 0");
  }
  if (!columns.some((column) => column.name === "live_archived_at")) {
    conn.exec("ALTER TABLE channels ADD COLUMN live_archived_at INTEGER");
  }
  conn.exec("CREATE UNIQUE INDEX IF NOT EXISTS channels_one_active_live ON channels(live_active) WHERE live_active = 1");
}

function migrateUserProfiles(conn: DatabaseSync) {
  const columns = conn.prepare("PRAGMA table_info(items)").all() as { name: string }[];
  if (!columns.some((column) => column.name === "user_id")) {
    conn.exec("ALTER TABLE items ADD COLUMN user_id TEXT");
  }
  const rows = conn.prepare("SELECT id, board_id, user_json, t FROM items WHERE user_id IS NULL OR user_id = ''").all() as {
    id: string;
    board_id: string;
    user_json: string;
    t: number;
  }[];
  const updateItem = conn.prepare("UPDATE items SET user_id = ? WHERE id = ?");
  const upsertUser = conn.prepare(`
    INSERT INTO board_users (board_id, user_id, nick, display, updated_at)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(board_id, user_id) DO UPDATE SET
      nick = excluded.nick,
      display = excluded.display,
      updated_at = excluded.updated_at
    WHERE excluded.updated_at >= board_users.updated_at
  `);
  rows.forEach((row) => {
    const user = tryJson<UserRecord>(row.user_json);
    if (!user?.id) return;
    const nick = user.nick || user.display || "익명";
    const display = user.display || nick;
    updateItem.run(user.id, row.id);
    upsertUser.run(row.board_id, user.id, nick, display, Number(row.t) || Date.now());
  });
}

function uid(prefix: string) {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 9)}`;
}

type ChannelRow = {
  id: string;
  boardId: string;
  slug: string;
  name: string;
  type: string;
  archived: number;
  archivedAt: number | null;
  hidden: number;
  hiddenAt: number | null;
  isLive: number;
  liveActive: number;
  liveArchivedAt: number | null;
  position: number;
};

function channelRecord(row: ChannelRow): ChannelRecord {
  return {
    id: String(row.id),
    boardId: String(row.boardId),
    slug: String(row.slug),
    name: String(row.name),
    type: row.type === "submission" ? "submission" : "standard",
    archived: Boolean(row.archived),
    archivedAt: row.archivedAt == null ? null : Number(row.archivedAt),
    hidden: Boolean(row.hidden),
    hiddenAt: row.hiddenAt == null ? null : Number(row.hiddenAt),
    isLive: Boolean(row.isLive),
    liveActive: Boolean(row.liveActive),
    liveArchivedAt: row.liveArchivedAt == null ? null : Number(row.liveArchivedAt),
    position: Number(row.position),
  };
}

const CHANNEL_SELECT = "SELECT id, board_id as boardId, slug, name, type, archived, archived_at as archivedAt, hidden, hidden_at as hiddenAt, is_live as isLive, live_active as liveActive, live_archived_at as liveArchivedAt, position FROM channels";

export async function isAdminRequest() {
  const jar = await cookies();
  return jar.get("pile_admin")?.value === "1";
}

export async function setAdminSession(enabled: boolean) {
  const jar = await cookies();
  jar.set("pile_admin", enabled ? "1" : "", {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    path: "/",
    maxAge: enabled ? 60 * 60 * 24 * 30 : 0,
  });
}

export function ensureBoard(boardId: string) {
  const conn = getDb();
  const exists = conn.prepare("SELECT id FROM boards WHERE id = ?").get(boardId);
  if (exists) return;
  if (isReservedBoardId(boardId)) throw new Error(`Board ID is reserved: ${boardId}`);
  conn.exec("BEGIN IMMEDIATE");
  try {
    const inserted = conn.prepare("INSERT OR IGNORE INTO boards (id, display_name, created_at) VALUES (?, ?, ?)").run(boardId, boardId, Date.now());
    if (inserted.changes > 0) {
      const insertChannel = conn.prepare("INSERT INTO channels (id, board_id, slug, name, type, archived, archived_at, hidden, hidden_at, position) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
      seedChannels(boardId).forEach((channel) => insertChannel.run(
        channel.id,
        channel.boardId,
        channel.slug,
        channel.name,
        channel.type,
        channel.archived ? 1 : 0,
        channel.archivedAt,
        channel.hidden ? 1 : 0,
        channel.hiddenAt,
        channel.position,
      ));
    }
    conn.exec("COMMIT");
  } catch (error) {
    conn.exec("ROLLBACK");
    throw error;
  }
}

function boardExists(boardId: string) {
  return Boolean(getDb().prepare("SELECT 1 FROM boards WHERE id = ?").get(boardId));
}

export function listBoards(): BoardSummary[] {
  const conn = getDb();
  const boardRows = conn
    .prepare("SELECT id, display_name as displayName, created_at as createdAt FROM boards ORDER BY created_at DESC")
    .all() as { id: string; displayName: string; createdAt: number }[];
  return boardRows.map((board) => ({
    id: String(board.id),
    displayName: String(board.displayName),
    createdAt: Number(board.createdAt),
  }));
}

export function updateBoardDisplayName(boardId: string, displayName: string) {
  ensureBoard(boardId);
  const normalizedName = displayName.trim() || boardId;
  getDb().prepare("UPDATE boards SET display_name = ? WHERE id = ?").run(normalizedName, boardId);
  return { id: boardId, displayName: normalizedName };
}

export function deleteBoard(boardId: string) {
  const conn = getDb();
  const exists = conn.prepare("SELECT 1 FROM boards WHERE id = ?").get(boardId);
  if (!exists) return { ok: true as const, deleted: false, deletedItems: 0 };

  const itemRows = conn
    .prepare("SELECT id, type FROM items WHERE board_id = ?")
    .all(boardId) as { id: string; type: ItemRecord["type"] }[];

  conn.exec("BEGIN IMMEDIATE");
  try {
    conn.prepare("DELETE FROM reactions WHERE item_id IN (SELECT id FROM items WHERE board_id = ?)").run(boardId);
    conn.prepare("DELETE FROM items WHERE board_id = ?").run(boardId);
    conn.prepare("DELETE FROM channels WHERE board_id = ?").run(boardId);
    conn.prepare("DELETE FROM board_users WHERE board_id = ?").run(boardId);
    conn.prepare("DELETE FROM board_removed_users WHERE board_id = ?").run(boardId);
    conn.prepare("DELETE FROM boards WHERE id = ?").run(boardId);
    conn.exec("COMMIT");
  } catch (error) {
    conn.exec("ROLLBACK");
    throw error;
  }

  itemRows
    .filter((item) => item.type === "file")
    .forEach((item) => deleteStoredFileSync(String(item.id)));
  return { ok: true as const, deleted: true, deletedItems: itemRows.length };
}

export function getBoardPayload(boardId: string, includeHidden = false): BoardPayload {
  const conn = getDb();
  const boardRow = conn.prepare("SELECT id, display_name as displayName FROM boards WHERE id = ?").get(boardId) as
    | { id: string; displayName: string }
    | undefined;
  if (!boardRow) {
    return { board: { id: boardId, displayName: boardId }, channels: seedChannels(boardId), users: [], items: [], reactions: {} };
  }
  const board = boardRow ? { id: String(boardRow.id), displayName: String(boardRow.displayName) } : undefined;
  const channelRows = conn
    .prepare(`${CHANNEL_SELECT} WHERE board_id = ? ORDER BY position ASC`)
    .all(boardId) as unknown as ChannelRow[];
  const allChannels = channelRows.map(channelRecord);
  const channels = includeHidden ? allChannels : allChannels.filter((channel) => !channel.hidden);
  const visibleChannelIds = new Set(channels.map((channel) => channel.id));
  const itemRows = conn
    .prepare("SELECT * FROM items WHERE board_id = ? ORDER BY t DESC")
    .all(boardId)
    .filter((row: unknown) => includeHidden || visibleChannelIds.has(String((row as Record<string, unknown>).channel))) as Record<string, unknown>[];
  const userRows = conn
    .prepare("SELECT user_id as userId, nick, display, updated_at as updatedAt FROM board_users WHERE board_id = ?")
    .all(boardId) as { userId: string; nick: string; display: string; updatedAt: number }[];
  const users = new Map(userRows.map((user) => [String(user.userId), user]));
  const boardUsers: UserRecord[] = userRows.map((user) => ({
    id: String(user.userId),
    nick: String(user.nick),
    display: String(user.display),
    admin: false,
    lastSeenAt: Number(user.updatedAt),
  }));
  const items: ItemRecord[] = itemRows.map((row) => {
    const fallbackUser = json<UserRecord>(row.user_json);
    const userId = String(row.user_id || fallbackUser.id);
    const profile = users.get(userId);
    const nick = profile?.nick || fallbackUser.nick;
    const display = profile?.display || fallbackUser.display || nick;
    return {
      id: String(row.id),
      boardId: String(row.board_id),
      channel: String(row.channel),
      type: row.type as ItemRecord["type"],
      user: { ...fallbackUser, id: userId, nick, display },
      session: Number(row.session),
      t: Number(row.t),
      body: row.body == null ? undefined : String(row.body),
      link: row.link_json == null ? undefined : json<LinkPayload>(row.link_json),
      file: row.file_json == null ? undefined : json<FilePayload>(row.file_json),
      pinned: Number(row.pinned) === 1,
    };
  });
  const reactionRows = conn
    .prepare("SELECT item_id as itemId, emoji, user_id as userId FROM reactions WHERE item_id IN (SELECT id FROM items WHERE board_id = ?)")
    .all(boardId) as { itemId: string; emoji: string; userId: string }[];
  const visibleItemIds = new Set(items.map((item) => item.id));
  const reactions: BoardPayload["reactions"] = {};
  reactionRows.forEach((row) => {
    if (!visibleItemIds.has(String(row.itemId))) return;
    reactions[row.itemId] ??= {};
    reactions[row.itemId][row.emoji] ??= [];
    reactions[row.itemId][row.emoji].push(row.userId);
  });
  return { board: board ?? { id: boardId, displayName: boardId }, channels, users: boardUsers, items, reactions };
}

export function createChannel(boardId: string, name: string, type: ChannelRecord["type"] = "standard") {
  ensureBoard(boardId);
  const conn = getDb();
  const normalizedName = name.trim();
  const isLive = normalizedName.toLowerCase() === "live";
  const channelId = uid("ch");
  conn.exec("BEGIN IMMEDIATE");
  try {
    const maxRow = conn.prepare("SELECT COALESCE(MAX(position), -1) as maxPos FROM channels WHERE board_id = ?").get(boardId) as { maxPos: number };
    const existing = conn.prepare("SELECT slug FROM channels WHERE board_id = ?").all(boardId) as { slug: string }[];
    const slug = uniqueSlug(slugFromChannelName(normalizedName), existing.map((channel) => channel.slug));
    const position = maxRow.maxPos + 1;
    if (isLive) conn.prepare("UPDATE channels SET live_active = 0, live_archived_at = ? WHERE live_active = 1").run(Date.now());
    conn.prepare("INSERT INTO channels (id, board_id, slug, name, type, archived, archived_at, hidden, hidden_at, is_live, live_active, live_archived_at, position) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
      channelId,
      boardId,
      slug,
      normalizedName,
      type,
      0,
      null,
      0,
      null,
      isLive ? 1 : 0,
      isLive ? 1 : 0,
      null,
      position,
    );
    conn.exec("COMMIT");
    return {
      id: channelId,
      boardId,
      slug,
      name: normalizedName,
      type,
      archived: false,
      archivedAt: null,
      hidden: false,
      hiddenAt: null,
      isLive,
      liveActive: isLive,
      liveArchivedAt: null,
      position,
    } satisfies ChannelRecord;
  } catch (error) {
    conn.exec("ROLLBACK");
    throw error;
  }
}

export function reorderChannels(boardId: string, channelIds: string[]) {
  ensureBoard(boardId);
  const conn = getDb();
  const rows = conn
    .prepare("SELECT id, position FROM channels WHERE board_id = ? AND archived = 0 AND hidden = 0 ORDER BY position DESC")
    .all(boardId) as { id: string; position: number }[];
  const currentIds = rows.map((row) => String(row.id));
  if (channelIds.length !== currentIds.length || new Set(channelIds).size !== channelIds.length || channelIds.some((id) => !currentIds.includes(id))) {
    return { ok: false as const, reason: "invalid-order" as const };
  }
  const positions = rows.map((row) => Number(row.position));
  const update = conn.prepare("UPDATE channels SET position = ? WHERE board_id = ? AND id = ?");
  conn.exec("BEGIN IMMEDIATE");
  try {
    channelIds.forEach((id, index) => update.run(positions[index], boardId, id));
    conn.exec("COMMIT");
  } catch (error) {
    conn.exec("ROLLBACK");
    throw error;
  }
  return { ok: true as const };
}

export function updateChannel(boardId: string, channelId: string, name: string, slug: string) {
  ensureBoard(boardId);
  const conn = getDb();
  const current = conn
    .prepare(`${CHANNEL_SELECT} WHERE board_id = ? AND id = ?`)
    .get(boardId, channelId) as ChannelRow | undefined;
  if (!current) return { ok: false as const, reason: "not-found" as const };
  if (isReservedChannelSlug(slug)) return { ok: false as const, reason: "reserved-slug" as const };

  const duplicate = conn
    .prepare("SELECT 1 FROM channels WHERE board_id = ? AND lower(slug) = lower(?) AND id <> ?")
    .get(boardId, slug, channelId);
  if (duplicate) return { ok: false as const, reason: "duplicate-slug" as const };

  conn.prepare("UPDATE channels SET name = ?, slug = ? WHERE board_id = ? AND id = ?").run(name, slug, boardId, channelId);
  return {
    ok: true as const,
    channel: channelRecord({ ...current, slug, name }),
  };
}

export function setChannelType(boardId: string, channelId: string, type: ChannelRecord["type"]) {
  ensureBoard(boardId);
  const result = getDb()
    .prepare("UPDATE channels SET type = ? WHERE board_id = ? AND id = ?")
    .run(type, boardId, channelId);
  if (result.changes === 0) return { ok: false as const, reason: "not-found" as const };
  return { ok: true as const, type };
}

export function setChannelArchived(boardId: string, channelId: string, archived: boolean) {
  ensureBoard(boardId);
  const conn = getDb();
  conn.exec("BEGIN IMMEDIATE");
  try {
    const current = conn.prepare(`${CHANNEL_SELECT} WHERE board_id = ? AND id = ?`).get(boardId, channelId) as ChannelRow | undefined;
    if (!current) {
      conn.exec("ROLLBACK");
      return { ok: false as const, reason: "not-found" as const };
    }
    if (!archived && current.hidden) {
      conn.exec("ROLLBACK");
      return { ok: false as const, reason: "hidden" as const };
    }
    if (Boolean(current.archived) === archived) {
      conn.exec("ROLLBACK");
      return { ok: true as const, archivedAt: current.archivedAt == null ? null : Number(current.archivedAt) };
    }

    const now = Date.now();
    const archivedAt = archived ? now : null;
    if (archived) {
      conn.prepare("UPDATE channels SET archived = 1, archived_at = ?, live_active = 0, live_archived_at = CASE WHEN live_active = 1 THEN ? ELSE live_archived_at END WHERE board_id = ? AND id = ?")
        .run(archivedAt, now, boardId, channelId);
    } else {
      if (current.isLive) {
        conn.prepare("UPDATE channels SET live_active = 0, live_archived_at = ? WHERE live_active = 1").run(now);
      }
      conn.prepare("UPDATE channels SET archived = 0, archived_at = NULL, live_active = CASE WHEN is_live = 1 THEN 1 ELSE 0 END WHERE board_id = ? AND id = ?")
        .run(boardId, channelId);
    }
    conn.exec("COMMIT");
    return { ok: true as const, archivedAt };
  } catch (error) {
    conn.exec("ROLLBACK");
    throw error;
  }
}

export function setChannelHidden(boardId: string, channelId: string, hidden: boolean) {
  ensureBoard(boardId);
  const conn = getDb();
  conn.exec("BEGIN IMMEDIATE");
  try {
    const current = conn.prepare(`${CHANNEL_SELECT} WHERE board_id = ? AND id = ?`).get(boardId, channelId) as ChannelRow | undefined;
    if (!current) {
      conn.exec("ROLLBACK");
      return { ok: false as const, reason: "not-found" as const };
    }
    if (Boolean(current.hidden) === hidden) {
      conn.exec("ROLLBACK");
      return { ok: true as const, hiddenAt: current.hiddenAt == null ? null : Number(current.hiddenAt) };
    }
    const now = Date.now();
    const hiddenAt = hidden ? now : null;
    if (hidden && current.isLive && current.liveActive) {
      conn.prepare("UPDATE channels SET hidden = 1, hidden_at = ?, archived = 1, archived_at = ?, live_active = 0, live_archived_at = ? WHERE board_id = ? AND id = ?")
        .run(hiddenAt, now, now, boardId, channelId);
    } else {
      conn.prepare("UPDATE channels SET hidden = ?, hidden_at = ? WHERE board_id = ? AND id = ?")
        .run(hidden ? 1 : 0, hiddenAt, boardId, channelId);
    }
    conn.exec("COMMIT");
    return { ok: true as const, hiddenAt };
  } catch (error) {
    conn.exec("ROLLBACK");
    throw error;
  }
}

export function deleteChannel(boardId: string, channelId: string) {
  ensureBoard(boardId);
  const conn = getDb();
  const current = conn.prepare(`${CHANNEL_SELECT} WHERE board_id = ? AND id = ?`).get(boardId, channelId) as ChannelRow | undefined;
  if (!current) return { ok: false as const, reason: "not-found" as const };

  const itemCount = conn.prepare("SELECT COUNT(*) as count FROM items WHERE board_id = ? AND channel = ?").get(boardId, channelId) as { count: number };
  const fileRows = conn.prepare("SELECT id FROM items WHERE board_id = ? AND channel = ? AND type = 'file'").all(boardId, channelId) as { id: string }[];
  conn.exec("BEGIN IMMEDIATE");
  try {
    if (current.liveActive) conn.prepare("UPDATE channels SET live_active = 0, live_archived_at = ? WHERE board_id = ? AND id = ?").run(Date.now(), boardId, channelId);
    conn
      .prepare("DELETE FROM reactions WHERE item_id IN (SELECT id FROM items WHERE board_id = ? AND channel = ?)")
      .run(boardId, channelId);
    conn.prepare("DELETE FROM items WHERE board_id = ? AND channel = ?").run(boardId, channelId);
    conn.prepare("DELETE FROM channels WHERE board_id = ? AND id = ?").run(boardId, channelId);
    conn.exec("COMMIT");
  } catch (error) {
    conn.exec("ROLLBACK");
    throw error;
  }
  fileRows.forEach((row) => deleteStoredFileSync(String(row.id)));
  return { ok: true as const, deletedItems: Number(itemCount.count) };
}

export function channelSlugExists(boardId: string, channelSlug: string) {
  if (!boardExists(boardId)) {
    return seedChannels(boardId).some((channel) => channel.slug === channelSlug);
  }
  return Boolean(getDb().prepare("SELECT 1 FROM channels WHERE board_id = ? AND slug = ?").get(boardId, channelSlug));
}

export function getChannelBySlug(boardId: string, channelSlug: string, includeHidden = false) {
  if (!boardExists(boardId)) {
    return seedChannels(boardId).find((channel) => channel.slug === channelSlug);
  }
  const row = getDb()
    .prepare(`${CHANNEL_SELECT} WHERE board_id = ? AND slug = ?`)
    .get(boardId, channelSlug) as ChannelRow | undefined;
  if (!row || (!includeHidden && Boolean(row.hidden))) return undefined;
  return channelRecord(row);
}

export function getChannelForShortcut(boardId: string, channelSlug?: string, includeHidden = false) {
  if (!boardExists(boardId)) {
    const channels = seedChannels(boardId);
    return channelSlug
      ? channels.find((channel) => channel.slug === channelSlug)
      : channels.find((channel) => channel.id === "default") ?? channels[0];
  }

  const visibleFilter = includeHidden ? "" : "AND hidden = 0";
  const row = channelSlug
    ? getDb().prepare(`${CHANNEL_SELECT} WHERE board_id = ? AND slug = ? ${visibleFilter}`).get(boardId, channelSlug) as ChannelRow | undefined
    : getDb().prepare(`${CHANNEL_SELECT} WHERE board_id = ? ${visibleFilter} ORDER BY CASE WHEN id = 'default' THEN 0 ELSE 1 END, position ASC LIMIT 1`).get(boardId) as ChannelRow | undefined;
  return row ? channelRecord(row) : undefined;
}

export function getActiveLiveChannel() {
  const row = getDb().prepare(`
    SELECT channels.board_id as boardId, channels.slug as channelSlug, boards.display_name as title
    FROM channels INDEXED BY channels_one_active_live
    JOIN boards ON boards.id = channels.board_id
    WHERE channels.live_active = 1
    LIMIT 1
  `).get() as { boardId: string; channelSlug: string; title: string } | undefined;
  return row ? { boardId: String(row.boardId), channelSlug: String(row.channelSlug), title: String(row.title) } : null;
}

export function getLatestItemId(boardId: string, channelId: string, includeHidden = false) {
  const row = getDb()
    .prepare("SELECT items.id FROM items JOIN channels ON channels.board_id = items.board_id AND channels.id = items.channel WHERE items.board_id = ? AND items.channel = ? AND (? = 1 OR channels.hidden = 0) ORDER BY items.t DESC, items.rowid DESC LIMIT 1")
    .get(boardId, channelId, includeHidden ? 1 : 0) as { id: string } | undefined;
  return row ? String(row.id) : undefined;
}

export function upsertBoardUser(boardId: string, user: UserRecord) {
  const nick = user.nick || user.display || "익명";
  const display = user.display || nick;
  const normalized = { ...user, nick, display, admin: false };
  if (!boardExists(boardId)) return normalized;
  getDb()
    .prepare(`
      INSERT INTO board_users (board_id, user_id, nick, display, updated_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(board_id, user_id) DO UPDATE SET
        nick = excluded.nick,
        display = excluded.display,
        updated_at = excluded.updated_at
    `)
    .run(boardId, user.id, nick, display, Date.now());
  return normalized;
}

export function wasBoardUserRemoved(boardId: string, userId: string) {
  return Boolean(getDb().prepare("SELECT 1 FROM board_removed_users WHERE board_id = ? AND user_id = ?").get(boardId, userId));
}

export function listBoardUsers(boardId: string) {
  if (!boardExists(boardId)) return [];
  const rows = getDb()
    .prepare("SELECT user_id as userId, nick, display, updated_at as updatedAt FROM board_users WHERE board_id = ? ORDER BY updated_at DESC")
    .all(boardId) as { userId: string; nick: string; display: string; updatedAt: number }[];
  return rows.map((user) => ({
    id: String(user.userId),
    nick: String(user.nick),
    display: String(user.display),
    admin: false,
    lastSeenAt: Number(user.updatedAt),
  }));
}

export function removeBoardUser(boardId: string, userId: string) {
  if (!boardExists(boardId)) return;
  const conn = getDb();
  conn.exec("BEGIN IMMEDIATE");
  try {
    conn.prepare("INSERT INTO board_removed_users (board_id, user_id, removed_at) VALUES (?, ?, ?) ON CONFLICT(board_id, user_id) DO UPDATE SET removed_at = excluded.removed_at")
      .run(boardId, userId, Date.now());
    conn.prepare("DELETE FROM board_users WHERE board_id = ? AND user_id = ?").run(boardId, userId);
    conn.exec("COMMIT");
  } catch (error) {
    conn.exec("ROLLBACK");
    throw error;
  }
}

export function createItem(boardId: string, input: Omit<ItemRecord, "id" | "boardId" | "pinned"> & { id?: string }) {
  ensureBoard(boardId);
  upsertBoardUser(boardId, input.user);
  const item: ItemRecord = {
    ...input,
    id: input.id ?? uid("it"),
    boardId,
    pinned: false,
  };
  getDb()
    .prepare(
      "INSERT INTO items (id, board_id, channel, type, user_id, user_json, session, t, body, link_json, file_json, pinned) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)",
    )
    .run(
      item.id,
      item.boardId,
      item.channel,
      item.type,
      item.user.id,
      JSON.stringify(item.user),
      item.session,
      item.t,
      item.body ?? null,
      item.link ? JSON.stringify(item.link) : null,
      item.file ? JSON.stringify(item.file) : null,
    );
  return item;
}

export function setPinned(itemId: string, pinned: boolean) {
  getDb().prepare("UPDATE items SET pinned = ? WHERE id = ?").run(pinned ? 1 : 0, itemId);
}

export function updateChecklist(itemId: string, taskIndex: number, checked: boolean) {
  const conn = getDb();
  const row = conn.prepare("SELECT type, body FROM items WHERE id = ?").get(itemId) as { type: ItemRecord["type"]; body: string | null } | undefined;
  if (!row) return { ok: false as const, reason: "not-found" as const };
  if (row.type !== "text" || row.body == null) return { ok: false as const, reason: "not-checklist" as const };

  const body = toggleMarkdownChecklist(row.body, taskIndex, checked);
  if (body == null) return { ok: false as const, reason: "task-not-found" as const };
  if (body !== row.body) conn.prepare("UPDATE items SET body = ? WHERE id = ?").run(body, itemId);
  return { ok: true as const, body };
}

export function moveItemToChannel(itemId: string, destinationChannelId: string, includeHidden = false) {
  const conn = getDb();
  const item = conn
    .prepare("SELECT board_id as boardId, channel FROM items WHERE id = ?")
    .get(itemId) as { boardId: string; channel: string } | undefined;
  if (!item) return { ok: false as const, reason: "not-found" as const };
  if (item.channel === destinationChannelId) return { ok: false as const, reason: "same-channel" as const };

  const destination = conn
    .prepare("SELECT id, slug, name FROM channels WHERE board_id = ? AND id = ? AND archived = 0 AND (? = 1 OR hidden = 0)")
    .get(item.boardId, destinationChannelId, includeHidden ? 1 : 0) as { id: string; slug: string; name: string } | undefined;
  if (!destination) return { ok: false as const, reason: "channel-not-found" as const };

  conn.prepare("UPDATE items SET channel = ?, pinned = 0 WHERE id = ?").run(destination.id, itemId);

  return {
    ok: true as const,
    destination: { channelId: String(destination.id), channelSlug: String(destination.slug), channelName: String(destination.name) },
  };
}

export function deleteItem(itemId: string, userId: string, admin: boolean) {
  const conn = getDb();
  const row = conn.prepare("SELECT user_id, user_json FROM items WHERE id = ?").get(itemId) as { user_id?: string; user_json: string } | undefined;
  if (!row) return { ok: true, deleted: false };
  const owner = row.user_id || json<UserRecord>(row.user_json).id;
  if (!admin && owner !== userId) return { ok: false, deleted: false };
  conn.prepare("DELETE FROM reactions WHERE item_id = ?").run(itemId);
  conn.prepare("DELETE FROM items WHERE id = ?").run(itemId);
  deleteStoredFileSync(itemId);
  return { ok: true, deleted: true };
}

export function getItemFile(itemId: string, includeHidden = false) {
  const row = getDb()
    .prepare("SELECT items.file_json FROM items JOIN channels ON channels.board_id = items.board_id AND channels.id = items.channel WHERE items.id = ? AND items.type = 'file' AND (? = 1 OR channels.hidden = 0)")
    .get(itemId, includeHidden ? 1 : 0) as { file_json: string | null } | undefined;
  return row?.file_json ? tryJson<FilePayload>(row.file_json) : null;
}

export function isItemVisible(itemId: string, includeHidden = false) {
  return Boolean(getDb()
    .prepare("SELECT 1 FROM items JOIN channels ON channels.board_id = items.board_id AND channels.id = items.channel WHERE items.id = ? AND (? = 1 OR channels.hidden = 0)")
    .get(itemId, includeHidden ? 1 : 0));
}

export function getItemBoardId(itemId: string) {
  const row = getDb().prepare("SELECT board_id as boardId FROM items WHERE id = ?").get(itemId) as
    | { boardId: string }
    | undefined;
  return row ? String(row.boardId) : null;
}

export function getItemSource(itemId: string, includeHidden = false) {
  const row = getDb()
    .prepare("SELECT items.type, items.body, items.link_json, items.file_json FROM items JOIN channels ON channels.board_id = items.board_id AND channels.id = items.channel WHERE items.id = ? AND (? = 1 OR channels.hidden = 0)")
    .get(itemId, includeHidden ? 1 : 0) as { type: string; body: string | null; link_json: string | null; file_json: string | null } | undefined;
  if (!row) return null;
  return {
    type: row.type as ItemRecord["type"],
    body: row.body == null ? undefined : String(row.body),
    link: row.link_json == null ? undefined : tryJson<LinkPayload>(row.link_json) ?? undefined,
    file: row.file_json == null ? undefined : tryJson<FilePayload>(row.file_json) ?? undefined,
  };
}

const POLL_EMOJIS = ["1️⃣", "2️⃣", "3️⃣", "4️⃣", "5️⃣", "6️⃣", "7️⃣", "8️⃣", "9️⃣", "🔟"];

export function toggleReaction(itemId: string, emoji: string, userId: string) {
  const conn = getDb();
  const current = conn.prepare("SELECT 1 FROM reactions WHERE item_id = ? AND emoji = ? AND user_id = ?").get(itemId, emoji, userId);
  if (current) {
    conn.prepare("DELETE FROM reactions WHERE item_id = ? AND emoji = ? AND user_id = ?").run(itemId, emoji, userId);
  } else {
    if (POLL_EMOJIS.includes(emoji)) {
      const placeholders = POLL_EMOJIS.map(() => "?").join(",");
      conn.prepare(`DELETE FROM reactions WHERE item_id = ? AND user_id = ? AND emoji IN (${placeholders})`).run(itemId, userId, ...POLL_EMOJIS);
    }
    conn.prepare("INSERT OR IGNORE INTO reactions (item_id, emoji, user_id) VALUES (?, ?, ?)").run(itemId, emoji, userId);
  }
}

export function defaultChannelExists(boardId: string, channelId: string, includeHidden = false) {
  if (!boardExists(boardId)) {
    return DEFAULT_CHANNELS.some((channel) => channel.id === channelId);
  }
  return Boolean(getDb()
    .prepare("SELECT 1 FROM channels WHERE board_id = ? AND id = ? AND (? = 1 OR hidden = 0)")
    .get(boardId, channelId, includeHidden ? 1 : 0));
}
