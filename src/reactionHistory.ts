import type { Db } from "mongodb";

const WINDOW_SECONDS = 60 * 60;

type Activity = {
  _id: string;
  chat_id?: number;
  user_id?: number;
  message_id?: number;
  date: Date;
};

const telegramDate = (seconds: number) => new Date(seconds * 1000);

export async function initReactionHistory(db: Db) {
  const activity = db.collection<Activity>("reaction_history", { readPreference: "primary" });
  await activity.createIndexes([
    { key: { date: 1 }, expireAfterSeconds: WINDOW_SECONDS },
    { key: { chat_id: 1, user_id: 1, date: 1 } },
  ]).catch((error) => console.error("reactionHistory: failed to create indexes", error));

  return {
    // Both handlers write first and read second: a ban arriving in parallel
    // with an earlier reaction is visible to at least one of the handlers.
    async remember(chatId: number, userId: number, messageId: number, date: number) {
      const reactionId = `${chatId}:${userId}:${messageId}`;
      await activity.updateOne(
        { _id: reactionId },
        {
          $max: { date: telegramDate(date) },
          $setOnInsert: { chat_id: chatId, user_id: userId, message_id: messageId },
        },
        { upsert: true }
      );
      const ban = await activity.findOne({
        _id: `${chatId}:${userId}`,
        date: { $gte: telegramDate(date), $lte: telegramDate(date + WINDOW_SECONDS) },
      });
      if (!ban) return false;
      // The member might already have been unbanned and reacted again.
      const reaction = await activity.findOne({
        _id: reactionId,
        date: { $lte: ban.date },
      });
      return reaction !== null;
    },

    forget(chatId: number, userId: number, messageId: number, date: number) {
      return activity.deleteOne({
        _id: `${chatId}:${userId}:${messageId}`,
        date: { $lte: telegramDate(date) },
      });
    },

    async recordBan(chatId: number, userId: number, date: number) {
      await activity.updateOne(
        { _id: `${chatId}:${userId}` },
        { $max: { date: telegramDate(date) } },
        { upsert: true }
      );
      return activity.find({
        chat_id: chatId,
        user_id: userId,
        date: { $gte: telegramDate(date - WINDOW_SECONDS), $lte: telegramDate(date) },
      }).toArray();
    },
  };
}

export type ReactionHistory = Awaited<ReturnType<typeof initReactionHistory>>;
