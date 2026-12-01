import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { activate } from "../index";
import { backoffMs } from "../pacing";
import { NOT_LINKED_STATUS, STATUS_EVERY_MS } from "../status";
import { fakeApi } from "./fake-api";
import { type Harness, LINKED_CREDS, linkThroughDialog, seedChat, settle, start } from "./harness";

let running: Harness | null = null;
const begin = async (...args: Parameters<typeof start>) => {
  running = await start(...args);
  return running;
};
afterEach(() => {
  running?.stop();
  running = null;
});

const closeWith = (statusCode: number) => ({
  connection: "close" as const,
  lastDisconnect: { error: { output: { statusCode } } },
});

const DROPPED = "Unlinked on the phone: ask a session to link WhatsApp again";
const LINKING = "Linking: follow the Link WhatsApp dialog";

describe("linking", () => {
  test("whatsapp_link opens the pairing dialog over the calling session, and a QR code reaches it", async () => {
    const h = await begin();
    expect(h.status()).toBe(NOT_LINKED_STATUS);
    expect(await h.press("link")).toContain("The Link WhatsApp dialog is open");
    await settle();
    const [pair] = h.fake.pairs;
    expect(pair?.spec.title).toBe("Link WhatsApp");
    expect(pair?.spec.sessionId).toBe("fake-session");
    expect(pair?.spec.askPhone).toBe(true);
    expect(pair?.spec.steps).toEqual([
      "On your phone, open WhatsApp and go to Settings, then Linked devices.",
      "Tap Link a device and point the phone at this code.",
    ]);
    expect(h.status()).toBe(LINKING);
    h.sock().emit("connection.update", { qr: "QR-1" });
    expect(pair?.shown.qr).toBe("QR-1");
    expect(pair?.shown.status).toBe("Waiting for your phone");
    h.sock().emit("connection.update", { qr: "QR-2" });
    expect(pair?.shown.qr).toBe("QR-2");
    expect(await h.press("link")).toBe("The Link WhatsApp dialog is already open.");
    expect(h.fake.pairs).toHaveLength(1);
  });

  test("a phone number typed in the dialog asks for a pairing code with only its digits", async () => {
    const h = await begin();
    await h.press("link");
    await settle();
    const pair = h.fake.pairs[0];
    h.sock().emit("connection.update", { qr: "QR-1" });
    pair?.typePhone("+46 (70) 123-45 67");
    await settle();
    expect(h.sock().pairingCodes).toEqual(["46701234567"]);
    expect(pair?.shown.code).toBe("ABCD-EFGH");
  });

  test("a phone typed before the first QR waits for the QR, then asks", async () => {
    const h = await begin();
    await h.press("link");
    await settle();
    h.fake.pairs[0]?.typePhone("46701234567");
    await settle();
    expect(h.sock().pairingCodes).toEqual([]);
    h.sock().emit("connection.update", { qr: "QR-1" });
    await settle();
    expect(h.sock().pairingCodes).toEqual(["46701234567"]);
  });

  test("restartRequired after the scan reconnects at once and the status line says linked", async () => {
    const h = await begin();
    await linkThroughDialog(h);
    expect(h.sockets).toHaveLength(2);
    expect(h.clock.waits).not.toContain(1000);
    expect(h.status()).toBe("Linked · 0 chats · 0 unread");
    const pair = h.fake.pairs[0];
    expect(pair?.shown.linked).toBe(true);
    expect(pair?.shown.status).toBe("Linked as +46701234567");
    expect(pair?.closedByExtension).toBe(false);
    h.clock.advance(2000);
    expect(pair?.closedByExtension).toBe(true);
    expect(h.fake.secrets.has("creds")).toBe(true);
    expect(await h.press("link")).toBe("WhatsApp is already linked as +46701234567.");
  });

  test("cancelling the dialog before the phone accepts drops the half-made link", async () => {
    const h = await begin();
    await h.press("link");
    await settle();
    h.fake.pairs[0]?.cancel();
    await settle();
    expect(h.status()).toBe(NOT_LINKED_STATUS);
    expect(h.fake.secrets.size).toBe(0);
  });
});

