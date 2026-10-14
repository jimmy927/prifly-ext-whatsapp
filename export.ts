/**
 * `whatsapp_export`: a whole conversation as one Markdown file. It starts from
 * what the store holds (the history sync and what arrived since), then pages
 * back by asking the phone for older messages (`fetchMessageHistory`), one
 * request at a time and spaced by the history limiter, until the phone has
 * nothing older, a round limit is reached, or the call is cancelled.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { ExtensionTool, ExtensionToolContext } from "@prifly/extension-api";
import { safeName, saveMedia } from "./media";
import { type StoredMessage, stamp, threadMarkdown } from "./message";
import { count, HISTORY_BATCH, HISTORY_WAIT_MS, resolveChat, sessionFolder, text } from "./tools";
import type { RawMessage } from "./types";
import type { WhatsApp } from "./whatsapp";

/** All the messages one chat could hold in the store. */
const WHOLE_CHAT = 1_000_000;
const DEFAULT_ROUNDS = 10;
const MOST_ROUNDS = 100;
/** The most media files one export downloads. */
const MOST_MEDIA = 500;

/** How paging back ended: whether the start of the conversation was reached, and why it stopped. */
export type Ending = { reached: "yes" | "probably" | "no"; why: string };

const byTime = (a: StoredMessage, b: StoredMessage): number =>
  a.ts - b.ts || a.id.localeCompare(b.id);

function oldestOf(messages: ReadonlyMap<string, StoredMessage>): StoredMessage | null {
  let oldest: StoredMessage | null = null;
  for (const message of messages.values()) {
    if (oldest === null || byTime(message, oldest) < 0) oldest = message;
  }
  return oldest;
}

/** One request for older messages: how many older ones came, or how paging back ended. */
async function askOnce(
  wa: WhatsApp,
  jid: string,
  collected: Map<string, StoredMessage>,
): Promise<number | Ending> {
  const oldest = oldestOf(collected);
  if (oldest === null) return { reached: "no", why: "there is no message to page back from" };
  const key = (wa.mediaTarget().codec.parse(oldest.raw) as RawMessage).key;
  if (key === undefined || key === null) {
    return { reached: "no", why: "the oldest message has no key to page back from" };
  }
  await wa.historySlot();
  const arrival = wa.waitForHistory(HISTORY_WAIT_MS, (batch) =>
    batch.some((message) => message.jid === jid),
  );
  try {
    await wa.requireSocket().fetchMessageHistory(HISTORY_BATCH, key, oldest.ts * 1000);
  } catch (caught) {
    const message = caught instanceof Error ? caught.message : String(caught);
    wa.api.log("history_failed", { message });
    return { reached: "no", why: `asking the phone for older messages failed: ${message}` };
  }
  const batch = await arrival;
  if (batch === null) {
    return {
      reached: "probably",
      why: "the phone sent nothing older within 15 s: this is likely the start, or the phone is offline",
    };
  }
  // Only messages older than the one asked from count as progress; any others are kept too.
  let older = 0;
  for (const message of batch) {
    if (message.jid !== jid || collected.has(message.id)) continue;
    collected.set(message.id, message);
    if (byTime(message, oldest) < 0) older++;
  }
  return older;
}

/** Asks the phone for older messages, round after round, into `collected`. */
export async function pageBack(
  wa: WhatsApp,
  jid: string,
  collected: Map<string, StoredMessage>,
  rounds: number,
  signal: AbortSignal,
): Promise<Ending> {
  for (let round = 0; round < rounds; round++) {
    if (signal.aborted) return { reached: "no", why: "the call was cancelled" };
    if (wa.state !== "connected") {
      return { reached: "no", why: "WhatsApp is not connected, so the phone could not be asked" };
    }
    const answer = await askOnce(wa, jid, collected);
    if (typeof answer !== "number") {
      if (answer.reached !== "no") wa.exhausted.add(jid);
      return answer;
    }
    if (answer === 0) {
      wa.exhausted.add(jid);
      return { reached: "yes", why: "the phone had nothing older" };
    }
  }
  return {
    reached: "no",
    why: `stopped after ${rounds} requests to the phone; call again with a larger max_rounds for more`,
  };
}

/** Where the export goes: the session's scratchpad, else the extension's `exports` folder. */
function exportPath(wa: WhatsApp, ctx: ExtensionToolContext, jid: string): string {
  const folder = sessionFolder(wa, ctx, "exports");
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const when = new Date(wa.clock.now()).toISOString().replace(/[:.]/g, "-");
  return join(folder, `export-${safeName(jid)}-${when}.md`);
}

export function exportTool(wa: WhatsApp): ExtensionTool {
  return {
    name: "whatsapp_export",
    description:
      "Exports a whole WhatsApp conversation as one Markdown file in the session's scratchpad, oldest first, for analysis: what prifly holds, then as far back as the phone gives when asked (each request waits about 10 s, so a long chat takes minutes). `media: true` also saves its pictures and files. Returns the file's path, the message count, the date range and whether the start of the conversation was reached.",
    inputSchema: {
      type: "object",
      properties: {
        chat: { type: "string", description: "A name, phone number or jid" },
        media: { type: "boolean", description: "Save pictures and files too, default false" },
        max_rounds: {
          type: "number",
          description: `How many times to ask the phone for 50 older messages, default ${DEFAULT_ROUNDS}, at most ${MOST_ROUNDS}`,
        },
      },
      required: ["chat"],
      additionalProperties: false,
    },
    call: async (args, ctx) => {
      const store = wa.requireStore();
      const jid = resolveChat(store, text(args["chat"]));
      const collected = new Map<string, StoredMessage>();
      for (const message of store.thread(jid, WHOLE_CHAT)) collected.set(message.id, message);
      const held = collected.size;
      const rounds = count(args["max_rounds"], DEFAULT_ROUNDS, MOST_ROUNDS);
      const ending = await pageBack(wa, jid, collected, rounds, ctx.signal);
      const messages = [...collected.values()].sort(byTime);
      const path = exportPath(wa, ctx, jid);
      const files =
        args["media"] === true
          ? await saveMedia(
              wa.mediaTarget(),
              join(dirname(path), safeName(jid)),
              messages,
              MOST_MEDIA,
            )
          : new Map<string, string>();
      const name = store.nameOf(jid);
      const body = threadMarkdown(
        `${name} (${jid})`,
        messages,
        files,
        (message) => message.senderName || store.nameOf(message.sender),
      );
      writeFileSync(path, `${body}\n`, { mode: 0o600 });
      const first = messages[0];
      const last = messages.at(-1);
      const range =
        first === undefined || last === undefined
          ? "no messages"
          : `${stamp(first.ts)} to ${stamp(last.ts)} UTC`;
      return [
        `Exported ${messages.length} messages with ${name} (${jid}) to ${path}`,
        `Dates: ${range}`,
        `From the store: ${held}; fetched from the phone: ${messages.length - held}`,
        ...(args["media"] === true ? [`Media saved: ${files.size}`] : []),
        `Start of the conversation reached: ${ending.reached} (${ending.why})`,
      ].join("\n");
    },
  };
}
