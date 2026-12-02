# Chatto adapter

Connect Chat SDK bots to a self-hosted [Chatto](https://github.com/chattocorp/chatto) server. This adapter uses Chatto's authenticated Connect API and an explicit polling worker. It does not require a public webhook endpoint.

This private workspace package is under development in the `ncrmro/chat` fork and is not published to npm. It is intentionally excluded from the public adapter catalog and `create-chat-sdk` scaffolding until publication and polling-worker generation are supported. Use it as a workspace dependency in this fork and build it with `pnpm --filter @chat-adapter/chatto... build`.

## Configure a bot

Create a native bot account and token in Chatto. Give it access to the rooms you want it to read. Supply its user ID, login and an explicit list of room IDs. Direct message rooms must also be included in that list.

```typescript
import { setTimeout } from "node:timers/promises";
import { createChattoAdapter } from "@chat-adapter/chatto";
import { createMemoryState } from "@chat-adapter/state-memory";
import { Chat } from "chat";

const chatto = createChattoAdapter({
  baseUrl: process.env.CHATTO_URL!,
  botToken: process.env.CHATTO_BOT_TOKEN!,
  botUserId: process.env.CHATTO_BOT_USER_ID!,
  userName: "atlas",
  roomIds: process.env.CHATTO_ROOM_IDS!.split(","),
});

const bot = new Chat({
  userName: "atlas",
  adapters: { chatto },
  state: createMemoryState(),
});

bot.onNewMention(async (thread, message) => {
  await thread.subscribe();
  await thread.post(`You asked: ${message.text}`);
});

bot.onSubscribedMessage(async (thread) => {
  await thread.post("Thanks for the follow-up.");
});

await bot.initialize();
try {
  while (true) {
    try {
      await chatto.poll();
    } catch (error) {
      console.error("Chatto polling failed", error);
    }
    await setTimeout(2000);
  }
} finally {
  await bot.shutdown();
}
```

Use a persistent Chat SDK state adapter in production so subscriptions, deduplication and the polling watermark survive process restarts. Run one worker per bot and room allowlist. Concurrent calls to `poll()` on the same instance share the in-flight operation.

## Supported operations

| Operation | Support |
| --- | --- |
| Channel mentions and thread replies | Yes |
| Direct messages | Yes, for configured DM rooms |
| Text, Markdown and Markdown AST output | Yes |
| Message history | Forward and backward pagination |
| Message edits and deletion | Yes |
| Add and remove reactions | Yes, using Chatto emoji shortcodes |
| Typing indicators | Yes |
| Incoming reaction, edit or delete events | Not yet |
| File uploads, cards, buttons and modals | Not yet |
| Incoming attachments | Available in `message.raw.attachments`; not normalized |
| Public webhooks | No; returns HTTP 405 |

Channel and DM classification comes from Chatto's room directory. Channel echoes are normalized to the original message and thread IDs. Other authors' bot status is unknown because the user records returned by this API do not identify bots.

## Polling behavior

On first initialization, the worker starts at the current time rather than replaying the room's history. It stores a watermark in Chat SDK state after a successful scan, with a one-second overlap handled by Chat SDK message deduplication. Keep the worker and server clocks synchronized. Changing the origin, bot ID or room allowlist creates a separate watermark.

Each scan traverses the room's history to discover activity on older threads, then reads threads with recent replies. This favors completeness for small development and evaluation environments; it is not an efficient ingestion strategy for large rooms. Polling consumes message-posted events only. A failed scan leaves its watermark unchanged. Chat SDK records message IDs before invoking handlers, so polling again does not guarantee that a failed handler runs again. Implement retries for external operations in your handler or job queue; this is not an exactly-once transaction with external side effects.

Requests use a 20-second timeout by default and reject HTTP redirects to avoid forwarding credentials. Set `timeoutMs` to change the timeout or inject `fetch` for a custom transport. Authentication and transport errors omit server response bodies.

The implementation follows the Chatto v1 protobuf definitions in commit `4e3cc7a0eda6bf963b1f2b92cdaea8c99c31bbfd`. Tests cover the transport contract and real Chat SDK handler routing; they do not require a live server.
