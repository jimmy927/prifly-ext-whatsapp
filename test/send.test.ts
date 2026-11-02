import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateWAMessageFromContent, proto } from "baileys";
import { ACK_TIMEOUT_MS } from "../acks";
import { kindOf } from "../send";
import { loadBaileys } from "../socket";
import type { RawMessage } from "../types";
import { EDITABLE_FEATURES } from "./fake-api";
import { type Harness, linkThroughDialog, seedChat, settle, start } from "./harness";

const ANNA = "46700000001@s.whatsapp.net";
const GROUP = "120363000000000001@g.us";

let running: Harness | null = null;
afterEach(() => {
  running?.stop();
  running = null;
});

async function linked(): Promise<Harness> {
  const h = await start();
  running = h;
  await linkThroughDialog(h);
  // Waits (typing, pacing) pass at once unless a test moves the clock itself.
  h.clock.auto = true;
  return h;
}

/** A linked harness on a prifly that lets the reader edit on the confirm card. */
async function linkedEditable(): Promise<Harness> {
  const h = await start({ features: EDITABLE_FEATURES });
  running = h;
  await linkThroughDialog(h);
  h.clock.auto = true;
  return h;
}

function aFile(name: string, bytes = 4): string {
  const path = join(mkdtempSync(join(tmpdir(), "wa-file-")), name);
  writeFileSync(path, new Uint8Array(bytes));
  return path;
}

describe("whatsapp_send asks first", () => {
  test("the confirm card comes before anything is sent, and names the recipient and the exact text", async () => {
    const h = await linked();
    seedChat(h.sock(), ANNA, "Anna", ["hej"]);
    let sentWhenAsked = -1;
    h.fake.answerConfirm(() => {
      sentWhenAsked = h.sock().sent.length;
      return true;
    });
    const answer = await h.fake.callTool("whatsapp_send", { chat: ANNA, text: "hello there" });
    expect(sentWhenAsked).toBe(0);
    const [card] = h.fake.confirms;
    expect(card?.title).toBe("Send a WhatsApp message");
    expect(card?.summary).toBe("Send a WhatsApp message to Anna.");
    expect(card?.content).toBe("To: Anna (+46700000001)\n\nhello there");
    expect(card?.content).not.toContain(ANNA);
    expect(card?.summary).not.toContain(ANNA);
    expect(card?.details).not.toContain("hello there");
    expect(card?.details).toBe(`Chat id: ${ANNA}`);
    const calls = h.sock().calls.filter((call) => call !== "end");
    expect(calls.slice(-4)).toEqual([
      `subscribe:${ANNA}`,
      `presence:composing:${ANNA}`,
      `presence:paused:${ANNA}`,
      "send",
    ]);
    expect(h.sock().sent.map((each) => each.content)).toEqual([{ text: "hello there" }]);
    expect(answer).toContain("Message id: SENT1");
    // "composing" lasts about 35 ms a character.
    expect(h.clock.waits).toContain("hello there".length * 35);
  });

  test("cancelled: nothing is sent and the answer says so", async () => {
    const h = await linked();
    seedChat(h.sock(), ANNA, "Anna", ["hej"]);
    h.fake.answerConfirm(false);
    expect(await h.fake.callTool("whatsapp_send", { chat: ANNA, text: "hello" })).toBe(
      "Not done: you cancelled",
    );
    expect(h.fake.confirms).toHaveLength(1);
    expect(h.sock().sent).toHaveLength(0);
    expect(h.sock().calls).not.toContain("send");
    // A cancelled file is not sent either.
    const path = aFile("photo.jpg");
    expect(await h.fake.callTool("whatsapp_send", { chat: ANNA, file: path })).toBe(
      "Not done: you cancelled",
    );
    expect(h.sock().sent).toHaveLength(0);
  });

  test("a prifly without confirm cards sends nothing", async () => {
    const h = await start({
      features: ["settings", "tool-scratchpad", "secrets", "pair-dialog", "status"],
    });
    running = h;
    await linkThroughDialog(h);
    h.clock.auto = true;
    seedChat(h.sock(), ANNA, "Anna", ["hej"]);
    await expect(h.fake.callTool("whatsapp_send", { chat: ANNA, text: "x" })).rejects.toThrow(
      "cannot show a confirm card",
    );
    expect(h.sock().sent).toHaveLength(0);
  });
});

