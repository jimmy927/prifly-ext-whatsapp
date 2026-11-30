/**
 * `whatsapp_send` and `whatsapp_media`. A send goes to one chat, a person or
 * a group, by chat id: a text, or one local file with an optional caption.
 * Every send first shows the reader a confirm card with the recipient and
 * exactly what goes out, and nothing is sent unless they confirm; where prifly
 * offers `confirmEdit` the reader can also change the text or caption on the
 * card, and what they leave there is what goes out. Then it goes through the
 * pacing queue (`pacing.ts`).
 */

import { readFileSync, statSync } from "node:fs";
import { basename, extname } from "node:path";
import type { ExtensionTool, ExtensionToolContext } from "@prifly/extension-api";
import { MEDIA_LIMIT, saveMedia } from "./media";
import { labelOf, type Mention, resolveMentions, toShown, toWire } from "./mentions";
import { digitsOf, preview } from "./message";
import { isGroupJid, isIgnoredJid, type MessageStore } from "./store";
import { mediaFolder, resolveChat, text } from "./tools";
import type { CardSpec, OutgoingContent, RawMessage, WaSocket } from "./types";
import type { WhatsApp } from "./whatsapp";

/** What a tool returns when the reader cancels its confirm card. */
export const CANCELLED = "Not done: you cancelled";
/** What a text message answers when the reader emptied it on the card. */
const EMPTIED = "Not sent: you emptied the message on the card, so there is nothing to send";
/** A send that would wait longer than this is reported as queued rather than awaited. */
const AWAIT_SEND_MS = 90_000;
/** The largest file sent: WhatsApp's own limit for media. */
const MOST_FILE_BYTES = 100_000_000;
/** The largest picture shown on the confirm card. */
const MOST_CARD_IMAGE_BYTES = 10_000_000;
/** The picture types the confirm card can draw. */
const CARD_IMAGES = ["image/png", "image/jpeg", "image/gif", "image/webp"];

const MIME_BY_EXTENSION: Record<string, string> = {
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".mp4": "video/mp4",
  ".3gp": "video/3gpp",
  ".mov": "video/quicktime",
  ".ogg": "audio/ogg; codecs=opus",
  ".opus": "audio/ogg; codecs=opus",
  ".mp3": "audio/mpeg",
  ".m4a": "audio/mp4",
  ".aac": "audio/aac",
  ".pdf": "application/pdf",
  ".txt": "text/plain",
  ".csv": "text/csv",
  ".zip": "application/zip",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
};

const PICTURES = ["image/jpeg", "image/png", "image/webp"];
const VIDEOS = ["video/mp4", "video/3gpp", "video/quicktime"];

type FileKind = "image" | "video" | "audio" | "document";

/** How WhatsApp shows a file of `mime`: a picture, a video, a voice/audio clip, else a document. */
export function kindOf(mime: string): FileKind {
  const base = (mime.split(";")[0] ?? "").trim();
  if (PICTURES.includes(base)) return "image";
  if (VIDEOS.includes(base)) return "video";
  if (base.startsWith("audio/")) return "audio";
  return "document";
}

/**
 * The chat a send goes to: one chat id (jid), one phone number or one saved
 * name, never a list. A person with two addresses goes to the one that
 * last wrote to us (`sendAddress`).
 */
export function recipientOf(store: MessageStore, chat: string): string {
  const wanted = chat.trim();
  const notOne = new Error(
    "Not sent: whatsapp_send takes one chat id (see whatsapp_chats), one phone number or one name, not a list.",
  );
  // One jid: a single word with one "@".
  if (/^[^\s,;@]+@[^\s,;@]+$/.test(wanted)) return store.sendAddress(wanted);
  if (wanted.includes("@")) throw notOne;
  const digits = wanted.replace(/\D/g, "");
  if (digits.length >= 7 && /^[+\d\s()-]+$/.test(wanted)) {
    return store.sendAddress(`${digits}@s.whatsapp.net`);
  }
  try {
    return store.sendAddress(resolveChat(store, wanted));
  } catch (caught) {
    if (/[,;]/.test(wanted)) throw notOne;
    throw caught;
  }
}

