/**
 * WhatsApp, in prifly: the reader's own WhatsApp as a linked device (like
 * WhatsApp Web) through Baileys, running inside prifly's host process.
 *
 * A toolbox for sessions, with no boards, chips or launchers: sessions read
 * chats, export whole conversations, read what is new, save media, send (each
 * send confirmed by the reader on a card) and link or unlink. The one thing it
 * shows is its status line in Settings → Extensions (`status.ts`). See
 * `whatsapp.ts` for the link, `tools.ts` for the tools and `pacing.ts` for how
 * fast it may send.
 */

import type { ExtensionApi } from "@prifly/extension-api";
import { exportTool } from "./export";
import { newTool } from "./inbox";
import { linkTool } from "./link-tool";
import { type Clock, realClock } from "./pacing";
import { mediaTool, sendTool } from "./send";
import { loadBaileys } from "./socket";
import { StatusLine, statusText } from "./status";
import { chatsTool, threadTool } from "./tools";
import type { Runtime } from "./types";
import { WhatsApp } from "./whatsapp";

/** What a test injects: a fake Baileys and a clock. The host passes only `api`. */
export type Injected = {
  runtime?: Runtime;
  /** Stands in for loading Baileys, to make that fail. */
  load?: () => Promise<Runtime>;
  clock?: Clock;
};

export async function activate(api: ExtensionApi, injected: Injected = {}): Promise<() => void> {
  const features = api.features ?? [];
  const { secrets } = api;
  const say = (text: string) => api.status?.(text);
  if (
    !features.includes("secrets") ||
    !features.includes("pair-dialog") ||
    secrets === undefined ||
    api.pair === undefined
  ) {
    say("WhatsApp needs a newer prifly: this one lacks the secret store or the pairing dialog");
    return () => undefined;
  }
  let runtime: Runtime;
  try {
    runtime = injected.runtime ?? (await (injected.load ?? loadBaileys)());
  } catch (caught) {
    const message = caught instanceof Error ? caught.message : String(caught);
    api.log("baileys_load_failed", { message });
    say(`WhatsApp could not start: ${message}`);
    return () => undefined;
  }
  const clock = injected.clock ?? realClock;
  const wa = new WhatsApp(api, secrets, runtime, clock);
  const status = new StatusLine(
    (text) => say(text),
    clock,
    () => statusText(wa),
  );
  wa.onChange = (linkChanged) => status.refresh(linkChanged);
  api.tools?.register([
    chatsTool(wa),
    threadTool(wa),
    exportTool(wa),
    newTool(wa),
    mediaTool(wa),
    sendTool(wa),
    linkTool(wa),
  ]);
  status.refresh(true);
  try {
    await wa.start();
  } catch (caught) {
    api.log("start_failed", { message: caught instanceof Error ? caught.message : String(caught) });
  }
  return () => {
    status.stop();
    wa.stop();
  };
}
