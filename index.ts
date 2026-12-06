import { init } from "@sentry/node";
import dotenv from "dotenv";
import { MongoClient } from "mongodb";
import bloom from "bloom-filters";
import { Telegraf } from "telegraf";
import { anyOf, message } from "telegraf/filters";
import fs from "fs";
import { setupErrorHandler } from "./src/errors.ts";
import {
  blockUser,
  deleteMediaMessage,
  deleteMessage,
  restrictReactionsFor,
} from "./src/lib.ts";
import { setupBoosts } from "./src/boosts.ts";
import { classifyMessageOpenAI } from "./src/openaiClassifier.ts";
import { spamLearningChats, startDeletedSpamLearning } from "./src/deletedSpamLearning.ts";
import { botSpamContent, loadSpamFingerprints } from "./src/spamFingerprints.ts";
import { initSpamShadow, logSpamShadow } from "./src/spamShadow.ts";
import { initPromote, rememberUser, setupPromote } from "./src/promote.ts";
import { setupUnban } from "./src/unban.ts";
import { setupJoinGate } from "./src/joinGate.ts";
import { setupHelp } from "./src/help.ts";
import { initUnlocks, setupUnlocks } from "./src/unlocks.ts";
import { setupModLog } from "./src/modLog.ts";
import { setupReactionGate } from "./src/reactionGate.ts";
import { initReactionHistory } from "./src/reactionHistory.ts";
import {
  clearAccount,
  initProfileGate,
  setupProfileGate,
} from "./src/profileGate.ts";
import { initThreadRules, setupThreadRules, threadAllows } from "./src/threadRules.ts";
import {
  BOOST_RANK,
  EMOJI_LIMIT,
  ESTABLISHED_MESSAGE_COUNT,
  getLevel,
  getRank,
  initPermissions,
  type Rank,
  THRESHOLDS,
} from "./src/permissions.ts";
import {
  hasLinks,
  isChannelBot,
  isMe,
  isOwnChannelExternalReply,
  isPromoteCommand,
  isStatCommand,
  isTelegramServiceUser,
  isThreadRuleCommand,
  isUnbanCommand,
  normalizeEditedMessage,
} from "./src/helpers.ts";

// Setup =======================================================================

dotenv.config();

if (process.env.SENTRY_DSN) {
  init({ dsn: process.env.SENTRY_DSN });
}
setupErrorHandler();

const {
  ME = "",
  BOT_TOKEN = "",
  WEBHOOK_URL = null,
  MONGODB_URI = "",
} = process.env;

const mongo = new MongoClient(MONGODB_URI);
await mongo.connect();

// Read message counters from achivator bot's database (same cluster). Levels
// granted by admins via /promote live in our own database from MONGODB_URI.
initPermissions(mongo.db("achivator_bot"), mongo.db());
initPromote(mongo.db());

// Thread rules (admins' per-thread "allow links / allow media") are read from
// memory on every message, so they must be loaded before the bot starts.
await initThreadRules(mongo.db());

// Records which capability unlocks were already announced, so a restart never
// re-announces them.
initUnlocks(mongo.db());

// Verdicts of the account profile check live in the database, not in memory: a
// restart must not re-ask the model about every member, and an account an admin
// vouched for must stay vouched for.
initProfileGate(mongo.db());

const reactionHistory = await initReactionHistory(mongo.db());

// Store Jev shadow-mode comparisons for offline evaluation. Defaults to the
// database from MONGODB_URI, the only one this user is allowed to write to.
initSpamShadow(mongo.db(process.env.JEV_SHADOW_DB));
const learningChats = spamLearningChats(process.env.SPAM_LEARNING_CHATS);
const spamFingerprints = await loadSpamFingerprints(
  process.env.SPAM_GITHUB_TOKEN ? undefined : process.env.SPAM_FINGERPRINT_DIR
);

// const storage = new natural.StorageBackend(natural.STORAGE_TYPES.MONGODB);

