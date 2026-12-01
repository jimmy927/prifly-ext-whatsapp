import { messageOf } from "./close";
import { type Clock, lookupGapMs, PACING, sleep } from "./pacing";
import type { MessageStore } from "./store";
import type { WaSocket } from "./types";

/**
 * Looks up the phone number behind each nameless LID contact, one lookup per
 * `lookupGapMs`, so their saved names can be found. It asks about each LID in
 * `lookedUp` once, stops when `alive()` says the connection is gone, and gives
 * up after three failures in a row; a failed lookup changes nothing. Answers
 * whether it asked about any LID.
 */
export async function backfillAliases(
  sock: WaSocket,
  store: MessageStore,
  clock: Clock,
  lookedUp: Set<string>,
  alive: () => boolean,
  log: (event: string, fields?: Record<string, string>) => void,
): Promise<boolean> {
  let failures = 0;
  const todo = store
    .unmappedLids()
    .filter((lid) => !lookedUp.has(lid))
    .slice(0, PACING.lookupsPerRun);
  for (const lid of todo) {
    await sleep(clock, lookupGapMs(clock.random()));
    if (!alive()) return false;
    lookedUp.add(lid);
    try {
      const pn = await sock.pnForLid(lid);
      if (pn !== null) store.addAlias(lid, pn);
      failures = 0;
    } catch (caught) {
      log("lid_lookup_failed", { message: messageOf(caught) });
      if (++failures >= 3) return false;
    }
  }
  return todo.length > 0;
}
