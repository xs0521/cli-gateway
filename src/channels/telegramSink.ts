import { InlineKeyboard, type Bot } from 'grammy';

import type { OutboundSink } from '../gateway/router.js';
import type { UiEvent } from '../gateway/types.js';
import { createBufferedSink } from './bufferedSink.js';
import {
  markdownToTelegramChunks,
  type TelegramFormattedChunk,
} from '../telegram/format.js';

type ToolUiEvent = Extract<UiEvent, { kind: 'tool' }>;

const TELEGRAM_TYPING_INTERVAL_MS = 4000;
const TELEGRAM_BREAK_TEXT_STREAM_MIN_INTERVAL_MS = 1200;
const TELEGRAM_MAX_MESSAGE_CHARS = 4096;
const TELEGRAM_HTML_LIMIT = 3900;

function createTypingIndicator(
  bot: Bot,
  chatId: number,
  threadId: number | null,
): { startTypingIndicator: () => void; stopTypingIndicator: () => void } {
  let timer: ReturnType<typeof setInterval> | null = null;

  const sendTyping = () => {
    void bot.api
      .sendChatAction(chatId, 'typing', {
        message_thread_id: threadId ?? undefined,
      })
      .catch(() => {
        // ignore rate/network errors
      });
  };

  return {
    startTypingIndicator() {
      if (timer) return;
      sendTyping();
      timer = setInterval(sendTyping, TELEGRAM_TYPING_INTERVAL_MS);
    },
    stopTypingIndicator() {
      if (timer) {
        clearInterval(timer);
        timer = null;
      }
    },
  };
}