describe("whatsapp_send where the reader can edit on the card", () => {
  test("the text is the editable content, and the edited text is what goes out and is paced", async () => {
    const h = await linkedEditable();
    seedChat(h.sock(), ANNA, "Anna", ["question?"]);
    h.fake.answerConfirmEdit((spec) => {
      expect(spec.content).toBe("hello there");
      return "hello Anna, how are you";
    });
    const answer = await h.fake.callTool("whatsapp_send", {
      chat: ANNA,
      text: "hello there",
      reply_to: "M1",
    });
    const [card] = h.fake.confirms;
    expect(card?.title).toBe("Send a WhatsApp message");
    expect(card?.summary).toBe("Send a WhatsApp message to Anna.");
    expect(card?.details).toBe(
      `To: Anna (+46700000001)\nIn reply to: Anna: question?\nChat id: ${ANNA}`,
    );
    expect(h.sock().sent.map((each) => each.content)).toEqual([
      { text: "hello Anna, how are you" },
    ]);
    expect(h.sock().sent[0]?.quoted?.key?.id).toBe("M1");
    expect(h.clock.waits).toContain("hello Anna, how are you".length * 35);
    expect(answer).toContain("Message id: SENT1");
    expect(answer).toContain("The reader edited the text before it was sent.");
    expect(answer).toEndWith("The text sent:\nhello Anna, how are you");
  });

  test("unedited: sent as it was and answered as without editing", async () => {
    const h = await linkedEditable();
    seedChat(h.sock(), ANNA, "Anna", ["hej"]);
    h.fake.answerConfirmEdit((spec) => spec.content);
    const answer = await h.fake.callTool("whatsapp_send", { chat: ANNA, text: "hello there" });
    expect(h.sock().sent.map((each) => each.content)).toEqual([{ text: "hello there" }]);
    expect(answer).not.toContain("edited");
    expect(answer).toEndWith("Message id: SENT1");
  });

  test("cancelled (null): nothing is sent", async () => {
    const h = await linkedEditable();
    seedChat(h.sock(), ANNA, "Anna", ["hej"]);
    h.fake.answerConfirmEdit(null);
    expect(await h.fake.callTool("whatsapp_send", { chat: ANNA, text: "hello" })).toBe(
      "Not done: you cancelled",
    );
    expect(h.fake.confirms).toHaveLength(1);
    expect(h.sock().sent).toHaveLength(0);
  });

  test("a text emptied on the card is refused and nothing is sent", async () => {
    const h = await linkedEditable();
    seedChat(h.sock(), ANNA, "Anna", ["hej"]);
    h.fake.answerConfirmEdit("  \n ");
    const answer = await h.fake.callTool("whatsapp_send", { chat: ANNA, text: "hello" });
    expect(answer).toContain("Not sent: you emptied the message");
    expect(h.sock().sent).toHaveLength(0);
    expect(h.sock().calls).not.toContain("send");
  });

  test("a file caption is edited, or emptied to send with no caption", async () => {
    const h = await linkedEditable();
    seedChat(h.sock(), ANNA, "Anna", ["hej"]);
    const path = aFile("cat.png");
    h.fake.answerConfirmEdit("a better look");
    const answer = await h.fake.callTool("whatsapp_send", { chat: ANNA, file: path, text: "look" });
    const [card] = h.fake.confirms;
    expect(card?.content).toBe("look");
    expect(card?.title).toBe("Send a file on WhatsApp");
    expect(card?.details).toContain("File: cat.png (image)");
    expect(card?.details).toContain(`File path: ${path}`);
    expect(answer).toContain("The reader edited the caption before it was sent.");
    expect(answer).toEndWith("The caption sent:\na better look");
    h.fake.answerConfirmEdit("");
    const bare = await h.fake.callTool("whatsapp_send", { chat: ANNA, file: path, text: "look" });
    expect(bare).toContain("It went out with no caption.");
    const [first, second] = h.sock().sent.map((each) => each.content);
    expect(first !== undefined && "image" in first && first.caption).toBe("a better look");
    expect(second !== undefined && "image" in second).toBe(true);
    expect(second !== undefined && "caption" in second).toBe(false);
  });

  test("an old prifly without confirm-edit falls back to confirm", async () => {
    const h = await linked();
    seedChat(h.sock(), ANNA, "Anna", ["hej"]);
    h.fake.answerConfirm(true);
    h.fake.answerConfirmEdit("not used");
    await h.fake.callTool("whatsapp_send", { chat: ANNA, text: "hello there" });
    expect(h.fake.api.confirmEdit).toBeUndefined();
    expect(h.fake.confirms[0]?.content).toBe("To: Anna (+46700000001)\n\nhello there");
    expect(h.sock().sent.map((each) => each.content)).toEqual([{ text: "hello there" }]);
  });
});

