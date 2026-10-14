import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stamp } from "../message";
import type { RawMessage } from "../types";
import { type Harness, linkThroughDialog, seedChat, start } from "./harness";

const ANNA = "46700000001@s.whatsapp.net";
const DAY = 86_400;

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

const old = (id: string, ts: number, text: string): RawMessage => ({
  key: { remoteJid: ANNA, id, fromMe: false },
  message: { conversation: text },
  messageTimestamp: ts,
  pushName: "Anna",
});

/** The phone's answers, one per request: each a history sync of these messages. */
function phoneAnswers(h: Harness, answers: RawMessage[][]): void {
  let asked = 0;
  h.sock().onHistoryRequest = () => {
    const messages = answers[asked++];
    if (messages === undefined) return;
    h.sock().emit("messaging-history.set", { chats: [], contacts: [], messages });
  };
}

describe("whatsapp_export", () => {
  test("pages back over several requests, older than the store keeps, and stops at the start", async () => {
    const h = await linked();
    seedChat(h.sock(), ANNA, "Anna", ["held one", "held two"]);
    // 60 and 90 days old: the store keeps 30 days, so only the export holds them.
    const base = 1_800_000_000;
    phoneAnswers(h, [
      [old("O3", base - 60 * DAY, "sixty days ago"), old("O2", base - 61 * DAY, "sixty-one")],
      [old("O1", base - 90 * DAY, "the very first")],
      // Nothing older: the phone repeats the oldest it has.
      [old("O1", base - 90 * DAY, "the very first")],
    ]);
    const scratchpad = mkdtempSync(join(tmpdir(), "wa-scratch-"));
    const answer = await h.fake.callTool("whatsapp_export", { chat: ANNA }, { scratchpad });

    expect(h.sock().historyKeys.map((key) => key.id)).toEqual(["M1", "O2", "O1"]);
    expect(answer).toContain("Exported 5 messages with Anna");
    expect(answer).toContain("From the store: 2; fetched from the phone: 3");
    expect(answer).toContain(
      "Start of the conversation reached: yes (the phone had nothing older)",
    );
    expect(answer).toContain(`Dates: ${stamp(base - 90 * DAY)} to `);
    const path = answer.match(/ to (\S+\.md)$/m)?.[1] ?? "";
    expect(
      path.startsWith(join(scratchpad, "whatsapp", "export-46700000001_s.whatsapp.net-")),
    ).toBe(true);
    const file = readFileSync(path, "utf8");
    const order = ["the very first", "sixty-one", "sixty days ago", "held one", "held two"];
    const at = order.map((text) => file.indexOf(text));
    expect(at.every((index) => index >= 0)).toBe(true);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
    // The store itself still keeps only its 30 days.
    expect(await h.fake.callTool("whatsapp_thread", { chat: ANNA, limit: 50 })).not.toContain(
      "sixty days ago",
    );
  });

  test("a phone that sends nothing makes the start only probable", async () => {
    const h = await linked();
    seedChat(h.sock(), ANNA, "Anna", ["only one"]);
    phoneAnswers(h, []);
    const answer = await h.fake.callTool("whatsapp_export", { chat: ANNA });
    expect(answer).toContain("Exported 1 messages");
    expect(answer).toContain("Start of the conversation reached: probably");
    // Without a scratchpad the file goes in the extension's exports folder, which Unlink removes.
    const path = answer.match(/ to (\S+\.md)$/m)?.[1] ?? "";
    expect(path.startsWith(join(h.folder, "exports"))).toBe(true);
    expect(existsSync(path)).toBe(true);
  });

  test("max_rounds caps the requests, and says the start was not reached", async () => {
    const h = await linked();
    seedChat(h.sock(), ANNA, "Anna", ["newest"]);
    const base = 1_800_000_000;
    phoneAnswers(h, [
      [old("O3", base - 3 * DAY, "three")],
      [old("O2", base - 4 * DAY, "four")],
      [old("O1", base - 5 * DAY, "five")],
    ]);
    const answer = await h.fake.callTool("whatsapp_export", { chat: ANNA, max_rounds: 2 });
    expect(h.sock().calls.filter((call) => call === "history")).toHaveLength(2);
    expect(answer).toContain("Exported 3 messages");
    expect(answer).toContain("Start of the conversation reached: no (stopped after 2 requests");
  });

  test("requests are spaced by the history limiter", async () => {
    const h = await linked();
    seedChat(h.sock(), ANNA, "Anna", ["newest"]);
    const base = 1_800_000_000;
    phoneAnswers(h, [[old("O2", base - 3 * DAY, "a")], [old("O1", base - 4 * DAY, "b")], []]);
    const times: number[] = [];
    const ask = h.sock().onHistoryRequest;
    h.sock().onHistoryRequest = () => {
      times.push(h.clock.now());
      ask();
    };
    await h.fake.callTool("whatsapp_export", { chat: ANNA });
    expect(times).toHaveLength(3);
    for (let i = 1; i < times.length; i++) {
      expect((times[i] ?? 0) - (times[i - 1] ?? 0)).toBeGreaterThanOrEqual(10_000);
    }
  });
});
