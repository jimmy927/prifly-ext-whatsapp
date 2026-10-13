# prifly-ext-whatsapp

Your own WhatsApp in prifly, as a linked device (the way WhatsApp Web is one),
through [Baileys](https://github.com/WhiskeySockets/Baileys) running inside
prifly's host process.

- The **Link WhatsApp board** (the launcher "From a WhatsApp chat…") shows the
  link: "WhatsApp linked · +46…", "Linking…", "reconnecting…", "Link WhatsApp…"
  (not linked), "Link WhatsApp again…" (the phone ended the link), "WhatsApp
  needs a newer prifly", or an error line if WhatsApp could not start. Its
  buttons are Pause sending / Resume sending and Unlink. Nothing goes in
  prifly's status bar. A session started from a chat gets a chip with a count of
  messages not yet read in prifly; incoming messages never prompt a session.
- Sessions get three **tools**: `whatsapp_chats`, `whatsapp_thread` (Markdown,
  pictures saved to disk) and `whatsapp_send`. Sending is always a draft: the
  reader sees it in a dialog, may edit it, and nothing goes out until they click
  Send.
- **From a WhatsApp chat…** in the launcher starts a session from a thread, with
  the recent messages and pictures.

## The risk, honestly

This is an unofficial client. WhatsApp does not allow third-party clients, the
Baileys maintainers themselves discourage automated messaging, and WhatsApp can
ban a number it takes for a bot; in the worst case you lose the number. The
extension tries not to look like a bot (every message waits for your Send, one
at a time, at least 20 seconds apart, at most 30 an hour and 150 a day, with
"typing" shown first, no first messages to strangers, no groups, no read
receipts), but those numbers are our own guesses, not limits WhatsApp publishes
(see `pacing.ts`). Use it on a number you can afford to lose, or accept the risk
knowingly.

## Link and unlink

1. Enable the extension in prifly's Extensions dialog.
2. Open the launcher "From a WhatsApp chat…" and pick "Link WhatsApp…". On your phone open WhatsApp, Settings, Linked devices, Link a
   device, and scan the QR code. Or choose "Type a code", enter your number, and
   on the phone choose "Link with phone number instead" and type the code.
3. The board shows the link and it stays linked across prifly restarts.

**Unlink** on the board logs out on the phone's side and removes every trace on
this computer in one click: the keys in prifly's secret store, the message
database, saved media and saved chats. Unlinking on the phone (Linked devices)
does the same the next time prifly connects. After about 14 days offline the
phone drops the device by itself.

## Where things are kept

| What | Where |
|---|---|
| Login credentials and Signal keys | `api.secrets` only (sealed by prifly), never on disk |
| Messages | `messages.db` in the extension's folder, plaintext SQLite, mode 0600, pruned to the "Keep messages for (days)" setting (30) |
| Pictures and files | `media/<chat>/` in the extension's folder, or the session's scratchpad for `whatsapp_thread` |
| Chats started as sessions | `chats/<chat>/<time>/` (`thread.md` and media) |
| Paused, and which session came from which chat | `state.json` |

## Needs

A prifly that offers `api.secrets` and `api.pair` (features "secrets" and
"pair-dialog"). On an older one the board says "WhatsApp needs a newer prifly" and
nothing else is registered.

## Development

`bun install`, then `bun test`, `bun run typecheck` and `bun run check`.
`@prifly/extension-api` (the types) comes from its git repository. Only
`socket.ts` imports Baileys, and only when the extension is activated; everything
else takes a socket factory, so the tests run against a fake socket and never
touch WhatsApp.

| File | What it is |
|---|---|
| `whatsapp.ts` | The link: connect, pairing dialog, reconnect with backoff, logged-out, unlink, paced sending |
| `socket.ts` | The only Baileys import; the socket factory and the credentials codec |
| `auth-store.ts` | Baileys' auth state over `api.secrets` |
| `store.ts`, `ingest.ts`, `message.ts` | The message store, filled from the socket's events |
| `pacing.ts` | Every send-rate number, the send queue, history rate limit |
| `tools.ts`, `launch.ts`, `chip.ts`, `link.ts`, `media.ts`, `state.ts` | Tools, launcher and board, session chips, pairing dialog text, saved media, small state |

## License and contributing

Source-available under the Functional Source License 1.1 with an Apache 2.0 future license (`LICENSE.md`): use it, change it and fix it freely, but not to offer a competing product. Each version becomes Apache 2.0 two years after its release.

Pull requests are welcome. Before one can be merged, its author signs the contributor agreement (`CLA.md`), which assigns the copyright in the contribution to The Startup Factory AB; the CLA bot asks for it on the pull request.
