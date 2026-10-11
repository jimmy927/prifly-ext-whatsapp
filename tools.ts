/**
 * The three MCP tools sessions see: `whatsapp_chats`, `whatsapp_thread` and
 * `whatsapp_send`. Reading comes from our own store (asking the phone for older
 * messages when it runs out); sending is always a draft the reader approves,
 * then goes through the pacing queue.
 */

import { join } from "node:path";
import type { ExtensionTool, ExtensionToolContext } from "@prifly/extension-api";
import { safeName, saveMedia } from "./media";
import { preview, type StoredMessage, stamp, threadMarkdown } from "./message";
import { isGroupJid, type MessageStore } from "./store";
import type { RawMessage } from "./types";
import type { WhatsApp } from "./whatsapp";

/** A send that would wait longer than this is reported as queued rather than awaited. */
const AWAIT_SEND_MS = 90_000;
const HISTORY_WAIT_MS = 15_000;

/** The chat the session means: a jid, a phone number, or part of a name. */
export function resolveChat(store: MessageStore, query: string): string {
  const wanted = query.trim();
  if (wanted === "") throw new Error("Say which chat: a name, a phone number or a jid.");
  if (wanted.includes("@")) return wanted;
  const digits = wanted.replace(/\D/g, "");
  if (digits.length >= 7 && /^[+\d\s()-]+$/.test(wanted)) return `${digits}@s.whatsapp.net`;
  const found = store.recentChats(wanted, 6);
  const exact = found.filter((chat) => chat.name.toLowerCase() === wanted.toLowerCase());
  const only = exact.length === 1 ? exact : found;
  const [first] = only;
  if (first === undefined) throw new Error(`No chat matches "${wanted}". Try whatsapp_chats.`);
  if (only.length > 1) {
    const names = only.map((chat) => `${chat.name} (${chat.jid})`).join("; ");
    throw new Error(`"${wanted}" matches several chats: ${names}. Use the jid.`);
  }
  return first.jid;
}

/** `before` as seconds: an ISO date or time, or epoch seconds or milliseconds. */
export function parseBefore(before: unknown): number | undefined {
  if (before === undefined || before === null || before === "") return undefined;
  const number = typeof before === "number" ? before : Number(before);
  if (Number.isFinite(number)) return number > 1e11 ? Math.floor(number / 1000) : number;
  const date = Date.parse(String(before));
  if (Number.isNaN(date)) throw new Error(`before: cannot read "${String(before)}" as a time.`);
  return Math.floor(date / 1000);
}

const text = (value: unknown): string => (typeof value === "string" ? value : "");
const count = (value: unknown, fallback: number, max: number): number =>
  typeof value === "number" && value >= 1 ? Math.min(Math.floor(value), max) : fallback;

/** Where media for a session goes: its scratchpad, else the extension's own folder. */
function mediaFolder(wa: WhatsApp, ctx: ExtensionToolContext, jid: string): string {
  try {
    return join(ctx.scratchpad, "whatsapp", safeName(jid));
  } catch {
    return join(wa.api.folder, "media", safeName(jid));
  }
}

export function chatsTool(wa: WhatsApp): ExtensionTool {
  return {
    name: "whatsapp_chats",
    description:
      "Lists the reader's recent WhatsApp chats (name, jid, last message, time, unread), newest first. `query` narrows by name or number.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Part of a name or number" },
        limit: { type: "number", description: "How many chats, default 20" },
      },
      additionalProperties: false,
    },
    call: async (args) => {
      const store = wa.requireStore();
      const chats = store.recentChats(text(args["query"]), count(args["limit"], 20, 100));
      if (chats.length === 0) return "No chats found.";
      return chats
        .map((chat) => {
          const unseen = chat.unseen > 0 ? ` · ${chat.unseen} new` : "";
          const unread = chat.unread > 0 ? ` · ${chat.unread} unread on the phone` : "";
          const kind = chat.isGroup ? " (group, read-only)" : "";
          return `- **${chat.name}**${kind} \`${chat.jid}\` · ${stamp(chat.lastTs)} UTC${unseen}${unread}\n  ${preview({ text: chat.lastText, media: "" })}`;
        })
        .join("\n");
    },
  };
}

/** Asks the phone for messages older than the oldest we hold, and waits for them. */
async function askPhoneForOlder(wa: WhatsApp, store: MessageStore, jid: string): Promise<void> {
  const oldest = store.oldest(jid);
  if (oldest === null || wa.state !== "connected" || wa.exhausted.has(jid)) return;
  if (!wa.history.take()) return;
  const raw = wa.mediaTarget().codec.parse(oldest.raw) as RawMessage;
  if (raw.key === undefined || raw.key === null) return;
  const arrival = wa.waitForHistory(HISTORY_WAIT_MS);
  try {
    await wa.requireSocket().fetchMessageHistory(50, raw.key, oldest.ts);
  } catch (caught) {
    wa.api.log("history_failed", {
      message: caught instanceof Error ? caught.message : String(caught),
    });
  }
  const arrived = await arrival;
  if (!arrived || store.oldest(jid)?.id === oldest.id) wa.exhausted.add(jid);
}

