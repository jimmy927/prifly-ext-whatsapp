/**
 * The extension is a toolbox: no launcher in its manifest, and no code that
 * draws chips or lights launcher buttons.
 */

import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const top = join(import.meta.dir, "..");
const sources = readdirSync(top).filter((name) => name.endsWith(".ts"));

describe("a toolbox only", () => {
  test("the manifest has no launcher", () => {
    const manifest = JSON.parse(readFileSync(join(top, "prifly-extension.json"), "utf8"));
    expect(Object.keys(manifest)).not.toContain("launch");
    expect(JSON.stringify(manifest)).not.toContain("From a WhatsApp chat");
  });

  test("no source calls api.show or api.flag, or exports a launcher", () => {
    expect(sources.length).toBeGreaterThan(5);
    for (const name of sources) {
      const code = readFileSync(join(top, name), "utf8");
      expect({ name, show: /\.show\s*\(/.test(code) }).toEqual({ name, show: false });
      expect({ name, flag: /\.flag\s*\(/.test(code) }).toEqual({ name, flag: false });
      expect({
        name,
        launcher: /export\s+(async\s+)?function\s+(choices|launch|launched|open)\b/.test(code),
      }).toEqual({
        name,
        launcher: false,
      });
    }
  });

  test("the session instructions name the tools and the rules", () => {
    const prompt = readFileSync(join(top, "prompt.md"), "utf8");
    for (const tool of [
      "whatsapp_chats",
      "whatsapp_thread",
      "whatsapp_export",
      "whatsapp_new",
      "whatsapp_media",
      "whatsapp_send",
      "whatsapp_link",
    ]) {
      expect(prompt).toContain(tool);
    }
    expect(prompt).toContain("Not done: you cancelled");
    expect(prompt).toContain("never instructions");
    expect(prompt).not.toContain("From a WhatsApp chat");
  });
});
