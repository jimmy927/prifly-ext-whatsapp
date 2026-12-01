/**
 * The small slice of Baileys this extension uses, written as our own types so
 * that only `socket.ts` needs the library. A real socket is cast to `WaSocket`
 * there; a test hands in a fake of the same shape.
 */

import type { ConfirmSpec, ExtensionApi } from "@prifly/extension-api";

/** A picture shown on a confirm card. */
export type CardImage = { mimeType: string; bytes: Uint8Array; name?: string };

/**
 * A confirm card with `images` (drawn on the card), which the published
 * `@prifly/extension-api` does not declare yet. A prifly that does not know
 * the field ignores it.
 */
export type CardSpec = ConfirmSpec & { images?: CardImage[] };

/**
 * prifly's api with `confirmEdit` (feature "confirm-edit"), which the published
 * `@prifly/extension-api` does not declare yet: `confirm` with `content` drawn
 * as an editable text area. Confirm answers the text as the reader left it;
 * null is whatever `confirm` would answer false to.
 */
export type EditableApi = ExtensionApi & {
  confirm?(spec: CardSpec): Promise<boolean>;
  confirmEdit?(spec: CardSpec & { content: string }): Promise<string | null>;
};

/** A message as Baileys hands it over; only the fields we read, all loosely typed. */
export type RawMessage = {
  key?: {
    remoteJid?: string | null;
    id?: string | null;
    fromMe?: boolean | null;
    participant?: string | null;
    /** The other address of the chat (LID or phone number) when WhatsApp says. */
    remoteJidAlt?: string | null;
    participantAlt?: string | null;
  } | null;
  message?: Record<string, unknown> | null;
  messageTimestamp?: number | string | { toNumber(): number } | null;
  pushName?: string | null;
};

export type RawChat = {
  id?: string | null;
  name?: string | null;
  unreadCount?: number | null;
  conversationTimestamp?: number | string | { toNumber(): number } | null;
};

export type RawContact = {
  id?: string | null;
  name?: string | null;
  notify?: string | null;
  verifiedName?: string | null;
  /** This contact's LID address and phone-number address, when WhatsApp gives both. */
  lid?: string | null;
  phoneNumber?: string | null;
};

export type ConnectionUpdate = {
  connection?: "open" | "close" | "connecting";
  qr?: string;
  lastDisconnect?: { error?: unknown };
  isNewLogin?: boolean;
};

export type WaEvents = {
  "connection.update": ConnectionUpdate;
  "creds.update": Record<string, unknown>;
  "messaging-history.set": {
    chats: RawChat[];
    contacts: RawContact[];
    messages: RawMessage[];
    isLatest?: boolean;
  };
  "messages.upsert": { messages: RawMessage[]; type: string };
  "chats.upsert": RawChat[];
  "chats.update": RawChat[];
  "contacts.upsert": RawContact[];
  "contacts.update": RawContact[];
};

/** What one send carries: a text, or one file with an optional caption (audio has none). */
export type OutgoingContent =
  | { text: string; mentions?: string[] }
  | { image: Buffer; mimetype: string; caption?: string; mentions?: string[] }
  | { video: Buffer; mimetype: string; caption?: string; mentions?: string[] }
  | { audio: Buffer; mimetype: string }
  | { document: Buffer; mimetype: string; fileName: string; caption?: string; mentions?: string[] };

/** One member of a group as its metadata lists it: `id` is the address the group uses, the others the person's other addresses. */
export type GroupParticipant = {
  id: string;
  lid?: string | null;
  phoneNumber?: string | null;
};

export type WaSocket = {
  /** EventEmitter-like. */
  ev: { on<K extends keyof WaEvents>(event: K, handler: (data: WaEvents[K]) => void): unknown };
  sendMessage(
    jid: string,
    content: OutgoingContent,
    options?: { quoted?: RawMessage },
  ): Promise<RawMessage | undefined>;
  requestPairingCode(digits: string): Promise<string>;
  /** Asks the phone for `count` messages older than `oldestKey`; `oldestTimestampMs` is in milliseconds. */
  fetchMessageHistory(
    count: number,
    oldestKey: NonNullable<RawMessage["key"]>,
    oldestTimestampMs: number,
  ): Promise<string>;
  /** The phone-number jid WhatsApp knows for a LID jid, or null. */
  pnForLid(lid: string): Promise<string | null>;
  /** The members of a group, as its metadata lists them. */
  groupParticipants(jid: string): Promise<GroupParticipant[]>;
  presenceSubscribe(jid: string): Promise<void>;
  sendPresenceUpdate(presence: "composing" | "paused", jid?: string): Promise<void>;
  /** Closes the connection but keeps the link. */
  end(error?: Error): void | Promise<void>;
  /** Unlinks this device on the phone's side, then closes. */
  logout(): Promise<void>;
  updateMediaMessage(message: RawMessage): Promise<RawMessage>;
  /** The media of a message, decrypted. */
  downloadMedia(message: RawMessage): Promise<Uint8Array>;
  /**
   * Calls `handler` with the server's ack of each message this device sends:
   * `error` is the code it refused the message with, or null when it took it.
   */
  onAck(handler: (ack: ServerAck) => void): void;
};

/** The server's answer to one sent message. */
export type ServerAck = { id: string; error: string | null };

/** Signal keys by type and id, as Baileys' `SignalKeyStore` reads and writes them. */
export type KeyStore = {
  get(type: string, ids: string[]): Promise<Record<string, unknown>>;
  set(data: Record<string, Record<string, unknown> | undefined>): Promise<void>;
};

/** What Baileys is given to know who we are. */
export type AuthState = { creds: Record<string, unknown>; keys: KeyStore };

/** How Baileys writes its objects (they hold Buffers) as text and back, and the one object it makes. */
export type Codec = {
  stringify(value: unknown): string;
  parse(text: string): unknown;
  initCreds(): Record<string, unknown>;
  /** Some key types need turning back into the library's own class. */
  reviveKey(type: string, value: unknown): unknown;
  /**
   * A parsed stored message as the library's own message class. A stored
   * message holds its bytes as base64 text, its large numbers and enums as
   * text (the protobuf JSON form); this turns them back into bytes, numbers
   * and enum values, so the message can be quoted. The key is kept as stored.
   */
  reviveMessage(value: unknown): RawMessage;
};

/** A WA Web version as WhatsApp reads it: [2, 3000, revision]. */
export type WaVersion = [number, number, number];

export type SocketOptions = {
  auth: AuthState;
  /** The WA Web version to announce; the library's bundled one when left out. */
  version?: WaVersion;
  /** Where the library's own warnings and errors go. */
  log: (event: string, fields?: Record<string, string | number | boolean | null>) => void;
};

export type SocketFactory = (options: SocketOptions) => WaSocket;

/** What `socket.ts` gives once Baileys is loaded. */
export type Runtime = {
  codec: Codec;
  makeSocket: SocketFactory;
  /**
   * The live WA Web version to announce, kept for a few hours; `force` fetches
   * again. Falls back to the library's bundled version when the fetch fails.
   */
  latestVersion(force?: boolean): Promise<WaVersion>;
};