export function threadTool(wa: WhatsApp): ExtensionTool {
  return {
    name: "whatsapp_thread",
    description:
      "Reads one WhatsApp chat as Markdown, oldest message first. Pictures and files are saved to disk and their paths are in the text: open them with Read. `before` (ISO time or epoch seconds) pages back; when the local store runs out it asks the phone for older messages.",
    inputSchema: {
      type: "object",
      properties: {
        chat: { type: "string", description: "A name, phone number or jid" },
        limit: { type: "number", description: "How many messages, default 30, at most 200" },
        before: { type: "string", description: "Only messages before this time" },
        media: { type: "boolean", description: "Save pictures and files, default true" },
      },
      required: ["chat"],
      additionalProperties: false,
    },
    call: async (args, ctx) => {
      const store = wa.requireStore();
      const jid = resolveChat(store, text(args["chat"]));
      const limit = count(args["limit"], 30, 200);
      const before = parseBefore(args["before"]);
      let messages = store.thread(jid, limit, before);
      if (messages.length < limit) {
        await askPhoneForOlder(wa, store, jid);
        messages = store.thread(jid, limit, before);
      }
      const files =
        args["media"] === false
          ? new Map<string, string>()
          : await saveMedia(wa.mediaTarget(), mediaFolder(wa, ctx, jid), messages);
      store.markSeen(jid);
      wa.onChange();
      if (messages.length === 0)
        return `No messages in ${store.nameOf(jid)} (${jid}) in the store.`;
      const name = store.nameOf(jid);
      return threadMarkdown(
        `${name} (${jid})`,
        messages,
        files,
        (message) => message.senderName || store.nameOf(message.sender),
      );
    },
  };
}

function lastThree(store: MessageStore, jid: string): string {
  return store
    .thread(jid, 3)
    .map(
      (message: StoredMessage) =>
        `${message.fromMe ? "Me" : store.nameOf(jid)}: ${preview(message, 200)}`,
    )
    .join("\n");
}

/** The quoted message for `reply_to`, or why there is none. */
function quotedFor(wa: WhatsApp, store: MessageStore, jid: string, id: string): RawMessage {
  const found = store.message(jid, id);
  if (found === null)
    throw new Error(`reply_to: no message ${id} in this chat. See whatsapp_thread.`);
  return wa.mediaTarget().codec.parse(found.raw) as RawMessage;
}

export function sendTool(wa: WhatsApp): ExtensionTool {
  return {
    name: "whatsapp_send",
    description:
      "Drafts a WhatsApp reply in an existing one-to-one chat. The reader sees the draft, may edit it, and it is sent only when they click Send; if they cancel, nothing is sent. Sending is paced (one at a time, spaced out, capped per hour and day). Never a first message to someone, never several recipients, never a group.",
    inputSchema: {
      type: "object",
      properties: {
        chat: { type: "string", description: "A name, phone number or jid of an existing chat" },
        text: { type: "string", description: "The draft" },
        reply_to: { type: "string", description: "The id of a message to quote" },
      },
      required: ["chat", "text"],
      additionalProperties: false,
    },
    call: async (args, ctx) => {
      const store = wa.requireStore();
      const jid = resolveChat(store, text(args["chat"]));
      if (isGroupJid(jid)) throw new Error("Not sent: WhatsApp groups are read-only here.");
      if (store.messageCount(jid) === 0) {
        throw new Error(
          `Not sent: there are no earlier messages with ${jid}; prifly never starts a conversation.`,
        );
      }
      const replyTo = text(args["reply_to"]);
      const quoted = replyTo === "" ? undefined : quotedFor(wa, store, jid, replyTo);
      wa.preflightSend();
      const name = store.nameOf(jid);
      const edited = await wa.api.dialog({
        sessionId: ctx.session,
        title: `Send to ${name} on WhatsApp`,
        description: lastThree(store, jid),
        text: text(args["text"]),
        confirm: "Send",
      });
      if (edited === null) return "Not sent: the reader cancelled.";
      if (edited.trim() === "") return "Not sent: the message was empty.";
      return await sendApproved(wa, ctx, { jid, name, text: edited.trim(), quoted });
    },
  };
}

async function sendApproved(
  wa: WhatsApp,
  ctx: ExtensionToolContext,
  send: { jid: string; name: string; text: string; quoted: RawMessage | undefined },
): Promise<string> {
  const { etaMs, sent } = wa.queueSend(send.jid, send.text, send.quoted);
  const seconds = Math.max(1, Math.round(etaMs / 1000));
  const queued = `Queued for ${send.name}: it goes out in about ${seconds} s, paced like a person typing.`;
  if (etaMs > AWAIT_SEND_MS) {
    sent.catch((caught) => wa.api.log("send_failed", { message: String(caught) }));
    return queued;
  }
  const aborted = new Promise<null>((resolve) =>
    ctx.signal.addEventListener("abort", () => resolve(null)),
  );
  const id = await Promise.race([sent, aborted]);
  return id === null ? queued : `${queued} Sent to ${send.name}. Message id: ${id}`;
}
