import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Harness, linkThroughDialog, seedChat, settle, start } from "./harness";

const ANNA = "46700000001@s.whatsapp.net";
const GROUP = "120363000000000001@g.us";

let running: Harness | null = null;
afterEach(() => {
  running?.stop();
  running = null;
});

async function linked(): Promise<Harness> {
  const h = await start();
  running = h;
  await linkThroughDialog(h);
  // Waits (typing, the phone's answer) pass at once unless a test moves the clock itself.
  h.clock.auto = true;
  return h;
}

describe("not linked", () => {
  test("every tool but whatsapp_link says to call whatsapp_link", async () => {
    const h = await start();
    running = h;
    const names = h.fake.tools().map((tool) => tool.name);
    expect(names.sort()).toEqual([
      "whatsapp_chats",
      "whatsapp_export",
      "whatsapp_link",
      "whatsapp_media",
      "whatsapp_new",
      "whatsapp_send",
      "whatsapp_thread",
    ]);
    for (const name of names.filter((each) => each !== "whatsapp_link")) {
      await expect(
        h.fake.callTool(name, { chat: "46700000001@s.whatsapp.net", text: "y", id: "M1" }),
      ).rejects.toThrow("WhatsApp is not linked: call whatsapp_link to link it.");
    }
    expect(h.fake.confirms).toHaveLength(0);
  });
});

describe("whatsapp_chats", () => {
  test("lists recent chats and narrows by query", async () => {
    const h = await linked();
    seedChat(h.sock(), ANNA, "Anna", ["hej", "hej själv"]);
    seedChat(h.sock(), "46700000002@s.whatsapp.net", "Bertil", ["tjena"]);
    const all = await h.fake.callTool("whatsapp_chats", {});
    expect(all).toContain("**Anna**");
    expect(all).toContain("**Bertil**");
    const some = await h.fake.callTool("whatsapp_chats", { query: "bert" });
    expect(some).toContain("Bertil");
    expect(some).not.toContain("Anna");
  });
});

describe("whatsapp_thread", () => {
  test("reads oldest first as Markdown", async () => {
    const h = await linked();
    seedChat(h.sock(), ANNA, "Anna", ["first", "second", "third"]);
    const thread = await h.fake.callTool("whatsapp_thread", { chat: "Anna" });
    expect(thread.indexOf("first")).toBeGreaterThan(-1);
    expect(thread.indexOf("first")).toBeLessThan(thread.indexOf("second"));
    expect(thread.indexOf("second")).toBeLessThan(thread.indexOf("third"));
    expect(thread).toContain("**Me:** second · id M2");
  });

  test("a picture is saved under the session's scratchpad and its path returned", async () => {
    const h = await linked();
    h.sock().emit("messages.upsert", {
      type: "append",
      messages: [
        {
          key: { remoteJid: ANNA, id: "IMG1", fromMe: false },
          message: { imageMessage: { caption: "look", mimetype: "image/jpeg", fileLength: 4 } },
          messageTimestamp: 1_799_999_000,
          pushName: "Anna",
        },
      ],
    });
    const scratchpad = mkdtempSync(join(tmpdir(), "wa-scratch-"));
    const thread = await h.fake.callTool("whatsapp_thread", { chat: ANNA }, { scratchpad });
    const path = join(scratchpad, "whatsapp", "46700000001_s.whatsapp.net", "1799999000-IMG1.jpg");
    expect(thread).toContain(path);
    expect(existsSync(path)).toBe(true);
    expect(readFileSync(path).length).toBe(4);
  });

  test("without a scratchpad the picture goes under the extension's media folder", async () => {
    const h = await linked();
    h.sock().emit("messages.upsert", {
      type: "append",
      messages: [
        {
          key: { remoteJid: ANNA, id: "IMG1", fromMe: false },
          message: { imageMessage: { mimetype: "image/png", fileLength: 4 } },
          messageTimestamp: 1_799_999_000,
        },
      ],
    });
    const thread = await h.fake.callTool("whatsapp_thread", { chat: ANNA });
    expect(thread).toContain(join(h.folder, "media", "46700000001_s.whatsapp.net"));
  });

  test("a media: false read saves nothing", async () => {
    const h = await linked();
    h.sock().emit("messages.upsert", {
      type: "append",
      messages: [
        {
          key: { remoteJid: ANNA, id: "IMG1", fromMe: false },
          message: { imageMessage: { mimetype: "image/png", fileLength: 4 } },
          messageTimestamp: 1_799_999_000,
        },
      ],
    });
    const thread = await h.fake.callTool("whatsapp_thread", { chat: ANNA, media: false });
    expect(thread).toContain("[image, not saved]");
    expect(existsSync(join(h.folder, "media"))).toBe(false);
  });

  test("asks the phone for older messages when the store runs out, then waits for them", async () => {
    const h = await linked();
    seedChat(h.sock(), ANNA, "Anna", ["newer one"]);
    h.sock().onHistoryRequest = () => {
      h.sock().emit("messaging-history.set", {
        chats: [],
        contacts: [],
        messages: [
          {
            key: { remoteJid: ANNA, id: "OLD", fromMe: false },
            message: { conversation: "older one" },
            messageTimestamp: 1_799_990_000,
          },
        ],
      });
    };
    const thread = await h.fake.callTool("whatsapp_thread", { chat: ANNA, limit: 5 });
    // 50 messages older than the oldest held, whose time goes in milliseconds.
    expect(h.sock().historyRequests).toEqual([50, 1_799_999_940_000]);
    expect(thread).toContain("older one");
    // A second read within 10 s does not ask again.
    await h.fake.callTool("whatsapp_thread", { chat: ANNA, limit: 5 });
    expect(h.sock().calls.filter((call) => call === "history")).toHaveLength(1);
  });

  test("with no answer from the phone the wait ends after 15 s", async () => {
    const h = await linked();
    seedChat(h.sock(), ANNA, "Anna", ["only one"]);
    h.clock.auto = false;
    const read = h.fake.callTool("whatsapp_thread", { chat: ANNA, limit: 5 });
    await settle();
    h.clock.advance(15_000);
    expect(await read).toContain("only one");
  });
});

