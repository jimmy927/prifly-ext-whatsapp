/**
 * The pieces every test needs: a fake Baileys socket, a clock that does not
 * wait, a codec, and `start`, which activates the extension against them in a
 * temporary folder. No test talks to WhatsApp.
 */

import { EventEmitter } from "node:events";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { activate } from "../index";
import type { Clock } from "../pacing";
import type {
  Codec,
  GroupParticipant,
  OutgoingContent,
  RawMessage,
  Runtime,
  ServerAck,
  SocketOptions,
  WaEvents,
  WaSocket,
  WaVersion,
} from "../types";
import { type FakeApi, fakeApi } from "./fake-api";

/**
 * Time the test moves by hand, or (with `auto`) that jumps ahead as soon as
 * something waits on it for up to `autoUpTo`. Longer waits, such as the status
 * line's 15 minutes, still wait for `advance`, so they do not move time under
 * a test that counts seconds.
 */
export class FakeClock implements Clock {
  time = 1_800_000_000_000;
  next = 0.5;
  auto = false;
  autoUpTo = 60_000;
  readonly waits: number[] = [];
  private timers: { at: number; run: () => void; live: boolean }[] = [];

  now(): number {
    return this.time;
  }

  random(): number {
    return this.next;
  }

  setTimer(run: () => void, ms: number): () => void {
    this.waits.push(ms);
    const timer = { at: this.time + ms, run, live: true };
    if (this.auto && ms <= this.autoUpTo) {
      queueMicrotask(() => {
        if (!timer.live) return;
        this.time = Math.max(this.time, timer.at);
        run();
      });
    } else this.timers.push(timer);
    return () => {
      timer.live = false;
    };
  }

  /** Moves time on and runs what falls due. */
  advance(ms: number): void {
    const until = this.time + ms;
    for (;;) {
      const due = this.timers
        .filter((timer) => timer.live && timer.at <= until)
        .sort((a, b) => a.at - b.at)[0];
      if (due === undefined) break;
      due.live = false;
      this.time = Math.max(this.time, due.at);
      due.run();
    }
    this.time = until;
  }

  /** Timers waiting. */
  get pending(): number {
    return this.timers.filter((timer) => timer.live).length;
  }
}

export class FakeSocket implements WaSocket {
  readonly emitter = new EventEmitter();
  readonly ev = {
    on: <K extends keyof WaEvents>(event: K, handler: (data: WaEvents[K]) => void) =>
      this.emitter.on(event, handler),
  };
  /** Everything called, in order, e.g. "presence:composing". */
  readonly calls: string[] = [];
  /** Each send: `text` is the text or the caption, `content` all of it. */
  readonly sent: {
    jid: string;
    text: string;
    quoted: RawMessage | undefined;
    content: OutgoingContent;
  }[] = [];
  readonly pairingCodes: string[] = [];
  readonly historyRequests: number[] = [];
  ended = false;
  loggedOut = false;
  failDownload = false;
  /**
   * How the server answers each send: "ok" takes it, an error code refuses it,
   * null never answers. The ack comes before sendMessage answers, as it can
   * on a real socket; with null the test can `ack` by hand.
   */
  ackWith: "ok" | string | null = "ok";
  private readonly ackHandlers: ((ack: ServerAck) => void)[] = [];
  /** What fetchMessageHistory delivers: called when the extension asks. */
  onHistoryRequest: () => void = () => undefined;

  readonly options: SocketOptions;

  constructor(options: SocketOptions) {
    this.options = options;
  }

  emit<K extends keyof WaEvents>(event: K, data: WaEvents[K]): void {
    this.emitter.emit(event, data);
  }

