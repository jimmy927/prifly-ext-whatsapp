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
  test("every tool says how to link", async () => {
    const h = await start();
    running = h;
    for (const name of ["whatsapp_chats", "whatsapp_thread", "whatsapp_send"]) {
      await expect(h.fake.callTool(name, { chat: "x", text: "y" })).rejects.toThrow(
        "WhatsApp is not linked: click Link in the WhatsApp chip",
      );
    }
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
    expect(thread).toContain("**Me:** second");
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
    expect(h.sock().historyRequests[0]).toBe(50);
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

describe("whatsapp_send", () => {
  test("cancelled: nothing is sent", async () => {
    const h = await linked();
    seedChat(h.sock(), ANNA, "Anna", ["hej"]);
    h.fake.answerDialog(null);
    const answer = await h.fake.callTool("whatsapp_send", { chat: "Anna", text: "hello" });
    expect(answer).toBe("Not sent: the reader cancelled.");
    expect(h.sock().sent).toHaveLength(0);
    const dialog = h.fake.dialogs[0];
    expect(dialog?.title).toBe("Send to Anna on WhatsApp");
    expect(dialog?.confirm).toBe("Send");
    expect(dialog?.text).toBe("hello");
    expect(dialog?.sessionId).toBe("fake-session");
    expect(dialog?.description).toContain("hej");
  });

  test("confirmed: presence updates, then exactly one send of the edited text", async () => {
    const h = await linked();
    seedChat(h.sock(), ANNA, "Anna", ["hej"]);
    h.fake.answerDialog("hello, edited");
    const answer = await h.fake.callTool("whatsapp_send", { chat: "Anna", text: "hello" });
    const calls = h.sock().calls.filter((call) => call !== "end");
    expect(calls.slice(-4)).toEqual([
      `subscribe:${ANNA}`,
      `presence:composing:${ANNA}`,
      `presence:paused:${ANNA}`,
      "send",
    ]);
    expect(h.sock().sent).toEqual([{ jid: ANNA, text: "hello, edited", quoted: undefined }]);
    expect(answer).toContain("Message id: SENT1");
    // "composing" lasts about 35 ms a character.
    expect(h.clock.waits).toContain("hello, edited".length * 35);
  });

  test("a group is read-only", async () => {
    const h = await linked();
    seedChat(h.sock(), GROUP, "The group", ["hi all"]);
    await expect(h.fake.callTool("whatsapp_send", { chat: GROUP, text: "hello" })).rejects.toThrow(
      "groups are read-only",
    );
    expect(h.fake.dialogs).toHaveLength(0);
    expect(h.sock().sent).toHaveLength(0);
    // ...but readable.
    expect(await h.fake.callTool("whatsapp_thread", { chat: GROUP })).toContain("hi all");
  });

  test("no first contact: a chat with no stored messages is refused before the reader is asked", async () => {
    const h = await linked();
    await expect(
      h.fake.callTool("whatsapp_send", { chat: "+46 70 999 99 99", text: "hello" }),
    ).rejects.toThrow("never starts a conversation");
    expect(h.fake.dialogs).toHaveLength(0);
  });

  test("paused: refused before the reader is asked", async () => {
    const h = await linked();
    seedChat(h.sock(), ANNA, "Anna", ["hej"]);
    await h.press("pause");
    await expect(h.fake.callTool("whatsapp_send", { chat: "Anna", text: "x" })).rejects.toThrow(
      "paused",
    );
    expect(h.fake.dialogs).toHaveLength(0);
  });

  test("an empty edited draft is not sent", async () => {
    const h = await linked();
    seedChat(h.sock(), ANNA, "Anna", ["hej"]);
    h.fake.answerDialog("   ");
    expect(await h.fake.callTool("whatsapp_send", { chat: "Anna", text: "x" })).toBe(
      "Not sent: the message was empty.",
    );
    expect(h.sock().sent).toHaveLength(0);
  });

  test("reply_to quotes the stored message", async () => {
    const h = await linked();
    seedChat(h.sock(), ANNA, "Anna", ["question?"]);
    h.fake.answerDialog("answer");
    await h.fake.callTool("whatsapp_send", { chat: "Anna", text: "answer", reply_to: "M1" });
    expect(h.sock().sent[0]?.quoted?.key?.id).toBe("M1");
  });

  test("a second send waits at least 20 s after the first", async () => {
    const h = await linked();
    seedChat(h.sock(), ANNA, "Anna", ["hej"]);
    h.fake.answerDialog("one");
    await h.fake.callTool("whatsapp_send", { chat: "Anna", text: "one" });
    const sentAt = h.clock.time;
    h.fake.answerDialog("two");
    await h.fake.callTool("whatsapp_send", { chat: "Anna", text: "two" });
    expect(h.sock().sent.map((each) => each.text)).toEqual(["one", "two"]);
    expect(h.clock.time - sentAt).toBeGreaterThanOrEqual(20_000);
  });
});