// const classifier = await new Promise((resolve, reject) => {
//   natural.BayesClassifier.loadFrom(
//     "classifier",
//     // @ts-expect-error: Ignoring type errors due to incorrect library type definitions
//     natural.PorterStemmerRu,
//     storage,
//     (err, loadedClassifier) => {
//       if (err) {
//         console.error("Ошибка при загрузке модели:", err);
//         reject(err);
//       } else if (loadedClassifier) {
//         console.log("Модель успешно загружена.");
//         resolve(loadedClassifier);
//       } else {
//         console.error("Странная третья опция");
//         reject(new Error("Странная третья опция"));
//       }
//     }
//   );
// }).catch((error) => {
//   console.error("Ошибка при загрузке модели:", error);
// });

// Main ========================================================================

const bot = new Telegraf(BOT_TOKEN, {
  telegram: { webhookReply: !!WEBHOOK_URL },
});
bot.catch((error) => {
  console.error(error);
});

// Edited messages re-run the moderation gates below: otherwise a member could
// post clean text and edit the links or spam in afterwards.
bot.use((ctx, next) => {
  normalizeEditedMessage(ctx);
  return next();
});

// The bot's front door: /rules, /help, and private chats. Registered before
// the level middleware so the commands reach everyone — including the family
// and messages posted as the channel, which that middleware stops — and before
// the moderation gates, which have nothing to do with a command or with a
// private conversation.
setupHelp(bot);

const myChannels = ME.split(",");
let FAMILY = await mongo
  .db("family")
  .collection("users")
  .find({})
  .toArray()
  .then((users) => users.map((user) => user.username));

setInterval(async () => {
  FAMILY = await mongo
    .db("family")
    .collection("users")
    .find({})
    .toArray()
    .then((users) => users.map((user) => user.username));
}, 1000 * 60 * 60);

const assignedRanks = new Map<string, { rank: Rank; request: Promise<void> }>();

const goodCitizens = bloom.BloomFilter.create(1000000, 0.01);

function applyRankTag(chatId: number, userId: number, rank: Rank) {
  const rankKey = `${chatId}:${userId}`;
  const previous = assignedRanks.get(rankKey);
  if (previous?.rank === rank) return previous.request;

  const request = (previous?.request ?? Promise.resolve())
    .then(async () => {
      await (bot.telegram as any).callApi("setChatMemberTag", {
        chat_id: chatId,
        user_id: userId,
        tag: rank ?? "",
      });
    })
    .catch((error: unknown) => {
      if (assignedRanks.get(rankKey)?.request === request) assignedRanks.delete(rankKey);
      console.error(`Failed to set rank tag "${rank}" for user ${userId} in chat ${chatId}:`, error);
    });
  assignedRanks.set(rankKey, { rank, request });
  return request;
}

const hasBoost = setupBoosts(bot, async (chatId, userId, boosted) => {
  const level = await getLevel(chatId, userId);
  const rank = getRank(level.messageCount, boosted);
  if (rank !== null || assignedRanks.has(`${chatId}:${userId}`)) {
    await applyRankTag(chatId, userId, rank);
    return;
  }
  // A boost may expire after a restart. Clear a leftover MB tag on the member.
  const member = await bot.telegram.getChatMember(chatId, userId);
  if ("tag" in member && member.tag === BOOST_RANK) {
    await applyRankTag(chatId, userId, null);
  }
});

bot.use(async (ctx, next) => {
  const message = ctx.message;
  if (!message) return next();

  const family = FAMILY.includes(message.from?.username);
  const id = message.from?.id;
  const chatId = message.chat.id;
  const [level, boosted] = id
    ? await Promise.all([getLevel(chatId, id), hasBoost(chatId, id)])
    : [null, false];

  console.log(
    `${id}: me ${isMe(ctx, myChannels)}, boosted ${boosted}, family ${family}, messages ${
      level?.messageCount ?? "n/a"
    }, react ${level?.canReact ?? "n/a"}, link ${
      level?.canLink ?? "n/a"
    }, media ${level?.canMedia ?? "n/a"}`
  );

  rememberUser(message.from);

  if (
    (isMe(ctx, myChannels) || family) &&
    !isStatCommand(ctx) &&
    !isPromoteCommand(ctx) &&
    !isUnbanCommand(ctx) &&
    !isThreadRuleCommand(ctx)
  )
    return; // stop processing

  ctx.state.boosted = boosted;

  if (level && id) {
    ctx.state.level = level;

    const rank = getRank(level.messageCount, boosted);
    const senderTag = "sender_tag" in message ? message.sender_tag : undefined;
    if (rank !== null || assignedRanks.has(`${chatId}:${id}`) || senderTag === BOOST_RANK) {
      void applyRankTag(chatId, id, rank);
    }
  }

  return next();
});