type FileToSend = { path: string; name: string; mime: string; kind: FileKind; bytes: number };

function fileToSend(path: string, mime: string): FileToSend {
  let bytes: number;
  try {
    const found = statSync(path);
    if (!found.isFile()) throw new Error("not a file");
    bytes = found.size;
  } catch (caught) {
    const why = caught instanceof Error ? caught.message : String(caught);
    throw new Error(`Not sent: cannot read the file ${path}: ${why}`);
  }
  if (bytes > MOST_FILE_BYTES) {
    throw new Error(`Not sent: ${path} is ${megabytes(bytes)}; WhatsApp takes at most 100 MB.`);
  }
  const type = mime || MIME_BY_EXTENSION[extname(path).toLowerCase()] || "application/octet-stream";
  return { path, name: basename(path), mime: type, kind: kindOf(type), bytes };
}

const megabytes = (bytes: number): string => `${(bytes / 1_000_000).toFixed(1)} MB`;

/** What goes out, read from disk only once the reader has confirmed. */
function contentOf(message: string, file: FileToSend | null, mentions: Mention[]): OutgoingContent {
  // No `mentions` key at all without mentions: the message is as it always was.
  const tagged = mentions.length === 0 ? {} : { mentions: mentions.map((each) => each.jid) };
  if (file === null) return { text: message, ...tagged };
  const data = readFileSync(file.path);
  const caption = message === "" ? {} : { caption: message, ...tagged };
  switch (file.kind) {
    case "image":
      return { image: data, mimetype: file.mime, ...caption };
    case "video":
      return { video: data, mimetype: file.mime, ...caption };
    case "audio":
      return { audio: data, mimetype: file.mime };
    case "document":
      return { document: data, mimetype: file.mime, fileName: file.name, ...caption };
  }
}

/** Who the card names: the group, or the person. `label` adds the phone number for a person. */
function recipientName(store: MessageStore, jid: string): { name: string; label: string } {
  const name = store.nameOf(jid);
  if (isGroupJid(jid)) return { name: `the group ${name}`, label: `the group ${name}` };
  const number = `+${digitsOf(jid)}`;
  return { name, label: name === number ? number : `${name} (${number})` };
}

type Send = {
  jid: string;
  /** The recipient's name alone, for the one-sentence summary. */
  name: string;
  /** The name with the phone number for a person, for the card's body and the tool's answer. */
  who: string;
  /** The text or caption as it goes out: a mention is `@<user part of its jid>`. */
  message: string;
  /** The people tagged; `message` holds the token of each. */
  mentions: Mention[];
  file: FileToSend | null;
  quoted: { raw: RawMessage; line: string } | undefined;
};

/** The text or caption as the reader sees it: a mention is `@Name`. */
const shownText = (send: Send): string => toShown(send.message, send.mentions);

/**
 * The confirm card. `summary` is one plain sentence, `content` is what the reader
 * wants to read (who, and exactly what goes out), `details` is only the technical part.
 */
function card(send: Send): CardSpec & { content: string; details: string } {
  const content = [`To: ${send.who}`];
  if (send.quoted !== undefined) content.push(`In reply to: ${send.quoted.line}`);
  if (send.mentions.length > 0) {
    const who = send.mentions.map((each) => labelOf(each, send.mentions));
    content.push(`Mentions: ${who.join(", ")}`);
  }
  const details = [`Chat id: ${send.jid}`];
  if (send.mentions.length > 0) {
    details.push(`Mentioned ids: ${send.mentions.map((each) => each.jid).join(", ")}`);
  }
  if (send.file === null) {
    content.push("", shownText(send));
    return {
      title: "Send a WhatsApp message",
      summary: `Send a WhatsApp message to ${send.name}.`,
      content: content.join("\n"),
      details: details.join("\n"),
    };
  }
  const { file } = send;
  content.push(`File: ${file.name} (${file.kind})`);
  if (send.message !== "") content.push("Caption:", shownText(send));
  details.push(
    `File path: ${file.path}`,
    `Sent as: ${file.kind}, ${file.mime}, ${megabytes(file.bytes)}`,
  );
  return {
    title: "Send a file on WhatsApp",
    summary: `Send the file ${file.name} to ${send.name}${send.message === "" ? "" : " with a caption"}.`,
    content: content.join("\n"),
    details: details.join("\n"),
    ...imagesOf(file),
  };
}

