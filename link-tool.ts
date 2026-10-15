/**
 * `whatsapp_link`: links WhatsApp by opening the pairing dialog over the
 * calling session, and also unlinks (after the reader confirms on a card),
 * pauses and resumes sending. What the Link WhatsApp board offered before.
 */

import type { ExtensionTool } from "@prifly/extension-api";
import { CANCELLED } from "./send";
import { text } from "./tools";
import type { WhatsApp } from "./whatsapp";

const ACTIONS = ["link", "unlink", "pause", "resume"] as const;
type Action = (typeof ACTIONS)[number];

const actionOf = (value: unknown): Action => {
  const given = text(value) || "link";
  const found = ACTIONS.find((action) => action === given);
  if (found === undefined) throw new Error(`action must be one of ${ACTIONS.join(", ")}.`);
  return found;
};

async function link(wa: WhatsApp, session: string): Promise<string> {
  if (wa.linked) return `WhatsApp is already linked as +${wa.number ?? ""}.`;
  if (wa.state === "linking") return "The Link WhatsApp dialog is already open.";
  await wa.link(session);
  return "The Link WhatsApp dialog is open. The reader scans its code with the phone (WhatsApp, Settings, Linked devices, Link a device) or types the code it gives. Call whatsapp_chats once they have.";
}

async function unlink(wa: WhatsApp): Promise<string> {
  if (!wa.linked && wa.state !== "linking") return "WhatsApp is not linked.";
  if (wa.api.confirm === undefined) {
    throw new Error("Not done: this prifly cannot show a confirm card; update prifly first.");
  }
  const confirmed = await wa.api.confirm({
    title: "Unlink WhatsApp",
    summary: "Unlink WhatsApp from prifly and delete everything it kept on this computer.",
    content: [
      `This unlinks WhatsApp${wa.number === null ? "" : ` (+${wa.number})`} from prifly. It deletes from this computer:`,
      "- the WhatsApp keys prifly holds",
      "- the message database",
      "- saved pictures and files, and exports kept in the extension's folder",
      "Exports already written to a session's scratchpad stay there.",
    ].join("\n"),
    details:
      "Logs prifly out as a linked device on the phone, then removes the keys from prifly's secret store.",
  });
  if (!confirmed) return CANCELLED;
  await wa.unlink();
  return "WhatsApp is unlinked; its messages and keys are removed from this computer.";
}

export function linkTool(wa: WhatsApp): ExtensionTool {
  return {
    name: "whatsapp_link",
    description:
      'Links the reader\'s WhatsApp to prifly as a linked device: opens the Link WhatsApp dialog, where the reader scans a code with the phone. Call it when a WhatsApp tool says WhatsApp is not linked. `action` "unlink" unlinks and deletes everything kept on this computer (the reader confirms on a card first); "pause" stops all sending until "resume".',
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: [...ACTIONS], description: "Default link" },
      },
      additionalProperties: false,
    },
    call: async (args, ctx) => {
      switch (actionOf(args["action"])) {
        case "link":
          return await link(wa, ctx.session);
        case "unlink":
          return await unlink(wa);
        case "pause":
          wa.setPaused(true);
          return "Sending is paused: whatsapp_send refuses until it is resumed.";
        case "resume":
          wa.setPaused(false);
          return "Sending is resumed; each send still waits for the reader to confirm it.";
      }
    },
  };
}
