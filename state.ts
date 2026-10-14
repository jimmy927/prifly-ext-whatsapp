/**
 * The little the extension remembers outside the message store: whether the
 * reader paused sending, and how far `whatsapp_new` has read (`state.json` in
 * the extension's folder). Unlinking forgets the cursor.
 */

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** Where `whatsapp_new` stopped: the newest time it returned, and the ids it returned at that second. */
export type NewCursor = { ts: number; ids: string[] };

export type State = {
  paused: boolean;
  /** Null until `whatsapp_new` is first called. */
  newCursor: NewCursor | null;
};

const file = (folder: string) => join(folder, "state.json");

const cursorOf = (value: unknown): NewCursor | null => {
  const found = value as Partial<NewCursor> | null | undefined;
  if (typeof found?.ts !== "number" || !Array.isArray(found.ids)) return null;
  return { ts: found.ts, ids: found.ids.filter((id): id is string => typeof id === "string") };
};

export function loadState(folder: string): State {
  try {
    if (!existsSync(file(folder))) return { paused: false, newCursor: null };
    const read = JSON.parse(readFileSync(file(folder), "utf8")) as Partial<State>;
    return { paused: read.paused === true, newCursor: cursorOf(read.newCursor) };
  } catch {
    // A damaged file is the same as none: the pause and the cursor are all that is lost.
    return { paused: false, newCursor: null };
  }
}

export function saveState(folder: string, state: State): void {
  writeFileSync(file(folder), JSON.stringify(state), { mode: 0o600 });
}
