import Database from 'better-sqlite3';
import fs from 'fs';
import path from 'path';

import { ASSISTANT_NAME, DATA_DIR, STORE_DIR } from './config.js';
import { isValidGroupFolder } from './group-folder.js';
import { logger } from './logger.js';
import {
  NewMessage,
  OpenWork,
  RegisteredGroup,
  ScheduledTask,
  TaskRunLog,
  WorkHalt,
} from './types.js';

let db: Database.Database;

function createSchema(database: Database.Database): void {
  database.pragma('recursive_triggers = ON');

  database.exec(`
    CREATE TABLE IF NOT EXISTS chats (
      jid TEXT PRIMARY KEY,
      name TEXT,
      last_message_time TEXT,
      channel TEXT,
      is_group INTEGER DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS messages (
      id TEXT,
      chat_jid TEXT,
      sender TEXT,
      sender_name TEXT,
      forwarded_from TEXT,
      content TEXT,
      timestamp TEXT,
      is_from_me INTEGER,
      is_bot_message INTEGER DEFAULT 0,
      PRIMARY KEY (id, chat_jid),
      FOREIGN KEY (chat_jid) REFERENCES chats(jid)
    );
    CREATE INDEX IF NOT EXISTS idx_timestamp ON messages(timestamp);

    CREATE TABLE IF NOT EXISTS scheduled_tasks (
      id TEXT PRIMARY KEY,
      group_folder TEXT NOT NULL,
      chat_jid TEXT NOT NULL,
      prompt TEXT NOT NULL,
      schedule_type TEXT NOT NULL,
      schedule_value TEXT NOT NULL,
      next_run TEXT,
      last_run TEXT,
      last_result TEXT,
      status TEXT DEFAULT 'active',
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_next_run ON scheduled_tasks(next_run);
    CREATE INDEX IF NOT EXISTS idx_status ON scheduled_tasks(status);

    CREATE TABLE IF NOT EXISTS task_run_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      task_id TEXT NOT NULL,
      run_at TEXT NOT NULL,
      duration_ms INTEGER NOT NULL,
      status TEXT NOT NULL,
      result TEXT,
      error TEXT,
      FOREIGN KEY (task_id) REFERENCES scheduled_tasks(id)
    );
    CREATE INDEX IF NOT EXISTS idx_task_run_logs ON task_run_logs(task_id, run_at);

    CREATE TABLE IF NOT EXISTS open_work (
      id TEXT NOT NULL,
      group_folder TEXT NOT NULL,
      chat_jid TEXT NOT NULL,
      remaining TEXT NOT NULL,
      opened_at TEXT NOT NULL,
      continuation_count INTEGER NOT NULL DEFAULT 0,
      last_continuation_at TEXT,
      empty_continuation_count INTEGER NOT NULL DEFAULT 0,
      pending_task_id TEXT,
      status TEXT NOT NULL DEFAULT 'open',
      halted_kind TEXT,
      halted_reason TEXT,
      PRIMARY KEY (group_folder, id),
      FOREIGN KEY (pending_task_id) REFERENCES scheduled_tasks(id)
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_open_work_pending_task
      ON open_work(pending_task_id) WHERE pending_task_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_open_work_group_status
      ON open_work(group_folder, status);

    CREATE TABLE IF NOT EXISTS router_state (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS sessions (
      group_folder TEXT PRIMARY KEY,
      session_id TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS registered_groups (
      jid TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      folder TEXT NOT NULL UNIQUE,
      trigger_pattern TEXT NOT NULL,
      added_at TEXT NOT NULL,
      container_config TEXT,
      requires_trigger INTEGER DEFAULT 1
    );
  `);

  // Remembers the continuation row that last woke this work, so close_work still
  // resolves after claimOpenWorkTask clears pending_task_id for the running turn.
  try {
    database.exec(`ALTER TABLE open_work ADD COLUMN claimed_task_id TEXT`);
  } catch {
    /* column already exists */
  }
  const openWorkColumns = database.pragma('table_info(open_work)') as Array<{
    name: string;
  }>;
  if (
    !openWorkColumns.some((column) => column.name === 'last_continuation_at')
  ) {
    database.exec(`ALTER TABLE open_work ADD COLUMN last_continuation_at TEXT`);
  }
  database.exec(
    `UPDATE open_work SET last_continuation_at = opened_at
     WHERE continuation_count > 0 AND last_continuation_at IS NULL`,
  );
  if (
    !openWorkColumns.some(
      (column) => column.name === 'empty_continuation_count',
    )
  ) {
    database.exec(
      `ALTER TABLE open_work ADD COLUMN empty_continuation_count INTEGER NOT NULL DEFAULT 0`,
    );
  }
  if (!openWorkColumns.some((column) => column.name === 'halted_kind')) {
    database.exec(`ALTER TABLE open_work ADD COLUMN halted_kind TEXT`);
  }
  database.exec(
    `UPDATE open_work SET halted_kind = 'unknown'
     WHERE status = 'halted' AND halted_kind IS NULL`,
  );

  // Add context_mode column if it doesn't exist (migration for existing DBs)
  try {
    database.exec(
      `ALTER TABLE scheduled_tasks ADD COLUMN context_mode TEXT DEFAULT 'isolated'`,
    );
  } catch {
    /* column already exists */
  }

  // Add script column if it doesn't exist (migration for existing DBs)
  try {
    database.exec(`ALTER TABLE scheduled_tasks ADD COLUMN script TEXT`);
  } catch {
    /* column already exists */
  }

  // Add is_bot_message column if it doesn't exist (migration for existing DBs)
  try {
    database.exec(
      `ALTER TABLE messages ADD COLUMN is_bot_message INTEGER DEFAULT 0`,
    );
    // Backfill: mark existing bot messages that used the content prefix pattern
    database
      .prepare(`UPDATE messages SET is_bot_message = 1 WHERE content LIKE ?`)
      .run(`${ASSISTANT_NAME}:%`);
  } catch {
    /* column already exists */
  }

  // Add is_main column if it doesn't exist (migration for existing DBs)
  try {
    database.exec(
      `ALTER TABLE registered_groups ADD COLUMN is_main INTEGER DEFAULT 0`,
    );
    // Backfill: existing rows with folder = 'main' are the main group
    database.exec(
      `UPDATE registered_groups SET is_main = 1 WHERE folder = 'main'`,
    );
  } catch {
    /* column already exists */
  }

  // Add channel and is_group columns if they don't exist (migration for existing DBs)
  try {
    database.exec(`ALTER TABLE chats ADD COLUMN channel TEXT`);
    database.exec(`ALTER TABLE chats ADD COLUMN is_group INTEGER DEFAULT 0`);
    // Backfill from JID patterns
    database.exec(
      `UPDATE chats SET channel = 'whatsapp', is_group = 1 WHERE jid LIKE '%@g.us'`,
    );
    database.exec(
      `UPDATE chats SET channel = 'whatsapp', is_group = 0 WHERE jid LIKE '%@s.whatsapp.net'`,
    );
    database.exec(
      `UPDATE chats SET channel = 'discord', is_group = 1 WHERE jid LIKE 'dc:%'`,
    );
    database.exec(
      `UPDATE chats SET channel = 'telegram', is_group = 0 WHERE jid LIKE 'tg:%'`,
    );
  } catch {
    /* columns already exist */
  }

  // Add reply context columns if they don't exist (migration for existing DBs)
  try {
    database.exec(`ALTER TABLE messages ADD COLUMN reply_to_message_id TEXT`);
    database.exec(
      `ALTER TABLE messages ADD COLUMN reply_to_message_content TEXT`,
    );
    database.exec(`ALTER TABLE messages ADD COLUMN reply_to_sender_name TEXT`);
  } catch {
    /* columns already exist */
  }

  // Add quoted-fragment column separately: on DBs where the reply_to_* columns
  // already exist, the block above throws on its first ALTER and never reaches
  // this one, so it needs its own try/catch to run.
  try {
    database.exec(`ALTER TABLE messages ADD COLUMN reply_to_quoted_text TEXT`);
  } catch {
    /* column already exists */
  }

  // Add pull-based recall columns (get_message tool): per-message type,
  // attachment path, and feature-specific metadata like image-gen prompts.
  try {
    database.exec(
      `ALTER TABLE messages ADD COLUMN message_type TEXT DEFAULT 'text'`,
    );
  } catch {
    /* column already exists */
  }
  try {
    database.exec(`ALTER TABLE messages ADD COLUMN file_path TEXT`);
  } catch {
    /* column already exists */
  }
  try {
    database.exec(`ALTER TABLE messages ADD COLUMN generation_json TEXT`);
  } catch {
    /* column already exists */
  }
  // Persist Telegram forum-supergroup thread id so that outbound replies from
  // IPC paths (send_message, send_file, scheduled tasks) land in the same
  // topic as the originating incoming message instead of General.
  try {
    database.exec(`ALTER TABLE messages ADD COLUMN thread_id TEXT`);
  } catch {
    /* column already exists */
  }

  const messageColumns = database.pragma('table_info(messages)') as {
    name: string;
  }[];
  if (!messageColumns.some((column) => column.name === 'forwarded_from')) {
    database.exec(`ALTER TABLE messages ADD COLUMN forwarded_from TEXT`);
  }

  const ftsExists = database
    .prepare(
      `SELECT name FROM sqlite_master WHERE type='table' AND name='messages_fts'`,
    )
    .get();
  if (!ftsExists) {
    database.exec(`
      CREATE VIRTUAL TABLE messages_fts USING fts5(
        id UNINDEXED,
        chat_jid UNINDEXED,
        sender_name,
        content,
        generation_prompt,
        tokenize = 'unicode61 remove_diacritics 2'
      );
      INSERT INTO messages_fts(id, chat_jid, sender_name, content, generation_prompt)
      SELECT id, chat_jid,
        COALESCE(sender_name, ''),
        COALESCE(content, ''),
        COALESCE(json_extract(generation_json, '$.prompt'), '')
      FROM messages;
      CREATE TRIGGER messages_ai_fts AFTER INSERT ON messages BEGIN
        INSERT INTO messages_fts(id, chat_jid, sender_name, content, generation_prompt)
        VALUES (
          new.id, new.chat_jid,
          COALESCE(new.sender_name, ''),
          COALESCE(new.content, ''),
          COALESCE(json_extract(new.generation_json, '$.prompt'), '')
        );
      END;
      CREATE TRIGGER messages_ad_fts AFTER DELETE ON messages BEGIN
        DELETE FROM messages_fts WHERE id = old.id AND chat_jid = old.chat_jid;
      END;
      CREATE TRIGGER messages_au_fts AFTER UPDATE ON messages BEGIN
        DELETE FROM messages_fts WHERE id = old.id AND chat_jid = old.chat_jid;
        INSERT INTO messages_fts(id, chat_jid, sender_name, content, generation_prompt)
        VALUES (
          new.id, new.chat_jid,
          COALESCE(new.sender_name, ''),
          COALESCE(new.content, ''),
          COALESCE(json_extract(new.generation_json, '$.prompt'), '')
        );
      END;
    `);
  }
}

