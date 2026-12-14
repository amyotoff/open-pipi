/**
 * Telegram outbound sending — messages, files, typing, and pin scheduling.
 *
 * Formatting lives in telegram-format.ts; the bot instance in telegram-bot.ts.
 */

import { Input } from 'telegraf';
import { TELEGRAM_BOT_TOKEN, HOUSEHOLD_CHAT_ID } from '../config';
import { formatTelegramText } from './telegram-format';
import type { FileOptions, MessageOptions, SendResult } from './_types';
import { bot } from './telegram-bot';
import type { MessageReaction } from '../transports/types';

const pinTimers = new Map<string, NodeJS.Timeout>();

function scheduleTelegramUnpin(chatId: string, messageId: number, hours: number): void {
    const key = `${chatId}:${messageId}`;
    const existing = pinTimers.get(key);
    if (existing) {
        clearTimeout(existing);
    }

    const delayMs = Math.max(1, hours) * 60 * 60 * 1000;
    const timer = setTimeout(() => {
        pinTimers.delete(key);
        bot.telegram.unpinChatMessage(chatId, messageId).catch((error) => {
            console.error(`Failed to unpin Telegram message ${messageId} in ${chatId}:`, error);
        });
    }, delayMs);
    timer.unref?.();
    pinTimers.set(key, timer);
}

async function pinTelegramMessage(
    chatId: string,
    messageId: number,
    opts?: MessageOptions | FileOptions
): Promise<void> {
    if (!opts?.pin) return;

    try {
        await bot.telegram.pinChatMessage(chatId, messageId, {
            disable_notification: opts.pinDisableNotification ?? true,
        });
        scheduleTelegramUnpin(chatId, messageId, opts.unpinAfterHours || 24);
    } catch (error) {
        console.error(`Failed to pin Telegram message ${messageId} in ${chatId}:`, error);
    }
}

export async function sendMessageToChat(chatId: string, text: string, opts?: MessageOptions): Promise<SendResult> {
    if (!TELEGRAM_BOT_TOKEN) return { success: true };
    const formatted = formatTelegramText(text);
    const topic = opts?.threadId ? { message_thread_id: Number(opts.threadId) } : undefined;
    if (topic && (!Number.isSafeInteger(topic.message_thread_id) || topic.message_thread_id <= 0))
        return { success: false, error: 'Invalid Telegram topic' };
    try {
        const sent = await bot.telegram.sendMessage(chatId, formatted.html, { parse_mode: 'HTML', ...topic });
        await pinTelegramMessage(chatId, sent.message_id, opts);
        return { success: true, messageId: String(sent.message_id) };
    } catch (error) {
        console.error(`Failed to send to ${chatId}:`, error);
        try {
            const sent = topic
                ? await bot.telegram.sendMessage(chatId, formatted.plain, topic)
                : await bot.telegram.sendMessage(chatId, formatted.plain);
            await pinTelegramMessage(chatId, sent.message_id, opts);
            return { success: true, messageId: String(sent.message_id) };
        } catch (fallbackError) {
            console.error(`Failed to send fallback to ${chatId}:`, fallbackError);
            return {
                success: false,
                error: fallbackError instanceof Error ? fallbackError.message : String(fallbackError),
            };
        }
    }
}

export async function sendFileToChat(chatId: string, filePath: string, opts?: FileOptions): Promise<SendResult> {
    if (!TELEGRAM_BOT_TOKEN) return { success: true };

    try {
        const sent = await bot.telegram.sendDocument(
            chatId,
            Input.fromLocalFile(filePath, opts?.filename),
            opts?.caption ? { caption: opts.caption } : undefined
        );
        await pinTelegramMessage(chatId, sent.message_id, opts);
        return { success: true, messageId: String(sent.message_id) };
    } catch (error) {
        console.error(`Failed to send file to ${chatId}:`, error);
        return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
}

export async function notifyHousehold(text: string) {
    if (HOUSEHOLD_CHAT_ID) {
        await sendMessageToChat(HOUSEHOLD_CHAT_ID, text);
    }
}

export async function sendTypingAction(chatId: string) {
    if (!TELEGRAM_BOT_TOKEN) return;
    try {
        await bot.telegram.sendChatAction(chatId, 'typing');
    } catch {
        // Non-critical
    }
}

export async function setTelegramMessageReaction(
    chatId: string,
    messageId: string,
    emoji: MessageReaction,
    signal?: AbortSignal
): Promise<boolean> {
    const id = Number(messageId);
    if (!TELEGRAM_BOT_TOKEN || !/^[1-9]\d*$/.test(messageId) || !Number.isSafeInteger(id)) return false;

    // Retry an idempotent set once for transient network or Telegram server errors.
    // A user may get their answer while this runs, so stop when work finishes.
    for (let attempt = 0; attempt < 2 && !signal?.aborted; attempt++) {
        const timeout = AbortSignal.timeout(1_500);
        const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
        try {
            return await bot.telegram.callApi(
                'setMessageReaction',
                { chat_id: chatId, message_id: id, reaction: [{ type: 'emoji', emoji }] },
                // Telegraf declares the older abort-controller shim. Its HTTP
                // client also accepts Node's native AbortSignal.
                { signal: requestSignal as NonNullable<Parameters<typeof bot.telegram.callApi>[2]>['signal'] }
            );
        } catch (error) {
            // Rejections, including chats that disable reactions and rate limits,
            // should not trigger another request.
            if (
                error &&
                typeof error === 'object' &&
                'code' in error &&
                typeof error.code === 'number' &&
                error.code < 500
            ) {
                return false;
            }
        }
    }
    return false;
}
