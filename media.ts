/** Saving the pictures and files of a thread to disk, where a session can open them. */

import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { extname, join } from "node:path";
import type { StoredMessage } from "./message";
import type { Codec, RawMessage, WaSocket } from "./types";

/** The most one file may weigh to be fetched. */
export const MEDIA_LIMIT = 25_000_000;

const EXTENSIONS: Record<string, string> = {
  "image/jpeg": ".jpg",
  "image/png": ".png",
  "image/gif": ".gif",
  "image/webp": ".webp",
  "video/mp4": ".mp4",
  "audio/ogg": ".ogg",
  "application/pdf": ".pdf",
};

/** A jid or id as a file name. */
export function safeName(text: string): string {
  return text.replace(/[^A-Za-z0-9._-]/g, "_");
}

function extensionOf(message: StoredMessage): string {
  const base = message.mime.split(";")[0] ?? "";
  return (
    EXTENSIONS[base] ??
    (extname(message.fileName) || (base.includes("/") ? `.${base.split("/")[1]}` : ".bin"))
  );
}

export type MediaTarget = {
  /** The connected socket, or null when there is none (nothing is fetched then). */
  sock: WaSocket | null;
  codec: Codec;
  log: (event: string, fields?: Record<string, string | number | boolean | null>) => void;
};

/**
 * Saves the media of `messages` into `folder`; a file already there is reused.
 * Returns where each message's media is, by message id. A file that cannot be
 * fetched (expired on WhatsApp's servers, too big) is left out and logged,
 * and its error put in `failed` by message id when given.
 */
export async function saveMedia(
  target: MediaTarget,
  folder: string,
  messages: readonly StoredMessage[],
  most = 20,
  failed?: Map<string, string>,
): Promise<Map<string, string>> {
  const saved = new Map<string, string>();
  let fetched = 0;
  for (const message of messages) {
    if (message.media === "" || message.media === "sticker" || message.size > MEDIA_LIMIT) continue;
    const path = join(folder, `${message.ts}-${safeName(message.id)}${extensionOf(message)}`);
    if (existsSync(path)) {
      saved.set(message.id, path);
      continue;
    }
    if (target.sock === null || fetched >= most) continue;
    fetched++;
    try {
      const bytes = await target.sock.downloadMedia(target.codec.parse(message.raw) as RawMessage);
      mkdirSync(folder, { recursive: true, mode: 0o700 });
      writeFileSync(path, bytes, { mode: 0o600 });
      saved.set(message.id, path);
    } catch (caught) {
      const why = caught instanceof Error ? caught.message : String(caught);
      target.log("media_failed", { id: message.id, message: why });
      failed?.set(message.id, why);
    }
  }
  return saved;
}