export function createTelegramSink(
  bot: Bot,
  _token: string,
  chatId: number,
  threadId: number | null,
  userId: string,
  opts?: {
    flushIntervalMs?: number;
  },
): OutboundSink & { flush: () => Promise<void> } {
  const isPrivateChat = chatId > 0;
  const toolUiMessageById = new Map<string, number>();
  let toolUiFallbackSeq = 0;
  let lastBreakTextStreamAt = 0;

  if (!isPrivateChat) {
    const agentBuffered = createTelegramMarkdownBufferedSink({
      flushIntervalMs: 700,
      send: async (html) =>
        sendTelegramMessage(bot, chatId, threadId, html, {
          parse_mode: 'HTML',
        }),
      edit: async (messageId, html) =>
        editTelegramMessage(bot, chatId, threadId, messageId, html, {
          parse_mode: 'HTML',
        }),
    });

    const plainBuffered = createBufferedSink({
      maxLen: 3800,
      flushIntervalMs: 700,
      send: async (text) => {
        const msg = await sendTelegramMessage(bot, chatId, threadId, text);
        return { id: String(msg.message_id) };
      },
      edit: async (id, text) => {
        await editTelegramMessage(bot, chatId, threadId, Number(id), text);
      },
    });

    const typing = createTypingIndicator(bot, chatId, threadId);

    return {
      sendAgentText: agentBuffered.sendText,
      sendText: plainBuffered.sendText,
      breakTextStream: async () => {
        const now = Date.now();
        if (now - lastBreakTextStreamAt < TELEGRAM_BREAK_TEXT_STREAM_MIN_INTERVAL_MS) {
          return;
        }
        lastBreakTextStreamAt = now;
        await agentBuffered.breakMessage();
      },
      flush: async () => {
        await Promise.all([agentBuffered.flush(), plainBuffered.flush()]);
      },
      getDeliveryState: agentBuffered.getState,
      startTypingIndicator: typing.startTypingIndicator,
      stopTypingIndicator: typing.stopTypingIndicator,
      requestPermission: async (req) => {
        const allowData = `acpperm:${req.sessionKey}:${req.requestId}:allow`;
        const denyData = `acpperm:${req.sessionKey}:${req.requestId}:deny`;

        const keyboard = new InlineKeyboard()
          .text('✅ Allow', allowData)
          .text('❌ Deny', denyData);

        const toolKind = req.toolKind ? ` (${req.toolKind})` : '';
        const prefix =
          req.uiMode === 'summary' ? '[permission]' : 'Permission required:';
        const text = `${prefix} ${req.toolTitle}${toolKind}. Only user ${userId} can approve.`;

        await sendTelegramMessage(bot, chatId, threadId, escapeHtml(text), {
          reply_markup: keyboard,
          parse_mode: 'HTML',
        });
      },
      sendUi: async (event) => {
        if (event.kind === 'tool') {
          await upsertToolUiMessage({
            bot,
            chatId,
            threadId,
            event,
            toolUiMessageById,
            nextFallbackKey: () => `tool:${++toolUiFallbackSeq}`,
          });
          return;
        }

        const safeTitle = truncate(event.title, 500);
        const header = `<b>[${escapeHtml(event.kind)}]</b> ${escapeHtml(safeTitle)}`;

        if (event.detail && event.mode === 'verbose') {
          const code = escapeHtml(truncate(event.detail, 3200));
          await sendTelegramMessage(
            bot,
            chatId,
            threadId,
            `${header}\n\n<pre><code>${code}</code></pre>`,
            {
              parse_mode: 'HTML',
            },
          );
          return;
        }

        await sendTelegramMessage(bot, chatId, threadId, header, {
          parse_mode: 'HTML',
        });
      },
    };
  }

  // Private chat path: stream assistant text by editing one message.
  const agentBuffered = createTelegramMarkdownBufferedSink({
    flushIntervalMs: opts?.flushIntervalMs ?? 650,
    send: async (html) =>
      sendTelegramMessage(bot, chatId, threadId, html, {
        parse_mode: 'HTML',
      }),
    edit: async (messageId, html) =>
      editTelegramMessage(bot, chatId, threadId, messageId, html, {
        parse_mode: 'HTML',
      }),
  });

  const typing = createTypingIndicator(bot, chatId, threadId);

  return {
    sendAgentText: agentBuffered.sendText,
    breakTextStream: async () => {
      const now = Date.now();
      if (now - lastBreakTextStreamAt < TELEGRAM_BREAK_TEXT_STREAM_MIN_INTERVAL_MS) {
        return;
      }
      lastBreakTextStreamAt = now;
      await agentBuffered.breakMessage();
    },
    startTypingIndicator: typing.startTypingIndicator,
    stopTypingIndicator: typing.stopTypingIndicator,
    sendText: async (delta: string) => {
      if (!delta.trim()) return;
      await sendTelegramMessage(bot, chatId, threadId, truncate(delta, 4096));
    },
    flush: async () => {
      await agentBuffered.flush();
    },
    getDeliveryState: agentBuffered.getState,
    requestPermission: async (req) => {
      const allowData = `acpperm:${req.sessionKey}:${req.requestId}:allow`;
      const denyData = `acpperm:${req.sessionKey}:${req.requestId}:deny`;

      const keyboard = new InlineKeyboard()
        .text('✅ Allow', allowData)
        .text('❌ Deny', denyData);

      const toolKind = req.toolKind ? ` (${req.toolKind})` : '';
      const prefix =
        req.uiMode === 'summary' ? '[permission]' : 'Permission required:';
      const msgText = `${prefix} ${req.toolTitle}${toolKind}. Only user ${userId} can approve.`;

      await sendTelegramMessage(bot, chatId, threadId, escapeHtml(msgText), {
        reply_markup: keyboard,
        parse_mode: 'HTML',
      });
    },
    sendUi: async (event) => {
      if (event.kind === 'tool') {
        await upsertToolUiMessage({
          bot,
          chatId,
          threadId,
          event,
          toolUiMessageById,
          nextFallbackKey: () => `tool:${++toolUiFallbackSeq}`,
        });
        return;
      }

      const safeTitle = truncate(event.title, 500);
      const header = `<b>[${escapeHtml(event.kind)}]</b> ${escapeHtml(safeTitle)}`;

      if (event.detail && event.mode === 'verbose') {
        const code = escapeHtml(truncate(event.detail, 3200));
        await sendTelegramMessage(
          bot,
          chatId,
          threadId,
          `${header}\n\n<pre><code>${code}</code></pre>`,
          {
            parse_mode: 'HTML',
          },
        );
        return;
      }

      await sendTelegramMessage(bot, chatId, threadId, header, {
        parse_mode: 'HTML',
      });
    },
  };
}

async function withTelegramRetry<T>(
  fn: () => Promise<T>,
  maxRetries = 6,
): Promise<T> {
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      return await fn();
    } catch (error: any) {
      if (error?.error_code === 429 && attempt < maxRetries) {
        const retryAfterMs = ((error?.parameters?.retry_after as number) ?? 10) * 1000;
        await new Promise((resolve) => setTimeout(resolve, retryAfterMs));
        continue;
      }
      throw error;
    }
  }
  /* c8 ignore next */
  throw new Error('unreachable');
}

async function sendTelegramMessage(
  bot: Bot,
  chatId: number,
  threadId: number | null,
  text: string,
  extra?: Record<string, unknown>,
): Promise<{ message_id: number }> {
  return withTelegramRetry(() =>
    bot.api.sendMessage(chatId, text, {
      message_thread_id: threadId ?? undefined,
      ...(extra ?? {}),
    } as any),
  );
}

async function editTelegramMessage(
  bot: Bot,
  chatId: number,
  threadId: number | null,
  messageId: number,
  text: string,
  extra?: Record<string, unknown>,
): Promise<void> {
  await withTelegramRetry(() =>
    bot.api.editMessageText(chatId, messageId, text, {
      ...(threadId ? ({ message_thread_id: threadId } as any) : {}),
      ...(extra ?? {}),
    }),
  );
}

type TelegramMarkdownBufferedSink = {
  sendText: (delta: string) => Promise<void>;
  breakMessage: () => Promise<void>;
  flush: () => Promise<void>;
  getState: () => { text: string; messageId: string | null };
};

