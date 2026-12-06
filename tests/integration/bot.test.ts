/**
 * Integration tests: assembles a Telegraf bot from the real middleware modules
 * and uses MSW to intercept outbound Telegram Bot API HTTP calls.
 *
 * OpenAI and MongoDB are injected as plain stubs — no network needed.
 */

import {
  describe,
  it,
  expect,
  vi,
  beforeAll,
  afterAll,
  beforeEach,
} from "vitest";
import { Telegraf } from "telegraf";
import { anyOf, message } from "telegraf/filters";
import { setupServer } from "msw/node";
import { http, HttpResponse } from "msw";
import type { OpenAI } from "openai";
import type { Collection, Db } from "mongodb";

import { classifyMessageOpenAI } from "../../src/openaiClassifier.ts";
import { ESTABLISHED_MESSAGE_COUNT, getLevel, initPermissions, invalidate, THRESHOLDS } from "../../src/permissions.ts";
import {
  blockUser,
  deleteMediaMessage,
  deleteMessage,
  muteFor24h,
  restrictReactionsFor,
} from "../../src/lib.ts";
import { hasLinks } from "../../src/helpers.ts";
import { normalizeEditedMessage } from "../../src/helpers.ts";
import { initPromote, rememberUser, setupPromote } from "../../src/promote.ts";
import { setupUnban } from "../../src/unban.ts";
import { setupJoinGate } from "../../src/joinGate.ts";
import { setupReactionGate } from "../../src/reactionGate.ts";
import { initReactionHistory } from "../../src/reactionHistory.ts";
import { setupBoosts } from "../../src/boosts.ts";
import { setupHelp } from "../../src/help.ts";
import { initUnlocks, setupUnlocks } from "../../src/unlocks.ts";
import { notifyModAction, setupModLog } from "../../src/modLog.ts";
import {
  initThreadRules,
  NO_THREAD_HINT,
  setupThreadRules,
  threadAllows,
} from "../../src/threadRules.ts";

// ── Constants ─────────────────────────────────────────────────────────────────

const TOKEN = "111222333:TestBotToken_MSW";
const CHAT_ID = -1001234567890;
const MSG_ID = 100;
const ADMIN_ID = 777;
const KICKED_ID = 4100;

// What regular members of the group may do — the defaults /unban restores.
const GROUP_PERMISSIONS = {
  can_send_messages: true,
  can_send_audios: true,
  can_send_documents: true,
  can_send_photos: true,
  can_send_videos: true,
  can_send_video_notes: true,
  can_send_voice_notes: true,
  can_send_polls: true,
  can_send_other_messages: true,
  can_add_web_page_previews: true,
  can_invite_users: false,
  can_pin_messages: false,
  can_change_info: false,
};

// ── MSW Telegram Bot API stub ─────────────────────────────────────────────────

const capturedCalls: { method: string; body: Record<string, unknown> }[] = [];

const server = setupServer(
  http.post(
    `https://api.telegram.org/bot${TOKEN}/:method`,
    async ({ params, request }) => {
      const body = (await request.json()) as Record<string, unknown>;
      capturedCalls.push({ method: params.method as string, body });

      if (params.method === "copyMessage") {
        return HttpResponse.json({ ok: true, result: { message_id: 999 } });
      }
      if (params.method === "getChatMember") {
        const status =
          body.user_id === ADMIN_ID
            ? "administrator"
            : body.user_id === KICKED_ID
              ? "kicked"
              : "member";
        return HttpResponse.json({
          ok: true,
          result: { status, user: { id: body.user_id, is_bot: false, first_name: "U", username: `u${body.user_id}` } },
        });
      }
      if (params.method === "getChat") {
        return HttpResponse.json({
          ok: true,
          result: { id: CHAT_ID, type: "supergroup", permissions: GROUP_PERMISSIONS },
        });
      }
      if (params.method === "sendMessage") {
        return HttpResponse.json({ ok: true, result: { message_id: 998 } });
      }
      return HttpResponse.json({ ok: true, result: true });
    }
  )
);

beforeAll(() => server.listen({ onUnhandledRequest: "warn" }));
afterAll(() => server.close());
beforeEach(() => {
  capturedCalls.length = 0;
  server.resetHandlers();
});

// ── Helpers ───────────────────────────────────────────────────────────────────

function makeOpenAIStub(isSpam: boolean): OpenAI {
  return {
    chat: {
      completions: {
        create: vi.fn().mockResolvedValue({
          choices: [{ message: { content: isSpam ? "да" : "нет" } }],
        }),
      },
    },
  } as unknown as OpenAI;
}

function makeDbStub(messageCount: number): Db {
  const doc = messageCount > 0 ? { messages: messageCount } : null;
  const col = { findOne: vi.fn().mockResolvedValue(doc) } as unknown as Collection<any>;
  return { collection: () => col } as unknown as Db;
}

function calledMethods() {
  return capturedCalls.map((c) => c.method);
}

/**
 * Build a minimal Telegraf bot that mirrors the key middleware from index.ts.
 * Each call produces an isolated instance — safe to run concurrently.
 */
function buildBot(opts: {
  userId: number;
  messageCount: number;
  isSpam: boolean;
}) {
  const { userId, messageCount, isSpam } = opts;

  initPermissions(makeDbStub(messageCount));
  const openAIStub = makeOpenAIStub(isSpam);

  const bot = new Telegraf(TOKEN);

  // ── middleware 1: resolve level into ctx.state ───────────────────────────
  bot.use(async (ctx, next) => {
    const id = ctx.message?.from?.id;
    const chatId = ctx.chat?.id;
    if (id && chatId && ctx.message) {
      const level = await getLevel(chatId, id);
      ctx.state = { ...ctx.state, level, boosted: false };
    }
    return next();
  });

  // ── middleware 2: link filter ────────────────────────────────────────────
  bot.on(message("text"), async (ctx, next) => {
    if (!hasLinks(ctx)) return next();
    if (ctx.state?.boosted || ctx.state?.level?.canLink) return next();
    await deleteMessage(ctx, "No links for you.");
  });

  // ── middleware 3: custom-emoji flood filter ─────────────────────────────
  const emojiStrikes = new Map<string, number>();
  bot.on(message("text"), async (ctx, next) => {
    const customEmojiCount =
      ctx.message.entities?.filter((entity) => entity.type === "custom_emoji")
        .length ?? 0;
    if (customEmojiCount <= 5) return next();

    const chatId = ctx.chat.id;
    const userId = ctx.message.from.id;
    const strikeKey = `${chatId}:${userId}`;
    const now = Date.now();
    const previousStrike = emojiStrikes.get(strikeKey);
    const isRepeat = previousStrike !== undefined && previousStrike > now;

    if (isRepeat) {
      emojiStrikes.delete(strikeKey);
      await deleteMessage(ctx, "Emoji repeat — blocked.");
      return;
    }

    emojiStrikes.set(strikeKey, now + 60 * 60 * 1000);
    await deleteMessage(ctx, "Правила чата: не больше 5 кастомных эмодзи.", {
      mute: false,
    });
    await restrictReactionsFor(ctx.telegram, chatId, userId, 60_000).catch(
      () => {}
    );
  });

  // ── middleware 4: spam filter ────────────────────────────────────────────
  bot.on(message("text"), async (ctx, next) => {
    const spam = await classifyMessageOpenAI(ctx.message.text, openAIStub);
    if (!spam) return next();
    await Promise.all([
      blockUser(ctx.telegram, ctx.chat.id, ctx.message.from.id).catch(() => {}),
      deleteMessage(ctx, "Spam removed."),
    ]);
  });

  // ── middleware 5: media filter ───────────────────────────────────────────
  bot.on(
    anyOf(message("photo"), message("video"), message("document"), message("sticker")),
    async (ctx) => {
      if (ctx.state?.boosted || ctx.state?.level?.canMedia) return;
      await deleteMediaMessage(ctx);
    }
  );

  return bot;
}

function makeTextUpdate(
  userId: number,
  text: string,
  entities?: { type: string; offset: number; length: number }[]
) {
  return {
    update_id: 1,
    message: {
      message_id: MSG_ID,
      date: Math.floor(Date.now() / 1000),
      chat: { id: CHAT_ID, type: "supergroup" },
      from: { id: userId, is_bot: false, first_name: "Test" },
      text,
      entities,
    },
  } as any;
}

function makePhotoUpdate(userId: number) {
  return {
    update_id: 2,
    message: {
      message_id: MSG_ID,
      date: Math.floor(Date.now() / 1000),
      chat: { id: CHAT_ID, type: "supergroup" },
      from: { id: userId, is_bot: false, first_name: "Test" },
      photo: [{ file_id: "abc", file_unique_id: "abc", width: 100, height: 100 }],
    },
  } as any;
}

// ── Tests ─────────────────────────────────────────────────────────────────────

describe("spam filter", () => {
  it("archives and deletes a spam message, then mutes the sender", async () => {
    const userId = 1001;
    const bot = buildBot({ userId, messageCount: 0, isSpam: true });

    await bot.handleUpdate(makeTextUpdate(userId, "Хочешь заработать от 500$ в день? Пиши в ЛС!"));

    expect(calledMethods()).toContain("copyMessage");
    expect(calledMethods()).toContain("deleteMessage");
    expect(calledMethods()).toContain("restrictChatMember");

    const copy = capturedCalls.find((c) => c.method === "copyMessage");
    expect(copy?.body.from_chat_id).toBe(CHAT_ID);
    expect(copy?.body.message_id).toBe(MSG_ID);

    // The "why it was removed" notice goes out as an ephemeral message that only
    // the offending user can see, addressed via ephemeral_message_parameters.
    const notice = capturedCalls.find((c) => c.method === "sendMessage");
    expect(notice?.body.ephemeral_message_parameters?.receiver_user_id).toBe(
      userId
    );
    expect(notice?.body.text).toBe("Spam removed.");
  });

  it("lets a normal message pass without any restriction", async () => {
    const userId = 1002;
    const bot = buildBot({ userId, messageCount: 0, isSpam: false });

    await bot.handleUpdate(makeTextUpdate(userId, "Привет, как дела?"));

    expect(calledMethods()).not.toContain("restrictChatMember");
    expect(calledMethods()).not.toContain("deleteMessage");
  });
});