/** The picture of a file the card can draw, as the card's `images`; nothing for any other file. */
function imagesOf(file: FileToSend): Pick<CardSpec, "images"> {
  const base = (file.mime.split(";")[0] ?? "").trim();
  if (file.kind !== "image" || !CARD_IMAGES.includes(base)) return {};
  if (file.bytes > MOST_CARD_IMAGE_BYTES) return {};
  const bytes: Uint8Array = readFileSync(file.path);
  return { images: [{ mimeType: file.mime, bytes, name: file.name }] };
}

/**
 * The confirm card with `content` as the editable text: the message or the
 * caption alone, so the recipient, the quoted message and the file name move
 * to `details` beside the technical part.
 */
function editableCard(send: Send): CardSpec & { content: string } {
  // The card of a send with no text: who, the quote and the file, and no caption line.
  const { content, details, ...rest } = card({ ...send, message: "" });
  return { ...rest, content: shownText(send), details: `${content.trim()}\n${details}` };
}

/** The quoted message for `reply_to`, or why there is none. */
function quotedFor(wa: WhatsApp, store: MessageStore, jid: string, id: string): Send["quoted"] {
  const found = store.message(jid, id);
  if (found === null)
    throw new Error(`Not sent: reply_to: no message ${id} in this chat. See whatsapp_thread.`);
  const who = found.fromMe ? "Me" : store.senderNameOf(found);
  const { codec } = wa.mediaTarget();
  return {
    // Revived, not just parsed: Baileys copies the quoted message into the reply as it finds it.
    raw: codec.reviveMessage(codec.parse(found.raw)),
    line: `${who}: ${preview(found, 120)}`,
  };
}

/** Everything a send is checked for before the reader is asked. */
async function prepare(wa: WhatsApp, args: Record<string, unknown>): Promise<Send> {
  const store = wa.requireStore();
  const jid = recipientOf(store, text(args["chat"]));
  if (isIgnoredJid(jid))
    throw new Error("Not sent: status updates and channels cannot be sent to.");
  if (store.messageCount(jid) === 0) {
    throw new Error(
      `Not sent: there are no earlier messages with ${jid}; prifly never starts a conversation.`,
    );
  }
  const message = text(args["text"]).trim();
  const path = text(args["file"]).trim();
  const file = path === "" ? null : fileToSend(path, text(args["mime"]).trim());
  if (file === null && message === "") throw new Error("Not sent: give a text, a file, or both.");
  if (file?.kind === "audio" && message !== "") {
    throw new Error("Not sent: audio carries no caption; send the text as a message of its own.");
  }
  const replyTo = text(args["reply_to"]);
  const quoted = replyTo === "" ? undefined : quotedFor(wa, store, jid, replyTo);
  const tagged = await taggedIn(wa, store, jid, args["mentions"], message, file);
  const { name, label } = recipientName(store, jid);
  return { jid, name, who: label, message: tagged.text, mentions: tagged.mentions, file, quoted };
}

/** The `mentions` argument as a list of non-empty entries (a lone string is one entry). */
function mentionSpecs(value: unknown): string[] {
  if (value === undefined || value === null) return [];
  const list = typeof value === "string" ? [value] : value;
  if (!Array.isArray(list) || list.some((each) => typeof each !== "string")) {
    throw new Error("Not sent: mentions must be a list of jids, phone numbers or names.");
  }
  return list.map((each) => String(each).trim()).filter((each) => each !== "");
}

