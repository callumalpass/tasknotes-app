import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { MdbaseSnapshot } from "@mdbase-dev/sdk";

import { TaskNotesTaskModel } from "../domain/tasknotes-model";
import type { CollectionInfo } from "../application/ports/task-repository";
import { followTaskEditErasure } from "./task-edit-erasure";
import {
  readTaskEdit,
  taskEditScope,
  writeTaskEdit,
} from "./task-edit-recovery";
import { toDraft } from "./task-editor-draft";

type Phase = MdbaseSnapshot["phase"];
type Observed = Pick<MdbaseSnapshot, "phase" | "removedScopeIds">;

const ready: Phase = {
  kind: "choosing",
  lastApproval: null,
};
const signedOut: Phase = { kind: "signed_out", notice: null };
const signedOutOffline = {
  kind: "signed_out",
  notice: { code: "sign_out_unconfirmed" },
} as unknown as Phase;

function hosted(account: string, collection: string): string {
  const info: CollectionInfo = {
    kind: "connect",
    id: `next:${account}:${collection}`,
    collectionId: collection,
    name: collection,
    location: collection,
    runtime: "browser",
  };
  return taskEditScope(info);
}

const task = new TaskNotesTaskModel().create(
  { title: "Original" },
  { id: "task", now: "2026-12-07T00:00:00Z" },
);
const draft = toDraft(task);
const prefix = "tasknotes:unsaved-task-edit:v1";

function remember(scope: string) {
  expect(writeTaskEdit(scope, task.id, { title: "Private text" })).toBe(true);
}

function offered(scope: string) {
  return readTaskEdit(scope, task.id, draft)?.fields.title;
}

function session(initial: Observed) {
  let snapshot = initial;
  const listeners = new Set<() => void>();
  return {
    getSnapshot: () => snapshot,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    set(next: Observed) {
      snapshot = next;
      for (const listener of listeners) listener();
    },
  };
}

beforeEach(() => localStorage.clear());
afterEach(() => localStorage.clear());

describe("unsaved task edits", () => {
  it("are kept per account and collection", () => {
    remember(hosted("account-a", "collection-x"));
    expect(offered(hosted("account-a", "collection-x"))).toBe("Private text");
    expect(offered(hosted("account-a", "collection-y"))).toBeUndefined();
    expect(offered(hosted("account-b", "collection-x"))).toBeUndefined();
  });

  it.each([
    ["online", signedOut],
    ["offline", signedOutOffline],
  ])("are erased when the session signs out (%s)", (_, phase) => {
    const x = hosted("account-a", "collection-x");
    const y = hosted("account-a", "collection-y");
    remember(x);
    remember(y);
    const mdbase = session({ phase: ready });
    const stop = followTaskEditErasure(mdbase);
    expect(offered(x)).toBe("Private text");
    mdbase.set({ phase });
    stop();
    expect(localStorage.getItem(`${prefix}:${x}:${task.id}`)).toBeNull();
    expect(localStorage.getItem(`${prefix}:${y}:${task.id}`)).toBeNull();
    expect(offered(x)).toBeUndefined();
  });

  it("left by a sign-out this tab did not see are erased on start", () => {
    const x = hosted("account-a", "collection-x");
    remember(x);
    followTaskEditErasure(session({ phase: signedOutOffline }))();
    expect(offered(x)).toBeUndefined();
  });

  it("of a removed collection are erased while other collections' stay", () => {
    const x = hosted("account-a", "collection-x");
    const y = hosted("account-a", "collection-y");
    remember(x);
    remember(y);
    const mdbase = session({ phase: ready });
    const stop = followTaskEditErasure(mdbase);
    mdbase.set({ phase: ready, removedScopeIds: ["collection-x"] });
    stop();
    expect(offered(x)).toBeUndefined();
    expect(offered(y)).toBe("Private text");
  });

  it("from builds without account scopes are erased on start", () => {
    const direct = "direct:direct:https://tasks.example/test";
    const demo = "connect:tasknotes-demo";
    const x = hosted("account-a", "collection-x");
    remember(direct);
    remember(demo);
    remember(x);
    localStorage.setItem(prefix, "legacy");
    localStorage.setItem(`${prefix}:connect:managed:${task.id}`, "legacy");
    localStorage.setItem(`${prefix}:connect:collection-x:${task.id}`, "legacy");
    localStorage.setItem("tasknotes:locale", "en");
    followTaskEditErasure(session({ phase: ready }))();
    expect(localStorage.getItem(prefix)).toBeNull();
    expect(
      localStorage.getItem(`${prefix}:connect:managed:${task.id}`),
    ).toBeNull();
    expect(
      localStorage.getItem(`${prefix}:connect:collection-x:${task.id}`),
    ).toBeNull();
    expect(offered(x)).toBe("Private text");
    expect(offered(direct)).toBe("Private text");
    expect(offered(demo)).toBe("Private text");
    expect(localStorage.getItem("tasknotes:locale")).toBe("en");
  });

  it("on a person's own server stay when the hosted session signs out", () => {
    const direct = "direct:direct:https://tasks.example/test";
    remember(direct);
    followTaskEditErasure(session({ phase: signedOut }))();
    expect(offered(direct)).toBe("Private text");
  });
});
