import { Api, TelegramClient } from "teleproto";
import { Logger, LogLevel } from "teleproto/extensions/Logger";
import { StringSession } from "teleproto/sessions";
import { getPeerId } from "teleproto/Utils";
import { type SpamContent } from "./spamExamples.ts";

const pageSize = 100;
const callOptions = { timeout: 15_000 };

type AdminLog = Api.channels.AdminLogResults;

export function deletedSpamContent(event: Api.ChannelAdminLogEvent, users: AdminLog["users"]): SpamContent | null {
  if (!(event.action instanceof Api.ChannelAdminLogEventActionDeleteMessage)) return null;
  const message = event.action.message;
  if (!(message instanceof Api.Message) || !message.message.trim()) return null;
  const admin = users.find((user) => user.id.equals(event.userId));
  if (!(admin instanceof Api.User) || admin.bot || admin.deleted) return null;

  return {
    text: message.message,
    links: (message.entities ?? []).flatMap((entity) => {
      if (entity instanceof Api.MessageEntityTextUrl) return [entity.url];
      if (entity instanceof Api.MessageEntityUrl) return [message.message.slice(entity.offset, entity.offset + entity.length)];
      return [];
    }),
  };
}

export function telegramAdminDeletions({ apiId, apiHash, session }: {
  apiId: number;
  apiHash: string;
  session: string;
}) {
  const client = new TelegramClient(new StringSession(session), apiId, apiHash, {
    catchUp: false,
    connectionRetries: 2,
    floodSleepThreshold: 0,
    timeout: 10,
    baseLogger: new Logger(LogLevel.NONE),
  });
  const chats = new Map<string, Api.InputPeerChannel>();

  async function resolveChat(chat: string) {
    const cached = chats.get(chat);
    if (cached) return cached;
    const peer = /^-100\d+$/.test(chat)
      ? await findPrivateChat(chat)
      : await client.getInputEntity(chat);
    if (!(peer instanceof Api.InputPeerChannel)) throw new Error("Expected a Telegram channel or supergroup");
    chats.set(chat, peer);
    return peer;
  }

  async function findPrivateChat(chat: string) {
    for await (const dialog of client.iterDialogs()) {
      if (dialog.id?.toString() === chat) return dialog.inputEntity;
    }
    throw new Error("Telegram admin account does not have the configured chat in its dialogs");
  }

  function read(channel: Api.InputPeerChannel, minId: bigint, maxId: bigint, limit: number) {
    return client.api.channels.getAdminLog({
      channel, q: "", eventsFilter: { delete: true }, minId, maxId, limit,
    }, callOptions);
  }

  return {
    async connect() {
      if (client.connected) return;
      try {
        await client.connect();
        const [account] = await client.api.users.getUsers({ id: [new Api.InputUserSelf()] }, callOptions);
        if (!(account instanceof Api.User) || account.bot) throw new Error("Expected a Telegram user session");
      } catch (error) {
        await client.disconnect();
        throw error;
      }
    },
    async chatId(chat: string) {
      return getPeerId(await resolveChat(chat));
    },
    async latest(chat: string) {
      const log = await read(await resolveChat(chat), 0n, 0n, 1);
      return log.events[0]?.id.toString() ?? "0";
    },
    async since(chat: string, checkpoint: string) {
      const channel = await resolveChat(chat);
      const minId = BigInt(checkpoint);
      const events: { id: string; content: SpamContent | null }[] = [];
      let maxId = 0n;
      for (;;) {
        const log = await read(channel, minId, maxId, pageSize);
        if (log.events.length === 0) break;
        let oldest = BigInt(log.events[0].id.toString());
        for (const event of log.events) {
          const id = BigInt(event.id.toString());
          if (id < oldest) oldest = id;
          if (id <= minId || (maxId !== 0n && id >= maxId)) continue;
          events.push({ id: event.id.toString(), content: deletedSpamContent(event, log.users) });
        }
        if (oldest <= minId || oldest === maxId) break;
        maxId = oldest;
      }
      // Telegram returns pages newest first. Process oldest first so the saved
      // checkpoint never moves past an event whose review or publication failed.
      return events.reverse();
    },
    stop: () => client.destroy(),
  };
}
