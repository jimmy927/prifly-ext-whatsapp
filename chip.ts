/**
 * What the extension shows on sessions: a chip on each session that was started
 * from a chat. Incoming messages only light these chips (a count of what has not
 * been read in prifly); they never prompt a session. Nothing goes in the status
 * bar: the link's state is on the "Link WhatsApp" board (`launch.ts`).
 */

import type { Decoration } from "@prifly/extension-api";
import type { WhatsApp } from "./whatsapp";

/** The key of the board row that only says how things stand; picking it starts nothing. */
export const STATUS_KEY = "status";

/** The chip of one chat a session was started from; its key opens the chat in the launcher. */
export function chatKey(jid: string): string {
  return `chat:${jid}`;
}

export function chatChips(wa: WhatsApp): Record<string, Decoration[]> {
  const store = wa.store;
  if (!wa.linked || store === null) return {};
  const bySession: Record<string, Decoration[]> = {};
  for (const [sessionId, jid] of Object.entries(wa.data.sessions)) {
    const unseen = store.unseenIn(jid);
    const name = store.nameOf(jid);
    bySession[sessionId] = [
      {
        key: chatKey(jid),
        icon: "whatsapp",
        label: `WhatsApp: ${name}${unseen > 0 ? ` (${unseen})` : ""}`,
        tone: unseen > 0 ? "info" : "muted",
        details: [
          unseen > 0
            ? `${unseen} new message${unseen === 1 ? "" : "s"} in this chat.`
            : "No new messages in this chat.",
        ],
        launcher: "chat",
      },
    ];
  }
  return bySession;
}
