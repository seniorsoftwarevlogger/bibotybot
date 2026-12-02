import type { Telegraf } from "telegraf";
import type { Chat, UserChatBoosts } from "telegraf/types";
import { boostCacheKey } from "./helpers.ts";

const DEFAULT_CHANNEL = "@seniorsoftwarevlogger";
const CACHE_TTL_MS = 60_000;

type ChannelId = number | string;
type CacheEntry<T> = { value: Promise<T>; expiresAt: number };

function readCached<K, T>(
  cache: Map<K, CacheEntry<T>>,
  key: K,
  read: () => Promise<T>
): Promise<T> {
  const now = Date.now();
  const cached = cache.get(key);
  if (cached && cached.expiresAt > now) return cached.value;

  const value = read().catch((error) => {
    if (cache.get(key)?.value === value) cache.delete(key);
    throw error;
  });
  cache.set(key, { value, expiresAt: now + CACHE_TTL_MS });
  return value;
}

export function setupBoosts(
  bot: Telegraf,
  updateRank: (chatId: number, userId: number, boosted: boolean) => Promise<void>
) {
  const channels = new Map<number, CacheEntry<ChannelId>>();
  const boostExpirations = new Map<string, CacheEntry<number>>();

  async function hasActiveBoost(channelId: ChannelId, userId: number) {
    const expiration = await readCached(
      boostExpirations,
      boostCacheKey(channelId, userId),
      async () => {
        // Telegraf 4.16 types the result as an array, but the API sends an object.
        const result = await bot.telegram.getUserChatBoosts(channelId, userId);
        const { boosts } = result as unknown as UserChatBoosts;
        return Math.max(0, ...boosts.map((boost) => boost.expiration_date * 1000));
      }
    );
    return expiration > Date.now();
  }

  async function hasBoost(chatId: number, userId: number): Promise<boolean> {
    try {
      const channelId = await readCached(channels, chatId, async () => {
        const chat = await bot.telegram.getChat(chatId);
        const linkedId = "linked_chat_id" in chat ? chat.linked_chat_id : undefined;
        if (chat.type === "channel") return chat.id;
        return linkedId ?? DEFAULT_CHANNEL;
      });
      return await hasActiveBoost(channelId, userId);
    } catch (error) {
      console.error(`boosts: failed to check user ${userId} for chat ${chatId}`, error);
      return false;
    }
  }

  async function boostChanged(chat: Chat, userId: number | undefined) {
    if (chat.type !== "channel" || userId === undefined) return;
    boostExpirations.delete(boostCacheKey(chat.id, userId));
    if (chat.username) {
      boostExpirations.delete(boostCacheKey(`@${chat.username}`, userId));
    }

    try {
      const channel = await bot.telegram.getChat(chat.id);
      const groupId = "linked_chat_id" in channel ? channel.linked_chat_id : undefined;
      if (groupId === undefined) return;
      channels.set(groupId, {
        value: Promise.resolve(chat.id),
        expiresAt: Date.now() + CACHE_TTL_MS,
      });
      // Re-read the active boosts: another boost may remain after a removal.
      await updateRank(groupId, userId, await hasActiveBoost(chat.id, userId));
    } catch (error) {
      console.error(`boosts: failed to refresh user ${userId} for channel ${chat.id}`, error);
    }
  }

  bot.on("chat_boost", (ctx) => {
    const { chat, boost } = ctx.update.chat_boost;
    return boostChanged(chat, boost.source.user?.id);
  });
  bot.on("removed_chat_boost", (ctx) => {
    const { chat, source } = ctx.update.removed_chat_boost;
    return boostChanged(chat, source.user?.id);
  });

  setInterval(() => {
    const now = Date.now();
    for (const [chatId, entry] of channels) {
      if (entry.expiresAt <= now) channels.delete(chatId);
    }
    for (const [key, entry] of boostExpirations) {
      if (entry.expiresAt <= now) boostExpirations.delete(key);
    }
  }, CACHE_TTL_MS).unref();

  return hasBoost;
}
