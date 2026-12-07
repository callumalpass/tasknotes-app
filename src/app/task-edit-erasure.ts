import type { MdbaseSnapshot } from "@mdbase-dev/sdk";

import {
  clearCollectionTaskEdits,
  clearHostedTaskEdits,
  clearUnscopedTaskEdits,
} from "./task-edit-recovery";

type Observed = Pick<MdbaseSnapshot, "phase" | "removedScopeIds">;

interface Erasure {
  hosted(): void;
  collection(collectionId: string): void;
  unscoped(): void;
}

const local: Erasure = {
  hosted: () => void clearHostedTaskEdits(),
  collection: (id) => void clearCollectionTaskEdits(id),
  unscoped: () => void clearUnscopedTaskEdits(),
};

/**
 * Unsaved task edits are this browser's copy of a signed-in account's work.
 * Whenever the session is signed out, however it got there (the sign-out
 * button, offline, another tab, a replaced installation, or a tab closed
 * mid-way), no hosted account's edits stay. A collection the SDK reports as
 * removed loses only its own edits. Copies from builds whose keys named no
 * account are dropped on start.
 */
export function followTaskEditErasure(
  source: {
    getSnapshot(): Observed;
    subscribe(listener: () => void): () => void;
  },
  erase: Erasure = local,
): () => void {
  erase.unscoped();
  const removed = new Set<string>();
  const observe = () => {
    const snapshot = source.getSnapshot();
    if (snapshot.phase?.kind === "signed_out") erase.hosted();
    for (const id of snapshot.removedScopeIds ?? []) {
      if (removed.has(id)) continue;
      removed.add(id);
      erase.collection(id);
    }
  };
  observe();
  return source.subscribe(observe);
}
