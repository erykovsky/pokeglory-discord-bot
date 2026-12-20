import { strict as assert } from "node:assert";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { gameOpinion, IdeaOpinionSync } from "./idea-opinion-sync";

test("the game receives at most 1000 UTF-16 units without splitting emoji", () => {
  assert.equal(gameOpinion("  " + "a".repeat(1000) + " "), "a".repeat(1000));
  assert.equal(gameOpinion("a".repeat(1001)), "a".repeat(999) + "…");
  assert.equal(gameOpinion("a".repeat(998) + "⚡  b"), "a".repeat(998) + "⚡…");
  assert.equal(gameOpinion("b".repeat(998) + "🔥!"), "b".repeat(998) + "…");
});

test("two long opinions are not resent by later scans or after restart, edits still sync", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "idea-sync-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "sync.json");
  const delivered: string[] = [];
  const deliver = async (text: string) => {
    delivered.push(text);
    return true;
  };
  const bot = new IdeaOpinionSync(file);
  for (const id of ["1", "2"]) {
    const text = id.repeat(1300);
    await bot.send(id, text, deliver);
    await bot.send(id, text, deliver);
    assert.ok(bot.matches(id, text));
  }
  bot.flush();
  assert.ok(!readFileSync(file, "utf8").includes("1".repeat(100)));
  const restarted = new IdeaOpinionSync(file);
  for (const id of ["1", "2"]) {
    await restarted.send(id, id.repeat(1300), deliver);
  }
  assert.deepEqual(delivered, ["1".repeat(999) + "…", "2".repeat(999) + "…"]);
  await restarted.send("1", "zmiana", deliver);
  assert.equal(delivered.length, 3);
  assert.ok(restarted.matches("1", "zmiana"));
  restarted.forget("1");
  restarted.flush();
  assert.ok(!new IdeaOpinionSync(file).matches("1", "zmiana"));
});

test("simultaneous events coalesce and transient failures can be retried", async () => {
  const sync = new IdeaOpinionSync();
  let attempts = 0;
  const deliver = async () => ++attempts > 1;
  assert.equal(await sync.send("1", "test", deliver), false);
  assert.equal(sync.matches("1", "test"), false);
  await Promise.all([
    sync.send("1", "test", deliver),
    sync.send("1", "test", deliver),
  ]);
  assert.equal(attempts, 2);
  assert.ok(sync.matches("1", "test"));
});

test("the Discord listener limits POST and PATCH and skips already delivered versions", async (t) => {
  process.env.DISCORD_TOKEN = "test";
  process.env.DISCORD_CLIENT_ID = "test";
  process.env.POKEGLORY_API_URL = "https://test.invalid";
  process.env.POKEGLORY_IDEAS_CHANNEL_ID = "forum";
  process.env.NODE_ENV = "test";
  const { startPlayerIdeaReactions } = await import("./player-idea-reactions");
  const handlers = new Map<string, (...args: unknown[]) => Promise<void>>();
  const client = {
    on: (name: string, handler: (...args: unknown[]) => Promise<void>) =>
      handlers.set(name, handler),
    channels: { fetch: async () => ({ isThreadOnly: () => false }) },
  };
  const thread = {
    id: "thread",
    parentId: "forum",
    parent: { name: "pomysły" },
    isThread: () => true,
    fetchStarterMessage: async () => ({ id: "starter" }),
  };
  const message = {
    id: "reply",
    channel: thread,
    author: { id: "author", username: "test" },
    content: "a".repeat(1500),
  };
  const sent: string[] = [];
  const original = global.fetch;
  t.after(() => {
    global.fetch = original;
  });
  global.fetch = async (_, init) => {
    const body = JSON.parse(String(init?.body));
    sent.push(init?.method + " " + body.content);
    return Response.json({ ok: true });
  };
  startPlayerIdeaReactions(client as unknown as import("discord.js").Client);
  await handlers.get("messageCreate")!(message);
  await handlers.get("messageCreate")!(message);
  const edit = { ...message, content: "b".repeat(1100) };
  await handlers.get("messageUpdate")!(message, edit);
  await handlers.get("messageUpdate")!(message, edit);
  assert.deepEqual(sent, [
    "POST " + "a".repeat(999) + "…",
    "PATCH " + "b".repeat(999) + "…",
  ]);
});