describe("link filter", () => {
  it("deletes and archives a link message from a user below the threshold", async () => {
    const userId = 2001;
    const bot = buildBot({ userId, messageCount: 0, isSpam: false });

    await bot.handleUpdate(
      makeTextUpdate(userId, "See https://example.com", [
        { type: "url", offset: 4, length: 19 },
      ])
    );

    expect(calledMethods()).toContain("copyMessage");
    expect(calledMethods()).toContain("deleteMessage");

    const notice = capturedCalls.find((c) => c.method === "sendMessage");
    expect(notice?.body.ephemeral_message_parameters?.receiver_user_id).toBe(
      userId
    );
    expect(notice?.body.text).toBe("No links for you.");
  });

  it("allows a link message from a user who reached the link threshold", async () => {
    const userId = 2002;
    invalidate(CHAT_ID, userId);
    const bot = buildBot({ userId, messageCount: THRESHOLDS.link, isSpam: false });

    await bot.handleUpdate(
      makeTextUpdate(userId, "See https://example.com", [
        { type: "url", offset: 4, length: 19 },
      ])
    );

    expect(calledMethods()).not.toContain("copyMessage");
    expect(calledMethods()).not.toContain("deleteMessage");
  });

  it("does not trigger the link filter for plain text (no entities)", async () => {
    const userId = 2003;
    const bot = buildBot({ userId, messageCount: 0, isSpam: false });

    await bot.handleUpdate(makeTextUpdate(userId, "Just a normal message"));

    expect(calledMethods()).not.toContain("copyMessage");
  });
});

describe("custom-emoji flood filter", () => {
  function customEmojiEntities(count: number) {
    return Array.from({ length: count }, (_, i) => ({
      type: "custom_emoji",
      offset: i * 2,
      length: 2,
    }));
  }

  it("first offense: archives and deletes, sends the rules, takes reactions for a minute — no block", async () => {
    const userId = 5001;
    const bot = buildBot({ userId, messageCount: 0, isSpam: false });

    await bot.handleUpdate(
      makeTextUpdate(userId, "spam", customEmojiEntities(6))
    );

    expect(calledMethods()).toContain("copyMessage");
    expect(calledMethods()).toContain("deleteMessage");

    const notice = capturedCalls.find((c) => c.method === "sendMessage");
    expect(notice?.body.ephemeral_message_parameters?.receiver_user_id).toBe(
      userId
    );
    expect(notice?.body.text).toContain("Правила чата");

    const restrict = capturedCalls.find(
      (c) => c.method === "restrictChatMember"
    );
    expect(restrict?.body.user_id).toBe(userId);
    expect(restrict?.body.permissions.can_react_to_messages).toBe(false);
    expect(restrict?.body.permissions.can_send_messages).toBe(true);
    expect(restrict?.body.until_date).toBeGreaterThan(
      Math.floor(Date.now() / 1000)
    );
  });

  it("repeat within the strike window: back to the full block", async () => {
    const userId = 5002;
    const bot = buildBot({ userId, messageCount: 0, isSpam: false });

    await bot.handleUpdate(
      makeTextUpdate(userId, "spam", customEmojiEntities(6))
    );
    capturedCalls.length = 0;

    await bot.handleUpdate(
      makeTextUpdate(userId, "spam again", customEmojiEntities(6))
    );

    expect(calledMethods()).toContain("copyMessage");
    expect(calledMethods()).toContain("deleteMessage");

    const restrict = capturedCalls.find(
      (c) => c.method === "restrictChatMember"
    );
    expect(restrict?.body.user_id).toBe(userId);
    expect(restrict?.body.permissions.can_send_messages).toBe(false);
    expect(restrict?.body.until_date).toBeUndefined(); // blockUser is open-ended
  });

  it("lets a message with a few custom emojis through", async () => {
    const userId = 5003;
    const bot = buildBot({ userId, messageCount: 0, isSpam: false });

    await bot.handleUpdate(
      makeTextUpdate(userId, "ok", customEmojiEntities(5))
    );

    expect(calledMethods()).not.toContain("copyMessage");
    expect(calledMethods()).not.toContain("deleteMessage");
    expect(calledMethods()).not.toContain("restrictChatMember");
  });
});

describe("media filter", () => {
  it("deletes a photo from a user below the media threshold", async () => {
    const userId = 3001;
    const bot = buildBot({ userId, messageCount: 0, isSpam: false });

    await bot.handleUpdate(makePhotoUpdate(userId));

    expect(calledMethods()).toContain("deleteMessage");
    expect(calledMethods()).toContain("sendMessage");
    expect(calledMethods()).toContain("restrictChatMember");

    // The removal notice is ephemeral: only the user who posted the media sees it,
    // so the group is not spammed with a public warning.
    const notice = capturedCalls.find((c) => c.method === "sendMessage");
    expect(notice?.body.ephemeral_message_parameters?.receiver_user_id).toBe(
      userId
    );
  });

  it("allows a photo from a user who reached the media threshold", async () => {
    const userId = 3002;
    invalidate(CHAT_ID, userId);
    const bot = buildBot({ userId, messageCount: THRESHOLDS.media, isSpam: false });

    await bot.handleUpdate(makePhotoUpdate(userId));

    expect(calledMethods()).not.toContain("deleteMessage");
  });
});

describe("/promote", () => {
  const TARGET_ID = 4001;
  let overrideDoc: { messages: number } | null = null;

  function buildPromoteBot() {
    const stats = { findOne: vi.fn().mockResolvedValue({ messages: 2 }) };
    const overrides = {
      findOne: vi.fn(async () => overrideDoc),
      updateOne: vi.fn(async (_q: unknown, update: any) => {
        overrideDoc = { messages: update.$set.messages };
      }),
      deleteOne: vi.fn(async () => {
        overrideDoc = null;
      }),
    };
    const knownUsers = { findOne: vi.fn(async () => null), updateOne: vi.fn(async () => ({})) };
    initPermissions(
      { collection: () => stats } as unknown as Db,
      { collection: () => overrides } as unknown as Db
    );
    initPromote({ collection: () => knownUsers } as unknown as Db);

    const bot = new Telegraf(TOKEN);
    bot.botInfo = { id: 1, is_bot: true, first_name: "Bot", username: "bibotybot" } as any;
    const applyRankTag = vi.fn();
    bot.use((ctx, next) => {
      rememberUser(ctx.message?.from);
      return next();
    });
    setupPromote(bot, { myChannels: [], applyRankTag });
    const passedThrough = vi.fn();
    bot.use(passedThrough);
    return { bot, applyRankTag, passedThrough };
  }

  function commandUpdate(fromId: number, text: string, entities: any[]) {
    return {
      update_id: 10,
      message: {
        message_id: MSG_ID,
        date: Math.floor(Date.now() / 1000),
        chat: { id: CHAT_ID, type: "supergroup" },
        from: { id: fromId, is_bot: false, first_name: "Admin" },
        text,
        entities,
      },
    } as any;
  }

  function clickUpdate(fromId: number, data: string) {
    return {
      update_id: 11,
      callback_query: {
        id: "cb1",
        from: { id: fromId, is_bot: false, first_name: "X" },
        chat_instance: "1",
        data,
        message: {
          message_id: 998,
          date: 0,
          chat: { id: CHAT_ID, type: "supergroup" },
          text: "Уровень для @target",
        },
      },
    } as any;
  }

  beforeEach(() => {
    overrideDoc = null;
    invalidate(CHAT_ID, TARGET_ID);
  });

  it("shows rank buttons for an @username the bot has seen, and a click sets the rank", async () => {
    const { bot, applyRankTag } = buildPromoteBot();
    // The target posted before, so the bot knows @target's id.
    await bot.handleUpdate({
      update_id: 9,
      message: {
        message_id: 50,
        date: 0,
        chat: { id: CHAT_ID, type: "supergroup" },
        from: { id: TARGET_ID, is_bot: false, first_name: "T", username: "Target" },
        text: "hi",
      },
    } as any);
    capturedCalls.length = 0;

    await bot.handleUpdate(
      commandUpdate(ADMIN_ID, "/promote @target", [
        { type: "bot_command", offset: 0, length: 8 },
        { type: "mention", offset: 9, length: 7 },
      ])
    );

    const prompt = capturedCalls.find((c) => c.method === "sendMessage");
    const buttons = (prompt?.body.reply_markup as any).inline_keyboard.flat();
    expect(buttons.map((b: any) => b.callback_data)).toContain(`promote:${TARGET_ID}:MB`);
    expect(calledMethods()).toContain("deleteMessage"); // admin's command is cleaned up

    capturedCalls.length = 0;
    await bot.handleUpdate(clickUpdate(ADMIN_ID, `promote:${TARGET_ID}:MB`));

    expect(overrideDoc).toEqual({ messages: 50 });
    expect(applyRankTag).toHaveBeenCalledWith(CHAT_ID, TARGET_ID, "MB");
    const edit = capturedCalls.find((c) => c.method === "editMessageText");
    expect(edit?.body.text).toContain("MB");
  });

  it("ignores clicks from non-admins", async () => {
    const { bot, applyRankTag } = buildPromoteBot();

    await bot.handleUpdate(clickUpdate(5555, `promote:${TARGET_ID}:TB`));

    expect(overrideDoc).toBeNull();
    expect(applyRankTag).not.toHaveBeenCalled();
    const answer = capturedCalls.find((c) => c.method === "answerCallbackQuery");
    expect(answer?.body.show_alert).toBe(true);
  });

  it("lets /promote from a regular member fall through to the other filters", async () => {
    const { bot, passedThrough } = buildPromoteBot();

    await bot.handleUpdate(commandUpdate(5555, "/promote", []));

    expect(passedThrough).toHaveBeenCalled();
    expect(calledMethods()).not.toContain("sendMessage");
  });
});

