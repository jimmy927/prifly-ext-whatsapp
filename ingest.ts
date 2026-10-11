/**
 * Feeds the message store from a socket's events: the history sync, new
 * messages, chats and contacts. Nothing here talks to WhatsApp.
 */

import { parseMessage, seconds } from "./message";
import type { MessageStore } from "./store";
import type { Codec, RawChat, RawContact, RawMessage, WaSocket } from "./types";

export type IngestHooks = {
  /** Something changed that a chip may show. */
  changed(): void;
  /** A history sync arrived: what `whatsapp_thread` waits for. */
  history(): void;
  log(event: string, fields?: Record<string, string | number | boolean | null>): void;
};

type Context = { store: () => MessageStore | null; codec: Codec; hooks: IngestHooks };

function storeChat(store: MessageStore, chat: RawChat): void {
  if (chat.id === undefined || chat.id === null) return;
  store.upsertChat({
    jid: chat.id,
    ...(chat.name === undefined || chat.name === null ? {} : { name: chat.name }),
    ...(chat.unreadCount === undefined || chat.unreadCount === null
      ? {}
      : { unread: Math.max(0, chat.unreadCount) }),
    ...(chat.conversationTimestamp === undefined || chat.conversationTimestamp === null
      ? {}
      : { lastTs: seconds(chat.conversationTimestamp) }),
  });
}

function storeContact(store: MessageStore, contact: RawContact): void {
  if (contact.id === undefined || contact.id === null) return;
  store.upsertContact({
    jid: contact.id,
    name: contact.name ?? contact.verifiedName ?? "",
    notify: contact.notify ?? "",
  });
}

function storeMessages(
  context: Context,
  store: MessageStore,
  messages: RawMessage[],
  incoming: boolean,
): void {
  for (const raw of messages) {
    const message = parseMessage(raw, context.codec.stringify);
    if (message !== null) store.upsertMessage(message, incoming && !message.fromMe);
  }
}

/** Subscribes to `sock`'s events. A handler that throws is logged, never raised into the socket. */
export function ingest(sock: WaSocket, context: Context): void {
  const guard =
    <T>(name: string, handle: (store: MessageStore, data: T) => void) =>
    (data: T) => {
      const store = context.store();
      if (store === null) return;
      try {
        handle(store, data);
        context.hooks.changed();
      } catch (caught) {
        context.hooks.log("ingest_failed", {
          event: name,
          message: caught instanceof Error ? caught.message : String(caught),
        });
      }
    };

  sock.ev.on(
    "messaging-history.set",
    guard("messaging-history.set", (store, data) => {
      for (const chat of data.chats) storeChat(store, chat);
      for (const contact of data.contacts) storeContact(store, contact);
      storeMessages(context, store, data.messages, false);
      context.hooks.history();
    }),
  );
  sock.ev.on(
    "messages.upsert",
    guard("messages.upsert", (store, data) => {
      // "notify" is a message that arrived live; "append" is one the phone had while we were away.
      storeMessages(context, store, data.messages, data.type === "notify");
    }),
  );
  sock.ev.on(
    "chats.upsert",
    guard("chats.upsert", (store, data) => {
      for (const each of data) storeChat(store, each);
    }),
  );
  sock.ev.on(
    "chats.update",
    guard("chats.update", (store, data) => {
      for (const each of data) storeChat(store, each);
    }),
  );
  sock.ev.on(
    "contacts.upsert",
    guard("contacts.upsert", (store, data) => {
      for (const each of data) storeContact(store, each);
    }),
  );
  sock.ev.on(
    "contacts.update",
    guard("contacts.update", (store, data) => {
      for (const each of data) storeContact(store, each);
    }),
  );
}
