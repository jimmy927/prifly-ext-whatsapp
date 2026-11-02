/**
 * The server's acks of the messages this device sends, matched to the sends
 * waiting for them. `sendMessage` answers once a message is written to the
 * socket, not once WhatsApp has it; the ack says it has, or why not.
 */

import type { Clock } from "./pacing";
import type { ServerAck } from "./types";

/** How long a sent message waits for the server's ack before the send is reported as failed. */
export const ACK_TIMEOUT_MS = 30_000;
/** Acks kept that came before their send was waiting for them; the oldest go first. */
const EARLY_ACKS_KEPT = 50;

export class ServerAcks {
  /** Sends waiting for the server's ack, by message id. */
  private readonly waiters = new Map<string, (ack: ServerAck) => void>();
  /** Acks that came before their send was waiting (the ack can beat sendMessage's answer). */
  private readonly early = new Map<string, ServerAck>();
  private readonly clock: Clock;

  constructor(clock: Clock) {
    this.clock = clock;
  }

  /** One ack from the socket. */
  arrived(ack: ServerAck): void {
    const waiter = this.waiters.get(ack.id);
    if (waiter !== undefined) {
      waiter(ack);
      return;
    }
    this.early.set(ack.id, ack);
    for (const old of this.early.keys()) {
      if (this.early.size <= EARLY_ACKS_KEPT) break;
      this.early.delete(old);
    }
  }

  /** The server's ack of message `id`, or null when none comes within `ACK_TIMEOUT_MS`. */
  waitFor(id: string): Promise<ServerAck | null> {
    const early = this.early.get(id);
    if (early !== undefined) {
      this.early.delete(id);
      return Promise.resolve(early);
    }
    return new Promise((resolve) => {
      const cancel = this.clock.setTimer(() => {
        this.waiters.delete(id);
        resolve(null);
      }, ACK_TIMEOUT_MS);
      this.waiters.set(id, (ack) => {
        this.waiters.delete(id);
        cancel();
        resolve(ack);
      });
    });
  }
}
