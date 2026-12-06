import { createHash } from "node:crypto";
import { mkdir, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export type SpamContent = { text: string; links: string[] };

const repositoryDirectory = fileURLToPath(new URL("../spam-fingerprints/", import.meta.url));
const filePattern = /^([a-f0-9]{64})\.sha256$/;

export function spamFingerprint({ text, links }: SpamContent): string | null {
  const normalized = text.normalize("NFC").replace(/\s+/gu, " ").trim();
  if (!normalized) return null;
  return createHash("sha256").update(JSON.stringify([normalized, links])).digest("hex");
}

export function botSpamContent(message: {
  text?: string;
  caption?: string;
  entities?: { type: string; url?: string }[];
  caption_entities?: { type: string; url?: string }[];
}): SpamContent {
  const entities = message.text !== undefined ? message.entities : message.caption_entities;
  return {
    text: message.text ?? message.caption ?? "",
    links: (entities ?? []).flatMap(({ type, url }) => type === "text_link" && url ? [url] : []),
  };
}

export async function loadSpamFingerprints(localDirectory?: string) {
  const known = new Set<string>();
  for (const directory of [repositoryDirectory, localDirectory]) {
    if (!directory) continue;
    const files = await readdir(directory, { withFileTypes: true }).catch((error) => {
      if (error.code === "ENOENT") return [];
      throw error;
    });
    for (const file of files) {
      const match = file.isFile() && filePattern.exec(file.name);
      if (match) known.add(match[1]);
    }
  }

  return {
    has(fingerprint: string) {
      return known.has(fingerprint);
    },
    matches(content: SpamContent) {
      if (known.size === 0) return false;
      const fingerprint = spamFingerprint(content);
      return fingerprint !== null && known.has(fingerprint);
    },
    async save(fingerprint: string) {
      if (!localDirectory) throw new Error("SPAM_FINGERPRINT_DIR is required for local storage");
      await mkdir(localDirectory, { recursive: true });
      await writeFile(join(localDirectory, `${fingerprint}.sha256`), `${fingerprint}\n`, { flag: "wx" })
        .catch((error) => { if (error.code !== "EEXIST") throw error; });
      known.add(fingerprint);
    },
  };
}