describe("staying connected", () => {
  test("any other close is retried with a growing backoff", async () => {
    const h = await begin({ secrets: { creds: LINKED_CREDS } });
    h.sock().emit("connection.update", { connection: "open" });
    await settle();
    h.sock().emit("connection.update", closeWith(408));
    await settle();
    expect(h.status()).toBe("Linked · reconnecting…");
    expect(h.sockets).toHaveLength(1);
    expect(h.clock.waits.at(-1)).toBe(backoffMs(0, 0.5));
    expect(backoffMs(0, 0.5)).toBe(1000);
    h.clock.advance(1000);
    await settle();
    expect(h.sockets).toHaveLength(2);
    h.sock().emit("connection.update", closeWith(408));
    await settle();
    expect(h.clock.waits.at(-1)).toBe(2000);
    expect(backoffMs(30, 0.99)).toBeLessThanOrEqual(300_000);
    expect(backoffMs(30, 0.01)).toBeGreaterThan(200_000);
  });

  test("loggedOut clears the secrets and the store, says so on the status line, tells once and never reconnects", async () => {
    const h = await begin();
    await linkThroughDialog(h);
    seedChat(h.sock(), "4670000001@s.whatsapp.net", "Anna", ["hej"]);
    h.fake.secrets.set("key:session:abc", "{}");
    h.sock().emit("connection.update", closeWith(401));
    await settle();
    expect(h.fake.secrets.size).toBe(0);
    expect(existsSync(join(h.folder, "messages.db"))).toBe(false);
    expect(h.status()).toBe(DROPPED);
    expect(h.fake.notices).toHaveLength(1);
    expect(h.fake.notices[0]?.text).toContain("Ask a session to link WhatsApp again");
    const sockets = h.sockets.length;
    h.clock.advance(600_000);
    await settle();
    expect(h.sockets).toHaveLength(sockets);
  });

  test("activate with stored credentials connects without opening the pairing dialog", async () => {
    const h = await begin({ secrets: { creds: LINKED_CREDS } });
    expect(h.sockets).toHaveLength(1);
    expect(h.fake.pairs).toHaveLength(0);
    expect(h.status()).toBe("Linked · connecting…");
    h.sock().emit("connection.update", { connection: "open" });
    await settle();
    expect(h.status()).toStartWith("Linked · 0 chats");
  });

  test("the link survives a host restart", async () => {
    const first = await begin();
    await linkThroughDialog(first);
    const kept = new Map(first.fake.secrets);
    first.stop();
    const second = await start({ secrets: Object.fromEntries(kept) });
    running = second;
    expect(second.fake.pairs).toHaveLength(0);
    second.sock().emit("connection.update", { connection: "open" });
    await settle();
    expect(second.status()).toStartWith("Linked · ");
  });

  test("deactivate ends the socket without logging out, and stops reconnecting", async () => {
    const h = await begin({ secrets: { creds: LINKED_CREDS } });
    const sock = h.sock();
    sock.emit("connection.update", closeWith(408));
    await settle();
    h.stop();
    expect(sock.ended).toBe(true);
    expect(sock.loggedOut).toBe(false);
    h.clock.advance(600_000);
    expect(h.sockets).toHaveLength(1);
    expect(h.fake.secrets.has("creds")).toBe(true);
  });

  test("credentials that never finished are discarded on start", async () => {
    const h = await begin({
      secrets: { creds: JSON.stringify({ noiseKey: "n" }), "key:pre-key:1": "{}" },
    });
    expect(h.sockets).toHaveLength(0);
    expect(h.fake.secrets.size).toBe(0);
  });
});

describe("the status line", () => {
  test("a link change shows at once; new messages show at most every 15 minutes", async () => {
    const h = await begin();
    await linkThroughDialog(h);
    expect(h.status()).toBe("Linked · 0 chats · 0 unread");
    const written = h.fake.statuses.length;
    seedChat(h.sock(), "46700000001@s.whatsapp.net", "Anna", ["hej"]);
    h.sock().emit("messages.upsert", {
      type: "notify",
      messages: [
        {
          key: { remoteJid: "46700000002@s.whatsapp.net", id: "N1", fromMe: false },
          message: { conversation: "hello" },
          messageTimestamp: 1_800_000_100,
        },
      ],
    });
    expect(h.fake.statuses).toHaveLength(written);
    h.clock.advance(STATUS_EVERY_MS - 1);
    expect(h.fake.statuses).toHaveLength(written);
    h.clock.advance(1);
    expect(h.status()).toBe("Linked · 2 chats · 1 unread");
    // One write for the whole burst, and nothing more until something changes.
    expect(h.fake.statuses).toHaveLength(written + 1);
    h.clock.advance(STATUS_EVERY_MS * 4);
    expect(h.fake.statuses).toHaveLength(written + 1);
    await h.press("pause");
    expect(h.status()).toBe("Linked · 2 chats · 1 unread · sending paused");
  });
});