export function initDatabase(): void {
  const dbPath = path.join(STORE_DIR, 'messages.db');
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });

  db = new Database(dbPath);
  createSchema(db);

  // Migrate from JSON files if they exist
  migrateJsonState();
}

/** @internal - for tests only. Creates a fresh in-memory database. */
export function _initTestDatabase(): void {
  db = new Database(':memory:');
  createSchema(db);
}

/** @internal - for tests only. */
export function _closeDatabase(): void {
  db.close();
}

/**
 * Store chat metadata only (no message content).
 * Used for all chats to enable group discovery without storing sensitive content.
 */
export function storeChatMetadata(
  chatJid: string,
  timestamp: string,
  name?: string,
  channel?: string,
  isGroup?: boolean,
): void {
  const ch = channel ?? null;
  const group = isGroup === undefined ? null : isGroup ? 1 : 0;

  if (name) {
    // Update with name, preserving existing timestamp if newer
    db.prepare(
      `
      INSERT INTO chats (jid, name, last_message_time, channel, is_group) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(jid) DO UPDATE SET
        name = excluded.name,
        last_message_time = MAX(last_message_time, excluded.last_message_time),
        channel = COALESCE(excluded.channel, channel),
        is_group = COALESCE(excluded.is_group, is_group)
    `,
    ).run(chatJid, name, timestamp, ch, group);
  } else {
    // Update timestamp only, preserve existing name if any
    db.prepare(
      `
      INSERT INTO chats (jid, name, last_message_time, channel, is_group) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(jid) DO UPDATE SET
        last_message_time = MAX(last_message_time, excluded.last_message_time),
        channel = COALESCE(excluded.channel, channel),
        is_group = COALESCE(excluded.is_group, is_group)
    `,
    ).run(chatJid, chatJid, timestamp, ch, group);
  }
}

/**
 * Update chat name without changing timestamp for existing chats.
 * New chats get the current time as their initial timestamp.
 * Used during group metadata sync.
 */
export function updateChatName(chatJid: string, name: string): void {
  db.prepare(
    `
    INSERT INTO chats (jid, name, last_message_time) VALUES (?, ?, ?)
    ON CONFLICT(jid) DO UPDATE SET name = excluded.name
  `,
  ).run(chatJid, name, new Date().toISOString());
}