describe("/unban", () => {
  const TARGET_ID = 4002;

  function buildUnbanBot(knownUserId: number) {
    const knownUsers = {
      findOne: vi.fn(async () => ({ user_id: knownUserId })),
      updateOne: vi.fn(async () => ({})),
    };
    initPromote({ collection: () => knownUsers } as unknown as Db);

    const bot = new Telegraf(TOKEN);
    bot.botInfo = { id: 1, is_bot: true, first_name: "Bot", username: "bibotybot" } as any;
    setupUnban(bot, { myChannels: [] });
    const passedThrough = vi.fn();
    bot.use(passedThrough);
    return { bot, passedThrough };
  }

  function unbanCommandUpdate(fromId: number, text: string, username?: string) {
    const entities: any[] = [{ type: "bot_command", offset: 0, length: 6 }];
    if (username) {
      entities.push({ type: "mention", offset: 7, length: username.length + 1 });
    }
    return {
      update_id: 20,
      message: {
        message_id: MSG_ID,
        date: Math.floor(Date.now() / 1000),
        chat: { id: CHAT_ID, type: "supergroup" },
        from: { id: fromId, is_bot: false, first_name: "Admin" },
        text,
        entities,
      },
    } as any;
  }

  it("restores the group's default permissions for a restricted member", async () => {
    const { bot } = buildUnbanBot(TARGET_ID);

    await bot.handleUpdate(unbanCommandUpdate(ADMIN_ID, "/unban @limited", "limited"));

    const restrict = capturedCalls.find((c) => c.method === "restrictChatMember");
    expect(restrict?.body.user_id).toBe(TARGET_ID);
    expect(restrict?.body.permissions).toEqual(GROUP_PERMISSIONS);
    expect(restrict?.body.use_independent_chat_permissions).toBe(true);
    expect(calledMethods()).not.toContain("unbanChatMember");

    const notice = capturedCalls.find((c) => c.method === "sendMessage");
    expect(notice?.body.text).toContain("@limited");
  });

  it("takes the target from the replied-to message", async () => {
    const { bot } = buildUnbanBot(0);

    await bot.handleUpdate({
      update_id: 21,
      message: {
        message_id: MSG_ID,
        date: Math.floor(Date.now() / 1000),
        chat: { id: CHAT_ID, type: "supergroup" },
        from: { id: ADMIN_ID, is_bot: false, first_name: "Admin" },
        text: "/unban",
        entities: [{ type: "bot_command", offset: 0, length: 6 }],
        reply_to_message: {
          message_id: 50,
          date: 0,
          chat: { id: CHAT_ID, type: "supergroup" },
          from: { id: TARGET_ID, is_bot: false, first_name: "T", username: "replied" },
          text: "hi",
        },
      },
    } as any);

    const restrict = capturedCalls.find((c) => c.method === "restrictChatMember");
    expect(restrict?.body.user_id).toBe(TARGET_ID);
  });

  it("unbans a kicked member instead of restricting", async () => {
    const { bot } = buildUnbanBot(KICKED_ID);

    await bot.handleUpdate(unbanCommandUpdate(ADMIN_ID, "/unban @kicked", "kicked"));

    const unban = capturedCalls.find((c) => c.method === "unbanChatMember");
    expect(unban?.body.user_id).toBe(KICKED_ID);
    expect(unban?.body.only_if_banned).toBe(true);
    expect(calledMethods()).not.toContain("restrictChatMember");
  });

  it("lets /unban from a regular member fall through to the other filters", async () => {
    const { bot, passedThrough } = buildUnbanBot(TARGET_ID);

    await bot.handleUpdate(unbanCommandUpdate(5555, "/unban"));

    expect(passedThrough).toHaveBeenCalled();
    expect(calledMethods()).not.toContain("restrictChatMember");
    expect(calledMethods()).not.toContain("sendMessage");
  });
});

// ── Join gate ─────────────────────────────────────────────────────────────────

