/**
 * The link to the reader's WhatsApp: connecting, the pairing dialog,
 * reconnecting, unlinking, and sending through the pacing queue. One instance
 * per activation; the tools and the status line talk to it.
 */

import type { ExtensionSecretsApi, PairHandle } from "@prifly/extension-api";
import { ACK_TIMEOUT_MS, ServerAcks } from "./acks";
import { backfillAliases } from "./aliases";
import { type AuthStore, clearAuth, meOf, openAuthStore } from "./auth-store";
import { closeFields, LOGGED_OUT, messageOf, RESTART_REQUIRED, VERSION_REFUSED } from "./close";
import { ingest } from "./ingest";
import { LINKED_SHOWN_MS, openPairDialog, phoneDigits } from "./link";
import type { MediaTarget } from "./media";
import { digitsOf, parseMessage, type StoredMessage } from "./message";
import {
  backoffMs,
  type Clock,
  HistoryLimiter,
  PACING,
  SendQueue,
  sleep,
  typingMs,
} from "./pacing";
import { loadState, type State, saveState } from "./state";
import { MessageStore } from "./store";
import type {
  ConnectionUpdate,
  EditableApi,
  OutgoingContent,
  RawMessage,
  Runtime,
  WaSocket,
} from "./types";

export type LinkState = "unlinked" | "linking" | "connecting" | "connected" | "reconnecting";

export const NOT_LINKED = "WhatsApp is not linked: call whatsapp_link to link it.";

/** A waiter for the next history sync; `accept` picks the batch it wants. */
type HistoryWaiter = {
  accept: (messages: StoredMessage[]) => boolean;
  arrive: (messages: StoredMessage[]) => void;
};

/** The text a send carries, or its caption: what "composing" is timed by. */
const typedText = (content: OutgoingContent): string =>
  "text" in content ? content.text : "caption" in content ? (content.caption ?? "") : "";

export class WhatsApp {
  state: LinkState = "unlinked";
  /** Our own number, digits only, once known. */
  number: string | null = null;
  /** The phone ended the link, and the reader has not linked again: the status line says so. */
  dropped = false;
  data: State;
  store: MessageStore | null = null;
  readonly queue: SendQueue;
  readonly history: HistoryLimiter;
  /** Chats the phone had nothing older for when asked: not asked again until the link is renewed. */
  readonly exhausted = new Set<string>();
  /**
   * Called whenever what the status line says may have changed: `linkChanged`
   * for the link's state or the pause, false for new chats and messages.
   */
  onChange: (linkChanged: boolean) => void = () => undefined;

  private sock: WaSocket | null = null;
  private auth: AuthStore | null = null;
  private generation = 0;
  private attempts = 0;
  /** Quick reconnects in a row after a 405; reset when a connection opens. */
  private versionRetries = 0;
  /** The next connect fetches the WA Web version again (after a 405). */
  private refreshVersion = false;
  private cancelReconnect: (() => void) | null = null;
  private pairing: PairHandle | null = null;
  private lastQr: string | null = null;
  private pendingPhone: string | null = null;
  private historyWaiters: HistoryWaiter[] = [];
  /** LIDs already looked up in this run of the extension: each is asked about once. */
  private readonly lookedUp = new Set<string>();
  private backfilling = false;
  private readonly acks: ServerAcks;

  readonly api: EditableApi;
  readonly clock: Clock;
  private readonly secrets: ExtensionSecretsApi;
  private readonly runtime: Runtime;

  constructor(api: EditableApi, secrets: ExtensionSecretsApi, runtime: Runtime, clock: Clock) {
    this.api = api;
    this.secrets = secrets;
    this.runtime = runtime;
    this.clock = clock;
    this.data = loadState(api.folder);
    this.queue = new SendQueue(clock);
    this.history = new HistoryLimiter(clock);
    this.acks = new ServerAcks(clock);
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
    await this.connect();
  }