describe("whatsapp_send recipients", () => {
  test("a group may be sent to, and the card says it is a group", async () => {
    const h = await linked();
    seedChat(h.sock(), GROUP, "The group", ["hi all"]);
    h.fake.answerConfirm(true);
    await h.fake.callTool("whatsapp_send", { chat: GROUP, text: "hello all" });
    expect(h.fake.confirms[0]?.summary).toBe("Send a WhatsApp message to the group The group.");
    expect(h.sock().sent.map((each) => each.jid)).toEqual([GROUP]);
  });

  test("a name is taken; a list is refused: one chat per call", async () => {
    const h = await linked();
    seedChat(h.sock(), ANNA, "Anna", ["hej"]);
    h.fake.answerConfirm(true);
    for (const chat of ["46700000001, 46700000002", `${ANNA}, ${GROUP}`, "Anna, Bertil"]) {
      await expect(h.fake.callTool("whatsapp_send", { chat, text: "x" })).rejects.toThrow(
        "takes one chat id",
      );
    }
    expect(h.fake.confirms).toHaveLength(0);
  });

  test("no first contact: a chat with no stored messages is refused before the reader is asked", async () => {
    const h = await linked();
    await expect(
      h.fake.callTool("whatsapp_send", { chat: "+46 70 999 99 99", text: "hello" }),
    ).rejects.toThrow("never starts a conversation");
    expect(h.fake.confirms).toHaveLength(0);
  });

  test("paused: refused before the reader is asked", async () => {
    const h = await linked();
    seedChat(h.sock(), ANNA, "Anna", ["hej"]);
    await h.press("pause");
    await expect(h.fake.callTool("whatsapp_send", { chat: ANNA, text: "x" })).rejects.toThrow(
      "paused",
    );
    expect(h.fake.confirms).toHaveLength(0);
  });

  test("nothing to send is refused", async () => {
    const h = await linked();
    seedChat(h.sock(), ANNA, "Anna", ["hej"]);
    await expect(h.fake.callTool("whatsapp_send", { chat: ANNA, text: "  " })).rejects.toThrow(
      "give a text, a file, or both",
    );
    expect(h.fake.confirms).toHaveLength(0);
  });
});

