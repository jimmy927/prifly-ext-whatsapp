import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { launch, launched, open } from "../index";
import { boardOf, type Harness, linkThroughDialog, seedChat, start } from "./harness";

const ANNA = "46700000001@s.whatsapp.net";

let running: Harness | null = null;
afterEach(() => {
  running?.stop();
  running = null;
});

async function linkedWithChat(): Promise<Harness> {
  const h = await start();
  running = h;
  await linkThroughDialog(h);
  seedChat(h.sock(), ANNA, "Anna", ["can you look at this?", "sure", "the screenshot is below"]);
  h.sock().emit("messages.upsert", {
    type: "append",
    messages: [
      {
        key: { remoteJid: ANNA, id: "IMG1", fromMe: false },
        message: { imageMessage: { caption: "the error", mimetype: "image/png", fileLength: 4 } },
        messageTimestamp: 1_799_999_990,
        pushName: "Anna",
      },
    ],
  });
  return h;
}

describe("the launcher", () => {
  test("not linked: one row that starts linking and starts no session", async () => {
    const h = await start();
    running = h;
    const rows = boardOf("").items;
    expect(rows.map((row) => row.title)).toEqual(["Link WhatsApp…"]);
    const answer = await launch("chat", rows[0]?.key ?? "");
    expect(answer.prompt).toBe("");
    expect(answer.message).toContain("Link WhatsApp");
    expect(h.fake.pairs).toHaveLength(1);
  });

  test("linked: recent chats, filtered by the query", async () => {
    await linkedWithChat();
    expect(boardOf("").items.map((row) => row.title)).toEqual(["Anna"]);
    expect(boardOf("zzz").items).toEqual([]);
  });

  test("open shows the messages as notes and the pictures as data URIs", async () => {
    await linkedWithChat();
    const item = await open("chat", ANNA);
    expect(item.title).toBe("Anna");
    expect(item.notes?.map((note) => note.text)).toContain("can you look at this?");
    expect(item.notes?.at(-1)?.text).toBe("[image] the error");
    expect(item.files?.[0]?.data?.startsWith("data:image/png;base64,")).toBe(true);
  });

  test("launch saves the thread and media under chats/<jid>/<stamp>/ and carries the pictures", async () => {
    const h = await linkedWithChat();
    const started = await launch("chat", ANNA);
    expect(started.name).toBe("WhatsApp: Anna");
    expect(started.prompt).toContain("can you look at this?");
    expect(started.prompt).toContain("whatsapp_send");
    expect(started.images).toHaveLength(1);
    expect(started.images?.[0]?.mediaType).toBe("image/png");
    const base = join(h.folder, "chats", "46700000001_s.whatsapp.net");
    const [stamp] = readdirSync(base);
    expect(stamp).toBeDefined();
    const folder = join(base, stamp ?? "");
    expect(started.prompt).toContain(folder);
    expect(existsSync(join(folder, "thread.md"))).toBe(true);
    expect(readFileSync(join(folder, "thread.md"), "utf8")).toContain("the screenshot is below");
    expect(readdirSync(folder).some((name) => name.endsWith(".png"))).toBe(true);
  });

  test("launched records the chat for the session, whose chip then counts new messages", async () => {
    const h = await linkedWithChat();
    launched("chat", ANNA, "session-1");
    const chip = () => h.fake.shown.at(-1)?.bySession["session-1"]?.[0];
    expect(chip()?.label).toBe("WhatsApp: Anna");
    h.sock().emit("messages.upsert", {
      type: "notify",
      messages: [
        {
          key: { remoteJid: ANNA, id: "NEW1", fromMe: false },
          message: { conversation: "are you there?" },
          messageTimestamp: 1_800_000_100,
          pushName: "Anna",
        },
      ],
    });
    expect(chip()?.label).toBe("WhatsApp: Anna (1)");
    expect(h.standing()).toContain("1 new since you last read them here");
    for (const bar of h.statusBars()) expect(bar).toEqual([]);
    // Only the chip lights: no session is prompted.
    expect(h.fake.notices).toHaveLength(0);
  });
});
