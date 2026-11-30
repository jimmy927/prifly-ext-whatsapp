import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EDITABLE_FEATURES } from "./fake-api";
import { type Harness, linkThroughDialog, seedChat, start } from "./harness";

const ANNA = "46700000001@s.whatsapp.net";
const TEAM = "120363000000000003@g.us";
const CASPIAN = "143104216678644@lid";
const CASPIAN_PN = "46709990001@s.whatsapp.net";
const MARYAM = "900000000002@lid";
const MARYAM_PN = "46709990002@s.whatsapp.net";
const ANNA_K = "900000000003@lid";
const ANNA_L = "900000000004@lid";
const OUTSIDER_PN = "46709990099@s.whatsapp.net";

let running: Harness | null = null;
afterEach(() => {
  running?.stop();
  running = null;
});

function aFile(name: string): string {
  const path = join(mkdtempSync(join(tmpdir(), "wa-file-")), name);
  writeFileSync(path, new Uint8Array(4));
  return path;
}

/** A linked harness with a group of four whose members the metadata lists by LID. */
async function inTeam(editable = false): Promise<Harness> {
  const h = await start(editable ? { features: EDITABLE_FEATURES } : {});
  running = h;
  await linkThroughDialog(h);
  h.clock.auto = true;
  seedChat(h.sock(), TEAM, "Team", ["hi all", "hello"]);
  seedChat(h.sock(), ANNA, "Anna", ["hej"]);
  h.sock().emit("contacts.upsert", [
    { id: CASPIAN, name: "Caspian Engelbrecht" },
    { id: MARYAM, notify: "Maryam", lid: MARYAM, phoneNumber: MARYAM_PN },
    { id: ANNA_K, name: "Anna Karlsson" },
    { id: ANNA_L, name: "Anna Larsson" },
  ]);
  h.sock().groups.set(TEAM, [
    { id: CASPIAN, lid: CASPIAN, phoneNumber: CASPIAN_PN },
    { id: MARYAM },
    { id: ANNA_K },
    { id: ANNA_L },
  ]);
  h.fake.answerConfirm(true);
  return h;
}

const sentContent = (h: Harness) => h.sock().sent.map((each) => each.content);

describe("whatsapp_send mentions: resolving", () => {
  test("a jid, a number or a name goes out as the group's own jid", async () => {
    const h = await inTeam();
    const given = [
      CASPIAN,
      CASPIAN_PN,
      "+46 709 990 001",
      "caspian ENGELBRECHT",
      "@Caspian Engelbrecht",
    ];
    for (const mention of given) {
      const args = { chat: TEAM, text: "kan du kolla", mentions: [mention] };
      await h.fake.callTool("whatsapp_send", args);
    }
    expect(sentContent(h)).toEqual(
      given.map(() => ({ text: "@143104216678644 kan du kolla", mentions: [CASPIAN] })),
    );
    // Maryam is only known by a LID in the group; her number reaches her through the contact's alias.
    await h.fake.callTool("whatsapp_send", { chat: TEAM, text: "hi", mentions: [MARYAM_PN] });
    await h.fake.callTool("whatsapp_send", { chat: TEAM, text: "hi", mentions: ["Maryam"] });
    expect(sentContent(h).slice(-2)).toEqual([
      { text: "@900000000002 hi", mentions: [MARYAM] },
      { text: "@900000000002 hi", mentions: [MARYAM] },
    ]);
  });

  test("an unknown name, a non-member and an ambiguous name are refused, and nothing is sent", async () => {
    const h = await inTeam();
    const refused = async (mentions: string[], why: string) => {
      await expect(
        h.fake.callTool("whatsapp_send", { chat: TEAM, text: "hi", mentions }),
      ).rejects.toThrow(why);
    };
    await refused(["Nobody Atall"], 'no one called "Nobody Atall"');
    await refused([OUTSIDER_PN], "is not a member of the group Team");
    await refused(["46709990099"], "is not a member of the group Team");
    await refused(["Anna"], "Anna Karlsson (900000000003@lid); Anna Larsson (900000000004@lid)");
    await refused([CASPIAN, "Nobody Atall"], "no one called");
    expect(h.fake.confirms).toHaveLength(0);
    expect(h.sock().sent).toHaveLength(0);
  });

  test("a one-to-one chat refuses mentions", async () => {
    const h = await inTeam();
    await expect(
      h.fake.callTool("whatsapp_send", { chat: ANNA, text: "hi", mentions: [CASPIAN] }),
    ).rejects.toThrow("mentions only work in a group chat");
    expect(h.fake.confirms).toHaveLength(0);
    expect(h.sock().sent).toHaveLength(0);
  });
});

