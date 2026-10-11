/**
 * The little the extension remembers outside the message store: whether the
 * reader paused sending, and which chat each session was started from
 * (`state.json` in the extension's folder). Unlinking forgets the sessions.
 */

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export type State = {
  paused: boolean;
  /** Session id -> the chat's jid. */
  sessions: Record<string, string>;
};

const file = (folder: string) => join(folder, "state.json");

export function loadState(folder: string): State {
  try {
    if (!existsSync(file(folder))) return { paused: false, sessions: {} };
    const read = JSON.parse(readFileSync(file(folder), "utf8")) as Partial<State>;
    return { paused: read.paused === true, sessions: read.sessions ?? {} };
  } catch {
    // A damaged file is the same as none: pausing is the only thing lost.
    return { paused: false, sessions: {} };
  }
}

export function saveState(folder: string, state: State): void {
  writeFileSync(file(folder), JSON.stringify(state), { mode: 0o600 });
}
