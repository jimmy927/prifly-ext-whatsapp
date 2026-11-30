# prifly-ext-whatsapp

Your own WhatsApp in prifly, as a linked device (the way WhatsApp Web is one),
through [Baileys](https://github.com/WhiskeySockets/Baileys) running inside
prifly's host process.

It is a toolbox for sessions: no launcher, boards or chips. You ask any
session in plain words ("what's new on WhatsApp", "export my chat with Anna",
"send Anna the report.pdf") and it answers through these **tools**:

| Tool | What it does |
|---|---|
| `whatsapp_chats` | Recent chats, people and groups, with their chat ids |
| `whatsapp_thread` | One chat as Markdown; pictures saved to disk |
| `whatsapp_export` | A whole conversation as a Markdown file in the session's scratchpad, paging back as far as the phone gives; media optional |
| `whatsapp_new` | Messages others sent since the last call, per chat |
| `whatsapp_media` | Saves one message's picture or file to disk |
| `whatsapp_send` | Sends a text, or a local file with an optional caption, to one person or group; in a group, `mentions` tags members (by jid, number or name) so they are notified |
| `whatsapp_link` | Links WhatsApp (the pairing dialog); also unlinks, pauses and resumes sending |

Reads run at once. **Every send asks you first** on a confirm card over the
session, showing the recipient and exactly the text, or the file and its
caption; it goes out only when you click Confirm. On a prifly that can edit on
the card (feature "confirm-edit") the text or caption is an editable area and
what you leave there is what goes out; the session is told you changed it and
what was sent. Emptying a text sends nothing; emptying a caption sends the
file without one. Cancel, and the session is
told "Not done: you cancelled" and nothing is sent. Unlinking asks on a card
too.

**LID addresses.** WhatsApp now addresses most one-to-one chats as
`<n>@lid` instead of `<phone>@s.whatsapp.net`, while your saved address-book
name arrives under the phone number. The extension pairs the two (from
contacts, message keys, and a one-time, slowly paced lookup of nameless LID
contacts each time it starts) and keeps the pairs in the `aliases` table of
`messages.db`. A person is then one chat under their saved name, found by that
name, number or either address; `whatsapp_thread` merges both addresses by
time, and `whatsapp_send` takes a name, number or either address and sends to
the address their latest incoming message came from. A LID with no known
number shows its push name, then its number. Nothing here sends a message.

The one thing the extension shows is its **status line** in Settings →
Extensions: "Linked · 12 chats · 3 unread", "Not linked: ask a session to link
WhatsApp", "Linking: follow the Link WhatsApp dialog", "Linked ·
reconnecting…", "Unlinked on the phone: ask a session to link WhatsApp again",
"WhatsApp needs a newer prifly…" or "WhatsApp could not start: …". "Unread"
counts messages that arrived and no session has read yet (with
`whatsapp_thread` or `whatsapp_new`). A change of the link shows at once; the
counts refresh at most every 15 minutes. Incoming messages never prompt a
session.

## The risk, honestly

This is an unofficial client. WhatsApp does not allow third-party clients, the
Baileys maintainers themselves discourage automated messaging, and WhatsApp can
ban a number it takes for a bot; in the worst case you lose the number. The
extension tries not to look like a bot (every message waits for you to confirm
it, one recipient per send and never in bulk, one at a time, at least 20
seconds apart, at most 30 an hour and 150 a day, with "typing" shown first, no
first messages to anyone you have no chat with, no read receipts, history
requests at least 10 seconds apart), but those numbers are our own guesses, not
limits WhatsApp publishes (see `pacing.ts`). Use it on a number you can afford
to lose, or accept the risk knowingly.

## Link and unlink

1. Enable the extension in prifly's Extensions dialog.
2. Ask a session to link WhatsApp (it calls `whatsapp_link`). The Link WhatsApp
   dialog opens over that session. On your phone open WhatsApp, Settings,
   Linked devices, Link a device, and scan the QR code. Or choose "Type a code",
   enter your number, and on the phone choose "Link with phone number instead"
   and type the code.
3. The status line says "Linked", and it stays linked across prifly restarts.

**Unlink** (ask a session to unlink WhatsApp, and confirm on the card) logs out
on the phone's side and removes every trace on this computer: the keys in
prifly's secret store, the message database, saved media and exports kept in
the extension's folder. Exports already written to a session's scratchpad stay
there. Unlinking on the phone (Linked devices) does the same the next time
prifly connects. After about 14 days offline the phone drops the device by
itself.

**Pause** (ask a session to pause WhatsApp sending) makes every send refuse
until it is resumed.

## Exports

`whatsapp_export` starts from the messages prifly holds, then asks the phone for
50 older messages at a time (`max_rounds` requests, 10 by default, each at
least 10 seconds after the last), until the phone has nothing older. It reports
the file's path, the number of messages, the date range, and whether the start
of the conversation was reached: "yes" (the phone had nothing older),
"probably" (the phone sent nothing within 15 seconds, which also happens when it
is offline) or "no" with the reason. Messages older than the "Keep messages for
(days)" setting go into the export but are not kept in the store.

## Where things are kept

| What | Where |
|---|---|
| Login credentials and Signal keys | `api.secrets` only (sealed by prifly), never on disk |
| Messages | `messages.db` in the extension's folder, plaintext SQLite, mode 0600, pruned to the "Keep messages for (days)" setting (30) |
| Pictures and files | The session's scratchpad (`whatsapp/<chat>/`), or `media/<chat>/` in the extension's folder when prifly cannot say where that is |
| Exports | The session's scratchpad (`whatsapp/export-<chat>-<time>.md`), or `exports/` in the extension's folder |
| Paused, and where `whatsapp_new` stopped | `state.json` |

## Needs

A prifly that offers `api.secrets` and `api.pair` (features "secrets" and
"pair-dialog"); on an older one the status line says "WhatsApp needs a newer
prifly" and no tool is registered. Sending and unlinking also need `api.confirm`
(feature "confirm"): without it they refuse and nothing is sent. Editing on
the card needs `api.confirmEdit` (feature "confirm-edit"); without it the card
only confirms or cancels. The status line needs `api.status` (feature "status").

## Development

`bun install`, then `bun test`, `bun run typecheck` and `bun run check`.
`@prifly/extension-api` (the types, v0.6.0) comes from its git repository. Only
`socket.ts` imports Baileys, and only when the extension is activated;
everything else takes a socket factory, so the tests run against a fake socket
and a fake `api` (`test/fake-api.ts`, with `confirm` and `status`) and never
touch WhatsApp; the quoting test uses Baileys' own codec and message builder,
offline.

| File | What it is |
|---|---|
| `whatsapp.ts` | The link: connect, pairing dialog, reconnect with backoff, logged-out, unlink, paced sending |
| `socket.ts` | The only Baileys import; the socket factory and the credentials codec |
| `auth-store.ts` | Baileys' auth state over `api.secrets` |
| `store.ts`, `ingest.ts`, `message.ts` | The message store, filled from the socket's events |
| `pacing.ts` | Every send-rate number, the send queue, history rate limit |
| `acks.ts` | The server's ack of each send, which a send waits for before it reports Sent |
| `tools.ts` | `whatsapp_chats`, `whatsapp_thread`, and what the tools share |
| `export.ts`, `inbox.ts`, `send.ts`, `link-tool.ts` | `whatsapp_export`; `whatsapp_new`; `whatsapp_send` and `whatsapp_media`; `whatsapp_link` |
| `status.ts` | The status line and its 15-minute throttle |
| `link.ts`, `media.ts`, `state.ts` | Pairing dialog text, saved media, small state |
| `prompt.md` | What every session is told about the tools |

## License and contributing

Source-available under the Functional Source License 1.1 with an Apache 2.0 future license (`LICENSE.md`): use it, change it and fix it freely, but not to offer a competing product. Each version becomes Apache 2.0 two years after its release.

Pull requests are welcome. Before one can be merged, its author signs the contributor agreement (`CLA.md`), which assigns the copyright in the contribution to The Startup Factory AB; the CLA bot asks for it on the pull request.
