/**
 * Baileys' login state, kept in `api.secrets` and nowhere else — never on disk.
 *
 * The credentials sit under one key, `creds`; every Signal key under
 * `key:<type>:<id>`. Baileys changes the keys on nearly every message, so
 * `set` just forwards each one to `api.secrets`, which commits the writes of a
 * tick together. The credentials are written the moment Baileys says they
 * changed.
 */

import type { ExtensionSecretsApi } from "@prifly/extension-api";
import type { AuthState, Codec } from "./types";

const CREDS = "creds";
const KEY_PREFIX = "key:";

export type AuthStore = {
  state: AuthState;
  /** Whether the stored credentials belong to a finished link (they know our number). */
  linked: boolean;
  /** Writes the credentials, which Baileys has changed in place. */
  saveCreds(): Promise<void>;
};

const keyName = (type: string, id: string) => `${KEY_PREFIX}${type}:${id}`;

/** Our number's id in the credentials, or null before the phone has accepted the link. */
export function meOf(creds: Record<string, unknown>): string | null {
  const me = creds["me"];
  if (me === null || typeof me !== "object") return null;
  const id = (me as { id?: unknown }).id;
  return typeof id === "string" ? id : null;
}

export async function openAuthStore(
  secrets: ExtensionSecretsApi,
  codec: Codec,
): Promise<AuthStore> {
  const stored = await secrets.get(CREDS);
  const creds =
    stored === null ? codec.initCreds() : (codec.parse(stored) as Record<string, unknown>);

  const state: AuthState = {
    creds,
    keys: {
      get: async (type, ids) => {
        const found: Record<string, unknown> = {};
        await Promise.all(
          ids.map(async (id) => {
            const text = await secrets.get(keyName(type, id));
            if (text !== null) found[id] = codec.reviveKey(type, codec.parse(text));
          }),
        );
        return found;
      },
      set: async (data) => {
        const writes: Promise<void>[] = [];
        for (const [type, entries] of Object.entries(data)) {
          for (const [id, value] of Object.entries(entries ?? {})) {
            const text = value === null || value === undefined ? null : codec.stringify(value);
            writes.push(secrets.set(keyName(type, id), text));
          }
        }
        await Promise.all(writes);
      },
    },
  };

  return {
    state,
    linked: stored !== null && meOf(creds) !== null,
    saveCreds: () => secrets.set(CREDS, codec.stringify(creds)),
  };
}

/** Deletes the credentials and every key from `api.secrets`. */
export async function clearAuth(secrets: ExtensionSecretsApi): Promise<void> {
  const names = [CREDS, ...(await secrets.keys(KEY_PREFIX))];
  await Promise.all(names.map((name) => secrets.set(name, null)));
}