export interface ChatInfo {
  jid: string;
  name: string;
  last_message_time: string;
  channel: string;
  is_group: number;
}

/**
 * Get all known chats, ordered by most recent activity.
 */
export function getAllChats(): ChatInfo[] {
  return db
    .prepare(
      `
    SELECT jid, name, last_message_time, channel, is_group
    FROM chats
    ORDER BY last_message_time DESC
  `,
    )
    .all() as ChatInfo[];
}

/**
 * Get timestamp of last group metadata sync.
 */
export function getLastGroupSync(): string | null {
  // Store sync time in a special chat entry
  const row = db
    .prepare(`SELECT last_message_time FROM chats WHERE jid = '__group_sync__'`)
    .get() as { last_message_time: string } | undefined;
  return row?.last_message_time || null;
}

/**
 * Record that group metadata was synced.
 */
export function setLastGroupSync(): void {
  const now = new Date().toISOString();
  db.prepare(
    `INSERT OR REPLACE INTO chats (jid, name, last_message_time) VALUES ('__group_sync__', '__group_sync__', ?)`,
  ).run(now);
}

/**
 * Store a message with full content.
 * Only call this for registered groups where message history is needed.
 */
export function storeMessage(msg: NewMessage): void {
  db.prepare(
    `INSERT OR REPLACE INTO messages (id, chat_jid, sender, sender_name, content, timestamp, is_from_me, is_bot_message, reply_to_message_id, reply_to_message_content, reply_to_sender_name, reply_to_quoted_text, message_type, file_path, thread_id, forwarded_from) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    msg.id,
    msg.chat_jid,
    msg.sender,
    msg.sender_name,
    msg.content,
    msg.timestamp,
    msg.is_from_me ? 1 : 0,
    msg.is_bot_message ? 1 : 0,
    msg.reply_to_message_id ?? null,
    msg.reply_to_message_content ?? null,
    msg.reply_to_sender_name ?? null,
    msg.reply_to_quoted_text ?? null,
    msg.message_type ?? 'text',
    msg.file_path ?? null,
    msg.thread_id ?? null,
    msg.forwarded_from ?? null,
  );
}

/**
 * Store a message we sent (bot outbound). Stored with is_bot_message=1 so it
 * doesn't leak back into the agent's context via getNewMessages /
 * getMessagesSince, but is still addressable by get_message(message_id).
 */
export function storeOutgoingMessage(msg: {
  id: string;
  chat_jid: string;
  sender: string;
  sender_name: string;
  content: string;
  timestamp: string;
  message_type: 'text' | 'photo' | 'document' | 'voice' | 'video';
  file_path?: string | null;
  generation?: {
    prompt: string;
    preset?: string;
    original_png_path: string;
    source_message_id?: string;
  } | null;
}): void {
  db.prepare(
    `INSERT OR REPLACE INTO messages (id, chat_jid, sender, sender_name, content, timestamp, is_from_me, is_bot_message, message_type, file_path, generation_json) VALUES (?, ?, ?, ?, ?, ?, 1, 1, ?, ?, ?)`,
  ).run(
    msg.id,
    msg.chat_jid,
    msg.sender,
    msg.sender_name,
    msg.content,
    msg.timestamp,
    msg.message_type,
    msg.file_path ?? null,
    msg.generation ? JSON.stringify(msg.generation) : null,
  );
}

export interface MessageRecord {
  message_id: string;
  chat_jid: string;
  timestamp: string;
  sender: string;
  direction: 'in' | 'out';
  type:
    | 'text'
    | 'photo'
    | 'document'
    | 'voice'
    | 'video'
    | 'sticker'
    | 'system';
  text?: string;
  reply_to_message_id?: string;
  file_path?: string;
  // Telegram forum-supergroup topic id (string-form numeric). Present when
  // the source message was sent inside a topic; undefined for plain chats.
  thread_id?: string;
  generation?: {
    prompt: string;
    preset?: string;
    original_png_path: string;
    source_message_id?: string;
  };
  reactions: Array<{ emoji: string; sender: string; timestamp: string }>;
}

/**
 * Fetch a single message by id + chat_jid, translating the storage row into
 * the get_message return shape. Returns null if the message is not found.
 */
export function getMessageById(
  messageId: string,
  chatJid: string,
): MessageRecord | null {
  const row = db
    .prepare(
      `SELECT id, chat_jid, sender, sender_name, content, timestamp,
              is_from_me, is_bot_message, reply_to_message_id,
              message_type, file_path, generation_json, thread_id
         FROM messages WHERE id = ? AND chat_jid = ?`,
    )
    .get(messageId, chatJid) as
    | {
        id: string;
        chat_jid: string;
        sender: string;
        sender_name: string | null;
        content: string | null;
        timestamp: string;
        is_from_me: number | null;
        is_bot_message: number | null;
        reply_to_message_id: string | null;
        message_type: string | null;
        file_path: string | null;
        generation_json: string | null;
        thread_id: string | null;
      }
    | undefined;
  if (!row) return null;

  const direction: 'in' | 'out' =
    row.is_from_me || row.is_bot_message ? 'out' : 'in';
  const rawType = row.message_type || 'text';
  const type = (
    [
      'text',
      'photo',
      'document',
      'voice',
      'video',
      'sticker',
      'system',
    ].includes(rawType)
      ? rawType
      : 'text'
  ) as MessageRecord['type'];

  // For media messages, content is stored as "[Marker] (path) caption".
  // Strip the "[Marker] (path)" prefix so `text` holds just the caption.
  let text: string | undefined = row.content ?? undefined;
  if (row.file_path && text) {
    const stripped = text
      .replace(/^\s*\[[^\]]+\]\s*(?:\([^)]+\))?\s*/, '')
      .trim();
    text = stripped || undefined;
  } else if (text) {
    text = text.trim() || undefined;
  }

  let generation: MessageRecord['generation'] | undefined;
  if (row.generation_json) {
    try {
      generation = JSON.parse(row.generation_json);
    } catch {
      generation = undefined;
    }
  }

  return {
    message_id: row.id,
    chat_jid: row.chat_jid,
    timestamp: row.timestamp,
    sender: row.sender_name || row.sender,
    direction,
    type,
    text,
    reply_to_message_id: row.reply_to_message_id ?? undefined,
    file_path: row.file_path ?? undefined,
    thread_id: row.thread_id ?? undefined,
    generation,
    reactions: [],
  };
}

// --- search_messages support ---

export interface SearchMessagesParams {
  query: string;
  isRegex?: boolean;
  jids?: string[];
  since?: string;
  until?: string;
  sender?: string;
  messageTypes?: string[];
  includeGeneration?: boolean;
  limit?: number;
}

export type SearchMatchedField =
  | 'content'
  | 'generation_prompt'
  | 'sender_name';

export interface SearchHit {
  message_id: string;
  chat_jid: string;
  timestamp: string;
  sender: string;
  direction: 'in' | 'out';
  type: MessageRecord['type'];
  snippet: string;
  matched_field: SearchMatchedField;
  file_path?: string;
  generation?: MessageRecord['generation'];
}

export interface SearchMessagesResult {
  hits: SearchHit[];
  total_matches: number;
}

export interface ContextMessage {
  message_id: string;
  timestamp: string;
  sender: string;
  direction: 'in' | 'out';
  snippet: string;
}

interface SearchRow {
  id: string;
  chat_jid: string;
  sender: string;
  sender_name: string | null;
  content: string | null;
  timestamp: string;
  is_from_me: number | null;
  is_bot_message: number | null;
  message_type: string | null;
  file_path: string | null;
  generation_json: string | null;
  generation_prompt: string | null;
  fts_snippet?: string | null;
}

const SNIPPET_RADIUS_CHARS = 60;
const CONTEXT_SNIPPET_CHARS = 100;
const VALID_MESSAGE_TYPES: MessageRecord['type'][] = [
  'text',
  'photo',
  'document',
  'voice',
  'video',
  'sticker',
  'system',
];

function buildFtsMatchExpression(
  rawQuery: string,
  includeGeneration: boolean,
): string | null {
  const sanitized = rawQuery.replace(/[^\p{L}\p{N}\s_]/gu, ' ').trim();
  if (!sanitized) return null;
  const tokens = sanitized
    .split(/\s+/)
    .filter(Boolean)
    .map((t) => `"${t.replace(/"/g, '""')}"*`);
  if (tokens.length === 0) return null;
  const cols = includeGeneration
    ? '{sender_name content generation_prompt}'
    : '{sender_name content}';
  return `${cols} : (${tokens.join(' ')})`;
}

