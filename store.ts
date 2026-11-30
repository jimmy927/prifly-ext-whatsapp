/**
 * Our own message store: plaintext SQLite (`messages.db` in the extension's
 * folder, mode 0600), holding chats, contacts and messages, pruned to the
 * `historyDays` setting and deleted on Unlink. It is plaintext on purpose —
 * querying a sealed store is awkward — so the file is the reader's own and the
 * folder goes the moment the link does.
 */

import { Database } from "bun:sqlite";
import { chmodSync, closeSync, openSync, rmSync } from "node:fs";
import { join } from "node:path";
import { digitsOf, type StoredMessage } from "./message";

export type ChatRow = {
  jid: string;
  name: string;
  lastTs: number;
  /** The phone's own unread count, as the history sync gave it. */
  unread: number;
  /** Messages that arrived while we were connected and have not been read in prifly. */
  unseen: number;
  isGroup: boolean;
  lastText: string;
};

type Row = Record<string, string | number | null>;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS chats (
  jid TEXT PRIMARY KEY, name TEXT NOT NULL DEFAULT '', last_ts INTEGER NOT NULL DEFAULT 0,
  unread INTEGER NOT NULL DEFAULT 0, unseen INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS contacts (
  jid TEXT PRIMARY KEY, name TEXT NOT NULL DEFAULT '', notify TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS messages (
  jid TEXT NOT NULL, id TEXT NOT NULL, from_me INTEGER NOT NULL, sender TEXT NOT NULL,
  sender_name TEXT NOT NULL, ts INTEGER NOT NULL, text TEXT NOT NULL, media TEXT NOT NULL,
  mime TEXT NOT NULL, size INTEGER NOT NULL, file_name TEXT NOT NULL, raw TEXT NOT NULL,
  PRIMARY KEY (jid, id)
);
CREATE INDEX IF NOT EXISTS messages_by_time ON messages (jid, ts);
CREATE TABLE IF NOT EXISTS aliases (lid TEXT PRIMARY KEY, pn TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS aliases_by_pn ON aliases (pn);
`;

const asMessage = (row: Row): StoredMessage => ({
  jid: String(row["jid"]),
  id: String(row["id"]),
  fromMe: row["from_me"] === 1,
  sender: String(row["sender"]),
  senderName: String(row["sender_name"]),
  ts: Number(row["ts"]),
  text: String(row["text"]),
  media: String(row["media"]) as StoredMessage["media"],
  mime: String(row["mime"]),
  size: Number(row["size"]),
  fileName: String(row["file_name"]),
  raw: String(row["raw"]),
});

/** Not conversations: status updates and channels. */
export function isIgnoredJid(jid: string): boolean {
  return jid === "status@broadcast" || jid.endsWith("@broadcast") || jid.endsWith("@newsletter");
}

export const isGroupJid = (jid: string): boolean => jid.endsWith("@g.us");
export const isLidJid = (jid: string): boolean => jid.endsWith("@lid");
export const isPnJid = (jid: string): boolean => jid.endsWith("@s.whatsapp.net");

/** A jid without its device part: `46701234567:12@s.whatsapp.net` -> `46701234567@s.whatsapp.net`. */
export function bareJid(jid: string): string {
  const [user = "", server = ""] = jid.split("@");
  return `${user.split(":")[0]}@${server}`;
}

/** One message's key over all chats: ids are only unique within a chat. */
export const messageKey = (message: Pick<StoredMessage, "jid" | "id">): string =>
  `${message.jid} ${message.id}`;

export class MessageStore {
  private readonly db: Database;

  private constructor(db: Database) {
    this.db = db;
  }

  /** Opens (and makes) `<folder>/messages.db` with mode 0600. */
  static open(folder: string): MessageStore {
    const path = join(folder, "messages.db");
    // Made private before anything is written to it.
    closeSync(openSync(path, "a", 0o600));
    chmodSync(path, 0o600);
    const db = new Database(path);
    db.exec(SCHEMA);
    return new MessageStore(db);
  }

  /**
   * Closes the database and removes the store's files: the database, saved
   * media, exports kept here, and the chats folder older versions saved.
   */
  static destroy(folder: string, store: MessageStore | null): void {
    store?.close();
    const names = [
      "messages.db",
      "messages.db-wal",
      "messages.db-shm",
      "media",
      "exports",
      "chats",
    ];
    for (const name of names) {
      rmSync(join(folder, name), { recursive: true, force: true });
    }
  }

  close(): void {
    this.db.close();
  }

  upsertChat(chat: { jid: string; name?: string; lastTs?: number; unread?: number }): void {
    if (isIgnoredJid(chat.jid)) return;
    this.db.run(
      `INSERT INTO chats (jid, name, last_ts, unread) VALUES (?1, ?2, ?3, ?4)
       ON CONFLICT(jid) DO UPDATE SET
         name = CASE WHEN ?2 <> '' THEN ?2 ELSE name END,
         last_ts = MAX(last_ts, ?3),
         unread = CASE WHEN ?5 THEN ?4 ELSE unread END`,
      [
        chat.jid,
        chat.name ?? "",
        chat.lastTs ?? 0,
        chat.unread ?? 0,
        chat.unread === undefined ? 0 : 1,
      ],
    );
  }

  upsertContact(contact: { jid: string; name?: string; notify?: string }): void {
    this.db.run(
      `INSERT INTO contacts (jid, name, notify) VALUES (?1, ?2, ?3)
       ON CONFLICT(jid) DO UPDATE SET
         name = CASE WHEN ?2 <> '' THEN ?2 ELSE name END,
         notify = CASE WHEN ?3 <> '' THEN ?3 ELSE notify END`,
      [contact.jid, contact.name ?? "", contact.notify ?? ""],
    );
  }

  /**
   * Records that the LID address `lid` and the phone-number address `pn` are one
   * person. Anything else (a group, two of a kind) is ignored.
   */
  addAlias(lid: string, pn: string): void {
    const [a, b] = [bareJid(lid), bareJid(pn)];
    if (!isLidJid(a) || !isPnJid(b)) return;
    this.db.run(
      "INSERT INTO aliases (lid, pn) VALUES (?1, ?2) ON CONFLICT(lid) DO UPDATE SET pn = ?2",
      [a, b],
    );
  }

  /** The other address of the same person, or null when none is known. */
  twinOf(jid: string): string | null {
    const [wanted, known] = isLidJid(jid) ? ["pn", "lid"] : isPnJid(jid) ? ["lid", "pn"] : [];
    if (wanted === undefined || known === undefined) return null;
    const row = this.db
      .query(`SELECT ${wanted} AS twin FROM aliases WHERE ${known} = ? LIMIT 1`)
      .get(jid) as Row | null;
    return row === null ? null : String(row["twin"]);
  }

  /** The two addresses a person's chat may sit under; the same one twice when there is no twin. */
  private pairOf(jid: string): [string, string] {
    return [jid, this.twinOf(jid) ?? jid];
  }

  /** LID addresses with no phone number known and no name of their own: what the backfill looks up. */
  unmappedLids(): string[] {
    const rows = this.db
      .query(
        `SELECT jid FROM (SELECT jid, name FROM contacts UNION ALL SELECT jid, name FROM chats)
         WHERE jid LIKE '%@lid' AND jid NOT IN (SELECT lid FROM aliases)
         GROUP BY jid HAVING MAX(name) = ''`,
      )
      .all() as Row[];
    return rows.map((row) => String(row["jid"]));
  }

  /** Stores a message; `incoming` also counts it as not yet read in prifly. */
  upsertMessage(message: StoredMessage, incoming = false): void {
    if (isIgnoredJid(message.jid)) return;
    this.db.run(
      `INSERT OR REPLACE INTO messages
         (jid, id, from_me, sender, sender_name, ts, text, media, mime, size, file_name, raw)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)`,
      [
        message.jid,
        message.id,
        message.fromMe ? 1 : 0,
        message.sender,
        message.senderName,
        message.ts,
        message.text,
        message.media,
        message.mime,
        message.size,
        message.fileName,
        message.raw,
      ],
    );
    this.upsertChat({ jid: message.jid, lastTs: message.ts });
    if (incoming) this.db.run("UPDATE chats SET unseen = unseen + 1 WHERE jid = ?", [message.jid]);
    if (!message.fromMe && message.senderName !== "" && !isGroupJid(message.jid)) {
      this.upsertContact({ jid: message.jid, notify: message.senderName });
    }
  }

  /** Marks a chat as read in prifly (no receipt goes to WhatsApp). */
  markSeen(jid: string): void {
    this.db.run("UPDATE chats SET unseen = 0 WHERE jid IN (?, ?)", this.pairOf(jid));
  }

  /** Messages that arrived and have not been read in prifly, over all chats. */
  totalUnseen(): number {
    const row = this.db.query("SELECT COALESCE(SUM(unseen), 0) AS n FROM chats").get() as Row;
    return Number(row["n"]);
  }

  unseenIn(jid: string): number {
    const row = this.db
      .query("SELECT COALESCE(SUM(unseen), 0) AS n FROM chats WHERE jid IN (?, ?)")
      .get(...this.pairOf(jid)) as Row;
    return Number(row["n"]);
  }

  /** Chats that hold at least one message. */
  chatCount(): number {
    const row = this.db
      .query(
        "SELECT COUNT(*) AS n FROM chats c WHERE EXISTS (SELECT 1 FROM messages m WHERE m.jid = c.jid)",
      )
      .get() as Row;
    return Number(row["n"]);
  }

  /**
   * Messages from others, over all chats, newer than `ts` (seconds) or at
   * `ts` but not in `skip` (keys from `messageKey`): oldest first, at most `limit`.
   */
  incomingSince(ts: number, skip: readonly string[], limit: number): StoredMessage[] {
    const rows = this.db
      .query(
        "SELECT * FROM messages WHERE from_me = 0 AND ts >= ? ORDER BY ts ASC, jid ASC, id ASC",
      )
      .all(ts) as Row[];
    const skipped = new Set(skip);
    return rows
      .map(asMessage)
      .filter((message) => message.ts > ts || !skipped.has(messageKey(message)))
      .slice(0, limit);
  }

  messageCount(jid: string): number {
    const row = this.db
      .query("SELECT COUNT(*) AS n FROM messages WHERE jid IN (?, ?)")
      .get(...this.pairOf(jid)) as Row;
    return Number(row["n"]);
  }

  /** The newest `limit` messages older than `before` (seconds), oldest first, from both addresses of the person. */
  thread(jid: string, limit: number, before?: number): StoredMessage[] {
    const rows = this.db
      .query(
        "SELECT * FROM messages WHERE jid IN (?, ?) AND ts < ? ORDER BY ts DESC, id DESC LIMIT ?",
      )
      .all(...this.pairOf(jid), before ?? Number.MAX_SAFE_INTEGER, limit) as Row[];
    return rows.map(asMessage).reverse();
  }

  oldest(jid: string): StoredMessage | null {
    const row = this.db
      .query("SELECT * FROM messages WHERE jid IN (?, ?) ORDER BY ts ASC, id ASC LIMIT 1")
      .get(...this.pairOf(jid)) as Row | null;
    return row === null ? null : asMessage(row);
  }

  message(jid: string, id: string): StoredMessage | null {
    const row = this.db
      .query("SELECT * FROM messages WHERE jid IN (?, ?) AND id = ?")
      .get(...this.pairOf(jid), id) as Row | null;
    return row === null ? null : asMessage(row);
  }

  /**
   * The address a send to this person goes to: the one their latest incoming
   * message came from, else the one with the latest message, else `jid` itself.
   */
  sendAddress(jid: string): string {
    const pair = this.pairOf(jid);
    for (const incoming of ["from_me = 0 AND ", ""]) {
      const row = this.db
        .query(
          `SELECT jid FROM messages WHERE ${incoming}jid IN (?, ?) ORDER BY ts DESC, id DESC LIMIT 1`,
        )
        .get(...pair) as Row | null;
      if (row !== null) return String(row["jid"]);
    }
    return jid;
  }

  /** The names the person goes by over both addresses: the chat's and the contact's (saved), then the push names. */
  private namesOf(jid: string): { saved: string[]; pushed: string[] } {
    const saved: string[] = [];
    const pushed: string[] = [];
    for (const address of new Set(this.pairOf(jid))) {
      const row = this.db
        .query(
          `SELECT
             (SELECT name FROM chats WHERE jid = ?1) AS chat,
             (SELECT name FROM contacts WHERE jid = ?1) AS contact,
             (SELECT notify FROM contacts WHERE jid = ?1) AS notify`,
        )
        .get(address) as Row;
      for (const name of [row["chat"], row["contact"]]) {
        if (typeof name === "string" && name !== "") saved.push(name);
      }
      if (typeof row["notify"] === "string" && row["notify"] !== "") pushed.push(row["notify"]);
    }
    return { saved, pushed };
  }

  /**
   * Every name a person goes by, over both addresses: saved names, push names,
   * then the names their messages came with (a group member's name is often
   * only there). Never the number.
   */
  knownNames(jid: string): string[] {
    const { saved, pushed } = this.namesOf(jid);
    const rows = this.db
      .query(
        "SELECT DISTINCT sender_name AS name FROM messages WHERE sender IN (?, ?) AND from_me = 0 AND sender_name <> ''",
      )
      .all(...this.pairOf(jid)) as Row[];
    return [...new Set([...saved, ...pushed, ...rows.map((row) => String(row["name"]))])];
  }

  /**
   * What a chat is called: a saved name on either of the person's addresses,
   * else the name they write under, else their number.
   */
  nameOf(jid: string): string {
    const { saved, pushed } = this.namesOf(jid);
    const named = saved[0] ?? pushed[0];
    if (named !== undefined) return named;
    return isGroupJid(jid) ? "Group" : `+${digitsOf(this.twinOf(jid) ?? jid)}`;
  }

  /** What a message's sender is called: a saved name first, then the name the message came with. */
  senderNameOf(message: Pick<StoredMessage, "sender" | "senderName">): string {
    return (
      this.namesOf(message.sender).saved[0] ?? (message.senderName || this.nameOf(message.sender))
    );
  }

  /**
   * Recent chats, newest first, whose names or jids (either address of the
   * person) hold `query`. A person with a LID chat and a phone-number chat is
   * one row: the newest activity, the counts summed, the newest message's address.
   */
  recentChats(query: string, limit: number): ChatRow[] {
    const rows = this.db
      .query(
        `SELECT c.jid, c.last_ts, c.unread, c.unseen,
           (SELECT ts FROM messages m WHERE m.jid = c.jid ORDER BY ts DESC LIMIT 1) AS msg_ts,
           (SELECT text || CASE WHEN media <> '' THEN ' [' || media || ']' ELSE '' END
              FROM messages m WHERE m.jid = c.jid ORDER BY ts DESC LIMIT 1) AS last_text
         FROM chats c WHERE EXISTS (SELECT 1 FROM messages m WHERE m.jid = c.jid)
         ORDER BY c.last_ts DESC LIMIT 500`,
      )
      .all() as Row[];
    const people = new Map<string, ChatRow & { messageTs: number }>();
    for (const row of rows) {
      const jid = String(row["jid"]);
      const chat = {
        jid,
        name: "",
        lastTs: Number(row["last_ts"]),
        unread: Number(row["unread"]),
        unseen: Number(row["unseen"]),
        isGroup: isGroupJid(jid),
        lastText: String(row["last_text"] ?? ""),
        messageTs: Number(row["msg_ts"] ?? 0),
      };
      const key = this.personKey(jid);
      const other = people.get(key);
      const newest = other === undefined || chat.messageTs > other.messageTs ? chat : other;
      people.set(key, {
        ...newest,
        lastTs: Math.max(chat.lastTs, other?.lastTs ?? 0),
        unread: chat.unread + (other?.unread ?? 0),
        unseen: chat.unseen + (other?.unseen ?? 0),
      });
    }
    const wanted = query.trim().toLowerCase();
    return [...people.values()]
      .map(({ messageTs: _, ...chat }) => ({ ...chat, name: this.nameOf(chat.jid) }))
      .filter((chat) => wanted === "" || this.searchable(chat.jid).includes(wanted))
      .sort((a, b) => b.lastTs - a.lastTs)
      .slice(0, limit);
  }

  /** One id for a person over both addresses: the LID when the phone-number address has one. */
  personKey(jid: string): string {
    return (isPnJid(jid) ? this.twinOf(jid) : null) ?? jid;
  }

  /** The lower-cased text a query is matched against: every name and both addresses of the chat. */
  private searchable(jid: string): string {
    const { saved, pushed } = this.namesOf(jid);
    return [...saved, ...pushed, this.nameOf(jid), ...this.pairOf(jid)].join(" ").toLowerCase();
  }

  /** Deletes what is older than `days` days, and chats left with nothing. */
  prune(days: number, nowMs: number): void {
    const cutoff = Math.floor(nowMs / 1000) - days * 86_400;
    this.db.run("DELETE FROM messages WHERE ts < ?", [cutoff]);
    this.db.run(
      "DELETE FROM chats WHERE last_ts < ? AND NOT EXISTS (SELECT 1 FROM messages m WHERE m.jid = chats.jid)",
      [cutoff],
    );
  }
}