describe("whatsapp_send content", () => {
  test("reply_to quotes the stored message, and the card shows it", async () => {
    const h = await linked();
    seedChat(h.sock(), ANNA, "Anna", ["question?"]);
    h.fake.answerConfirm(true);
    await h.fake.callTool("whatsapp_send", { chat: ANNA, text: "answer", reply_to: "M1" });
    expect(h.sock().sent[0]?.quoted?.key?.id).toBe("M1");
    expect(h.fake.confirms[0]?.content).toContain("In reply to: Anna: question?");
  });

  test("a picture goes as an image with its caption; the card names the file", async () => {
    const h = await linked();
    seedChat(h.sock(), ANNA, "Anna", ["hej"]);
    h.fake.answerConfirm(true);
    const path = aFile("cat.png");
    await h.fake.callTool("whatsapp_send", { chat: ANNA, file: path, text: "look" });
    const card = h.fake.confirms[0];
    expect(card?.title).toBe("Send a file on WhatsApp");
    expect(card?.summary).toBe("Send the file cat.png to Anna with a caption.");
    expect(card?.content).toContain("File: cat.png (image)");
    expect(card?.details).toContain(`File path: ${path}`);
    expect(card?.content).not.toContain(path);
    expect(card?.details).toContain("Sent as: image, image/png, 0.0 MB");
    expect(card?.content).toContain("Caption:\nlook");
    const content = h.sock().sent[0]?.content;
    expect(content !== undefined && "image" in content && content.caption).toBe("look");
  });

  test("a picture's card carries the picture; a document's and a video's card carry none", async () => {
    const h = await linked();
    seedChat(h.sock(), ANNA, "Anna", ["hej"]);
    h.fake.answerConfirm(true);
    const png = aFile("cat.png", 7);
    await h.fake.callTool("whatsapp_send", { chat: ANNA, file: png });
    await h.fake.callTool("whatsapp_send", { chat: ANNA, file: aFile("report.pdf") });
    await h.fake.callTool("whatsapp_send", { chat: ANNA, file: aFile("clip.mp4") });
    const [picture, document, video] = h.fake.confirms;
    expect(picture?.images).toEqual([
      { mimeType: "image/png", bytes: new Uint8Array(readFileSync(png)), name: "cat.png" },
    ]);
    expect(picture?.images?.[0]?.bytes).toHaveLength(7);
    expect(document?.images).toBeUndefined();
    expect(video?.images).toBeUndefined();
    expect(document !== undefined && "images" in document).toBe(false);
  });

  test("the editable card carries the picture too, and none for a document or video", async () => {
    const h = await linkedEditable();
    seedChat(h.sock(), ANNA, "Anna", ["hej"]);
    h.fake.answerConfirmEdit("look");
    const png = aFile("cat.png", 7);
    await h.fake.callTool("whatsapp_send", { chat: ANNA, file: png, text: "look" });
    await h.fake.callTool("whatsapp_send", { chat: ANNA, file: aFile("report.pdf") });
    await h.fake.callTool("whatsapp_send", { chat: ANNA, file: aFile("clip.mp4") });
    const [picture, document, video] = h.fake.confirms;
    expect(picture?.images).toEqual([
      { mimeType: "image/png", bytes: new Uint8Array(readFileSync(png)), name: "cat.png" },
    ]);
    expect(document?.images).toBeUndefined();
    expect(video?.images).toBeUndefined();
  });

  test("a PDF goes as a document with its name, audio carries no caption", async () => {
    const h = await linked();
    seedChat(h.sock(), ANNA, "Anna", ["hej"]);
    h.fake.answerConfirm(true);
    await h.fake.callTool("whatsapp_send", { chat: ANNA, file: aFile("report.pdf") });
    const content = h.sock().sent[0]?.content;
    expect(content !== undefined && "document" in content && content.fileName).toBe("report.pdf");
    await expect(
      h.fake.callTool("whatsapp_send", { chat: ANNA, file: aFile("voice.ogg"), text: "hi" }),
    ).rejects.toThrow("audio carries no caption");
    expect(kindOf("video/mp4")).toBe("video");
    expect(kindOf("audio/ogg; codecs=opus")).toBe("audio");
    expect(kindOf("image/gif")).toBe("document");
  });

  test("a missing file is refused before the reader is asked", async () => {
    const h = await linked();
    seedChat(h.sock(), ANNA, "Anna", ["hej"]);
    await expect(
      h.fake.callTool("whatsapp_send", { chat: ANNA, file: "/nonexistent/x.png" }),
    ).rejects.toThrow("cannot read the file /nonexistent/x.png");
    expect(h.fake.confirms).toHaveLength(0);
  });
});

