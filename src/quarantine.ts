const DEFAULT_QUARANTINE_CHAT = "@ssv_purge";
const CHANNEL_ID_OFFSET = 1_000_000_000_000;

export function quarantineChat(): string | number {
  const chat = process.env.QUARANTINE_CHAT_ID?.trim() || DEFAULT_QUARANTINE_CHAT;
  return /^-\d+$/.test(chat) ? Number(chat) : chat;
}

export function quarantineLabel(): string {
  const chat = quarantineChat();
  return typeof chat === "number" ? "«Пургаторий\u00A0SSV»" : chat;
}

export function quarantineMessageLink(messageId: number): string | undefined {
  const chat = quarantineChat();
  if (typeof chat === "string") return `https://t.me/${chat.replace(/^@/, "")}/${messageId}`;

  const channelId = -chat - CHANNEL_ID_OFFSET;
  if (channelId > 0) return `https://t.me/c/${channelId}/${messageId}`;
}