function buildFilterClauses(
  jids: string[],
  since: string | undefined,
  until: string | undefined,
  sender: string | undefined,
  messageTypes: string[],
  alias: string = 'm',
): { clauses: string[]; params: unknown[] } {
  const clauses: string[] = [];
  const params: unknown[] = [];
  if (jids.length > 0) {
    clauses.push(`${alias}.chat_jid IN (${jids.map(() => '?').join(',')})`);
    params.push(...jids);
  }
  if (since) {
    clauses.push(`${alias}.timestamp >= ?`);
    params.push(since);
  }
  if (until) {
    clauses.push(`${alias}.timestamp <= ?`);
    params.push(until);
  }
  if (sender) {
    clauses.push(`LOWER(COALESCE(${alias}.sender_name, '')) = LOWER(?)`);
    params.push(sender);
  }
  if (messageTypes.length > 0) {
    clauses.push(
      `COALESCE(${alias}.message_type, 'text') IN (${messageTypes
        .map(() => '?')
        .join(',')})`,
    );
    params.push(...messageTypes);
  }
  return { clauses, params };
}

function rowDirection(row: {
  is_from_me: number | null;
  is_bot_message: number | null;
}): 'in' | 'out' {
  return row.is_from_me || row.is_bot_message ? 'out' : 'in';
}

function rowType(rawType: string | null): MessageRecord['type'] {
  const t = (rawType ?? 'text') as MessageRecord['type'];
  return VALID_MESSAGE_TYPES.includes(t) ? t : 'text';
}

function detectMatchedFieldSubstring(
  query: string,
  row: SearchRow,
  includeGeneration: boolean,
): SearchMatchedField {
  const q = query.toLowerCase();
  if ((row.content ?? '').toLowerCase().includes(q)) return 'content';
  if (
    includeGeneration &&
    (row.generation_prompt ?? '').toLowerCase().includes(q)
  ) {
    return 'generation_prompt';
  }
  if ((row.sender_name ?? '').toLowerCase().includes(q)) return 'sender_name';
  return 'content';
}

function detectMatchedFieldRegex(
  re: RegExp,
  row: SearchRow,
  includeGeneration: boolean,
): SearchMatchedField | null {
  if (row.content && re.test(row.content)) return 'content';
  if (
    includeGeneration &&
    row.generation_prompt &&
    re.test(row.generation_prompt)
  ) {
    return 'generation_prompt';
  }
  if (row.sender_name && re.test(row.sender_name)) return 'sender_name';
  return null;
}

function buildJsSnippet(source: string, index: number, length: number): string {
  const start = Math.max(0, index - SNIPPET_RADIUS_CHARS);
  const end = Math.min(source.length, index + length + SNIPPET_RADIUS_CHARS);
  const before = source.slice(start, index);
  const matched = source.slice(index, index + length);
  const after = source.slice(index + length, end);
  const prefix = start > 0 ? '...' : '';
  const suffix = end < source.length ? '...' : '';
  return `${prefix}${before}**${matched}**${after}${suffix}`;
}

function buildContextSnippet(content: string | null): string {
  const text = (content ?? '').trim();
  if (text.length <= CONTEXT_SNIPPET_CHARS) return text;
  return `${text.slice(0, CONTEXT_SNIPPET_CHARS)}...`;
}

function rowToHit(
  row: SearchRow,
  matchedField: SearchMatchedField,
  snippet: string,
): SearchHit {
  let generation: MessageRecord['generation'] | undefined;
  if (row.generation_json) {
    try {
      generation = JSON.parse(row.generation_json);
    } catch {
      generation = undefined;
    }
  }
  return {
    message_id: row.id,
    chat_jid: row.chat_jid,
    timestamp: row.timestamp,
    sender: row.sender_name || row.sender,
    direction: rowDirection(row),
    type: rowType(row.message_type),
    snippet,
    matched_field: matchedField,
    file_path: row.file_path ?? undefined,
    generation,
  };
}