/**
 * The text with its mentions: each mention resolved to a member of the group,
 * and the text holding `@<user>` for each (see `toWire`). Without mentions the
 * text is as given, and the group is not even asked about.
 */
async function taggedIn(
  wa: WhatsApp,
  store: MessageStore,
  jid: string,
  value: unknown,
  message: string,
  file: FileToSend | null,
): Promise<{ text: string; mentions: Mention[] }> {
  const specs = mentionSpecs(value);
  if (specs.length === 0) return { text: message, mentions: [] };
  if (!isGroupJid(jid)) {
    throw new Error(
      "Not sent: mentions only work in a group chat; this is a one-to-one chat. Leave mentions out and write the name in the text.",
    );
  }
  if (file?.kind === "audio") {
    throw new Error("Not sent: audio carries no text, so it cannot tag anyone.");
  }
  let participants: Awaited<ReturnType<WaSocket["groupParticipants"]>>;
  try {
    participants = await wa.requireSocket().groupParticipants(jid);
  } catch (caught) {
    const why = caught instanceof Error ? caught.message : String(caught);
    throw new Error(`Not sent: mentions: cannot read the members of this group: ${why}`);
  }
  const resolved = resolveMentions(store, jid, specs, participants);
  const { text: wire } = toWire(message, resolved, true);
  return { text: wire, mentions: resolved };
}

export function sendTool(wa: WhatsApp): ExtensionTool {
  return {
    name: "whatsapp_send",
    description:
      "Sends one WhatsApp message to one chat, a person or a group, by chat id (from whatsapp_chats), phone number or name: a text, or a local file (picture, video, audio or document, by its type) with an optional caption. The reader first sees a card with the recipient and exactly what goes out; it is sent only if they confirm, and if they cancel nothing is sent. Only chats with earlier messages; one recipient per call, never bulk. Sending is paced (one at a time, spaced out, capped per hour and day). To tag people in a group (they get notified), list them in `mentions`: each a jid, a phone number or the person's name in that group; write `@Name` where the tag belongs in the text, or leave it out and the tag is put at the start. Groups only; a person who is not a member, or a name that fits several members, is refused and nothing is sent. An @number in the text tags no one unless that person is in `mentions`.",
    inputSchema: {
      type: "object",
      properties: {
        chat: { type: "string", description: "One chat id (jid), phone number or name" },
        text: { type: "string", description: "The message, or the file's caption" },
        file: { type: "string", description: "The path of a local file to send" },
        mime: { type: "string", description: "The file's type, when its extension does not say" },
        reply_to: { type: "string", description: "The id of a message in this chat to quote" },
        mentions: {
          type: "array",
          items: { type: "string" },
          description:
            "Group chats only: people to tag, each a jid (143104216678644@lid or 46701234567@s.whatsapp.net), a phone number, or a member's name as whatsapp_thread shows it. Write @Name in the text where the tag belongs, or it is added at the start.",
        },
      },
      required: ["chat"],
      additionalProperties: false,
    },
    call: async (args, ctx) => {
      const send = await prepare(wa, args);
      wa.preflightSend();
      // Audio carries no caption, so it has nothing for the reader to edit.
      if (wa.api.confirmEdit !== undefined && send.file?.kind !== "audio") {
        return await sendEdited(wa, ctx, send, wa.api.confirmEdit(editableCard(send)));
      }
      if (wa.api.confirm === undefined) {
        throw new Error("Not sent: this prifly cannot show a confirm card; update prifly first.");
      }
      if (!(await wa.api.confirm(card(send)))) return CANCELLED;
      return await queue(wa, ctx, send);
    },
  };
}

