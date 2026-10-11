/**
 * WhatsApp, in prifly: the reader's own WhatsApp as a linked device (like
 * WhatsApp Web) through Baileys, running inside prifly's host process.
 *
 * Nothing goes in the status bar. The link shows on the "Link WhatsApp" board
 * (the launcher "From a WhatsApp chat…"), which also offers Link, Unlink and
 * Pause; a session started from a chat gets a chip. Sessions get three tools
 * (chats, thread, send), where sending is always a draft the reader approves;
 * the launcher starts a session from a thread. See `whatsapp.ts` for the link,
 * `tools.ts` for the tools and `pacing.ts` for how fast it may send.
 */

import type {
  ExtensionApi,
  Launch,
  LaunchBoard,
  LaunchChoice,
  LaunchItem,
} from "@prifly/extension-api";
import { chatChips, STATUS_KEY } from "./chip";
import * as chats from "./launch";
import { type Clock, realClock } from "./pacing";
import { loadBaileys } from "./socket";
import { chatsTool, sendTool, threadTool } from "./tools";
import type { Runtime } from "./types";
import { WhatsApp } from "./whatsapp";

let current: WhatsApp | null = null;
/** Why WhatsApp never started, for the board to say. */
let problem: chats.Problem | null = null;

/** What a test injects: a fake Baileys and a clock. The host passes only `api`. */
export type Injected = {
  runtime?: Runtime;
  /** Stands in for loading Baileys, to make that fail. */
  load?: () => Promise<Runtime>;
  clock?: Clock;
};

const NOT_RUNNING = "WhatsApp is not running.";

export async function activate(api: ExtensionApi, injected: Injected = {}): Promise<() => void> {
  const features = api.features ?? [];
  const { secrets } = api;
  const idle = (why: chats.Problem) => {
    problem = why;
    api.show({}, []);
    return () => {
      problem = null;
      api.show({}, []);
    };
  };
  if (
    !features.includes("secrets") ||
    !features.includes("pair-dialog") ||
    secrets === undefined ||
    api.pair === undefined
  ) {
    return idle({ kind: "old-prifly" });
  }
  let runtime: Runtime;
  try {
    runtime = injected.runtime ?? (await (injected.load ?? loadBaileys)());
  } catch (caught) {
    const message = caught instanceof Error ? caught.message : String(caught);
    api.log("baileys_load_failed", { message });
    return idle({ kind: "unavailable", message });
  }
  const wa = new WhatsApp(api, secrets, runtime, injected.clock ?? realClock);
  current = wa;
  problem = null;
  wa.onChange = () => api.show(chatChips(wa), []);
  api.tools?.register([chatsTool(wa), threadTool(wa), sendTool(wa)]);
  wa.onChange();
  try {
    await wa.start();
  } catch (caught) {
    api.log("start_failed", { message: caught instanceof Error ? caught.message : String(caught) });
  }
  return () => {
    wa.stop();
    api.show({}, []);
    if (current === wa) current = null;
  };
}

/** The board: the link's state, and the chats once linked. A throw is the board's own error line. */
export function choices(_launchId: string, query: string): LaunchBoard | LaunchChoice[] {
  if (problem !== null) return chats.problemBoard(problem);
  if (current === null) return [{ key: STATUS_KEY, title: NOT_RUNNING, tone: "muted" }];
  return chats.choices(current, query);
}

export async function open(_launchId: string, key: string): Promise<LaunchItem> {
  if (current === null) return { title: "WhatsApp", markdown: NOT_RUNNING };
  return await chats.open(current, key);
}

export async function launch(_launchId: string, key: string): Promise<Launch> {
  if (current === null) return { prompt: "", message: NOT_RUNNING };
  return await chats.launch(current, key);
}

export function launched(_launchId: string, key: string, sessionId: string): void {
  if (current !== null) chats.launched(current, key, sessionId);
}