describe("whatsapp_send mentions: the text and the message", () => {
  test("@Name and @number in the text become the token, and a missing token is put first", async () => {
    const h = await inTeam();
    await h.fake.callTool("whatsapp_send", {
      chat: TEAM,
      text: "@Caspian Engelbrecht kan du kolla, och @46709990001?",
      mentions: ["Caspian Engelbrecht"],
    });
    await h.fake.callTool("whatsapp_send", {
      chat: TEAM,
      text: "tack @maryam!",
      mentions: ["Maryam", CASPIAN],
    });
    // Already holding the token: not added twice.
    await h.fake.callTool("whatsapp_send", {
      chat: TEAM,
      text: "@143104216678644 kan du kolla",
      mentions: [CASPIAN],
    });
    expect(sentContent(h)).toEqual([
      { text: "@143104216678644 kan du kolla, och @143104216678644?", mentions: [CASPIAN] },
      { text: "@143104216678644 tack @900000000002!", mentions: [MARYAM, CASPIAN] },
      { text: "@143104216678644 kan du kolla", mentions: [CASPIAN] },
    ]);
  });

  test("a mention with a quote carries both", async () => {
    const h = await inTeam();
    await h.fake.callTool("whatsapp_send", {
      chat: TEAM,
      text: "svar",
      reply_to: "M1",
      mentions: ["Caspian Engelbrecht"],
    });
    expect(h.sock().sent[0]?.quoted?.key?.id).toBe("M1");
    expect(sentContent(h)).toEqual([{ text: "@143104216678644 svar", mentions: [CASPIAN] }]);
  });

  test("a picture's caption carries the mention, and audio cannot", async () => {
    const h = await inTeam();
    const photo = { chat: TEAM, file: aFile("photo.jpg"), text: "look", mentions: [CASPIAN] };
    await h.fake.callTool("whatsapp_send", photo);
    const [content] = sentContent(h);
    expect(content).toMatchObject({ caption: "@143104216678644 look", mentions: [CASPIAN] });
    const clip = { chat: TEAM, file: aFile("clip.mp3"), mentions: [CASPIAN] };
    await expect(h.fake.callTool("whatsapp_send", clip)).rejects.toThrow("cannot tag anyone");
  });

  test("without mentions a send is exactly what it was, and the group is not asked", async () => {
    const h = await inTeam();
    h.sock().groups.clear();
    await h.fake.callTool("whatsapp_send", { chat: TEAM, text: "@143104216678644 plain" });
    await h.fake.callTool("whatsapp_send", { chat: TEAM, text: "plain", mentions: [] });
    const contents = sentContent(h);
    expect(contents).toEqual([{ text: "@143104216678644 plain" }, { text: "plain" }]);
    for (const content of contents) expect("mentions" in content).toBe(false);
  });
});

describe("whatsapp_send mentions: the card", () => {
  test("it shows the name, not the number, and lists who is tagged", async () => {
    const h = await inTeam();
    await h.fake.callTool("whatsapp_send", {
      chat: TEAM,
      text: "@143104216678644 kan du kolla",
      mentions: [CASPIAN, "Maryam"],
    });
    const [card] = h.fake.confirms;
    expect(card?.content).toBe(
      "To: the group Team\nMentions: Caspian Engelbrecht, Maryam\n\n@Maryam @Caspian Engelbrecht kan du kolla",
    );
    expect(card?.content).not.toContain("143104216678644");
    expect(card?.details).toContain(`Mentioned ids: ${CASPIAN}, ${MARYAM}`);
    expect(sentContent(h)).toEqual([
      { text: "@900000000002 @143104216678644 kan du kolla", mentions: [CASPIAN, MARYAM] },
    ]);
  });

  test("two mentioned members who share a push name: the card falls back to the number and an unedited send tags both", async () => {
    const h = await inTeam(true);
    const DAN = "900000000005@lid";
    const EVA = "900000000006@lid";
    const talk = (id: string, who: string) => ({
      key: { remoteJid: TEAM, id, fromMe: false, participant: who },
      message: { conversation: "hej" },
      messageTimestamp: 1_800_000_000,
      pushName: "Sam",
    });
    h.sock().emit("messaging-history.set", {
      chats: [],
      contacts: [{ id: DAN, name: "Dan Alpha" }],
      messages: [talk("G1", DAN), talk("G2", EVA)],
    });
    h.sock().groups.set(TEAM, [{ id: DAN }, { id: EVA }]);
    h.fake.answerConfirmEdit((spec) => spec.content);
    await h.fake.callTool("whatsapp_send", { chat: TEAM, text: "kolla", mentions: [DAN, EVA] });
    expect(h.fake.confirms[0]?.content).toBe("@Dan Alpha @900000000006 kolla");
    expect(sentContent(h)).toEqual([
      { text: "@900000000005 @900000000006 kolla", mentions: [DAN, EVA] },
    ]);
  });

  test("editing: names map back to tokens, and a deleted mention is dropped", async () => {
    const h = await inTeam(true);
    h.fake.answerConfirmEdit((spec) => {
      expect(spec.content).toBe("@Caspian Engelbrecht kan du kolla");
      expect(spec.details).toContain("Mentions: Caspian Engelbrecht");
      return "@caspian engelbrecht tack @Maryam";
    });
    const args = { chat: TEAM, text: "kan du kolla", mentions: [CASPIAN] };
    const answer = await h.fake.callTool("whatsapp_send", args);
    expect(sentContent(h)).toEqual([
      { text: "@143104216678644 tack @Maryam", mentions: [CASPIAN] },
    ]);
    expect(answer).toContain("The reader edited the text");

    h.fake.answerConfirmEdit("kan du kolla själv");
    const dropped = await h.fake.callTool("whatsapp_send", args);
    expect(h.sock().sent[1]?.content).toEqual({ text: "kan du kolla själv" });
    expect(dropped).toContain("removed the mention of Caspian Engelbrecht");

    // Unedited: sent as built, and answered as without editing.
    h.fake.answerConfirmEdit((spec) => spec.content);
    const same = await h.fake.callTool("whatsapp_send", { ...args, text: "hej" });
    expect(h.sock().sent[2]?.content).toEqual({
      text: "@143104216678644 hej",
      mentions: [CASPIAN],
    });
    expect(same).not.toContain("edited");
  });
});
