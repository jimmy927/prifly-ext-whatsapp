/**
 * A fake of prifly's `api` for this extension's tests: everything it is asked
 * to show, flag, log, register, confirm, put on its status line or pair is
 * kept to look at, `api.secrets` is a map, `api.confirm` and `api.confirmEdit`
 * answer what the test says, and `api.pair` is a dialog the test can type a phone number into or
 * cancel.
 */

import type {
  ConfirmSpec,
  Decoration,
  DialogSpec,
  ExtensionTool,
  PairHandle,
  PairSpec,
  PairUpdate,
  SettingValues,
} from "@prifly/extension-api";
import type { CardSpec, EditableApi } from "../types";

/** A queue read as an async iterable, closed by `end`. */
class Phones implements AsyncIterable<string> {
  private readonly items: string[] = [];
  private waiter: ((result: IteratorResult<string>) => void) | null = null;
  private ended = false;

  push(value: string): void {
    if (this.waiter !== null) {
      const wake = this.waiter;
      this.waiter = null;
      wake({ value, done: false });
    } else this.items.push(value);
  }

  end(): void {
    this.ended = true;
    this.waiter?.({ value: undefined, done: true });
    this.waiter = null;
  }

  [Symbol.asyncIterator](): AsyncIterator<string> {
    return {
      next: () => {
        const value = this.items.shift();
        if (value !== undefined) return Promise.resolve({ value, done: false });
        if (this.ended) return Promise.resolve({ value: undefined, done: true });
        return new Promise((resolve) => {
          this.waiter = resolve;
        });
      },
    };
  }
}

/** One pairing dialog the extension opened. */
export type FakePair = {
  spec: PairSpec;
  updates: PairUpdate[];
  /** What the dialog shows now: every update merged. */
  shown: PairUpdate;
  closedByExtension: boolean;
  /** The reader types a phone number in the code tab. */
  typePhone(phone: string): void;
  /** The reader cancels. */
  cancel(): void;
};

export type FakeApi = {
  api: EditableApi;
  tools: () => ExtensionTool[];
  /** Calls one registered tool the way a session would. */
  callTool: (
    name: string,
    args: Record<string, unknown>,
    options?: { scratchpad?: string | null; signal?: AbortSignal },
  ) => Promise<string>;
  /** Every `api.show` call: the extension makes none. */
  shown: { bySession: Record<string, Decoration[]>; statusBar: Decoration[] }[];
  /** Every `api.flag` call: the extension makes none. */
  flags: unknown[];
  notices: { text: string; tone: string | undefined }[];
  logs: { event: string; fields: Record<string, unknown> | undefined }[];
  secrets: Map<string, string>;
  pairs: FakePair[];
  dialogs: DialogSpec[];
  /** Every confirm card the extension showed, in order. */
  confirms: CardSpec[];
  /** Every status line the extension set, in order. */
  statuses: string[];
  /** What `api.confirm` answers from now on: true for Confirm, false for Cancel, or a function of the card. */
  answerConfirm: (answer: boolean | ((spec: ConfirmSpec) => boolean)) => void;
  /**
   * What `api.confirmEdit` answers from now on: the text the reader left in the area,
   * null for Cancel, or a function of the card. Starts as null.
   */
  answerConfirmEdit: (
    answer: string | null | ((spec: ConfirmSpec & { content: string }) => string | null),
  ) => void;
};

export const ALL_FEATURES = [
  "settings",
  "tool-scratchpad",
  "secrets",
  "pair-dialog",
  "open-url",
  "confirm",
  "status",
];

/** What a prifly that can also edit on its confirm card offers. */
export const EDITABLE_FEATURES = [...ALL_FEATURES, "confirm-edit"];

function fakePair(spec: PairSpec): { pair: FakePair; handle: PairHandle } {
  const phones = new Phones();
  let finish: (how: "cancelled" | "closed") => void = () => undefined;
  const closed = new Promise<"cancelled" | "closed">((resolve) => {
    finish = resolve;
  });
  const pair: FakePair = {
    spec,
    updates: [],
    shown: {},
    closedByExtension: false,
    typePhone: (phone) => phones.push(phone),
    cancel: () => {
      phones.end();
      finish("cancelled");
    },
  };
  const handle: PairHandle = {
    update: (next) => {
      pair.updates.push(next);
      pair.shown = { ...pair.shown, ...next };
    },
    close: () => {
      pair.closedByExtension = true;
      phones.end();
      finish("closed");
    },
    phones,
    closed,
  };
  return { pair, handle };
}