// Before the channel-post filter, so admins can /promote and /unban while posting as the channel.
setupPromote(bot, { myChannels, applyRankTag, hasBoost });
setupUnban(bot, { myChannels });
setupThreadRules(bot, { myChannels });
setupModLog(bot, {
  myChannels,
  // An admin pressing "Снять ограничения" overrides the profile verdict —
  // without this the cached verdict blocks the member again on their next
  // message, one second after the button was pressed.
  onUnban: (_chatId, userId, adminId) => clearAccount(userId, adminId),
});

// Known spam takes the same moderation path even for a previously cleared sender
// and for captions, before a quarantine or link rule can hide the match.
bot.use(async (ctx, next) => {
  const message = ctx.message;
  if (!message || (message.chat.type !== "group" && message.chat.type !== "supergroup")) return next();
  if (!("text" in message || "caption" in message)) return next();
  if (!spamFingerprints.matches(botSpamContent(message))) return next();
  await removeSpam(ctx);
});

bot.on(["channel_post", "edited_channel_post"], async (ctx) => {
  const post = ctx.channelPost ?? ctx.editedChannelPost;
  if (!post || !("text" in post || "caption" in post)) return;
  const username = post.chat.username?.toLowerCase();
  if (!learningChats.includes(String(post.chat.id)) &&
    !(username && (learningChats.includes(`@${username}`) || learningChats.includes(username)))) return;
  if (spamFingerprints.matches(botSpamContent(post))) {
    await ctx.telegram.deleteMessage(post.chat.id, post.message_id);
  }
});

// The profile gate runs before the join gate: an account that looks like a bot
// is blocked rather than greeted with a captcha nobody will ever press, and a
// clean newcomer reaches the captcha with their verdict already cached.
setupProfileGate(bot, { family: () => FAMILY, hasBoost });

// Join gate needs to register early: its message middleware must run before
// the content gates below (links, media), and its chat_member handler before
// the ban-replication handler further down, which doesn't call next(). It gets
// the spam decision directly, since a spam first message must be removed and
// blocked rather than answered with a captcha banner.
setupJoinGate(bot, {
  myChannels,
  family: () => FAMILY,
  spamCheck: handleSpam,
});

bot.use(async (ctx, next) => {
  console.debug("isChannelBot", isChannelBot(ctx));
  if (!isChannelBot(ctx)) return next();

  // Boosted users can post as channels
  if (ctx.state?.boosted) return next();

  deleteMessage(
    ctx,
    `Под каналом писать нельзя \nТекст поста перемещен в крантин @ssv_purge`
  );
});
bot.use(async (ctx, next) => {
  if (!ctx.message || !("external_reply" in ctx.message)) return next();
  if (isOwnChannelExternalReply(ctx, myChannels)) return next();
  if (threadAllows(ctx.chat.id, ctx.message.message_thread_id, "links"))
    return next();

  deleteMessage(ctx, "Сообщение с внешней ссылкой удалено.");
});