describe("join gate", () => {
  const NEW_USER_ID = 6001;

  function buildJoinGateBot(
    messageCount: number,
    family: string[] = [],
    opts: {
      boosted?: boolean;
      freshJoinWindowMs?: number;
      restrictionTtlMs?: number;
      spam?: boolean | ((ctx: any) => boolean);
    } = {}
  ) {
    initPermissions(makeDbStub(messageCount));
    const bot = new Telegraf(TOKEN);
    bot.botInfo = { id: 1, is_bot: true, first_name: "Bot", username: "bibotybot" } as any;

    // Mirror of the level middleware from index.ts, which the gate reads.
    bot.use(async (ctx, next) => {
      const id = ctx.message?.from?.id;
      const chatId = ctx.chat?.id;
      if (id && chatId && ctx.message) {
        const level = await getLevel(chatId, id);
        ctx.state = { ...ctx.state, level, boosted: opts.boosted ?? false };
      }
      return next();
    });

    // Mirror of handleSpam from index.ts: removes the message and blocks the
    // sender, and reports back whether it did.
    const spamCheck = async (ctx) => {
      const spam =
        typeof opts.spam === "function" ? opts.spam(ctx) : Boolean(opts.spam);
      if (!spam) return false;
      await blockUser(ctx.telegram, ctx.chat.id, ctx.message.from.id).catch(
        () => {}
      );
      await deleteMessage(ctx, "Сообщение похожее на спам было удалено.");
      return true;
    };

    setupJoinGate(bot, {
      myChannels: [],
      family: () => family,
      spamCheck,
      freshJoinWindowMs: opts.freshJoinWindowMs,
      restrictionTtlMs: opts.restrictionTtlMs,
    });
    return bot;
  }

  function memberUpdate(userId: number, oldStatus: string, newStatus: string) {
    const user = {
      id: userId,
      is_bot: false,
      first_name: "New",
      username: `u${userId}`,
    };
    return {
      update_id: 30,
      chat_member: {
        chat: { id: CHAT_ID, type: "supergroup", title: "Test Chat" },
        from: { id: ADMIN_ID, is_bot: false, first_name: "Admin" },
        date: Math.floor(Date.now() / 1000),
        old_chat_member: { status: oldStatus, user },
        new_chat_member: { status: newStatus, user },
      },
    } as any;
  }

  function joinUpdate(userId: number) {
    return memberUpdate(userId, "left", "member");
  }

  function textUpdate(
    userId: number,
    messageId: number,
    from: Record<string, unknown> = {}
  ) {
    return {
      update_id: 31,
      message: {
        message_id: messageId,
        date: Math.floor(Date.now() / 1000),
        chat: { id: CHAT_ID, type: "supergroup", title: "Test Chat" },
        from: {
          id: userId,
          is_bot: false,
          first_name: "New",
          username: `u${userId}`,
          ...from,
        },
        text: "hello",
      },
    } as any;
  }

  // A "X joined the group" service message — the race-fallback join signal.
  function serviceJoinUpdate(userId: number) {
    return {
      update_id: 32,
      message: {
        message_id: 50,
        date: Math.floor(Date.now() / 1000),
        chat: { id: CHAT_ID, type: "supergroup", title: "Test Chat" },
        from: { id: ADMIN_ID, is_bot: false, first_name: "Admin" },
        new_chat_members: [{ id: userId, is_bot: false, first_name: "New" }],
      },
    } as any;
  }

  function joinGateClickUpdate(fromId: number, data: string) {
    return {
      update_id: 33,
      callback_query: {
        id: "cb2",
        from: { id: fromId, is_bot: false, first_name: "X" },
        chat_instance: "1",
        data,
        message: {
          message_id: 998,
          date: 0,
          chat: { id: CHAT_ID, type: "supergroup" },
          text: "Добро пожаловать!",
        },
      },
    } as any;
  }

  const captchaMessage = () =>
    capturedCalls.find(
      (c) => c.method === "sendMessage" && c.body.chat_id === CHAT_ID
    );

  it("a join alone restricts nobody and sends nothing", async () => {
    const bot = buildJoinGateBot(0);

    await bot.handleUpdate(joinUpdate(NEW_USER_ID));

    expect(calledMethods()).not.toContain("restrictChatMember");
    expect(calledMethods()).not.toContain("sendMessage");
    expect(calledMethods()).not.toContain("deleteMessage");
  });

  it("gates a fresh joiner's first message with an in-thread captcha", async () => {
    const userId = NEW_USER_ID + 1;
    const bot = buildJoinGateBot(0);

    await bot.handleUpdate(joinUpdate(userId));
    await bot.handleUpdate(textUpdate(userId, MSG_ID));

    // The held message is quarantined…
    const copy = capturedCalls.find((c) => c.method === "copyMessage");
    expect(copy?.body.chat_id).toBe("@ssv_purge");
    expect(copy?.body.message_id).toBe(MSG_ID);

    // …and the captcha is a reply to it, so it lands in the same thread.
    const captcha = captchaMessage();
    expect(captcha?.body.chat_id).toBe(CHAT_ID);
    expect(captcha?.body.reply_parameters?.message_id).toBe(MSG_ID);
    expect(captcha?.body.text).toContain("нажмите кнопку");
    expect(captcha?.body.text).toContain("Правила чата");
    const buttons = (captcha?.body.reply_markup as any).inline_keyboard.flat();
    expect(buttons.map((b: any) => b.callback_data)).toContain(
      `joingate:${CHAT_ID}:${userId}`
    );

    // The captcha is sent before the held message is deleted — reply_parameters
    // only resolve to a live message.
    expect(calledMethods().indexOf("sendMessage")).toBeLessThan(
      calledMethods().indexOf("deleteMessage")
    );

    // The member is restricted until the captcha passes or its expiry.
    const restrict = capturedCalls.find((c) => c.method === "restrictChatMember");
    expect(restrict?.body.user_id).toBe(userId);
    expect(restrict?.body.permissions.can_send_messages).toBe(false);
    expect(restrict?.body.until_date).toBeGreaterThan(
      Math.floor(Date.now() / 1000)
    );
  });

  it("a spam first message is removed as spam, with no captcha published", async () => {
    const userId = NEW_USER_ID + 14;
    const bot = buildJoinGateBot(0, [], { spam: true });

    await bot.handleUpdate(joinUpdate(userId));
    await bot.handleUpdate(textUpdate(userId, MSG_ID));

    // No join-gate button was published anywhere — the mod log block notice is
    // also a sendMessage with a keyboard, so match on the callback data.
    const gateButtons = capturedCalls
      .filter((c) => c.method === "sendMessage" && c.body.reply_markup)
      .flatMap((c) => (c.body.reply_markup as any).inline_keyboard.flat())
      .filter((b: any) => String(b.callback_data ?? "").startsWith("joingate:"));
    expect(gateButtons).toEqual([]);

    // …the message is quarantined and deleted, and the sender is blocked
    // outright rather than held behind a self-expiring captcha restriction.
    const copy = capturedCalls.find((c) => c.method === "copyMessage");
    expect(copy?.body.chat_id).toBe("@ssv_purge");
    expect(copy?.body.message_id).toBe(MSG_ID);
    expect(calledMethods()).toContain("deleteMessage");
    const restrict = capturedCalls.find((c) => c.method === "restrictChatMember");
    expect(restrict?.body.user_id).toBe(userId);
    expect(restrict?.body.permissions.can_send_messages).toBe(false);
    expect(restrict?.body.until_date).toBeUndefined();

    // The only thing the member sees is the ephemeral spam notice.
    const notice = capturedCalls.find(
      (c) =>
        c.method === "sendMessage" &&
        c.body.ephemeral_message_parameters?.receiver_user_id === userId
    );
    expect(notice?.body.text).toContain("спам");
  });

  it("holds a second message silently while the captcha is unanswered", async () => {
    const userId = NEW_USER_ID + 2;
    const bot = buildJoinGateBot(0);

    await bot.handleUpdate(joinUpdate(userId));
    await bot.handleUpdate(textUpdate(userId, MSG_ID));
    capturedCalls.length = 0;

    await bot.handleUpdate(textUpdate(userId, MSG_ID + 1));

    expect(calledMethods()).not.toContain("sendMessage");
    expect(calledMethods()).not.toContain("restrictChatMember");
    const copy = capturedCalls.find((c) => c.method === "copyMessage");
    expect(copy?.body.message_id).toBe(MSG_ID + 1);
    expect(calledMethods()).toContain("deleteMessage");
  });

  it("spam sent while the captcha is pending blocks the sender", async () => {
    const userId = NEW_USER_ID + 15;
    // The greeting is clean so the captcha goes up; the follow-up is spam.
    const bot = buildJoinGateBot(0, [], {
      spam: (ctx) => ctx.message.message_id !== MSG_ID,
    });

    await bot.handleUpdate(joinUpdate(userId));
    await bot.handleUpdate(textUpdate(userId, MSG_ID));
    expect(captchaMessage()?.body.reply_parameters?.message_id).toBe(MSG_ID);
    capturedCalls.length = 0;

    await bot.handleUpdate(textUpdate(userId, MSG_ID + 1));

    const copy = capturedCalls.find((c) => c.method === "copyMessage");
    expect(copy?.body.message_id).toBe(MSG_ID + 1);
    expect(calledMethods()).toContain("deleteMessage");

    // Blocked outright and told why, instead of a silent quarantine.
    const restrict = capturedCalls.find((c) => c.method === "restrictChatMember");
    expect(restrict?.body.user_id).toBe(userId);
    expect(restrict?.body.until_date).toBeUndefined();
    const notice = capturedCalls.find(
      (c) =>
        c.method === "sendMessage" &&
        c.body.ephemeral_message_parameters?.receiver_user_id === userId
    );
    expect(notice?.body.text).toContain("спам");

    // And still no second banner in the thread.
    const gateButtons = capturedCalls
      .filter((c) => c.method === "sendMessage" && c.body.reply_markup)
      .flatMap((c) => (c.body.reply_markup as any).inline_keyboard.flat())
      .filter((b: any) => String(b.callback_data ?? "").startsWith("joingate:"));
    expect(gateButtons).toEqual([]);

    // The already published captcha is useless once the sender is blocked.
    expect(capturedCalls).toContainEqual({
      method: "deleteMessage",
      body: { chat_id: CHAT_ID, message_id: 998 },
    });
  });

  it("passing the captcha restores permissions and lifts the gate", async () => {
    const userId = NEW_USER_ID + 3;
    const bot = buildJoinGateBot(0);

    await bot.handleUpdate(joinUpdate(userId));
    await bot.handleUpdate(textUpdate(userId, MSG_ID));
    capturedCalls.length = 0;

    await bot.handleUpdate(
      joinGateClickUpdate(userId, `joingate:${CHAT_ID}:${userId}`)
    );

    const restrict = capturedCalls.find((c) => c.method === "restrictChatMember");
    expect(restrict?.body.user_id).toBe(userId);
    expect(restrict?.body.permissions).toEqual(GROUP_PERMISSIONS);
    expect(restrict?.body.use_independent_chat_permissions).toBe(true);

    const edit = capturedCalls.find((c) => c.method === "editMessageText");
    expect(edit?.body.text).toContain("Проверка пройдена");
    const answer = capturedCalls.find(
      (c) => c.method === "answerCallbackQuery"
    );
    expect(answer?.body.text).toContain("Добро пожаловать");

    // Verified: the follow-up message is not re-gated.
    capturedCalls.length = 0;
    await bot.handleUpdate(textUpdate(userId, MSG_ID + 1));
    expect(calledMethods()).not.toContain("sendMessage");
    expect(calledMethods()).not.toContain("restrictChatMember");
    expect(calledMethods()).not.toContain("deleteMessage");
  });

  it("lets an established member skip the captcha", async () => {
    const userId = NEW_USER_ID + 4;
    const bot = buildJoinGateBot(ESTABLISHED_MESSAGE_COUNT);

    await bot.handleUpdate(joinUpdate(userId));
    await bot.handleUpdate(textUpdate(userId, MSG_ID));

    expect(calledMethods()).not.toContain("sendMessage");
    expect(calledMethods()).not.toContain("restrictChatMember");
    expect(calledMethods()).not.toContain("deleteMessage");
  });

  it("lets the family, bots, and boosted members skip the captcha", async () => {
    const userId = NEW_USER_ID + 5;
    const familyBot = buildJoinGateBot(0, ["family_guy"]);
    await familyBot.handleUpdate(joinUpdate(userId));
    await familyBot.handleUpdate(
      textUpdate(userId, MSG_ID, { username: "family_guy" })
    );

    const botId = NEW_USER_ID + 6;
    const bot = buildJoinGateBot(0);
    await bot.handleUpdate(joinUpdate(botId));
    await bot.handleUpdate(textUpdate(botId, MSG_ID, { is_bot: true }));

    const boostedId = NEW_USER_ID + 7;
    const boostedBot = buildJoinGateBot(0, [], { boosted: true });
    await boostedBot.handleUpdate(joinUpdate(boostedId));
    await boostedBot.handleUpdate(textUpdate(boostedId, MSG_ID));

    expect(calledMethods()).not.toContain("sendMessage");
    expect(calledMethods()).not.toContain("restrictChatMember");
    expect(calledMethods()).not.toContain("deleteMessage");
  });

  it("a new_chat_members service message arms the gate but is not gated itself", async () => {
    const userId = NEW_USER_ID + 8;
    const bot = buildJoinGateBot(0);

    await bot.handleUpdate(serviceJoinUpdate(userId));
    expect(calledMethods()).not.toContain("sendMessage");

    await bot.handleUpdate(textUpdate(userId, MSG_ID));
    expect(captchaMessage()?.body.reply_parameters?.message_id).toBe(MSG_ID);
  });

  it("rejects a non-target click from a non-admin", async () => {
    const userId = NEW_USER_ID + 9;
    const bot = buildJoinGateBot(0);

    await bot.handleUpdate(
      joinGateClickUpdate(5555, `joingate:${CHAT_ID}:${userId}`)
    );

    expect(calledMethods()).not.toContain("restrictChatMember");
    const answer = capturedCalls.find(
      (c) => c.method === "answerCallbackQuery"
    );
    expect(answer?.body.text).toContain("не для вас");
  });

  it("an admin can pass the captcha for someone else", async () => {
    const userId = NEW_USER_ID + 10;
    const bot = buildJoinGateBot(0);

    await bot.handleUpdate(
      joinGateClickUpdate(ADMIN_ID, `joingate:${CHAT_ID}:${userId}`)
    );

    expect(calledMethods()).toContain("restrictChatMember");
  });

  it("leaving while the captcha is pending removes the captcha message", async () => {
    const userId = NEW_USER_ID + 11;
    const bot = buildJoinGateBot(0);

    await bot.handleUpdate(joinUpdate(userId));
    await bot.handleUpdate(textUpdate(userId, MSG_ID));
    capturedCalls.length = 0;

    await bot.handleUpdate(memberUpdate(userId, "member", "left"));

    const del = capturedCalls.find((c) => c.method === "deleteMessage");
    expect(del?.body.message_id).toBe(998); // the captcha message
  });

  it("the fresh-join window expires and the member is no longer gated", async () => {
    const userId = NEW_USER_ID + 12;
    const bot = buildJoinGateBot(0, [], { freshJoinWindowMs: 50 });

    await bot.handleUpdate(joinUpdate(userId));
    await new Promise((resolve) => setTimeout(resolve, 100));
    await bot.handleUpdate(textUpdate(userId, MSG_ID));

    expect(calledMethods()).not.toContain("sendMessage");
    expect(calledMethods()).not.toContain("restrictChatMember");
  });

  it("a message from a long-time member is not gated", async () => {
    const bot = buildJoinGateBot(0);

    await bot.handleUpdate(textUpdate(NEW_USER_ID + 13, MSG_ID));

    expect(calledMethods()).not.toContain("sendMessage");
    expect(calledMethods()).not.toContain("restrictChatMember");
    expect(calledMethods()).not.toContain("deleteMessage");
  });
});

