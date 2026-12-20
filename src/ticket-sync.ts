import {
  ActionRowBuilder,
  ButtonBuilder,
  ChannelType,
  Client,
  EmbedBuilder,
  Guild,
  Message,
  PermissionFlagsBits,
  TextChannel,
} from "discord.js";
import { config } from "./config";

const labels = {
  new: "Nowe",
  in_progress: "Sprawdzane",
  resolved: "Rozpatrzone",
  rejected: "Odrzucone",
  cancelled: "Anulowane",
};
type Status = keyof typeof labels;
type Ticket = {
  reportId: number;
  ownerId: string;
  channelId: string | null;
  lastMessageId: string | null;
  status: Status;
  syncedStatus: Status | null;
  initial: null | {
    title: string;
    area: string;
    description: string;
    playerNick: string;
    attachmentUrl: string | null;
  };
  replies: {
    id: number;
    authorNick: string;
    authorKind: "admin" | "player";
    content: string;
  }[];
};
type CreateChannel = (
  guild: Guild,
  ownerId: string,
  reportId: number
) => Promise<TextChannel>;
type CloseButton = () => ActionRowBuilder<ButtonBuilder>;

export function ticketSyncEnabled() {
  return (
    process.env.POKEGLORY_TICKET_SYNC_ENABLED === "true" &&
    Boolean(
      config.DISCORD_TICKET_CATEGORY_ID && config.POKEGLORY_DISCORD_BOT_SECRET
    )
  );
}

async function api(body: Record<string, unknown>) {
  const res = await fetch(
    config.POKEGLORY_API_URL.replace(/\/$/, "") + "/api/discord/tickets",
    {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(10000),
      headers: {
        "content-type": "application/json",
        "x-discord-bot-secret": config.POKEGLORY_DISCORD_BOT_SECRET!,
        "x-discord-ticket-category": config.DISCORD_TICKET_CATEGORY_ID!,
      },
      body: JSON.stringify(body),
    }
  );
  if (!res.ok) throw new Error("HTTP " + res.status);
  const data = (await res.json()) as {
    ok: boolean;
    reason?: string;
    tickets?: Ticket[];
    channelIds?: string[];
    reportId?: number;
  };
  if (!data.ok || data.reason === "retry")
    throw new Error("Ticket sync failed");
  return data;
}

export function ticketInfo(channel: TextChannel) {
  if (
    channel.parentId !== config.DISCORD_TICKET_CATEGORY_ID ||
    channel.type !== ChannelType.GuildText
  )
    return null;
  const match = channel.topic?.match(
    /^ticket-id:(\d+); ticket-owner:(\d{16,22}); ticket-status:(open|closed)(?:; game-report:(\d+))?$/
  );
  if (!match) return null;
  const [, number, ownerId, state, report] = match;
  const overwrites = channel.permissionOverwrites.cache;
  const view = PermissionFlagsBits.ViewChannel;
  if (
    !overwrites.get(channel.guild.id)?.deny.has(view) ||
    !overwrites.get(ownerId)?.allow.has(view) ||
    overwrites.some(
      (entry) =>
        entry.allow.has(view) &&
        entry.id !== ownerId &&
        entry.id !== channel.client.user.id
    )
  )
    return null;
  return { number, ownerId, state, reportId: report ? Number(report) : null };
}

// Read in snowflake order. Only advance the local cursor after the server has
// committed the message. Restarting replays from the persisted server cursor.
const cursors = new Map<string, string>();
async function receive(
  channel: TextChannel,
  ownerId: string,
  lastId?: string | null
) {
  let after = cursors.get(channel.id) ?? lastId ?? channel.id;
  if (channel.lastMessageId && BigInt(channel.lastMessageId) <= BigInt(after))
    return;
  for (;;) {
    const page = await channel.messages.fetch({
      after,
      limit: 100,
      cache: false,
    });
    const messages = [...page.values()].sort((a, b) =>
      BigInt(a.id) < BigInt(b.id) ? -1 : 1
    );
    for (const msg of messages) {
      if (!msg.author.bot && !msg.webhookId && !msg.system) {
        const content = messageText(msg);
        if (content) {
          const result = await api({
            action: "message",
            ownerId,
            channelId: channel.id,
            authorId: msg.author.id,
            messageId: msg.id,
            content,
          });
          if (result.reason === "unlinked") return "unlinked";
          if (result.reason === "closed") return "closed";
          if (result.reason === "forbidden") {
            await msg.react("⚠️").catch(() => undefined);
          }
        }
      }
      after = msg.id;
      cursors.set(channel.id, after);
    }
    if (messages.length < 100) break;
  }
}
export function messageText(msg: Pick<Message, "content" | "attachments">) {
  return [msg.content, ...msg.attachments.map((file) => file.url)]
    .join("\n")
    .trim();
}