export function searchMessages(
  params: SearchMessagesParams,
): SearchMessagesResult {
  const limit = Math.max(1, Math.min(params.limit ?? 20, 100));
  const includeGeneration = params.includeGeneration ?? true;
  const jids = params.jids ?? [];
  const messageTypes = (params.messageTypes ?? []).filter(
    (t) => t && t !== 'all',
  );
  const sender = params.sender;
  const since = params.since;
  const until = params.until;

  if (params.isRegex) {
    let re: RegExp;
    try {
      re = new RegExp(params.query, 'i');
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(`invalid regex: ${msg}`, { cause: err });
    }

    const { clauses, params: clauseParams } = buildFilterClauses(
      jids,
      since,
      until,
      sender,
      messageTypes,
    );
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const sql = `
      SELECT m.id, m.chat_jid, m.sender, m.sender_name, m.content, m.timestamp,
             m.is_from_me, m.is_bot_message, m.message_type, m.file_path,
             m.generation_json,
             COALESCE(json_extract(m.generation_json, '$.prompt'), '') AS generation_prompt
      FROM messages m
      ${where}
      ORDER BY m.timestamp DESC
    `;
    const candidates = db.prepare(sql).all(...clauseParams) as SearchRow[];

    const hits: SearchHit[] = [];
    let total = 0;
    for (const row of candidates) {
      const matched = detectMatchedFieldRegex(re, row, includeGeneration);
      if (!matched) continue;
      total += 1;
      if (hits.length >= limit) continue;
      const source =
        matched === 'content'
          ? (row.content ?? '')
          : matched === 'generation_prompt'
            ? (row.generation_prompt ?? '')
            : (row.sender_name ?? '');
      re.lastIndex = 0;
      const m = re.exec(source);
      const snippet = m
        ? buildJsSnippet(source, m.index, m[0].length)
        : source.slice(0, SNIPPET_RADIUS_CHARS * 2);
      hits.push(rowToHit(row, matched, snippet));
    }
    return { hits, total_matches: total };
  }

  const matchExpr = buildFtsMatchExpression(params.query, includeGeneration);
  if (!matchExpr) {
    return { hits: [], total_matches: 0 };
  }

  const { clauses, params: clauseParams } = buildFilterClauses(
    jids,
    since,
    until,
    sender,
    messageTypes,
  );
  const allClauses = ['messages_fts MATCH ?', ...clauses];
  const where = `WHERE ${allClauses.join(' AND ')}`;

  const countSql = `
    SELECT COUNT(*) AS cnt
    FROM messages_fts
    JOIN messages m ON m.id = messages_fts.id AND m.chat_jid = messages_fts.chat_jid
    ${where}
  `;
  const countRow = db.prepare(countSql).get(matchExpr, ...clauseParams) as
    | { cnt: number }
    | undefined;
  const total = countRow?.cnt ?? 0;

  const sql = `
    SELECT m.id, m.chat_jid, m.sender, m.sender_name, m.content, m.timestamp,
           m.is_from_me, m.is_bot_message, m.message_type, m.file_path,
           m.generation_json,
           COALESCE(json_extract(m.generation_json, '$.prompt'), '') AS generation_prompt,
           snippet(messages_fts, -1, '**', '**', '...', 16) AS fts_snippet
    FROM messages_fts
    JOIN messages m ON m.id = messages_fts.id AND m.chat_jid = messages_fts.chat_jid
    ${where}
    ORDER BY m.timestamp DESC
    LIMIT ?
  `;
  const rows = db
    .prepare(sql)
    .all(matchExpr, ...clauseParams, limit) as SearchRow[];

  const hits: SearchHit[] = rows.map((row) => {
    const matched = detectMatchedFieldSubstring(
      params.query,
      row,
      includeGeneration,
    );
    const snippet =
      row.fts_snippet && row.fts_snippet.length > 0
        ? row.fts_snippet
        : buildContextSnippet(row.content);
    return rowToHit(row, matched, snippet);
  });

  return { hits, total_matches: total };
}

export function getMessagesAroundTimestamp(
  chatJid: string,
  timestamp: string,
  messageId: string,
  n: number,
): ContextMessage[] {
  if (n <= 0) return [];
  const before = db
    .prepare(
      `SELECT id, sender, sender_name, content, timestamp, is_from_me, is_bot_message
         FROM messages
        WHERE chat_jid = ? AND timestamp < ? AND id != ?
        ORDER BY timestamp DESC
        LIMIT ?`,
    )
    .all(chatJid, timestamp, messageId, n) as Array<{
    id: string;
    sender: string;
    sender_name: string | null;
    content: string | null;
    timestamp: string;
    is_from_me: number | null;
    is_bot_message: number | null;
  }>;
  const after = db
    .prepare(
      `SELECT id, sender, sender_name, content, timestamp, is_from_me, is_bot_message
         FROM messages
        WHERE chat_jid = ? AND timestamp > ? AND id != ?
        ORDER BY timestamp ASC
        LIMIT ?`,
    )
    .all(chatJid, timestamp, messageId, n) as Array<{
    id: string;
    sender: string;
    sender_name: string | null;
    content: string | null;
    timestamp: string;
    is_from_me: number | null;
    is_bot_message: number | null;
  }>;
  return [...before.reverse(), ...after].map((row) => ({
    message_id: row.id,
    timestamp: row.timestamp,
    sender: row.sender_name || row.sender,
    direction: rowDirection(row),
    snippet: buildContextSnippet(row.content),
  }));
}

/**
 * Store a message directly.
 */
