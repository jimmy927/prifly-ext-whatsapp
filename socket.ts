/**
 * The only file that imports Baileys at run time. `loadBaileys` imports it on
 * demand (so a host that never links WhatsApp never loads it) and answers the
 * socket factory and the codec the rest of the extension is given; tests give
 * them a fake instead and never get here.
 */

import type { Codec, RawMessage, Runtime, SocketOptions, WaSocket } from "./types";

type Fields = Record<string, string | number | boolean | null>;

/** A pino-shaped logger that says nothing, apart from warnings and errors, which go to prifly's log. */
function quietLogger(log: (event: string, fields?: Fields) => void) {
  const none = () => undefined;
  const say = (event: string) => (first: unknown, second?: unknown) => {
    const text = typeof first === "string" ? first : typeof second === "string" ? second : "";
    log(event, { message: text.slice(0, 300) });
  };
  const logger = {
    level: "warn",
    trace: none,
    debug: none,
    info: none,
    warn: say("baileys_warn"),
    error: say("baileys_error"),
    child: () => logger,
  };
  return logger;
}

export async function loadBaileys(): Promise<Runtime> {
  const baileys = await import("baileys");
  const { BufferJSON, initAuthCreds, proto } = baileys;

  const codec: Codec = {
    stringify: (value) => JSON.stringify(value, BufferJSON.replacer),
    parse: (text) => JSON.parse(text, BufferJSON.reviver),
    initCreds: () => initAuthCreds() as unknown as Record<string, unknown>,
    reviveKey: (type, value) =>
      type === "app-state-sync-key" && value !== null && typeof value === "object"
        ? proto.Message.AppStateSyncKeyData.fromObject(value as object)
        : value,
    reviveMessage: (value) => {
      const stored = value as RawMessage;
      const revived = proto.WebMessageInfo.fromObject(stored as object) as unknown as RawMessage;
      // The proto's key has no room for the alternate addresses and the addressing mode.
      revived.key = stored.key ?? null;
      return revived;
    },
  };

  const makeSocket = (options: SocketOptions): WaSocket => {
    const logger = quietLogger(options.log);
    const keys = baileys.makeCacheableSignalKeyStore(
      options.auth.keys as unknown as Parameters<typeof baileys.makeCacheableSignalKeyStore>[0],
      logger as never,
    );
    const sock = baileys.makeWASocket({
      auth: { creds: options.auth.creds as never, keys },
      browser: baileys.Browsers.macOS("Desktop"),
      // Not "online": the phone keeps its own notifications.
      markOnlineOnConnect: false,
      syncFullHistory: false,
      logger: logger as never,
    });
    return {
      ev: sock.ev as unknown as WaSocket["ev"],
      sendMessage: (jid, content, sendOptions) =>
        sock.sendMessage(jid, content as never, sendOptions as never) as unknown as Promise<
          RawMessage | undefined
        >,
      requestPairingCode: (digits) => sock.requestPairingCode(digits),
      fetchMessageHistory: (count, key, timestampMs) =>
        sock.fetchMessageHistory(count, key as never, timestampMs),
      pnForLid: (lid) => sock.signalRepository.lidMapping.getPNForLID(lid),
      groupParticipants: async (jid) =>
        (await sock.groupMetadata(jid)).participants.map((each) => ({
          id: each.id,
          lid: each.lid ?? null,
          phoneNumber: each.phoneNumber ?? null,
        })),
      presenceSubscribe: (jid) => sock.presenceSubscribe(jid),
      sendPresenceUpdate: (presence, jid) => sock.sendPresenceUpdate(presence, jid),
      end: (error) => sock.end(error),
      logout: () => sock.logout(),
      updateMediaMessage: (message) =>
        sock.updateMediaMessage(message as never) as unknown as Promise<RawMessage>,
      downloadMedia: (message) =>
        baileys.downloadMediaMessage(
          message as never,
          "buffer",
          {},
          { reuploadRequest: sock.updateMediaMessage, logger: logger as never },
        ),
      // The server answers every message stanza with an ack node; Baileys only
      // raises an event (messages.update, status ERROR) for one with an error.
      onAck: (handler) => {
        sock.ws.on("CB:ack,class:message", (node: { attrs: Record<string, string | undefined> }) =>
          handler({ id: node.attrs["id"] ?? "", error: node.attrs["error"] ?? null }),
        );
      },
    };
  };

  return { codec, makeSocket };
}
