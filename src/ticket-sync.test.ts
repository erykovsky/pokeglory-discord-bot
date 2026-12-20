import { strict as assert } from "node:assert";
import { test } from "node:test";
import {
  ChannelType,
  Collection,
  Guild,
  PermissionFlagsBits,
  TextChannel,
} from "discord.js";

process.env.DISCORD_TOKEN = "test";
process.env.DISCORD_CLIENT_ID = "test";
process.env.DISCORD_TICKET_CATEGORY_ID = "123456789012345679";
process.env.POKEGLORY_DISCORD_BOT_SECRET = "test";
process.env.POKEGLORY_API_URL = "https://test.invalid";
const ownerId = "1500000000000000001",
  bot = "1500000000000000002";
const channelId = "1500000000000000003";
const game = {
  ownerId,
  reportId: 42,
  channelId,
  lastMessageId: null,
  syncedStatus: null,
  status: "new",
  initial: {
    title: "Mapa",
    description: "@everyone",
    area: "Mapa",
    playerNick: "Test",
  },
  replies: [{ id: 23, authorKind: "admin", authorNick: "Test", content: "OK" }],
};

function setup(closed = false) {
  const view = PermissionFlagsBits.ViewChannel;
  const allowed = {
    id: ownerId,
    allow: new Set([view]),
    deny: new Set<bigint>(),
  };
  const cache = new Collection([
    ["guild", { id: "guild", allow: new Set<bigint>(), deny: new Set([view]) }],
    [ownerId, allowed],
  ]);
  const sent: { allowedMentions: unknown; embeds: unknown[] }[] = [];
  const changes: unknown[] = [];
  const channel = {
    id: channelId,
    type: ChannelType.GuildText,
    parentId: process.env.DISCORD_TICKET_CATEGORY_ID,
    guild: { id: "guild" },
    client: { user: { id: bot } },
    name: "blad-000007",
    topic:
      "ticket-id:000007; ticket-owner:" +
      ownerId +
      "; ticket-status:" +
      (closed ? "closed" : "open"),
    permissionOverwrites: {
      cache,
      edit: async (id: string, value: unknown) => {
        changes.push([id, value]);
      },
    },
    edit: async (value: unknown) => {
      changes.push(value);
    },
    send: async (value: (typeof sent)[number]) => {
      sent.push(value);
    },
    messages: { fetch: async () => new Collection<string, unknown>() },
    lastMessageId: channelId,
  };
  const guild = {
    channels: { cache: new Collection([[channelId, channel]]) },
  } as unknown as Guild;
  return { channel, guild, sent, changes, allowed };
}
const fail = (): never => {
  throw new Error("unexpected create");
};
function api(
  t: import("node:test").TestContext,
  handler: (request: Record<string, unknown>) => unknown
) {
  const prev = global.fetch;
  global.fetch = async (_, opts) =>
    Response.json({
      ok: true,
      ...(handler(JSON.parse(String(opts?.body))) as object),
    });
  t.after(() => {
    global.fetch = prev;
  });
}
test("rejects broad overwrites and ignores unrelated channels", async () => {
  const { ticketInfo } = await import("./ticket-sync");
  const { channel, allowed } = setup();
  const check = () => ticketInfo(channel as unknown as TextChannel);
  assert.equal(check()?.ownerId, ownerId);
  channel.permissionOverwrites.cache.set("extra", { ...allowed, id: "extra" });
  assert.equal(check(), null);
  channel.permissionOverwrites.cache.delete("extra");
  channel.parentId = "other";
  assert.equal(check(), null);
});
test("mirrors only in a private channel, disables mentions and acknowledges replies and closure", async (t) => {
  const { syncChannels } = await import("./ticket-sync");
  const { guild, sent, changes } = setup();
  const requests: Record<string, unknown>[] = [];
  api(t, (req) => {
    requests.push(req);
    return req.action === "list"
      ? { tickets: [{ ...game, status: "resolved" }] }
      : { reportId: 42 };
  });
  await syncChannels(guild, fail, () => ({} as never));
  assert.equal(sent.length, 3);
  assert.ok(
    sent.every((m) => JSON.stringify(m.allowedMentions) === '{"parse":[]}')
  );
  assert.deepEqual(changes[0], [ownerId, { SendMessages: false }]);
  assert.match(JSON.stringify(changes[1]), /zamkniety-000007/);
  assert.equal(requests[1].action, "ack");
  assert.equal(requests[1].replyId, 23);
});
test("archives only linked channels and ignores bot and webhook messages without editing Discord", async (t) => {
  const { syncArchives } = await import("./ticket-sync");
  const { channel, guild, sent, changes } = setup(true);
  let reads = 0;
  channel.messages.fetch = async () => {
    reads++;
    const m = {
      author: { id: ownerId },
      id: "1500000000000000010",
      content: "Błąd",
      attachments: new Collection(),
    };
    return new Collection<string, unknown>([
      ["1", m],
      ["2", { ...m, author: { bot: true } }],
      ["3", { ...m, webhookId: "bot" }],
    ]);
  };
  let linked = false;
  const archives: Record<string, unknown>[] = [];
  api(t, (req) => {
    if (req.action === "archives")
      return { channelIds: linked ? [channelId] : [] };
    archives.push(req);
    return { reportId: 5 };
  });
  await syncArchives(guild);
  assert.equal(reads, 0);
  linked = true;
  await syncArchives(guild);
  assert.equal(archives.length, 1);
  assert.deepEqual(archives[0].messages, [
    { authorId: ownerId, messageId: "1500000000000000010", content: "Błąd" },
  ]);
  assert.equal(sent.length + changes.length, 0);
});
test("replays live replies in order after interrupted delivery, skipping the bot and webhook", async (t) => {
  const { syncChannels } = await import("./ticket-sync");
  const { channel, guild } = setup();
  channel.lastMessageId = "1500000000000000013";
  const submitted: string[] = [];
  let failed = true;
  api(t, (req) => {
    if (req.action === "list") return { tickets: [] };
    if (failed) {
      failed = false;
      throw new Error("offline");
    }
    submitted.push(String(req.content));
    return { reportId: 42 };
  });
  channel.messages.fetch = async () => {
    const msg = {
      content: "Opis",
      id: "1500000000000000010",
      author: { id: ownerId },
      attachments: new Collection(),
    };
    return new Collection<string, unknown>([
      ["1", { ...msg, id: channel.lastMessageId, author: { bot: true } }],
      ["2", { ...msg, id: "1500000000000000012", webhookId: bot }],
      ["3", { ...msg, id: "1500000000000000011", content: "Odpowiedź" }],
      ["4", msg],
    ]);
  };
  await syncChannels(guild, fail, fail);
  await syncChannels(guild, fail, fail);
  await syncChannels(guild, fail, fail);
  assert.deepEqual(submitted, ["Opis", "Odpowiedź"]);
});
