import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { activate, choices } from "../index";
import { backoffMs } from "../pacing";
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

describe("linking", () => {
  test("a QR code reaches the pairing dialog, with the planned wording", async () => {
    const h = await begin();
    expect(h.chip()).toBe("WhatsApp not linked");
    await h.press("link");
    await settle();
    const [pair] = h.fake.pairs;
    expect(pair?.spec.title).toBe("Link WhatsApp");
    expect(pair?.spec.askPhone).toBe(true);
    expect(pair?.spec.steps).toEqual([
      "On your phone, open WhatsApp and go to Settings, then Linked devices.",
      "Tap Link a device and point the phone at this code.",
    ]);
    expect(h.chip()).toBe("Linking…");
    h.sock().emit("connection.update", { qr: "QR-1" });
    expect(pair?.shown.qr).toBe("QR-1");
    expect(pair?.shown.status).toBe("Waiting for your phone");
    h.sock().emit("connection.update", { qr: "QR-2" });
    expect(pair?.shown.qr).toBe("QR-2");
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

  test("restartRequired after the scan reconnects at once and the chip turns green", async () => {
    const h = await begin();
    await linkThroughDialog(h);
    expect(h.sockets).toHaveLength(2);
    expect(h.clock.waits).not.toContain(1000);
    expect(h.chip()).toBe("WhatsApp linked · +46701234567");
    expect(h.fake.chip()?.tone).toBe("good");
    const pair = h.fake.pairs[0];
    expect(pair?.shown.linked).toBe(true);
    expect(pair?.shown.status).toBe("Linked as +46701234567");
    expect(pair?.closedByExtension).toBe(false);
    h.clock.advance(2000);
    expect(pair?.closedByExtension).toBe(true);
    expect(h.fake.secrets.has("creds")).toBe(true);
  });

  test("cancelling the dialog before the phone accepts drops the half-made link", async () => {
    const h = await begin();
    await h.press("link");
    await settle();
    h.fake.pairs[0]?.cancel();
    await settle();
    expect(h.chip()).toBe("WhatsApp not linked");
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
    expect(h.chip()).toBe("Reconnecting");
    expect(h.sockets).toHaveLength(1);
    expect(h.clock.waits.at(-1)).toBe(backoffMs(0, 0.5));
    expect(backoffMs(0, 0.5)).toBe(1000);
    h.clock.advance(1000);
    expect(h.sockets).toHaveLength(2);
    h.sock().emit("connection.update", closeWith(408));
    await settle();
    expect(h.clock.waits.at(-1)).toBe(2000);
    expect(backoffMs(30, 0.99)).toBeLessThanOrEqual(300_000);
    expect(backoffMs(30, 0.01)).toBeGreaterThan(200_000);
  });

  test("loggedOut clears the secrets and the store, greys the chip, tells once and never reconnects", async () => {
    const h = await begin();
    await linkThroughDialog(h);
    seedChat(h.sock(), "4670000001@s.whatsapp.net", "Anna", ["hej"]);
    h.fake.secrets.set("key:session:abc", "{}");
    h.sock().emit("connection.update", closeWith(401));
    await settle();
    expect(h.fake.secrets.size).toBe(0);
    expect(existsSync(join(h.folder, "messages.db"))).toBe(false);
    expect(h.chip()).toBe("WhatsApp not linked");
    expect(h.fake.chip()?.tone).toBe("muted");
    expect(h.fake.notices).toHaveLength(1);
    const sockets = h.sockets.length;
    h.clock.advance(600_000);
    await settle();
    expect(h.sockets).toHaveLength(sockets);
  });

  test("activate with stored credentials connects without opening the pairing dialog", async () => {
    const h = await begin({ secrets: { creds: LINKED_CREDS } });
    expect(h.sockets).toHaveLength(1);
    expect(h.fake.pairs).toHaveLength(0);
    expect(h.chip()).toBe("Reconnecting");
    h.sock().emit("connection.update", { connection: "open" });
    await settle();
    expect(h.chip()).toBe("WhatsApp linked · +46701234567");
  });

  test("the chip stays green across a host restart", async () => {
    const first = await begin();
    await linkThroughDialog(first);
    const kept = new Map(first.fake.secrets);
    first.stop();
    const second = await start({ secrets: Object.fromEntries(kept) });
    running = second;
    expect(second.fake.pairs).toHaveLength(0);
    second.sock().emit("connection.update", { connection: "open" });
    await settle();
    expect(second.chip()).toBe("WhatsApp linked · +46701234567");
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

describe("unlinking", () => {
  test("Unlink is one action and leaves no trace", async () => {
    const h = await begin();
    await linkThroughDialog(h);
    seedChat(h.sock(), "4670000001@s.whatsapp.net", "Anna", ["hej"]);
    h.fake.secrets.set("key:session:abc", "{}");
    const sock = h.sock();
    const chipActions = h.fake.chip()?.actions?.map((each) => each.id);
    expect(chipActions).toEqual(["pause", "unlink"]);
    expect(h.fake.chip()?.actions?.find((each) => each.id === "unlink")?.confirm).toBeUndefined();
    await h.press("unlink");
    await settle();
    expect(sock.loggedOut).toBe(true);
    expect(h.fake.secrets.size).toBe(0);
    for (const name of ["messages.db", "media", "chats"]) {
      expect(existsSync(join(h.folder, name))).toBe(false);
    }
    expect(h.chip()).toBe("WhatsApp not linked");
    // The logout's own "loggedOut" close is not a second goodbye.
    sock.emit("connection.update", closeWith(401));
    await settle();
    expect(h.fake.notices).toHaveLength(0);
  });

  test("the message store file is private (0600)", async () => {
    const h = await begin();
    await linkThroughDialog(h);
    const mode = statSync(join(h.folder, "messages.db")).mode & 0o777;
    expect(mode).toBe(0o600);
  });

  test("Pause and Resume sending toggle and persist", async () => {
    const h = await begin();
    await linkThroughDialog(h);
    await h.press("pause");
    expect(h.fake.chip()?.actions?.some((each) => each.id === "resume")).toBe(true);
    await h.press("resume");
    expect(h.fake.chip()?.actions?.some((each) => each.id === "pause")).toBe(true);
  });
});

describe("an old prifly", () => {
  test("without secrets and the pairing dialog it shows a grey chip and registers nothing", async () => {
    const fake = fakeApi({ features: ["settings"] });
    const stop = await activate(fake.api);
    expect(fake.chip()?.label).toBe("WhatsApp needs a newer prifly");
    expect(fake.chip()?.tone).toBe("muted");
    expect(fake.tools()).toHaveLength(0);
    expect(choices("chat", "")).toHaveLength(1);
    stop();
  });
});
