import { createMemoryState } from "@chat-adapter/state-memory";
import { createMockChatInstance, createMockState } from "@chat-adapter/tests";
import { Chat, emoji, parseMarkdown } from "chat";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type ChattoRawMessage, createChattoAdapter } from "./index";

const config = {
  baseUrl: "https://chat.example.com",
  botToken: "test-private-token",
  botUserId: "bot",
  userName: "atlas",
  roomIds: ["room"],
};
const threadId = "chatto:room:channel:root";
const now = "2026-01-01T00:00:00Z";
function message(overrides: Partial<ChattoRawMessage> = {}): ChattoRawMessage {
  return {
    id: "root",
    roomId: "room",
    actorId: "alice",
    body: "@atlas hello",
    createdAt: now,
    ...overrides,
  };
}
function page(messages: ChattoRawMessage[], extra = {}) {
  return {
    page: {
      events: messages.map((m) => ({ messagePosted: { message: m } })),
      includes: { users: { alice: { login: "alice", displayName: "Alice" } } },
      ...extra,
    },
  };
}
function setup(
  handler: (path: string, body: Record<string, unknown>) => unknown = () => ({})
) {
  const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) =>
    Response.json(
      await handler(
        String(input).split("/").pop() ?? "",
        JSON.parse(String(init?.body))
      )
    )
  );
  return { adapter: createChattoAdapter({ ...config, fetch }), fetch };
}
afterEach(() => vi.useRealTimers());

