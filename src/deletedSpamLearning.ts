import { Long, type Db } from "mongodb";
import { telegramAdminDeletions } from "./adminDeletions.ts";
import { classifyDeletedSpam } from "./openaiClassifier.ts";
import { githubSpamPublisher } from "./spamExamplePr.ts";
import { prepareSpamExample, type loadSpamExamples, type SpamContent, type SpamExample } from "./spamExamples.ts";

type SpamExamples = Awaited<ReturnType<typeof loadSpamExamples>>;
const pollInterval = 30_000;

export async function reviewDeletedPosts({ events, examples, classify, publish, checkpoint }: {
  events: { id: string; content: SpamContent | null }[];
  examples: Pick<SpamExamples, "has">;
  classify: (content: SpamContent, example: string) => Promise<boolean>;
  publish: (example: SpamExample) => Promise<void>;
  checkpoint: (id: string) => Promise<void>;
}) {
  for (const { id, content } of events) {
    if (content) {
      const example = prepareSpamExample(content);
      if (example.text && !examples.has(example.id) && await classify(content, example.text)) await publish(example);
    }
    await checkpoint(id);
  }
}

export function spamLearningChats(setting = "") {
  return [...new Set(setting.split(",").map((chat) => chat.trim().toLowerCase()).filter(Boolean))];
}

export function startDeletedSpamLearning(db: Db, examples: SpamExamples, chats: string[]) {
  const env = process.env;
  if (!chats.length) return;

  const apiId = Number(env.TELEGRAM_API_ID);
  const apiHash = env.TELEGRAM_API_HASH;
  const session = env.TELEGRAM_ADMIN_SESSION;
  if (!Number.isSafeInteger(apiId) || apiId <= 0 || !apiHash || !session || !env.OPENAI_API_KEY) {
    throw new Error("Spam learning requires TELEGRAM_API_ID, TELEGRAM_API_HASH, TELEGRAM_ADMIN_SESSION and OPENAI_API_KEY");
  }
  if (!env.SPAM_GITHUB_TOKEN && !env.SPAM_EXAMPLES_DIR) {
    throw new Error("Spam learning requires SPAM_GITHUB_TOKEN or SPAM_EXAMPLES_DIR");
  }

  const publish = env.SPAM_GITHUB_TOKEN
    ? githubSpamPublisher({
      token: env.SPAM_GITHUB_TOKEN,
      repository: env.SPAM_GITHUB_REPO || "seniorsoftwarevlogger/bibotybot",
      base: env.SPAM_GITHUB_BASE || "master",
    })
    : examples.save;
  // MongoDB keeps only the last event ID for each chat. Message content is
  // fetched from Telegram's recent actions. Only approved examples are saved.
  const checkpoints = db.collection<{ _id: string; eventId: Long }>("spam_deletion_checkpoints");
  const telegram = telegramAdminDeletions({ apiId, apiHash, session });
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  async function poll() {
    try {
      await telegram.connect();
      for (const chat of chats) {
        if (stopped) break;
        try {
          const chatId = await telegram.chatId(chat);
          const saved = await checkpoints.findOne({ _id: chatId });
          if (!saved) {
            const latest = await telegram.latest(chat);
            await checkpoints.updateOne(
              { _id: chatId }, { $setOnInsert: { eventId: Long.fromString(latest) } }, { upsert: true }
            );
            continue;
          }
          await reviewDeletedPosts({
            events: await telegram.since(chat, saved.eventId.toString()),
            examples,
            classify: classifyDeletedSpam,
            publish,
            async checkpoint(id) {
              await checkpoints.updateOne({ _id: chatId }, { $max: { eventId: Long.fromString(id) } });
            },
          });
        } catch (error) {
          console.error(`Spam learning poll failed for ${chat}:`, error instanceof Error ? error.message : "unknown error");
        }
      }
    } catch (error) {
      console.error("Spam learning could not connect to Telegram:", error instanceof Error ? error.message : "unknown error");
    } finally {
      if (!stopped) timer = setTimeout(poll, pollInterval);
    }
  }

  void poll();
  return () => {
    stopped = true;
    clearTimeout(timer);
    return telegram.stop();
  };
}