describe("whatsapp_send pacing", () => {
  test("a second send waits at least 20 s after the first", async () => {
    const h = await linked();
    seedChat(h.sock(), ANNA, "Anna", ["hej"]);
    h.fake.answerConfirm(true);
    await h.fake.callTool("whatsapp_send", { chat: ANNA, text: "one" });
    const sentAt = h.clock.time;
    await h.fake.callTool("whatsapp_send", { chat: ANNA, text: "two" });
    expect(h.sock().sent.map((each) => each.text)).toEqual(["one", "two"]);
    expect(h.clock.time - sentAt).toBeGreaterThanOrEqual(20_000);
  });
});

describe("whatsapp_send quoting a stored message", () => {
  const LID_GROUP = "120363000000000002@g.us";
  const MARYAM_LID = "900000000002@lid";
  const MARYAM_PN = "46700000002@s.whatsapp.net";
  const bytes = (length: number, seed: number) =>
    Buffer.from(Array.from({ length }, (_, index) => (index * 37 + seed) % 256));
  const MEDIA_KEY = bytes(32, 5);
  const FILE_SHA = bytes(32, 11);
  const FILE_ENC_SHA = bytes(32, 17);
  const THUMBNAIL = bytes(300, 23);

  test("an image from a LID participant is quoted with real bytes, identical to the original's, and the LID", async () => {
    // Baileys' own codec: the bug was in what it does with a stored message.
    const { codec } = await loadBaileys();
    const h = await start({ codec });
    running = h;
    await linkThroughDialog(h);
    h.clock.auto = true;
    // As the store holds a message (the protobuf JSON form): bytes as base64,
    // large numbers and enums as text.
    h.sock().emit("messaging-history.set", {
      chats: [{ id: LID_GROUP, name: "Partners", unreadCount: 0 }],
      contacts: [],
      messages: [
        {
          key: {
            remoteJid: LID_GROUP,
            id: "IMG1",
            fromMe: false,
            participant: MARYAM_LID,
            participantAlt: MARYAM_PN,
          },
          message: {
            imageMessage: {
              mimetype: "image/jpeg",
              caption: "I have the sandbox!",
              fileSha256: FILE_SHA.toString("base64"),
              fileLength: "38668",
              mediaKey: MEDIA_KEY.toString("base64"),
              fileEncSha256: FILE_ENC_SHA.toString("base64"),
              mediaKeyTimestamp: "1793617173",
              jpegThumbnail: THUMBNAIL.toString("base64"),
              imageSourceType: "AI_GENERATED",
              contextInfo: { pairedMediaType: "SD_IMAGE_PARENT" },
            },
          },
          messageTimestamp: 1_800_000_000,
          pushName: "Maryam",
        },
      ],
    });
    h.fake.answerConfirm(true);
    await h.fake.callTool("whatsapp_send", { chat: LID_GROUP, text: "answer", reply_to: "IMG1" });

    const quoted = h.sock().sent[0]?.quoted;
    expect(quoted?.key?.participant).toBe(MARYAM_LID);
    expect(quoted?.key?.participantAlt).toBe(MARYAM_PN);
    const image = quoted?.message?.["imageMessage"] as Record<string, unknown>;
    for (const [field, want] of [
      ["mediaKey", MEDIA_KEY],
      ["fileSha256", FILE_SHA],
      ["fileEncSha256", FILE_ENC_SHA],
      ["jpegThumbnail", THUMBNAIL],
    ] as const) {
      expect(image[field]).toBeInstanceOf(Uint8Array);
      expect(Buffer.from(image[field] as Uint8Array).equals(want)).toBe(true);
    }

    // The reply as Baileys builds it from that quote: the quoted image on the
    // wire and in the stored copy carries the original's bytes, and the LID.
    const reply = generateWAMessageFromContent(
      LID_GROUP,
      { extendedTextMessage: { text: "answer" } },
      { quoted: quoted as never, userJid: "46701234567@s.whatsapp.net" },
    );
    const wire = proto.Message.decode(proto.Message.encode(reply.message as never).finish());
    const context = wire.extendedTextMessage?.contextInfo;
    expect(context?.participant).toBe(MARYAM_LID);
    expect(context?.stanzaId).toBe("IMG1");
    const sentImage = context?.quotedMessage?.imageMessage;
    expect(Buffer.from(sentImage?.mediaKey ?? []).equals(MEDIA_KEY)).toBe(true);
    expect(Buffer.from(sentImage?.jpegThumbnail ?? []).equals(THUMBNAIL)).toBe(true);
    expect(String(sentImage?.fileLength)).toBe("38668");
    expect(sentImage?.imageSourceType).toBe(
      proto.Message.ImageMessage.ImageSourceType.AI_GENERATED,
    );
    const storedReply = (codec.parse(codec.stringify(reply)) as RawMessage).message?.[
      "extendedTextMessage"
    ] as { contextInfo: { quotedMessage: { imageMessage: Record<string, unknown> } } };
    const storedQuote = storedReply.contextInfo.quotedMessage.imageMessage;
    expect(storedQuote["mediaKey"]).toBe(MEDIA_KEY.toString("base64"));
    expect(storedQuote["jpegThumbnail"]).toBe(THUMBNAIL.toString("base64"));
  });
});

