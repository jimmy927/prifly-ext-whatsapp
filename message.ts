/**
 * Messages as the store keeps them, read out of Baileys' nested message objects,
 * and written as Markdown for a session to read.
 */

import type { RawMessage } from "./types";

export type MediaKind = "image" | "video" | "audio" | "document" | "sticker";

export type StoredMessage = {
  jid: string;
  id: string;
  fromMe: boolean;
  /** Who said it: the jid of the sender (the other person in a one-to-one chat). */
  sender: string;
  senderName: string;
  /** Seconds since the epoch. */
  ts: number;
  text: string;
  media: MediaKind | "";
  mime: string;
  size: number;
  fileName: string;
  /** The message as Baileys gave it, serialized: what a download or a quote needs. */
  raw: string;
};

type Obj = Record<string, unknown>;

const obj = (value: unknown): Obj | null =>
  value !== null && typeof value === "object" ? (value as Obj) : null;
const str = (value: unknown): string => (typeof value === "string" ? value : "");
const num = (value: unknown): number => {
  if (typeof value === "number") return value;
  if (typeof value === "string") return Number(value) || 0;
  const long = obj(value);
  return typeof long?.["toNumber"] === "function" ? (long["toNumber"] as () => number)() : 0;
};

/** The wrappers a message can sit in (disappearing, view once, edited). */
const WRAPPERS = [
  "ephemeralMessage",
  "viewOnceMessage",
  "viewOnceMessageV2",
  "viewOnceMessageV2Extension",
  "documentWithCaptionMessage",
  "editedMessage",
];

/** The message proper, with its wrappers taken off. */
export function unwrap(message: Obj): Obj {
  let current = message;
  for (let depth = 0; depth < 4; depth++) {
    const inner = WRAPPERS.map((name) => obj(obj(current[name])?.["message"])).find(
      (found) => found !== null && found !== undefined,
    );
    if (inner === null || inner === undefined) return current;
    current = inner;
  }
  return current;
}

const MEDIA: { field: string; kind: MediaKind }[] = [
  { field: "imageMessage", kind: "image" },
  { field: "videoMessage", kind: "video" },
  { field: "audioMessage", kind: "audio" },
  { field: "documentMessage", kind: "document" },
  { field: "stickerMessage", kind: "sticker" },
];

type Content = Pick<StoredMessage, "text" | "media" | "mime" | "size" | "fileName">;

/** What the message says and carries; null for the kinds that are not messages to a reader (reactions, protocol notices). */
export function contentOf(message: Obj): Content | null {
  const body = unwrap(message);
  for (const { field, kind } of MEDIA) {
    const part = obj(body[field]);
    if (part === null) continue;
    return {
      text: str(part["caption"]),
      media: kind,
      mime: str(part["mimetype"]),
      size: num(part["fileLength"]),
      fileName: str(part["fileName"]),
    };
  }
  const text = str(body["conversation"]) || str(obj(body["extendedTextMessage"])?.["text"]);
  if (text !== "") return { text, media: "", mime: "", size: 0, fileName: "" };
  return null;
}

/** Seconds since the epoch of a raw timestamp. */
export function seconds(value: RawMessage["messageTimestamp"]): number {
  return num(value);
}

/** A message ready to store, or null when it is not one worth keeping. */
export function parseMessage(
  raw: RawMessage,
  serialize: (value: unknown) => string,
): StoredMessage | null {
  const jid = raw.key?.remoteJid ?? "";
  const id = raw.key?.id ?? "";
  if (jid === "" || id === "" || raw.message === null || raw.message === undefined) return null;
  const content = contentOf(raw.message);
  if (content === null) return null;
  const fromMe = raw.key?.fromMe === true;
  return {
    jid,
    id,
    fromMe,
    sender: fromMe ? "me" : (raw.key?.participant ?? jid),
    senderName: raw.pushName ?? "",
    ts: seconds(raw.messageTimestamp),
    ...content,
    raw: serialize(raw),
  };
}

/** `2026-10-11 14:03` in UTC. */
export function stamp(seconds_: number): string {
  return new Date(seconds_ * 1000).toISOString().slice(0, 16).replace("T", " ");
}

/** A short line for lists: the text, or what the message carries. */
export function preview(message: Pick<StoredMessage, "text" | "media">, max = 80): string {
  const text = message.text.replace(/\s+/g, " ").trim();
  const line = message.media === "" ? text : `[${message.media}]${text === "" ? "" : ` ${text}`}`;
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

/** The digits of a jid's user part: `46701234567@s.whatsapp.net` -> `46701234567`. */
export function digitsOf(jid: string): string {
  return (jid.split("@")[0] ?? "").split(":")[0] ?? "";
}

/**
 * A thread as Markdown, oldest first. `files` maps a message id to where its
 * media was saved. Each line ends with the message's id, which
 * `whatsapp_media` and `whatsapp_send`'s `reply_to` take.
 */
export function threadMarkdown(
  title: string,
  messages: readonly StoredMessage[],
  files: ReadonlyMap<string, string>,
  nameOf: (message: StoredMessage) => string,
): string {
  const lines = messages.map((message) => {
    const who = message.fromMe ? "Me" : nameOf(message);
    const saved = files.get(message.id);
    const media =
      message.media === ""
        ? ""
        : saved === undefined
          ? ` [${message.media}, not saved]`
          : ` [${message.media}: ${saved}]`;
    const body = message.text.trim().replace(/\n/g, "\n  ");
    return `- ${stamp(message.ts)} **${who}:**${body === "" ? "" : ` ${body}`}${media} · id ${message.id}`;
  });
  return [`## ${title}`, "Times are UTC, oldest first.", "", ...lines].join("\n");
}
