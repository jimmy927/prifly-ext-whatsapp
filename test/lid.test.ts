import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MessageStore } from "../store";
import { type Harness, linkThroughDialog, settle, start } from "./harness";

const PN = "46700000010@s.whatsapp.net";
const LID = "900000000001@lid";

let running: Harness | null = null;
afterEach(() => {
  running?.stop();
  running = null;
});

async function linked(): Promise<Harness> {
  const h = await start();
  running = h;
  await linkThroughDialog(h);
  h.clock.auto = true;
  return h;
}

/** The three rows of the bug: the saved name under the phone number, the chat and its messages under the LID. */
function seedLidChat(h: Harness, withPair = true): void {
  h.sock().emit("messaging-history.set", {
    chats: [{ id: LID, name: null, unreadCount: 2, conversationTimestamp: 1_800_000_100 }],
    contacts: [
      { id: PN, name: "Saved Name", notify: "Push", ...(withPair ? { lid: LID } : {}) },
      { id: LID, notify: "Push" },
    ],
    messages: [
      {
        key: { remoteJid: LID, id: "L1", fromMe: false, ...(withPair ? { remoteJidAlt: PN } : {}) },
        message: { conversation: "hello from the lid" },
        messageTimestamp: 1_800_000_100,
        pushName: "Push",
      },
    ],
  });
}

describe("a LID chat and the saved name", () => {
  test("a query by the saved name finds the LID chat and lists it under that name", async () => {
    const h = await linked();
    seedLidChat(h);
    const found = await h.fake.callTool("whatsapp_chats", { query: "saved name" });
    expect(found).toContain(`**Saved Name** \`${LID}\``);
    expect(found).not.toContain("Push");
    expect(await h.fake.callTool("whatsapp_chats", { query: "46700000010" })).toContain(LID);
  });

  test("the pairing alone can come from a message key", async () => {
    const h = await linked();
    seedLidChat(h, false);
    expect(await h.fake.callTool("whatsapp_chats", { query: "saved" })).toBe("No chats found.");
    h.sock().emit("messages.upsert", {
      type: "notify",
      messages: [
        {
          key: { remoteJid: LID, remoteJidAlt: PN, id: "L2", fromMe: false },
          message: { conversation: "again" },
          messageTimestamp: 1_800_000_200,
          pushName: "Push",
        },
      ],
    });
    expect(await h.fake.callTool("whatsapp_chats", { query: "saved" })).toContain("Saved Name");
  });

  test("the two addresses are one chat: newest activity, summed unread, merged thread", async () => {
    const h = await linked();
    seedLidChat(h);
    h.sock().emit("messaging-history.set", {
      chats: [{ id: PN, unreadCount: 3, conversationTimestamp: 1_800_000_050 }],
      contacts: [],
      messages: [
        {
          key: { remoteJid: PN, id: "P1", fromMe: true },
          message: { conversation: "earlier, by number" },
          messageTimestamp: 1_800_000_050,
        },
      ],
    });
    const chats = await h.fake.callTool("whatsapp_chats", {});
    expect(chats.match(/Saved Name/g)).toHaveLength(1);
    expect(chats).toContain("5 unread on the phone");
    expect(chats).toContain(`\`${LID}\``);
    expect(chats).toContain("hello from the lid");
    const byNumber = await h.fake.callTool("whatsapp_thread", { chat: PN });
    const byName = await h.fake.callTool("whatsapp_thread", { chat: "Saved Name" });
    for (const thread of [byNumber, byName]) {
      const earlier = thread.indexOf("earlier, by number");
      expect(earlier).toBeGreaterThan(-1);
      expect(earlier).toBeLessThan(thread.indexOf("hello from the lid"));
    }
  });

  test("a message under the LID gets the saved sender name, not the push name", async () => {
    const h = await linked();
    seedLidChat(h);
    const thread = await h.fake.callTool("whatsapp_thread", { chat: "Saved Name" });
    expect(thread).toContain("**Saved Name:** hello from the lid");
    expect(thread).not.toContain("**Push:**");
  });

  test("a LID with no known phone number shows its push name, then its number", async () => {
    const h = await linked();
    const other = "900000000002@lid";
    h.sock().emit("messaging-history.set", {
      chats: [{ id: LID, conversationTimestamp: 1_800_000_100 }, { id: other }],
      contacts: [{ id: LID, notify: "Push" }],
      messages: [LID, other].map((jid, index) => ({
        key: { remoteJid: jid, id: `N${index}`, fromMe: false },
        message: { conversation: "hi" },
        messageTimestamp: 1_800_000_100 - index,
      })),
    });
    const chats = await h.fake.callTool("whatsapp_chats", {});
    expect(chats).toContain(`**Push** \`${LID}\``);
    expect(chats).toContain(`**+900000000002** \`${other}\``);
  });

  test("whatsapp_send takes the saved name, the number or the LID and goes to the address of the latest incoming message", async () => {
    const h = await linked();
    seedLidChat(h);
    for (const chat of ["Saved Name", PN, LID]) {
      h.fake.answerConfirm(true);
      await h.fake.callTool("whatsapp_send", { chat, text: "hi" });
    }
    expect(h.sock().sent.map((each) => each.jid)).toEqual([LID, LID, LID]);
  });
});

describe("the aliases table", () => {
  test("an old db without it migrates and keeps its rows", () => {
    const folder = mkdtempSync(join(tmpdir(), "wa-test-"));
    const old = new Database(join(folder, "messages.db"));
    old.exec(`
      CREATE TABLE chats (jid TEXT PRIMARY KEY, name TEXT NOT NULL DEFAULT '', last_ts INTEGER NOT NULL DEFAULT 0, unread INTEGER NOT NULL DEFAULT 0, unseen INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE contacts (jid TEXT PRIMARY KEY, name TEXT NOT NULL DEFAULT '', notify TEXT NOT NULL DEFAULT '');
      INSERT INTO contacts (jid, name) VALUES ('${PN}', 'Saved Name');
    `);
    old.close();
    const store = MessageStore.open(folder);
    expect(store.nameOf(PN)).toBe("Saved Name");
    store.addAlias(LID, PN);
    expect(store.nameOf(LID)).toBe("Saved Name");
    store.close();
  });
});

describe("the backfill of nameless LID contacts", () => {
  /** A LID chat that arrived with no pairing; the connection opens again so the backfill runs. */
  async function reopened(h: Harness): Promise<void> {
    seedLidChat(h, false);
    h.sock().emit("connection.update", { connection: "open" });
    await settle();
  }

  test("looks the number up, paced, and the saved name then shows", async () => {
    const h = await linked();
    h.sock().lidMap.set(LID, PN);
    const before = h.clock.waits.length;
    await reopened(h);
    expect(h.sock().lookups).toEqual([LID]);
    expect(h.clock.waits.slice(before)).toContain(3_000);
    expect(await h.fake.callTool("whatsapp_chats", { query: "saved name" })).toContain(LID);
  });

  test("a failing lookup leaves the rows as they were and is not retried in this run", async () => {
    const h = await linked();
    h.sock().failLookup = true;
    await reopened(h);
    expect(await h.fake.callTool("whatsapp_chats", {})).toContain(`**Push** \`${LID}\``);
    h.sock().emit("connection.update", { connection: "open" });
    await settle();
    expect(h.sock().lookups).toEqual([LID]);
  });
});