export function storeMessageDirect(msg: {
  id: string;
  chat_jid: string;
  sender: string;
  sender_name: string;
  content: string;
  timestamp: string;
  is_from_me: boolean;
  is_bot_message?: boolean;
}): void {
  db.prepare(
    `INSERT OR REPLACE INTO messages (id, chat_jid, sender, sender_name, content, timestamp, is_from_me, is_bot_message) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    msg.id,
    msg.chat_jid,
    msg.sender,
    msg.sender_name,
    msg.content,
    msg.timestamp,
    msg.is_from_me ? 1 : 0,
    msg.is_bot_message ? 1 : 0,
  );
}

export function getNewMessages(
  jids: string[],
  lastTimestamp: string,
  botPrefix: string,
  limit: number = 200,
): { messages: NewMessage[]; newTimestamp: string } {
  if (jids.length === 0) return { messages: [], newTimestamp: lastTimestamp };

  const placeholders = jids.map(() => '?').join(',');
  // Filter bot messages using both the is_bot_message flag AND the content
  // prefix as a backstop for messages written before the migration ran.
  // Subquery takes the N most recent, outer query re-sorts chronologically.
  const sql = `
    SELECT * FROM (
      SELECT id, chat_jid, sender, sender_name, content, timestamp, is_from_me,
             reply_to_message_id, reply_to_message_content, reply_to_sender_name,
             reply_to_quoted_text, thread_id, forwarded_from
      FROM messages
      WHERE timestamp > ? AND chat_jid IN (${placeholders})
        AND is_bot_message = 0 AND content NOT LIKE ?
        AND content != '' AND content IS NOT NULL
      ORDER BY timestamp DESC
      LIMIT ?
    ) ORDER BY timestamp
  `;

  const rows = db
    .prepare(sql)
    .all(lastTimestamp, ...jids, `${botPrefix}:%`, limit) as NewMessage[];

  let newTimestamp = lastTimestamp;
  for (const row of rows) {
    if (row.timestamp > newTimestamp) newTimestamp = row.timestamp;
  }

  return { messages: rows, newTimestamp };
}

export function getMessagesSince(
  chatJid: string,
  sinceTimestamp: string,
  botPrefix: string,
  limit: number = 200,
): NewMessage[] {
  // Filter bot messages using both the is_bot_message flag AND the content
  // prefix as a backstop for messages written before the migration ran.
  // Subquery takes the N most recent, outer query re-sorts chronologically.
  const sql = `
    SELECT * FROM (
      SELECT id, chat_jid, sender, sender_name, content, timestamp, is_from_me,
             reply_to_message_id, reply_to_message_content, reply_to_sender_name,
             reply_to_quoted_text, thread_id, forwarded_from
      FROM messages
      WHERE chat_jid = ? AND timestamp > ?
        AND is_bot_message = 0 AND content NOT LIKE ?
        AND content != '' AND content IS NOT NULL
      ORDER BY timestamp DESC
      LIMIT ?
    ) ORDER BY timestamp
  `;
  return db
    .prepare(sql)
    .all(chatJid, sinceTimestamp, `${botPrefix}:%`, limit) as NewMessage[];
}

export function getLastBotMessageTimestamp(
  chatJid: string,
  botPrefix: string,
): string | undefined {
  const row = db
    .prepare(
      `SELECT MAX(timestamp) as ts FROM messages
       WHERE chat_jid = ? AND (is_bot_message = 1 OR content LIKE ?)`,
    )
    .get(chatJid, `${botPrefix}:%`) as { ts: string | null } | undefined;
  return row?.ts ?? undefined;
}

export function getLastUserMessageId(chatJid: string): string | null {
  const row = db
    .prepare(
      `SELECT id FROM messages
       WHERE chat_jid = ? AND is_from_me = 0 AND is_bot_message = 0
       ORDER BY timestamp DESC LIMIT 1`,
    )
    .get(chatJid) as { id: string } | undefined;
  return row?.id ?? null;
}

/**
 * Most recent topic the user wrote in for this chat. Used by out-of-band
 * outbound IPC paths (send_message from cron, send_file, scheduler) so that
 * replies land in the same topic instead of always going to General.
 *
 * SEMANTICS — "last incoming with non-null thread_id". This deliberately
 * IGNORES General-channel messages (thread_id IS NULL) and bot/outgoing
 * messages, so a user sequence "topic A → General → topic A → General"
 * still routes the next out-of-band reply to topic A. If you need
 * "wherever the user spoke last including General", read thread_id from
 * the last NewMessage directly.
 *
 * For direct turn-replies (processGroupMessages), thread_id is taken from
 * the originating message itself, not from this lookup, so there's no
 * routing surprise on the in-line response path.
 *
 * Returns undefined for plain chats, DMs (no topics), and groups where
 * the user has never written in any topic.
 */
export function getLastIncomingThreadId(chatJid: string): string | undefined {
  const row = db
    .prepare(
      `SELECT thread_id FROM messages
       WHERE chat_jid = ? AND is_from_me = 0 AND is_bot_message = 0
         AND thread_id IS NOT NULL
       ORDER BY timestamp DESC LIMIT 1`,
    )
    .get(chatJid) as { thread_id: string | null } | undefined;
  return row?.thread_id ?? undefined;
}

export function createTask(
  task: Omit<ScheduledTask, 'last_run' | 'last_result'>,
): void {
  db.prepare(
    `
    INSERT INTO scheduled_tasks (id, group_folder, chat_jid, prompt, script, schedule_type, schedule_value, context_mode, next_run, status, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `,
  ).run(
    task.id,
    task.group_folder,
    task.chat_jid,
    task.prompt,
    task.script || null,
    task.schedule_type,
    task.schedule_value,
    task.context_mode || 'isolated',
    task.next_run,
    task.status,
    task.created_at,
  );
}

export function upsertOpenWork(input: {
  id: string;
  group_folder: string;
  chat_jid: string;
  remaining: string;
  opened_at: string;
  reopenHalted?: {
    resetContinuationCount: boolean;
    resetEmptyContinuationCount: boolean;
  };
}): { accepted: true; work: OpenWork } | { accepted: false; reason: string } {
  return db.transaction(() => {
    const existing = getOpenWork(input.group_folder, input.id);
    if (existing?.status === 'halted' && !input.reopenHalted) {
      return {
        accepted: false as const,
        reason: existing.halted_reason ?? 'work continuation is halted',
      };
    }
    if (existing?.status === 'halted') {
      db.prepare(
        `UPDATE open_work
         SET chat_jid = ?, remaining = ?, opened_at = ?,
             continuation_count = CASE WHEN ? THEN 0 ELSE continuation_count END,
             empty_continuation_count = CASE WHEN ? THEN 0 ELSE empty_continuation_count END,
             pending_task_id = NULL,
             claimed_task_id = NULL, status = 'open',
             halted_kind = NULL, halted_reason = NULL
         WHERE group_folder = ? AND id = ? AND status = 'halted'`,
      ).run(
        input.chat_jid,
        input.remaining,
        input.opened_at,
        input.reopenHalted!.resetContinuationCount ? 1 : 0,
        input.reopenHalted!.resetEmptyContinuationCount ? 1 : 0,
        input.group_folder,
        input.id,
      );
      return {
        accepted: true as const,
        work: getOpenWork(input.group_folder, input.id)!,
      };
    }
    db.prepare(
      `INSERT INTO open_work (
         id, group_folder, chat_jid, remaining, opened_at
       ) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(group_folder, id) DO UPDATE SET
         chat_jid = excluded.chat_jid,
         remaining = excluded.remaining`,
    ).run(
      input.id,
      input.group_folder,
      input.chat_jid,
      input.remaining,
      input.opened_at,
    );
    const work = getOpenWork(input.group_folder, input.id)!;
    if (work.pending_task_id) {
      db.prepare('UPDATE scheduled_tasks SET prompt = ? WHERE id = ?').run(
        input.remaining,
        work.pending_task_id,
      );
    }
    return { accepted: true as const, work };
  })();
}

export function getOpenWork(
  groupFolder: string,
  id: string,
): OpenWork | undefined {
  return db
    .prepare('SELECT * FROM open_work WHERE group_folder = ? AND id = ?')
    .get(groupFolder, id) as OpenWork | undefined;
}

export function getOpenWorkForGroup(groupFolder: string): OpenWork[] {
  return db
    .prepare(
      `SELECT * FROM open_work
       WHERE group_folder = ? AND status = 'open'
       ORDER BY opened_at, id`,
    )
    .all(groupFolder) as OpenWork[];
}

export function getAllOpenWork(): OpenWork[] {
  return db
    .prepare(
      `SELECT * FROM open_work
       WHERE status = 'open'
       ORDER BY opened_at, group_folder, id`,
    )
    .all() as OpenWork[];
}

export function getAllWork(): OpenWork[] {
  return db
    .prepare('SELECT * FROM open_work ORDER BY opened_at, group_folder, id')
    .all() as OpenWork[];
}

/**
 * Resolves what a caller passed to the work record it means: either the work's
 * own id, or the id of the continuation row that carries it. A woken session is
 * handed the task row id and not the work id, so without this the most natural
 * close_work call reports `closed: false` and the work keeps re-firing.
 */
export function resolveOpenWorkId(
  groupFolder: string,
  idOrTaskId: string,
): string | undefined {
  if (getOpenWork(groupFolder, idOrTaskId)) return idOrTaskId;
  const work = db
    .prepare(
      `SELECT id FROM open_work
       WHERE group_folder = ? AND (pending_task_id = ? OR claimed_task_id = ?)`,
    )
    .get(groupFolder, idOrTaskId, idOrTaskId) as { id: string } | undefined;
  return work?.id;
}

export function closeOpenWork(
  groupFolder: string,
  idOrTaskId: string,
): boolean {
  return db.transaction(() => {
    const id = resolveOpenWorkId(groupFolder, idOrTaskId);
    if (!id) return false;
    const work = getOpenWork(groupFolder, id);
    if (!work) return false;
    db.prepare('DELETE FROM open_work WHERE group_folder = ? AND id = ?').run(
      groupFolder,
      id,
    );
    if (work.pending_task_id) deleteTask(work.pending_task_id);
    return true;
  })();
}

export function scheduleOpenWorkTask(
  work: OpenWork,
  task: Omit<ScheduledTask, 'last_run' | 'last_result'>,
  resetContinuationCount = false,
): boolean {
  return db.transaction(() => {
    const current = getOpenWork(work.group_folder, work.id);
    if (
      !current ||
      current.status !== 'open' ||
      current.pending_task_id !== null
    ) {
      return false;
    }
    createTask(task);
    const result = db
      .prepare(
        `UPDATE open_work
         SET pending_task_id = ?,
             continuation_count = CASE WHEN ? THEN 1 ELSE continuation_count + 1 END,
             last_continuation_at = ?
         WHERE group_folder = ? AND id = ?
           AND status = 'open' AND pending_task_id IS NULL`,
      )
      .run(
        task.id,
        resetContinuationCount ? 1 : 0,
        task.created_at,
        work.group_folder,
        work.id,
      );
    if (result.changes === 0) {
      deleteTask(task.id);
      return false;
    }
    return true;
  })();
}

export function recordOpenWorkContinuationOutcome(
  groupFolder: string,
  id: string,
  hadEffect: boolean,
): OpenWork | undefined {
  db.prepare(
    `UPDATE open_work
     SET empty_continuation_count = CASE
       WHEN ? THEN 0
       ELSE empty_continuation_count + 1
     END
     WHERE group_folder = ? AND id = ? AND status = 'open'`,
  ).run(hadEffect ? 1 : 0, groupFolder, id);
  return getOpenWork(groupFolder, id);
}

export function claimOpenWorkTask(taskId: string): OpenWork | undefined {
  return db.transaction(() => {
    const work = db
      .prepare('SELECT * FROM open_work WHERE pending_task_id = ?')
      .get(taskId) as OpenWork | undefined;
    if (!work) return undefined;
    db.prepare(
      `UPDATE open_work SET pending_task_id = NULL, claimed_task_id = ?
       WHERE group_folder = ? AND id = ? AND pending_task_id = ?`,
    ).run(taskId, work.group_folder, work.id, taskId);
    return { ...work, pending_task_id: null, claimed_task_id: taskId };
  })();
}

export function haltOpenWork(
  groupFolder: string,
  id: string,
  halt: WorkHalt,
): boolean {
  return db.transaction(() => {
    const work = getOpenWork(groupFolder, id);
    if (!work || work.status !== 'open') return false;
    const result = db
      .prepare(
        `UPDATE open_work
         SET status = 'halted', halted_kind = ?, halted_reason = ?
         WHERE group_folder = ? AND id = ? AND status = 'open'`,
      )
      .run(halt.kind, halt.reason, groupFolder, id);
    if (result.changes === 1 && work.pending_task_id) {
      deleteTask(work.pending_task_id);
    }
    return result.changes === 1;
  })();
}

export function getTaskById(id: string): ScheduledTask | undefined {
  return db.prepare('SELECT * FROM scheduled_tasks WHERE id = ?').get(id) as
    | ScheduledTask
    | undefined;
}

export function getTasksForGroup(groupFolder: string): ScheduledTask[] {
  return db
    .prepare(
      'SELECT * FROM scheduled_tasks WHERE group_folder = ? ORDER BY created_at DESC',
    )
    .all(groupFolder) as ScheduledTask[];
}

export function getAllTasks(): ScheduledTask[] {
  return db
    .prepare('SELECT * FROM scheduled_tasks ORDER BY created_at DESC')
    .all() as ScheduledTask[];
}

export function updateTask(
  id: string,
  updates: Partial<
    Pick<
      ScheduledTask,
      | 'prompt'
      | 'script'
      | 'schedule_type'
      | 'schedule_value'
      | 'next_run'
      | 'status'
    >
  >,
): void {
  const fields: string[] = [];
  const values: unknown[] = [];

  if (updates.prompt !== undefined) {
    fields.push('prompt = ?');
    values.push(updates.prompt);
  }
  if (updates.script !== undefined) {
    fields.push('script = ?');
    values.push(updates.script || null);
  }
  if (updates.schedule_type !== undefined) {
    fields.push('schedule_type = ?');
    values.push(updates.schedule_type);
  }
  if (updates.schedule_value !== undefined) {
    fields.push('schedule_value = ?');
    values.push(updates.schedule_value);
  }
  if (updates.next_run !== undefined) {
    fields.push('next_run = ?');
    values.push(updates.next_run);
  }
  if (updates.status !== undefined) {
    fields.push('status = ?');
    values.push(updates.status);
  }

  if (fields.length === 0) return;

  values.push(id);
  db.prepare(
    `UPDATE scheduled_tasks SET ${fields.join(', ')} WHERE id = ?`,
  ).run(...values);
}

export function deleteTask(id: string): void {
  // Delete child records first (FK constraint). open_work.pending_task_id
  // references this row, so drop the link before the row goes: otherwise the
  // delete throws, the caller has already answered "cancellation requested",
  // and the task survives to fire anyway.
  db.prepare(
    'UPDATE open_work SET pending_task_id = NULL WHERE pending_task_id = ?',
  ).run(id);
  db.prepare('DELETE FROM task_run_logs WHERE task_id = ?').run(id);
  db.prepare('DELETE FROM scheduled_tasks WHERE id = ?').run(id);
}

export function getDueTasks(): ScheduledTask[] {
  const now = new Date().toISOString();
  return db
    .prepare(
      `
    SELECT * FROM scheduled_tasks
    WHERE status = 'active' AND next_run IS NOT NULL AND next_run <= ?
    ORDER BY next_run
  `,
    )
    .all(now) as ScheduledTask[];
}

export function updateTaskAfterRun(
  id: string,
  nextRun: string | null,
  lastResult: string,
): void {
  const now = new Date().toISOString();
  db.prepare(
    `
    UPDATE scheduled_tasks
    SET next_run = ?, last_run = ?, last_result = ?, status = CASE WHEN ? IS NULL THEN 'completed' ELSE status END
    WHERE id = ?
  `,
  ).run(nextRun, now, lastResult, nextRun, id);
}

export function logTaskRun(log: TaskRunLog): void {
  db.prepare(
    `
    INSERT INTO task_run_logs (task_id, run_at, duration_ms, status, result, error)
    VALUES (?, ?, ?, ?, ?, ?)
  `,
  ).run(
    log.task_id,
    log.run_at,
    log.duration_ms,
    log.status,
    log.result,
    log.error,
  );
}

// --- Router state accessors ---

export function getRouterState(key: string): string | undefined {
  const row = db
    .prepare('SELECT value FROM router_state WHERE key = ?')
    .get(key) as { value: string } | undefined;
  return row?.value;
}

export function setRouterState(key: string, value: string): void {
  db.prepare(
    'INSERT OR REPLACE INTO router_state (key, value) VALUES (?, ?)',
  ).run(key, value);
}

// --- Session accessors ---

export function getSession(groupFolder: string): string | undefined {
  const row = db
    .prepare('SELECT session_id FROM sessions WHERE group_folder = ?')
    .get(groupFolder) as { session_id: string } | undefined;
  return row?.session_id;
}

export function setSession(groupFolder: string, sessionId: string): void {
  db.prepare(
    'INSERT OR REPLACE INTO sessions (group_folder, session_id) VALUES (?, ?)',
  ).run(groupFolder, sessionId);
}

export function deleteSession(groupFolder: string): void {
  db.prepare('DELETE FROM sessions WHERE group_folder = ?').run(groupFolder);
}

export function getAllSessions(): Record<string, string> {
  const rows = db
    .prepare('SELECT group_folder, session_id FROM sessions')
    .all() as Array<{ group_folder: string; session_id: string }>;
  const result: Record<string, string> = {};
  for (const row of rows) {
    result[row.group_folder] = row.session_id;
  }
  return result;
}

// --- Registered group accessors ---

export function getRegisteredGroup(
  jid: string,
): (RegisteredGroup & { jid: string }) | undefined {
  const row = db
    .prepare('SELECT * FROM registered_groups WHERE jid = ?')
    .get(jid) as
    | {
        jid: string;
        name: string;
        folder: string;
        trigger_pattern: string;
        added_at: string;
        container_config: string | null;
        requires_trigger: number | null;
        is_main: number | null;
      }
    | undefined;
  if (!row) return undefined;
  if (!isValidGroupFolder(row.folder)) {
    logger.warn(
      { jid: row.jid, folder: row.folder },
      'Skipping registered group with invalid folder',
    );
    return undefined;
  }
  return {
    jid: row.jid,
    name: row.name,
    folder: row.folder,
    trigger: row.trigger_pattern,
    added_at: row.added_at,
    containerConfig: row.container_config
      ? JSON.parse(row.container_config)
      : undefined,
    requiresTrigger:
      row.requires_trigger === null ? undefined : row.requires_trigger === 1,
    isMain: row.is_main === 1 ? true : undefined,
  };
}

export function setRegisteredGroup(jid: string, group: RegisteredGroup): void {
  if (!isValidGroupFolder(group.folder)) {
    throw new Error(`Invalid group folder "${group.folder}" for JID ${jid}`);
  }
  db.prepare(
    `INSERT OR REPLACE INTO registered_groups (jid, name, folder, trigger_pattern, added_at, container_config, requires_trigger, is_main)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    jid,
    group.name,
    group.folder,
    group.trigger,
    group.added_at,
    group.containerConfig ? JSON.stringify(group.containerConfig) : null,
    group.requiresTrigger === undefined ? 1 : group.requiresTrigger ? 1 : 0,
    group.isMain ? 1 : 0,
  );
}

export function getAllRegisteredGroups(): Record<string, RegisteredGroup> {
  const rows = db.prepare('SELECT * FROM registered_groups').all() as Array<{
    jid: string;
    name: string;
    folder: string;
    trigger_pattern: string;
    added_at: string;
    container_config: string | null;
    requires_trigger: number | null;
    is_main: number | null;
  }>;
  const result: Record<string, RegisteredGroup> = {};
  for (const row of rows) {
    if (!isValidGroupFolder(row.folder)) {
      logger.warn(
        { jid: row.jid, folder: row.folder },
        'Skipping registered group with invalid folder',
      );
      continue;
    }
    result[row.jid] = {
      name: row.name,
      folder: row.folder,
      trigger: row.trigger_pattern,
      added_at: row.added_at,
      containerConfig: row.container_config
        ? JSON.parse(row.container_config)
        : undefined,
      requiresTrigger:
        row.requires_trigger === null ? undefined : row.requires_trigger === 1,
      isMain: row.is_main === 1 ? true : undefined,
    };
  }
  return result;
}

// --- JSON migration ---

function migrateJsonState(): void {
  const migrateFile = (filename: string) => {
    const filePath = path.join(DATA_DIR, filename);
    if (!fs.existsSync(filePath)) return null;
    try {
      const data = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
      fs.renameSync(filePath, `${filePath}.migrated`);
      return data;
    } catch {
      return null;
    }
  };

  // Migrate router_state.json
  const routerState = migrateFile('router_state.json') as {
    last_timestamp?: string;
    last_agent_timestamp?: Record<string, string>;
  } | null;
  if (routerState) {
    if (routerState.last_timestamp) {
      setRouterState('last_timestamp', routerState.last_timestamp);
    }
    if (routerState.last_agent_timestamp) {
      setRouterState(
        'last_agent_timestamp',
        JSON.stringify(routerState.last_agent_timestamp),
      );
    }
  }

  // Migrate sessions.json
  const sessions = migrateFile('sessions.json') as Record<
    string,
    string
  > | null;
  if (sessions) {
    for (const [folder, sessionId] of Object.entries(sessions)) {
      setSession(folder, sessionId);
    }
  }

  // Migrate registered_groups.json
  const groups = migrateFile('registered_groups.json') as Record<
    string,
    RegisteredGroup
  > | null;
  if (groups) {
    for (const [jid, group] of Object.entries(groups)) {
      try {
        setRegisteredGroup(jid, group);
      } catch (err) {
        logger.warn(
          { jid, folder: group.folder, err },
          'Skipping migrated registered group with invalid folder',
        );
      }
    }
  }
}