  async sendMessage(
    jid: string,
    content: OutgoingContent,
    options?: { quoted?: RawMessage },
  ): Promise<RawMessage | undefined> {
    this.calls.push("send");
    const text = "text" in content ? content.text : "caption" in content ? content.caption : "";
    this.sent.push({ jid, text: text ?? "", quoted: options?.quoted, content });
    const id = `SENT${this.sent.length}`;
    if (this.ackWith !== null) this.ack(id, this.ackWith === "ok" ? null : this.ackWith);
    return {
      key: { remoteJid: jid, id, fromMe: true },
      message: { conversation: text || "[file]" },
      messageTimestamp: 1_800_000_000,
    };
  }

  onAck(handler: (ack: ServerAck) => void): void {
    this.ackHandlers.push(handler);
  }

  /** The server acks message `id`: taken, or refused with `error`. */
  ack(id: string, error: string | null = null): void {
    for (const handler of this.ackHandlers) handler({ id, error });
  }

  async requestPairingCode(digits: string): Promise<string> {
    this.calls.push(`pairing:${digits}`);
    this.pairingCodes.push(digits);
    return "ABCD-EFGH";
  }

  /** The key each history request paged back from. */
  readonly historyKeys: NonNullable<RawMessage["key"]>[] = [];

  async fetchMessageHistory(
    count: number,
    key: NonNullable<RawMessage["key"]>,
    oldestMs: number,
  ): Promise<string> {
    this.calls.push("history");
    this.historyRequests.push(count, oldestMs);
    this.historyKeys.push(key);
    this.onHistoryRequest();
    return "request";
  }

  /** What `pnForLid` knows: LID jid to phone-number jid. */
  readonly lidMap = new Map<string, string>();
  readonly lookups: string[] = [];
  failLookup = false;

  async pnForLid(lid: string): Promise<string | null> {
    this.lookups.push(lid);
    if (this.failLookup) throw new Error("lookup failed");
    return this.lidMap.get(lid) ?? null;
  }

  /** The members each group's metadata lists. */
  readonly groups = new Map<string, GroupParticipant[]>();

  async groupParticipants(jid: string): Promise<GroupParticipant[]> {
    const found = this.groups.get(jid);
    if (found === undefined) throw new Error(`no group metadata for ${jid}`);
    return found;
  }

  async presenceSubscribe(jid: string): Promise<void> {
    this.calls.push(`subscribe:${jid}`);
  }

  async sendPresenceUpdate(presence: "composing" | "paused", jid?: string): Promise<void> {
    this.calls.push(`presence:${presence}:${jid ?? ""}`);
  }

  end(): void {
    this.ended = true;
    this.calls.push("end");
  }

  async logout(): Promise<void> {
    this.loggedOut = true;
    this.calls.push("logout");
  }

  async updateMediaMessage(message: RawMessage): Promise<RawMessage> {
    return message;
  }

  async downloadMedia(): Promise<Uint8Array> {
    if (this.failDownload) throw new Error("gone from the server");
    return new Uint8Array([0xff, 0xd8, 0xff, 0xd9]);
  }
}

/** The WA Web version the fake runtime says is live. */
export const LIVE_VERSION: WaVersion = [2, 3000, 1056722174];

export const fakeCodec: Codec = {
  stringify: (value) => JSON.stringify(value),
  parse: (text) => JSON.parse(text),
  initCreds: () => ({ noiseKey: "n", registered: false }),
  reviveKey: (_type, value) => value,
  reviveMessage: (value) => value as RawMessage,
};

export type Harness = {
  fake: FakeApi;
  clock: FakeClock;
  folder: string;
  sockets: FakeSocket[];
  /** Each `latestVersion` call's `force`. */
  versionAsks: boolean[];
  /** From now on `latestVersion` waits until `releaseVersion`, so a test can act during a fetch. */
  holdVersion: () => void;
  releaseVersion: () => void;
  /** The newest socket. */
  sock: () => FakeSocket;
  stop: () => void;
  /** The status line the extension set last. */
  status: () => string;
  /** Calls whatsapp_link with `action` (link, unlink, pause, resume): what it answers. */
  press: (action: string) => Promise<string>;
};

