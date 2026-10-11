/**
 * The link to the reader's WhatsApp: connecting, the pairing dialog,
 * reconnecting, unlinking, and sending through the pacing queue. One instance
 * per activation; the chip, the tools and the launcher all talk to it.
 */

import type { ExtensionApi, ExtensionSecretsApi, PairHandle } from "@prifly/extension-api";
import { type AuthStore, clearAuth, meOf, openAuthStore } from "./auth-store";
import { ingest } from "./ingest";
import { LINKED_SHOWN_MS, openPairDialog, phoneDigits } from "./link";
import type { MediaTarget } from "./media";
import { digitsOf, parseMessage } from "./message";
import { backoffMs, type Clock, HistoryLimiter, SendQueue, sleep, typingMs } from "./pacing";
import { loadState, type State, saveState } from "./state";
import { MessageStore } from "./store";
import type { ConnectionUpdate, RawMessage, Runtime, WaSocket } from "./types";

export type LinkState = "unlinked" | "linking" | "connecting" | "connected" | "reconnecting";

export const NOT_LINKED =
  "WhatsApp is not linked: pick Link WhatsApp… in the launcher From a WhatsApp chat…";

const LOGGED_OUT = 401;
const RESTART_REQUIRED = 515;

/** The HTTP-like code Baileys puts on a close (a Boom error's `output.statusCode`). */
function statusOf(error: unknown): number | null {
  const found = error as { output?: { statusCode?: unknown }; statusCode?: unknown } | null;
  const code = found?.output?.statusCode ?? found?.statusCode;
  return typeof code === "number" ? code : null;
}

const messageOf = (caught: unknown): string =>
  caught instanceof Error ? caught.message : String(caught);

export class WhatsApp {
  state: LinkState = "unlinked";
  /** Our own number, digits only, once known. */
  number: string | null = null;
  /** The phone ended the link, and the reader has not linked again: the board says so. */
  dropped = false;
  data: State;
  store: MessageStore | null = null;
  readonly queue: SendQueue;
  readonly history: HistoryLimiter;
  /** Chats the phone had nothing older for when asked: not asked again until the link is renewed. */
  readonly exhausted = new Set<string>();
  /** Called whenever something a session chip or the board shows may have changed. */
  onChange: () => void = () => undefined;

  private sock: WaSocket | null = null;
  private auth: AuthStore | null = null;
  private generation = 0;
  private attempts = 0;
  private cancelReconnect: (() => void) | null = null;
  private pairing: PairHandle | null = null;
  private lastQr: string | null = null;
  private pendingPhone: string | null = null;
  private historyWaiters: (() => void)[] = [];

  readonly api: ExtensionApi;
  readonly clock: Clock;
  private readonly secrets: ExtensionSecretsApi;
  private readonly runtime: Runtime;

  constructor(api: ExtensionApi, secrets: ExtensionSecretsApi, runtime: Runtime, clock: Clock) {
    this.api = api;
    this.secrets = secrets;
    this.runtime = runtime;
    this.clock = clock;
    this.data = loadState(api.folder);
    this.queue = new SendQueue(clock);
    this.history = new HistoryLimiter(clock);
  }

  get linked(): boolean {
    return (
      this.state === "connected" || this.state === "connecting" || this.state === "reconnecting"
    );
  }

  /** On activate: with stored credentials, connect without any dialog. */
  async start(): Promise<void> {
    const auth = await openAuthStore(this.secrets, this.runtime.codec);
    if (!auth.linked) {
      // Credentials of a link that never finished are no use.
      await clearAuth(this.secrets);
      return;
    }
    this.auth = auth;
    this.number = digitsOf(meOf(auth.state.creds) ?? "");
    this.openStore();
    this.setState("connecting");
    this.connect();
  }

  /** Opens the pairing dialog and starts a fresh link. */
  async link(): Promise<void> {
    if (this.linked || this.pairing !== null) return;
    const handle = openPairDialog(this.api);
    this.dropped = false;
    if (handle === null) throw new Error("This prifly cannot show the pairing dialog.");
    this.pairing = handle;
    this.setState("linking");
    void this.listenForPhones(handle);
    void handle.closed.then(() => this.pairingEnded(handle));
    await clearAuth(this.secrets);
    this.auth = await openAuthStore(this.secrets, this.runtime.codec);
    this.openStore();
    this.lastQr = null;
    this.connect();
  }

  /** The reader's Unlink: log out on the phone's side, then forget everything. */
  async unlink(): Promise<void> {
    const sock = this.sock;
    this.generation++;
    this.sock = null;
    try {
      await sock?.logout();
    } catch (caught) {
      // Offline, or already unlinked on the phone: forgetting everything is still right.
      this.api.log("logout_failed", { message: messageOf(caught) });
    }
    await this.wipe();
  }

