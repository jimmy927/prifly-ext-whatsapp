import { describe, expect, test } from "bun:test";
import { clearAuth, meOf, openAuthStore } from "../auth-store";
import { fakeApi } from "./fake-api";
import { fakeCodec } from "./harness";

function secrets() {
  const fake = fakeApi();
  if (fake.api.secrets === undefined) throw new Error("no secrets");
  return { fake, api: fake.api.secrets };
}

describe("auth store", () => {
  test("round trip: credentials and keys written come back", async () => {
    const { api } = secrets();
    const first = await openAuthStore(api, fakeCodec);
    expect(first.linked).toBe(false);
    Object.assign(first.state.creds, { me: { id: "4670@s.whatsapp.net" } });
    await first.saveCreds();
    await first.state.keys.set({
      session: { "a:1@s.whatsapp.net": { chain: [1, 2, 3] }, b: { chain: [4] } },
      "pre-key": { "7": { public: "p", private: "q" } },
    });
    const second = await openAuthStore(api, fakeCodec);
    expect(second.linked).toBe(true);
    expect(meOf(second.state.creds)).toBe("4670@s.whatsapp.net");
    expect(await second.state.keys.get("session", ["a:1@s.whatsapp.net", "b", "missing"])).toEqual({
      "a:1@s.whatsapp.net": { chain: [1, 2, 3] },
      b: { chain: [4] },
    });
    expect(await second.state.keys.get("pre-key", ["7"])).toEqual({
      "7": { public: "p", private: "q" },
    });
  });

  test("keys sit under key:<type>:<id> and the credentials under one key", async () => {
    const { fake, api } = secrets();
    const store = await openAuthStore(api, fakeCodec);
    await store.saveCreds();
    await store.state.keys.set({ session: { x: { v: 1 } } });
    expect([...fake.secrets.keys()].sort()).toEqual(["creds", "key:session:x"]);
  });

  test("a null value deletes the key", async () => {
    const { fake, api } = secrets();
    const store = await openAuthStore(api, fakeCodec);
    await store.state.keys.set({ session: { x: { v: 1 } } });
    await store.state.keys.set({ session: { x: null as never } });
    expect(fake.secrets.size).toBe(0);
  });

  test("clearAuth removes the credentials and every key", async () => {
    const { fake, api } = secrets();
    const store = await openAuthStore(api, fakeCodec);
    await store.saveCreds();
    await store.state.keys.set({ session: { x: { v: 1 } }, "pre-key": { "1": { v: 2 } } });
    fake.secrets.set("unrelated", "kept");
    await clearAuth(api);
    expect([...fake.secrets.keys()]).toEqual(["unrelated"]);
  });
});