async function replyWithStat(ctx) {
  const replyTarget = ctx.message.reply_to_message?.from;
  if (replyTarget && isTelegramServiceUser(replyTarget)) {
    await replyAndDeleteStat(
      ctx,
      "В комментариях к посту Telegram не передает боту пользователя, для которого нужно показать статистику. Напишите /stat в чате или ответьте командой на сообщение пользователя в чате."
    );
    return;
  }

  const target = replyTarget ?? ctx.from;
  if (!target) {
    await replyAndDeleteStat(ctx, "Не могу определить пользователя.");
    return;
  }

  const [level, boosted] = await Promise.all([
    getLevel(ctx.chat.id, target.id),
    hasBoost(ctx.chat.id, target.id),
  ]);
  const family = Boolean(target.username && FAMILY.includes(target.username));
  const name = target.username ? `@${target.username}` : target.first_name;
  const earnedRank = getRank(level.messageCount);
  const rank = getRank(level.messageCount, boosted);
  const manual = level.override !== null && level.override > level.realMessageCount;
  const rankNote = rank !== earnedRank
    ? " (за буст канала)"
    : manual ? " (назначен админом)" : "";

  await replyAndDeleteStat(
    ctx,
    [
      `Статистика ${name}:`,
      `Сообщений: ${level.realMessageCount}`,
      `Ранг: ${rank ?? "—"}${rankNote}`,
      `Реакции: ${level.canReact ? "можно" : "после первого текстового сообщения"}`,
      `Ссылки: ${level.canLink || boosted ? "можно" : `после ${THRESHOLDS.link} сообщений или за буст канала`}`,
      `Медиа: ${level.canMedia || boosted ? "можно" : `после ${THRESHOLDS.media} сообщений или за буст канала`}`,
      `Буст: ${boosted ? "есть" : "нет"}`,
      `Family: ${family ? "да" : "нет"}`,
    ].join("\n")
  );
}

async function replyAndDeleteStat(ctx, text) {
  const commandId = ctx.message.message_id;
  const botReply = await ctx.reply(text, {
    reply_parameters: {
      message_id: commandId,
      allow_sending_without_reply: true,
    },
  });

  // The command itself is noise in the chat — drop it once the reply is out.
  ctx.deleteMessage(commandId).catch((error) => {
    console.log("CANT DELETE STAT COMMAND:", commandId, error);
  });

  setTimeout(() => {
    ctx.deleteMessage(botReply.message_id).catch((error) => {
      console.log("CANT DELETE STAT REPLY:", botReply, error);
    });
  }, 15000);
}

bot.command("stat", replyWithStat);
bot.hears(/^@bibotybot\/stat(?:\s|$)/i, replyWithStat);

bot.on(message("text"), async (ctx, next) => {
  console.debug("hasLinks", hasLinks(ctx));
  if (!hasLinks(ctx)) return next();

  // Boosted users and users who earned enough messages can post links
  if (ctx.state?.boosted) return next();
  if (ctx.state?.level?.canLink) return next();
  if (threadAllows(ctx.chat.id, ctx.message.message_thread_id, "links"))
    return next();

  const messageCount = ctx.state?.level?.messageCount ?? 0;
  if (messageCount >= ESTABLISHED_MESSAGE_COUNT) {
    // active member, just shy of the link threshold — soft delete, no mute
    deleteMessage(
      ctx,
      `Ссылки доступны после ${THRESHOLDS.link} сообщений. У вас ${messageCount}.`,
      { mute: false }
    );
    return;
  }

  deleteMessage(
    ctx,
    "Ссылки за буст канала https://t.me/boost/seniorsoftwarevlogger " +
      "или за доллар https://boosty.to/seniorsoftwarevlogger " +
      "\nТекст поста перемещен в карантин @ssv_purge"
  );
  return;
});

// Replace the existing isSpam function with this one
async function isSpam(text: string): Promise<boolean> {
  return await classifyMessageOpenAI(text);
}

// Emoji-flood strikes: the first hit is soft (rules message + a minute without
// reactions), a repeat within the window falls back to the full block.
const EMOJI_REACTION_RESTRICTION_MS = 60 * 1000;
const EMOJI_STRIKE_WINDOW_MS = 60 * 60 * 1000;
const emojiStrikes = new Map<string, number>();
setInterval(() => {
  const now = Date.now();
  for (const [key, expiresAt] of emojiStrikes) {
    if (expiresAt <= now) emojiStrikes.delete(key);
  }
}, 10 * 60 * 1000);

