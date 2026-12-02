import { createHash } from "node:crypto";
import {
  AuthenticationError,
  NetworkError,
  ValidationError,
} from "@chat-adapter/shared";
import {
  type Adapter,
  type AdapterPostableMessage,
  type ChatInstance,
  type EmojiValue,
  type FetchOptions,
  type FetchResult,
  Message,
  parseMarkdown,
  type RawMessage,
  type Root,
  stringifyMarkdown,
  type ThreadInfo,
  toPlainText,
} from "chat";
import type {
  ChattoAdapterConfig,
  ChattoEventPage,
  ChattoRawMessage,
  ChattoThreadId,
} from "./types";

export type {
  ChattoAdapterConfig,
  ChattoEventPage,
  ChattoMessage,
  ChattoRawMessage,
  ChattoThreadId,
} from "./types";

/** Chatto's authenticated Connect API, with explicit polling delivery. */
export class ChattoAdapter
  implements Adapter<ChattoThreadId, ChattoRawMessage>
{
  readonly name = "chatto";
  readonly botUserId: string;
  readonly userName: string;
  private readonly config: ChattoAdapterConfig;
  private readonly baseUrl: string;
  private readonly stateKey: string;
  private chat?: ChatInstance;
  private startedAt = 0;
  private polling?: Promise<void>;

  constructor(config: ChattoAdapterConfig) {
    const url = new URL(config.baseUrl);
    if (
      !["http:", "https:"].includes(url.protocol) ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      url.pathname !== "/"
    ) {
      throw new ValidationError(
        "chatto",
        "baseUrl must be an HTTP(S) origin without credentials"
      );
    }
    if (
      !(
        config.botToken &&
        config.botUserId &&
        config.userName &&
        config.roomIds.length
      )
    ) {
      throw new ValidationError(
        "chatto",
        "botToken, botUserId, userName and roomIds are required"
      );
    }
    this.config = { ...config, roomIds: [...new Set(config.roomIds)] };
    this.baseUrl = url.origin;
    this.botUserId = config.botUserId;
    this.userName = config.userName;
    this.stateKey = `chatto:poll:${createHash("sha256")
      .update(
        JSON.stringify([
          url.origin,
          config.botUserId,
          [...this.config.roomIds].sort(),
        ])
      )
      .digest("hex")}`;
  }

  async initialize(chat: ChatInstance): Promise<void> {
    this.chat = chat;
    this.startedAt = Date.now();
  }

  encodeThreadId(value: ChattoThreadId): string {
    return `chatto:${encodeURIComponent(value.roomId)}:${value.isDM ? "dm" : "channel"}:${encodeURIComponent(value.rootId)}`;
  }

  decodeThreadId(id: string): ChattoThreadId {
    const parts = id.split(":");
    if (
      parts.length !== 4 ||
      parts[0] !== "chatto" ||
      !parts[1] ||
      !["dm", "channel"].includes(parts[2])
    ) {
      throw new ValidationError("chatto", "Invalid Chatto thread ID");
    }
    return {
      roomId: decodeURIComponent(parts[1]),
      isDM: parts[2] === "dm",
      rootId: decodeURIComponent(parts[3]),
    };
  }

  channelIdFromThreadId(id: string): string {
    return this.encodeThreadId({ ...this.decodeThreadId(id), rootId: "" });
  }

  isDM(id: string): boolean {
    return this.decodeThreadId(id).isDM;
  }

  parseMessage(raw: ChattoRawMessage): Message<ChattoRawMessage> {
    const text = raw.body ?? "";
    const id = raw.echoOfEventId || raw.id;
    const rootId =
      raw.echoFromThreadRootEventId ||
      raw.threadRootEventId ||
      (raw.isDM ? "" : id);
    const formatted = parseMarkdown(text);
    const escapedName = this.config.userName.replace(
      /[.*+?^${}()|[\]\\]/g,
      "\\$&"
    );
    const pattern = new RegExp(`(?:^|[^\\w@])@${escapedName}(?![\\w-])`, "i");
    const mentions = (node: Root | Root["children"][number]): boolean => {
      if (node.type === "link" || node.type === "linkReference") {
        return false;
      }
      if (node.type === "text") {
        return pattern.test(node.value);
      }
      return (
        "children" in node && node.children.some((child) => mentions(child))
      );
    };
    const isMention = mentions(formatted);
    return new Message({
      id,
      threadId: this.encodeThreadId({
        roomId: raw.roomId,
        isDM: raw.isDM ?? false,
        rootId,
      }),
      text: toPlainText(formatted),
      formatted,
      raw,
      isMention,
      author: {
        userId: raw.actorId,
        userName: raw.user?.login ?? raw.actorId,
        fullName: raw.user?.displayName ?? raw.user?.login ?? raw.actorId,
        isMe: raw.actorId === this.botUserId,
        isBot: raw.actorId === this.botUserId ? true : "unknown",
      },
      attachments: [],
      metadata: {
        dateSent: new Date(raw.createdAt),
        edited: Boolean(raw.updatedAt),
        ...(raw.updatedAt ? { editedAt: new Date(raw.updatedAt) } : {}),
      },
    });
  }

  private async rpc<T>(
    service: string,
    method: string,
    body: unknown
  ): Promise<T> {
    let response: Response;
    try {
      response = await (this.config.fetch ?? globalThis.fetch)(
        `${this.baseUrl}/api/connect/chatto.api.v1.${service}/${method}`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Connect-Protocol-Version": "1",
            Authorization: `Bearer ${this.config.botToken}`,
          },
          body: JSON.stringify(body),
          redirect: "error",
          signal: AbortSignal.timeout(this.config.timeoutMs ?? 20_000),
        }
      );
    } catch {
      throw new NetworkError("chatto", `Request failed: ${service}/${method}`);
    }
    if (response.status === 401 || response.status === 403) {
      throw new AuthenticationError(
        "chatto",
        `Chatto rejected ${service}/${method} (${response.status})`
      );
    }
    if (!response.ok) {
      throw new NetworkError(
        "chatto",
        `Chatto ${service}/${method} returned HTTP ${response.status}`
      );
    }
    try {
      return (await response.json()) as T;
    } catch {
      throw new NetworkError(
        "chatto",
        `Invalid JSON from ${service}/${method}`
      );
    }
  }

  renderFormatted(content: Root): string {
    return stringifyMarkdown(content).trim();
  }

  private body(message: AdapterPostableMessage): string {
    if (typeof message === "string") {
      return message;
    }
    if (
      ("files" in message && message.files?.length) ||
      ("attachments" in message && message.attachments?.length)
    ) {
      throw new ValidationError(
        "chatto",
        "File uploads and attachments are not supported"
      );
    }
    if ("raw" in message) {
      return message.raw;
    }
    if ("markdown" in message) {
      return message.markdown;
    }
    if ("ast" in message) {
      return stringifyMarkdown(message.ast).trim();
    }
    throw new ValidationError(
      "chatto",
      "Only text and Markdown messages are supported"
    );
  }

  async postMessage(
    threadId: string,
    message: AdapterPostableMessage
  ): Promise<RawMessage<ChattoRawMessage>> {
    const thread = this.decodeThreadId(threadId);
    const result = await this.rpc<{ message: ChattoRawMessage }>(
      "MessageService",
      "CreateMessage",
      {
        roomId: thread.roomId,
        threadRootEventId: thread.rootId || undefined,
        body: this.body(message),
      }
    );
    return {
      id: result.message.id,
      threadId,
      raw: { ...result.message, isDM: thread.isDM },
    };
  }

  async editMessage(
    threadId: string,
    messageId: string,
    message: AdapterPostableMessage
  ): Promise<RawMessage<ChattoRawMessage>> {
    const thread = this.decodeThreadId(threadId);
    const result = await this.rpc<{ message: ChattoRawMessage }>(
      "MessageService",
      "UpdateMessage",
      { roomId: thread.roomId, eventId: messageId, body: this.body(message) }
    );
    return {
      id: result.message.id,
      threadId,
      raw: { ...result.message, isDM: thread.isDM },
    };
  }

  async deleteMessage(threadId: string, messageId: string): Promise<void> {
    await this.rpc("MessageService", "DeleteMessage", {
      roomId: this.decodeThreadId(threadId).roomId,
      eventId: messageId,
    });
  }

  private async reaction(
    method: string,
    threadId: string,
    messageId: string,
    emoji: EmojiValue | string
  ): Promise<void> {
    const name =
      typeof emoji === "string" ? emoji.replace(/^:|:$/g, "") : emoji.name;
    const aliases: Record<string, string> = {
      thumbs_up: "thumbsup",
      thumbs_down: "thumbsdown",
    };
    await this.rpc("MessageService", method, {
      roomId: this.decodeThreadId(threadId).roomId,
      messageEventId: messageId,
      emoji: aliases[name] ?? name,
    });
  }

  addReaction(
    threadId: string,
    messageId: string,
    emoji: EmojiValue | string
  ): Promise<void> {
    return this.reaction("AddReaction", threadId, messageId, emoji);
  }
  removeReaction(
    threadId: string,
    messageId: string,
    emoji: EmojiValue | string
  ): Promise<void> {
    return this.reaction("RemoveReaction", threadId, messageId, emoji);
  }

  async startTyping(threadId: string): Promise<void> {
    const thread = this.decodeThreadId(threadId);
    await this.rpc("RoomService", "UpdateTypingIndicator", {
      roomId: thread.roomId,
      threadRootEventId: thread.rootId || undefined,
    });
  }

  async fetchThread(threadId: string): Promise<ThreadInfo> {
    const thread = this.decodeThreadId(threadId);
    return {
      id: threadId,
      channelId: this.channelIdFromThreadId(threadId),
      isDM: thread.isDM,
      metadata: { roomId: thread.roomId, rootId: thread.rootId },
    };
  }

  private async page(
    thread: ChattoThreadId,
    options: Record<string, unknown>
  ): Promise<ChattoEventPage> {
    const response = await this.rpc<{ page?: ChattoEventPage }>(
      thread.rootId ? "ThreadService" : "RoomService",
      thread.rootId ? "GetThreadEvents" : "GetRoomEvents",
      {
        roomId: thread.roomId,
        ...(thread.rootId ? { threadRootEventId: thread.rootId } : {}),
        ...options,
      }
    );
    if (!response.page) {
      throw new NetworkError("chatto", "Chatto returned no timeline page");
    }
    return response.page;
  }

  private messages(
    page: ChattoEventPage,
    isDM: boolean
  ): Message<ChattoRawMessage>[] {
    return (page.events ?? []).flatMap((event) => {
      const raw = event.messagePosted?.message;
      return raw && !raw.deletedAt
        ? [
            this.parseMessage({
              ...raw,
              isDM,
              user: page.includes?.users?.[raw.actorId],
            }),
          ]
        : [];
    });
  }

  async fetchMessages(
    threadId: string,
    options: FetchOptions = {}
  ): Promise<FetchResult<ChattoRawMessage>> {
    const thread = this.decodeThreadId(threadId);
    const forward = options.direction === "forward";
    let page = await this.page(thread, {
      limit: options.limit ?? 50,
      ...(options.cursor
        ? { [forward ? "after" : "before"]: options.cursor }
        : {}),
    });
    const seen = new Set<string>();
    // Chatto defaults to the newest page; SDK forward reads start at the oldest.
    while (forward && !options.cursor && page.hasOlder) {
      const cursor = this.cursor(page.startCursor, seen);
      page = await this.page(thread, {
        limit: options.limit ?? 50,
        before: cursor,
      });
    }
    const hasMore = forward ? page.hasNewer : page.hasOlder;
    const nextCursor = forward ? page.endCursor : page.startCursor;
    return {
      messages: this.messages(page, thread.isDM),
      nextCursor: hasMore ? nextCursor : undefined,
    };
  }

  private cursor(cursor: string | undefined, seen: Set<string>): string {
    if (!cursor || seen.has(cursor)) {
      throw new NetworkError(
        "chatto",
        "Chatto returned a missing or repeated pagination cursor"
      );
    }
    seen.add(cursor);
    return cursor;
  }

  /** Poll once. Run one poller per bot; concurrent calls on this instance coalesce. */
  poll(): Promise<void> {
    if (!this.polling) {
      this.polling = this.pollOnce().finally(() => {
        this.polling = undefined;
      });
    }
    return this.polling;
  }

  private async pollOnce(): Promise<void> {
    const chat = this.chat;
    if (!chat) {
      throw new ValidationError(
        "chatto",
        "Initialize the Chat instance before polling"
      );
    }
    const end = Date.now();
    const since =
      (await chat.getState().get<number>(this.stateKey)) ?? this.startedAt;
    const directory = await this.rpc<{
      rooms?: { room: { id: string; kind: string | number } }[];
    }>("RoomDirectoryService", "ListRooms", {});
    const delivered = new Set<string>();
    for (const roomId of this.config.roomIds) {
      const room = directory.rooms?.find(
        (entry) => entry.room.id === roomId
      )?.room;
      if (!room) {
        throw new ValidationError(
          "chatto",
          `Configured room is not visible: ${roomId}`
        );
      }
      const isDM = room.kind === "ROOM_KIND_DM" || room.kind === 2;
      const threads = new Set<string>();
      const scan = async (rootId: string): Promise<void> => {
        const seen = new Set<string>();
        let before: string | undefined;
        const pending: Message<ChattoRawMessage>[] = [];
        do {
          const page = await this.page(
            { roomId, isDM, rootId },
            { limit: 100, ...(before ? { before } : {}) }
          );
          for (const message of this.messages(page, isDM)) {
            if (
              !rootId &&
              message.raw.thread &&
              Date.parse(message.raw.thread.lastReplyAt ?? "") >= since - 1000
            ) {
              threads.add(message.raw.thread.threadRootEventId);
            }
            if (
              !message.author.isMe &&
              message.metadata.dateSent.getTime() >= since - 1000 &&
              !delivered.has(message.id)
            ) {
              delivered.add(message.id);
              pending.push(message);
            }
          }
          before = page.hasOlder
            ? this.cursor(page.startCursor, seen)
            : undefined;
        } while (before);
        pending.sort(
          (a, b) =>
            a.metadata.dateSent.getTime() - b.metadata.dateSent.getTime()
        );
        for (const message of pending) {
          await chat.processMessage(this, message.threadId, message);
        }
      };
      // Scan roots beyond the newest page to discover replies on old threads.
      await scan("");
      for (const rootId of threads) {
        await scan(rootId);
      }
    }
    await chat.getState().set(this.stateKey, end);
  }

  handleWebhook(): Promise<Response> {
    return Promise.resolve(
      new Response("Chatto uses authenticated polling", { status: 405 })
    );
  }
}

/** Create a Chatto adapter. Credentials are explicit and never read implicitly. */
export function createChattoAdapter(
  config: ChattoAdapterConfig
): ChattoAdapter {
  return new ChattoAdapter(config);
}
