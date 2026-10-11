/**
 * What the extension shows: one chip in the status bar for the link, and a chip
 * on each session that was started from a chat. Incoming messages only light
 * these chips (a count of what has not been read in prifly); they never prompt
 * a session.
 */

import type { Decoration, DecorationAction, DecorationTone } from "@prifly/extension-api";
import type { WhatsApp } from "./whatsapp";

export const STATUS_KEY = "status";

const NEEDS_NEWER: Decoration = {
  key: STATUS_KEY,
  icon: "whatsapp",
  label: "WhatsApp needs a newer prifly",
  tone: "muted",
  details: [
    "This prifly lacks the secret store or the pairing dialog the WhatsApp extension needs.",
  ],
};

export const needsNewerPrifly = (): Decoration => NEEDS_NEWER;

function look(wa: WhatsApp): { label: string; tone: DecorationTone } {
  switch (wa.state) {
    case "connected":
      return { label: `WhatsApp linked · +${wa.number ?? ""}`, tone: "good" };
    case "linking":
      return { label: "Linking…", tone: "info" };
    case "connecting":
    case "reconnecting":
      return { label: "Reconnecting", tone: "warning" };
    case "unlinked":
      return { label: "WhatsApp not linked", tone: "muted" };
  }
}

function actionsOf(wa: WhatsApp): DecorationAction[] {
  if (wa.state === "unlinked") return [{ id: "link", label: "Link…" }];
  const pause = wa.data.paused
    ? { id: "resume", label: "Resume sending" }
    : { id: "pause", label: "Pause sending" };
  return [
    ...(wa.state === "linking" ? [] : [pause]),
    { id: "unlink", label: "Unlink", destructive: true },
  ];
}

/** The status bar's chip. */
export function statusChip(wa: WhatsApp): Decoration {
  const { label, tone } = look(wa);
  const unseen = wa.linked ? (wa.store?.totalUnseen() ?? 0) : 0;
  return {
    key: STATUS_KEY,
    icon: "whatsapp",
    label: unseen > 0 ? `${label} (${unseen})` : label,
    tone,
    details: [
      wa.data.paused ? "Sending is paused." : "Every message waits for your Send.",
      ...(unseen > 0
        ? [`${unseen} new message${unseen === 1 ? "" : "s"} since you last read them here.`]
        : []),
    ],
    actions: actionsOf(wa),
  };
}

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
