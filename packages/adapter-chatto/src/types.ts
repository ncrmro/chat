/** Configuration for an authenticated Chatto bot. */
export interface ChattoAdapterConfig {
  /** Chatto origin, for example https://chat.example.com. */
  baseUrl: string;
  /** Native Chatto bot bearer token. */
  botToken: string;
  botUserId: string;
  /** Fetch implementation, for testing or custom transport. */
  fetch?: typeof globalThis.fetch;
  /** Explicit room allowlist, including any direct message rooms to poll. */
  roomIds: string[];
  /** Per-request timeout in milliseconds. Defaults to 20 seconds. */
  timeoutMs?: number;
  /** Bot login used in @mentions, without the @ prefix. */
  userName: string;
}

export interface ChattoThreadId {
  isDM: boolean;
  roomId: string;
  rootId: string;
}

export interface ChattoMessage {
  actorId: string;
  attachments?: unknown[];
  body?: string;
  createdAt: string;
  deletedAt?: string;
  echoFromThreadRootEventId?: string;
  echoOfEventId?: string;
  id: string;
  roomId: string;
  thread?: { threadRootEventId: string; lastReplyAt?: string };
  threadRootEventId?: string;
  updatedAt?: string;
}

/** Native message with room and author context supplied by the adapter. */
export interface ChattoRawMessage extends ChattoMessage {
  isDM?: boolean;
  user?: { login?: string; displayName?: string };
}

export interface ChattoEventPage {
  endCursor?: string;
  events?: { messagePosted?: { message?: ChattoMessage } }[];
  hasNewer?: boolean;
  hasOlder?: boolean;
  includes?: {
    users?: Record<string, { login?: string; displayName?: string }>;
  };
  startCursor?: string;
}
