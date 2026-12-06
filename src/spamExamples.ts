import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import seed from "../spam-examples/seed.json" with { type: "json" };

export type SpamContent = { text: string; links: string[] };
export type SpamExample = { id: string; text: string };

const repositoryDirectory = fileURLToPath(new URL("../spam-examples/", import.meta.url));
const exampleFile = /^[a-f0-9]{64}\.json$/;
const maxLearnedExamples = 8;

export function prepareSpamExample({ text, links }: SpamContent): SpamExample {
  const withoutLinks = links.filter(Boolean).reduce((body, link) => body.replaceAll(link, "[link]"), text);
  const sanitized = withoutLinks
    .replace(/[\p{L}\d._%+-]+@[\p{L}\d.-]+\.[\p{L}]{2,}/gu, "[email]")
    .replace(/\b(?:[a-z][a-z\d+.-]*:\/\/|www\.|t\.me\/|telegram\.me\/)[^\s<>"']+/giu, "[link]")
    .replace(/@[a-z\d_]{3,}/gi, "[username]")
    .replace(/(?<![\p{L}\d])\+?\d(?:[ ().-]*\d){6,14}(?![\p{L}\d])/gu, "[phone]")
    .trim();
  const example = links.length && !sanitized.includes("[link]") ? `${sanitized} [link]` : sanitized;
  const normalized = example.normalize("NFC").replace(/\s+/gu, " ");
  return { id: createHash("sha256").update(normalized).digest("hex"), text: example };
}

function words(text: string) {
  return new Set(text.normalize("NFKC").toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? []);
}

export async function loadSpamExamples(localDirectory?: string) {
  const known = new Set(seed.map((text) => prepareSpamExample({ text, links: [] }).id));
  const learned: { text: string; tokens: Set<string> }[] = [];

  function add({ id, text }: SpamExample) {
    if (known.has(id)) return;
    known.add(id);
    learned.push({ text, tokens: words(text) });
  }

  for (const directory of [repositoryDirectory, localDirectory]) {
    if (!directory) continue;
    const files = await readdir(directory, { withFileTypes: true }).catch((error) => {
      if (error.code === "ENOENT") return [];
      throw error;
    });
    for (const file of files) {
      if (!file.isFile() || !exampleFile.test(file.name)) continue;
      const text: unknown = JSON.parse(await readFile(join(directory, file.name), "utf8"));
      if (typeof text !== "string" || !text.trim()) throw new Error(`Invalid spam example ${file.name}`);
      add({ id: file.name.slice(0, -5), text });
    }
  }

  return {
    has(id: string) {
      return known.has(id);
    },
    forMessage(message: string) {
      if (learned.length <= maxLearnedExamples) return [...seed, ...learned.map(({ text }) => text)];
      const query = words(message);
      const nearest = learned.map(({ text, tokens }) => {
        let sharedWords = 0;
        for (const word of query) {
          if (tokens.has(word)) sharedWords++;
        }
        return { text, score: sharedWords / (query.size + tokens.size - sharedWords || 1) };
      });
      nearest.sort((a, b) => b.score - a.score);
      return [...seed, ...nearest.slice(0, maxLearnedExamples).map(({ text }) => text)];
    },
    async save(example: SpamExample) {
      if (!localDirectory) throw new Error("SPAM_EXAMPLES_DIR is required for local storage");
      if (known.has(example.id)) return;
      await mkdir(localDirectory, { recursive: true });
      const temporary = join(localDirectory, `${randomUUID()}.tmp`);
      try {
        await writeFile(temporary, `${JSON.stringify(example.text)}\n`, { flag: "wx" });
        await rename(temporary, join(localDirectory, `${example.id}.json`));
      } finally {
        await rm(temporary, { force: true });
      }
      add(example);
    },
  };
}
