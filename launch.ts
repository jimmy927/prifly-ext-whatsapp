/**
 * The launcher "From a WhatsApp chat…": a list of recent chats; picking one
 * starts a session that knows the thread, with the thread and its pictures
 * saved under `<folder>/chats/<jid>/<stamp>/`. The same list is where the link
 * shows (too old a prifly, could not start, not linked, linking, linked,
 * dropped) and where Link, Unlink and Pause live: nothing goes in the status
 * bar. It uses the board's own states: a row, the error line for a throw, and
 * "Nothing matches." for an empty list.
 */

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import type {
  Launch,
  LaunchBoard,
  LaunchChoice,
  LaunchItem,
  LaunchItemFile,
} from "@prifly/extension-api";
import { STATUS_KEY } from "./chip";
import { safeName, saveMedia } from "./media";
import { preview, type StoredMessage, stamp, threadMarkdown } from "./message";
import { NOT_LINKED, type WhatsApp } from "./whatsapp";

export const LINK_KEY = "link";
export const UNLINK_KEY = "unlink";
export const PAUSE_KEY = "pause";
export const RESUME_KEY = "resume";
const THREAD_LENGTH = 40;
const MOST_IMAGES = 20;
const IMAGES_LIMIT = 16_000_000;
const CHAT_PREFIX = "chat:";

type ImageType = NonNullable<Launch["images"]>[number]["mediaType"];
const IMAGE_TYPES: readonly string[] = ["image/png", "image/jpeg", "image/gif", "image/webp"];

const jidOf = (key: string): string =>
  key.startsWith(CHAT_PREFIX) ? key.slice(CHAT_PREFIX.length) : key;

/** Why WhatsApp never started, for the board to say. */
export type Problem = { kind: "old-prifly" } | { kind: "unavailable"; message: string };

/**
 * The board when WhatsApp never started. A prifly too old for it is a muted row
 * that starts nothing; WhatsApp failing to load throws, so the board draws its
 * own error line with the message.
 */
export function problemBoard(problem: Problem): LaunchBoard {
  if (problem.kind === "unavailable") {
    throw new Error(`WhatsApp could not start: ${problem.message}`);
  }
  return {
    columns: [],
    items: [
      {
        key: STATUS_KEY,
        title: "WhatsApp needs a newer prifly",
        detail:
          "This prifly lacks the secret store or the pairing dialog the WhatsApp extension needs.",
        tone: "muted",
      },
    ],
  };
}

const linkRow = (title: string, detail: string, tone: "info" | "warning"): LaunchChoice => ({
  key: LINK_KEY,
  title,
  detail,
  tone,
});

/** Pause/Resume and Unlink, beside the list: what the status-bar chip's menu used to offer. */
function boardActions(wa: WhatsApp): LaunchChoice[] {
  const pause = wa.data.paused
    ? { key: RESUME_KEY, title: "Resume sending" }
    : { key: PAUSE_KEY, title: "Pause sending" };
  return [pause, { key: UNLINK_KEY, title: "Unlink" }];
}

/** How the link stands, as the heading over the chats. */
function standing(wa: WhatsApp): string {
  const unseen = wa.store?.totalUnseen() ?? 0;
  const link =
    wa.state === "connected" ? `WhatsApp linked · +${wa.number ?? ""}` : "WhatsApp reconnecting…";
  return [
    link,
    wa.data.paused ? "sending is paused" : "every message waits for your Send",
    ...(unseen > 0 ? [`${unseen} new since you last read them here`] : []),
  ].join(" · ");
}

export function choices(wa: WhatsApp, query: string): LaunchBoard {
  if (wa.state === "linking") {
    return {
      columns: [],
      items: [
        {
          key: STATUS_KEY,
          title: "Linking…",
          detail: "Follow the Link WhatsApp dialog: scan the code with your phone.",
          tone: "info",
        },
      ],
    };
  }
  if (!wa.linked || wa.store === null) {
    return {
      columns: [],
      items: [
        wa.dropped
          ? linkRow(
              "Link WhatsApp again…",
              "WhatsApp was unlinked on your phone. Link it again as a linked device; every message still waits for your Send.",
              "warning",
            )
          : linkRow(
              "Link WhatsApp…",
              "Link your WhatsApp as a linked device. Every message still waits for your Send.",
              "info",
            ),
      ],
    };
  }
  const started = new Set(Object.values(wa.data.sessions));
  const group = standing(wa);
  const chats = wa.store.recentChats(query, 50);
  const items: LaunchChoice[] =
    chats.length === 0 && query === ""
      ? [
          {
            key: STATUS_KEY,
            title: group,
            detail: "No chats yet: they appear here once WhatsApp has sent them.",
            tone: wa.state === "connected" ? "good" : "warning",
          },
        ]
      : chats.map((chat) => ({
          key: chat.jid,
          group,
          title: chat.name,
          detail: `${stamp(chat.lastTs)} UTC · ${preview({ text: chat.lastText, media: "" })}`,
          ...(chat.unseen > 0 ? { tone: "info" as const } : {}),
          ...(started.has(chat.jid) ? { started: true } : {}),
        }));
  return { columns: [], items, actions: boardActions(wa) };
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
  if (isAction(key) || !wa.linked || wa.store === null) {
    return {
      title: "WhatsApp",
      markdown: wa.linked ? "WhatsApp is linked." : NOT_LINKED,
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

/** The keys that do something to WhatsApp itself, or only say how it stands: no chat. */
const isAction = (key: string): boolean =>
  [STATUS_KEY, LINK_KEY, UNLINK_KEY, PAUSE_KEY, RESUME_KEY].includes(key);

export async function launch(wa: WhatsApp, key: string): Promise<Launch> {
  switch (key) {
    case LINK_KEY:
      await wa.link();
      return { prompt: "", message: "Follow the Link WhatsApp dialog to finish." };
    case UNLINK_KEY:
      await wa.unlink();
      return { prompt: "", message: "WhatsApp unlinked; its messages and keys are removed." };
    case PAUSE_KEY:
      wa.setPaused(true);
      return { prompt: "", message: "Sending is paused." };
    case RESUME_KEY:
      wa.setPaused(false);
      return { prompt: "", message: "Sending resumed." };
    case STATUS_KEY:
      return { prompt: "", message: wa.linked ? "WhatsApp is linked." : NOT_LINKED };
  }
  if (!wa.linked) return { prompt: "", message: NOT_LINKED };
  return await chatLaunch(wa, jidOf(key));
}

/** A session started from a chat: remembered, so its chip shows the chat. */
export function launched(wa: WhatsApp, key: string, sessionId: string): void {
  if (isAction(key)) return;
  wa.rememberSession(sessionId, jidOf(key));
}
