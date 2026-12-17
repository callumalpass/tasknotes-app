import { useEffect, useRef, useState } from "react";
import {
  MdbaseError,
  memoryWriteLedgerStore,
  toPlain,
  type DescribeResult,
  type JsonValue,
  type PlainValue,
} from "@mdbase-dev/sdk";
import { connect } from "@mdbase-dev/sdk/thin-client";
import { MemoryReplica } from "@mdbase-dev/sdk/testing";
import {
  buildTaskNotesMdbaseResources,
  TASKNOTES_CONTRACT_DIGEST,
} from "@tasknotes/model/mdbase";
import {
  parseFrontmatter,
  serializeMarkdownDocument,
} from "@tasknotes/model/frontmatter";
import { TASKNOTES_SPEC_VERSION } from "@tasknotes/model/types";
import { stringify } from "yaml";
import type { AppBasesDescriptor } from "@mdbase-dev/sdk/app-host";
import type { TaskRepository } from "../application/ports/task-repository";
import { NextTaskRepository } from "../storage/next-repository";
import { OpenedCollection } from "../app/opened-collection";

export interface NextSmokeInput {
  records: Array<{
    id?: string;
    path: string;
    frontmatter: Record<string, PlainValue>;
    body: string;
    types?: string[];
  }>;
  typeDefinition?: unknown;
  slowConfirmation?: boolean;
  holdBodyReadPath?: string;
  viewProperties?: string[];
  viewOptions?: Record<string, PlainValue>;
}
export interface NextSmokeControl {
  offline: boolean;
  holdRead: string | null;
  holdSummaryRead: string | null;
  pendingSummaryReads: Record<string, number>;
  reads: Record<string, number>;
  prefetchReads: Record<string, number>;
  pendingBodyReads: Record<string, number>;
  operations: string[];
  errors: string[];
  updates: Array<{
    patch: Record<string, PlainValue>;
    unset: string[];
    body?: string;
    ifRevision?: string;
  }>;
  confirm(): void;
  rejectPending(): Promise<number>;
  releaseReads(): void;
  records(): Array<{
    id: string;
    path: string;
    frontmatter: Record<string, PlainValue>;
    body: string;
  }>;
}
declare global {
  interface Window {
    __TASKNOTES_NEXT_SMOKE__?: NextSmokeInput;
    __TASKNOTES_OPEN_DEVICE__?: (page: Window) => Promise<TaskRepository>;
    __TASKNOTES_NEXT_SMOKE_CONTROL__?: NextSmokeControl;
  }
}
const account = "11111111-1111-4111-8111-111111111111";
const collection = "22222222-2222-4222-8222-222222222222";
const revision = "sha256:" + "ab".repeat(32);
const clock = { instant: 1, tz: "UTC", localDate: "1970-01-01" };
const names = ["Today", "Upcoming", "Calendar", "Projects", "Archive"];
const views: AppBasesDescriptor[] = names.map((name, i) => ({
  record: `33333333-3333-4333-8333-${String(i + 1).padStart(12, "0")}`,
  path: `TaskNotes/Views/${name.toLowerCase()}.base`,
  sourceRevision: revision,
  ordinal: 0,
  name,
  viewType: "tasknotesTaskList",
  implementations: [],
}));

type SmokeTaskType = {
  implements: Array<{
    contract: string;
    fields: Record<string, string>;
    binding: JsonValue;
  }>;
};

/** Local browser protocol stand-in, not native Core/auth/grant/READ evidence.
 * One original SDK client supplies CRUD and the synthetic Bases/catalog seam.
 * This module is reachable ONLY in the explicit e2e build on a loopback origin.
 */
export function smokeDevice(input: NextSmokeInput) {
  const replicaOptions = {
    collection,
    confirmDelayMs: input.slowConfirmation ? null : 0,
  };
  const replica = new MemoryReplica(replicaOptions);
  const generated = buildTaskNotesMdbaseResources({ profiles: ["core-lite"] });
  const type = (input.typeDefinition ?? generated.type) as SmokeTaskType;
  replica.seedResource(
    "_types/task.md",
    serializeMarkdownDocument(type, "Synthetic task type"),
  );
  for (const record of input.records)
    replica.seed({
      ...record,
      types: record.types ?? ["task"],
    });
  const ledger = memoryWriteLedgerStore();
  return {
    replica,
    ledger,
    open: async (page: Window) => {
      const repository = await heldFixture(input, type, replica, ledger, page);
      if (page !== window)
        page.addEventListener("pagehide", () => repository.dispose?.(), {
          once: true,
        });
      return repository;
    },
  };
}

