/**
 * The reading tools `whatsapp_chats` and `whatsapp_thread`, and what the other
 * tools share: finding the chat a session means, and where files for a
 * session go. Reading comes from our own store, asking the phone for older
 * messages when it runs out. The other tools are in `export.ts`, `inbox.ts`,
 * `send.ts` and `link-tool.ts`.
 */

import { join } from "node:path";
import type { ExtensionTool, ExtensionToolContext } from "@prifly/extension-api";
import { safeName, saveMedia } from "./media";
import { preview, stamp, threadMarkdown } from "./message";
import type { MessageStore } from "./store";
import type { RawMessage } from "./types";
import type { WhatsApp } from "./whatsapp";

/** How long to wait for the phone's answer to a history request. */
export const HISTORY_WAIT_MS = 15_000;
/** How many older messages one history request asks for. */
export const HISTORY_BATCH = 50;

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

export const text = (value: unknown): string => (typeof value === "string" ? value : "");
export const count = (value: unknown, fallback: number, max: number): number =>
  typeof value === "number" && value >= 1 ? Math.min(Math.floor(value), max) : fallback;

/**
 * Where files for the calling session go: `<scratchpad>/whatsapp`, or, when
 * prifly cannot say where the session's scratchpad is, `<extension folder>/<fallback>`.
 */
export function sessionFolder(wa: WhatsApp, ctx: ExtensionToolContext, fallback: string): string {
  try {
    return join(ctx.scratchpad, "whatsapp");
  } catch {
    return join(wa.api.folder, fallback);
  }
}

/** Where media of the chat `jid` goes for a session: its scratchpad, else the extension's own folder. */
export function mediaFolder(wa: WhatsApp, ctx: ExtensionToolContext, jid: string): string {
  return join(sessionFolder(wa, ctx, "media"), safeName(jid));
}

export function chatsTool(wa: WhatsApp): ExtensionTool {
  return {
    name: "whatsapp_chats",
    description:
      "Lists the reader's recent WhatsApp chats (name, chat id, last message, time, unread), newest first, people and groups. `query` narrows by name or number. The chat id (the jid) is what whatsapp_send takes.",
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
          const kind = chat.isGroup ? " (group)" : "";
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
    await wa.requireSocket().fetchMessageHistory(HISTORY_BATCH, raw.key, oldest.ts * 1000);
  } catch (caught) {
    wa.api.log("history_failed", {
      message: caught instanceof Error ? caught.message : String(caught),
    });
  }
  const arrived = await arrival;
  if (arrived === null || store.oldest(jid)?.id === oldest.id) wa.exhausted.add(jid);
}

export function threadTool(wa: WhatsApp): ExtensionTool {
  return {
    name: "whatsapp_thread",
    description:
      "Reads one WhatsApp chat as Markdown, oldest message first. Pictures and files are saved to disk and their paths are in the text: open them with Read. Each line ends with the message's id. `before` (ISO time or epoch seconds) pages back; when the local store runs out it asks the phone for older messages. For a whole conversation use whatsapp_export.",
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
      wa.onChange(false);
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
