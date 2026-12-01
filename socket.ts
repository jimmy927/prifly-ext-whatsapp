/**
 * The only file that imports Baileys at run time. `loadBaileys` imports it on
 * demand (so a host that never links WhatsApp never loads it) and answers the
 * socket factory and the codec the rest of the extension is given; tests give
 * them a fake instead and never get here.
 */

import { OFFLINE_BATCH, type OfflineWs, watchOfflineCatchUp } from "./offline";
import type { Codec, RawMessage, Runtime, SocketOptions, WaSocket, WaVersion } from "./types";
import { versionCache } from "./version";

const VERSION_FETCH_TIMEOUT_MS = 8_000;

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
      ...(options.version === undefined ? {} : { version: options.version }),
      browser: baileys.Browsers.macOS("Desktop"),
      // Not "online": the phone keeps its own notifications.
      markOnlineOnConnect: false,
      syncFullHistory: false,
      logger: logger as never,
    });
    // Baileys asks for the first offline batch only; this asks for the rest. Its
    // end() drops the websocket's close listeners, so the close event stops it too.
    const stopOffline = watchOfflineCatchUp(sock.ws as unknown as OfflineWs, () =>
      sock.sendNode({
        tag: "ib",
        attrs: {},
        content: [{ tag: "offline_batch", attrs: { count: String(OFFLINE_BATCH) } }],
      }),
    );
    sock.ev.on("connection.update", (update) => {
      if (update.connection === "close") stopOffline();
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

  const latestVersion = versionCache(
    async () => {
      const found = await baileys.fetchLatestWaWebVersion({
        signal: AbortSignal.timeout(VERSION_FETCH_TIMEOUT_MS),
      });
      // Baileys swallows its own errors and answers its bundled version with isLatest false.
      if (found.isLatest !== true) {
        const reason = (found as { error?: unknown }).error;
        throw new Error(reason instanceof Error ? reason.message : "no live version found");
      }
      return { version: found.version as WaVersion, isLatest: true };
    },
    () => Date.now(),
  );

  return { codec, makeSocket, latestVersion };
}
