import { describe, expect, test } from "bun:test";
import { capReached, gapMs, HistoryLimiter, PACING, SendQueue, typingMs } from "../pacing";
import { FakeClock } from "./harness";

describe("gap", () => {
  test("is at least 20 s and within 40 % of the base, at both ends of the jitter", () => {
    expect(gapMs(0)).toBe(PACING.minGapMs);
    expect(gapMs(1)).toBeLessThanOrEqual(PACING.baseGapMs * 1.4);
    expect(gapMs(0.5)).toBe(PACING.baseGapMs);
    for (let step = 0; step <= 100; step++) {
      const gap = gapMs(step / 100);
      expect(gap).toBeGreaterThanOrEqual(20_000);
      expect(gap).toBeLessThanOrEqual(42_000);
    }
  });
});

describe("typing", () => {
  test("about 35 ms a character, at most 8 s", () => {
    expect(typingMs(10)).toBe(350);
    expect(typingMs(0)).toBe(0);
    expect(typingMs(10_000)).toBe(8000);
  });
});

describe("caps", () => {
  const now = 1_000_000_000;
  test("30 in the last hour stop the 31st", () => {
    const sends = Array.from({ length: 30 }, (_, index) => now - index * 60_000);
    expect(capReached(sends.slice(1), now)).toBeNull();
    expect(capReached(sends, now)).toContain("30 messages an hour");
  });

  test("150 in the last day stop the 151st, even spread over the hours", () => {
    const sends = Array.from({ length: 150 }, (_, index) => now - index * 500_000);
    expect(capReached(sends, now)).toContain("150 messages a day");
    expect(capReached(sends.slice(1), now)).toBeNull();
  });

  test("old sends stop counting", () => {
    const sends = Array.from({ length: 30 }, () => now - 3_700_000);
    expect(capReached(sends, now)).toBeNull();
  });
});

describe("the send queue", () => {
  test("one send in flight; the next starts only after the gap", async () => {
    const clock = new FakeClock();
    const queue = new SendQueue(clock);
    const order: string[] = [];
    let release: () => void = () => undefined;
    const first = queue.enqueue(async () => {
      order.push("first start");
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      order.push("first end");
      return 1;
    });
    const second = queue.enqueue(async () => {
      order.push("second start");
      return 2;
    });
    clock.advance(0);
    await Promise.resolve();
    expect(order).toEqual(["first start"]);
    clock.advance(60_000);
    expect(order).toEqual(["first start"]);
    release();
    expect(await first).toBe(1);
    clock.advance(19_999);
    await Promise.resolve();
    expect(order).toEqual(["first start", "first end"]);
    clock.advance(30_000);
    expect(await second).toBe(2);
    expect(order).toEqual(["first start", "first end", "second start"]);
  });

  test("the 31st send within an hour is refused and nothing is queued", async () => {
    const clock = new FakeClock();
    clock.auto = true;
    const queue = new SendQueue(clock);
    for (let index = 0; index < PACING.perHour; index++) {
      await queue.enqueue(async () => index);
    }
    expect(() => queue.check()).toThrow("30 messages an hour");
    expect(queue.enqueue(async () => 1)).rejects.toThrow("30 messages an hour");
    expect(queue.pending).toBe(0);
  });

  test("a failed send does not block the queue", async () => {
    const clock = new FakeClock();
    clock.auto = true;
    const queue = new SendQueue(clock);
    await expect(
      queue.enqueue(async () => {
        throw new Error("offline");
      }),
    ).rejects.toThrow("offline");
    expect(await queue.enqueue(async () => "ok")).toBe("ok");
  });
});

describe("history requests", () => {
  test("at most one per 10 s", () => {
    const clock = new FakeClock();
    const limiter = new HistoryLimiter(clock);
    expect(limiter.take()).toBe(true);
    clock.time += 9_999;
    expect(limiter.take()).toBe(false);
    clock.time += 1;
    expect(limiter.take()).toBe(true);
  });
});
