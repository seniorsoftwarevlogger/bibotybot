import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Api, TelegramClient } from "teleproto";
import { returnBigInt } from "teleproto/Helpers";
import type { OpenAI } from "openai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { telegramAdminDeletions } from "../../src/adminDeletions.ts";
import { reviewDeletedPosts } from "../../src/deletedSpamLearning.ts";
import { classifyDeletedSpam, classifyMessageOpenAI } from "../../src/openaiClassifier.ts";
import { githubSpamPublisher } from "../../src/spamExamplePr.ts";
import { loadSpamExamples, prepareSpamExample } from "../../src/spamExamples.ts";

const spam = { text: "Guaranteed returns. Connect your wallet to receive an airdrop.", links: ["https://example.test/claim"] };
const example = prepareSpamExample(spam);

afterEach(() => vi.restoreAllMocks());

describe("admin deletion learning", () => {
  it("pages in event order, filters bot deletions and reads the hidden link from the message", async () => {
    const user = new Api.User({ id: returnBigInt(1) });
    const bot = new Api.User({ id: returnBigInt(2), bot: true });
    const peer = new Api.InputPeerChannel({ channelId: returnBigInt(42), accessHash: returnBigInt(0) });
    const message = new Api.Message({
      id: 8, date: 1, peerId: new Api.PeerChannel({ channelId: peer.channelId }),
      message: spam.text,
      entities: [new Api.MessageEntityTextUrl({ offset: 0, length: 10, url: spam.links[0] })],
    });
    function deletion(id: string, actor: Api.User) {
      return new Api.ChannelAdminLogEvent({
        id: returnBigInt(id), date: 1, userId: actor.id,
        action: new Api.ChannelAdminLogEventActionDeleteMessage({ message }),
      });
    }
    function page(events: Api.ChannelAdminLogEvent[]) {
      return new Api.channels.AdminLogResults({ events, chats: [], users: [user, bot] });
    }
    const getAdminLog = vi.fn()
      .mockResolvedValueOnce(page([deletion("9007199254740995", bot), deletion("9007199254740994", user)]))
      .mockResolvedValueOnce(page([deletion("9007199254740993", user)]))
      .mockResolvedValueOnce(page([]));
    vi.spyOn(TelegramClient.prototype, "api", "get").mockReturnValue({ channels: { getAdminLog } } as never);
    vi.spyOn(TelegramClient.prototype, "getInputEntity").mockResolvedValue(peer);
    const telegram = telegramAdminDeletions({ apiId: 1, apiHash: "test", session: "" });

    expect(await telegram.since("@test", "9007199254740992")).toEqual([
      { id: "9007199254740993", content: spam },
      { id: "9007199254740994", content: spam },
      { id: "9007199254740995", content: null },
    ]);
    expect(getAdminLog).toHaveBeenNthCalledWith(2, expect.objectContaining({
      channel: peer, eventsFilter: { delete: true }, minId: 9007199254740992n, maxId: 9007199254740994n,
    }), expect.anything());
  });

  it("preserves the checkpoint on failures and only publishes positive verdicts", async () => {
    const other = { text: "A regular comment", links: [] };
    const classify = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    const publish = vi.fn().mockRejectedValueOnce(new Error("GitHub unavailable"));
    const checkpoint = vi.fn().mockResolvedValue(undefined);

    await expect(reviewDeletedPosts({
      events: [{ id: "1", content: null }, { id: "2", content: other }, { id: "3", content: spam }],
      examples: { has: () => false }, classify, publish, checkpoint,
    })).rejects.toThrow("GitHub unavailable");
    expect(classify.mock.calls).toEqual([[other, other.text], [spam, example.text]]);
    expect(publish.mock.calls).toEqual([[example]]);
    expect(checkpoint.mock.calls).toEqual([["1"], ["2"]]);
  });

  it.each([["spam", true], ["other", false], ["unsure", false]])("accepts the structured OpenAI verdict %s", async (verdict, expected) => {
    const create = vi.fn().mockResolvedValue({ choices: [
      { finish_reason: "stop", message: { content: JSON.stringify({ verdict }) } },
    ] });
    const client = { chat: { completions: { create } } } as unknown as OpenAI;
    expect(await classifyDeletedSpam(spam, example.text, client)).toBe(expected);
    expect(create).toHaveBeenCalledWith(expect.objectContaining({
      store: false,
      messages: expect.arrayContaining([{ role: "user", content: JSON.stringify({ post: spam, publishableExample: example.text }) }]),
    }), expect.anything());
  });

  it("includes a stored spam post when classifying a different message", async () => {
    const directory = await mkdtemp(join(tmpdir(), "bibotybot-examples-"));
    try {
      const examples = await loadSpamExamples(directory);
      await examples.save(example);
      await examples.save(example);
      expect(await readdir(directory)).toEqual([`${example.id}.json`]);
      for (let index = 0; index < 9; index++) {
        await examples.save(prepareSpamExample({ text: `Buy office furniture from catalogue ${index}`, links: [] }));
      }
      const restarted = await loadSpamExamples(directory);
      const variant = "Connect a wallet and claim the guaranteed airdrop now!";
      const create = vi.fn().mockResolvedValue({ choices: [{ message: { content: "да" } }] });
      const client = { chat: { completions: { create } } } as unknown as OpenAI;
      await classifyMessageOpenAI(variant, client, restarted.forMessage(variant));
      const prompt = JSON.parse(create.mock.calls[0][0].messages[1].content);
      expect(prompt.message).toBe(variant);
      expect(prompt.spamExamples).toContain(example.text);
      expect(prompt.spamExamples.filter((text: string) => text.includes("office furniture"))).toHaveLength(7);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("masks links and contacts while keeping the spam wording", () => {
    const site = "wallet.example/verify";
    const message = {
      text: `${spam.text} Visit ${site} or contact @example_user, user@example.test, +49 123 456 789.`,
      links: [site],
    };
    const prepared = prepareSpamExample(message);
    expect(prepared.text).toBe(`${spam.text} Visit [link] or contact [username], [email], [phone].`);
    expect(prepareSpamExample({ ...message, text: message.text.replace("Visit", "  Visit") }).id).toBe(prepared.id);
  });

  it("retries interrupted GitHub publication and adds the spam text to the corpus", async () => {
    const json = (body: object) => Response.json(body);
    const status = (code: number) => new Response(null, { status: code });
    const request = vi.fn<typeof fetch>()
      // First try creates the branch and file, then GitHub temporarily rejects the PR.
      .mockResolvedValueOnce(json([])).mockResolvedValueOnce(status(404))
      .mockResolvedValueOnce(json({ object: { sha: "base-sha" } })).mockResolvedValueOnce(status(201))
      .mockResolvedValueOnce(status(404)).mockResolvedValueOnce(status(201))
      .mockResolvedValueOnce(status(503)).mockResolvedValueOnce(json([]))
      // The retry reuses both the branch and file, and the next call finds the PR.
      .mockResolvedValueOnce(json([])).mockResolvedValueOnce(status(404))
      .mockResolvedValueOnce(json({ object: { sha: "base-sha" } })).mockResolvedValueOnce(status(422))
      .mockResolvedValueOnce(status(200)).mockResolvedValueOnce(status(200))
      .mockResolvedValueOnce(status(201)).mockResolvedValueOnce(json([{ number: 1 }]));
    const publish = githubSpamPublisher({ token: "token", repository: "team/bot", base: "master", request });

    await expect(publish(example)).rejects.toThrow("GitHub PR creation failed (503)");
    await publish(example);
    await publish(example);

    const writes = request.mock.calls.filter(([, options]) => options?.method === "PUT");
    expect(writes).toHaveLength(1);
    expect(JSON.parse(String(writes[0][1]?.body))).toEqual({
      branch: `spam-example/${example.id}`,
      message: "chore: add a spam example",
      content: Buffer.from(`${JSON.stringify(example.text)}\n`).toString("base64"),
    });
    expect(request.mock.calls.filter(([url, options]) => String(url).endsWith("/pulls") && options?.method === "POST")).toHaveLength(2);
    expect(writes[0][0]).toBe(`https://api.github.com/repos/team/bot/contents/spam-examples/${example.id}.json`);
    expect(JSON.parse(Buffer.from(JSON.parse(String(writes[0][1]?.body)).content, "base64").toString())).toBe(example.text);
    expect(JSON.stringify(request.mock.calls)).not.toContain(spam.links[0]);
  });
});
