import { afterEach, describe, expect, test } from "bun:test";
import { OFFLINE_BATCH, OFFLINE_RETRY_MS, watchOfflineCatchUp } from "../offline";
import { PACING } from "../pacing";
import { NOT_LINKED_STATUS } from "../status";
import type { WaVersion } from "../types";
import { VERSION_TTL_MS, versionCache } from "../version";
import { type Harness, LINKED_CREDS, LIVE_VERSION, settle, start } from "./harness";

let running: Harness | null = null;
const begin = async (...args: Parameters<typeof start>) => {
  running = await start(...args);
  return running;
};
afterEach(() => {
  running?.stop();
  running = null;
});

const closeWith = (statusCode: number, message = "Connection Failure") => ({
  connection: "close" as const,
  lastDisconnect: { error: Object.assign(new Error(message), { output: { statusCode } }) },
});

describe("the announced version", () => {
  test("is fetched before the socket is made and handed to it", async () => {
    const h = await begin({ secrets: { creds: LINKED_CREDS } });
    expect(h.versionAsks).toEqual([false]);
    expect(h.sock().options.version).toEqual(LIVE_VERSION);
  });

  test("a failed fetch still connects, with the library's own version", async () => {
    const h = await begin({ secrets: { creds: LINKED_CREDS }, versionFails: true });
    expect(h.sockets).toHaveLength(1);
    expect(h.sock().options.version).toBeUndefined();
    expect(h.fake.logs.some((each) => each.event === "version_fetch_failed")).toBe(true);
  });

  test("a stop during the fetch wins: no socket is made", async () => {
    const h = await begin({ secrets: { creds: LINKED_CREDS } });
    h.sock().emit("connection.update", closeWith(408));
    await settle();
    h.holdVersion();
    h.clock.advance(1000);
    await settle();
    expect(h.versionAsks).toHaveLength(2);
    h.stop();
    h.releaseVersion();
    await settle();
    expect(h.sockets).toHaveLength(1);
  });

  test("an unlink during the fetch wins: no socket is made", async () => {
    const h = await begin({ secrets: { creds: LINKED_CREDS } });
    h.sock().emit("connection.update", closeWith(408));
    await settle();
    h.holdVersion();
    h.clock.advance(1000);
    await settle();
    h.fake.answerConfirm(true);
    await h.press("unlink");
    await settle();
    h.releaseVersion();
    await settle();
    expect(h.sockets).toHaveLength(1);
    expect(h.status()).toBe(NOT_LINKED_STATUS);
  });

  test("cache: fetched once, kept for the TTL, refetched when forced or expired, a fallback never kept", async () => {
    let now = 0;
    let asked = 0;
    let isLatest = true;
    const latest = versionCache(
      async () => {
        asked++;
        return { version: [2, 3000, asked] as WaVersion, isLatest };
      },
      () => now,
    );
    expect(await latest()).toEqual([2, 3000, 1]);
    expect(await latest()).toEqual([2, 3000, 1]);
    expect(asked).toBe(1);
    expect(await latest(true)).toEqual([2, 3000, 2]);
    now += VERSION_TTL_MS - 1;
    expect(await latest()).toEqual([2, 3000, 2]);
    now += 1;
    expect(await latest()).toEqual([2, 3000, 3]);
    isLatest = false;
    await latest(true);
    await latest();
    expect(asked).toBe(5);
  });
});