export async function closeInGame(
  channel: TextChannel,
  ownerId: string,
  authorId: string
) {
  const info = ticketInfo(channel);
  if (!info || info.ownerId !== ownerId) return "blocked";
  await receive(channel, ownerId);
  const result = await api({
    action: "close",
    channelId: channel.id,
    ownerId,
    authorId,
  });
  if (result.reportId) return "linked";
  if (
    !info.reportId &&
    (result.reason === "unlinked" || result.reason === "unknown")
  )
    return "local";
  return "blocked";
}

async function deliver(
  channel: TextChannel,
  ticket: Ticket,
  button: CloseButton
) {
  const info = ticketInfo(channel);
  if (
    !info ||
    info.ownerId !== ticket.ownerId ||
    (info.reportId && info.reportId !== ticket.reportId)
  )
    throw new Error("Wrong ticket channel");
  const { reportId, ownerId, status, initial, replies } = ticket;
  const ref = { reportId, ownerId, channelId: channel.id };
  if (!ticket.channelId) {
    const result = await api({ action: "bind", ...ref });
    if (result.reportId !== reportId) throw new Error("Could not bind channel");
  }
  if (ticket.syncedStatus === status && !replies.length) return;
  const recent = await channel.messages.fetch({ limit: 100, cache: false });
  const sent = new Set(
    recent
      .filter((m) => m.author.id === channel.client.user.id)
      .map((m) => m.embeds[0]?.footer?.text)
  );
  async function send(marker: string, embed: EmbedBuilder, withButton = false) {
    const footer = "PokeGlory #" + reportId + " · " + marker;
    if (sent.has(footer)) return;
    await channel.send({
      embeds: [embed.setFooter({ text: footer })],
      allowedMentions: { parse: [] },
      components: withButton ? [button()] : [],
    });
  }
  if (initial) {
    const embed = new EmbedBuilder()
      .setTitle("#" + reportId + " · " + initial.title)
      .setDescription(initial.description)
      .setColor(0xef4444)
      .addFields(
        { name: "Gracz", value: initial.playerNick },
        { name: "Miejsce w grze", value: initial.area }
      );
    if (initial.attachmentUrl)
      embed.addFields({ name: "Załącznik", value: initial.attachmentUrl });
    await send("Zgłoszenie z gry", embed, true);
  }
  for (const reply of replies) {
    const admin = reply.authorKind === "admin";
    await send(
      "Odpowiedź " + reply.id,
      new EmbedBuilder()
        .setColor(admin ? 0x60a5fa : 0x34d399)
        .setTitle((admin ? "Administracja · " : "Gracz · ") + reply.authorNick)
        .setDescription(reply.content)
    );
  }
  if (ticket.syncedStatus !== status) {
    const closed = status !== "new" && status !== "in_progress";
    const state = closed ? "closed" : "open";
    const name = (closed ? "zamkniety-" : "blad-") + info.number;
    const topic =
      "ticket-id:" +
      info.number +
      "; ticket-owner:" +
      ownerId +
      "; ticket-status:" +
      state +
      "; game-report:" +
      reportId;
    if (info.state !== state)
      await channel.permissionOverwrites.edit(ownerId, {
        SendMessages: !closed,
      });
    if (channel.topic !== topic || channel.name !== name)
      await channel.edit({ topic, name });
    const lastStatus = recent.find(
      (m) =>
        m.author.id === channel.client.user.id &&
        m.embeds[0]?.footer?.text?.startsWith(
          "PokeGlory #" + reportId + " · Status"
        )
    );
    const label = "Status w grze · " + labels[status];
    if (lastStatus?.embeds[0]?.title !== label) {
      await send(
        "Status " + status + " · " + (lastStatus?.id ?? "0"),
        new EmbedBuilder()
          .setTitle(label)
          .setColor(closed ? 0x94a3b8 : 0x60a5fa)
      );
    }
  }
  const ack = await api({
    action: "ack",
    ...ref,
    status,
    replyId: replies[replies.length - 1]?.id ?? 0,
  });
  if (ack.reportId !== reportId)
    throw new Error("Ticket acknowledgement failed");
}