async function heldFixture(
  input: NextSmokeInput,
  type: SmokeTaskType,
  replica: MemoryReplica,
  ledger: ReturnType<typeof memoryWriteLedgerStore>,
  page: Window,
): Promise<TaskRepository> {
  const client = await connect({
    connector: replica.connector(),
    ledger,
    app: { name: "tasknotes-next-smoke", version: "fixture" },
    reconnect: false,
  });
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const control: NextSmokeControl = {
    offline: false,
    // Arm before rendering: hover/focus can prefetch a snapshot before the
    // test clicks its actions menu. Metadata-only reads remain unblocked.
    holdRead:
      input.holdBodyReadPath === undefined
        ? null
        : replica.allRecords.find(
            (record) => record.path === input.holdBodyReadPath,
          )!.id,
    holdSummaryRead: null,
    pendingSummaryReads: {},
    reads: {},
    prefetchReads: {},
    pendingBodyReads: {},
    operations: [],
    errors: [],
    updates: [],
    confirm: () => {
      replica.stallConfirmations(false);
      replica.confirmAll();
    },
    rejectPending: async () => {
      const pending = await client.pendingWrites();
      for (const { receipt } of pending)
        replica.reject(receipt.mutation, {
          code: "invalid_request",
          recovery: "fix_request",
          reason: "duplicate_batch_path",
          message: "A batch names one record more than once.",
        });
      return pending.length;
    },
    releaseReads: () => {
      control.holdRead = null;
      control.holdSummaryRead = null;
      release();
    },
    records: () =>
      replica.allRecords.map((r) => ({
        id: r.id,
        path: r.path,
        frontmatter: Object.fromEntries(
          [...r.frontmatter].map(([k, v]) => [k, toPlain(v)]),
        ),
        body: r.body,
      })),
  };
  page.__TASKNOTES_NEXT_SMOKE_CONTROL__ = control;
  const available = () => {
    if (control.offline)
      throw new MdbaseError({
        code: "unavailable",
        recovery: "retry",
        message: "Synthetic collection unavailable.",
      });
  };
  client.describe = async (input) => {
    available();
    control.operations.push("describe");
    const resource = await client.resources.get("_types/task.md", {
      signal: input?.signal,
    });
    const definition = parseFrontmatter(resource.text!)
      .frontmatter as unknown as typeof type;
    const impl = definition.implements.find(
      (i) => i.contract === "tasknotes.task",
    )!;
    const result: DescribeResult = {
      specVersion: "0.3.0",
      inclusion: { include: [] },
      issues: [],
      settings: {},
      types: [
        {
          name: "task",
          path: "_types/task.md",
          implements: [
            {
              contract: "tasknotes.task",
              version: TASKNOTES_SPEC_VERSION,
              fields: impl.fields,
              binding: impl.binding,
            },
          ],
        },
      ],
      contracts: [
        {
          id: "tasknotes.task",
          version: TASKNOTES_SPEC_VERSION,
          path: "_contracts/tasknotes.task.md",
          digest: TASKNOTES_CONTRACT_DIGEST,
          contractType: "record",
          implementedBy: ["task"],
        },
      ],
    };
    return result;
  };
  const query = client.query.bind(client);
  client.query = async (...args) => {
    available();
    control.operations.push("query");
    return query(...args);
  };
  const get = client.get.bind(client);
  client.get = async (...args) => {
    available();
    const target = args[0];
    const id =
      typeof target === "string"
        ? target
        : "id" in target
          ? target.id
          : target.path;
    control.reads[id] = (control.reads[id] ?? 0) + 1;
    if (control.holdRead === id && args[1]?.include?.body === true) {
      control.prefetchReads[id] = (control.prefetchReads[id] ?? 0) + 1;
      control.pendingBodyReads[id] = (control.pendingBodyReads[id] ?? 0) + 1;
      try {
        await gate;
      } finally {
        control.pendingBodyReads[id] -= 1;
      }
    }
    return get(...args);
  };
  const find = client.find.bind(client);
  client.find = async (...args) => {
    const target = args[0];
    const id =
      typeof target === "string"
        ? target
        : "id" in target
          ? target.id
          : target.path;
    if (control.holdSummaryRead === id) {
      control.pendingSummaryReads[id] =
        (control.pendingSummaryReads[id] ?? 0) + 1;
      try {
        await gate;
      } finally {
        control.pendingSummaryReads[id] -= 1;
      }
    }
    return find(...args);
  };
  const update = client.update.bind(client);
  client.update = async (...args) => {
    control.updates.push({
      patch: Object.fromEntries(
        (args[1].patch instanceof Map
          ? [...args[1].patch]
          : Object.entries(args[1].patch ?? {})
        ).filter(
          (entry): entry is [string, PlainValue] => entry[1] !== undefined,
        ),
      ),
      unset: args[1].unset ?? [],
      ...(args[1].body !== undefined ? { body: args[1].body } : {}),
      ...(args[1].ifRevision ? { ifRevision: args[1].ifRevision } : {}),
    });
    return update(...args);
  };
  const submit = client.submit.bind(client);
  client.submit = async (...args) => {
    available();
    control.operations.push(...args[0].map((op) => op.kind));
    return submit(...args);
  };
  client.listAppBasesViews = async () => {
    available();
    control.operations.push("bases-discovery");
    return {
      kind: "success",
      unreadable: [],
      views,
      clock,
      collectionRevision: revision,
      continuation: null,
    };
  };
  client.readAppBasesViewSource = async (selection) => {
    available();
    const view = views.find(
      (v) =>
        v.record === selection.record &&
        v.ordinal === selection.ordinal &&
        v.sourceRevision === selection.sourceRevision,
    );
    if (!view) throw Error("Unknown synthetic source identity.");
    return {
      kind: "success",
      view,
      clock,
      collectionRevision: revision,
      source: stringify({
        views: [
          {
            name: view.name,
            type: "tasknotesTaskList",
            order: input.viewProperties ?? ["note.title"],
            options: input.viewOptions ?? {},
          },
        ],
      }),
    };
  };
  client.executeAppBases = async (selection) => {
    available();
    const view = views.find(
      (v) =>
        v.record === selection.record &&
        v.ordinal === selection.ordinal &&
        v.sourceRevision === selection.sourceRevision,
    );
    if (!view) throw Error("Unknown synthetic source identity.");
    const impl = type.implements.find((i) => i.contract === "tasknotes.task")!;
    const records = await query(
      { types: ["task"], limit: 1000 },
      { include: { body: true } },
    );
    return {
      kind: "success",
      view,
      columns: input.viewProperties ?? ["note.title"],
      unavailableColumns: [],
      clock,
      collectionRevision: revision,
      groups: [],
      rows: records.records.map((r) => ({
        record: r.id,
        path: r.path,
        sourceRevision: r.revision,
        ...(selection.rowProperties === undefined
          ? {}
          : {
              types: [...r.types],
              properties: Object.fromEntries(
                selection.rowProperties.flatMap((name) =>
                  Object.hasOwn(r.frontmatter, name)
                    ? [[name, r.frontmatter[name]!]]
                    : [],
                ),
              ),
            }),
        cells: (input.viewProperties ?? ["note.title"]).map((key) => ({
          kind: "text" as const,
          value: String(
            r.frontmatter[
              key === "note.title"
                ? (impl.fields.title ?? "title")
                : key.replace(/^note\./, "")
            ] ?? "",
          ),
        })),
      })),
    };
  };
  const repository = new NextTaskRepository(
    client,
    "Synced SDK fixture",
    account,
  );
  const iterate = repository.iterateView.bind(repository);
  repository.iterateView = async function* (...args) {
    try {
      yield* iterate(...args);
    } catch (error) {
      control.errors.push(
        error instanceof Error ? error.message : "Synthetic query failure",
      );
      throw error;
    }
  };
  return repository;
}
const fixtureActions = {
  collectionUi: null,
  changeCollection: () => {},
  reauthorizeCurrentCollection: () => {},
};
async function preservePending(): Promise<void> {
  throw new Error(
    "Native pending changes must be reconciled with the original collection; they cannot be discarded here.",
  );
}
function FixtureInstallation() {
  const held = useRef<Promise<TaskRepository> | null>(null);
  const [repository, setRepository] = useState<TaskRepository | null>(null);
  useEffect(
    () => () => {
      if (held.current) void held.current.then((repo) => repo.dispose?.());
    },
    [],
  );
  if (repository)
    return (
      <OpenedCollection
        actions={fixtureActions}
        repository={repository}
        discardPendingRecovery={preservePending}
      />
    );
  return (
    <main className="opening-screen">
      <h1>Open TaskNotes</h1>
      <p>Local SDK protocol fixture; not native authorization or readiness.</p>
      <button
        onClick={() => {
          held.current ??= (
            window.__TASKNOTES_OPEN_DEVICE__ ??
            smokeDevice(window.__TASKNOTES_NEXT_SMOKE__!).open
          )(window);
          void held.current.then(setRepository);
        }}
      >
        Open synced fixture collection
      </button>
    </main>
  );
}
export function NextEntrySmokeFixture() {
  if (
    import.meta.env.MODE !== "e2e" ||
    !["127.0.0.1", "localhost", "[::1]"].includes(location.hostname) ||
    !window.__TASKNOTES_NEXT_SMOKE__
  )
    throw Error("Smoke fixtures require the explicit local e2e build.");
  return <FixtureInstallation />;
}