  /** On deactivate: close the connection but keep the link. */
  stop(): void {
    this.generation++;
    this.cancelReconnect?.();
    this.cancelReconnect = null;
    this.endSocket();
    this.pairing?.close();
    this.pairing = null;
    this.store?.close();
    this.store = null;
    this.state = "unlinked";
  }

  /** What saving media needs: the socket if it is up, the codec, the log. */
  mediaTarget(): MediaTarget {
    return {
      sock: this.state === "connected" ? this.sock : null,
      codec: this.runtime.codec,
      log: this.api.log,
    };
  }

  /** The session `sessionId` was started from the chat `jid`. */
  rememberSession(sessionId: string, jid: string): void {
    this.data.sessions[sessionId] = jid;
    saveState(this.api.folder, this.data);
    this.onChange();
  }

  setPaused(paused: boolean): void {
    this.data.paused = paused;
    saveState(this.api.folder, this.data);
    this.onChange();
  }

  /** The store, or the reason there is none. */
  requireStore(): MessageStore {
    if (!this.linked || this.store === null) throw new Error(NOT_LINKED);
    return this.store;
  }

  requireSocket(): WaSocket {
    this.requireStore();
    if (this.sock === null || this.state !== "connected") {
      throw new Error("WhatsApp is reconnecting: try again in a moment.");
    }
    return this.sock;
  }

  /** Resolves true when a history sync arrives, false after `ms`. */
  waitForHistory(ms: number): Promise<boolean> {
    return new Promise((resolve) => {
      const done = (arrived: boolean) => () => {
        this.historyWaiters = this.historyWaiters.filter((waiter) => waiter !== arrive);
        cancel();
        resolve(arrived);
      };
      const arrive = done(true);
      const cancel = this.clock.setTimer(done(false), ms);
      this.historyWaiters.push(arrive);
    });
  }

  /** Throws, with the reason, if a send would be refused now: paused, or a cap reached. */
  preflightSend(): void {
    if (this.data.paused)
      throw new Error("Not sent: sending is paused; resume it on the Link WhatsApp board.");
    this.queue.check();
  }

  /**
   * Queues one text for `jid` through the pacing queue; `sent` resolves with
   * the message id. Throws, with the reason, if sending is paused or a cap is reached.
   */
  queueSend(
    jid: string,
    text: string,
    quoted?: RawMessage,
  ): { etaMs: number; sent: Promise<string> } {
    this.preflightSend();
    const etaMs = this.queue.etaMs();
    return { etaMs, sent: this.queue.enqueue(() => this.deliver(jid, text, quoted)) };
  }

  private async deliver(jid: string, text: string, quoted?: RawMessage): Promise<string> {
    const sock = this.requireSocket();
    try {
      await sock.presenceSubscribe(jid);
      await sock.sendPresenceUpdate("composing", jid);
      await sleep(this.clock, typingMs(text.length));
      await sock.sendPresenceUpdate("paused", jid);
    } catch (caught) {
      // Looking human is a courtesy; a failed presence update must not lose the reply.
      this.api.log("presence_failed", { message: messageOf(caught) });
    }
    const result = await sock.sendMessage(jid, { text }, quoted === undefined ? {} : { quoted });
    const stored = result === undefined ? null : parseMessage(result, this.runtime.codec.stringify);
    if (stored !== null) this.store?.upsertMessage(stored);
    this.store?.markSeen(jid);
    this.onChange();
    return result?.key?.id ?? "";
  }

  private openStore(): void {
    this.store ??= MessageStore.open(this.api.folder);
    this.prune();
  }

  private prune(): void {
    const days = this.api.settings?.["historyDays"];
    this.store?.prune(typeof days === "number" ? days : 30, this.clock.now());
  }

  private setState(state: LinkState): void {
    this.state = state;
    this.onChange();
  }

  private endSocket(): void {
    const sock = this.sock;
    this.sock = null;
    try {
      void Promise.resolve(sock?.end(undefined)).catch(() => undefined);
    } catch {
      // Already closed.
    }
  }

  private connect(): void {
    const auth = this.auth;
    if (auth === null) return;
    const generation = ++this.generation;
    this.endSocket();
    const sock = this.runtime.makeSocket({ auth: auth.state, log: this.api.log });
    this.sock = sock;
    ingest(sock, {
      store: () => this.store,
      codec: this.runtime.codec,
      hooks: {
        changed: () => this.onChange(),
        history: () => this.historyArrived(),
        log: this.api.log,
      },
    });
    sock.ev.on("creds.update", () => {
      if (generation !== this.generation) return;
      auth
        .saveCreds()
        .catch((caught) => this.api.log("creds_save_failed", { message: messageOf(caught) }));
    });
    sock.ev.on("connection.update", (update) => {
      if (generation === this.generation) void this.onConnection(update);
    });
  }