describe("a 405 close", () => {
  test("logs the code and message, then reconnects promptly with a fresh version", async () => {
    const h = await begin({ secrets: { creds: LINKED_CREDS } });
    h.sock().emit("connection.update", closeWith(405));
    await settle();
    const closed = h.fake.logs.find((each) => each.event === "connection_closed");
    expect(closed?.fields).toEqual({ code: 405, message: "Connection Failure" });
    expect(h.clock.waits.at(-1)).toBe(PACING.versionRetryMs);
    expect(h.status()).toBe("Linked · reconnecting…");
    h.clock.advance(PACING.versionRetryMs);
    await settle();
    expect(h.sockets).toHaveLength(2);
    expect(h.versionAsks).toEqual([false, true]);
  });

  test("is retried quickly only a few times in a row, then the normal backoff takes over", async () => {
    const h = await begin({ secrets: { creds: LINKED_CREDS } });
    for (let round = 0; round < PACING.versionRetries; round++) {
      h.sock().emit("connection.update", closeWith(405));
      await settle();
      expect(h.clock.waits.at(-1)).toBe(PACING.versionRetryMs);
      h.clock.advance(PACING.versionRetryMs);
      await settle();
    }
    h.sock().emit("connection.update", closeWith(405));
    await settle();
    expect(h.clock.waits.at(-1)).toBe(1000);
    h.clock.advance(1000);
    await settle();
    // Still refetching each time, but a connection that opens resets the quick retries.
    expect(h.versionAsks.at(-1)).toBe(true);
    h.sock().emit("connection.update", { connection: "open" });
    h.sock().emit("connection.update", closeWith(405));
    await settle();
    expect(h.clock.waits.at(-1)).toBe(PACING.versionRetryMs);
  });
});

describe("every close is logged", () => {
  test("with its code and a short message, null when there is none", async () => {
    const h = await begin({ secrets: { creds: LINKED_CREDS } });
    h.sock().emit("connection.update", closeWith(408, "x".repeat(500)));
    await settle();
    h.clock.advance(1000);
    await settle();
    h.sock().emit("connection.update", { connection: "close" });
    await settle();
    const closes = h.fake.logs.filter((each) => each.event === "connection_closed");
    expect(closes[0]?.fields?.["code"]).toBe(408);
    expect(String(closes[0]?.fields?.["message"]).length).toBe(200);
    expect(closes[1]?.fields).toEqual({ code: null, message: null });
  });
});

describe("offline catch-up", () => {
  type Handler = (...args: unknown[]) => void;
  function rig() {
    const handlers = new Map<string, Handler>();
    const ws = { on: (event: string, handler: Handler) => handlers.set(event, handler) };
    const timers: { run: () => void; ms: number; cleared: boolean }[] = [];
    let requests = 0;
    watchOfflineCatchUp(
      ws as never,
      async () => {
        requests++;
      },
      {
        setInterval: (run, ms) => {
          const timer = { run, ms, cleared: false };
          timers.push(timer);
          return timer;
        },
        clearInterval: (timer) => {
          (timer as { cleared: boolean }).cleared = true;
        },
      },
    );
    const frame = (attrs: Record<string, string>) => handlers.get("frame")?.({ attrs });
    return { handlers, timers, requests: () => requests, frame };
  }

  test("asks again after every 100 frames with the offline attribute, ignoring the others", () => {
    const r = rig();
    for (let i = 0; i < OFFLINE_BATCH * 2 - 1; i++) r.frame({ offline: "1" });
    expect(r.requests()).toBe(1);
    for (let i = 0; i < 500; i++) r.frame({ id: "live" });
    r.handlers.get("frame")?.(new Uint8Array([1, 2]));
    expect(r.requests()).toBe(1);
    r.frame({ offline: "2" });
    expect(r.requests()).toBe(2);
  });

  test("asks every 10 s after the preview, until the offline node arrives", () => {
    const r = rig();
    expect(r.timers).toHaveLength(0);
    r.handlers.get("CB:ib,,offline_preview")?.();
    r.handlers.get("CB:ib,,offline_preview")?.();
    expect(r.timers).toHaveLength(1);
    expect(r.timers[0]?.ms).toBe(OFFLINE_RETRY_MS);
    r.timers[0]?.run();
    r.timers[0]?.run();
    expect(r.requests()).toBe(2);
    r.handlers.get("CB:ib,,offline")?.();
    expect(r.timers[0]?.cleared).toBe(true);
    r.timers[0]?.run();
    for (let i = 0; i < OFFLINE_BATCH; i++) r.frame({ offline: "1" });
    expect(r.requests()).toBe(2);
  });

  test("stops when the connection closes", () => {
    const r = rig();
    r.handlers.get("CB:ib,,offline_preview")?.();
    r.handlers.get("close")?.();
    expect(r.timers[0]?.cleared).toBe(true);
    for (let i = 0; i < OFFLINE_BATCH; i++) r.frame({ offline: "1" });
    expect(r.requests()).toBe(0);
  });
});
