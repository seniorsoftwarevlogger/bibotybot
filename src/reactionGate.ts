import type { Telegraf } from "telegraf";
import type { ReactionType } from "telegraf/types";
import { deleteUserReaction, muteFor24h, sendEphemeralMessage } from "./lib.ts";
import { notifyModAction } from "./modLog.ts";
import { getLevel } from "./permissions.ts";
import type { ReactionHistory } from "./reactionHistory.ts";

// Reactions are gated behind a small message threshold to keep reaction farms
// out. An early tap is a mistake rather than an attack, so the gate removes the
// reaction and privately tells the member which rule they hit — it does not mute
// them. The notice is throttled per member, because tapping reactions on a dozen
// posts should not produce a dozen messages. The clown trap is separate and still
// mutes: it is bait, and taking it is not a mistake.

const CLOWN_REACTION = "🤡";
const NOTICE_COOLDOWN_MS = 60 * 60 * 1000;
const SWEEP_INTERVAL_MS = 10 * 60 * 1000;

function isClownReaction(reaction: ReactionType) {
  return reaction.type === "emoji" && reaction.emoji === CLOWN_REACTION;
}

function reactionKey(reaction: ReactionType) {
  if (reaction.type === "emoji") return reaction.emoji;
  return reaction.custom_emoji_id;
}

function earlyReactionNotice(): string {
  return [
    "Реакция удалена. Поставить её можно после первого текстового сообщения.",
    "",
    "/rules — правила чата.",
    "/stat — ваша статистика.",
  ].join("\n");
}

export function setupReactionGate(
  bot: Telegraf,
  { family, history }: { family: () => string[]; history: ReactionHistory }
) {
  const notices = new Map<string, number>();

  async function forget(chatId: number, userId: number, messageId: number, date: number) {
    await history.forget(chatId, userId, messageId, date).catch((error) => {
      console.error("reactionGate: failed to forget a reaction", error);
    });
  }

  async function removeReaction(
    telegram: Telegraf["telegram"],
    chatId: number,
    userId: number,
    messageId: number,
    date: number
  ): Promise<boolean> {
    try {
      await deleteUserReaction(telegram, chatId, messageId, userId);
    } catch (error) {
      console.error(
        `Failed to delete reaction by user ${userId} on message ${messageId} in ${chatId}:`,
        error
      );
      return false;
    }
    await forget(chatId, userId, messageId, date);
    return true;
  }

  bot.on("chat_member", async (ctx, next) => {
    const { chat, from, date, old_chat_member, new_chat_member } = ctx.update.chat_member;
    const userId = new_chat_member.user.id;
    if (chat.type !== "group" && chat.type !== "supergroup") return next();
    if (new_chat_member.status !== "kicked" || old_chat_member.status === "kicked") return next();
    if (from.id === userId) return next();

    try {
      const reactions = await history.recordBan(chat.id, userId, date);
      for (const { message_id: messageId } of reactions) {
        if (messageId !== undefined) {
          await removeReaction(ctx.telegram, chat.id, userId, messageId, date);
        }
      }
    } catch (error) {
      console.error(`reactionGate: failed to load reactions for ${userId} in ${chat.id}`, error);
    }
    return next();
  });

  bot.on("message_reaction", async (ctx) => {
    const { chat, user, message_id: messageId, date, old_reaction, new_reaction } =
      ctx.update.message_reaction;
    if (!user || (chat.type !== "group" && chat.type !== "supergroup")) return;
    const { id: userId } = user;
    const chatId = chat.id;

    if (new_reaction.length === 0) {
      await forget(chatId, userId, messageId, date);
      return;
    }
    const previous = new Set(old_reaction.map(reactionKey));
    const added = new_reaction.filter((reaction) => !previous.has(reactionKey(reaction)));
    if (added.length === 0) return;

    const banned = await history.remember(chatId, userId, messageId, date).catch((error) => {
      console.error("reactionGate: failed to record a reaction", error);
      return false;
    });
    if (banned) {
      await removeReaction(ctx.telegram, chatId, userId, messageId, date);
      return;
    }
    if (user.username && family().includes(user.username)) return;

    if (added.some(isClownReaction)) {
      console.log(
        `Clown reaction trap: muting user ${userId} in chat ${chatId} for 24 hours`
      );
      await muteFor24h(ctx.telegram, chatId, userId).catch((error) => {
        console.error(
          `Failed to mute user ${userId} for clown reaction trap:`,
          error
        );
      });
      await notifyModAction(ctx.telegram, {
        action: "mute24h",
        target: {
          kind: "user",
          id: userId,
          first_name: user.first_name,
          username: user.username,
        },
        chatId,
        chatTitle: chat.title,
        reason: "🤡-реакция (клоунская ловушка)",
      });
      return;
    }

    const level = await getLevel(chatId, userId);
    if (level.canReact) return;

    if (!(await removeReaction(ctx.telegram, chatId, userId, messageId, date))) return;

    const key = `${chatId}:${userId}`;
    const now = Date.now();
    if ((notices.get(key) ?? 0) > now) return;

    console.log(
      `reactionGate: removed early reaction by ${userId} in chat ${chatId}`
    );
    try {
      await sendEphemeralMessage(
        ctx.telegram,
        chatId,
        userId,
        earlyReactionNotice()
      );
    } catch (error) {
      // Nothing reached the member, so don't start the cooldown — the next
      // early reaction tries again.
      console.error(
        `reactionGate: failed to notify ${userId} in ${chatId}:`,
        error
      );
      return;
    }
    notices.set(key, now + NOTICE_COOLDOWN_MS);
  });

  const sweep = setInterval(() => {
    const now = Date.now();
    for (const [key, expiresAt] of notices) {
      if (expiresAt <= now) notices.delete(key);
    }
  }, SWEEP_INTERVAL_MS);
  sweep.unref();
}