const incoming = (jid: string, id: string, text: string, ts: number) => ({
  key: { remoteJid: jid, id, fromMe: false },
  message: { conversation: text },
  messageTimestamp: ts,
  pushName: "Someone",
});

describe("whatsapp_new", () => {
  test("returns only messages newer than the last call, grouped per chat, and advances", async () => {
    const h = await linked();
    const now = Math.floor(h.clock.now() / 1000);
    h.sock().emit("messages.upsert", {
      type: "notify",
      messages: [
        incoming(ANNA, "A1", "first from Anna", now - 100),
        incoming(GROUP, "G1", "first in the group", now - 90),
        incoming(ANNA, "A2", "second from Anna", now - 80),
        // Older than a day: not in the first look.
        incoming(ANNA, "OLD", "last week", now - 7 * 86_400),
      ],
    });
    h.clock.advance(15 * 60_000);
    expect(h.status()).toContain("· 4 unread");
    const first = await h.fake.callTool("whatsapp_new", {});
    expect(first).toStartWith("3 new WhatsApp messages in 2 chats in the last 24 hours.");
    // Named by the name they write under, as no chat or contact name is known.
    expect(first).toContain("## Someone (46700000001@s.whatsapp.net) · 2 new");
    expect(first.indexOf("first from Anna")).toBeLessThan(first.indexOf("second from Anna"));
    expect(first).toContain("first in the group");
    expect(first).not.toContain("last week");
    // Read here: the status line's unread count drops when it next refreshes.
    h.clock.advance(15 * 60_000);
    expect(h.status()).toContain("· 0 unread");

    const none = await h.fake.callTool("whatsapp_new", {});
    expect(none).toStartWith("No new WhatsApp messages since");

    h.sock().emit("messages.upsert", {
      type: "notify",
      messages: [
        // The same second as the newest already returned, but another message.
        incoming(ANNA, "A3", "same second", now - 80),
        incoming(ANNA, "A4", "later still", now - 10),
        // Mine: never "new".
        {
          ...incoming(ANNA, "ME1", "from me", now - 5),
          key: { remoteJid: ANNA, id: "ME1", fromMe: true },
        },
      ],
    });
    const second = await h.fake.callTool("whatsapp_new", {});
    expect(second).toStartWith("2 new WhatsApp messages in 1 chats since");
    expect(second).toContain("same second");
    expect(second).toContain("later still");
    expect(second).not.toContain("second from Anna");
    expect(second).not.toContain("from me");
    expect(await h.fake.callTool("whatsapp_new", {})).toStartWith("No new WhatsApp messages");
  });

  test("the cursor survives a restart, and a limit leaves the rest for the next call", async () => {
    const h = await linked();
    const now = Math.floor(h.clock.now() / 1000);
    h.sock().emit("messages.upsert", {
      type: "notify",
      messages: [1, 2, 3].map((n) => incoming(ANNA, `N${n}`, `message ${n}`, now - 100 + n)),
    });
    const some = await h.fake.callTool("whatsapp_new", { limit: 2 });
    expect(some).toContain("message 2");
    expect(some).not.toContain("message 3");
    expect(some).toContain("More new messages remain");
    const state = JSON.parse(readFileSync(join(h.folder, "state.json"), "utf8"));
    expect(state.newCursor.ts).toBe(now - 98);
    const rest = await h.fake.callTool("whatsapp_new", {});
    expect(rest).toContain("message 3");
    expect(rest).not.toContain("message 2");
  });
});

describe("whatsapp_media", () => {
  test("saves one message's media and returns its path", async () => {
    const h = await linked();
    h.sock().emit("messages.upsert", {
      type: "append",
      messages: [
        {
          key: { remoteJid: ANNA, id: "DOC1", fromMe: false },
          message: {
            documentMessage: { mimetype: "application/pdf", fileLength: 4, fileName: "a.pdf" },
          },
          messageTimestamp: 1_799_999_000,
        },
      ],
    });
    const scratchpad = mkdtempSync(join(tmpdir(), "wa-scratch-"));
    const answer = await h.fake.callTool(
      "whatsapp_media",
      { chat: ANNA, id: "DOC1" },
      { scratchpad },
    );
    const path = join(scratchpad, "whatsapp", "46700000001_s.whatsapp.net", "1799999000-DOC1.pdf");
    expect(answer).toBe(`Saved the document of message DOC1 to ${path}`);
    expect(existsSync(path)).toBe(true);
  });

  test("a download that fails says why", async () => {
    const h = await linked();
    h.sock().emit("messages.upsert", {
      type: "append",
      messages: [
        {
          key: { remoteJid: ANNA, id: "IMG1", fromMe: false },
          message: { imageMessage: { mimetype: "image/png", fileLength: 4 } },
          messageTimestamp: 1_799_999_000,
        },
      ],
    });
    h.sock().failDownload = true;
    await expect(h.fake.callTool("whatsapp_media", { chat: ANNA, id: "IMG1" })).rejects.toThrow(
      "Could not save the image of message IMG1: gone from the server",
    );
    seedChat(h.sock(), ANNA, "Anna", ["just text"]);
    await expect(h.fake.callTool("whatsapp_media", { chat: ANNA, id: "M1" })).rejects.toThrow(
      "carries no picture or file",
    );
  });
});
