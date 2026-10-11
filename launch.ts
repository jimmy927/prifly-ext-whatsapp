/**
 * The launcher "From a WhatsApp chat…": a list of recent chats; picking one
 * starts a session that knows the thread, with the thread and its pictures
 * saved under `<folder>/chats/<jid>/<stamp>/`. While WhatsApp is not linked
 * the list is a single row that starts linking.
 */

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import type { Launch, LaunchChoice, LaunchItem, LaunchItemFile } from "@prifly/extension-api";
import { STATUS_KEY } from "./chip";
import { safeName, saveMedia } from "./media";
import { preview, type StoredMessage, stamp, threadMarkdown } from "./message";
import type { WhatsApp } from "./whatsapp";

export const LINK_KEY = "link";
const THREAD_LENGTH = 40;
const MOST_IMAGES = 20;
const IMAGES_LIMIT = 16_000_000;
const CHAT_PREFIX = "chat:";

type ImageType = NonNullable<Launch["images"]>[number]["mediaType"];
const IMAGE_TYPES: readonly string[] = ["image/png", "image/jpeg", "image/gif", "image/webp"];

const jidOf = (key: string): string =>
  key.startsWith(CHAT_PREFIX) ? key.slice(CHAT_PREFIX.length) : key;

export function choices(wa: WhatsApp, query: string): LaunchChoice[] {
  if (!wa.linked || wa.store === null) {
    return [
      {
        key: LINK_KEY,
        title: "Link WhatsApp…",
        detail: "Link your WhatsApp as a linked device. Every message still waits for your Send.",
        tone: "info",
      },
    ];
  }
  const started = new Set(Object.values(wa.data.sessions));
  return wa.store.recentChats(query, 50).map((chat) => ({
    key: chat.jid,
    title: chat.name,
    detail: `${stamp(chat.lastTs)} UTC · ${preview({ text: chat.lastText, media: "" })}`,
    ...(chat.unseen > 0 ? { tone: "info" as const } : {}),
    ...(started.has(chat.jid) ? { started: true } : {}),
  }));
}

const dataUrl = (path: string, mime: string): string =>
  `data:${mime};base64,${readFileSync(path).toString("base64")}`;

function noteOf(message: StoredMessage, name: string) {
  const media = message.media === "" ? "" : `[${message.media}] `;
  return {
    by: message.fromMe ? "Me" : name,
    at: stamp(message.ts),
    text: `${media}${message.text}`.trim(),
  };
}

/** One chat, written out: its last messages as notes and its pictures as files. */
export async function open(wa: WhatsApp, key: string): Promise<LaunchItem> {
  if (key === STATUS_KEY || key === LINK_KEY || !wa.linked || wa.store === null) {
    return {
      title: "WhatsApp",
      markdown: wa.linked
        ? "WhatsApp is linked."
        : "WhatsApp is not linked: click Link in the WhatsApp chip.",
    };
  }
  const jid = jidOf(key);
  const name = wa.store.nameOf(jid);
  const messages = wa.store.thread(jid, THREAD_LENGTH);
  const images = messages.filter((message) => message.media === "image");
  const saved = await saveMedia(
    wa.mediaTarget(),
    join(wa.api.folder, "media", safeName(jid)),
    images,
    6,
  );
  const files: LaunchItemFile[] = images.flatMap((message) => {
    const path = saved.get(message.id);
    if (path === undefined) return [];
    return [
      {
        id: message.id,
        name: basename(path),
        data: dataUrl(path, message.mime || "image/jpeg"),
        at: stamp(message.ts),
      },
    ];
  });
  return {
    title: name,
    markdown: `The last ${messages.length} messages with ${name} (${jid}). Times are UTC.`,
    notes: messages.map((message) => noteOf(message, name)),
    files,
  };
}

/** The pictures of the saved files, as a session's first message carries them. */
function imagesOf(messages: readonly StoredMessage[], saved: ReadonlyMap<string, string>) {
  const images: NonNullable<Launch["images"]> = [];
  let total = 0;
  for (const message of messages.filter((each) => each.media === "image").reverse()) {
    const path = saved.get(message.id);
    const type = message.mime.split(";")[0] ?? "";
    if (path === undefined || !IMAGE_TYPES.includes(type) || images.length >= MOST_IMAGES) continue;
    const data = readFileSync(path).toString("base64");
    if (total + data.length > IMAGES_LIMIT) continue;
    total += data.length;
    images.push({ mediaType: type as ImageType, data });
  }
  return images;
}

/** The chat as a session starts from it: the thread as text, saved to disk with its media, pictures attached. */
async function chatLaunch(wa: WhatsApp, jid: string): Promise<Launch> {
  const store = wa.requireStore();
  const name = store.nameOf(jid);
  const messages = store.thread(jid, THREAD_LENGTH);
  const folder = join(
    wa.api.folder,
    "chats",
    safeName(jid),
    new Date(wa.clock.now()).toISOString().replace(/[:.]/g, "-"),
  );
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const saved = await saveMedia(wa.mediaTarget(), folder, messages);
  const thread = threadMarkdown(
    `${name} (${jid})`,
    messages,
    saved,
    (message) => message.senderName || name,
  );
  writeFileSync(join(folder, "thread.md"), thread, { mode: 0o600 });
  const images = imagesOf(messages, saved);
  store.markSeen(jid);
  const pictures =
    images.length === 0
      ? ""
      : ` The ${images.length === 1 ? "picture is" : `${images.length} newest pictures are`} in this message: look at ${images.length === 1 ? "it" : "them"}.`;
  const prompt = [
    thread,
    `---\n\nThis session is for that WhatsApp chat. The thread and its media are saved in ${folder} (thread.md and the files it names).${pictures}`,
    "To answer, use whatsapp_send: it only drafts, and the reader must click Send. Never send anything on your own, and never to anyone else. Start by saying briefly what you take the chat to ask of the reader.",
  ].join("\n\n");
  return { prompt, name: `WhatsApp: ${name}`, ...(images.length > 0 ? { images } : {}) };
}

export async function launch(wa: WhatsApp, key: string): Promise<Launch> {
  if (key === LINK_KEY) {
    await wa.link();
    return { prompt: "", message: "Follow the Link WhatsApp dialog to finish." };
  }
  if (!wa.linked)
    return { prompt: "", message: "WhatsApp is not linked: click Link in the WhatsApp chip." };
  return await chatLaunch(wa, jidOf(key));
}

/** A session started from a chat: remembered, so its chip shows the chat. */
export function launched(wa: WhatsApp, key: string, sessionId: string): void {
  if (key === LINK_KEY || key === STATUS_KEY) return;
  wa.rememberSession(sessionId, jidOf(key));
}
