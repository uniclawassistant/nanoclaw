import Database from 'better-sqlite3';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { describe, expect, it, vi } from 'vitest';

describe('database migrations', () => {
  it('adds nullable forward attribution to populated messages and preserves it on reopen', async () => {
    const repoRoot = process.cwd();
    const tempDir = fs.mkdtempSync(
      path.join(
        process.env.PAPERCLIP_RUN_SCRATCH_DIR || os.tmpdir(),
        'nanoclaw-forward-migration-',
      ),
    );
    vi.resetModules();
    vi.doMock('./env.js', () => ({ readEnvFile: () => ({}) }));
    let closeDatabase: (() => void) | undefined;

    try {
      process.chdir(tempDir);
      fs.mkdirSync(path.join(tempDir, 'store'), { recursive: true });
      const dbPath = path.join(tempDir, 'store', 'messages.db');
      const legacyDb = new Database(dbPath);
      legacyDb.exec(`
        CREATE TABLE chats (jid TEXT PRIMARY KEY, name TEXT, last_message_time TEXT);
        CREATE TABLE messages (
          id TEXT, chat_jid TEXT, sender TEXT, sender_name TEXT, content TEXT,
          timestamp TEXT, is_from_me INTEGER, is_bot_message INTEGER DEFAULT 0,
          PRIMARY KEY (id, chat_jid)
        );
        INSERT INTO chats VALUES ('tg:123', 'Fedor', '2024-01-01T00:00:00.000Z');
        INSERT INTO messages VALUES (
          'old', 'tg:123', '1', 'Fedor', 'Legacy body',
          '2024-01-01T00:00:01.000Z', 0, 0
        );
      `);
      legacyDb.close();

      const {
        initDatabase,
        _closeDatabase,
        storeMessage,
        getNewMessages,
        getMessagesSince,
      } = await import('./db.js');
      const { formatMessages } = await import('./router.js');
      initDatabase();
      closeDatabase = _closeDatabase;
      for (const messages of [
        getNewMessages(['tg:123'], '', 'Andy').messages,
        getMessagesSince('tg:123', '', 'Andy'),
      ]) {
        expect(messages).toHaveLength(1);
        expect(messages[0]).toMatchObject({
          content: 'Legacy body',
          forwarded_from: null,
        });
        expect(formatMessages(messages, 'UTC')).not.toContain('forwarded_from');
      }
      storeMessage({
        id: 'new',
        chat_jid: 'tg:123',
        sender: '1',
        sender_name: 'Fedor',
        content: 'Forwarded body',
        timestamp: '2024-01-01T00:00:02.000Z',
        forwarded_from: 'Bower',
      });
      _closeDatabase();
      closeDatabase = undefined;
      initDatabase();
      closeDatabase = _closeDatabase;
      for (const messages of [
        getNewMessages(['tg:123'], '', 'Andy').messages,
        getMessagesSince('tg:123', '', 'Andy'),
      ]) {
        expect(messages.map((message) => message.forwarded_from)).toEqual([
          null,
          'Bower',
        ]);
        expect(formatMessages(messages, 'UTC')).toContain(
          ' forwarded_from="Bower"',
        );
      }
      const migratedDb = new Database(dbPath, { readonly: true });
      const columns = migratedDb.pragma('table_info(messages)') as {
        name: string;
        type: string;
        notnull: number;
        dflt_value: unknown;
      }[];
      expect(
        columns.filter((column) => column.name === 'forwarded_from'),
      ).toEqual([
        expect.objectContaining({ type: 'TEXT', notnull: 0, dflt_value: null }),
      ]);
      migratedDb.close();
    } finally {
      closeDatabase?.();
      process.chdir(repoRoot);
      vi.doUnmock('./env.js');
      vi.resetModules();
    }
  });

  it('defaults Telegram backfill chats to direct messages', async () => {
    const repoRoot = process.cwd();
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-db-test-'));

    try {
      process.chdir(tempDir);
      fs.mkdirSync(path.join(tempDir, 'store'), { recursive: true });

      const dbPath = path.join(tempDir, 'store', 'messages.db');
      const legacyDb = new Database(dbPath);
      legacyDb.exec(`
        CREATE TABLE chats (
          jid TEXT PRIMARY KEY,
          name TEXT,
          last_message_time TEXT
        );
      `);
      legacyDb
        .prepare(
          `INSERT INTO chats (jid, name, last_message_time) VALUES (?, ?, ?)`,
        )
        .run('tg:12345', 'Telegram DM', '2024-01-01T00:00:00.000Z');
      legacyDb
        .prepare(
          `INSERT INTO chats (jid, name, last_message_time) VALUES (?, ?, ?)`,
        )
        .run('tg:-10012345', 'Telegram Group', '2024-01-01T00:00:01.000Z');
      legacyDb
        .prepare(
          `INSERT INTO chats (jid, name, last_message_time) VALUES (?, ?, ?)`,
        )
        .run('room@g.us', 'WhatsApp Group', '2024-01-01T00:00:02.000Z');
      legacyDb.close();

      vi.resetModules();
      const { initDatabase, getAllChats, _closeDatabase } =
        await import('./db.js');

      initDatabase();

      const chats = getAllChats();
      expect(chats.find((chat) => chat.jid === 'tg:12345')).toMatchObject({
        channel: 'telegram',
        is_group: 0,
      });
      expect(chats.find((chat) => chat.jid === 'tg:-10012345')).toMatchObject({
        channel: 'telegram',
        is_group: 0,
      });
      expect(chats.find((chat) => chat.jid === 'room@g.us')).toMatchObject({
        channel: 'whatsapp',
        is_group: 1,
      });

      _closeDatabase();
    } finally {
      process.chdir(repoRoot);
    }
  });

  it('adds continuation guard columns to populated open work', async () => {
    const repoRoot = process.cwd();
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-db-test-'));

    try {
      process.chdir(tempDir);
      fs.mkdirSync(path.join(tempDir, 'store'), { recursive: true });

      const dbPath = path.join(tempDir, 'store', 'messages.db');
      const legacyDb = new Database(dbPath);
      legacyDb.exec(`
        CREATE TABLE open_work (
          id TEXT NOT NULL,
          group_folder TEXT NOT NULL,
          chat_jid TEXT NOT NULL,
          remaining TEXT NOT NULL,
          opened_at TEXT NOT NULL,
          continuation_count INTEGER NOT NULL DEFAULT 0,
          pending_task_id TEXT,
          status TEXT NOT NULL DEFAULT 'open',
          halted_reason TEXT,
          claimed_task_id TEXT,
          PRIMARY KEY (group_folder, id)
        );
        INSERT INTO open_work (
          id, group_folder, chat_jid, remaining, opened_at,
          continuation_count, status
        ) VALUES (
          'audit', 'main', 'tg:owner', 'finish it',
          '2026-09-14T20:00:00.000Z', 3, 'open'
        );
      `);
      legacyDb.close();

      vi.resetModules();
      const { initDatabase, getOpenWork, _closeDatabase } =
        await import('./db.js');

      initDatabase();

      expect(getOpenWork('main', 'audit')).toMatchObject({
        continuation_count: 3,
        last_continuation_at: '2026-09-14T20:00:00.000Z',
        empty_continuation_count: 0,
      });

      _closeDatabase();
    } finally {
      process.chdir(repoRoot);
    }
  });

  it('reopens legacy and unrecognized halt kinds after the silence window', async () => {
    const repoRoot = process.cwd();
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-db-test-'));

    try {
      process.chdir(tempDir);
      fs.mkdirSync(path.join(tempDir, 'store'), { recursive: true });

      const dbPath = path.join(tempDir, 'store', 'messages.db');
      const legacyDb = new Database(dbPath);
      legacyDb.exec(`
        CREATE TABLE open_work (
          id TEXT NOT NULL,
          group_folder TEXT NOT NULL,
          chat_jid TEXT NOT NULL,
          remaining TEXT NOT NULL,
          opened_at TEXT NOT NULL,
          continuation_count INTEGER NOT NULL DEFAULT 0,
          last_continuation_at TEXT,
          empty_continuation_count INTEGER NOT NULL DEFAULT 0,
          pending_task_id TEXT,
          claimed_task_id TEXT,
          status TEXT NOT NULL DEFAULT 'open',
          halted_kind TEXT,
          halted_reason TEXT,
          PRIMARY KEY (group_folder, id)
        );
        INSERT INTO open_work (
          id, group_folder, chat_jid, remaining, opened_at,
          continuation_count, last_continuation_at, status, halted_reason
        ) VALUES
          (
            'old-count', 'main', 'tg:owner', 'finish it',
            '2026-09-20T00:00:00.000Z', 8, '2026-09-20T01:00:00.000Z',
            'halted', 'MAX_CONTINUATIONS (8) reached'
          ),
          (
            'missing-reason', 'main', 'tg:owner', 'finish it',
            '2026-09-20T00:00:00.000Z', 0, NULL,
            'halted', NULL
          );
        INSERT INTO open_work (
          id, group_folder, chat_jid, remaining, opened_at,
          continuation_count, last_continuation_at, status,
          halted_kind, halted_reason
        ) VALUES (
          'future-kind', 'main', 'tg:owner', 'finish it',
          '2026-09-20T00:00:00.000Z', 0, NULL, 'halted',
          'future-policy', 'a future halt policy stopped this work'
        );
      `);
      legacyDb.close();

      vi.resetModules();
      const { initDatabase, getOpenWork, _closeDatabase } =
        await import('./db.js');
      const { openWork } = await import('./work-continuation.js');

      initDatabase();

      expect(getOpenWork('main', 'old-count')).toMatchObject({
        halted_kind: 'unknown',
        halted_reason: 'MAX_CONTINUATIONS (8) reached',
      });
      expect(
        openWork(
          'main',
          'tg:owner',
          'old-count',
          'too soon',
          new Date('2026-09-20T06:00:00.000Z'),
        ),
      ).toEqual({
        accepted: false,
        reason:
          'MAX_CONTINUATIONS (8) reached; 1 hour of continuation silence remaining before this name can reopen',
      });
      expect(
        openWork(
          'main',
          'tg:owner',
          'missing-reason',
          'too soon',
          new Date('2026-09-20T05:00:00.000Z'),
        ),
      ).toEqual({
        accepted: false,
        reason:
          'work continuation is halted; 1 hour of continuation silence remaining before this name can reopen',
      });
      expect(
        openWork(
          'main',
          'tg:owner',
          'future-kind',
          'too soon',
          new Date('2026-09-20T05:00:00.000Z'),
        ),
      ).toEqual({
        accepted: false,
        reason:
          'a future halt policy stopped this work; 1 hour of continuation silence remaining before this name can reopen',
      });
      expect(
        openWork(
          'main',
          'tg:owner',
          'old-count',
          'new cycle',
          new Date('2026-09-20T07:01:00.000Z'),
        ),
      ).toMatchObject({ accepted: true });
      expect(
        openWork(
          'main',
          'tg:owner',
          'future-kind',
          'new cycle',
          new Date('2026-09-20T07:01:00.000Z'),
        ),
      ).toMatchObject({ accepted: true });
      expect(
        openWork(
          'main',
          'tg:owner',
          'missing-reason',
          'new cycle',
          new Date('2026-09-20T07:01:00.000Z'),
        ),
      ).toMatchObject({ accepted: true });

      _closeDatabase();
    } finally {
      process.chdir(repoRoot);
    }
  });
});
