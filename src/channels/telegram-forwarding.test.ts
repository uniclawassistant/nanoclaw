import fs from 'fs';
import { Bot } from 'grammy';
import type { Message, MessageOrigin } from 'grammy/types';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../env.js', () => ({ readEnvFile: vi.fn(() => ({})) }));
vi.mock('../logger.js', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import {
  _closeDatabase,
  _initTestDatabase,
  getMessagesSince,
  getNewMessages,
  storeChatMetadata,
  storeMessage,
} from '../db.js';
import { formatMessages } from '../router.js';
import { TelegramChannel } from './telegram.js';

const origins: { origin: MessageOrigin; name: string; escaped: string }[] = [
  {
    origin: {
      type: 'user',
      date: 1704067200,
      sender_user: { id: 2, is_bot: false, first_name: 'Bower' },
    },
    name: 'Bower',
    escaped: 'Bower',
  },
  {
    origin: {
      type: 'user',
      date: 1704067200,
      sender_user: {
        id: 2,
        is_bot: false,
        first_name: 'Bower',
        last_name: 'Original',
      },
    },
    name: 'Bower Original',
    escaped: 'Bower Original',
  },
  {
    origin: {
      type: 'chat',
      date: 1704067200,
      sender_chat: { id: -2, type: 'supergroup', title: 'Original "chat"' },
      author_signature: 'Not the chat title',
    },
    name: 'Original "chat"',
    escaped: 'Original &quot;chat&quot;',
  },
  {
    origin: {
      type: 'channel',
      date: 1704067200,
      chat: { id: -3, type: 'channel', title: 'News & updates' },
      message_id: 42,
      author_signature: 'Not the channel title',
    },
    name: 'News & updates',
    escaped: 'News &amp; updates',
  },
  {
    origin: {
      type: 'hidden_user',
      date: 1704067200,
      sender_user_name: '<Hidden> "author" & friends',
    },
    name: '<Hidden> "author" & friends',
    escaped: '&lt;Hidden&gt; &quot;author&quot; &amp; friends',
  },
];

const media: { kind: string; payload: Partial<Message> }[] = [
  {
    kind: 'photo',
    payload: {
      photo: [
        { file_id: 'photo', file_unique_id: 'photo', width: 1, height: 1 },
      ],
    },
  },
  {
    kind: 'video',
    payload: {
      video: {
        file_id: 'video',
        file_unique_id: 'video',
        width: 1,
        height: 1,
        duration: 1,
      },
    },
  },
  {
    kind: 'voice',
    payload: {
      voice: { file_id: 'voice', file_unique_id: 'voice', duration: 1 },
    },
  },
  {
    kind: 'audio',
    payload: {
      audio: { file_id: 'audio', file_unique_id: 'audio', duration: 1 },
    },
  },
  {
    kind: 'document',
    payload: {
      document: {
        file_id: 'document',
        file_unique_id: 'document',
        file_name: 'note.txt',
      },
    },
  },
  {
    kind: 'sticker',
    payload: {
      sticker: {
        file_id: 'sticker',
        file_unique_id: 'sticker',
        type: 'regular',
        width: 1,
        height: 1,
        is_animated: false,
        is_video: false,
        emoji: '👍',
      },
    },
  },
  { kind: 'location', payload: { location: { latitude: 0, longitude: 0 } } },
  {
    kind: 'contact',
    payload: { contact: { phone_number: '123', first_name: 'Contact' } },
  },
];

const baseMessage = {
  message_id: 1,
  date: 1704067201,
  chat: { id: 123, type: 'private' as const, first_name: 'Fedor' },
  from: { id: 1, is_bot: false, first_name: 'Fedor' },
};

function contextSelections() {
  return [
    getNewMessages(['tg:123'], '', 'Andy').messages,
    getMessagesSince('tg:123', '', 'Andy'),
  ];
}

describe('Telegram forwarding update to prompt', () => {
  let bot: Bot;
  let channel: TelegramChannel;

  beforeEach(async () => {
    _initTestDatabase();
    vi.spyOn(Bot.prototype, 'start').mockImplementation(async function (
      this: Bot,
      options,
    ) {
      this.botInfo = {
        id: 99,
        is_bot: true,
        first_name: 'Andy',
        username: 'andy_bot',
        can_join_groups: true,
        can_read_all_group_messages: true,
        supports_inline_queries: false,
        can_connect_to_business: false,
        has_main_web_app: false,
      };
      vi.spyOn(this.api, 'setMyCommands').mockResolvedValue(true);
      vi.spyOn(this.api, 'getFile').mockResolvedValue({
        file_id: 'fixture',
        file_unique_id: 'fixture',
      });
      await options?.onStart?.(this.botInfo);
    });
    vi.spyOn(Bot.prototype, 'stop').mockResolvedValue();
    channel = new TelegramChannel('123:test-only', {
      onMessage: (_jid, message) => storeMessage(message),
      onChatMetadata: storeChatMetadata,
      registeredGroups: () => ({
        'tg:123': {
          name: 'Test',
          folder: 'test',
          trigger: '@Andy',
          added_at: '2024-01-01T00:00:00.000Z',
        },
      }),
    });
    await channel.connect();
    bot = vi.mocked(Bot.prototype.start).mock.contexts[0] as Bot;
  });

  afterEach(async () => {
    await channel.disconnect();
    _closeDatabase();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it.each(origins)(
    'keeps $origin.type ($name) for text in both context queries',
    async ({ origin, name, escaped }) => {
      await bot.handleUpdate({
        update_id: 1,
        message: {
          ...baseMessage,
          text: 'Original body',
          forward_origin: origin,
        },
      });

      for (const messages of contextSelections()) {
        expect(messages).toHaveLength(1);
        expect(messages[0]).toMatchObject({
          sender: '1',
          sender_name: 'Fedor',
          content: 'Original body',
          forwarded_from: name,
        });
        expect(formatMessages(messages, 'UTC')).toContain(
          `<message sender="Fedor" time="Jan 1, 2024, 12:00 AM" id="1" forwarded_from="${escaped}">Original body</message>`,
        );
      }
    },
  );

  describe.each(media)('$kind input', ({ payload }) => {
    it.each(origins)(
      'keeps $origin.type ($name) through media delivery and storage',
      async ({ origin, name, escaped }) => {
        await bot.handleUpdate({
          update_id: 1,
          message: {
            ...baseMessage,
            ...payload,
            forward_origin: origin,
          } as Message,
        });

        await vi.waitFor(() => expect(contextSelections()[0]).toHaveLength(1));
        for (const messages of contextSelections()) {
          expect(messages[0]).toMatchObject({
            sender_name: 'Fedor',
            forwarded_from: name,
          });
          expect(formatMessages(messages, 'UTC')).toContain(
            ` forwarded_from="${escaped}"`,
          );
        }
      },
    );

    it('does not invent attribution without forward_origin', async () => {
      await bot.handleUpdate({
        update_id: 1,
        message: { ...baseMessage, ...payload } as Message,
      });
      await vi.waitFor(() => expect(contextSelections()[0]).toHaveLength(1));
      for (const messages of contextSelections()) {
        expect(messages[0].forwarded_from).toBeNull();
        expect(formatMessages(messages, 'UTC')).not.toContain('forwarded_from');
      }
    });
  });

  it('keeps attribution after a successful asynchronous media download', async () => {
    vi.mocked(bot.api.getFile).mockResolvedValue({
      file_id: 'photo',
      file_unique_id: 'photo',
      file_path: 'photos/fixture.jpg',
    });
    vi.spyOn(fs, 'mkdirSync').mockReturnValue(undefined);
    vi.spyOn(fs, 'writeFileSync').mockReturnValue();
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        arrayBuffer: async () => new ArrayBuffer(8),
      }),
    );
    await bot.handleUpdate({
      update_id: 1,
      message: {
        ...baseMessage,
        ...media[0].payload,
        forward_origin: origins[0].origin,
      } as Message,
    });
    await vi.waitFor(() => expect(contextSelections()[0]).toHaveLength(1));
    for (const messages of contextSelections()) {
      expect(messages[0].content).toContain(
        '/workspace/group/attachments/photo_1.jpg',
      );
      expect(formatMessages(messages, 'UTC')).toContain(
        ' forwarded_from="Bower"',
      );
    }
  });

  it('leaves the ordinary text prompt unchanged', async () => {
    await bot.handleUpdate({
      update_id: 1,
      message: { ...baseMessage, text: 'Ordinary body' },
    });
    for (const messages of contextSelections()) {
      expect(messages[0].forwarded_from).toBeNull();
      expect(formatMessages(messages, 'UTC')).toBe(
        '<context timezone="UTC" />\n<messages>\n<message sender="Fedor" time="Jan 1, 2024, 12:00 AM" id="1">Ordinary body</message>\n</messages>',
      );
    }
  });
});