describe("unlinking", () => {
  test("Unlink asks on a card, then leaves no trace", async () => {
    const h = await begin();
    await linkThroughDialog(h);
    seedChat(h.sock(), "4670000001@s.whatsapp.net", "Anna", ["hej"]);
    h.fake.secrets.set("key:session:abc", "{}");
    const sock = h.sock();
    h.fake.answerConfirm(true);
    await h.press("unlink");
    await settle();
    expect(h.fake.confirms[0]?.title).toBe("Unlink WhatsApp");
    expect(h.fake.confirms[0]?.summary).toBe(
      "Unlink WhatsApp from prifly and delete everything it kept on this computer.",
    );
    expect(h.fake.confirms[0]?.content).toContain("the message database");
    expect(sock.loggedOut).toBe(true);
    expect(h.fake.secrets.size).toBe(0);
    for (const name of ["messages.db", "media", "exports"]) {
      expect(existsSync(join(h.folder, name))).toBe(false);
    }
    expect(h.status()).toBe(NOT_LINKED_STATUS);
    // The logout's own "loggedOut" close is not a second goodbye.
    sock.emit("connection.update", closeWith(401));
    await settle();
    expect(h.fake.notices).toHaveLength(0);
  });

  test("a cancelled Unlink changes nothing", async () => {
    const h = await begin();
    await linkThroughDialog(h);
    h.fake.answerConfirm(false);
    expect(await h.press("unlink")).toBe("Not done: you cancelled");
    expect(h.sock().loggedOut).toBe(false);
    expect(h.fake.secrets.has("creds")).toBe(true);
    expect(h.status()).toStartWith("Linked · ");
  });

  // Windows has no POSIX file modes.
  test.skipIf(process.platform === "win32")(
    "the message store file is private (0600)",
    async () => {
      const h = await begin();
      await linkThroughDialog(h);
      const mode = statSync(join(h.folder, "messages.db")).mode & 0o777;
      expect(mode).toBe(0o600);
    },
  );

  test("Pause and Resume sending toggle and persist", async () => {
    const h = await begin();
    await linkThroughDialog(h);
    await h.press("pause");
    expect(h.status()).toEndWith("· sending paused");
    await h.press("resume");
    expect(h.status()).not.toContain("paused");
  });
});

describe("an old prifly", () => {
  test("without secrets and the pairing dialog the status line says so and nothing is registered", async () => {
    const fake = fakeApi({ features: ["settings", "status"] });
    const stop = await activate(fake.api);
    expect(fake.tools()).toHaveLength(0);
    expect(fake.statuses.at(-1)).toStartWith("WhatsApp needs a newer prifly");
    expect(fake.shown).toHaveLength(0);
    stop();
  });
});

describe("WhatsApp unavailable", () => {
  test("the status line carries the message, and nothing is shown elsewhere", async () => {
    const fake = fakeApi();
    const stop = await activate(fake.api, {
      load: async () => {
        throw new Error("baileys is not installed");
      },
    });
    expect(fake.statuses.at(-1)).toBe("WhatsApp could not start: baileys is not installed");
    expect(fake.shown).toHaveLength(0);
    stop();
  });
});

describe("the link's states on the status line", () => {
  test("not linked, linking, linked, link dropped, linking again", async () => {
    const h = await begin();
    expect(h.status()).toBe(NOT_LINKED_STATUS);
    await h.press("link");
    await settle();
    expect(h.status()).toBe(LINKING);
    h.sock().emit("connection.update", { qr: "QR-1" });
    h.fake.pairs[0]?.cancel();
    await settle();
    expect(h.status()).toBe(NOT_LINKED_STATUS);

    await linkThroughDialog(h);
    expect(h.status()).toBe("Linked · 0 chats · 0 unread");

    h.sock().emit("connection.update", closeWith(401));
    await settle();
    expect(h.status()).toBe(DROPPED);

    await h.press("link");
    await settle();
    expect(h.status()).toBe(LINKING);
    expect(h.fake.shown).toHaveLength(0);
    expect(h.fake.flags).toHaveLength(0);
  });
});
