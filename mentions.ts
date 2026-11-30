/**
 * Tagging people in a group message (`mentions` of `whatsapp_send`). WhatsApp
 * notifies a person only when the message carries their jid in
 * `contextInfo.mentionedJid` and the text holds `@<user part of that jid>`
 * (what a phone writes when it tags someone). Here a mention is given as a jid,
 * a phone number or a name, resolved against the group's member list, and the
 * text is made to match. The card and the reader's edits use the names instead
 * of the numbers; `toShown` and `toWire` convert between the two.
 */

import { digitsOf } from "./message";
import { bareJid, isLidJid, isPnJid, type MessageStore } from "./store";
import type { GroupParticipant } from "./types";

/** One person tagged: `jid` as the group lists them, and the words in a text that stand for them. */
export type Mention = {
  jid: string;
  /** The user part of `jid`: the token `@<user>` is what the sent text holds. */
  user: string;
  /** What the person is called, or null when nothing is known but a number. */
  name: string | null;
  /** Other spellings (lower case, without the "@") that `toWire` turns into `@<user>`. */
  aliases: string[];
};

const WORD = "\\p{L}\\p{N}_";
const escapeRegex = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const userOf = (jid: string): string => jid.split("@")[0] ?? "";

/** `text` holds the token `@<user>`, not as the start of a longer word. */
export function hasToken(text: string, user: string): boolean {
  return new RegExp(`(?<![${WORD}])@${escapeRegex(user)}(?![${WORD}])`, "u").test(text);
}

/** Replaces each `@<key>` (case-insensitive, whole word) with `map`'s value for the key. */
function swapTokens(text: string, map: Map<string, string>): string {
  if (map.size === 0) return text;
  const keys = [...map.keys()].sort((a, b) => b.length - a.length).map(escapeRegex);
  const pattern = new RegExp(`(?<![${WORD}])@(${keys.join("|")})(?![${WORD}])`, "giu");
  return text.replace(pattern, (whole, key: string) => map.get(key.toLowerCase()) ?? whole);
}

/** The aliases that stand for exactly one of the mentions: a shared spelling is no token for either. */
function aliasMap(mentions: Mention[]): Map<string, string> {
  const owners = new Map<string, Set<string>>();
  for (const mention of mentions) {
    for (const alias of mention.aliases) {
      const key = alias.toLowerCase();
      owners.set(key, (owners.get(key) ?? new Set()).add(mention.user));
    }
  }
  const map = new Map<string, string>();
  for (const [key, users] of owners) {
    const [only] = users;
    if (users.size === 1 && only !== undefined) map.set(key, `@${only}`);
  }
  return map;
}

/**
 * The text as it goes out: `@Name` and `@<phone number>` of a mentioned person
 * become `@<user>`, and a person with no token in the text is tagged at the
 * start. Only the mentions whose token the text holds are `kept`.
 */
export function toWire(
  text: string,
  mentions: Mention[],
  insert: boolean,
): { text: string; kept: Mention[] } {
  let wire = swapTokens(text, aliasMap(mentions));
  if (insert) {
    const missing = mentions.filter((mention) => !hasToken(wire, mention.user));
    if (missing.length > 0) {
      wire = `${missing.map((mention) => `@${mention.user}`).join(" ")} ${wire}`.trimEnd();
    }
  }
  return { text: wire, kept: mentions.filter((mention) => hasToken(wire, mention.user)) };
}

/**
 * What the card calls a mention: its name, but only when `toWire` turns that
 * name back into this mention's token (no other mention shares it); else the number.
 */
export function labelOf(mention: Mention, mentions: Mention[]): string {
  const { name } = mention;
  if (name === null) return mention.user;
  const back = aliasMap(mentions).get(name.toLowerCase());
  return back === `@${mention.user}` ? name : mention.user;
}

/** The text for the reader: each `@<user>` as `@Name`. */
export function toShown(text: string, mentions: Mention[]): string {
  const map = new Map<string, string>();
  for (const mention of mentions) {
    const label = labelOf(mention, mentions);
    if (label !== mention.user) map.set(mention.user.toLowerCase(), `@${label}`);
  }
  return swapTokens(text, map);
}

type Member = { jid: string; addresses: string[]; names: string[] };