// ── Mod log ───────────────────────────────────────────────────────────────────

describe("mod log", () => {
  const TARGET_ID = 7001;

  function buildModLogBot() {
    const bot = new Telegraf(TOKEN);
    bot.botInfo = { id: 1, is_bot: true, first_name: "Bot", username: "bibotybot" } as any;
    setupModLog(bot, { myChannels: [] });
    return bot;
  }

  function modUnbanClickUpdate(fromId: number, data: string) {
    return {
      update_id: 40,
      callback_query: {
        id: "cb3",
        from: { id: fromId, is_bot: false, first_name: "X", username: `x${fromId}` },
        chat_instance: "1",
        data,
        message: {
          message_id: 998,
          date: 0,
          chat: { id: CHAT_ID, type: "supergroup" },
          text: "🚫 Блокировка",
        },
      },
    } as any;
  }

  it("notifies the mod chat with a one-click unban button", async () => {
    const bot = buildModLogBot();

    await notifyModAction(bot.telegram, {
      action: "block",
      target: { kind: "user", id: TARGET_ID, first_name: "T", username: "target" },
      chatId: CHAT_ID,
      chatTitle: "Test Chat",
      reason: "Ссылки за буст канала",
      quarantineMessageId: 999,
    });

    const notice = capturedCalls.find((c) => c.method === "sendMessage");
    expect(notice?.body.chat_id).toBe("@ssv_purge");
    expect(notice?.body.text).toContain("Блокировка");
    expect(notice?.body.text).toContain("@target");
    expect(notice?.body.text).toContain("https://t.me/ssv_purge/999");
    const buttons = (notice?.body.reply_markup as any).inline_keyboard.flat();
    expect(buttons[0].callback_data).toBe(`modunban:${CHAT_ID}:${TARGET_ID}`);
  });

  it("notifies without a button when the actor is a channel", async () => {
    const bot = buildModLogBot();

    await notifyModAction(bot.telegram, {
      action: "block",
      target: { kind: "channel", id: -100555, username: "spamchannel" },
      chatId: CHAT_ID,
      chatTitle: "Test Chat",
      reason: "Под каналом писать нельзя",
    });

    const notice = capturedCalls.find((c) => c.method === "sendMessage");
    expect(notice?.body.reply_markup).toBeUndefined();
  });

  it("an admin's click on the unban button restores default permissions", async () => {
    const bot = buildModLogBot();

    await bot.handleUpdate(
      modUnbanClickUpdate(ADMIN_ID, `modunban:${CHAT_ID}:${TARGET_ID}`)
    );

    const restrict = capturedCalls.find(
      (c) => c.method === "restrictChatMember"
    );
    expect(restrict?.body.user_id).toBe(TARGET_ID);
    expect(restrict?.body.permissions).toEqual(GROUP_PERMISSIONS);

    const edit = capturedCalls.find((c) => c.method === "editMessageText");
    expect(edit?.body.text).toContain("Ограничения снял @x777");
  });

  it("rejects clicks from non-admins", async () => {
    const bot = buildModLogBot();

    await bot.handleUpdate(
      modUnbanClickUpdate(5555, `modunban:${CHAT_ID}:${TARGET_ID}`)
    );

    expect(calledMethods()).not.toContain("restrictChatMember");
    const answer = capturedCalls.find(
      (c) => c.method === "answerCallbackQuery"
    );
    expect(answer?.body.show_alert).toBe(true);
  });
});

// ── Edited messages ───────────────────────────────────────────────────────────