describe("whatsapp_send and the server's ack", () => {
  test("refused by the server: the send reports the failure, not Sent", async () => {
    const h = await linked();
    seedChat(h.sock(), ANNA, "Anna", ["hej"]);
    h.fake.answerConfirm(true);
    h.sock().ackWith = "479";
    const answer = h.fake.callTool("whatsapp_send", { chat: ANNA, text: "hello" });
    await expect(answer).rejects.toThrow("Not sent: WhatsApp refused message SENT1 (error 479).");
  });

  test("no ack in time: the send reports the failure, not Sent", async () => {
    const h = await linked();
    seedChat(h.sock(), ANNA, "Anna", ["hej"]);
    h.fake.answerConfirm(true);
    h.sock().ackWith = null;
    const answer = h.fake.callTool("whatsapp_send", { chat: ANNA, text: "hello" });
    await expect(answer).rejects.toThrow(
      `Not confirmed: WhatsApp did not acknowledge message SENT1 within ${ACK_TIMEOUT_MS / 1000} s`,
    );
    expect(h.clock.waits).toContain(ACK_TIMEOUT_MS);
    // The queue goes on: the next send, acked, is Sent.
    h.sock().ackWith = "ok";
    expect(await h.fake.callTool("whatsapp_send", { chat: ANNA, text: "again" })).toContain(
      "Message id: SENT2",
    );
  });

  test("an ack that comes after sendMessage answered still counts", async () => {
    const h = await linked();
    seedChat(h.sock(), ANNA, "Anna", ["hej"]);
    h.fake.answerConfirm(true);
    h.sock().ackWith = null;
    // Typing passes at once; the ack's timeout waits for the clock.
    h.clock.autoUpTo = ACK_TIMEOUT_MS - 1;
    let answered: string | null = null;
    const answer = h.fake.callTool("whatsapp_send", { chat: ANNA, text: "hello" });
    void answer.then((text) => {
      answered = text;
    });
    await settle();
    expect(h.sock().sent).toHaveLength(1);
    expect(answered).toBeNull();
    h.sock().ack("SENT1");
    expect(await answer).toContain("Sent to Anna (+46700000001). Message id: SENT1");
  });
});
