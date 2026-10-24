/**
 * `whatsapp_new`: the messages others sent since the last call, grouped per
 * chat. Where it stopped is kept in `state.json` (`newCursor`): the newest
 * message time it returned and the messages at that second, so the next call
 * returns only newer ones. The first call looks back a day.
 */

import type { ExtensionTool } from "@prifly/extension-api";
import { type StoredMessage, stamp, threadMarkdown } from "./message";
import { messageKey } from "./store";
import { count } from "./tools";
import type { WhatsApp } from "./whatsapp";

/** How far back the first call looks, in seconds. */
const FIRST_LOOK_S = 86_400;
const DEFAULT_LIMIT = 200;
const MOST = 1000;

/** The messages by chat (both addresses of a person are one), chats in the order their first message comes. */
function byChat(
  messages: readonly StoredMessage[],
  personOf: (jid: string) => string,
): Map<string, StoredMessage[]> {
  const chats = new Map<string, StoredMessage[]>();
  for (const message of messages) {
    const jid = personOf(message.jid);
    const list = chats.get(jid) ?? [];
    list.push(message);
    chats.set(jid, list);
  }
  return chats;
}

export function newTool(wa: WhatsApp): ExtensionTool {
  return {
    name: "whatsapp_new",
    description:
      "Returns the WhatsApp messages others sent since the last whatsapp_new call, grouped per chat, oldest first (the first call looks back 24 hours). Each call moves on: a message is returned once. Media shows as a placeholder with the message id; save it with whatsapp_media.",
    inputSchema: {
      type: "object",
      properties: {
        limit: {
          type: "number",
          description: `How many messages at most, default ${DEFAULT_LIMIT}, at most ${MOST}`,
        },
      },
      additionalProperties: false,
    },
    call: async (args) => {
      const store = wa.requireStore();
      const nowS = Math.floor(wa.clock.now() / 1000);
      const saved = wa.data.newCursor;
      const cursor = saved ?? { ts: nowS - FIRST_LOOK_S, ids: [] };
      const since = saved === null ? "in the last 24 hours" : `since ${stamp(cursor.ts)} UTC`;
      const limit = count(args["limit"], DEFAULT_LIMIT, MOST);
      const found = store.incomingSince(cursor.ts, cursor.ids, limit + 1);
      const messages = found.slice(0, limit);
      const newest = messages.at(-1);
      if (newest === undefined) {
        if (saved === null) wa.saveNewCursor({ ts: nowS, ids: [] });
        return `No new WhatsApp messages ${since}.`;
      }
      const atNewest = messages.filter((each) => each.ts === newest.ts).map(messageKey);
      wa.saveNewCursor({
        ts: newest.ts,
        ids: newest.ts === cursor.ts ? [...cursor.ids, ...atNewest] : atNewest,
      });
      const chats = byChat(messages, (jid) => store.personKey(jid));
      const parts = [...chats].map(([jid, list]) => {
        store.markSeen(jid);
        return threadMarkdown(
          `${store.nameOf(jid)} (${jid}) · ${list.length} new`,
          list,
          new Map(),
          (message) => store.senderNameOf(message),
        );
      });
      wa.onChange(false);
      const more =
        found.length > limit ? ["More new messages remain: call whatsapp_new again."] : [];
      return [
        `${messages.length} new WhatsApp messages in ${chats.size} chats ${since}.`,
        ...parts,
        ...more,
      ].join("\n\n");
    },
  };
}