  private historyArrived(): void {
    this.prune();
    for (const waiter of [...this.historyWaiters]) waiter();
  }

  private async onConnection(update: ConnectionUpdate): Promise<void> {
    if (update.qr !== undefined) this.onQr(update.qr);
    if (update.isNewLogin === true)
      this.pairing?.update({ status: "Your phone accepted. Finishing…" });
    if (update.connection === "open") this.onOpen();
    if (update.connection === "close") await this.onClose(update);
  }

  private onQr(qr: string): void {
    if (this.pairing === null) return;
    this.lastQr = qr;
    this.pairing.update({ qr, status: "Waiting for your phone" });
    if (this.pendingPhone !== null) void this.requestCode(this.pendingPhone);
  }

  private onOpen(): void {
    this.attempts = 0;
    this.number = digitsOf(meOf(this.auth?.state.creds ?? {}) ?? "");
    this.setState("connected");
    const handle = this.pairing;
    if (handle === null) return;
    this.pairing = null;
    handle.update({ qr: null, code: null, linked: true, status: `Linked as +${this.number}` });
    this.clock.setTimer(() => handle.close(), LINKED_SHOWN_MS);
  }

  private async onClose(update: ConnectionUpdate): Promise<void> {
    const code = statusOf(update.lastDisconnect?.error);
    if (code === LOGGED_OUT) {
      await this.loggedOut();
    } else if (code === RESTART_REQUIRED) {
      this.connect();
    } else {
      this.scheduleReconnect();
    }
  }

  private scheduleReconnect(): void {
    const finished = meOf(this.auth?.state.creds ?? {}) !== null;
    if (!finished && this.pairing === null) {
      this.setState("unlinked");
      return;
    }
    this.setState(finished ? "reconnecting" : "linking");
    const delay = backoffMs(this.attempts++, this.clock.random());
    this.api.log("reconnect_scheduled", { attempt: this.attempts, delay_ms: delay });
    this.cancelReconnect?.();
    this.cancelReconnect = this.clock.setTimer(() => {
      this.cancelReconnect = null;
      this.connect();
    }, delay);
  }

  /** The phone (or WhatsApp) ended the link: forget it, say so once, never relink by ourselves. */
  private async loggedOut(): Promise<void> {
    const dialog = this.pairing;
    this.pairing = null;
    await this.wipe();
    this.dropped = dialog === null;
    this.onChange();
    if (dialog !== null) {
      dialog.update({ qr: null, status: "WhatsApp refused the link. Close this and try again." });
      return;
    }
    this.api.notify(
      "WhatsApp was unlinked on the phone. Pick Link WhatsApp… in the launcher From a WhatsApp chat… to link it again.",
      {
        tone: "warning",
      },
    );
  }

  /** Forgets the link: secrets, stored messages, saved media, remembered sessions. */
  private async wipe(): Promise<void> {
    this.generation++;
    this.cancelReconnect?.();
    this.cancelReconnect = null;
    this.endSocket();
    await clearAuth(this.secrets);
    MessageStore.destroy(this.api.folder, this.store);
    this.store = null;
    this.auth = null;
    this.number = null;
    this.data.sessions = {};
    this.exhausted.clear();
    saveState(this.api.folder, this.data);
    this.setState("unlinked");
  }

  private async listenForPhones(handle: PairHandle): Promise<void> {
    for await (const typed of handle.phones) {
      const digits = phoneDigits(typed);
      if (digits === "") continue;
      this.pendingPhone = digits;
      handle.update({ status: "Getting a code…" });
      if (this.lastQr !== null) await this.requestCode(digits);
    }
  }

  /** Asks WhatsApp for the code to type; only once a QR has surfaced, as Baileys needs. */
  private async requestCode(digits: string): Promise<void> {
    const sock = this.sock;
    if (sock === null || this.lastQr === null) return;
    this.pendingPhone = null;
    try {
      const code = await sock.requestPairingCode(digits);
      this.pairing?.update({ code, status: "Type this code on your phone" });
    } catch (caught) {
      this.pairing?.update({ status: `Could not get a code: ${messageOf(caught)}` });
    }
  }

  /** The dialog was cancelled or closed: a link that is not finished is dropped. */
  private pairingEnded(handle: PairHandle): void {
    if (this.pairing !== handle) return;
    this.pairing = null;
    // Cancelled before the phone accepted: drop the half-made link. After that, carry on.
    if (this.state === "linking" && meOf(this.auth?.state.creds ?? {}) === null) void this.wipe();
  }
}