  /** Opens the pairing dialog (over `sessionId` when given) and starts a fresh link. */
  async link(sessionId?: string): Promise<void> {
    if (this.linked || this.pairing !== null) return;
    const handle = openPairDialog(this.api, sessionId);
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
    this.connectNow();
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

  setPaused(paused: boolean): void {
    this.data.paused = paused;
    saveState(this.api.folder, this.data);
    this.onChange(true);
  }

  /** Remembers how far `whatsapp_new` has read. */
  saveNewCursor(cursor: State["newCursor"]): void {
    this.data.newCursor = cursor;
    saveState(this.api.folder, this.data);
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

  /**
   * Resolves with the messages of the next history sync that `accept` takes
   * (any sync when left out), or null after `ms`.
   */
  waitForHistory(
    ms: number,
    accept: (messages: StoredMessage[]) => boolean = () => true,
  ): Promise<StoredMessage[] | null> {
    return new Promise((resolve) => {
      const done = (messages: StoredMessage[] | null) => {
        this.historyWaiters = this.historyWaiters.filter((each) => each !== waiter);
        cancel();
        resolve(messages);
      };
      const waiter: HistoryWaiter = { accept, arrive: done };
      const cancel = this.clock.setTimer(() => done(null), ms);
      this.historyWaiters.push(waiter);
    });
  }

  /** Waits until the history limiter lets a request go, and counts it. */
  async historySlot(): Promise<void> {
    for (;;) {
      const wait = this.history.waitMs();
      if (wait > 0) await sleep(this.clock, wait);
      if (this.history.take()) return;
    }
  }

  /** Throws, with the reason, if a send would be refused now: paused, or a cap reached. */
  preflightSend(): void {
    if (this.data.paused)
      throw new Error(
        'Not sent: sending is paused; whatsapp_link with action "resume" turns it back on.',
      );
    this.queue.check();
  }

  /**
   * Queues one message for `jid` through the pacing queue; `sent` resolves with
   * the message id once the server has taken it, and rejects, with the reason,
   * when the server refuses it or does not answer within `ACK_TIMEOUT_MS`.
   * Throws, with the reason, if sending is paused or a cap is reached.
   */
  queueSend(
    jid: string,
    content: OutgoingContent,
    quoted?: RawMessage,
  ): { etaMs: number; sent: Promise<string> } {
    this.preflightSend();
    const etaMs = this.queue.etaMs();
    return { etaMs, sent: this.queue.enqueue(() => this.deliver(jid, content, quoted)) };
  }

  private async deliver(
    jid: string,
    content: OutgoingContent,
    quoted?: RawMessage,
  ): Promise<string> {
    const sock = this.requireSocket();
    try {
      await sock.presenceSubscribe(jid);
      await sock.sendPresenceUpdate("composing", jid);
      await sleep(this.clock, typingMs(typedText(content).length));
      await sock.sendPresenceUpdate("paused", jid);
    } catch (caught) {
      // Looking human is a courtesy; a failed presence update must not lose the reply.
      this.api.log("presence_failed", { message: messageOf(caught) });
    }
    const result = await sock.sendMessage(jid, content, quoted === undefined ? {} : { quoted });
    const stored = result === undefined ? null : parseMessage(result, this.runtime.codec.stringify);
    if (stored !== null) this.store?.upsertMessage(stored);
    this.store?.markSeen(jid);
    this.onChange(false);
    const id = result?.key?.id ?? "";
    const ack = await this.acks.waitFor(id);
    if (ack === null) {
      throw new Error(
        `Not confirmed: WhatsApp did not acknowledge message ${id} within ${ACK_TIMEOUT_MS / 1000} s, so it may not have arrived.`,
      );
    }
    if (ack.error !== null) {
      throw new Error(`Not sent: WhatsApp refused message ${id} (error ${ack.error}).`);
    }
    return id;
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
    this.onChange(true);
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

  private async connect(): Promise<void> {
    const auth = this.auth;
    if (auth === null) return;
    const generation = ++this.generation;
    this.endSocket();
    const force = this.refreshVersion;
    this.refreshVersion = false;
    // On failure the library's own bundled version is the fallback.
    const version = await this.runtime.latestVersion(force).catch((caught): undefined => {
      this.api.log("version_fetch_failed", { message: messageOf(caught).slice(0, 200) });
    });
    // A stop, unlink or newer connect during the fetch wins.
    if (generation !== this.generation) return;
    const sock = this.runtime.makeSocket({
      auth: auth.state,
      log: this.api.log,
      ...(version === undefined ? {} : { version }),
    });
    this.sock = sock;
    ingest(sock, {
      store: () => this.store,
      codec: this.runtime.codec,
      hooks: {
        changed: () => this.onChange(false),
        history: (messages) => this.historyArrived(messages),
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
    sock.onAck((ack) => {
      if (generation === this.generation) this.acks.arrived(ack);
    });
  }

  private historyArrived(messages: StoredMessage[]): void {
    // The waiters see the batch before the prune, which may drop its older messages from the store.
    for (const waiter of [...this.historyWaiters]) {
      if (waiter.accept(messages)) waiter.arrive(messages);
    }
    this.prune();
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
    this.versionRetries = 0;
    this.number = digitsOf(meOf(this.auth?.state.creds ?? {}) ?? "");
    this.setState("connected");
    void this.lookUpAliases(this.generation);
    const handle = this.pairing;
    if (handle === null) return;
    this.pairing = null;
    handle.update({ qr: null, code: null, linked: true, status: `Linked as +${this.number}` });
    this.clock.setTimer(() => handle.close(), LINKED_SHOWN_MS);
  }

  /** Runs beside the connection; see `aliases.ts`. */
  private async lookUpAliases(generation: number): Promise<void> {
    const { sock, store } = this;
    if (this.backfilling || sock === null || store === null) return;
    this.backfilling = true;
    try {
      const alive = () =>
        generation === this.generation && this.state === "connected" && this.store !== null;
      if (await backfillAliases(sock, store, this.clock, this.lookedUp, alive, this.api.log)) {
        this.onChange(false);
      }
    } finally {
      this.backfilling = false;
    }
  }

  private async onClose(update: ConnectionUpdate): Promise<void> {
    const fields = closeFields(update.lastDisconnect?.error);
    const code = fields.code;
    this.api.log("connection_closed", fields);
    if (code === LOGGED_OUT) {
      await this.loggedOut();
    } else if (code === RESTART_REQUIRED) {
      this.connectNow();
    } else if (code === VERSION_REFUSED) {
      // WhatsApp refuses the version we announced: fetch the live one and try again soon.
      this.refreshVersion = true;
      const quick = ++this.versionRetries <= PACING.versionRetries;
      this.scheduleReconnect(quick ? PACING.versionRetryMs : undefined);
    } else {
      this.scheduleReconnect();
    }
  }

  /** Connects, logging what stops it: nothing awaits it. */
  private connectNow(): void {
    this.connect().catch((caught) =>
      this.api.log("connect_failed", { message: messageOf(caught).slice(0, 200) }),
    );
  }

  /** Reconnects after `fixedMs`, or after the growing backoff when left out. */
  private scheduleReconnect(fixedMs?: number): void {
    const finished = meOf(this.auth?.state.creds ?? {}) !== null;
    if (!finished && this.pairing === null) {
      this.setState("unlinked");
      return;
    }
    this.setState(finished ? "reconnecting" : "linking");
    const delay = fixedMs ?? backoffMs(this.attempts++, this.clock.random());
    this.api.log("reconnect_scheduled", { attempt: this.attempts, delay_ms: delay });
    this.cancelReconnect?.();
    this.cancelReconnect = this.clock.setTimer(() => {
      this.cancelReconnect = null;
      this.connectNow();
    }, delay);
  }

  /** The phone (or WhatsApp) ended the link: forget it, say so once, never relink by ourselves. */
  private async loggedOut(): Promise<void> {
    const dialog = this.pairing;
    this.pairing = null;
    await this.wipe();
    this.dropped = dialog === null;
    this.onChange(true);
    if (dialog !== null) {
      dialog.update({ qr: null, status: "WhatsApp refused the link. Close this and try again." });
      return;
    }
    this.api.notify(
      "WhatsApp was unlinked on the phone. Ask a session to link WhatsApp again if you want it back.",
      { tone: "warning" },
    );
  }

  /** Forgets the link: secrets, stored messages, saved media and exports, the whatsapp_new cursor. */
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
    this.data.newCursor = null;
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