describe("Chatto adapter", () => {
  it("round trips room and thread IDs without classifying channels as DMs", async () => {
    const { adapter } = setup();
    const value = { roomId: "room:one", rootId: "root/two", isDM: false };
    expect(adapter.decodeThreadId(adapter.encodeThreadId(value))).toEqual(
      value
    );
    expect(await adapter.isDM(threadId)).toBe(false);
    expect(await adapter.isDM("chatto:private:dm:")).toBe(true);
    expect(adapter.channelIdFromThreadId(threadId)).toBe(
      "chatto:room:channel:"
    );
    expect(() => adapter.decodeThreadId("slack:room:root")).toThrow();
    expect(await adapter.fetchThread(threadId)).toMatchObject({
      id: threadId,
      isDM: false,
    });
  });

  it.each([
    "ftp://host",
    "https://user:pass@host",
    "https://host/path",
    "https://host?token=secret",
  ])("rejects unsafe origin %s", (baseUrl) => {
    expect(() => createChattoAdapter({ ...config, baseUrl })).toThrow();
  });

  it.each([
    ["hello @ATLAS", true],
    ["`@atlas`", false],
    ["```\n@atlas\n```", false],
    ["a@atlas.example", false],
    ["https://example.com/@atlas", false],
    ["@atlas_other", false],
    ["@atlas-other", false],
    ["[link](https://example.com/@atlas)", false],
    ["@other", false],
  ])("detects mentions in %s", (body, expected) => {
    expect(setup().adapter.parseMessage(message({ body })).isMention).toBe(
      expected
    );
  });

  it("normalizes authors, missing bodies, edits, DMs and thread echoes", () => {
    const { adapter } = setup();
    const parsed = adapter.parseMessage(
      message({
        id: "echo",
        echoOfEventId: "reply",
        echoFromThreadRootEventId: "root",
        updatedAt: now,
        user: { login: "alice", displayName: "Alice" },
      })
    );
    expect(parsed.id).toBe("reply");
    expect(parsed.threadId).toBe(threadId);
    expect(parsed.author).toMatchObject({
      userName: "alice",
      fullName: "Alice",
      isBot: "unknown",
      isMe: false,
    });
    expect(parsed.metadata.edited).toBe(true);
    expect(
      adapter.parseMessage(
        message({ body: undefined, isDM: true, actorId: "bot" })
      )
    ).toMatchObject({
      text: "",
      threadId: "chatto:room:dm:",
      author: { isMe: true, isBot: true },
    });
  });

  it("sends authenticated Connect requests, edits, reactions, typing and deletes", async () => {
    const { adapter, fetch } = setup(() => ({
      message: message({ id: "sent" }),
    }));
    expect(
      await adapter.postMessage(threadId, { markdown: "**Hello**" })
    ).toMatchObject({ id: "sent", threadId });
    const [url, init] = fetch.mock.calls[0];
    expect(url).toBe(
      "https://chat.example.com/api/connect/chatto.api.v1.MessageService/CreateMessage"
    );
    expect(init).toMatchObject({
      method: "POST",
      redirect: "error",
      headers: {
        Authorization: "Bearer test-private-token",
        "Connect-Protocol-Version": "1",
      },
    });
    expect(JSON.parse(String(init?.body))).toEqual({
      roomId: "room",
      threadRootEventId: "root",
      body: "**Hello**",
    });
    await adapter.editMessage(threadId, "sent", {
      ast: parseMarkdown("Edited"),
    });
    await adapter.addReaction(threadId, "sent", emoji.thumbs_up);
    await adapter.removeReaction(threadId, "sent", ":heart:");
    await adapter.startTyping(threadId);
    await adapter.deleteMessage(threadId, "sent");
    const bodies = fetch.mock.calls.map(([, options]) =>
      JSON.parse(String(options?.body))
    );
    expect(bodies[1]).toEqual({
      roomId: "room",
      eventId: "sent",
      body: "Edited",
    });
    expect(bodies[2]).toEqual({
      roomId: "room",
      messageEventId: "sent",
      emoji: "thumbsup",
    });
    expect(bodies[3].emoji).toBe("heart");
    expect(bodies[4]).toEqual({ roomId: "room", threadRootEventId: "root" });
    expect(bodies[5]).toEqual({ roomId: "room", eventId: "sent" });
  });

  it("rejects unsupported uploads instead of silently dropping them", async () => {
    const { adapter, fetch } = setup();
    await expect(
      adapter.postMessage(threadId, {
        markdown: "File",
        files: [{ filename: "x.txt", data: Buffer.from("x") }],
      })
    ).rejects.toThrow("not supported");
    expect(fetch).not.toHaveBeenCalled();
    expect((await adapter.handleWebhook()).status).toBe(405);
  });

  it.each([401, 403, 500])("sanitizes HTTP %s errors", async (status) => {
    const adapter = createChattoAdapter({
      ...config,
      fetch: vi
        .fn()
        .mockResolvedValue(new Response("test-private-token", { status })),
    });
    await expect(adapter.postMessage(threadId, "hello")).rejects.toThrow(
      String(status)
    );
    await expect(adapter.postMessage(threadId, "hello")).rejects.not.toThrow(
      "test-private-token"
    );
  });

  it("sanitizes transport errors", async () => {
    const adapter = createChattoAdapter({
      ...config,
      fetch: vi.fn().mockRejectedValue(new Error("test-private-token")),
    });
    await expect(adapter.postMessage(threadId, "hello")).rejects.toThrow(
      "Request failed"
    );
    await expect(adapter.postMessage(threadId, "hello")).rejects.not.toThrow(
      "test-private-token"
    );
  });

  it("does not expose malformed successful response bodies", async () => {
    const adapter = createChattoAdapter({
      ...config,
      fetch: vi
        .fn()
        .mockResolvedValue(new Response("test-private-token", { status: 200 })),
    });
    await expect(adapter.postMessage(threadId, "hello")).rejects.toThrow(
      "Invalid JSON"
    );
    await expect(adapter.postMessage(threadId, "hello")).rejects.not.toThrow(
      "test-private-token"
    );
  });

  it("recognizes hyphenated logins and renders Markdown", () => {
    const adapter = createChattoAdapter({ ...config, userName: "atlas-bot" });
    expect(
      adapter.parseMessage(message({ body: "Hi @atlas-bot" })).isMention
    ).toBe(true);
    expect(
      adapter.parseMessage(message({ body: "Hi @atlas-bot-other" })).isMention
    ).toBe(false);
    expect(adapter.renderFormatted(parseMarkdown("**hello**"))).toBe(
      "**hello**"
    );
  });

  it("rejects polling before initialization and malformed timeline responses", async () => {
    const { adapter } = setup();
    await expect(adapter.poll()).rejects.toThrow("Initialize");
    await expect(adapter.fetchMessages(threadId)).rejects.toThrow(
      "no timeline page"
    );
  });

  it("paginates backward and starts cursorless forward reads at the oldest page", async () => {
    const { adapter, fetch } = setup((_path, body) =>
      body.before === "older"
        ? page([message({ id: "old" })], {
            endCursor: "old-end",
            hasNewer: true,
          })
        : page([message({ id: "new" })], {
            startCursor: "older",
            hasOlder: true,
          })
    );
    const backward = await adapter.fetchMessages("chatto:room:dm:");
    expect(backward.messages.map((m) => m.id)).toEqual(["new"]);
    expect(backward.nextCursor).toBe("older");
    const forward = await adapter.fetchMessages("chatto:room:dm:", {
      direction: "forward",
      limit: 10,
    });
    expect(forward.messages.map((m) => m.id)).toEqual(["old"]);
    expect(forward.nextCursor).toBe("old-end");
    await adapter.fetchMessages(threadId, {
      direction: "forward",
      cursor: "old-end",
    });
    expect(JSON.parse(String(fetch.mock.lastCall?.[1]?.body))).toMatchObject({
      after: "old-end",
      threadRootEventId: "root",
    });
  });

  it("fails on repeated pagination cursors", async () => {
    const { adapter } = setup(() =>
      page([], { startCursor: "same", hasOlder: true })
    );
    await expect(
      adapter.fetchMessages(threadId, { direction: "forward" })
    ).rejects.toThrow("pagination cursor");
  });

  it("finds replies on old roots beyond the newest page, skips self and deduplicates echoes", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(now));
    const { adapter } = setup((path, body) => {
      if (path === "ListRooms") {
        return { rooms: [{ room: { id: "room", kind: "ROOM_KIND_CHANNEL" } }] };
      }
      if (path === "GetThreadEvents") {
        return page([
          message({ id: "reply", threadRootEventId: "old" }),
          message({ id: "self", actorId: "bot" }),
        ]);
      }
      if (body.before) {
        return page([
          message({
            id: "old",
            createdAt: "2025-01-01T00:00:00Z",
            thread: { threadRootEventId: "old", lastReplyAt: now },
          }),
        ]);
      }
      return page(
        [
          message({
            id: "echo",
            echoOfEventId: "reply",
            echoFromThreadRootEventId: "old",
          }),
        ],
        { hasOlder: true, startCursor: "older" }
      );
    });
    const state = createMockState();
    const chat = createMockChatInstance({ state });
    await adapter.initialize(chat);
    await Promise.all([adapter.poll(), adapter.poll()]);
    expect(chat.processMessage).toHaveBeenCalledTimes(1);
    expect(chat.processMessage).toHaveBeenCalledWith(
      adapter,
      "chatto:room:channel:old",
      expect.objectContaining({ id: "reply" })
    );
    expect(state.set).toHaveBeenCalledWith(
      expect.stringContaining("chatto:poll:"),
      Date.parse(now)
    );
  });

  it("does not advance progress on failed delivery and retries on the next poll", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(now));
    const { adapter } = setup((path) =>
      path === "ListRooms"
        ? { rooms: [{ room: { id: "room", kind: 2 } }] }
        : page([message()])
    );
    const chat = createMockChatInstance();
    vi.mocked(chat.processMessage).mockRejectedValueOnce(
      new Error("handler failed")
    );
    await adapter.initialize(chat);
    await expect(adapter.poll()).rejects.toThrow("handler failed");
    expect(chat.getState().set).not.toHaveBeenCalled();
    await adapter.poll();
    expect(chat.processMessage).toHaveBeenCalledTimes(2);
    expect(chat.processMessage).toHaveBeenLastCalledWith(
      adapter,
      "chatto:room:dm:",
      expect.anything()
    );
  });

  it("restores the polling watermark after restart and rejects unavailable rooms", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(now));
    const state = createMemoryState();
    await state.connect();
    const handler = (path: string) =>
      path === "ListRooms"
        ? { rooms: [{ room: { id: "room", kind: 1 } }] }
        : page([message()]);
    const first = setup(handler).adapter;
    await first.initialize(createMockChatInstance({ state }));
    await first.poll();
    vi.setSystemTime(new Date("2026-01-01T00:01:00Z"));
    const second = setup(handler).adapter;
    const chat = createMockChatInstance({ state });
    await second.initialize(chat);
    await second.poll();
    expect(chat.processMessage).toHaveBeenCalledTimes(1);
    const missing = setup(() => ({ rooms: [] })).adapter;
    await missing.initialize(chat);
    await expect(missing.poll()).rejects.toThrow("not visible");
  });

  it("delivers polled mentions and DMs once through real SDK routing", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(now));
    const transport = setup((path, body) => {
      if (path === "ListRooms") {
        return {
          rooms: [
            { room: { id: "room", kind: 1 } },
            { room: { id: "private", kind: 2 } },
          ],
        };
      }
      return page([
        message({
          id: String(body.roomId),
          roomId: String(body.roomId),
          body: body.roomId === "room" ? "@atlas help" : "hello privately",
        }),
      ]);
    });
    const adapter = createChattoAdapter({
      ...config,
      roomIds: ["room", "private"],
      fetch: transport.fetch,
    });
    const bot = new Chat({
      userName: "atlas",
      adapters: { chatto: adapter },
      state: createMemoryState(),
    });
    const mentions = vi.fn();
    const dms = vi.fn();
    bot.onNewMention(mentions);
    bot.onDirectMessage(dms);
    await bot.initialize();
    await adapter.poll();
    await adapter.poll();
    expect(mentions).toHaveBeenCalledTimes(1);
    expect(dms).toHaveBeenCalledTimes(1);
    expect(dms.mock.calls[0][0].isDM).toBe(true);
    await bot.shutdown();
  });

  it("routes a mention and subscribed reply through the real Chat SDK", async () => {
    const { adapter, fetch } = setup(() => ({
      message: message({ id: "sent", actorId: "bot" }),
    }));
    const bot = new Chat({
      userName: "atlas",
      adapters: { chatto: adapter },
      state: createMemoryState(),
    });
    const onMention = vi.fn(async (thread) => {
      await thread.subscribe();
      await thread.post("I can help.");
    });
    const onReply = vi.fn(async (thread) => {
      await thread.post("Working on it.");
    });
    bot.onNewMention(onMention);
    bot.onSubscribedMessage(onReply);
    await bot.initialize();
    await bot.processMessage(
      adapter,
      threadId,
      adapter.parseMessage(message())
    );
    await bot.processMessage(
      adapter,
      threadId,
      adapter.parseMessage(
        message({
          id: "reply",
          body: "Please implement it",
          threadRootEventId: "root",
        })
      )
    );
    expect(onMention).toHaveBeenCalledTimes(1);
    expect(onReply).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledTimes(2);
    await bot.shutdown();
  });
});