/** Each group member with every address and name known for them. */
function membersOf(store: MessageStore, participants: GroupParticipant[]): Member[] {
  return participants.map((participant) => {
    const listed = [participant.id, participant.lid, participant.phoneNumber].filter(
      (jid): jid is string => typeof jid === "string" && jid.includes("@"),
    );
    // The group's own lid <-> number pairs are the best mapping there is: remember them.
    const [lid, pn] = [listed.find(isLidJid), listed.find(isPnJid)];
    if (lid !== undefined && pn !== undefined) store.addAlias(lid, pn);
    const addresses = new Set(listed.map(bareJid));
    for (const address of [...addresses]) {
      const twin = store.twinOf(address);
      if (twin !== null) addresses.add(twin);
    }
    const names = new Set([...addresses].flatMap((address) => store.knownNames(address)));
    return { jid: bareJid(participant.id), addresses: [...addresses], names: [...names] };
  });
}

const describe = (member: Member): string =>
  `${member.names[0] ?? `@${userOf(member.jid)}`} (${member.jid})`;

/** The members one `spec` (jid, phone number or name) stands for; none, one or several. */
function matching(members: Member[], wanted: string): { how: "address" | "name"; found: Member[] } {
  const digits = wanted.replace(/\D/g, "");
  if (wanted.includes("@")) {
    const jid = bareJid(wanted).toLowerCase();
    return {
      how: "address",
      found: members.filter((member) =>
        member.addresses.some((each) => each.toLowerCase() === jid),
      ),
    };
  }
  if (digits.length >= 7 && /^[+\d\s()-]+$/.test(wanted)) {
    const found = members.filter((member) =>
      member.addresses.some((address) => userOf(address) === digits),
    );
    return { how: "address", found };
  }
  const lower = wanted.toLowerCase();
  const exact = members.filter((member) =>
    member.names.some((name) => name.toLowerCase() === lower),
  );
  if (exact.length > 0 || lower.length < 2) return { how: "name", found: exact };
  const partial = members.filter((member) =>
    member.names.some((name) => name.toLowerCase().includes(lower)),
  );
  return { how: "name", found: partial };
}

/**
 * Resolves each of `specs` to a member of the group, in order and without
 * repeats; throws, saying why, for one that is no one, no member, or several.
 */
export function resolveMentions(
  store: MessageStore,
  group: string,
  specs: string[],
  participants: GroupParticipant[],
): Mention[] {
  const members = membersOf(store, participants);
  const where = `the group ${store.nameOf(group)}`;
  const out: Mention[] = [];
  for (const spec of specs) {
    const wanted = spec.trim().replace(/^@/, "");
    if (wanted === "") throw new Error("Not sent: mentions: an empty entry.");
    const { how, found } = matching(members, wanted);
    const member = only(found, wanted, how, where);
    if (!out.some((each) => each.jid === member.jid)) out.push(mentionOf(member, how, wanted));
  }
  return out;
}

/** The one member of `found`, or why there is not exactly one. */
function only(found: Member[], wanted: string, how: "address" | "name", where: string): Member {
  const [member] = found;
  if (member === undefined) {
    throw new Error(
      how === "address"
        ? `Not sent: mentions: ${wanted} is not a member of ${where}.`
        : `Not sent: mentions: no one called "${wanted}" in ${where}. Use a member's jid or phone number.`,
    );
  }
  if (found.length > 1) {
    throw new Error(
      `Not sent: mentions: "${wanted}" is ambiguous in ${where}: ${found.map(describe).join("; ")}. Use the jid.`,
    );
  }
  return member;
}

/** `member` as a mention: every name and phone number they may be written under in a text. */
function mentionOf(member: Member, how: "address" | "name", wanted: string): Mention {
  const user = userOf(member.jid);
  const aliases = new Set<string>(member.names.map((name) => name.toLowerCase()));
  for (const address of member.addresses) {
    const digits = digitsOf(address);
    if (address.endsWith("@s.whatsapp.net") && digits !== user)
      aliases.add(digits).add(`+${digits}`);
  }
  // The caller's own spelling of a name.
  if (how === "name") aliases.add(wanted.toLowerCase());
  return { jid: member.jid, user, name: member.names[0] ?? null, aliases: [...aliases] };
}