describe("edited messages", () => {
  function buildEditGateBot(messageCount: number) {
    initPermissions(makeDbStub(messageCount));
    const bot = new Telegraf(TOKEN);

    // Mirrors index.ts: alias the edited message so the gates re-check it.
    bot.use((ctx, next) => {
      normalizeEditedMessage(ctx);
      return next();
    });
    bot.use(async (ctx, next) => {
      const id = ctx.message?.from?.id;
      const chatId = ctx.chat?.id;
      if (id && chatId && ctx.message) {
        ctx.state = {
          ...ctx.state,
          level: await getLevel(chatId, id),
          boosted: false,
        };
      }
      return next();
    });
    bot.on(message("text"), async (ctx, next) => {
      if (!hasLinks(ctx)) return next();
      if (ctx.state?.boosted || ctx.state?.level?.canLink) return next();
      await deleteMessage(ctx, "No links for you.");
    });

    return bot;
  }

  function makeEditedUpdate(userId: number, text: string, entities?: any[]) {
    return {
      update_id: 50,
      edited_message: {
        message_id: MSG_ID,
        date: Math.floor(Date.now() / 1000) - 60,
        edit_date: Math.floor(Date.now() / 1000),
        chat: { id: CHAT_ID, type: "supergroup" },
        from: { id: userId, is_bot: false, first_name: "Test" },
        text,
        entities,
      },
    } as any;
  }

  it("a link edited into an old message is deleted and the sender blocked", async () => {
    const userId = 8001;
    const bot = buildEditGateBot(0);

    await bot.handleUpdate(
      makeEditedUpdate(userId, "See https://example.com", [
        { type: "url", offset: 4, length: 19 },
      ])
    );

    expect(calledMethods()).toContain("copyMessage");
    expect(calledMethods()).toContain("deleteMessage");
    expect(calledMethods()).toContain("restrictChatMember");

    const copy = capturedCalls.find((c) => c.method === "copyMessage");
    expect(copy?.body.message_id).toBe(MSG_ID);
    const modLog = capturedCalls
      .filter((c) => c.method === "sendMessage")
      .find((c) => c.body.chat_id === "@ssv_purge");
    expect(modLog?.body.text).toContain("Блокировка");
  });

  it("archives and logs a removal in the private quarantine channel", async () => {
    const quarantineId = -1009876543210;
    vi.stubEnv("QUARANTINE_CHAT_ID", String(quarantineId));
    vi.stubEnv("MOD_CHAT_ID", undefined);

    try {
      const bot = buildEditGateBot(0);
      await bot.handleUpdate(
        makeEditedUpdate(8003, "See https://example.com", [
          { type: "url", offset: 4, length: 19 },
        ])
      );

      const copy = capturedCalls.find((call) => call.method === "copyMessage");
      expect(copy?.body).toMatchObject({ chat_id: quarantineId, message_id: MSG_ID });
      expect(calledMethods()).toContain("deleteMessage");
      const modLog = capturedCalls.find(
        (call) => call.method === "sendMessage" && call.body.chat_id === quarantineId
      );
      expect(modLog?.body.text).toContain("https://t.me/c/9876543210/999");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("an edit without links passes untouched", async () => {
    const userId = 8002;
    const bot = buildEditGateBot(0);

    await bot.handleUpdate(makeEditedUpdate(userId, "Just fixing a typo"));

    expect(calledMethods()).not.toContain("copyMessage");
    expect(calledMethods()).not.toContain("deleteMessage");
  });
});

// ── Thread rules ──────────────────────────────────────────────────────────────

describe("thread rules", () => {
  const MEMBER_ID = 9001;

  // The rules map is module state that outlives a test, so every test marks
  // its own thread.
  let threadSeq = 9100;
  const newThread = () => threadSeq++;

  async function buildThreadRuleBot(messageCount = 0) {
    initPermissions(makeDbStub(messageCount));

    const stored = new Map<string, Record<string, unknown>>();
    const threadRules = {
      find: vi.fn(() => ({ toArray: async () => [...stored.values()] })),
      updateOne: vi.fn(
        async (query: Record<string, unknown>, update: { $set: Record<string, unknown> }) => {
          stored.set(`${query.chat_id}:${query.thread_id}`, { ...query, ...update.$set });
        }
      ),
      deleteOne: vi.fn(async (query: Record<string, unknown>) => {
        stored.delete(`${query.chat_id}:${query.thread_id}`);
      }),
    };
    await initThreadRules({ collection: () => threadRules } as unknown as Db);

    const bot = new Telegraf(TOKEN);
    bot.botInfo = { id: 1, is_bot: true, first_name: "Bot", username: "bibotybot" } as any;

    // Mirrors index.ts: the level middleware, then the thread-rule commands,
    // then the gates that consult them.
    bot.use(async (ctx, next) => {
      const id = ctx.message?.from?.id;
      if (id && ctx.chat && ctx.message) {
        ctx.state = {
          ...ctx.state,
          level: await getLevel(ctx.chat.id, id),
          boosted: false,
        };
      }
      return next();
    });
    setupThreadRules(bot, { myChannels: [] });
    bot.on(message("text"), async (ctx, next) => {
      if (!hasLinks(ctx)) return next();
      if (ctx.state?.boosted || ctx.state?.level?.canLink) return next();
      if (threadAllows(ctx.chat.id, ctx.message.message_thread_id, "links")) {
        return next();
      }
      await deleteMessage(ctx, "No links for you.");
    });
    bot.on(message("photo"), async (ctx) => {
      if (ctx.state?.boosted || ctx.state?.level?.canMedia) return;
      if (threadAllows(ctx.chat.id, ctx.message.message_thread_id, "media")) return;
      await deleteMediaMessage(ctx);
    });

    const passedThrough = vi.fn();
    bot.use(passedThrough);
    return { bot, stored, passedThrough };
  }

  function threadUpdate(
    fromId: number,
    text: string,
    commandLength: number,
    threadId?: number
  ) {
    return {
      update_id: 60,
      message: {
        message_id: MSG_ID,
        date: Math.floor(Date.now() / 1000),
        chat: { id: CHAT_ID, type: "supergroup" },
        from: { id: fromId, is_bot: false, first_name: "Admin" },
        text,
        entities: [{ type: "bot_command", offset: 0, length: commandLength }],
        message_thread_id: threadId,
      },
    } as any;
  }

  function memberLinkUpdate(threadId: number) {
    return {
      update_id: 61,
      message: {
        message_id: MSG_ID + 1,
        date: Math.floor(Date.now() / 1000),
        chat: { id: CHAT_ID, type: "supergroup" },
        from: { id: MEMBER_ID, is_bot: false, first_name: "Member" },
        text: "See https://example.com",
        entities: [{ type: "url", offset: 4, length: 19 }],
        message_thread_id: threadId,
      },
    } as any;
  }

  function memberPhotoUpdate(threadId: number) {
    return {
      update_id: 62,
      message: {
        message_id: MSG_ID + 2,
        date: Math.floor(Date.now() / 1000),
        chat: { id: CHAT_ID, type: "supergroup" },
        from: { id: MEMBER_ID, is_bot: false, first_name: "Member" },
        photo: [{ file_id: "abc", file_unique_id: "abc", width: 100, height: 100 }],
        message_thread_id: threadId,
      },
    } as any;
  }

  it("an admin's /allow_links answers in the thread and lets links through there", async () => {
    const threadId = newThread();
    const { bot, stored } = await buildThreadRuleBot();

    await bot.handleUpdate(threadUpdate(ADMIN_ID, "/allow_links", 12, threadId));

    const confirmation = capturedCalls.find((c) => c.method === "sendMessage");
    expect(confirmation?.body.message_thread_id).toBe(threadId);
    expect(confirmation?.body.text).toContain("можно постить ссылки");
    expect(stored.get(`${CHAT_ID}:${threadId}`)).toMatchObject({
      allow_links: true,
      allow_media: false,
    });
    capturedCalls.length = 0;

    await bot.handleUpdate(memberLinkUpdate(threadId));
    expect(calledMethods()).not.toContain("copyMessage");
    expect(calledMethods()).not.toContain("deleteMessage");
  });

  it("leaves the gates on in every other thread", async () => {
    const threadId = newThread();
    const otherThreadId = newThread();
    const { bot } = await buildThreadRuleBot();

    await bot.handleUpdate(threadUpdate(ADMIN_ID, "/allow_links", 12, threadId));
    capturedCalls.length = 0;

    await bot.handleUpdate(memberLinkUpdate(otherThreadId));

    expect(calledMethods()).toContain("copyMessage");
    expect(calledMethods()).toContain("deleteMessage");
  });

  it("/allow_media lets a photo through, links stay gated", async () => {
    const threadId = newThread();
    const { bot } = await buildThreadRuleBot();

    await bot.handleUpdate(threadUpdate(ADMIN_ID, "/allow_media", 12, threadId));
    capturedCalls.length = 0;

    await bot.handleUpdate(memberPhotoUpdate(threadId));
    expect(calledMethods()).not.toContain("deleteMessage");

    capturedCalls.length = 0;
    await bot.handleUpdate(memberLinkUpdate(threadId));
    expect(calledMethods()).toContain("deleteMessage");
  });

  it("/disallow_links puts the gate back", async () => {
    const threadId = newThread();
    const { bot, stored } = await buildThreadRuleBot();

    await bot.handleUpdate(threadUpdate(ADMIN_ID, "/allow_links", 12, threadId));
    await bot.handleUpdate(threadUpdate(ADMIN_ID, "/disallow_links", 15, threadId));
    expect(stored.has(`${CHAT_ID}:${threadId}`)).toBe(false);
    capturedCalls.length = 0;

    await bot.handleUpdate(memberLinkUpdate(threadId));
    expect(calledMethods()).toContain("deleteMessage");
  });

  it("explains that the command belongs in a comment thread", async () => {
    const { bot, stored } = await buildThreadRuleBot();

    await bot.handleUpdate(threadUpdate(ADMIN_ID, "/allow_links", 12));

    const hint = capturedCalls.find((c) => c.method === "sendMessage");
    expect(hint?.body.text).toBe(NO_THREAD_HINT);
    expect(stored.size).toBe(0);
  });

  it("lets the command from a regular member fall through to the other filters", async () => {
    const threadId = newThread();
    const { bot, passedThrough } = await buildThreadRuleBot();

    await bot.handleUpdate(threadUpdate(5555, "/allow_links", 12, threadId));

    expect(passedThrough).toHaveBeenCalled();
    expect(threadAllows(CHAT_ID, threadId, "links")).toBe(false);
  });
});

// ── Help ──────────────────────────────────────────────────────────────────────

describe("help", () => {
  const MEMBER_ID = 9501;

  function buildHelpBot() {
    const bot = new Telegraf(TOKEN);
    bot.botInfo = { id: 1, is_bot: true, first_name: "Bot", username: "bibotybot" } as any;
    // Mirrors index.ts: edits are aliased into update.message up front.
    bot.use((ctx, next) => {
      normalizeEditedMessage(ctx);
      return next();
    });
    setupHelp(bot);
    const passedThrough = vi.fn();
    bot.use(passedThrough);
    return { bot, passedThrough };
  }

  // Telegraf's command middleware only matches when Telegram marked the text
  // with a bot_command entity at offset 0.
  function commandUpdate(
    fromId: number,
    text: string,
    extra: Record<string, unknown> = {}
  ) {
    return {
      update_id: 70,
      message: {
        message_id: MSG_ID,
        date: Math.floor(Date.now() / 1000),
        chat: { id: CHAT_ID, type: "supergroup", title: "Test Chat" },
        from: { id: fromId, is_bot: false, first_name: "Member" },
        text,
        entities: [{ type: "bot_command", offset: 0, length: text.length }],
        ...extra,
      },
    } as any;
  }

  function privateUpdate(fromId: number, text: string) {
    return {
      update_id: 71,
      message: {
        message_id: MSG_ID,
        date: Math.floor(Date.now() / 1000),
        chat: { id: fromId, type: "private" },
        from: { id: fromId, is_bot: false, first_name: "Member" },
        text,
        entities: text.startsWith("/")
          ? [{ type: "bot_command", offset: 0, length: text.length }]
          : undefined,
      },
    } as any;
  }

  function plainUpdate(fromId: number, text: string) {
    return {
      update_id: 72,
      message: {
        message_id: MSG_ID,
        date: Math.floor(Date.now() / 1000),
        chat: { id: CHAT_ID, type: "supergroup", title: "Test Chat" },
        from: { id: fromId, is_bot: false, first_name: "Member" },
        text,
      },
    } as any;
  }

  it("/rules answers in the thread the command came from and drops the command", async () => {
    const { bot } = buildHelpBot();

    await bot.handleUpdate(
      commandUpdate(MEMBER_ID, "/rules", { message_thread_id: 4242 })
    );

    const reply = capturedCalls.find((c) => c.method === "sendMessage");
    expect(reply?.body.chat_id).toBe(CHAT_ID);
    expect(reply?.body.message_thread_id).toBe(4242);
    expect(reply?.body.text).toContain("Правила чата «Test Chat»");
    expect(reply?.body.text).toContain(`после ${THRESHOLDS.link} сообщений`);
    expect(reply?.body.text).toContain("@ssv_purge");

    const del = capturedCalls.find((c) => c.method === "deleteMessage");
    expect(del?.body.message_id).toBe(MSG_ID);
  });

  it("/help lists the member-facing commands", async () => {
    const { bot } = buildHelpBot();

    await bot.handleUpdate(commandUpdate(MEMBER_ID + 1, "/help"));

    const reply = capturedCalls.find((c) => c.method === "sendMessage");
    expect(reply?.body.text).toContain("/rules");
    expect(reply?.body.text).toContain("/stat");
    expect(reply?.body.text).toContain("Я не бот");
  });

  it("a private message gets the help text instead of a JSON dump", async () => {
    const { bot } = buildHelpBot();

    await bot.handleUpdate(privateUpdate(MEMBER_ID + 2, "привет, ты кто?"));

    const reply = capturedCalls.find((c) => c.method === "sendMessage");
    expect(reply?.body.text).not.toContain("Debug info");
    expect(reply?.body.text).toContain("Команды:");
    expect(calledMethods()).not.toContain("deleteMessage");
  });

  it("/rules in a private chat answers without a chat title", async () => {
    const { bot } = buildHelpBot();

    await bot.handleUpdate(privateUpdate(MEMBER_ID + 3, "/rules"));

    const reply = capturedCalls.find((c) => c.method === "sendMessage");
    expect(reply?.body.text).toContain("Правила чата:");
    expect(reply?.body.text).not.toContain("«");
  });

  it("does not answer an edited private message", async () => {
    const { bot, passedThrough } = buildHelpBot();

    await bot.handleUpdate({
      update_id: 73,
      edited_message: {
        message_id: MSG_ID,
        date: Math.floor(Date.now() / 1000) - 60,
        edit_date: Math.floor(Date.now() / 1000),
        chat: { id: MEMBER_ID + 5, type: "private" },
        from: { id: MEMBER_ID + 5, is_bot: false, first_name: "Member" },
        text: "fixed a typo",
      },
    } as any);

    expect(passedThrough).toHaveBeenCalled();
    expect(calledMethods()).not.toContain("sendMessage");
  });

  it("does not answer a callback from a private chat", async () => {
    const { bot, passedThrough } = buildHelpBot();

    await bot.handleUpdate({
      update_id: 74,
      callback_query: {
        id: "cb9",
        from: { id: MEMBER_ID + 6, is_bot: false, first_name: "Member" },
        chat_instance: "1",
        data: "whatever",
        message: {
          message_id: MSG_ID,
          date: 0,
          chat: { id: MEMBER_ID + 6, type: "private" },
          text: "old",
        },
      },
    } as any);

    expect(passedThrough).toHaveBeenCalled();
    expect(calledMethods()).not.toContain("sendMessage");
  });

  it("lets a regular group message through to the other filters", async () => {
    const { bot, passedThrough } = buildHelpBot();

    await bot.handleUpdate(plainUpdate(MEMBER_ID + 4, "hello"));

    expect(passedThrough).toHaveBeenCalled();
    expect(calledMethods()).not.toContain("sendMessage");
    expect(calledMethods()).not.toContain("deleteMessage");
  });
});

// ── Unlock notices ────────────────────────────────────────────────────────────

describe("unlock notices", () => {
  const MEMBER_ID = 9601;

  // The announced set is module state that outlives a test, so every test uses
  // its own member id.
  function buildUnlocksBot(messageCount: number, db: Db) {
    initPermissions(makeDbStub(messageCount));
    initUnlocks(db);

    const bot = new Telegraf(TOKEN);
    bot.botInfo = { id: 1, is_bot: true, first_name: "Bot", username: "bibotybot" } as any;

    // Mirrors index.ts: the level middleware fills ctx.state.level, the unlock
    // notice reads it.
    bot.use(async (ctx, next) => {
      const id = ctx.message?.from?.id;
      if (id && ctx.chat && ctx.message) {
        ctx.state = {
          ...ctx.state,
          level: await getLevel(ctx.chat.id, id),
          boosted: false,
        };
      }
      return next();
    });
    setupUnlocks(bot);
    return bot;
  }

  function makeUnlocksDb(existing?: string[]) {
    const collection = {
      findOne: vi
        .fn()
        .mockResolvedValue(existing ? { unlocked: existing } : null),
      updateOne: vi.fn().mockResolvedValue({}),
    };
    return {
      db: { collection: () => collection } as unknown as Db,
      collection,
    };
  }

  function textFrom(userId: number) {
    return {
      update_id: 80,
      message: {
        message_id: MSG_ID,
        date: Math.floor(Date.now() / 1000),
        chat: { id: CHAT_ID, type: "supergroup", title: "Test Chat" },
        from: { id: userId, is_bot: false, first_name: "Member" },
        text: "hello",
      },
    } as any;
  }

  it("tells a member privately what their messages unlocked", async () => {
    const { db, collection } = makeUnlocksDb();
    const bot = buildUnlocksBot(THRESHOLDS.link, db);

    await bot.handleUpdate(textFrom(MEMBER_ID));

    const notice = capturedCalls.find((c) => c.method === "sendMessage");
    expect(notice?.body.chat_id).toBe(CHAT_ID);
    expect(
      notice?.body.ephemeral_message_parameters?.receiver_user_id
    ).toBe(MEMBER_ID);
    expect(notice?.body.text).toContain("ссылки");
    expect(notice?.body.text).toContain("реакции");
    expect(notice?.body.text).not.toContain("фото и видео");
    expect(notice?.body.text).toContain("/rules");
    expect(collection.updateOne).toHaveBeenCalled();
  });

  it("says nothing to a member below every threshold", async () => {
    const { db, collection } = makeUnlocksDb();
    const bot = buildUnlocksBot(0, db);

    await bot.handleUpdate(textFrom(MEMBER_ID + 1));

    expect(calledMethods()).not.toContain("sendMessage");
    expect(collection.findOne).not.toHaveBeenCalled();
  });

  it("does not repeat an unlock it already announced before a restart", async () => {
    const { db } = makeUnlocksDb(["react", "link"]);
    const bot = buildUnlocksBot(THRESHOLDS.link, db);

    await bot.handleUpdate(textFrom(MEMBER_ID + 2));

    expect(calledMethods()).not.toContain("sendMessage");
  });

  it("announces a later threshold once, and only once", async () => {
    const { db } = makeUnlocksDb(["react", "link"]);
    const bot = buildUnlocksBot(THRESHOLDS.media, db);

    await bot.handleUpdate(textFrom(MEMBER_ID + 3));
    await bot.handleUpdate(textFrom(MEMBER_ID + 3));

    const notices = capturedCalls.filter((c) => c.method === "sendMessage");
    expect(notices).toHaveLength(1);
    expect(notices[0].body.text).toContain("фото и видео");
  });
});

describe("channel boost", () => {
  const CHANNEL_ID = -1009876543210;
  const BOOSTER_ID = 10001;
  const channel = { id: CHANNEL_ID, type: "channel", title: "Test Channel" };
  const boostDate = Math.floor(Date.now() / 1000);
  const source = {
    source: "premium",
    user: { id: BOOSTER_ID, is_bot: false, first_name: "Booster" },
  };
  const boost = { boost_id: "one", add_date: boostDate, expiration_date: boostDate + 30, source };

  function buildBoostBot() {
    let activeBoosts: (typeof boost)[] = [];
    server.use(
      http.post(`https://api.telegram.org/bot${TOKEN}/getChat`, async ({ request }) => {
        const { chat_id } = await request.json() as { chat_id: number };
        const chat = chat_id === CHANNEL_ID
          ? { ...channel, linked_chat_id: CHAT_ID }
          : { id: CHAT_ID, type: "supergroup", title: "Test Chat", linked_chat_id: CHANNEL_ID };
        return HttpResponse.json({ ok: true, result: chat });
      }),
      http.post(`https://api.telegram.org/bot${TOKEN}/getUserChatBoosts`, async ({ request }) => {
        const { chat_id, user_id } = await request.json() as { chat_id: number; user_id: number };
        expect(chat_id).toBe(CHANNEL_ID);
        expect(user_id).toBe(BOOSTER_ID);
        return HttpResponse.json({ ok: true, result: { boosts: activeBoosts } });
      })
    );

    const bot = new Telegraf(TOKEN);
    bot.botInfo = { id: 1, is_bot: true, first_name: "Bot", username: "bibotybot" } as any;
    const updateRank = vi.fn().mockResolvedValue(undefined);
    const hasBoost = setupBoosts(bot, updateRank);
    return {
      bot,
      updateRank,
      hasBoost: () => hasBoost(CHAT_ID, BOOSTER_ID),
      setBoosts: (boosts: (typeof boost)[]) => { activeBoosts = boosts; },
    };
  }

  it("uses the group's linked channel and stops granting access when the boost expires", async () => {
    const { hasBoost, setBoosts } = buildBoostBot();
    const now = vi.spyOn(Date, "now").mockReturnValue(boostDate * 1000);
    try {
      setBoosts([boost]);
      expect(await hasBoost()).toBe(true);
      now.mockReturnValue(boost.expiration_date * 1000);
      expect(await hasBoost()).toBe(false);
    } finally {
      now.mockRestore();
    }
  });

  it("refreshes the linked group's rank on boost updates, including partial removals", async () => {
    const { bot, hasBoost, setBoosts, updateRank } = buildBoostBot();
    expect(await hasBoost()).toBe(false);

    const otherBoost = { ...boost, boost_id: "two" };
    setBoosts([boost, otherBoost]);
    await bot.handleUpdate({ update_id: 1, chat_boost: { chat: channel, boost } } as any);
    expect(updateRank).toHaveBeenLastCalledWith(CHAT_ID, BOOSTER_ID, true);
    expect(await hasBoost()).toBe(true);

    const removed = (boost_id: string, update_id: number) => ({
      update_id,
      removed_chat_boost: { chat: channel, source, boost_id, remove_date: boostDate },
    } as any);
    setBoosts([otherBoost]);
    await bot.handleUpdate(removed(boost.boost_id, 2));
    expect(updateRank).toHaveBeenLastCalledWith(CHAT_ID, BOOSTER_ID, true);

    setBoosts([]);
    await bot.handleUpdate(removed(otherBoost.boost_id, 3));
    expect(updateRank).toHaveBeenLastCalledWith(CHAT_ID, BOOSTER_ID, false);
    expect(await hasBoost()).toBe(false);
  });
});

// ── Reaction gate ─────────────────────────────────────────────────────────────

describe("reaction gate", () => {
  const REACT_USER = 11000;
  const thumbsUp = [{ type: "emoji", emoji: "👍" }];
  const clown = [{ type: "emoji", emoji: "🤡" }];

  type Activity = { _id: string; date: Date; chat_id?: number; user_id?: number; message_id?: number };
  type ActivityFilter = Partial<Omit<Activity, "date">> & { date?: { $gte?: Date; $lte?: Date } };

  function makeHistoryDb(): Db {
    const documents = new Map<string, Activity>();
    function find(filter: ActivityFilter) {
      const { date, ...exact } = filter;
      return [...documents.values()].filter((doc) =>
        Object.entries(exact).every(([key, value]) => doc[key as keyof Activity] === value)
        && (!date?.$gte || doc.date >= date.$gte)
        && (!date?.$lte || doc.date <= date.$lte)
      );
    }

    return {
      collection: () => ({
        createIndexes: async () => [],
        find: (filter: ActivityFilter) => ({ toArray: async () => find(filter) }),
        findOne: async (filter: ActivityFilter) => find(filter)[0] ?? null,
        updateOne: async (
          { _id }: { _id: string },
          update: { $max: { date: Date }; $setOnInsert?: Partial<Activity> }
        ) => {
          const current = documents.get(_id);
          const date = update.$max.date;
          if (!current) documents.set(_id, { ...update.$setOnInsert, _id, date });
          else if (current.date < date) current.date = date;
        },
        deleteOne: async (filter: ActivityFilter) => {
          const doc = find(filter)[0];
          if (doc) documents.delete(doc._id);
        },
      }),
    } as unknown as Db;
  }

  async function buildReactionBot(messageCount: number, family: string[] = [], db = makeHistoryDb()) {
    initPermissions(makeDbStub(messageCount));
    const bot = new Telegraf(TOKEN);
    bot.botInfo = {
      id: 1,
      is_bot: true,
      first_name: "Bot",
      username: "bibotybot",
    } as any;
    setupReactionGate(bot, { family: () => family, history: await initReactionHistory(db) });
    return bot;
  }

  function reactionUpdate(
    userId: number,
    messageId: number,
    newReaction: { type: string; emoji?: string }[],
    opts: {
      old?: { type: string; emoji?: string }[];
      username?: string;
      chatId?: number;
      date?: number;
    } = {}
  ) {
    return {
      update_id: 60,
      message_reaction: {
        chat: { id: opts.chatId ?? CHAT_ID, type: "supergroup", title: "Test Chat" },
        date: opts.date ?? Math.floor(Date.now() / 1000),
        message_id: messageId,
        user: {
          id: userId,
          is_bot: false,
          first_name: "React",
          username: opts.username,
        },
        old_reaction: opts.old ?? [],
        new_reaction: newReaction,
      },
    } as any;
  }

  function memberUpdate(userId: number, date: number, status: "left" | "kicked" = "kicked") {
    const user = { id: userId, is_bot: false, first_name: "React" };
    return {
      update_id: 61,
      chat_member: {
        chat: { id: CHAT_ID, type: "supergroup", title: "Test Chat" },
        date,
        from: { id: ADMIN_ID, is_bot: false, first_name: "Admin" },
        old_chat_member: { user, status: "member" },
        new_chat_member: { user, status, until_date: 0 },
      },
    } as any;
  }

  it("removes an early reaction and explains the rule privately, with no mute", async () => {
    const userId = REACT_USER + 1;
    const bot = await buildReactionBot(0);

    await bot.handleUpdate(reactionUpdate(userId, MSG_ID, thumbsUp));

    const removed = capturedCalls.find(
      (c) => c.method === "deleteMessageReaction"
    );
    expect(removed?.body.message_id).toBe(MSG_ID);
    expect(removed?.body.user_id).toBe(userId);

    const notice = capturedCalls.find(
      (c) => c.method === "sendMessage" && c.body.ephemeral_message_parameters
    );
    expect(notice?.body.ephemeral_message_parameters).toEqual({
      receiver_user_id: userId,
    });
    expect(notice?.body.text).toContain("после первого текстового сообщения");
    expect(notice?.body.text).toContain("/rules");

    // Nobody is muted and nothing reaches the mod log — there is nothing to lift.
    expect(calledMethods()).not.toContain("restrictChatMember");
  });

  it("keeps removing early reactions but repeats the notice at most once an hour", async () => {
    const userId = REACT_USER + 2;
    const bot = await buildReactionBot(0);

    await bot.handleUpdate(reactionUpdate(userId, MSG_ID, thumbsUp));
    capturedCalls.length = 0;

    await bot.handleUpdate(reactionUpdate(userId, MSG_ID + 1, thumbsUp));

    expect(calledMethods()).toContain("deleteMessageReaction");
    expect(calledMethods()).not.toContain("sendMessage");
    expect(calledMethods()).not.toContain("restrictChatMember");
  });

  it("tries the notice again when the first delivery fails", async () => {
    const userId = REACT_USER + 7;
    const bot = await buildReactionBot(0);

    server.use(
      http.post(`https://api.telegram.org/bot${TOKEN}/sendMessage`, () =>
        HttpResponse.json({
          ok: false,
          error_code: 400,
          description: "Bad Request: message failed",
        })
      )
    );
    await bot.handleUpdate(reactionUpdate(userId, MSG_ID, thumbsUp));
    server.resetHandlers();
    capturedCalls.length = 0;

    await bot.handleUpdate(reactionUpdate(userId, MSG_ID + 1, thumbsUp));

    const notice = capturedCalls.find(
      (c) => c.method === "sendMessage" && c.body.ephemeral_message_parameters
    );
    expect(notice?.body.ephemeral_message_parameters).toEqual({
      receiver_user_id: userId,
    });
  });

  it("allows a reaction after one text message", async () => {
    const userId = REACT_USER + 3;
    const bot = await buildReactionBot(1);

    await bot.handleUpdate(reactionUpdate(userId, MSG_ID, thumbsUp));

    expect(capturedCalls).toEqual([]);
  });

  it("ignores a reaction the member already had", async () => {
    const userId = REACT_USER + 4;
    const bot = await buildReactionBot(0);

    await bot.handleUpdate(
      reactionUpdate(userId, MSG_ID, thumbsUp, { old: thumbsUp })
    );

    expect(capturedCalls).toEqual([]);
  });

  it("ignores the family", async () => {
    const userId = REACT_USER + 5;
    const bot = await buildReactionBot(0, ["family_guy"]);

    await bot.handleUpdate(
      reactionUpdate(userId, MSG_ID, thumbsUp, { username: "family_guy" })
    );

    expect(capturedCalls).toEqual([]);
  });

  it("still mutes for the clown trap, even for a member who may react", async () => {
    const userId = REACT_USER + 6;
    const bot = await buildReactionBot(THRESHOLDS.react);

    await bot.handleUpdate(reactionUpdate(userId, MSG_ID, clown));

    const mute = capturedCalls.find((c) => c.method === "restrictChatMember");
    expect(mute?.body.user_id).toBe(userId);
    expect(mute?.body.permissions.can_send_messages).toBe(false);
    expect(mute?.body.until_date).toBeGreaterThan(
      Math.floor(Date.now() / 1000)
    );
    expect(calledMethods()).not.toContain("deleteMessageReaction");
  });

  it("removes the banned member's recent reactions in the affected chat after a restart", async () => {
    const userId = REACT_USER + 8;
    const date = Math.floor(Date.now() / 1000);
    const db = makeHistoryDb();
    const bot = await buildReactionBot(1, [], db);

    await bot.handleUpdate(reactionUpdate(userId, MSG_ID, thumbsUp, { date: date - 3601 }));
    await bot.handleUpdate(reactionUpdate(userId, MSG_ID + 1, thumbsUp, { date: date - 3600 }));
    await bot.handleUpdate(reactionUpdate(userId, MSG_ID + 2, thumbsUp, {
      old: [{ type: "emoji", emoji: "🔥" }],
      date: date - 1,
    }));
    await bot.handleUpdate(reactionUpdate(userId, MSG_ID + 3, thumbsUp, {
      chatId: CHAT_ID - 1,
      date: date - 1,
    }));
    await bot.handleUpdate(reactionUpdate(userId + 1, MSG_ID + 4, thumbsUp, { date: date - 1 }));
    await bot.handleUpdate(reactionUpdate(userId, MSG_ID + 5, thumbsUp, { date: date - 2 }));
    await bot.handleUpdate(reactionUpdate(userId, MSG_ID + 5, [], { old: thumbsUp, date: date - 1 }));

    const restarted = await buildReactionBot(1, [], db);
    await restarted.handleUpdate(memberUpdate(userId, date, "left"));
    expect(capturedCalls).toEqual([]);
    await restarted.handleUpdate(memberUpdate(userId, date));

    expect(capturedCalls).toEqual([MSG_ID + 1, MSG_ID + 2].map((message_id) => ({
      method: "deleteMessageReaction",
      body: { chat_id: CHAT_ID, user_id: userId, message_id },
    })));
  });

  it("also removes a pre-ban reaction when its update arrives after the ban", async () => {
    const userId = REACT_USER + 10;
    const date = Math.floor(Date.now() / 1000);
    const bot = await buildReactionBot(1);

    await bot.handleUpdate(memberUpdate(userId, date));
    await bot.handleUpdate(reactionUpdate(userId, MSG_ID, thumbsUp, { date: date - 1 }));
    await bot.handleUpdate(reactionUpdate(userId, MSG_ID + 1, thumbsUp, { date: date + 1 }));
    await bot.handleUpdate(reactionUpdate(userId, MSG_ID + 1, thumbsUp, { date: date - 1 }));

    expect(capturedCalls).toEqual([{
      method: "deleteMessageReaction",
      body: { chat_id: CHAT_ID, user_id: userId, message_id: MSG_ID },
    }]);
  });
});
