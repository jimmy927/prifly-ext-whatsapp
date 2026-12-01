/**
 * How fast this extension may talk to WhatsApp, in one place.
 *
 * These numbers are ours. WhatsApp publishes no limits for linked devices; they
 * are a guess at what a person typing replies by hand would never exceed, so the
 * number does not look like a bot. Change them here and nowhere else.
 *
 * Everything below is a pure function or takes an injected `Clock`, so the tests
 * run it without waiting.
 */

export const PACING = {
  /** The least time between two sends, whatever the jitter says. */
  minGapMs: 20_000,
  /** The usual gap, which the jitter moves by up to +-`jitter` of itself. */
  baseGapMs: 30_000,
  jitter: 0.4,
  perHour: 30,
  perDay: 150,
  /** "composing" lasts about this long per character of the message... */
  typingMsPerChar: 35,
  /** ...up to this much. */
  typingMaxMs: 8_000,
  /** History requests (`fetchMessageHistory`) are at least this far apart. */
  historyGapMs: 10_000,
  /** Looking up the phone number behind a LID: one lookup per this long (+-`jitter`), at most `lookupsPerRun` a run. */
  lookupGapMs: 3_000,
  lookupsPerRun: 200,
  /** Reconnecting after a drop: 1 s, 2 s, 4 s, ... up to this, each +-20 % so many hosts do not line up. */
  reconnectFirstMs: 1_000,
  reconnectMaxMs: 300_000,
  /**
   * A 405 means WhatsApp refused the version we announced: reconnect after this
   * long with a fresh version, at most `versionRetries` times in a row before
   * the normal backoff takes over (a 405 that stays has another cause).
   */
  versionRetryMs: 2_000,
  versionRetries: 3,
} as const;

const HOUR = 3_600_000;
const DAY = 86_400_000;

/** Time and chance, replaceable in a test. `setTimer` returns the function that cancels it. */
export type Clock = {
  now(): number;
  /** In [0, 1). */
  random(): number;
  setTimer(run: () => void, ms: number): () => void;
};

export const realClock: Clock = {
  now: () => Date.now(),
  random: () => Math.random(),
  setTimer: (run, ms) => {
    const timer = setTimeout(run, ms);
    return () => clearTimeout(timer);
  },
};

/** The wait before the next send: the base gap +-40 %, never under the minimum. */
export function gapMs(random: number): number {
  const jittered = PACING.baseGapMs * (1 + PACING.jitter * (2 * random - 1));
  return Math.max(PACING.minGapMs, Math.round(jittered));
}

/** The wait before reconnect attempt number `attempt` (0 is the first). */
export function backoffMs(attempt: number, random: number): number {
  const base = Math.min(
    PACING.reconnectMaxMs,
    PACING.reconnectFirstMs * 2 ** Math.min(attempt, 20),
  );
  return Math.min(PACING.reconnectMaxMs, Math.round(base * (0.8 + 0.4 * random)));
}

/** The wait between two LID lookups: the base gap +-40 %. */
export function lookupGapMs(random: number): number {
  return Math.round(PACING.lookupGapMs * (1 + PACING.jitter * (2 * random - 1)));
}

/** How long "composing" shows before a message of `length` characters. */
export function typingMs(length: number): number {
  return Math.min(PACING.typingMaxMs, Math.max(0, length) * PACING.typingMsPerChar);
}

/** Why a send may not be queued now, or null when it may. `sends` are the times of recent and queued sends. */
export function capReached(sends: readonly number[], now: number): string | null {
  const lastHour = sends.filter((at) => at > now - HOUR).length;
  if (lastHour >= PACING.perHour) {
    return `the limit of ${PACING.perHour} messages an hour is reached`;
  }
  const lastDay = sends.filter((at) => at > now - DAY).length;
  if (lastDay >= PACING.perDay) {
    return `the limit of ${PACING.perDay} messages a day is reached`;
  }
  return null;
}

/** `ms` of waiting, as a promise. */
export function sleep(clock: Clock, ms: number): Promise<void> {
  return new Promise((resolve) => {
    clock.setTimer(resolve, ms);
  });
}

type Job<T> = {
  run: () => Promise<T>;
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
};

/**
 * The one outbound queue of the number: a single send in flight, the gap
 * between sends, the hourly and daily caps. A job is refused (the error says
 * why) rather than parked when a cap is reached, so nothing waits for hours.
 */
export class SendQueue {
  private readonly sends: number[] = [];
  private readonly waiting: Job<unknown>[] = [];
  private inFlight = false;
  private lastSentAt: number | null = null;

  private readonly clock: Clock;

  constructor(clock: Clock) {
    this.clock = clock;
  }

  /** Jobs queued or running. */
  get pending(): number {
    return this.waiting.length + (this.inFlight ? 1 : 0);
  }

  /** Throws when a send cannot be queued now; the message says why. */
  check(): void {
    const reason = capReached(this.sends, this.clock.now());
    if (reason !== null) throw new Error(`Not sent: ${reason}. Try again later.`);
  }

  /** About how long until a job queued now would start. */
  etaMs(): number {
    const sinceLast = this.lastSentAt === null ? Infinity : this.clock.now() - this.lastSentAt;
    const firstWait = Math.max(0, PACING.baseGapMs - sinceLast);
    return this.pending === 0 ? firstWait : this.pending * PACING.baseGapMs;
  }

  enqueue<T>(run: () => Promise<T>): Promise<T> {
    try {
      this.check();
    } catch (caught) {
      return Promise.reject(caught);
    }
    this.sends.push(this.clock.now());
    return new Promise<T>((resolve, reject) => {
      this.waiting.push({ run, resolve, reject } as Job<unknown>);
      this.pump();
    });
  }

  private pump(): void {
    const job = this.waiting[0];
    if (this.inFlight || job === undefined) return;
    this.inFlight = true;
    const now = this.clock.now();
    const wait =
      this.lastSentAt === null
        ? 0
        : Math.max(0, this.lastSentAt + gapMs(this.clock.random()) - now);
    this.clock.setTimer(() => void this.start(job), wait);
  }

  private async start(job: Job<unknown>): Promise<void> {
    this.waiting.shift();
    try {
      job.resolve(await job.run());
    } catch (caught) {
      job.reject(caught);
    } finally {
      this.lastSentAt = this.clock.now();
      this.inFlight = false;
      this.pump();
    }
  }
}

/** History requests, at most one per `historyGapMs`. */
export class HistoryLimiter {
  private last: number | null = null;
  private readonly clock: Clock;

  constructor(clock: Clock) {
    this.clock = clock;
  }

  /** How long until a request may go: 0 when one may go now. */
  waitMs(): number {
    if (this.last === null) return 0;
    return Math.max(0, this.last + PACING.historyGapMs - this.clock.now());
  }

  /** True, and the request counted, when one may go now. */
  take(): boolean {
    const now = this.clock.now();
    if (this.last !== null && now - this.last < PACING.historyGapMs) return false;
    this.last = now;
    return true;
  }
}
