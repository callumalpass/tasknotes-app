import type { MdbaseSnapshot } from "@mdbase-dev/sdk";

import {
  clearAccountTaskEdits,
  clearCollectionTaskEdits,
  clearUnscopedTaskEdits,
} from "./task-edit-recovery";

type Observed = Pick<MdbaseSnapshot, "phase" | "signIn" | "removedScopeIds">;

/** Accounts signed in here whose unsaved edits a sign-out must erase. */
const ACCOUNTS_KEY = "tasknotes:unsaved-task-edit-accounts:v1";

export interface TaskEditAccounts {
  read(): string[];
  write(accounts: readonly string[]): void;
}

const localAccounts: TaskEditAccounts = {
  read() {
    try {
      const value = JSON.parse(
        window.localStorage.getItem(ACCOUNTS_KEY) ?? "[]",
      ) as unknown;
      return Array.isArray(value)
        ? value.filter((item): item is string => typeof item === "string")
        : [];
    } catch {
      return [];
    }
  },
  write(accounts) {
    try {
      if (accounts.length)
        window.localStorage.setItem(ACCOUNTS_KEY, JSON.stringify(accounts));
      else window.localStorage.removeItem(ACCOUNTS_KEY);
    } catch {
      // Without storage there are no stored edits to erase either.
    }
  },
};

interface Erasure {
  account(account: string): boolean;
  collection(collectionId: string): void;
  unscoped(): void;
}

const local: Erasure = {
  account: (account) => clearAccountTaskEdits(account),
  collection: (id) => void clearCollectionTaskEdits(id),
  unscoped: () => void clearUnscopedTaskEdits(),
};

/**
 * Unsaved task edits are this browser's copy of an account's work. Each
 * account that signs in here is remembered; once the session is signed out,
 * however it got there (the sign-out button, offline, another tab, a replaced
 * installation, or a sign-out first noticed on the next start), those
 * accounts' edits are erased. Edits in the browser-only collection, which
 * belongs to no account, stay. A collection the SDK reports as removed loses
 * only its own edits. Copies from builds whose keys named no account are
 * dropped on start.
 */
export function followTaskEditErasure(
  source: {
    getSnapshot(): Observed;
    subscribe(listener: () => void): () => void;
  },
  erase: Erasure = local,
  accounts: TaskEditAccounts = localAccounts,
): () => void {
  erase.unscoped();
  const removed = new Set<string>();
  const observe = () => {
    const snapshot = source.getSnapshot();
    const account = snapshot.signIn?.accountId;
    const known = accounts.read();
    if (snapshot.phase?.kind === "signed_out") {
      if (known.length)
        accounts.write(known.filter((item) => !erase.account(item)));
    } else if (snapshot.signIn?.state === "paired" && account) {
      // A different account here means the previous one signed out unseen.
      const others = known.filter((item) => item !== account);
      const kept = others.filter((item) => !erase.account(item));
      if (kept.length || known.length !== 1 || known[0] !== account)
        accounts.write([account, ...kept]);
    }
    for (const id of snapshot.removedScopeIds ?? []) {
      if (removed.has(id)) continue;
      removed.add(id);
      erase.collection(id);
    }
  };
  observe();
  return source.subscribe(observe);
}
