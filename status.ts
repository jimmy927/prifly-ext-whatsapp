/**
 * The extension's one line in Settings → Extensions (`api.status`): how the
 * link stands, and once linked how many chats there are and how many
 * messages no session has read yet. A change of the link shows at once; new
 * chats and messages show at most once every 15 minutes, so a busy chat does
 * not rewrite the line on every message. Nothing polls: the line is only
 * written when something changed.
 */

import type { Clock } from "./pacing";
import type { WhatsApp } from "./whatsapp";

/** The least time between two refreshes that only count messages. */
export const STATUS_EVERY_MS = 15 * 60_000;

export const NOT_LINKED_STATUS = "Not linked: ask a session to link WhatsApp";

const plural = (count: number, word: string): string => `${count} ${word}${count === 1 ? "" : "s"}`;

/** What the line says now. */
export function statusText(wa: WhatsApp): string {
  const paused = wa.data.paused ? " · sending paused" : "";
  switch (wa.state) {
    case "linking":
      return "Linking: follow the Link WhatsApp dialog";
    case "connecting":
      return `Linked · connecting…${paused}`;
    case "reconnecting":
      return `Linked · reconnecting…${paused}`;
    case "connected": {
      const chats = wa.store?.chatCount() ?? 0;
      const unread = wa.store?.totalUnseen() ?? 0;
      return `Linked · ${plural(chats, "chat")} · ${unread} unread${paused}`;
    }
    case "unlinked":
      return wa.dropped
        ? "Unlinked on the phone: ask a session to link WhatsApp again"
        : NOT_LINKED_STATUS;
  }
}

/** Writes the line through `write`, throttled as the file comment says. */
export class StatusLine {
  private lastAt: number | null = null;
  private shown: string | null = null;
  private cancelLater: (() => void) | null = null;

  private readonly write: (text: string) => void;
  private readonly clock: Clock;
  private readonly text: () => string;

  constructor(write: (text: string) => void, clock: Clock, text: () => string) {
    this.write = write;
    this.clock = clock;
    this.text = text;
  }

  /**
   * `now` (a change of the link) writes at once. Otherwise it writes at once
   * when the last write is 15 minutes old, else once when that time comes.
   */
  refresh(now: boolean): void {
    const since = this.lastAt === null ? Infinity : this.clock.now() - this.lastAt;
    if (now || since >= STATUS_EVERY_MS) {
      this.flush();
      return;
    }
    if (this.cancelLater !== null) return;
    this.cancelLater = this.clock.setTimer(() => {
      this.cancelLater = null;
      this.flush();
    }, STATUS_EVERY_MS - since);
  }

  stop(): void {
    this.cancelLater?.();
    this.cancelLater = null;
  }

  private flush(): void {
    this.stop();
    this.lastAt = this.clock.now();
    const text = this.text();
    if (text === this.shown) return;
    this.shown = text;
    this.write(text);
  }
}
