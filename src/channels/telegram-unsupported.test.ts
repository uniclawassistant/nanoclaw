import fs from 'fs';
import { Api, Bot } from 'grammy';
import type { Message, RichMessage, Update } from 'grammy/types';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../env.js', () => ({ readEnvFile: vi.fn(() => ({})) }));
vi.mock('../logger.js', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import {
  _closeDatabase,
  _initTestDatabase,
  getMessagesSince,
  storeChatMetadata,
  storeMessage,
} from '../db.js';
import { logger } from '../logger.js';
import { formatMessages } from '../router.js';
import type { OnInboundMessage } from '../types.js';
import { TelegramChannel } from './telegram.js';

const baseMessage = {
  message_id: 1,
  date: 1704067201,
  chat: { id: 123, type: 'supergroup' as const, title: 'Test group' },
  from: { id: 1, is_bot: false, first_name: 'Forwarder' },
};

// Bot API: https://core.telegram.org/bots/api#richmessage,
// #richblocktable, #richblocktablecell and #richtext.
const richMessage: RichMessage = {
  blocks: [
    { type: 'paragraph', text: 'Before the table' },
    {
      type: 'table',
      caption: { type: 'italic', text: 'Table caption' },
      cells: [
        [
          { text: 'Header 1', is_header: true, align: 'left', valign: 'top' },
          { text: 'Header 2', is_header: true, align: 'left', valign: 'top' },
        ],
        [
          {
            text: ['Value ', { type: 'bold', text: '1' }],
            align: 'left',
            valign: 'top',
          },
          { text: 'Value 2', align: 'left', valign: 'top' },
        ],
        [
          { align: 'left', valign: 'top' },
          {
            text: {
              type: 'custom_emoji',
              custom_emoji_id: '123',
              alternative_text: '👍',
            },
            align: 'left',
            valign: 'top',
          },
        ],
      ],
    },
    { type: 'paragraph', text: 'After the table' },
  ],
};

function update(payload: Record<string, unknown> = {}, chatId = 123): Update {
  return {
    update_id: 10,
    message: {
      ...baseMessage,
      chat: { ...baseMessage.chat, id: chatId },
      ...payload,
    },
  } as unknown as Update;
}

describe('Telegram unsupported message fallback', () => {
  let bot: Bot;
  let channel: TelegramChannel;
  const onMessage = vi.fn<OnInboundMessage>((_jid, message) =>
    storeMessage(message),
  );
  const messages = () => getMessagesSince('tg:123', '', 'Andy');

  beforeEach(async () => {
    vi.clearAllMocks();
    _initTestDatabase();
    vi.spyOn(fs, 'existsSync').mockReturnValue(false);
    vi.spyOn(Api.prototype, 'sendMessage').mockResolvedValue({
      message_id: 2,
    } as Message.TextMessage);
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
      onMessage,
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
  });

  it('stores an unknown update through onMessage without logging values', async () => {
    const incoming = update({ future_content: { body: 'SECRET CONTENT' } });
    await bot.handleUpdate(incoming);

    expect(onMessage).toHaveBeenCalledTimes(1);
    expect(messages()).toHaveLength(1);
    expect(messages()[0]).toMatchObject({
      id: '1',
      sender: '1',
      sender_name: 'Forwarder',
      content:
        '[Unsupported message: chat, date, from, future_content, message_id]',
    });
    expect(logger.warn).toHaveBeenCalledExactlyOnceWith(
      {
        updateKeys: ['message', 'update_id'],
        messageKeys: ['chat', 'date', 'from', 'future_content', 'message_id'],
      },
      'Telegram message handled by fallback',
    );
    expect(JSON.stringify(vi.mocked(logger.warn).mock.calls)).not.toContain(
      'SECRET CONTENT',
    );
    expect(JSON.stringify(vi.mocked(logger.warn).mock.calls)).not.toContain(
      'Forwarder',
    );
  });

  it('preserves the same forward, reply, quote and thread metadata as text', async () => {
    const metadata = {
      message_thread_id: 7,
      forward_origin: {
        type: 'hidden_user',
        date: 1704067200,
        sender_user_name: 'Original author',
      },
      reply_to_message: { ...baseMessage, message_id: 50, text: 'Reply body' },
      quote: { text: 'Reply quote', position: 0 },
    };
    await bot.handleUpdate(update({ ...metadata, text: 'Known text' }));
    const textDelivery = onMessage.mock.calls[0][1];
    await bot.handleUpdate(
      update({ ...metadata, message_id: 2, future_content: {} }),
    );

    expect(onMessage).toHaveBeenCalledTimes(2);
    const { content: _content, id: _id, ...textMetadata } = textDelivery;
    expect(onMessage.mock.calls[1][1]).toMatchObject(textMetadata);
    expect(messages()[1]).toMatchObject({
      forwarded_from: 'Original author',
      thread_id: '7',
      reply_to_message_id: '50',
      reply_to_message_content: 'Reply body',
      reply_to_sender_name: 'Forwarder',
      reply_to_quoted_text: 'Reply quote',
    });
  });

  it('keeps reply-to-bot triggering identical to text', async () => {
    await bot.handleUpdate(
      update({
        future_content: {},
        reply_to_message: {
          ...baseMessage,
          from: { id: 99, is_bot: true, first_name: 'Andy' },
        },
      }),
    );
    expect(messages()[0].content).toMatch(/^@\S+ \[Unsupported message:/);
  });

  it('does not deliver unsupported messages from unregistered chats', async () => {
    await bot.handleUpdate(update({ future_content: {} }, 456));
    expect(onMessage).not.toHaveBeenCalled();
    expect(messages()).toHaveLength(0);
  });

  it('does not broaden delivery for captions addressed to another bot', async () => {
    await bot.handleUpdate(
      update({ future_content: {}, caption: '/help@other_bot' }),
    );
    expect(onMessage).not.toHaveBeenCalled();
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('renders the documented rich-message table schema as plain text', async () => {
    await bot.handleUpdate(update({ rich_message: richMessage }));
    expect(onMessage).toHaveBeenCalledTimes(1);
    expect(messages()[0].content).toBe(
      'Before the table\nTable caption\nHeader 1 | Header 2\nValue 1 | Value 2\n | 👍\nAfter the table',
    );
  });

  it.each([{ text: 'Reply to the table' }, { future_content: {} }])(
    'includes rich reply content without the original message in storage: %j',
    async (payload) => {
      await bot.handleUpdate(
        update({
          ...payload,
          message_thread_id: 7,
          reply_to_message: {
            ...baseMessage,
            message_id: 50,
            from: { id: 2, is_bot: false, first_name: 'Table author' },
            rich_message: richMessage,
          },
        }),
      );

      const tableText =
        'Before the table\nTable caption\nHeader 1 | Header 2\nValue 1 | Value 2\n | 👍\nAfter the table';
      expect(onMessage).toHaveBeenCalledTimes(1);
      expect(onMessage.mock.calls[0][1]).toMatchObject({
        reply_to_message_id: '50',
        reply_to_message_content: tableText,
        reply_to_sender_name: 'Table author',
        thread_id: '7',
      });
      const stored = messages();
      expect(stored).toHaveLength(1);
      expect(stored[0]).toMatchObject({
        id: '1',
        reply_to_message_content: tableText,
      });
      expect(formatMessages(stored, 'UTC')).toContain(
        `<quoted_message from="Table author">${tableText}</quoted_message>`,
      );
    },
  );

  it.each([
    { text: 'Original plain text' },
    { caption: 'Original media caption' },
  ])(
    'preserves existing reply text/caption content: %j',
    async (replyContent) => {
      await bot.handleUpdate(
        update({
          text: 'Reply',
          reply_to_message: { ...baseMessage, message_id: 50, ...replyContent },
        }),
      );
      expect(messages()[0].reply_to_message_content).toBe(
        replyContent.text || replyContent.caption,
      );
    },
  );

  it('marks unimplemented rich blocks instead of silently omitting them', async () => {
    await bot.handleUpdate(
      update({
        rich_message: { blocks: [{ type: 'divider' }, ...richMessage.blocks] },
      }),
    );
    expect(messages()[0].content).toContain(
      '[Unsupported rich block: divider]',
    );
    expect(messages()[0].content).toContain('Header 1 | Header 2');
  });

  it('keeps an empty rich message visible as an unsupported message', async () => {
    await bot.handleUpdate(update({ rich_message: { blocks: [] } }));
    expect(messages()[0].content).toContain('[Unsupported message:');
  });

  it.each([
    { text: 'Known text' },
    {
      photo: [
        { file_id: 'photo', file_unique_id: 'photo', width: 1, height: 1 },
      ],
    },
    { video: { file_id: 'video' } },
    { voice: { file_id: 'voice' } },
    { audio: { file_id: 'audio' } },
    { document: { file_id: 'document' } },
    { sticker: { emoji: '👍' } },
    { location: { latitude: 0, longitude: 0 } },
    { contact: { phone_number: '123', first_name: 'Contact' } },
  ])('does not duplicate existing handler delivery: %j', async (payload) => {
    await bot.handleUpdate(update(payload));
    await vi.waitFor(() => expect(onMessage).toHaveBeenCalledTimes(1));
    expect(messages()).toHaveLength(1);
    expect(
      vi
        .mocked(logger.warn)
        .mock.calls.some(
          (call) => call[1] === 'Telegram message handled by fallback',
        ),
    ).toBe(false);
  });

  it('does not re-deliver a handled bot command', async () => {
    await bot.handleUpdate(
      update({
        text: '/ping',
        entities: [{ type: 'bot_command', offset: 0, length: 5 }],
      }),
    );
    expect(bot.api.sendMessage).toHaveBeenCalledTimes(1);
    expect(onMessage).not.toHaveBeenCalled();
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('does not bypass suppression of text addressed to another bot', async () => {
    await bot.handleUpdate(update({ text: '/help@other_bot' }));
    expect(onMessage).not.toHaveBeenCalled();
    expect(logger.warn).not.toHaveBeenCalled();
  });
});
