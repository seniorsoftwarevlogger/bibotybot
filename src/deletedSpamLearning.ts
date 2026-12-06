import { Long, type Db } from "mongodb";
import { telegramAdminDeletions } from "./adminDeletions.ts";
import { classifyDeletedSpam } from "./openaiClassifier.ts";
import { githubSpamPublisher } from "./spamFingerprintPr.ts";
import { spamFingerprint, type loadSpamFingerprints, type SpamContent } from "./spamFingerprints.ts";

type Fingerprints = Awaited<ReturnType<typeof loadSpamFingerprints>>;
const pollInterval = 30_000;

export async function reviewDeletedPosts({ events, fingerprints, classify, publish, checkpoint }: {
  events: { id: string; content: SpamContent | null }[];
  fingerprints: Pick<Fingerprints, "has">;
  classify: (content: SpamContent) => Promise<boolean>;
  publish: (fingerprint: string) => Promise<void>;
  checkpoint: (id: string) => Promise<void>;
}) {
  for (const { id, content } of events) {
    if (content) {
      const hash = spamFingerprint(content);
      if (hash && !fingerprints.has(hash) && await classify(content)) await publish(hash);
    }
    await checkpoint(id);
  }
}

export function spamLearningChats(setting = "") {
  return [...new Set(setting.split(",").map((chat) => chat.trim().toLowerCase()).filter(Boolean))];
}

export function startDeletedSpamLearning(db: Db, fingerprints: Fingerprints, chats: string[]) {
  const env = process.env;
  if (!chats.length) return;

  const apiId = Number(env.TELEGRAM_API_ID);
  const apiHash = env.TELEGRAM_API_HASH;
  const session = env.TELEGRAM_ADMIN_SESSION;
  if (!Number.isSafeInteger(apiId) || apiId <= 0 || !apiHash || !session || !env.OPENAI_API_KEY) {
    throw new Error("Spam learning requires TELEGRAM_API_ID, TELEGRAM_API_HASH, TELEGRAM_ADMIN_SESSION and OPENAI_API_KEY");
  }
  if (!env.SPAM_GITHUB_TOKEN && !env.SPAM_FINGERPRINT_DIR) {
    throw new Error("Spam learning requires SPAM_GITHUB_TOKEN or SPAM_FINGERPRINT_DIR");
  }

  const publish = env.SPAM_GITHUB_TOKEN
    ? githubSpamPublisher({
      token: env.SPAM_GITHUB_TOKEN,
      repository: env.SPAM_GITHUB_REPO || "seniorsoftwarevlogger/bibotybot",
      base: env.SPAM_GITHUB_BASE || "master",
    })
    : fingerprints.save;
  // MongoDB keeps only the last event ID for each chat. Message content is
  // fetched from Telegram's recent actions when needed and stays in memory.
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
            fingerprints,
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