export async function syncChannels(
  guild: Guild,
  create: CreateChannel,
  button: CloseButton
) {
  const { tickets } = await api({ action: "list" });
  if (!tickets) throw new Error("Missing tickets");
  const channels = guild.channels.cache.filter(
    (c): c is TextChannel => c.type === ChannelType.GuildText && !!ticketInfo(c)
  );
  for (const ticket of tickets) {
    try {
      let channel = ticket.channelId
        ? channels.get(ticket.channelId)
        : channels.find((c) => ticketInfo(c)?.reportId === ticket.reportId);
      if (!channel && !ticket.channelId) {
        await guild.members.fetch(ticket.ownerId);
        channel = await create(guild, ticket.ownerId, ticket.reportId);
      }
      if (!channel) continue;
      await deliver(channel, ticket, button);
    } catch {
      console.error(
        "[tickets] Nie udało się przekazać zgłoszenia #" + ticket.reportId
      );
    }
  }
  for (const channel of channels.values()) {
    const info = ticketInfo(channel);
    if (!info || info.state !== "open") continue;
    const ticket = tickets.find((t) => t.channelId === channel.id);
    if (info.reportId && ticket?.reportId !== info.reportId) continue;
    try {
      await receive(channel, info.ownerId, ticket?.lastMessageId);
    } catch {
      console.error(
        "[tickets] Nie udało się pobrać wiadomości z kanału " + channel.id
      );
    }
  }
}

// Only fetch the history of channels the game can attribute to an account.
export async function syncArchives(guild: Guild) {
  const candidates: { channelId: string; ownerId: string }[] = [];
  for (const channel of guild.channels.cache.values()) {
    if (channel.type !== ChannelType.GuildText) continue;
    const info = ticketInfo(channel);
    if (info?.state === "closed" && !info.reportId)
      candidates.push({ channelId: channel.id, ownerId: info.ownerId });
  }
  for (let i = 0; i < candidates.length; i += 100) {
    const channels = candidates.slice(i, i + 100);
    const { channelIds } = await api({ action: "archives", channels });
    for (const { channelId, ownerId } of channels) {
      if (!channelIds?.includes(channelId)) continue;
      const channel = guild.channels.cache.get(channelId);
      if (channel?.type !== ChannelType.GuildText) continue;
      const info = ticketInfo(channel);
      if (info?.state !== "closed" || info.ownerId !== ownerId || info.reportId)
        continue;
      try {
        const messages = [];
        let before: string | undefined;
        for (;;) {
          const page = await channel.messages.fetch({
            before,
            limit: 100,
            cache: false,
          });
          for (const msg of page.values()) {
            if (!before || BigInt(msg.id) < BigInt(before)) before = msg.id;
            if (msg.author.bot || msg.webhookId || msg.system) continue;
            const content = messageText(msg);
            if (content)
              messages.push({
                messageId: msg.id,
                authorId: msg.author.id,
                content,
              });
          }
          if (page.size < 100) break;
        }
        if (messages.some((m) => m.authorId === ownerId))
          await api({ action: "archive", channelId, ownerId, messages });
      } catch {
        console.error(
          "[tickets] Nie udało się zaimportować kanału " + channelId
        );
      }
    }
  }
}

export function startTicketSync(
  client: Client,
  enqueue: <T>(fn: () => Promise<T>) => Promise<T>,
  create: CreateChannel,
  button: CloseButton
) {
  let nextArchiveCheck = 0;
  const tick = async () => {
    try {
      const category = client.channels.cache.get(
        config.DISCORD_TICKET_CATEGORY_ID!
      );
      if (category?.type === ChannelType.GuildCategory) {
        await enqueue(() => syncChannels(category.guild, create, button));
        if (Date.now() >= nextArchiveCheck) {
          await syncArchives(category.guild);
          nextArchiveCheck = Date.now() + 60 * 60 * 1000;
        }
      }
    } catch {
      console.error("[tickets] Brak połączenia z API zgłoszeń.");
    } finally {
      setTimeout(tick, 15000).unref();
    }
  };
  void tick();
}