export async function start(
  options: {
    secrets?: Record<string, string>;
    features?: string[];
    settings?: Record<string, number>;
    /** The codec in place of `fakeCodec`, e.g. Baileys' own from `loadBaileys`. */
    codec?: Codec;
    /** `latestVersion` throws, as when the version cannot be fetched. */
    versionFails?: boolean;
  } = {},
): Promise<Harness> {
  const folder = mkdtempSync(join(tmpdir(), "wa-test-"));
  const fake = fakeApi({
    folder,
    ...(options.features === undefined ? {} : { features: options.features }),
    ...(options.settings === undefined ? {} : { settings: options.settings }),
  });
  for (const [key, value] of Object.entries(options.secrets ?? {})) fake.secrets.set(key, value);
  const clock = new FakeClock();
  const sockets: FakeSocket[] = [];
  const versionAsks: boolean[] = [];
  const versionFails = options.versionFails === true;
  const hold = { on: false, waiting: [] as (() => void)[] };
  const runtime: Runtime = {
    codec: options.codec ?? fakeCodec,
    makeSocket: (socketOptions) => {
      const sock = new FakeSocket(socketOptions);
      sockets.push(sock);
      return sock;
    },
    latestVersion: async (force) => {
      versionAsks.push(force === true);
      if (versionFails) throw new Error("no network");
      if (hold.on) await new Promise<void>((resolve) => hold.waiting.push(resolve));
      return LIVE_VERSION;
    },
  };
  const stop = await activate(fake.api, { runtime, clock });
  return {
    fake,
    clock,
    folder,
    sockets,
    versionAsks,
    holdVersion: () => {
      hold.on = true;
    },
    releaseVersion: () => {
      hold.on = false;
      for (const resolve of hold.waiting.splice(0)) resolve();
    },
    sock: () => {
      const [last] = sockets.slice(-1);
      if (last === undefined) throw new Error("no socket was made");
      return last;
    },
    stop,
    status: () => fake.statuses.at(-1) ?? "",
    press: (action) => fake.callTool("whatsapp_link", { action }),
  };
}

/** Lets pending promise callbacks run. */
export async function settle(): Promise<void> {
  for (let round = 0; round < 8; round++) await new Promise((resolve) => setTimeout(resolve, 0));
}

/** Credentials as a finished link leaves them. */
export const LINKED_CREDS = JSON.stringify({
  noiseKey: "n",
  registered: true,
  me: { id: "46701234567:12@s.whatsapp.net", name: "Me" },
});

/** Links through the pairing dialog the way a phone would, leaving the extension connected. */
export async function linkThroughDialog(harness: Harness): Promise<void> {
  await harness.press("link");
  await settle();
  const first = harness.sock();
  first.emit("connection.update", { qr: "QR-1" });
  const creds = first.options.auth.creds;
  Object.assign(creds, { me: { id: "46701234567:12@s.whatsapp.net" }, registered: true });
  first.emit("creds.update", { me: { id: "46701234567:12@s.whatsapp.net" } });
  first.emit("connection.update", {
    connection: "close",
    lastDisconnect: { error: { output: { statusCode: 515 } } },
  });
  await settle();
  harness.sock().emit("connection.update", { connection: "open" });
  await settle();
}

/** Seeds a one-to-one chat of `texts` (alternating from them and from me) through a history sync. */
export function seedChat(sock: FakeSocket, jid: string, name: string, texts: string[]): void {
  sock.emit("messaging-history.set", {
    chats: [{ id: jid, name, unreadCount: 0, conversationTimestamp: 1_800_000_000 }],
    contacts: [{ id: jid, name }],
    messages: texts.map((text, index) => ({
      key: { remoteJid: jid, id: `M${index + 1}`, fromMe: index % 2 === 1 },
      message: { conversation: text },
      messageTimestamp: 1_800_000_000 - (texts.length - index) * 60,
      pushName: name,
    })),
  });
}
