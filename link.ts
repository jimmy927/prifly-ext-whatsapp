/** The dialog the reader links WhatsApp in: prifly draws the QR code and the typed code. */

import type { ExtensionApi, PairHandle, PairSpec } from "@prifly/extension-api";

export const PAIR_SPEC: PairSpec = {
  title: "Link WhatsApp",
  description:
    "This links prifly to your WhatsApp as a linked device, the way WhatsApp Web does. Every message prifly sends waits for you to confirm it first.",
  steps: [
    "On your phone, open WhatsApp and go to Settings, then Linked devices.",
    "Tap Link a device and point the phone at this code.",
  ],
  codeSteps: [
    "On your phone, open WhatsApp and go to Settings, then Linked devices.",
    "Tap Link a device, then Link with phone number instead, and type this code.",
  ],
  askPhone: true,
  phoneLabel: "Your phone number, with the country code",
  hint: "To unlink, ask a session to unlink WhatsApp, or remove prifly under Linked devices on your phone.",
};

/** The pairing dialog, over `sessionId` when given, or null on a prifly that has none. */
export function openPairDialog(api: ExtensionApi, sessionId?: string): PairHandle | null {
  return api.pair?.(sessionId === undefined ? PAIR_SPEC : { ...PAIR_SPEC, sessionId }) ?? null;
}

/** Only the digits of what the reader typed: `+46 70 123 45 67` becomes `46701234567`. */
export function phoneDigits(typed: string): string {
  return typed.replace(/\D/g, "");
}

/** How long the dialog stays after "Linked", for the reader to see the tick. */
export const LINKED_SHOWN_MS = 2_000;