/** A fake `api`; parts left out of `options` are prifly's quiet defaults. */
export function fakeApi(
  options: { settings?: SettingValues; folder?: string; features?: string[] } = {},
): FakeApi {
  let tools: ExtensionTool[] = [];
  let confirmAnswer: boolean | ((spec: ConfirmSpec) => boolean) = false;
  const secrets = new Map<string, string>();
  const features = options.features ?? ALL_FEATURES;
  let confirmEditAnswer:
    | string
    | null
    | ((spec: ConfirmSpec & { content: string }) => string | null) = null;
  const fake: Omit<FakeApi, "api" | "tools" | "callTool" | "answerConfirm" | "answerConfirmEdit"> =
    {
      shown: [],
      flags: [],
      notices: [],
      logs: [],
      secrets,
      pairs: [],
      dialogs: [],
      confirms: [],
      statuses: [],
    };
  const api: EditableApi = {
    features,
    settings: options.settings ?? { historyDays: 30 },
    onSettings: () => undefined,
    tools: {
      register: (given) => {
        tools = given;
      },
    },
    show: (bySession, statusBar) => void fake.shown.push({ bySession, statusBar }),
    snoozeOptions: () => undefined,
    flag: (launchId, flag) => void fake.flags.push({ launchId, flag }),
    notify: (text, notifyOptions) => void fake.notices.push({ text, tone: notifyOptions?.tone }),
    openUrl: async () => true,
    machines: { report: () => undefined },
    onAction: () => undefined,
    sessions: () => [],
    session: () => null,
    log: (event, fields) => void fake.logs.push({ event, fields }),
    folder: options.folder ?? process.cwd(),
    paths: [],
    cloud: { sessions: async () => [], transcript: async () => [] },
    accounts: () => [],
    prompt: async () => ({ delivered: false }),
    start: async () => ({ started: false, reason: "A fake api starts no session." }),
    snooze: () => undefined,
    dialog: (async (spec: DialogSpec) => {
      fake.dialogs.push(spec);
      return null;
    }) as EditableApi["dialog"],
  };
  if (features.includes("confirm")) {
    api.confirm = async (spec) => {
      fake.confirms.push(spec);
      return typeof confirmAnswer === "function" ? confirmAnswer(spec) : confirmAnswer;
    };
  }
  if (features.includes("confirm-edit")) {
    api.confirmEdit = async (spec) => {
      fake.confirms.push(spec);
      return typeof confirmEditAnswer === "function" ? confirmEditAnswer(spec) : confirmEditAnswer;
    };
  }
  if (features.includes("status")) {
    api.status = (text) => void fake.statuses.push(text);
  }
  if (features.includes("secrets")) {
    api.secrets = {
      get: async (key) => secrets.get(key) ?? null,
      set: async (key, value) =>
        void (value === null ? secrets.delete(key) : secrets.set(key, value)),
      keys: async (prefix = "") =>
        [...secrets.keys()].filter((key) => key.startsWith(prefix)).sort(),
    };
  }
  if (features.includes("pair-dialog")) {
    api.pair = (spec) => {
      const { pair, handle } = fakePair(spec);
      fake.pairs.push(pair);
      return handle;
    };
  }
  const callTool: FakeApi["callTool"] = (name, args, callOptions = {}) => {
    const tool = tools.find((each) => each.name === name);
    if (tool === undefined) throw new Error(`No tool ${name} registered`);
    const ctx = {
      session: "fake-session",
      pick: async () => null,
      signal: callOptions.signal ?? new AbortController().signal,
      get scratchpad(): string {
        if (callOptions.scratchpad === null || callOptions.scratchpad === undefined) {
          throw new Error("no scratchpad");
        }
        return callOptions.scratchpad;
      },
    };
    return tool.call(args, ctx);
  };
  return {
    api,
    tools: () => tools,
    callTool,
    answerConfirm: (answer) => {
      confirmAnswer = answer;
    },
    answerConfirmEdit: (answer) => {
      confirmEditAnswer = answer;
    },
    ...fake,
  };
}