function createTelegramMarkdownBufferedSink(params: {
  flushIntervalMs: number;
  send: (html: string) => Promise<{ message_id: number }>;
  edit: (messageId: number, html: string) => Promise<void>;
}): TelegramMarkdownBufferedSink {
  let markdownText = '';
  let messageIds: number[] = [];
  let lastRendered: TelegramFormattedChunk[] = [];

  let flushTimer: NodeJS.Timeout | null = null;
  let flushInFlight: Promise<void> | null = null;

  function clearScheduledFlush(): void {
    if (!flushTimer) return;
    clearTimeout(flushTimer);
    flushTimer = null;
  }

  function scheduleFlush(): void {
    if (flushTimer) return;
    flushTimer = setTimeout(() => {
      flushTimer = null;
      void doFlush().catch(() => {
        // best-effort background flush; errors surface on explicit flush()
      });
    }, params.flushIntervalMs);
  }

  async function runFlush(): Promise<void> {
    if (!markdownText) return;

    const chunks = markdownToTelegramChunks(markdownText, TELEGRAM_HTML_LIMIT);
    lastRendered = chunks;

    for (let i = 0; i < chunks.length; i += 1) {
      const html = chunks[i]!.html;
      if (html.length > TELEGRAM_MAX_MESSAGE_CHARS) {
        throw new Error('Rendered Telegram HTML exceeds message limit.');
      }

      const existingId = messageIds[i];
      if (!existingId) {
        const msg = await params.send(html);
        messageIds[i] = msg.message_id;
        continue;
      }

      try {
        await params.edit(existingId, html);
      } catch (error) {
        if (isNoopEditError(error)) {
          continue;
        }
        const msg = await params.send(html);
        messageIds[i] = msg.message_id;
      }
    }
  }

  async function doFlush(): Promise<void> {
    if (flushInFlight) {
      await flushInFlight;
      return;
    }

    flushInFlight = runFlush().finally(() => {
      flushInFlight = null;
    });
    await flushInFlight;
  }

  return {
    sendText: async (delta: string) => {
      if (!delta) return;
      markdownText += delta;
      scheduleFlush();
    },
    breakMessage: async () => {
      clearScheduledFlush();
      await doFlush();
      markdownText = '';
      messageIds = [];
      lastRendered = [];
    },
    flush: async () => {
      clearScheduledFlush();
      await doFlush();
    },
    getState: () => {
      const lastIdx =
        lastRendered.length > 0 ? lastRendered.length - 1 : messageIds.length - 1;
      const messageId =
        lastIdx >= 0 && messageIds[lastIdx] ? String(messageIds[lastIdx]) : null;
      const text =
        lastRendered.length > 0 ? lastRendered[lastRendered.length - 1]!.text : markdownText;
      return { text, messageId };
    },
  };
}

async function upsertToolUiMessage(params: {
  bot: Bot;
  chatId: number;
  threadId: number | null;
  event: ToolUiEvent;
  toolUiMessageById: Map<string, number>;
  nextFallbackKey: () => string;
}): Promise<void> {
  const key = params.event.toolCallId?.trim() || params.nextFallbackKey();
  const text = formatToolUiText(params.event);
  const existingId = params.toolUiMessageById.get(key);

  if (!existingId) {
    const msg = await sendTelegramMessage(
      params.bot,
      params.chatId,
      params.threadId,
      text,
      { parse_mode: 'HTML' },
    );
    params.toolUiMessageById.set(key, msg.message_id);
    return;
  }

  try {
    await editTelegramMessage(
      params.bot,
      params.chatId,
      params.threadId,
      existingId,
      text,
      { parse_mode: 'HTML' },
    );
  } catch {
    const msg = await sendTelegramMessage(
      params.bot,
      params.chatId,
      params.threadId,
      text,
      { parse_mode: 'HTML' },
    );
    params.toolUiMessageById.set(key, msg.message_id);
  }
}

function formatToolUiText(event: ToolUiEvent): string {
  const header = `[tool] ${truncate(event.title, 500)}`;
  const content =
    event.detail && event.mode === 'verbose'
      ? `${header}\n\n${event.detail}`
      : header;
  const code = escapeHtml(truncate(content, 3300));
  return `<pre><code>${code}</code></pre>`;
}

function truncate(text: string, maxLen: number): string {
  if (text.length <= maxLen) return text;
  return text.slice(0, maxLen - 3) + '...';
}

function escapeHtml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
}

function isNoopEditError(error: unknown): boolean {
  const message =
    typeof error === 'string'
      ? error
      : error && typeof error === 'object' && 'message' in error
        ? String((error as { message?: unknown }).message ?? '')
        : '';
  const lowered = message.toLowerCase();

  return (
    lowered.includes('message is not modified') ||
    lowered.includes('message not modified') ||
    lowered.includes('content must be different')
  );
}