bot.on(message("text"), async (ctx, next) => {
  const customEmojiCount =
    ctx.message.entities?.filter((entity) => entity.type === "custom_emoji")
      .length ?? 0;
  if (customEmojiCount <= EMOJI_LIMIT) return next();

  const chatId = ctx.chat.id;
  const userId = ctx.message.from?.id;
  const strikeKey = `${chatId}:${userId}`;
  const now = Date.now();
  const previousStrike = emojiStrikes.get(strikeKey);
  const isRepeat = previousStrike !== undefined && previousStrike > now;

  if (isRepeat) {
    emojiStrikes.delete(strikeKey);
    console.log(
      `Emoji gate: blocking repeat offender ${userId} in chat ${chatId}`
    );
    deleteMessage(
      ctx,
      "Снова больше 5 кастомных эмодзи в течение часа — блокировка.\nТекст поста перемещен в карантин @ssv_purge"
    );
    return;
  }

  emojiStrikes.set(strikeKey, now + EMOJI_STRIKE_WINDOW_MS);
  console.log(`Emoji gate: first strike for ${userId} in chat ${chatId}`);
  await deleteMessage(
    ctx,
    [
      "Правила чата: в одном сообщении не больше 5 кастомных эмодзи.",
      "Сообщение удалено и перемещено в карантин @ssv_purge.",
      "Реакции отключены на 1 минуту. Повторное нарушение в течение часа — блокировка.",
    ].join("\n"),
    { mute: false }
  );
  if (userId) {
    restrictReactionsFor(
      ctx.telegram,
      chatId,
      userId,
      EMOJI_REACTION_RESTRICTION_MS
    ).catch((error) => {
      console.error(
        `Failed to restrict reactions of user ${userId} in chat ${chatId}:`,
        error
      );
    });
  }
});

// Shared with the join gate, which must not publish a welcome captcha for a
// message that is about to be removed as spam. Returns true when the message
// was spam and has been dealt with.
async function handleSpam(ctx): Promise<boolean> {
  // The bloom filter holds the users whose message was classified as not spam.
  if (goodCitizens.has(ctx.message.from.id.toString())) return false;

  const spam = await isSpam(ctx.message.text);

  // Shadow mode: ask Jev the same question, log only, decision stays with OpenAI.
  logSpamShadow({
    text: ctx.message.text,
    chatId: ctx.chat.id,
    userId: ctx.message.from.id,
    messageId: ctx.message.message_id,
    production: spam,
  });

  if (!spam) {
    goodCitizens.add(ctx.message.from.id.toString());
    return false;
  }

  await removeSpam(ctx);
  return true;
}

async function removeSpam(ctx) {
  const userId = ctx.message.from?.id;
  if (userId) {
    await blockUser(ctx.telegram, ctx.chat.id, userId).catch((error) => {
      console.error("Error blocking user:", error);
    });
  }
  await deleteMessage(ctx, "Сообщение похожее на спам было удалено.");
}

bot.on(message("text"), async (ctx, next) => {
  if (await handleSpam(ctx)) return;
  return next();
});

// Handle the delete button callback
bot.action(/del:/, async (ctx) => {
  if (!ctx.callbackQuery || !("data" in ctx.callbackQuery)) return;
  const [action, messageId, chatId, userId, votes] =
    ctx.callbackQuery.data.split(":");

  const filteredVotes = votes.split(",").filter((vote) => vote.trim() !== "");

  const votesParsed = Array.from(
    new Set([...filteredVotes, ctx.callbackQuery.from.id.toString()])
  );

  if (votesParsed.length >= 3) {
    try {
      await ctx.telegram.copyMessage("@ssv_purge", chatId, parseInt(messageId));
      // todo: add to the classifier store

      await ctx.deleteMessage(parseInt(messageId));
      if (ctx.callbackQuery.message?.message_id)
        await ctx.deleteMessage(ctx.callbackQuery.message?.message_id);
      await ctx.answerCbQuery("Сообщение удалено.");
    } catch (error) {
      console.error("Error deleting message:", error);
      await ctx.answerCbQuery("Не удалось удалить сообщение.");
    }
  } else {
    // edit message to show current votes
    await ctx.editMessageText(
      `Это сообщение похоже на спам. Если это спам, проголосуйте, чтобы удалить его даже если вы не админ. 
      
Проголосовали: ${votesParsed.join(", ")}`,
      {
        reply_markup: {
          inline_keyboard: [
            [
              {
                text: `Голосов за удаление: ${votesParsed.length}/3`,
                callback_data: `del:${messageId}:${chatId}:${userId}:${votesParsed.join(
                  ","
                )}`,
              },
            ],
          ],
        },
      }
    );
  }
});

