/**
 * Offline catch-up, which Baileys 7.0.0 does only once (upstream issue #2954,
 * fix in PR #2926): the server sends one batch per `offline_batch` request and
 * holds everything after it, live messages included, until it is asked again.
 * Baileys sends the first request on `offline_preview`; this asks for the
 * follow-ups, after every 100 stanzas carrying the `offline` attribute and
 * every 10 s until the `offline` node says the catch-up is over.
 */

export const OFFLINE_BATCH = 100;
export const OFFLINE_RETRY_MS = 10_000;

/** The slice of Baileys' websocket this needs. */
export type OfflineWs = { on(event: string, handler: (...args: never[]) => void): unknown };

export type OfflineTimers = {
  setInterval(run: () => void, ms: number): unknown;
  clearInterval(timer: unknown): void;
};

/** Starts watching `ws`; `requestBatch` sends one `offline_batch count=100`. Returns what ends the watch. */
export function watchOfflineCatchUp(
  ws: OfflineWs,
  requestBatch: () => Promise<void>,
  timers: OfflineTimers = { setInterval, clearInterval },
): () => void {
  let stanzas = 0;
  let done = false;
  let timer: unknown = null;

  const stop = () => {
    done = true;
    if (timer !== null) timers.clearInterval(timer);
    timer = null;
  };
  const request = () => {
    if (done) return;
    stanzas = 0;
    // A closed socket refuses the send; the close ends the watch.
    void requestBatch().catch(() => undefined);
  };

  ws.on("frame", ((frame: { attrs?: Record<string, string> } | Uint8Array) => {
    if (done || frame instanceof Uint8Array || frame.attrs?.["offline"] === undefined) return;
    if (++stanzas >= OFFLINE_BATCH) request();
  }) as never);
  ws.on("CB:ib,,offline_preview", (() => {
    if (done || timer !== null) return;
    timer = timers.setInterval(request, OFFLINE_RETRY_MS);
  }) as never);
  ws.on("CB:ib,,offline", stop as never);
  ws.on("close", stop as never);
  return stop;
}