/** Sends what the reader left in the card's text area (`answer`), and says if they changed it. */
async function sendEdited(
  wa: WhatsApp,
  ctx: ExtensionToolContext,
  send: Send,
  answer: Promise<string | null>,
): Promise<string> {
  const answered = await answer;
  if (answered === null) return CANCELLED;
  // Trimmed as `prepare` trims the given text.
  const typed = answered.trim();
  if (send.file === null && typed === "") return EMPTIED;
  // The reader saw `@Name`; what goes out holds `@<user>`, and a mention they
  // deleted from the text is no longer one. No tag is added that they removed.
  // An unedited card sends exactly what was prepared and shown.
  if (typed === shownText(send)) return await queue(wa, ctx, send);
  const { text: message, kept } = toWire(typed, send.mentions, false);
  const sent = await queue(wa, ctx, { ...send, message, mentions: kept });
  const dropped = send.mentions.filter((each) => !kept.includes(each));
  const droppedNote =
    dropped.length === 0
      ? ""
      : ` They removed the mention of ${dropped.map((each) => labelOf(each, send.mentions)).join(", ")}, so that person was not tagged.`;
  const what = send.file === null ? "text" : "caption";
  const final = typed === "" ? "It went out with no caption." : `The ${what} sent:\n${typed}`;
  return `${sent}\nThe reader edited the ${what} before it was sent.${droppedNote} ${final}`;
}

async function queue(wa: WhatsApp, ctx: ExtensionToolContext, send: Send): Promise<string> {
  const content = contentOf(send.message, send.file, send.mentions);
  const { etaMs, sent } = wa.queueSend(send.jid, content, send.quoted?.raw);
  const seconds = Math.max(1, Math.round(etaMs / 1000));
  const queued = `Queued for ${send.who}: it goes out in about ${seconds} s, paced like a person typing.`;
  if (etaMs > AWAIT_SEND_MS) {
    sent.catch((caught) => wa.api.log("send_failed", { message: String(caught) }));
    return queued;
  }
  const aborted = new Promise<null>((resolve) =>
    ctx.signal.addEventListener("abort", () => resolve(null)),
  );
  const id = await Promise.race([sent, aborted]);
  if (id !== null) return `${queued} Sent to ${send.who}. Message id: ${id}`;
  // No one waits for the answer any more: a send WhatsApp refuses later is logged, as when queued.
  sent.catch((caught) => wa.api.log("send_failed", { message: String(caught) }));
  return queued;
}

export function mediaTool(wa: WhatsApp): ExtensionTool {
  return {
    name: "whatsapp_media",
    description:
      "Saves the picture, video, audio or document of one WhatsApp message to disk (the session's scratchpad) and returns its path: open a picture with Read. `id` is the message id at the end of a line of whatsapp_thread, whatsapp_new or an export.",
    inputSchema: {
      type: "object",
      properties: {
        chat: { type: "string", description: "A name, phone number or jid" },
        id: { type: "string", description: "The message id" },
      },
      required: ["chat", "id"],
      additionalProperties: false,
    },
    call: async (args, ctx) => {
      const store = wa.requireStore();
      const jid = resolveChat(store, text(args["chat"]));
      const id = text(args["id"]);
      const message = store.message(jid, id);
      if (message === null) throw new Error(`No message ${id} in ${jid} in the store.`);
      if (message.media === "") throw new Error(`Message ${id} carries no picture or file.`);
      if (message.media === "sticker") throw new Error(`Message ${id} is a sticker: not saved.`);
      if (message.size > MEDIA_LIMIT) {
        throw new Error(`The ${message.media} of message ${id} is over 25 MB: not saved.`);
      }
      const target = wa.mediaTarget();
      const failed = new Map<string, string>();
      const saved = await saveMedia(target, mediaFolder(wa, ctx, jid), [message], 1, failed);
      const path = saved.get(message.id);
      if (path !== undefined) return `Saved the ${message.media} of message ${id} to ${path}`;
      if (target.sock === null) throw new Error("WhatsApp is reconnecting: try again in a moment.");
      throw new Error(
        `Could not save the ${message.media} of message ${id}: ${failed.get(message.id) ?? "no answer"}`,
      );
    },
  };
}