// Reactions: the clown trap, and the early-reaction gate that removes the
// reaction and privately explains the rule instead of muting anyone.
setupReactionGate(bot, { family: () => FAMILY, history: reactionHistory });

// Replicate ban across all chats
bot.on("chat_member", async (ctx) => {
  if (ctx.update.chat_member?.new_chat_member?.status === "kicked") {
    const bannedFrom = ctx.update.chat_member.chat.id;
    const adminId = ctx.update.chat_member.from?.id;
    const userId = ctx.update.chat_member.new_chat_member.user.id;
    const chats = Object.values({
      "@seniorsoftwarevlogger": 1419874945,
      "@teamleadtalks": 1312934916,
    }).filter((id) => id !== bannedFrom);

    for (const chat of chats) {
      await ctx.telegram.banChatMember(chat, userId).catch((error) => {
        console.error(`Failed to ban user ${userId} in chat ${chat}:`, error);
      });
    }

    console.log(`${adminId} banned ${userId} from ${chats}`);
  }
});

// Delete media messages
bot.on(
  anyOf(
    message("photo"),
    message("video"),
    message("document"),
    message("audio"),
    message("voice"),
    message("video_note"),
    message("animation"),
    message("poll"),
    message("sticker"),
    message("location"),
    message("venue"),
    message("contact"),
    message("game")
  ),
  async (ctx, next) => {
    if (ctx.state?.boosted) return next();
    if (ctx.state?.level?.canMedia) return next();
    if (threadAllows(ctx.chat.id, ctx.message.message_thread_id, "media")) return next();

    const messageCount = ctx.state?.level?.messageCount ?? 0;
    if (messageCount >= ESTABLISHED_MESSAGE_COUNT) {
      deleteMediaMessage(ctx, {
        mute: false,
        warning: `Медиа доступны после ${THRESHOLDS.media} сообщений или за буст канала.\nСообщений — ${messageCount}.`,
      });
      return;
    }

    deleteMediaMessage(ctx);
    return;
  }
);

// A removed or quarantined message must not trigger an unlock notice.
setupUnlocks(bot);

const launchOptions =
  typeof WEBHOOK_URL === "string"
    ? { webhook: { domain: WEBHOOK_URL } }
    : { polling: { timeout: 30, limit: 10 } };

await bot.telegram
  .setMyCommands([
    { command: "rules", description: "правила чата" },
    { command: "stat", description: "статистика и уровень" },
    { command: "help", description: "что умеет бот" },
  ])
  .catch((error) => console.error("Failed to set bot commands:", error));
await bot.telegram
  .setMyCommands(
    [
      { command: "rules", description: "правила чата" },
      { command: "stat", description: "show user stats" },
      { command: "help", description: "что умеет бот" },
      { command: "promote", description: "назначить уровень: /promote @username" },
      { command: "unban", description: "снять бан или ограничения: /unban @username" },
      { command: "allow_links", description: "разрешить ссылки в этом треде" },
      { command: "allow_media", description: "разрешить медиа в этом треде" },
      { command: "disallow_links", description: "вернуть проверки ссылок в этом треде" },
      { command: "disallow_media", description: "вернуть проверки медиа в этом треде" },
    ],
    { scope: { type: "all_chat_administrators" } }
  )
  .catch((error) => console.error("Failed to set admin commands:", error));

bot.launch(
  {
    ...launchOptions,
    allowedUpdates: [
      "chat_member",
      "message",
      "edited_message",
      ...(learningChats.length ? ["channel_post", "edited_channel_post"] as const : []),
      "callback_query",
      "message_reaction",
      "chat_boost",
      "removed_chat_boost",
    ],
  },
  () => console.log("BOT STARTED")
);

let stopSpamLearning: ReturnType<typeof startDeletedSpamLearning>;
try {
  stopSpamLearning = startDeletedSpamLearning(mongo.db(), spamFingerprints, learningChats);
} catch (error) {
  console.error("Could not start spam learning:", error instanceof Error ? error.message : "unknown error");
}

function stop(signal: string) {
  void stopSpamLearning?.().catch(() => console.error("Could not close the Telegram admin session"));
  bot.stop(signal);
}

process.once("SIGINT", () => stop("SIGINT"));
process.once("SIGTERM", () => stop("SIGTERM"));
