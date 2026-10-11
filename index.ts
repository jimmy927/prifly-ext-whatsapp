/**
 * WhatsApp, in prifly: the reader's own WhatsApp as a linked device (like
 * WhatsApp Web) through Baileys, running inside prifly's host process.
 *
 * A chip in the status bar shows the link and offers Link, Unlink and Pause;
 * sessions get three tools (chats, thread, send), where sending is always a
 * draft the reader approves; "From a WhatsApp chat…" starts a session from a
 * thread. See `whatsapp.ts` for the link, `tools.ts` for the tools and
 * `pacing.ts` for how fast it may send.
 */

import type {
  ActionPicked,
  Decoration,
  ExtensionApi,
  Launch,
  LaunchChoice,
  LaunchItem,
} from "@prifly/extension-api";
import { chatChips, needsNewerPrifly, STATUS_KEY, statusChip } from "./chip";
import * as chats from "./launch";
import { type Clock, realClock } from "./pacing";
import { loadBaileys } from "./socket";
import { chatsTool, sendTool, threadTool } from "./tools";
import type { Runtime } from "./types";
import { WhatsApp } from "./whatsapp";

let current: WhatsApp | null = null;

/** What a test injects: a fake Baileys and a clock. The host passes only `api`. */
export type Injected = { runtime?: Runtime; clock?: Clock };

const UNSUPPORTED = "WhatsApp needs a newer prifly.";

export async function activate(api: ExtensionApi, injected: Injected = {}): Promise<() => void> {
  const features = api.features ?? [];
  const { secrets } = api;
  if (
    !features.includes("secrets") ||
    !features.includes("pair-dialog") ||
    secrets === undefined ||
    api.pair === undefined
  ) {
    api.show({}, [needsNewerPrifly()]);
    return () => api.show({}, []);
  }
  let runtime: Runtime;
  try {
    runtime = injected.runtime ?? (await loadBaileys());
  } catch (caught) {
    const message = caught instanceof Error ? caught.message : String(caught);
    api.log("baileys_load_failed", { message });
    api.show({}, [unavailable(message)]);
    return () => api.show({}, []);
  }
  const wa = new WhatsApp(api, secrets, runtime, injected.clock ?? realClock);
  current = wa;
  wa.onChange = () => api.show(chatChips(wa), [statusChip(wa)]);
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

function unavailable(message: string): Decoration {
  return {
    key: STATUS_KEY,
    icon: "alert",
    label: "WhatsApp could not start",
    tone: "critical",
    details: [message],
  };
}

export function choices(_launchId: string, query: string): LaunchChoice[] {
  if (current === null) return [{ key: STATUS_KEY, title: UNSUPPORTED, tone: "muted" }];
  return chats.choices(current, query);
}

export async function open(_launchId: string, key: string): Promise<LaunchItem> {
  if (current === null) return { title: "WhatsApp", markdown: UNSUPPORTED };
  return await chats.open(current, key);
}

export async function launch(_launchId: string, key: string): Promise<Launch> {
  if (current === null) return { prompt: "", message: UNSUPPORTED };
  return await chats.launch(current, key);
}

export function launched(_launchId: string, key: string, sessionId: string): void {
  if (current !== null) chats.launched(current, key, sessionId);
}

/** The status chip's menu: Link…, Unlink, Pause sending, Resume sending. */
export async function action(
  key: string,
  actionId: string,
  _picked?: ActionPicked,
): Promise<string | undefined> {
  const wa = current;
  if (wa === null || key !== STATUS_KEY) return undefined;
  switch (actionId) {
    case "link":
      await wa.link();
      return "Follow the Link WhatsApp dialog.";
    case "unlink":
      await wa.unlink();
      return "WhatsApp unlinked; its messages and keys are removed.";
    case "pause":
      wa.setPaused(true);
      return "Sending is paused.";
    case "resume":
      wa.setPaused(false);
      return "Sending resumed.";
    default:
      return undefined;
  }
}
