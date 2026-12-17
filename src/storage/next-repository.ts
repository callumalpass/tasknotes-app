import { editTaskNotesType } from "../domain/tasknotes-contract";
import { materializeDefaultViewOrder } from "../domain/view-document";
import type {
  CalendarTaskEdit,
  OccurrenceOverrides,
} from "../domain/calendar-edit";
import { Capacitor } from "@capacitor/core";
import {
  MdbaseError,
  isMdbaseError,
  toValue,
  resolveRecordLinks,
  type MdbaseClient,
  type MdbasePeopleClient,
  type ChangesWatch,
  type PlainValue,
  type BacklinksResult,
  type Receipt,
  type RecordView,
  type Write,
  type UpdateInput as NativeUpdateInput,
  type wire,
  describeHold,
  syncStatusText,
  type Hold,
  type SyncStatus,
  type WriteLedgerEntry,
  type TimersApi,
} from "@mdbase-dev/sdk";
import { desiredTaskTimers } from "../domain/reminder-timers";
import {
  parseFrontmatter,
  serializeMarkdownDocument,
} from "@tasknotes/model/frontmatter";
import {
  patchTaskNotesMdbaseTypeSettings,
  reconcileTaskNotesMdbaseTypeVocabulary,
  taskNotesVocabularyInUse,
} from "@tasknotes/model/mdbase";
import {
  TaskDeletionNotStartedError,
  TaskRevisionChangedError,
} from "../application/ports/task-repository";
import type {
  TaskRepository,
  TaskCreateIntent,
  RecordWriteRejection,
  RecordWriteTarget,
  RecordWriteStatus,
  RepositoryChange,
  RepositoryConnectionStatus,
  HeldEdit,
  HeldEditResolution,
  RefusedCollectionWrite,
  RefreshResult,
} from "../application/ports/task-repository";
import type {
  CreateTaskInput,
  UpdateTaskInput,
  Task,
  TaskSummary,
  TaskListQuery,
  TaskTimeEntry,
  MaterializeOccurrenceResult,
} from "../domain/task";
import { summarizeTask, todayString } from "../domain/task";
import { taskPathCandidates } from "../domain/task-path-policy";
import {
  DuplicatePortableTaskIdentityError,
  duplicatePortableTaskIdentity,
  type TaskNotesTaskModel,
} from "../domain/tasknotes-model";
import {
  splitTaskModelSettingsPatch,
  taskNotesSettingsChanges,
  type TaskModelSettingsPatch,
} from "../domain/task-configuration";
import type {
  FieldCompletionRequest,
  CollectionRecord,
} from "../domain/completion";
import type {
  TaskViewDocument,
  TaskView,
  TaskViewExecution,
  TaskViewSourceDocument,
  CreateTaskViewSourceInput,
  UpdateTaskViewSourceInput,
} from "../domain/view";
import { taskViewKey } from "../domain/view";
import type {
  AppBasesDescriptor,
  AppBasesWindow,
} from "@mdbase-dev/sdk/app-host";
import { runtimeTimezone } from "../domain/runtime-timezone";
import {
  iterateNativeDiscovery,
  nativeViewSelection,
  unreadableViewSources,
  type UnreadableViewSource,
} from "./next-bases-discovery";
import {
  projectedNativeRows,
  readNativeRows,
  type NativeRowRecord,
} from "./next-bases-rows";
import { nativeCellValue } from "./next-bases-values";
import { nativeRowValues } from "./next-bases-row-values";
import { nativePresentation } from "./next-bases-presentation";
import { normalizeViewExecution } from "./views";
import {
  SCRATCHPAD_TYPE,
  scratchpadPage,
  type ScratchpadDocument,
  type ScratchpadPageRequest,
  type SaveScratchpadInput,
  type StartNewScratchpadInput,
  type ReactivateScratchpadInput,
  type ScratchpadReference,
  type ArchiveScratchpadInput,
} from "../domain/scratchpad";
import {
  SCRATCH_IMAGE_TYPE,
  type CreateScratchImageInput,
  type ScratchImage,
} from "../domain/scratch-image";
import {
  scratchImageFromRecord,
  scratchImageFrontmatter,
} from "./scratch-images";
import {
  prepareScratchFeed,
  scratchpadFeedItem,
  type ScratchFeedPage,
  type ScratchFeedPageRequest,
} from "../domain/scratch-feed";
import {
  activeScratchpads,
  assertScratchpadRebase,
  assertScratchpadRevision,
  newScratchpadValues,
  scratchpadFromRecord,
  scratchpadFrontmatter,
} from "./scratchpads";
import { taskCompletion } from "../domain/task-completion";
import { runningTimers } from "../domain/running-timers";
import { taskSearchTokens } from "../domain/task-query";
import {
  findOccurrenceParent,
  occurrenceRecordId,
  rollingOccurrenceDates,
} from "../domain/task-occurrence";
import {
  newViewSourcePath,
  starterViewKind,
  viewSourceFormat,
  viewSourceRecord,
} from "../domain/default-view-source";
import { normalizePresentationType } from "../domain/view-renderer";
import { TASKNOTES_REQUEST_BUDGETS } from "../cloud/request-budgets";
import { NextMutations, RejectedNextMutation } from "./next-mutations";
import {
  nextTaskCatalog,
  nextTaskProviders,
  type NextTaskProvider,
} from "./next-task-catalog";
import {
  nativeTaskNotesSettingsStore,
  type TaskNotesSettingsStore,
} from "./next-app-settings";
import { appSettingsAccess, saveAppSettings } from "./task-app-settings";
import { nextTaskDocument, nextTaskSummary } from "./next-task-records";
import { peopleView } from "./mdbase-people";
import { classifyChangeBatch } from "./collection-changes";
import { ConnectedTaskIndex } from "./connected-task-index";
import { BoundedCache, viewExecutionBytes } from "./bounded-cache";
import { NextCollectionFileStore } from "./next-files";
import {
  CollectionChangeWindow,
  waitForChangeWindow,
} from "./collection-change-window";
import {
  connectedTaskRelationships,
  connectedTaskStats,
} from "./connected-task-cache";
import {
  completeTaskValues,
  completeRecords,
  completionLimit,
  usedValuesFirst,
} from "./completions";

/** A note's save input for its stored state. */
function stored(note: ScratchpadDocument): SaveScratchpadInput {
  return {
    id: note.id,
    path: note.path,
    revision: note.revision,
    baseBody: note.body,
    body: note.body,
  };
}

function createRecordOp(
  id: string,
  type: string,
  record: { path: string; frontmatter: Record<string, unknown>; body: string },
): wire.Op {
  return {
    kind: "create",
    id,
    type,
    path: record.path,
    frontmatter: new Map(
      Object.entries(record.frontmatter).map(([field, value]) => [
        field,
        toValue(value as PlainValue),
      ]),
    ),
    body: record.body,
  };
}

function taskChanges(
  record: RecordView,
  current: Task,
  next: Task,
): NativeUpdateInput {
  const patch: Record<string, PlainValue> = {};
  const unset: string[] = [];
  for (const field of new Set([
    ...Object.keys(current.frontmatter),
    ...Object.keys(next.frontmatter),
  ])) {
    if (
      JSON.stringify(current.frontmatter[field]) ===
      JSON.stringify(next.frontmatter[field])
    )
      continue;
    if (next.frontmatter[field] === undefined) unset.push(field);
    else patch[field] = next.frontmatter[field] as PlainValue;
  }
  return {
    patch,
    unset,
    ...(next.body !== current.body ? { body: next.body } : {}),
    ifRevision: record.revision,
  };
}

interface ArchiveIntent {
  taskId: string;
  archived: boolean;
  recordId: string;
}

interface CachedTask {
  task: TaskSummary;
  recordId: string;
  model: TaskNotesTaskModel;
  typeName: string;
}

export function nativeUnsupported(message: string): MdbaseError {
  return new MdbaseError({
    code: "invalid_request",
    recovery: "fix_request",
    reason: "unsupported",
    message,
  });
}

/** Direct native SDK implementation of the application port.
 * Unsupported native metadata is explicit, never reconstructed in the app.
 */
/** Must match the `task.reminder` criterion in scripts/tasknotes-manifest.mjs. */
export const REMINDER_TIMER_CRITERION = "task.reminder";
export const REMINDER_TIMER_NAMESPACE = "task-reminders";
/** Connect's per-reconcile limit; the earliest reminders are kept. */
const MAX_REMINDER_TIMERS = 10_000;
const REMINDER_TIMER_RESEND_MS = 10 * 60_000;
export type ReminderTimers = Pick<TimersApi, "reconcile">;

const MAX_PENDING_TASK_CHANGES = 500;
const TASK_READ_CONCURRENCY = 8;
const TASK_INDEX_PAGE_SIZE = 1000;

export class NextTaskRepository implements TaskRepository {
  readonly files: NextCollectionFileStore;
  readonly defaultViewSourceCreation = "explicit-only" as const;
  private scope = new AbortController();
  private disposed = false;
  private providers: NextTaskProvider[] = [];
  private models = new Map<string, TaskNotesTaskModel>();
  private initialization: {
    pending: Promise<number>;
    signal: AbortSignal;
  } | null = null;
  private indexLoading: Promise<void> | null = null;
  private indexReady = false;
  private readonly pendingTaskChanges = new Map<string, wire.Change["kind"]>();
  private readonly recordEpochs = new Map<string, number>();
  private epoch = 0;
  private indexEpoch = 0;
  private recordsRead = 0;
  private modelGeneration = 0;
  private viewGeneration = 0;
  private catalogReady = false;
  private catalogSignature = "";
  private viewTypes = new Set<string>();
  private definitionPaths = new Set<string>();
  private resumeCursor?: string;
  private hasLoadedIndex = false;
  /** Two task files claim one portable id. Every publishing path refuses it
   * until a full index scan finds the collection unique again (#630). */
  private identityConflict: DuplicatePortableTaskIdentityError | null = null;
  private readonly cache = new ConnectedTaskIndex<CachedTask>();
  private readonly mutations: NextMutations;
  private readonly acceptedCreates = new WeakMap<TaskCreateIntent, Task>();
  private readonly listeners = new Set<(change?: RepositoryChange) => void>();
  private readonly stopLink: () => void;
  private status: RepositoryConnectionStatus = { state: "connecting" };
  private sync: SyncStatus | undefined;
  private heldEdits: HeldEdit[] = [];
  private archiveTail: Promise<unknown> = Promise.resolve();
  private readonly archiveWrites = new Map<string, ArchiveIntent>();
  private readonly stopStatus: () => void;
  private readonly stopLedger: () => void;
  private readonly stopHolds: () => void;
  private viewCatalog: TaskViewDocument[] = [];
  private readonly viewExecutions = new BoundedCache<{
    signature: string;
    execution: TaskViewExecution | null;
  }>(16, 8 * 1024 * 1024, (slot, budget) => {
    const signatureBytes = 2 * slot.signature.length;
    return (
      signatureBytes +
      (slot.execution
        ? viewExecutionBytes(slot.execution, budget - signatureBytes)
        : 0)
    );
  });
  private readonly inboxCounts = new Map<
    string,
    { documentId: string; revision: string; count: number }
  >();
  private nativeViews = new Map<string, AppBasesDescriptor>();
  /** The one native discovery pass in flight, shared by every caller. */
  private discovery: {
    pending: Promise<TaskViewDocument[]>;
    signal: AbortSignal;
  } | null = null;
  private readonly sourceRecords = new Map<string, string>();
  /** Records whose current read carries a hold or an unresolved conflict. */
  private readonly conflictedRecords = new Set<string>();
  private readonly knownTaskRecords = new Map<string, string>();
  private readonly boundTaskRecords = new Set<string>();
  private readonly scratchRecords = new Map<string, string>();

  private bindTaskRecord(taskId: string, recordId: string) {
    const previous = this.knownTaskRecords.get(taskId);
    if (
      previous !== recordId &&
      (!previous || this.client.ledger.stateOf(previous) === "saved")
    ) {
      this.knownTaskRecords.set(taskId, recordId);
      this.boundTaskRecords.add(recordId);
      if (previous && ![...this.knownTaskRecords.values()].includes(previous))
        this.boundTaskRecords.delete(previous);
    }
  }

  private writeRecordId(target: RecordWriteTarget): string | undefined {
    if (target.kind === "task") {
      const bound = this.knownTaskRecords.get(target.id);
      if (bound && this.client.ledger.stateOf(bound) !== "saved") return bound;
      return this.cache.get(target.id)?.recordId ?? bound;
    }
    return target.kind === "source"
      ? this.sourceRecords.get(target.path)
      : this.scratchRecords.get(`${target.kind}:${target.id}`);
  }
  /** The SDK ledger's newest refused write to a record. */
  private refusedWrite(recordId: string) {
    let newest: WriteLedgerEntry | undefined;
    for (const entry of this.client.ledger.getSnapshot().rejected)
      if (
        entry.records.includes(recordId) &&
        (!newest || entry.createdAt >= newest.createdAt)
      )
        newest = entry;
    return newest;
  }
  autoArchiveRefused(taskId: string): boolean {
    return this.client.ledger.getSnapshot().rejected.some((entry) => {
      const intent = this.archiveWrites.get(entry.mutationId);
      return (
        intent?.taskId === taskId &&
        intent.archived &&
        entry.problem?.code === "invalid_request"
      );
    });
  }
  writeRejection(target: RecordWriteTarget): RecordWriteRejection | undefined {
    const id = this.writeRecordId(target);
    const problem = id ? this.refusedWrite(id)?.problem : undefined;
    if (!problem || problem.code === "outcome_unknown") return undefined;
    return {
      changedElsewhere:
        problem.code === "conflict" && problem.reason === "revision",
      message: problem.message ?? "mdbase refused the change.",
    };
  }
  dismissWriteRejection(target: RecordWriteTarget): void {
    const id = this.writeRecordId(target);
    if (!id) return;
    const ledger = this.client.ledger;
    for (const entry of ledger.getSnapshot().rejected)
      if (entry.records.includes(id))
        void ledger.acknowledge(entry.mutationId).catch(() => {});
  }
  writeState(target: RecordWriteTarget): RecordWriteStatus | undefined {
    const id = this.writeRecordId(target);
    if (!id) return undefined;
    if (this.conflictedRecords.has(id)) return "conflicted";
    const refused = this.refusedWrite(id);
    if (refused)
      return refused.problem?.code === "outcome_unknown" ? "unknown" : "failed";
    return this.client.ledger.stateOf(id) === "saved" ? undefined : "pending";
  }
  /** The records an unconfirmed or refused write touches, once the SDK ledger
   * has restored the writes from before this session. */
  private async ledgerRecords(
    mutationId: string,
    signal: AbortSignal,
  ): Promise<readonly string[]> {
    const ledger = this.client.ledger;
    if (!ledger.getSnapshot().restored)
      await new Promise<void>((resolve) => {
        const done = () => {
          if (!ledger.getSnapshot().restored && !signal.aborted) return;
          stop();
          signal.removeEventListener("abort", done);
          resolve();
        };
        const stop = ledger.subscribe(done);
        signal.addEventListener("abort", done, { once: true });
        done();
      });
    signal.throwIfAborted();
    const { pending, rejected } = ledger.getSnapshot();
    return (
      [...pending, ...rejected].find((entry) => entry.mutationId === mutationId)
        ?.records ?? []
    );
  }
  private rememberWriteState(record: RecordView): void {
    if (record.state.hold || record.state.unresolved)
      this.conflictedRecords.add(record.id);
    else this.conflictedRecords.delete(record.id);
  }
  private scratchFeedSnapshot?: ReturnType<typeof prepareScratchFeed>;
  private readonly bodySearchCache = new BoundedCache<{
    asOf: number;
    paths: Set<string>;
  }>(16, 2 * 1024 * 1024, ({ paths }, budget) => {
    let bytes = 64;
    for (const path of paths) {
      bytes += 48 + path.length * 2;
      if (bytes > budget) break;
    }
    return bytes;
  });
  private dataRevision = 0;
  private lastDataDay = todayString();
  private timezone?: string;
  private lastViewMinute = Math.floor(Date.now() / 60_000);
  private readonly changeWindow = new CollectionChangeWindow(() => {
    if (this.disposed || this.scope.signal.aborted) return;
    this.notify("data");
    if (!this.listeners.size) return;
    const owner = this.scope.signal;
    // Some mounted consumers (including Today counts) only observe metadata.
    // Maintain their loaded index even if no screen requests a task list.
    if (
      (this.hasLoadedIndex || this.identityConflict) &&
      (this.pendingTaskChanges.size || !this.indexReady)
    ) {
      void this.ensureIndex().catch((reason) =>
        this.noteOperationFailure(reason, owner),
      );
    } else if (!this.initialization) {
      // Settings can be open without any screen reading the task index.
      void this.ensureModel().catch((reason) =>
        this.noteOperationFailure(reason, owner),
      );
    }
  });
  private changesWatch: ChangesWatch | null = null;
  /** The TaskNotes settings record, saved at the path it was read from. */
  private readonly settings: TaskNotesSettingsStore;
  /** Whether the collection defines the tasknotes-settings type. */
  private settingsType = false;
  private readonly clientOwnership: "owned" | "borrowed";
  private readonly peopleClient?: Pick<MdbasePeopleClient, "directory">;
  private readonly reminderTimers?: () => ReminderTimers | undefined;
  /** The last set Connect accepted, so an unchanged set is not resent. */
  private lastReminderTimers?: {
    timers: ReminderTimers;
    snapshot: string;
    at: number;
  };
  private reminderReconciliation?: {
    scope: AbortController;
    requested: number;
    promise: Promise<void>;
  };

  constructor(
    private readonly client: MdbaseClient,
    private readonly displayName: string,
    private readonly authority: string | { directServer: string },
    options: {
      /** Host-owned clients survive this adapter's disposal; default remains owned. */
      clientOwnership?: "owned" | "borrowed";
      peopleClient?: Pick<MdbasePeopleClient, "directory">;
      /** The connection's timer access, absent until notification access is approved. */
      timers?: () => ReminderTimers | undefined;
    } = {},
  ) {
    this.clientOwnership = options.clientOwnership ?? "owned";
    this.peopleClient = options.peopleClient;
    this.reminderTimers = options.timers;
    this.files = new NextCollectionFileStore(
      client.files,
      () => this.scope.signal,
    );
    this.mutations = new NextMutations(
      client,
      (ids, signal) => this.readCurrentWrites(ids, signal),
      undefined,
      () => this.scope.signal,
    );
    this.settings = nativeTaskNotesSettingsStore(
      client,
      this.mutations,
      () => this.scope.signal,
    );
    this.stopLedger = client.ledger.subscribe(() => {
      if (this.archiveWrites.size) {
        const { pending, rejected } = client.ledger.getSnapshot();
        const unresolved = new Set(
          [...pending, ...rejected].map((entry) => entry.mutationId),
        );
        for (const id of this.archiveWrites.keys()) {
          if (!unresolved.has(id)) this.archiveWrites.delete(id);
        }
      }
      if (!this.disposed && !this.scope.signal.aborted) this.emit("status");
    });
    let syncConnection = client.status?.connection;
    this.stopStatus = client.onStatus((status: SyncStatus) => {
      if (this.disposed) return;
      const restored =
        syncConnection !== undefined &&
        syncConnection !== "online" &&
        status.connection === "online";
      syncConnection = status.connection;
      this.sync = status;
      // A local replica's change watch stays active while its upstream is
      // offline. Native sync recovery must reopen failed READ models too.
      if (
        restored &&
        !this.scope.signal.aborted &&
        this.changesWatch?.state === "active"
      )
        this.invalidateRemoteData();
      this.emit("status");
    });
    this.stopHolds = client.onHolds((holds: Hold[]) => {
      if (this.disposed) return;
      this.heldEdits = holds.map((hold) => heldEditFromHold(hold));
      this.emit("status");
    });
    this.stopLink = client.onLink((state, reason) => {
      if (this.disposed || this.scope.signal.aborted) return;
      if (
        state === "open" &&
        this.changesWatch &&
        this.changesWatch.state !== "active"
      )
        return;
      this.status =
        state === "open"
          ? { state: "connected", lastReachedAt: new Date().toISOString() }
          : {
              state: "unavailable",
              message:
                reason?.message ??
                (typeof this.authority === "string"
                  ? "Mdbase is not reachable."
                  : "Server unavailable."),
            };
      this.emit("status");
    });
  }

  private async readCurrentWrites(
    ids: readonly string[],
    signal: AbortSignal,
    bindings?: ReadonlyMap<string, string>,
  ) {
    const unread = new Set(ids);
    for (const id of unread) {
      const epoch = this.recordEpoch(id);
      try {
        signal.throwIfAborted();
        const record = await this.client.find(id, {
          include: { body: true, document: true, effective: true },
          signal,
        });
        signal.throwIfAborted();
        if (epoch !== this.recordEpoch(id)) {
          this.queueWriteRereads([id]);
          unread.delete(id);
          continue;
        }
        if (!record) {
          this.conflictedRecords.delete(id);
          const previous = this.cache.taskIdForRecord(id);
          if (previous) this.cache.delete(previous);
          this.taskWriteCommitted(id, "remove");
          unread.delete(id);
          continue;
        }
        if (record.id !== id)
          throw new Error("The restored native record changed identity.");
        this.rememberWriteState(record);
        if (
          bindings?.has(id) ||
          record.types.some((type) => this.models.has(type))
        ) {
          // The record's current binding, as before #515: a create's caller
          // knows only its record ID, and a rename can change a path-derived
          // portable ID (#518).
          this.remember(record, epoch, this.cache.taskIdForRecord(id));
          this.taskWriteCommitted(id, "put");
        } else if (record.types.includes(SCRATCHPAD_TYPE))
          this.scratchpad(record);
        else if (record.types.includes(SCRATCH_IMAGE_TYPE))
          this.scratchImage(record);
        else if (viewSourceFormat(record.path) === "obsidian.base") {
          const expected = [...this.sourceRecords].find(
            ([, nativeId]) => nativeId === id,
          )?.[0];
          if (expected && record.path !== expected)
            throw new Error(
              "The original view source changed path during current-layer READ.",
            );
          this.sourceDocument(record, record.path);
        }
        unread.delete(id);
      } catch (reason) {
        this.queueWriteRereads(unread);
        throw reason;
      }
    }
    this.emit("data");
  }

  private queueWriteRereads(ids: Iterable<string>) {
    if (this.disposed) return;
    for (const id of ids) this.enqueueTaskChange(id, "put");
    if (!this.scope.signal.aborted) this.changeWindow.changed();
  }

  private acknowledgeTasks(
    receipt: Receipt,
    signal: AbortSignal,
    targets: Iterable<readonly [string, string]>,
  ) {
    const bindings = new Map(targets);
    return this.readCurrentWrites(
      [
        ...bindings.keys(),
        ...(receipt.records ?? []).map((record) => record.id),
      ],
      signal,
      bindings,
    );
  }

  private signal(extra?: AbortSignal): AbortSignal {
    return this.requestSignal(this.lifetimeSignal(extra));
  }
  /** The owner's lifetime without a deadline, for a READ whose request count
   * grows with the collection. View discovery reads every record, one relayed
   * round trip per page, so one foreground deadline over the whole pass would
   * refuse every attempt once a vault is large enough (#436). Such a READ
   * bounds each request with `requestSignal` instead. */
  private lifetimeSignal(extra?: AbortSignal): AbortSignal {
    if (this.disposed)
      throw new Error("The native collection instance has been disposed.");
    return AbortSignal.any([this.scope.signal, ...(extra ? [extra] : [])]);
  }
  /** One request's foreground deadline under a longer-lived owner. */
  private requestSignal(signal: AbortSignal): AbortSignal {
    return AbortSignal.any([
      signal,
      AbortSignal.timeout(TASKNOTES_REQUEST_BUDGETS.foregroundMs),
    ]);
  }
  /** Every page of a query, as `client.pages`, but each page is one request
   * with its own foreground deadline under `signal`. A body search takes
   * one relayed round trip per page on a Private collection, so
   * its length grows with the collection (#512, as #436 for discovery). */
  private async *pagesWithinBudget(
    query: Parameters<MdbaseClient["query"]>[0],
    include: NonNullable<Parameters<MdbaseClient["query"]>[1]>["include"],
    signal: AbortSignal,
  ) {
    let cursor: string | undefined;
    for (;;) {
      signal.throwIfAborted();
      const page = await this.client.query(
        cursor === undefined ? query : { ...query, cursor },
        {
          ...(include ? { include } : {}),
          signal: this.requestSignal(signal),
        },
      );
      signal.throwIfAborted();
      if (page.hasMore && !page.cursor)
        throw nativeUnsupported(
          "The replica asked for offset paging instead of a cursor.",
        );
      yield page;
      if (!page.cursor) return;
      cursor = page.cursor;
    }
  }

  private assertCurrentData(revision: number) {
    if (revision !== this.dataRevision) throw collectionChanged();
  }

  private retireModel() {
    this.modelGeneration++;
    this.initialization = null;
  }

  private retireViews() {
    this.viewGeneration++;
    this.catalogReady = false;
    this.viewCatalog = [];
    this.nativeViews.clear();
  }

  /** The current portable-identity conflict, or null; never starts a read. */
  portableIdentityConflict(): DuplicatePortableTaskIdentityError | null {
    return this.identityConflict;
  }

  /** Records a conflict for every later read and tells listeners. Paths other
   * than the full scan ask it to confirm, so a raced read cannot stick. */
  private refuseDuplicateIdentity(
    conflict: DuplicatePortableTaskIdentityError,
    verify = true,
  ) {
    const changed = this.identityConflict?.message !== conflict.message;
    this.identityConflict = conflict;
    this.retireIndex();
    if (changed) this.notify("status");
    if (verify && !this.disposed) {
      const owner = this.scope.signal;
      void this.ensureIndex().catch((reason) =>
        this.noteOperationFailure(reason, owner),
      );
    }
    return conflict;
  }

  private retireIndex() {
    // A new scan covers all earlier changes. Fence outstanding direct reads as
    // well as the previous worker before forgetting the per-record evidence.
    this.indexEpoch = ++this.epoch;
    this.recordEpochs.clear();
    this.pendingTaskChanges.clear();
    this.indexReady = false;
    this.indexLoading = null;
  }

  private invalidateRemoteData() {
    this.retireModel();
    this.retireIndex();
    this.retireViews();
    this.emit("data");
  }

  private recordEpoch(id: string) {
    return this.recordEpochs.get(id) ?? this.indexEpoch;
  }

  private compactRecordEpochs() {
    if (
      this.indexReady &&
      !this.indexLoading &&
      this.recordEpochs.size > MAX_PENDING_TASK_CHANGES
    ) {
      this.indexEpoch = ++this.epoch;
      this.recordEpochs.clear();
    }
  }

  private taskWriteCommitted(id: string, kind: wire.Change["kind"]) {
    this.recordEpochs.set(id, ++this.epoch);
    // A delayed feed echo may still describe an earlier removal. A pass that
    // overlapped this write must reconcile the accepted current layer.
    if (this.pendingTaskChanges.has(id)) this.pendingTaskChanges.set(id, kind);
    this.compactRecordEpochs();
  }

  private enqueueTaskChange(id: string, kind: wire.Change["kind"]) {
    this.recordEpochs.set(id, ++this.epoch);
    this.pendingTaskChanges.set(id, kind);
    if (this.pendingTaskChanges.size > MAX_PENDING_TASK_CHANGES)
      this.retireIndex();
  }

  private collectionChanged(batch: wire.ChangesResult) {
    const change = classifyChangeBatch(batch, {
      settingsId: this.settings.getSnapshot().recordId,
      definitionPaths: this.definitionPaths,
      isTaskType: (name) => this.models.has(name),
      isKnownTask: (id) =>
        this.cache.taskIdForRecord(id) !== undefined ||
        this.boundTaskRecords.has(id) ||
        this.pendingTaskChanges.has(id),
      scanning: !this.indexReady && !!this.indexLoading,
      discovering: !!this.discovery,
      viewTypes: this.viewTypes,
      viewSources: new Set(this.sourceRecords.values()),
    });
    if (change.reset || change.model) this.retireModel();
    if (change.reset || change.views || change.model) this.retireViews();
    if (change.reset) this.retireIndex();
    else
      for (const [id, kind] of change.tasks) this.enqueueTaskChange(id, kind);
    if (
      change.reset ||
      change.model ||
      change.views ||
      change.data ||
      change.tasks.size
    ) {
      this.invalidateDataGeneration();
      this.changeWindow.changed();
    }
  }

  private async observeChanges(signal: AbortSignal): Promise<void> {
    if (!this.changesWatch) {
      const scope = this.scope;
      const current = () =>
        !this.disposed &&
        !scope.signal.aborted &&
        scope === this.scope &&
        this.changesWatch === watch;
      const watch = this.client.watchChanges(
        (batch) => {
          if (current()) this.collectionChanged(batch);
        },
        { cursor: this.resumeCursor },
      );
      this.changesWatch = watch;
      watch.subscribe((state, error) => {
        if (!current()) return;
        if (state === "active") {
          this.resumeCursor = undefined;
          this.status = {
            state: "connected",
            lastReachedAt: new Date().toISOString(),
          };
          // An authenticated watch becoming active establishes a new READ cut,
          // even if upstream restoration arrived before watch activation.
          this.retireModel();
          this.emit("data");
          this.emit("status");
        }
        if (state === "stale" || state === "failed" || state === "closed") {
          this.status = {
            state: "unavailable",
            message:
              error?.message ??
              (typeof this.authority === "string"
                ? "Mdbase is not reachable."
                : "Server unavailable."),
          };
          if (state === "stale") this.emit("data");
          else this.invalidateRemoteData();
          this.emit("status");
        }
      });
    }
    const watch = this.changesWatch;
    signal.throwIfAborted();
    let aborted!: () => void;
    const cancellation = new Promise<never>((_, reject) => {
      aborted = () => reject(signal.reason);
      signal.addEventListener("abort", aborted, { once: true });
    });
    try {
      if (watch.state !== "active")
        await Promise.race([watch.ready, cancellation]);
      signal.throwIfAborted();
      if (watch.state !== "active")
        throw (
          watch.error ??
          new MdbaseError({
            code: "unavailable",
            recovery: "retry",
            message: "The collection change subscription is not active.",
          })
        );
    } finally {
      signal.removeEventListener("abort", aborted);
    }
  }

  async initialize(options: { deferTaskIndex?: boolean } = {}): Promise<void> {
    // Reopening over a known conflict must prove it resolved before any view.
    if (!options.deferTaskIndex || this.identityConflict)
      return this.ensureIndex();
    const signal = this.signal();
    await this.readCurrentGeneration(signal, "modelGeneration", () =>
      this.initializeModel(signal),
    );
  }

  /** Catch-up may retire several READ cuts. Wait for quiet and reread using
   * the original owner/deadline, not an arbitrary one-retry limit. Every cut
   * must still pass its generation/native fences; mutations are never retried. */
  private async readCurrentGeneration<Result>(
    signal: AbortSignal,
    fence: "modelGeneration" | "viewGeneration" | "dataRevision",
    read: () => Promise<Result>,
    pacing: "quiet" | "notification" | "on-conflict" = "quiet",
  ): Promise<Result> {
    // A lifetime-owned READ has no overall deadline, so refusals that no
    // local change explains are bounded here as they were by the deadline.
    let unexplainedSince: number | null = null;
    // Exact reads keep every generation and record check. Only a retired read
    // needs to wait for coalescing before trying again.
    let coalesce = pacing !== "on-conflict";
    for (;;) {
      signal.throwIfAborted();
      if (coalesce && this.changeWindow.unsettled)
        await this.changeWindow.quiet(signal, pacing !== "notification");
      const generation = this[fence];
      try {
        const result = await read();
        signal.throwIfAborted();
        return result;
      } catch (reason) {
        signal.throwIfAborted();
        if (
          !(reason instanceof MdbaseError) ||
          reason.code !== "conflict" ||
          // The replica also retires a discovery cursor when the collection
          // moves under it. Connected computers throw this; the local runtime
          // returns it as a refusal, and both arrive here as an MdbaseError.
          (reason.reason !== "collection_changed" &&
            reason.reason !== "view_discovery_stale")
        )
          throw reason;
        coalesce = true;
        // A currentness refusal is a retired READ, not a failed collection.
        // When a local change event retired it, the new generation already
        // exists: reread at once (a coalesced native change still waits for
        // its quiet window above). Pace only a refusal no local event explains.
        if (this[fence] !== generation) unexplainedSince = null;
        else {
          unexplainedSince ??= performance.now();
          if (
            performance.now() - unexplainedSince >=
            TASKNOTES_REQUEST_BUDGETS.foregroundMs
          )
            throw reason;
          await waitForChangeWindow(250, signal);
        }
      }
    }
  }

  private async initializeModel(signal: AbortSignal): Promise<number> {
    signal.throwIfAborted();
    await this.observeChanges(signal);
    for (;;) {
      signal.throwIfAborted();
      if (!this.initialization) {
        const loading: Promise<number> = Promise.resolve()
          .then(async () => {
            // The record is read first: its fields win over the type binding's.
            const settings = await this.settings.reload(signal);
            signal.throwIfAborted();
            const {
              providers,
              settingsType,
              signature,
              viewTypes,
              definitionPaths,
            } = await nextTaskCatalog(this.client, signal, {
              settings: settings.frontmatter,
            });
            signal.throwIfAborted();
            if (this.initialization?.pending !== loading)
              throw collectionChanged();
            const before = this.modelSignature();
            const viewTypesChanged =
              viewTypes.size !== this.viewTypes.size ||
              [...viewTypes].some((type) => !this.viewTypes.has(type));
            this.catalogSignature = signature;
            this.viewTypes = viewTypes;
            this.definitionPaths = definitionPaths;
            this.settingsType = settingsType;
            this.timezone = providers[0]?.model.config.timezone;
            this.providers = providers;
            this.models = new Map(providers.map((p) => [p.typeName, p.model]));
            const modelChanged = this.modelSignature() !== before;
            if (modelChanged) {
              this.modelGeneration++;
              this.retireIndex();
            }
            if (modelChanged || viewTypesChanged) {
              this.retireViews();
              this.invalidateDataGeneration();
            }
            this.reached(false);
            if (modelChanged) this.notify("configuration");
            return this.modelGeneration;
          })
          .catch((reason) => {
            if (this.initialization?.pending === loading)
              this.initialization = null;
            this.noteOperationFailure(reason, signal);
            throw reason;
          });
        this.initialization = { pending: loading, signal };
      }
      const read = this.initialization;
      try {
        const generation = await read.pending;
        signal.throwIfAborted();
        return generation;
      } catch (reason) {
        signal.throwIfAborted();
        // A shared model READ belongs to its initiating caller. Retiring that
        // caller must not transfer its RPC cancellation to other current reads.
        // Only an actually aborted foreign owner permits another READ, under
        // this caller's original lifecycle/deadline. Native refusals, channel
        // loss and mutations are not retried or hidden here.
        if (
          !read.signal.aborted ||
          (reason !== read.signal.reason &&
            (!(reason instanceof MdbaseError) || reason.code !== "cancelled"))
        )
          throw reason;
        if (this.initialization === read) this.initialization = null;
      }
    }
  }

  /** The task index reads every task, a page at a time. The pass is owned by
   * the repository lifetime and each page keeps its own foreground deadline:
   * on a relayed collection one deadline over the whole pass refused every
   * caller once the collection was large enough or the link slow (#512). */
  private async ensureIndex(
    pacing: "notification" | "on-conflict" = "notification",
  ): Promise<void> {
    const signal = this.lifetimeSignal();
    await this.readCurrentGeneration(
      signal,
      "modelGeneration",
      () => this.loadIndex(signal),
      pacing,
    );
  }

  /** The task model alone: a fixed number of requests, one deadline. */
  private async ensureModel(): Promise<void> {
    const signal = this.lifetimeSignal();
    await this.readCurrentGeneration(
      signal,
      "modelGeneration",
      () => this.initializeModel(this.requestSignal(signal)),
      "on-conflict",
    );
  }

  private readonly guardTaskModel = async (signal: AbortSignal) => {
    const generation = await this.readCurrentGeneration(
      signal,
      "modelGeneration",
      () => this.initializeModel(signal),
      "on-conflict",
    );
    return () => {
      if (this.modelGeneration !== generation) throw collectionChanged();
    };
  };

  private async loadIndex(signal: AbortSignal): Promise<void> {
    await this.initializeModel(this.requestSignal(signal));
    signal.throwIfAborted();
    let model = this.initialization;
    let deltaPasses = 0;
    while (
      !this.indexReady ||
      (this.pendingTaskChanges.size && deltaPasses < 2)
    ) {
      if (this.indexReady) deltaPasses++;
      if (!this.indexLoading) {
        const generation = this.indexEpoch;
        // Install the shared worker before its first request can deliver a push.
        const loading = Promise.resolve()
          .then(() =>
            this.indexReady
              ? this.applyTaskChanges(signal, generation)
              : this.scanIndex(signal, generation),
          )
          .finally(() => {
            if (this.indexLoading === loading) {
              this.indexLoading = null;
              this.compactRecordEpochs();
            }
          });
        this.indexLoading = loading;
      }
      await this.indexLoading;
      signal.throwIfAborted();
      if (!this.initialization || this.initialization !== model) {
        await this.initializeModel(this.requestSignal(signal));
        model = this.initialization;
      }
    }
  }

  /** A fresh path-ordered query per page. The replica invalidates its native
   * continuation on any edit. The change feed covers moves across this frontier. */
  private async *taskIndexPages(signal: AbortSignal) {
    const types = [...this.models.keys()];
    let after: string | undefined;
    let limit = TASK_INDEX_PAGE_SIZE;
    for (;;) {
      signal.throwIfAborted();
      const page = await this.client
        .query(
          {
            types,
            order_by: [{ field: "file.path", direction: "asc" }],
            ...(after === undefined
              ? {}
              : { where: `file.path > ${JSON.stringify(after)}` }),
            limit,
          },
          { include: { effective: true }, signal: this.requestSignal(signal) },
        )
        .catch((reason: unknown) => {
          signal.throwIfAborted();
          if (!isMdbaseError(reason, "too_large") || limit === 1) throw reason;
          // Retry the same path frontier and retain the smaller request size.
          limit = Math.floor(limit / 2);
          return null;
        });
      if (!page) continue;
      signal.throwIfAborted();
      if (!page.complete)
        throw nativeUnsupported(
          "The replica has not supplied a complete task index.",
        );
      yield page.records;
      // A replica byte budget can shorten a page that still has more rows.
      if (!(page.hasMore ?? page.records.length === limit)) return;
      const last = page.records.at(-1);
      if (!last || last.path === after)
        throw nativeUnsupported(
          "The task index page did not advance its path.",
        );
      after = last.path;
    }
  }

  private async scanIndex(signal: AbortSignal, generation: number) {
    signal.throwIfAborted();
    if (this.changesWatch?.state !== "active")
      await this.observeChanges(this.requestSignal(signal));
    if (generation !== this.indexEpoch) throw collectionChanged();
    const start = this.epoch;
    const writes = this.cache.trackWrites();
    const unchanged = (id: string) =>
      this.recordEpoch(id) <= start && !writes.records.has(id);
    try {
      const rows = new Map<string, { value: CachedTask; record: RecordView }>();
      for await (const records of this.taskIndexPages(signal)) {
        if (generation !== this.indexEpoch) throw collectionChanged();
        this.recordsRead += records.length;
        for (const record of records) {
          if (!unchanged(record.id)) continue;
          const value = this.decodeSummary(record);
          // A rename ahead of the frontier can return this native ID twice,
          // even with a different portable ID. Only its last read counts.
          if (value) rows.set(record.id, { value, record });
          else rows.delete(record.id);
        }
      }
      signal.throwIfAborted();
      if (generation !== this.indexEpoch) throw collectionChanged();
      writes.stop();

      // A later page's change event can retire an earlier apparent collision.
      // Check all surviving identities before publishing any of them.
      for (const recordId of rows.keys())
        if (!unchanged(recordId)) rows.delete(recordId);
      const conflict = duplicatePortableTaskIdentity(
        (function* () {
          for (const { value } of rows.values()) yield value.task;
        })(),
      );
      if (conflict) throw this.refuseDuplicateIdentity(conflict, false);
      for (const [id, existing] of this.cache)
        if (
          unchanged(existing.recordId) &&
          rows.get(existing.recordId)?.value.task.id !== id
        )
          this.cache.delete(id);

      const deferred: string[] = [];
      for (const [recordId, { value, record }] of rows) {
        const id = value.task.id;
        const owner = this.cache.get(id);
        if (owner && owner.recordId !== recordId) {
          // Its old owner changed during the scan and still holds this slot.
          // Let the delta worker reconcile the new owner after it.
          deferred.push(recordId);
          continue;
        }
        this.rememberWriteState(record);
        this.bindTaskRecord(id, recordId);
        this.cache.set(id, value);
      }
      for (const id of this.pendingTaskChanges.keys())
        if (unchanged(id)) this.pendingTaskChanges.delete(id);
      // Fence outstanding reads, including reads of records absent from the scan.
      this.recordEpochs.clear();
      this.indexEpoch = ++this.epoch;
      this.indexReady = true;
      this.hasLoadedIndex = true;
      this.identityConflict = null;
      for (const id of deferred) this.enqueueTaskChange(id, "put");
      this.notify("status");
      this.reached();
    } finally {
      writes.stop();
    }
  }

  private async applyTaskChanges(signal: AbortSignal, generation: number) {
    signal.throwIfAborted();
    if (generation !== this.indexEpoch) throw collectionChanged();
    const writes = this.cache.trackWrites();
    try {
      const candidates = Array.from(this.pendingTaskChanges, ([id, kind]) => ({
        id,
        kind,
        epoch: this.recordEpoch(id),
      }));
      const results = [];
      let failure: PromiseRejectedResult | undefined;
      for (
        let offset = 0;
        offset < candidates.length;
        offset += TASK_READ_CONCURRENCY
      ) {
        const reads = await Promise.allSettled(
          candidates
            .slice(offset, offset + TASK_READ_CONCURRENCY)
            .map(async ({ id, kind, epoch }) => {
              const record =
                kind === "remove"
                  ? null
                  : await this.client.find(id, {
                      include: { effective: true },
                      signal: this.requestSignal(signal),
                    });
              if (record) this.recordsRead++;
              if (record && record.id !== id)
                throw new Error(
                  "The native task READ changed its original record identity.",
                );
              return {
                id,
                epoch,
                record,
                value: record && this.decodeSummary(record),
              };
            }),
        );
        signal.throwIfAborted();
        if (generation !== this.indexEpoch) throw collectionChanged();
        for (const read of reads) {
          if (read.status === "rejected") failure ??= read;
          else results.push(read.value);
        }
      }
      writes.stop();
      let committed = false;
      for (const { id, epoch, record, value } of results) {
        if (epoch !== this.recordEpoch(id) || writes.records.has(id)) continue;
        const previous = this.cache.taskIdForRecord(id);
        if (
          value &&
          this.cache.has(value.task.id) &&
          this.cache.get(value.task.id)!.recordId !== id
        ) {
          this.retireIndex();
          if (failure) throw failure.reason;
          return;
        }
        if (previous && previous !== value?.task.id)
          this.cache.delete(previous);
        if (record) this.rememberWriteState(record);
        else this.conflictedRecords.delete(id);
        if (value) {
          this.bindTaskRecord(value.task.id, id);
          this.cache.set(value.task.id, value);
        }
        this.pendingTaskChanges.delete(id);
        this.recordEpochs.set(id, ++this.epoch);
        committed = true;
      }
      if (committed) this.notify("data");
      if (failure) throw failure.reason;
    } finally {
      writes.stop();
    }
  }

  private decodeSummary(record: RecordView): CachedTask | null {
    const task = nextTaskSummary(record, this.models);
    if (!task) return null;
    const typeName = record.types.find((name) => this.models.has(name))!;
    return {
      task,
      recordId: record.id,
      typeName,
      model: this.models.get(typeName)!,
    };
  }

  private remember(
    record: RecordView,
    epoch: number,
    expectedId?: string,
  ): Task {
    const task = nextTaskDocument(record, this.models);
    if (!task)
      throw new Error(
        "The saved record no longer provides the TaskNotes task contract.",
      );
    if (expectedId !== undefined && task.id !== expectedId)
      throw new Error(
        "The original task changed portable identity during current-layer READ.",
      );
    if (this.recordEpoch(record.id) !== epoch) return task;
    this.rememberWriteState(record);
    const typeName = record.types.find((name) => this.models.has(name))!;
    const identity = this.cache.get(task.id);
    if (identity && identity.recordId !== record.id)
      throw new Error(
        "The portable task identity now belongs to a different native record. Refresh before continuing.",
      );
    const oldId = this.cache.taskIdForRecord(record.id);
    if (oldId && oldId !== task.id) this.cache.delete(oldId);
    const previous = this.cache.atPath(task.path);
    if (previous && previous.task.id !== task.id)
      this.cache.delete(previous.task.id);
    this.bindTaskRecord(task.id, record.id);
    this.cache.set(task.id, {
      task: summarizeTask(task),
      recordId: record.id,
      model: this.models.get(typeName)!,
      typeName,
    });
    this.reached();
    return task;
  }

  /** Reads a record this device just wrote. The write targeted this native
   * record; its portable identity may legitimately differ from the caller's
   * (a new task's portable ID is not its record ID, and a rename can change a
   * path-derived ID), so it is taken from what was saved (#518). */
  private async readSavedTask(id: string, signal: AbortSignal) {
    const epoch = this.recordEpoch(id);
    const record = await this.client.get(id, {
      include: { body: true, effective: true },
      signal,
    });
    signal.throwIfAborted();
    if (record.id !== id)
      throw new Error(
        "The native task READ changed its original record identity.",
      );
    const task = this.remember(record, epoch);
    if (epoch === this.recordEpoch(id)) this.taskWriteCommitted(id, "put");
    else this.queueWriteRereads([id]);
    return task;
  }

  private async resolveTaskRecordId(id: string, signal: AbortSignal) {
    await this.ensureIndex();
    signal.throwIfAborted();
    const indexed = this.cache.get(id)?.recordId;
    if (indexed) return indexed;
    const generation = this.modelGeneration;
    const literal = JSON.stringify(id);
    const page = await this.client.query(
      {
        types: [...this.models.keys()],
        where: `file.path == ${literal} || ("id" in record && record.id == ${literal})`,
        limit: 3,
      },
      { include: { effective: true }, signal: this.requestSignal(signal) },
    );
    signal.throwIfAborted();
    if (generation !== this.modelGeneration || !page.complete)
      throw collectionChanged();
    const matches = page.records.filter(
      (record) => this.decodeSummary(record)?.task.id === id,
    );
    if (page.hasMore || matches.length > 1)
      throw this.refuseDuplicateIdentity(
        new DuplicatePortableTaskIdentityError(
          id,
          matches.map((record) => record.path),
        ),
      );
    return matches[0]?.id;
  }

  private async current(
    id: string,
    signal: AbortSignal,
    recordId = this.cache.get(id)?.recordId,
  ) {
    if (recordId) await this.ensureModel();
    else recordId = await this.resolveTaskRecordId(id, signal);
    signal.throwIfAborted();
    if (!recordId) throw new Error("The task is no longer available.");
    for (;;) {
      const epoch = this.recordEpoch(recordId);
      let record: RecordView;
      try {
        record = await this.client.get(recordId, {
          include: { body: true, effective: true },
          signal,
        });
      } catch (reason) {
        if (isMdbaseError(reason, "not_found")) {
          signal.throwIfAborted();
          if (
            epoch === this.recordEpoch(recordId) &&
            this.cache.get(id)?.recordId === recordId
          )
            this.cache.delete(id);
          throw new Error("The task is no longer available.", {
            cause: reason,
          });
        }
        throw reason;
      }
      signal.throwIfAborted();
      if (record.id !== recordId)
        throw new Error(
          "The native task READ changed its original record identity.",
        );
      if (epoch !== this.recordEpoch(recordId)) {
        if (this.cache.has(id) && this.cache.get(id)?.recordId !== recordId)
          throw new Error("The task is no longer available.");
        // Only the pre-submission READ is repeated, against its original UUID.
        if (!this.initialization) await this.ensureModel();
        continue;
      }
      this.rememberWriteState(record);
      if (record.state.hold || record.state.unresolved)
        throw new Error(
          "Resolve this task’s conflicting changes before editing it.",
        );
      const task = this.remember(record, epoch);
      if (task.id !== id)
        throw new Error(
          "The portable task identity changed. Refresh before editing.",
        );
      // `remember` binds the entry to the model just loaded, not the index's.
      return { record, task, model: this.cache.get(id)!.model };
    }
  }

  async refresh(): Promise<RefreshResult> {
    const signal = this.lifetimeSignal();
    try {
      const start = performance.now();
      const before = new Map(
        [...this.cache].map(([id, value]) => [id, value.task]),
      );
      const compared = this.hasLoadedIndex;
      const views = this.viewGeneration;
      const scannedBefore = this.recordsRead;
      signal.throwIfAborted();
      if (
        this.changesWatch &&
        ["failed", "closed"].includes(this.changesWatch.state)
      ) {
        const retired = this.changesWatch;
        this.changesWatch = null;
        retired();
      }
      this.initialization = null;
      if (
        this.changesWatch?.state !== "active" &&
        this.resumeCursor === undefined
      )
        this.retireIndex();
      await this.ensureIndex();
      signal.throwIfAborted();
      const changed = [...this.cache].filter(([id, value]) => {
        const previous = before.get(id);
        return (
          previous !== value.task &&
          JSON.stringify(previous) !== JSON.stringify(value.task)
        );
      }).length;
      const removed = [...before.keys()].filter(
        (id) => !this.cache.has(id),
      ).length;
      this.reached();
      if (
        (compared && (changed || removed)) ||
        this.viewGeneration !== views ||
        this.lastDataDay !== todayString(new Date(), this.timezone)
      )
        this.emit("data");
      else if (
        compared &&
        this.lastViewMinute !== Math.floor(Date.now() / 60_000)
      )
        this.notify("clock");
      else this.notify(compared ? "status" : "data");
      return {
        scanned: this.recordsRead - scannedBefore,
        changed,
        removed,
        elapsedMs: Math.round(performance.now() - start),
      };
    } catch (reason) {
      this.noteOperationFailure(reason, signal);
      throw reason;
    }
  }

  /**
   * Replace this collection's reminder timers with one per future reminder
   * on an open task. Calls made while one runs share it and trigger one more
   * pass, so the last pass always sees the latest tasks. Without timer access
   * (notification access not approved) there is nothing to reconcile.
   */
  reconcileReminders(): Promise<void> {
    const timers = this.reminderTimers?.();
    if (!timers) return Promise.resolve();
    const active = this.reminderReconciliation;
    if (active && active.scope === this.scope) {
      active.requested++;
      return active.promise;
    }
    const run = {
      scope: this.scope,
      requested: 1,
      promise: Promise.resolve(),
    };
    run.promise = (async () => {
      let completed = 0;
      while (completed < run.requested) {
        const target = run.requested;
        const signal = run.scope.signal;
        signal.throwIfAborted();
        const tasks = await this.listSummaries({
          status: "open",
          archived: "exclude",
        });
        const desired = (await desiredTaskTimers(tasks))
          .sort((a, b) => Date.parse(a.fireAt) - Date.parse(b.fireAt))
          .slice(0, MAX_REMINDER_TIMERS);
        signal.throwIfAborted();
        // Foreground refreshes ask often; resend an unchanged set only
        // occasionally, to repair a set another device replaced.
        const snapshot = JSON.stringify(desired);
        const last = this.lastReminderTimers;
        if (
          last?.timers === timers &&
          last.snapshot === snapshot &&
          Date.now() - last.at < REMINDER_TIMER_RESEND_MS
        ) {
          completed = target;
          continue;
        }
        // A full desired-state replace: retrying after an unknown outcome is
        // safe, and timers of deleted or completed tasks are cancelled.
        await timers.reconcile(
          {
            namespace: REMINDER_TIMER_NAMESPACE,
            criterionId: REMINDER_TIMER_CRITERION,
            timers: desired,
          },
          {
            signal: AbortSignal.any([
              signal,
              AbortSignal.timeout(TASKNOTES_REQUEST_BUDGETS.backgroundMs),
            ]),
          },
        );
        this.lastReminderTimers = { timers, snapshot, at: Date.now() };
        completed = target;
      }
    })().finally(() => {
      if (this.reminderReconciliation === run)
        this.reminderReconciliation = undefined;
    });
    this.reminderReconciliation = run;
    return run.promise;
  }

  async listSummaries(
    query: Omit<TaskListQuery, "search"> = {},
    options?: { onlyWithOccurrenceChildren?: boolean },
  ): Promise<TaskSummary[]> {
    if (query.limit === 0) return [];
    const signal = this.lifetimeSignal();
    await this.ensureIndex();
    signal.throwIfAborted();
    const paths = await this.assignedPaths(query.assignedTo, signal);
    signal.throwIfAborted();
    if (
      options?.onlyWithOccurrenceChildren &&
      !this.cache.hasOccurrenceChildren()
    )
      return [];
    return this.cache.list(query, undefined, paths);
  }

  private scratchpad(record: RecordView, remember = true): ScratchpadDocument {
    if (record.body === undefined)
      throw new Error("Mdbase did not return the complete scratchpad body.");
    const note = scratchpadFromRecord({
      path: record.path,
      revision: record.revision,
      types: record.types,
      frontmatter: record.frontmatter,
      body: record.body,
    });
    if (remember) {
      this.rememberWriteState(record);
      this.scratchRecords.set(`scratchpad:${note.id}`, record.id);
    }
    return note;
  }

  private requireUnprotectedRecord(record: RecordView): void {
    if (
      !Number.isSafeInteger(record.state.confirmedSeq) ||
      (record.state.state !== "pending" &&
        record.state.state !== "confirmed") ||
      record.state.hold ||
      record.state.unresolved
    )
      throw new Error(
        "Resolve this record’s conflicting changes before editing it.",
      );
  }

  private async readScratchWriteRecords(
    witnesses: ReadonlyMap<string, string>,
    kind: "scratchpad" | "image",
    signal: AbortSignal,
  ): Promise<void> {
    for (const [nativeId, portableId] of witnesses) {
      const record = await this.client.find(nativeId, {
        include: { body: true },
        signal,
      });
      signal.throwIfAborted();
      if (!record) {
        // An admitted older change can now be absent after a newer deletion.
        this.conflictedRecords.delete(nativeId);
        continue;
      }
      if (record.id !== nativeId)
        throw new Error(
          "The original Scratchpad record changed native identity.",
        );
      this.requireUnprotectedRecord(record);
      const value =
        kind === "scratchpad"
          ? this.scratchpad(record, false)
          : this.scratchImage(record, false);
      if (value.id !== portableId)
        throw new Error(
          "The original Scratchpad record changed portable identity.",
        );
      if (kind === "scratchpad") this.scratchpad(record);
      else this.scratchImage(record);
    }
    signal.throwIfAborted();
    this.emit("data");
  }

  private async scratchpadRecords(signal: AbortSignal): Promise<RecordView[]> {
    const records: RecordView[] = [];
    const identities = new Set<string>();
    // Query every note: an incomplete narrowed answer must never create a note.
    for await (const page of this.client.pages(
      { types: [SCRATCHPAD_TYPE], limit: 1000 },
      { include: { body: true }, signal },
    )) {
      signal.throwIfAborted();
      if (!page.complete)
        throw nativeUnsupported(
          "The replica has not supplied a complete scratchpad stream.",
        );
      for (const record of page.records) {
        const note = this.scratchpad(record, false);
        if (identities.has(note.id))
          throw new Error(
            "Two native notes have the same portable Scratchpad identity. Resolve the duplicate before opening this stream.",
          );
        identities.add(note.id);
        records.push(record);
      }
    }
    signal.throwIfAborted();
    for (const record of records) this.scratchpad(record);
    return records;
  }

  private findScratchpad(
    records: RecordView[],
    reference: { id: string; path?: string },
  ): RecordView {
    const record = records.find(
      (record) => this.scratchpad(record).id === reference.id,
    );
    if (!record) throw new Error("The scratchpad is no longer available.");
    const note = this.scratchpad(record);
    if (reference.path && note.path !== reference.path)
      throw new Error("This scratchpad changed. Reload it before saving.");
    return record;
  }

  private currentScratchpad(records: RecordView[]): RecordView {
    const notes = records.map((record) => ({
      path: record.path,
      revision: record.revision,
      types: record.types,
      frontmatter: record.frontmatter,
      body: record.body,
    }));
    const current = activeScratchpads(notes)[0];
    if (!current)
      throw new Error(
        "The current note is no longer available. Reload before continuing.",
      );
    return this.findScratchpad(records, current);
  }

  private async savedScratchpad(
    nativeId: string,
    portableId: string,
    signal: AbortSignal,
  ): Promise<ScratchpadDocument> {
    const record = await this.client.get(nativeId, {
      include: { body: true },
      signal,
    });
    signal.throwIfAborted();
    if (record.id !== nativeId)
      throw new Error("The saved scratchpad's native identity changed.");
    this.requireUnprotectedRecord(record);
    const note = this.scratchpad(record, false);
    if (note.id !== portableId)
      throw new Error(
        "The saved scratchpad's portable identity changed. Reload before continuing.",
      );
    return this.scratchpad(record);
  }

  private async createdScratchpad(
    nativeId: string,
    receipt: Receipt,
    signal: AbortSignal,
    allowPending = false,
    body = "",
  ): Promise<ScratchpadDocument> {
    const record = await this.client.get(nativeId, {
      include: { body: true },
      signal,
    });
    signal.throwIfAborted();
    const admitted = receipt.records?.find((item) => item.id === nativeId);
    if (
      record.id !== nativeId ||
      !Number.isSafeInteger(record.state.confirmedSeq) ||
      (record.state.state !== "confirmed" &&
        !(allowPending && record.state.state === "pending")) ||
      record.state.hold ||
      record.state.unresolved ||
      (receipt.records !== undefined &&
        (!admitted ||
          admitted.path !== record.path ||
          admitted.revision !== record.revision))
    )
      throw new Error(
        "The original created scratchpad could not be confirmed by its native identity and revision.",
      );
    // Native on_create may assign the portable ID. Decode its actual result
    // only for this original creation; existing-note witnesses stay exact.
    const note = this.scratchpad(record, false);
    if (note.state !== "active" || note.body !== body)
      throw new Error("The created scratchpad changed before its result READ.");
    return this.scratchpad(record);
  }

  /** The current note before anything is written in it (revision ""). A
   * collection without an active note gets this instead of a stored empty one,
   * so opening the Scratchpad writes nothing: on a fresh browser an empty note
   * would be work before connecting. Its first change creates the record. */
  private unsavedScratchpad: ScratchpadDocument | null = null;

  private unsaved(): ScratchpadDocument {
    if (!this.unsavedScratchpad) {
      const values = newScratchpadValues();
      this.unsavedScratchpad = scratchpadFromRecord({
        path: values.path,
        revision: "",
        types: [SCRATCHPAD_TYPE],
        frontmatter: values.frontmatter as Record<string, PlainValue>,
        body: values.body,
      });
    }
    return this.unsavedScratchpad;
  }

  private isUnsaved(note: { id: string; revision: string }): boolean {
    return note.revision === "" && note.id === this.unsavedScratchpad?.id;
  }

  async getActiveScratchpad(): Promise<ScratchpadDocument> {
    return (await this.resolveActiveScratchpad()).current;
  }

  private resolveActiveScratchpad() {
    const signal = this.signal();
    let target: { nativeId: string; portableId: string };
    let recordIds: string[] = [];
    const witnesses = new Map<string, string>();
    const read = async (_: Receipt, requestSignal: AbortSignal) => {
      const current = await this.savedScratchpad(
        target.nativeId,
        target.portableId,
        requestSignal,
      );
      this.reached();
      this.emit("data");
      return { current, records: undefined, revision: this.dataRevision };
    };
    return this.mutations.run<{
      current: ScratchpadDocument;
      records?: RecordView[];
      revision: number;
    }>(
      {
        key: JSON.stringify(["scratchpad:active"]),
        recordIds: () => recordIds,
        ack: (_, signal) =>
          this.readScratchWriteRecords(witnesses, "scratchpad", signal),
        prepare: async (mutationId, requestSignal) => {
          const revision = this.dataRevision;
          const records = await this.scratchpadRecords(requestSignal);
          const active = records.filter(
            (record) => record.frontmatter.state === "active",
          );
          if (active.length <= 1) {
            const current = active[0]
              ? this.scratchpad(active[0])
              : this.unsaved();
            return { value: { current, records, revision } };
          }
          const current = this.currentScratchpad(active);
          const duplicates = active.filter(
            (record) => record.id !== current.id,
          );
          for (const record of [current, ...duplicates])
            this.requireUnprotectedRecord(record);
          recordIds = [current, ...duplicates].map((record) => record.id);
          for (const record of [current, ...duplicates])
            witnesses.set(record.id, this.scratchpad(record).id);
          target = {
            nativeId: current.id,
            portableId: this.scratchpad(current).id,
          };
          const now = new Date().toISOString();
          // CAS the selected winner as well as every duplicate, so a concurrent
          // edit cannot silently change the basis of the repair.
          const ops = [
            this.client.updateOp(current, { ifRevision: current.revision }),
            ...duplicates.map((record) =>
              this.client.updateOp(record, {
                patch: { state: "converted", dateConverted: now },
                ifRevision: record.revision,
              }),
            ),
          ];
          return async () =>
            this.client.submit(ops, {
              mutationId,
              signal: requestSignal,
            });
        },
        local: read,
        confirmed: read,
      },
      signal,
    );
  }

  /** Store the unsaved current note with its first content. */
  private createScratchpad(
    input: SaveScratchpadInput,
  ): Promise<ScratchpadDocument> {
    const signal = this.signal();
    const captured = structuredClone(input);
    const unsaved = this.unsaved();
    assertScratchpadRebase(unsaved, captured);
    const nativeId = crypto.randomUUID();
    let portableId: string | undefined;
    const witnesses = new Map<string, string>();
    const read = async (
      receipt: Receipt,
      requestSignal: AbortSignal,
      local = false,
    ) => {
      const current = portableId
        ? await this.savedScratchpad(nativeId, portableId, requestSignal)
        : await this.createdScratchpad(
            nativeId,
            receipt,
            requestSignal,
            local,
            captured.body,
          );
      // Only the first original creation READ may accept a native-assigned ID.
      // Later ACKs read current bytes under that exact established witness.
      portableId = current.id;
      witnesses.set(nativeId, current.id);
      if (this.unsavedScratchpad === unsaved) this.unsavedScratchpad = null;
      this.reached();
      this.emit("data");
      return current;
    };
    return this.mutations.run(
      {
        key: JSON.stringify(["scratchpad:create", captured]),
        recordIds: () => [nativeId],
        ack: (_, signal) =>
          this.readScratchWriteRecords(witnesses, "scratchpad", signal),
        prepare: async (mutationId, requestSignal) => {
          const now = new Date().toISOString();
          return () =>
            this.client.create(
              {
                id: nativeId,
                type: SCRATCHPAD_TYPE,
                path: unsaved.path,
                frontmatter: scratchpadFrontmatter(unsaved, {
                  ...(captured.title !== undefined
                    ? { title: captured.title }
                    : {}),
                  dateModified: now,
                }) as Record<string, PlainValue>,
                body: captured.body,
              },
              { mutationId, signal: requestSignal },
            );
        },
        local: (receipt, requestSignal) => read(receipt, requestSignal, true),
        confirmed: read,
      },
      signal,
    );
  }

  async getScratchpad(id: string): Promise<ScratchpadDocument | null> {
    const records = await this.scratchpadRecords(this.signal());
    const record = records.find((record) => this.scratchpad(record).id === id);
    return record ? this.scratchpad(record) : null;
  }

  async listScratchpads(request: ScratchpadPageRequest = {}) {
    await this.getActiveScratchpad();
    const records = await this.scratchpadRecords(this.signal());
    return scratchpadPage(
      records.map((record) => this.scratchpad(record)),
      request,
    );
  }

  saveScratchpad(input: SaveScratchpadInput): Promise<ScratchpadDocument> {
    if (this.isUnsaved(input)) return this.createScratchpad(input);
    const signal = this.signal();
    const captured = structuredClone(input);
    let nativeId: string;
    return this.mutations.runRecord(
      {
        key: JSON.stringify(["scratchpad:save", captured]),
        recordIds: () => [nativeId],
        ack: (_, signal) =>
          this.readScratchWriteRecords(
            new Map([[nativeId, captured.id]]),
            "scratchpad",
            signal,
          ),
        prepare: async (mutationId, requestSignal) => {
          const record = this.findScratchpad(
            await this.scratchpadRecords(requestSignal),
            captured,
          );
          this.requireUnprotectedRecord(record);
          const current = this.scratchpad(record);
          assertScratchpadRebase(current, captured);
          nativeId = record.id;
          const op = this.client.updateOp(record, {
            patch: scratchpadFrontmatter(current, {
              title: captured.title,
              dateModified: new Date().toISOString(),
            }) as Record<string, PlainValue>,
            body: captured.body,
            ifRevision: record.revision,
          });
          return async () =>
            this.client.submit([op], {
              mutationId,
              signal: requestSignal,
            });
        },
        confirmed: async (_, requestSignal) => {
          const note = await this.savedScratchpad(
            nativeId,
            captured.id,
            requestSignal,
          );
          this.reached();
          this.emit("data");
          return note;
        },
      },
      signal,
    );
  }

  async startNewScratchpad(input: StartNewScratchpadInput) {
    return this.startNew(
      this.isUnsaved(input)
        ? stored(await this.createScratchpad(input))
        : input,
    );
  }

  private startNew(input: StartNewScratchpadInput) {
    const signal = this.signal();
    const captured = structuredClone(input);
    let previousId: string;
    let next: { nativeId: string; portableId?: string };
    const read = async (
      receipt: Receipt,
      requestSignal: AbortSignal,
      local = false,
    ) => {
      const previous = await this.savedScratchpad(
        previousId,
        captured.id,
        requestSignal,
      );
      const current = next.portableId
        ? await this.savedScratchpad(
            next.nativeId,
            next.portableId,
            requestSignal,
          )
        : await this.createdScratchpad(
            next.nativeId,
            receipt,
            requestSignal,
            local,
          );
      next.portableId = current.id;
      this.reached();
      this.emit("data");
      return { previous, current };
    };
    return this.mutations.run(
      {
        key: JSON.stringify(["scratchpad:new", captured]),
        recordIds: () => [previousId, next.nativeId],
        ack: (_, signal) =>
          this.readScratchWriteRecords(
            new Map([
              [previousId, captured.id],
              [next.nativeId, next.portableId!],
            ]),
            "scratchpad",
            signal,
          ),
        prepare: async (mutationId, requestSignal) => {
          const records = await this.scratchpadRecords(requestSignal);
          const record = this.currentScratchpad(records);
          this.requireUnprotectedRecord(record);
          const current = this.scratchpad(record);
          assertScratchpadRevision(current, captured);
          const now = new Date().toISOString();
          const values = newScratchpadValues(now);
          previousId = record.id;
          next = { nativeId: crypto.randomUUID() };
          const ops: wire.Op[] = [
            this.client.updateOp(record, {
              patch: scratchpadFrontmatter(current, {
                state: "converted",
                title: captured.title,
                dateModified: now,
                dateConverted: now,
              }) as Record<string, PlainValue>,
              body: captured.body,
              ifRevision: record.revision,
            }),
            createRecordOp(next.nativeId, SCRATCHPAD_TYPE, values),
          ];
          return async () =>
            this.client.submit(ops, {
              mutationId,
              signal: requestSignal,
            });
        },
        local: (receipt, requestSignal) => read(receipt, requestSignal, true),
        confirmed: read,
      },
      signal,
    );
  }

  async reactivateScratchpad(input: ReactivateScratchpadInput) {
    return this.reactivate(
      this.isUnsaved(input.current)
        ? {
            ...input,
            current: stored(
              await this.createScratchpad({
                ...input.current,
                baseBody: "",
                body: "",
              }),
            ),
          }
        : input,
    );
  }

  private reactivate(input: ReactivateScratchpadInput) {
    const signal = this.signal();
    const captured = structuredClone(input);
    let previousId: string;
    let currentId: string;
    return this.mutations.runRecord(
      {
        key: JSON.stringify(["scratchpad:reactivate", captured]),
        recordIds: () => [previousId, currentId],
        ack: (_, signal) =>
          this.readScratchWriteRecords(
            new Map([
              [previousId, captured.current.id],
              [currentId, captured.target.id],
            ]),
            "scratchpad",
            signal,
          ),
        prepare: async (mutationId, requestSignal) => {
          if (captured.current.id === captured.target.id)
            throw new Error("The current scratchpad cannot resume itself.");
          const records = await this.scratchpadRecords(requestSignal);
          const previous = this.currentScratchpad(records);
          const current = this.findScratchpad(records, captured.target);
          for (const record of [previous, current])
            this.requireUnprotectedRecord(record);
          assertScratchpadRevision(this.scratchpad(previous), captured.current);
          assertScratchpadRevision(this.scratchpad(current), captured.target);
          if (this.scratchpad(current).state !== "converted")
            throw new Error("Only a previous scratchpad can be resumed.");
          previousId = previous.id;
          currentId = current.id;
          const now = new Date().toISOString();
          const ops = [
            this.client.updateOp(previous, {
              patch: {
                state: "converted",
                dateModified: now,
                dateConverted: now,
              },
              ifRevision: previous.revision,
            }),
            this.client.updateOp(current, {
              patch: { state: "active", dateModified: now },
              ifRevision: current.revision,
            }),
          ];
          return async () =>
            this.client.submit(ops, {
              mutationId,
              signal: requestSignal,
            });
        },
        confirmed: async (_, requestSignal) => {
          const previous = await this.savedScratchpad(
            previousId,
            captured.current.id,
            requestSignal,
          );
          const current = await this.savedScratchpad(
            currentId,
            captured.target.id,
            requestSignal,
          );
          this.reached();
          this.emit("data");
          return { previous, current };
        },
      },
      signal,
    );
  }

  deleteScratchpad(input: ScratchpadReference): Promise<void> {
    const signal = this.signal();
    const captured = structuredClone(input);
    let nativeId: string;
    return this.mutations.runRecord(
      {
        key: JSON.stringify(["scratchpad:delete", captured]),
        recordIds: () => [nativeId],
        ack: (_, signal) =>
          this.readScratchWriteRecords(
            new Map([[nativeId, captured.id]]),
            "scratchpad",
            signal,
          ),
        prepare: async (mutationId, requestSignal) => {
          const record = this.findScratchpad(
            await this.scratchpadRecords(requestSignal),
            captured,
          );
          this.requireUnprotectedRecord(record);
          const note = this.scratchpad(record);
          assertScratchpadRevision(note, captured);
          if (note.state !== "converted")
            throw new Error("Only a previous note can be deleted.");
          nativeId = record.id;
          const op: wire.Op = {
            kind: "delete",
            id: record.id,
            ifRevision: record.revision,
          };
          return async () =>
            this.client.submit([op], {
              mutationId,
              signal: requestSignal,
            });
        },
        confirmed: async (_, requestSignal) => {
          if (await this.client.find(nativeId, { signal: requestSignal }))
            throw new Error(
              "The original scratchpad deletion is not visible in the native layer.",
            );
          requestSignal.throwIfAborted();
          this.conflictedRecords.delete(nativeId);
          this.reached();
          this.emit("data");
        },
      },
      signal,
    );
  }

  async archiveScratchpad(input: ArchiveScratchpadInput) {
    const result = await this.startNewScratchpad(input);
    return { archived: result.previous, active: result.current };
  }

  private scratchImage(record: RecordView, remember = true): ScratchImage {
    const image = scratchImageFromRecord({
      path: record.path,
      revision: record.revision,
      types: record.types,
      frontmatter: record.frontmatter,
    });
    if (remember) {
      this.rememberWriteState(record);
      this.scratchRecords.set(`image:${image.id}`, record.id);
    }
    return image;
  }

  private async scratchImageRecords(
    signal: AbortSignal,
  ): Promise<RecordView[]> {
    const records: RecordView[] = [];
    const identities = new Set<string>();
    for await (const page of this.client.pages(
      { types: [SCRATCH_IMAGE_TYPE], limit: 1000 },
      { signal },
    )) {
      signal.throwIfAborted();
      if (!page.complete)
        throw nativeUnsupported(
          "The replica has not supplied complete Scratchpad image metadata.",
        );
      for (const record of page.records) {
        const image = this.scratchImage(record, false);
        if (identities.has(image.id))
          throw new Error(
            "Two native images have the same portable Scratchpad identity. Resolve the duplicate before opening this stream.",
          );
        identities.add(image.id);
        records.push(record);
      }
    }
    signal.throwIfAborted();
    for (const record of records) this.scratchImage(record);
    return records;
  }

  async listScratchFeed(
    request: ScratchFeedPageRequest = {},
  ): Promise<ScratchFeedPage> {
    const signal = this.signal();
    signal.throwIfAborted();
    if (request.cursor && this.scratchFeedSnapshot)
      return this.scratchFeedSnapshot(request);
    const active = await this.resolveActiveScratchpad();
    const revision = this.dataRevision;
    // Active-note resolution already validated the entire history. Only reread
    // after a repair or a newer data event overtook that scan.
    const records =
      active.records && active.revision === revision
        ? active.records
        : await this.scratchpadRecords(signal);
    const images = await this.scratchImageRecords(signal);
    signal.throwIfAborted();
    const snapshot = prepareScratchFeed(active.current, [
      ...records.map((record) => scratchpadFeedItem(this.scratchpad(record))),
      ...images.map((record) => this.scratchImage(record)),
    ]);
    // A write can finish while the authority is answering. Do not reinstall a
    // continuation that a newer data event already invalidated.
    if (revision === this.dataRevision) this.scratchFeedSnapshot = snapshot;
    return snapshot(request);
  }

  async getScratchImage(
    id: string,
    path?: string,
  ): Promise<ScratchImage | null> {
    const records = await this.scratchImageRecords(this.signal());
    const record = records.find(
      (record) =>
        this.scratchImage(record).id === id &&
        (path === undefined || record.path === path),
    );
    return record ? this.scratchImage(record) : null;
  }

  createScratchImage(input: CreateScratchImageInput): Promise<ScratchImage> {
    const signal = this.signal();
    const captured = structuredClone(input);
    let nativeId: string;
    return this.mutations.runRecord(
      {
        key: JSON.stringify(["scratch-image:create", captured]),
        recordIds: () => [nativeId],
        ack: (_, signal) =>
          this.readScratchWriteRecords(
            new Map([[nativeId, captured.id]]),
            "image",
            signal,
          ),
        prepare: async (mutationId, requestSignal) => {
          const fields = scratchImageFrontmatter(captured);
          // Validate the portable metadata before entering the submission boundary.
          scratchImageFromRecord({
            path: captured.path,
            revision: "",
            frontmatter: fields,
          });
          const records = await this.scratchImageRecords(requestSignal);
          if (
            records.some(
              (record) => this.scratchImage(record).id === captured.id,
            )
          )
            throw new Error("This Scratchpad image identity already exists.");
          nativeId = crypto.randomUUID();
          return () =>
            this.client.create(
              {
                id: nativeId,
                type: SCRATCH_IMAGE_TYPE,
                path: captured.path,
                frontmatter: fields,
                body: "",
              },
              { mutationId, signal: requestSignal },
            );
        },
        confirmed: async (_, requestSignal) => {
          const record = await this.client.get(nativeId, {
            signal: requestSignal,
          });
          requestSignal.throwIfAborted();
          if (record.id !== nativeId)
            throw new Error("The saved image's native identity changed.");
          this.requireUnprotectedRecord(record);
          const image = this.scratchImage(record);
          if (image.id !== captured.id)
            throw new Error(
              "The saved image's portable identity changed. Reload before continuing.",
            );
          this.reached();
          this.emit("data");
          return image;
        },
      },
      signal,
    );
  }

  removeScratchImage(
    input: Pick<ScratchImage, "id" | "path" | "revision">,
  ): Promise<void> {
    const signal = this.signal();
    const captured = structuredClone(input);
    let nativeId: string;
    return this.mutations.runRecord(
      {
        key: JSON.stringify(["scratch-image:remove", captured]),
        recordIds: () => [nativeId],
        ack: (_, signal) =>
          this.readScratchWriteRecords(
            new Map([[nativeId, captured.id]]),
            "image",
            signal,
          ),
        prepare: async (mutationId, requestSignal) => {
          const records = await this.scratchImageRecords(requestSignal);
          const record = records.find(
            (record) =>
              this.scratchImage(record).id === captured.id &&
              record.path === captured.path,
          );
          if (!record)
            throw new Error("The image feed record is no longer available.");
          this.requireUnprotectedRecord(record);
          nativeId = record.id;
          if (record.revision !== captured.revision)
            throw new Error(
              "This image record changed after it was opened. Reload it before removing.",
            );
          // Metadata membership only: never delete the independent binary asset.
          return () =>
            this.client.delete(record, {
              ifRevision: record.revision,
              mutationId,
              signal: requestSignal,
            });
        },
        confirmed: async (_, requestSignal) => {
          if (await this.client.find(nativeId, { signal: requestSignal }))
            throw new Error(
              "The original image metadata deletion is not visible in the native layer.",
            );
          requestSignal.throwIfAborted();
          this.conflictedRecords.delete(nativeId);
          this.reached();
          this.emit("data");
        },
      },
      signal,
    );
  }

  async people(extra?: AbortSignal) {
    const signal = this.signal(extra);
    if (!this.peopleClient)
      throw nativeUnsupported(
        "The selected collection's people service is unavailable.",
      );
    const directory = await this.peopleClient.directory({
      signal,
      members: "if-approved",
    });
    signal.throwIfAborted();
    return peopleView(directory);
  }

  async resolveAssignees(taskId: string, extra?: AbortSignal) {
    const signal = this.signal(extra);
    await this.loadIndex(signal);
    signal.throwIfAborted();
    const cached = this.cache.get(taskId);
    if (!cached) throw new Error("The task is no longer available.");
    const revision = this.dataRevision;
    const links = await resolveRecordLinks(
      this.client,
      {
        path: cached.task.path,
        field: cached.model.config.fieldMapping.assignees,
      },
      {
        signal,
        isCurrent: () =>
          !this.disposed &&
          revision === this.dataRevision &&
          this.cache.get(taskId)?.recordId === cached.recordId &&
          this.cache.get(taskId)?.task.path === cached.task.path,
      },
    );
    signal.throwIfAborted();
    return new Map(links.map(({ raw, path }) => [raw, path]));
  }

  private async assignedPaths(
    personPath?: string,
    signal: AbortSignal = this.signal(),
  ): Promise<Set<string> | undefined> {
    if (personPath === undefined) return undefined;
    // The person's backlinks come from the replica's link index, a page at a
    // time, so the cost follows the person's referrers rather than every task.
    // A query over the tasks would resolve each one's links under one request
    // budget and refuse large collections. Resolution is the replica's: exact
    // paths, never basenames.
    const fields = new Map(
      this.providers.map((provider) => [
        provider.typeName,
        provider.model.config.fieldMapping.assignees,
      ]),
    );
    const paths = new Set<string>();
    let cursor: string | undefined;
    do {
      let page: BacklinksResult;
      try {
        page = await this.client.backlinks(
          { path: personPath },
          {
            limit: 1000,
            signal: this.requestSignal(signal),
            ...(cursor ? { cursor } : {}),
          },
        );
      } catch (reason) {
        // No person record: nothing is assigned to it.
        if (isMdbaseError(reason, "not_found")) return paths;
        throw reason;
      }
      signal.throwIfAborted();
      if (!page.complete)
        throw nativeUnsupported(
          "The replica has not supplied complete assignment matches.",
        );
      for (const { record, links } of page.backlinks) {
        const assigned = record.types.some((type) => {
          const field = fields.get(type);
          return (
            field !== undefined && links.some((link) => link.field === field)
          );
        });
        if (assigned) paths.add(record.path);
      }
      cursor = page.cursor;
    } while (cursor);
    return paths;
  }

  private async searchBodyToken(token: string, signal: AbortSignal) {
    const paths = new Set<string>();
    let asOf: number | undefined;
    for await (const page of this.pagesWithinBudget(
      {
        types: [...this.models.keys()],
        where: `file.body.lower().contains(${JSON.stringify(token)})`,
        limit: 1000,
      },
      undefined,
      signal,
    )) {
      signal.throwIfAborted();
      if (!page.complete)
        throw nativeUnsupported(
          "The replica has not supplied complete search matches.",
        );
      if (asOf !== undefined && asOf !== page.asOf) throw collectionChanged();
      asOf = page.asOf;
      for (const record of page.records) paths.add(record.path);
    }
    return { asOf, paths };
  }

  async search(query: TaskListQuery, options: { signal?: AbortSignal } = {}) {
    const signal = this.lifetimeSignal(options.signal);
    try {
      await this.ensureIndex();
      signal.throwIfAborted();
      const tokens = taskSearchTokens(query.search);
      const matches = await this.readCurrentGeneration(
        signal,
        "dataRevision",
        async () => {
          const matches = new Map<string, Set<string>>();
          const last = tokens.at(-1);
          if (last === undefined) return matches;
          const revision = this.dataRevision;
          // The word being typed gets a fresh authority read. Earlier words
          // can reuse complete path sets from the very same replica cut.
          const latest = await this.searchBodyToken(last, signal);
          matches.set(last, latest.paths);
          const fresh = new Map([[last, latest.paths]]);
          for (const token of tokens.slice(0, -1)) {
            const cached = this.bodySearchCache.get(token);
            if (cached && cached.asOf === latest.asOf) {
              matches.set(token, cached.paths);
              continue;
            }
            const result = await this.searchBodyToken(token, signal);
            if (result.asOf !== latest.asOf) throw collectionChanged();
            fresh.set(token, result.paths);
            matches.set(token, result.paths);
          }
          this.assertCurrentData(revision);
          if (latest.asOf !== undefined)
            for (const [token, paths] of fresh)
              this.bodySearchCache.set(token, { asOf: latest.asOf, paths });
          return matches;
        },
      );
      const paths = await this.assignedPaths(query.assignedTo, signal);
      signal.throwIfAborted();
      return this.cache
        .list(
          query,
          (task, token) => matches.get(token)?.has(task.path) ?? false,
          paths,
        )
        .map((task) => ({
          task,
          bodyMatches: tokens.filter((token) =>
            matches.get(token)?.has(task.path),
          ),
        }));
    } catch (reason) {
      if (
        this.noteOperationFailure(reason, signal) &&
        this.hasLoadedIndex &&
        query.assignedTo === undefined
      ) {
        // Previously loaded metadata is display-only while unavailable. It
        // cannot prove body/assignment matches or restore write availability.
        return this.cache
          .list(query)
          .map((task) => ({ task, bodyMatches: [] }));
      }
      throw reason;
    }
  }

  async list(
    query: TaskListQuery = {},
    options: { signal?: AbortSignal } = {},
  ): Promise<Task[]> {
    const signal = this.lifetimeSignal(options.signal);
    signal.throwIfAborted();
    const selected = query.search?.trim()
      ? (await this.search(query, options)).map((r) => r.task)
      : await this.listSummaries(query);
    const out: Task[] = [];
    for (const task of selected) {
      signal.throwIfAborted();
      out.push((await this.current(task.id, this.requestSignal(signal))).task);
    }
    return out;
  }

  async get(id: string): Promise<Task | null> {
    const signal = this.lifetimeSignal();
    await this.ensureIndex();
    signal.throwIfAborted();
    if (!this.cache.has(id)) return null;
    return (await this.current(id, this.requestSignal(signal))).task;
  }

  async getSummary(id: string): Promise<TaskSummary | null> {
    const owner = this.lifetimeSignal();
    await this.ensureIndex("on-conflict");
    const signal = this.requestSignal(owner);
    signal.throwIfAborted();
    const entry = this.cache.get(id);
    if (!entry) return null;
    for (;;) {
      const epoch = this.recordEpoch(entry.recordId);
      const record = await this.client.find(entry.recordId, {
        include: { effective: true },
        signal,
      });
      signal.throwIfAborted();
      if (record && record.id !== entry.recordId)
        throw new Error(
          "The native task READ changed its original record identity.",
        );
      if (this.cache.get(id)?.recordId !== entry.recordId) return null;
      if (epoch !== this.recordEpoch(entry.recordId)) continue;
      if (!record) {
        this.cache.delete(id);
        return null;
      }
      const decoded = this.decodeSummary(record);
      if (!decoded)
        throw new Error("The record no longer provides the task contract.");
      if (decoded.task.id !== id) this.cache.delete(id);
      const identity = this.cache.get(decoded.task.id);
      if (identity && identity.recordId !== record.id)
        throw this.refuseDuplicateIdentity(
          new DuplicatePortableTaskIdentityError(decoded.task.id, [
            identity.task.path,
            decoded.task.path,
          ]),
        );
      this.rememberWriteState(record);
      this.bindTaskRecord(decoded.task.id, record.id);
      this.cache.set(decoded.task.id, decoded);
      return decoded.task.id === id ? decoded.task : null;
    }
  }

  /**
   * Answers from the last loaded metadata while a change notice waits for its
   * index read, so row markers do not blink out after each write.
   */
  taskRowRelations() {
    return this.hasLoadedIndex ? this.cache.rowRelations() : null;
  }

  async relationships(id: string) {
    const signal = this.lifetimeSignal();
    await this.ensureIndex();
    signal.throwIfAborted();
    return connectedTaskRelationships(this.cache.values(), id);
  }

  async completeField(request: FieldCompletionRequest) {
    const owner = this.lifetimeSignal();
    await this.ensureIndex();
    const signal = this.requestSignal(owner);
    signal.throwIfAborted();
    if (request.kind === "values")
      return completeTaskValues(
        [...this.cache.values()].map((r) => r.task),
        request,
      );
    const text = request.query?.trim().toLowerCase();
    const result = await this.client.query(
      {
        ...(request.targetTypes?.length ? { types: request.targetTypes } : {}),
        ...(text
          ? {
              where: `file.path.lower().contains(${JSON.stringify(text)}) || ("title" in record && record.title.lower().contains(${JSON.stringify(text)}))`,
            }
          : {}),
        limit: Math.max(completionLimit(request) * 4, 48),
        order_by: [{ field: "file.path", direction: "asc" }],
      },
      { include: { effective: true }, signal },
    );
    signal.throwIfAborted();
    const records: CollectionRecord[] = result.records.map((r) => ({
      path: r.path,
      label: String((r.effective ?? r.frontmatter).title ?? r.path),
      frontmatter: r.effective ?? r.frontmatter,
      types: r.types,
    }));
    return usedValuesFirst(
      [...this.cache.values()].map((r) => r.task),
      request,
      completeRecords(
        records,
        request,
        this.providers[0]!.model.config.linkWriteFormat,
      ).map((completion) => {
        const task = completion.path
          ? this.cache.atPath(completion.path)?.task
          : undefined;
        return task ? { ...completion, taskId: task.id } : completion;
      }),
    );
  }

  async create(
    input: CreateTaskInput,
    intent: TaskCreateIntent = { id: crypto.randomUUID() },
  ): Promise<Task> {
    const owner = this.scope.signal;
    owner.throwIfAborted();
    const accepted = this.acceptedCreates.get(intent);
    if (accepted) {
      const refused = this.refusedWrite(intent.id);
      if (refused && refused.problem?.code !== "outcome_unknown")
        throw new RejectedNextMutation(refused.mutationId, refused.problem);
      return this.readSavedTask(intent.id, this.signal());
    }
    await this.initialize({ deferTaskIndex: true });
    owner.throwIfAborted();
    let rollingWarnings: string[] = [];
    const task = await this.mutations
      .runRecord(
        {
          key: JSON.stringify(["task:create", intent.id]),
          guardPreparation: this.guardTaskModel,
          ack: async (receipt, signal) => {
            await this.acknowledgeTasks(receipt, signal, [
              [intent.id, intent.id],
            ]);
            if (
              receipt.state === "confirmed" &&
              receipt.status === "applied" &&
              !receipt.conflicts?.length
            )
              delete intent.authorityRequestId;
          },
          requestId: intent.authorityRequestId,
          recordIds: () => [intent.id],
          prepare: async (mutationId, signal) => {
            const provider = this.providers[0]!;
            const task = await this.availableTaskPath(
              await provider.model.createWithTemplate(
                input,
                { id: intent.id },
                (path) => this.template(path, signal),
              ),
              signal,
            );
            const rolling = await this.rollingCreates(
              task,
              provider.model,
              provider.typeName,
              signal,
            );
            rollingWarnings = rolling.warnings;
            signal.throwIfAborted();
            return async () => {
              intent.authorityRequestId = mutationId;
              if (!rolling.ops.length)
                return this.client.create(
                  {
                    id: intent.id,
                    type: provider.typeName,
                    path: task.path,
                    frontmatter: task.frontmatter as Record<string, PlainValue>,
                    body: task.body,
                  },
                  {
                    mutationId,
                    signal,
                    wait: "pending",
                    include: { body: true, document: true, effective: true },
                  },
                );
              return this.client.submit(
                [
                  createRecordOp(intent.id, provider.typeName, task),
                  ...rolling.ops,
                ],
                {
                  mutationId,
                  signal,
                  wait: "pending",
                  include: { body: true, document: true, effective: true },
                },
              );
            };
          },
          confirmed: async (receipt, signal) => {
            const saved = await this.readSavedTask(intent.id, signal);
            if (
              receipt.state === "confirmed" &&
              receipt.status === "applied" &&
              !receipt.conflicts?.length
            )
              delete intent.authorityRequestId;
            if (saved.occurrenceMaterialization === "rolling")
              this.retireIndex();
            return rollingWarnings.length
              ? { ...saved, operationWarnings: rollingWarnings }
              : saved;
          },
        },
        this.scope.signal,
      )
      .catch((reason: unknown) => {
        if (
          reason instanceof RejectedNextMutation &&
          reason.mutationId === intent.authorityRequestId
        )
          delete intent.authorityRequestId;
        throw reason;
      });
    owner.throwIfAborted();
    this.acceptedCreates.set(intent, task);
    this.emit("data");
    return task;
  }

  private async rollingCreates(
    parent: Task,
    model: TaskNotesTaskModel,
    typeName: string,
    signal: AbortSignal,
  ): Promise<{ ops: wire.Op[]; warnings: string[] }> {
    const ops: wire.Op[] = [];
    const warnings: string[] = [];
    let dates: string[];
    try {
      dates = rollingOccurrenceDates(parent);
    } catch (reason) {
      return {
        ops,
        warnings: [
          `rolling_occurrence_materialization_failed: ${reason instanceof Error ? reason.message : String(reason)}`,
        ],
      };
    }
    if (!dates.length) return { ops, warnings };
    await this.ensureIndex();
    signal.throwIfAborted();
    const existing = [...this.cache].map(([, entry]) => entry.task);
    // Occupancy includes the not-yet-submitted parent and sibling creates.
    const paths = new Set([parent.path]);
    const now = new Date().toISOString();
    for (const date of dates) {
      const id = await occurrenceRecordId(parent.id, date);
      signal.throwIfAborted();
      const result = await model.materializeOccurrence(
        parent,
        date,
        existing,
        { id, now },
        (path) => this.template(path, signal),
      );
      warnings.push(...result.warnings);
      if (!result.created) continue;
      const task = await this.availableTaskPath(result.task, signal, paths);
      paths.add(task.path);
      ops.push(createRecordOp(id, typeName, task));
    }
    return { ops, warnings };
  }

  private async availableTaskPath(
    task: Task,
    signal: AbortSignal,
    plannedPaths: ReadonlySet<string> = new Set(),
  ): Promise<Task> {
    for (const path of taskPathCandidates(task.path)) {
      if (plannedPaths.has(path)) continue;
      const occupied = await this.client.find({ path }, { signal });
      signal.throwIfAborted();
      if (!occupied) return path === task.path ? task : { ...task, path };
    }
    throw new Error(
      "task_path_collision: Could not allocate a unique task path.",
    );
  }

  private async template(path: string, signal: AbortSignal): Promise<string> {
    const record = await this.client.get(
      { path },
      { include: { document: true }, signal },
    );
    signal.throwIfAborted();
    if (record.document === undefined)
      throw new Error("The replica did not supply the template source.");
    return record.document;
  }

  private mutateTask(
    id: string,
    key: string,
    mutate: (task: Task, model: TaskNotesTaskModel) => Task,
  ): Promise<Task> {
    let recordId: string | undefined = this.cache.get(id)?.recordId;
    let rollingWarnings: string[] = [];
    return this.mutations.runRecord(
      {
        key,
        guardPreparation: this.guardTaskModel,
        recordIds: () => (recordId ? [recordId] : []),
        ack: (receipt, signal) =>
          this.acknowledgeTasks(
            receipt,
            signal,
            recordId ? [[recordId, id]] : [],
          ),
        prepare: async (mutationId, signal) => {
          const current = await this.current(id, signal, recordId);
          recordId = current.record.id;
          const next = mutate(current.task, current.model);
          if (next === current.task) return { value: current.task };
          const rolling = await this.rollingCreates(
            next,
            current.model,
            this.cache.get(id)!.typeName,
            signal,
          );
          rollingWarnings = rolling.warnings;
          if (!rolling.ops.length)
            return () =>
              this.client.update(
                current.record,
                taskChanges(current.record, current.task, next),
                {
                  mutationId,
                  signal,
                  wait: "pending",
                  include: { body: true, document: true, effective: true },
                },
              );
          const ops = [
            this.client.updateOp(
              current.record,
              taskChanges(current.record, current.task, next),
            ),
            ...rolling.ops,
          ];
          return async () =>
            this.client.submit(ops, {
              mutationId,
              signal,
              wait: "pending",
              include: { body: true, document: true, effective: true },
            });
        },
        confirmed: async (_receipt, signal) => {
          if (!recordId)
            throw new Error(
              "The confirmed task identity cannot be resolved. Refresh before continuing.",
            );
          const task = await this.readSavedTask(recordId, signal);
          if (task.occurrenceMaterialization === "rolling") this.retireIndex();
          this.emit("data");
          return rollingWarnings.length
            ? { ...task, operationWarnings: rollingWarnings }
            : task;
        },
      },
      this.scope.signal,
    );
  }

  editCalendar(id: string, edit: CalendarTaskEdit) {
    return this.mutateTask(
      id,
      JSON.stringify(["task:calendar", id, edit]),
      (task, model) => model.editCalendar(task, edit),
    );
  }

  update(
    id: string,
    input: UpdateTaskInput,
    options: { expectedRevision?: number | string } = {},
  ) {
    return this.mutateTask(
      id,
      JSON.stringify([
        "task:update",
        id,
        input,
        ...(options.expectedRevision === undefined
          ? []
          : [options.expectedRevision]),
      ]),
      (task, model) => {
        if (
          options.expectedRevision !== undefined &&
          task.revision !== options.expectedRevision &&
          task.recordVersion !== options.expectedRevision
        )
          throw new TaskRevisionChangedError(
            "The task changed after creation.",
          );
        return model.update(task, input, { now: new Date().toISOString() });
      },
    );
  }
  async updateMany(updates: readonly { id: string; input: UpdateTaskInput }[]) {
    const out: Task[] = [];
    for (const update of updates)
      out.push(await this.update(update.id, update.input));
    return out;
  }

  toggle(
    id: string,
    occurrenceDate?: string,
    completed?: boolean,
  ): Promise<Task> {
    return this.transitionTask(id, "toggle", occurrenceDate, completed);
  }

  skip(id: string, occurrenceDate: string, skipped?: boolean): Promise<Task> {
    return this.transitionTask(id, "skip", occurrenceDate, undefined, skipped);
  }

  private transitionTask(
    id: string,
    action: "toggle" | "skip",
    occurrenceDate?: string,
    completed?: boolean,
    skipped?: boolean,
  ): Promise<Task> {
    const targets = new Map<string, string>();
    const original = this.cache.get(id)?.recordId;
    const warnings: string[] = [];
    return this.mutations.runRecord(
      {
        recordIds: () => [...targets.keys()],
        guardPreparation: this.guardTaskModel,
        ack: (receipt, signal) =>
          this.acknowledgeTasks(receipt, signal, targets),
        key: JSON.stringify([
          "task:transition",
          id,
          action,
          occurrenceDate,
          completed,
          ...(skipped === undefined ? [] : [skipped]),
        ]),
        prepare: async (mutationId, signal) => {
          const current = await this.current(id, signal, original);
          const now = new Date().toISOString();
          targets.set(current.record.id, id);
          const ops: wire.Op[] = [];
          if (current.task.recurrenceParent && current.task.occurrenceDate) {
            const summaries = [...this.cache.values()].map(
              (entry) => entry.task,
            );
            const reference = findOccurrenceParent(summaries, current.task);
            if (!reference || reference.id === id)
              throw new Error(
                "invalid_recurrence_parent: The occurrence parent could not be resolved.",
              );
            const parent = await this.current(reference.id, signal);
            if (
              this.cache.get(id)!.typeName !==
              this.cache.get(reference.id)!.typeName
            )
              throw new Error(
                "A materialized occurrence and its parent must use the same TaskNotes implementation type.",
              );
            if (
              (action === "toggle" && current.task.completed === completed) ||
              (action === "skip" && current.task.skipped === skipped)
            )
              return { value: current.task };
            const transition = parent.model.transitionMaterializedOccurrence(
              current.task,
              parent.task,
              action,
              { now },
            );
            targets.set(parent.record.id, parent.task.id);
            ops.push(
              this.client.updateOp(
                current.record,
                taskChanges(
                  current.record,
                  current.task,
                  transition.occurrence,
                ),
              ),
              this.client.updateOp(
                parent.record,
                taskChanges(parent.record, parent.task, transition.parent),
              ),
            );
            if (transition.materializeNextDate) {
              const nextId = await occurrenceRecordId(
                parent.task.id,
                transition.materializeNextDate,
              );
              const existing = summaries.filter(
                (task) =>
                  findOccurrenceParent([parent.task], task)?.id ===
                  parent.task.id,
              );
              const next = await parent.model.materializeOccurrence(
                transition.parent,
                transition.materializeNextDate,
                existing,
                { id: nextId, now },
                (path) => this.template(path, signal),
              );
              warnings.push(...next.warnings);
              if (next.created) {
                const task = await this.availableTaskPath(next.task, signal);
                targets.set(nextId, task.id);
                ops.push(
                  createRecordOp(
                    nextId,
                    this.cache.get(reference.id)!.typeName,
                    task,
                  ),
                );
              }
            }
          } else {
            if (
              action === "toggle" &&
              completed !== undefined &&
              taskCompletion(current.task, occurrenceDate) === completed
            )
              return { value: current.task };
            const next =
              action === "toggle"
                ? current.model.toggle(current.task, {
                    now,
                    currentDate: occurrenceDate,
                  })
                : current.model.skip(current.task, {
                    now,
                    currentDate: occurrenceDate,
                    skipped,
                  });
            if (next === current.task) return { value: current.task };
            ops.push(
              this.client.updateOp(
                current.record,
                taskChanges(current.record, current.task, next),
              ),
            );
          }
          signal.throwIfAborted();
          // Related task updates and the requested next occurrence are one atomic
          // native mutation, not a partially acknowledged multi-request cascade.
          return async () =>
            this.client.submit(ops, {
              mutationId,
              signal,
              wait: "pending",
              include: { body: true, document: true, effective: true },
            });
        },
        confirmed: async (_receipt, signal) => {
          const tasks = await Promise.all(
            [...targets].map(([nativeId]) =>
              this.readSavedTask(nativeId, signal),
            ),
          );
          if (!tasks[0])
            throw new Error(
              "The original native transition target was not retained.",
            );
          this.emit("data");
          return warnings.length
            ? { ...tasks[0], operationWarnings: warnings }
            : tasks[0];
        },
      },
      this.scope.signal,
    );
  }
  async materializeOccurrence(
    parentId: string,
    occurrenceDate: string,
    overrides?: OccurrenceOverrides,
  ): Promise<MaterializeOccurrenceResult> {
    const owner = this.scope.signal;
    const parentRecord = this.cache.get(parentId)?.recordId;
    owner.throwIfAborted();
    const recordId = await occurrenceRecordId(parentId, occurrenceDate);
    owner.throwIfAborted();
    let warnings: string[] = [];
    return this.mutations.runRecord<MaterializeOccurrenceResult>(
      {
        recordIds: () => [recordId],
        ack: (receipt, signal) =>
          this.acknowledgeTasks(receipt, signal, [[recordId, recordId]]),
        key: JSON.stringify(["task:materialize", parentId, occurrenceDate]),
        guardPreparation: this.guardTaskModel,
        prepare: async (mutationId, signal) => {
          const parent = await this.current(parentId, signal, parentRecord);
          const existing = [...this.cache.values()]
            .map((value) => value.task)
            .filter(
              (task) =>
                findOccurrenceParent([parent.task], task)?.id === parentId,
            );
          const result = await parent.model.materializeOccurrence(
            parent.task,
            occurrenceDate,
            existing,
            { id: recordId, now: new Date().toISOString(), overrides },
            (path) => this.template(path, signal),
          );
          if (!result.created)
            return {
              value: {
                ...result,
                task: (await this.current(result.task.id, signal)).task,
              },
            };
          const created = await this.availableTaskPath(result.task, signal);
          warnings = result.warnings;
          return () =>
            this.client.create(
              {
                id: recordId,
                type: this.cache.get(parentId)!.typeName,
                path: created.path,
                frontmatter: created.frontmatter as Record<string, PlainValue>,
                body: created.body,
              },
              {
                mutationId,
                signal,
                wait: "pending",
                include: { body: true, document: true, effective: true },
              },
            );
        },
        confirmed: async (_r, signal) => {
          const task = await this.readSavedTask(recordId, signal);
          this.emit("data");
          return { task, created: true, warnings };
        },
      },
      this.scope.signal,
    );
  }
  startTimeTracking(id: string, description?: string) {
    return this.mutateTask(
      id,
      JSON.stringify(["task:track", id, description]),
      (task, model) =>
        model.startTimeTracking(task, {
          now: new Date().toISOString(),
          description,
        }),
    );
  }
  stopTimeTracking(id: string) {
    return this.mutateTask(
      id,
      JSON.stringify(["task:stop", id]),
      (task, model) =>
        model.stopTimeTracking(task, { now: new Date().toISOString() }),
    );
  }
  replaceTimeEntries(id: string, entries: TaskTimeEntry[]) {
    return this.mutateTask(
      id,
      JSON.stringify(["task:entries", id, entries]),
      (task, model) =>
        model.replaceTimeEntries(task, entries, {
          now: new Date().toISOString(),
        }),
    );
  }
  removeTimeEntry(id: string, index: number) {
    return this.mutateTask(
      id,
      JSON.stringify(["task:remove-entry", id, index]),
      (task, model) =>
        model.removeTimeEntry(task, index, { now: new Date().toISOString() }),
    );
  }
  async setArchived(id: string, archived: boolean): Promise<Task> {
    return this.writeArchive(id, archived, this.cache.get(id)?.recordId);
  }

  private writeArchive(
    id: string,
    archived: boolean,
    recordId?: string,
  ): Promise<Task> {
    const owner = this.scope.signal;
    const result = this.archiveTail.then(() =>
      this.archiveTaskRecord(id, archived, recordId, owner),
    );
    this.archiveTail = result.catch(() => {});
    return result;
  }

  private async archiveTaskRecord(
    id: string,
    archived: boolean,
    recordId: string | undefined,
    owner: AbortSignal,
  ): Promise<Task> {
    // The authority forbids naming the record twice in one batch. Confirm the
    // guarded rename (including link updates) before changing the task's flag.
    recordId = await this.mutations.run(
      {
        key: JSON.stringify(["task:archive-move", id, archived]),
        guardPreparation: this.guardTaskModel,
        prepare: async (mutationId, signal) => {
          const { record, task, model } = await this.current(
            id,
            signal,
            recordId,
          );
          recordId = record.id;
          const destination = model.archiveDestination(task, archived);
          if (!destination) return { value: record.id };
          return () =>
            this.trackArchive(
              this.client.submit(
                [
                  {
                    kind: "rename",
                    id: record.id,
                    from: record.path,
                    to: destination,
                    ifRevision: record.revision,
                    updateRefs: true,
                  },
                ],
                { mutationId, signal },
              ),
              { taskId: id, archived, recordId: record.id },
            );
        },
        confirmed: async () => recordId!,
      },
      owner,
    );
    return await this.mutations.runRecord(
      {
        recordIds: () => [recordId!],
        ack: (receipt, signal) =>
          this.acknowledgeTasks(receipt, signal, [[recordId!, id]]),
        key: JSON.stringify(["task:archive", id, archived]),
        guardPreparation: this.guardTaskModel,
        prepare: async (mutationId, signal) => {
          const { record, task, model } = await this.current(
            id,
            signal,
            recordId,
          );
          if (model.archiveDestination(task, archived))
            throw collectionChanged();
          if (task.archived === archived) return { value: task };
          const next = model.update(
            task,
            { archived },
            { now: new Date().toISOString() },
          );
          return () =>
            this.trackArchive(
              this.client.update(
                record,
                {
                  ...taskChanges(record, task, next),
                  requireLive: true,
                },
                {
                  mutationId,
                  signal,
                  wait: "pending",
                  include: { body: true, document: true, effective: true },
                },
              ),
              { taskId: id, archived, recordId: record.id },
            );
        },
        confirmed: async (_receipt, signal) => {
          const saved = await this.readSavedTask(recordId!, signal);
          this.emit("data");
          return saved;
        },
      },
      owner,
    );
  }

  private async trackArchive(
    write: Promise<Write>,
    intent: ArchiveIntent,
  ): Promise<Write> {
    const result = await write;
    const { receipt } = result;
    if (
      receipt.state === "pending" ||
      (receipt.state === "rejected" &&
        receipt.problem?.code === "invalid_request")
    ) {
      this.archiveWrites.set(receipt.mutation, intent);
      this.emit("status");
    }
    return result;
  }
  async delete(
    id: string,
    options: { authorityRequestId?: string; expectedRevision?: number } = {},
  ): Promise<void> {
    const owner = this.scope.signal;
    let recordId = this.cache.get(id)?.recordId;
    try {
      owner.throwIfAborted();
      if (options.authorityRequestId) {
        await this.ensureIndex();
        const original = await this.ledgerRecords(
          options.authorityRequestId,
          owner,
        );
        recordId = original.length === 1 ? original[0] : undefined;
      } else {
        const resolved = await this.resolveTaskRecordId(id, owner);
        owner.throwIfAborted();
        if (!resolved) return;
        recordId ??= resolved;
      }
      owner.throwIfAborted();
    } catch (reason) {
      if (
        !options.authorityRequestId &&
        owner.aborted &&
        reason === owner.reason
      )
        throw new TaskDeletionNotStartedError(
          "Deletion paused before submission.",
          {
            cause: reason,
          },
        );
      throw reason;
    }
    await this.mutations.runRecord(
      {
        recordIds: () => (recordId ? [recordId] : []),
        ack: (receipt, signal) =>
          this.acknowledgeTasks(
            receipt,
            signal,
            recordId ? [[recordId, id]] : [],
          ),
        key: JSON.stringify(["task:delete", id]),
        guardPreparation: this.guardTaskModel,
        requestId: options.authorityRequestId,
        prepare: async (mutationId, signal) => {
          const current = await this.current(id, signal, recordId);
          if (
            options.expectedRevision !== undefined &&
            current.task.revision !== options.expectedRevision
          )
            throw new TaskRevisionChangedError(
              "The task changed after creation.",
            );
          recordId = current.record.id;
          return () =>
            this.client.delete(current.record, {
              ifRevision: current.record.revision,
              mutationId,
              signal,
              wait: "pending",
            });
        },
        confirmed: async (_receipt, signal) => {
          if (!recordId)
            throw new Error(
              "The original deletion identity is unavailable; preserve its recovery request.",
            );
          const epoch = this.recordEpoch(recordId);
          const record = await this.client.find(recordId, { signal });
          signal.throwIfAborted();
          if (record)
            throw new Error(
              "The original native record is still present after deletion.",
            );
          if (epoch === this.recordEpoch(recordId)) {
            if (this.cache.get(id)?.recordId === recordId)
              this.cache.delete(id);
            this.conflictedRecords.delete(recordId);
            this.taskWriteCommitted(recordId, "remove");
          } else this.queueWriteRereads([recordId]);
          this.emit("data");
        },
      },
      this.scope.signal,
    );
  }

  todayTaskCounts(today: string, hidden?: readonly string[]) {
    return this.indexReady ? this.cache.todayCounts(today, hidden) : null;
  }

  projectShortcuts() {
    return this.indexReady ? this.cache.projectShortcuts() : [];
  }

  /**
   * Unlike the counts, this keeps answering from the last loaded metadata
   * while a change notice waits for its index read: a timer that vanished
   * between those two would look stopped.
   */
  runningTimers() {
    return this.hasLoadedIndex
      ? runningTimers([...this.cache.values()].map(({ task }) => task))
      : null;
  }

  cachedInboxCount(view: TaskView, hidden?: readonly string[]): number | null {
    const entry = this.inboxCounts.get(view.key);
    if (
      entry?.documentId !== view.documentId ||
      entry.revision !== view.source.revision
    )
      return null;
    if (!hidden?.length || !entry.count) return entry.count;
    // Eviction may leave only the scalar count. Never guess whether the
    // hidden task belonged to this particular saved Base.
    const slot = this.viewExecutions.get(view.key);
    if (
      !slot?.execution ||
      slot.execution.hasMore ||
      slot.signature !==
        this.viewExecutionSignature(view, this.timezone ?? runtimeTimezone())
    )
      return null;
    const excluded = new Set(hidden);
    return slot.execution.rows.reduce(
      (count, { task }) => count + Number(!excluded.has(task.id)),
      0,
    );
  }

  navigationTaskCounts(today: string, hidden?: readonly string[]) {
    return this.indexReady ? this.cache.navigationCounts(today, hidden) : null;
  }

  async stats() {
    const signal = this.signal();
    await this.ensureIndex();
    signal.throwIfAborted();
    return connectedTaskStats(this.cache.values());
  }
  async taskConfiguration() {
    const signal = this.signal();
    await this.initialize({ deferTaskIndex: true });
    signal.throwIfAborted();
    // Capture still uses the primary provider's defaults. The collection-wide
    // settings port has no provider selector; do not imply those settings can
    // safely edit an arbitrary first type in a multi-provider collection.
    return this.providers[0]!.model.configuration();
  }
  async taskModelSettingsAccess() {
    const signal = this.signal();
    await this.initialize({ deferTaskIndex: true });
    signal.throwIfAborted();
    if (this.providers.length !== 1)
      return {
        writable: false as const,
        source: "Multiple task type definitions",
        reason:
          "This collection has several task types. Edit each type's settings in mdbase.",
      };
    const source = this.providers[0]!.sourcePath;
    if (!this.client.hello.grant.capabilities.includes("definitions.manage"))
      return {
        writable: false as const,
        source,
        reason: "Task model settings need definition management access.",
      };
    try {
      await this.client.resources.get(source, { signal });
      signal.throwIfAborted();
      return {
        writable: true as const,
        source,
        appSettings: appSettingsAccess(
          this.settingsType,
          this.settings.getSnapshot(),
        ),
      };
    } catch (reason) {
      if (reason instanceof MdbaseError && reason.code === "forbidden")
        return {
          writable: false as const,
          source,
          reason: "Task model settings need definition access.",
        };
      throw reason;
    }
  }
  async updateTaskModelSettings(patch: TaskModelSettingsPatch) {
    const owner = this.scope.signal;
    owner.throwIfAborted();
    await this.initialize({ deferTaskIndex: true });
    owner.throwIfAborted();
    if (this.providers.length !== 1)
      throw new Error(
        "This collection has several task types. Edit each type's settings in mdbase.",
      );
    const source = this.providers[0]!.sourcePath;
    const split = splitTaskModelSettingsPatch(
      patch,
      this.providers[0]!.model.configuration(),
    );
    const typePatch = split.type;
    if (typePatch.statuses || typePatch.priorities) {
      // A status or priority tasks still hold stays until they are moved off
      // it: removing it would put those tasks outside the type's schema.
      await this.ensureIndex();
      owner.throwIfAborted();
      const current = this.providers[0]!.model.configuration();
      const inUse = taskNotesVocabularyInUse(
        [...this.cache.values()].map(({ task }) => task),
        {
          statuses: current.statuses.map(({ value }) => value),
          priorities: current.priorities.map(({ value }) => value),
        },
        typePatch,
      );
      if (inUse) throw inUse;
    }
    // App behaviour goes to the settings record, never to the binding. It is
    // saved first: a conflict there stops the save before anything is written.
    if (Object.keys(split.app).length) {
      const prepared = await this.settings.current(this.signal());
      const access = appSettingsAccess(this.settingsType, prepared);
      if (!access.writable) throw new Error(access.reason);
      await saveAppSettings(
        this.settings,
        taskNotesSettingsChanges(split.app, prepared.frontmatter),
        prepared,
      );
      this.invalidateRemoteData();
      await this.initialize({ deferTaskIndex: true });
      owner.throwIfAborted();
    }
    await this.mutations.run(
      {
        key: JSON.stringify(["task:settings", typePatch]),
        prepare: async (mutationId, signal) => {
          const providers = await nextTaskProviders(this.client, signal);
          if (providers.length !== 1 || providers[0]!.sourcePath !== source)
            throw new Error(
              "Task type selection changed. Reload before editing its settings.",
            );
          const resource = await this.client.resources.get(source, { signal });
          if (resource.text === undefined)
            throw new Error("The replica did not supply the task type source.");
          const parsed = parseFrontmatter(resource.text);
          const patched = editTaskNotesType(parsed.frontmatter, (definition) =>
            patchTaskNotesMdbaseTypeSettings(definition, typePatch),
          );
          // Nothing the type keeps changed: leave its revision alone.
          if (serializeMarkdownDocument(patched, parsed.body) === resource.text)
            return { value: undefined };
          // The type is being written anyway, so it leaves with one
          // vocabulary: a hand edit can make its schema and its binding
          // list different statuses, and the authority then refuses tasks
          // the app offers.
          const text = serializeMarkdownDocument(
            editTaskNotesType(patched, reconcileTaskNotesMdbaseTypeVocabulary),
            parsed.body,
          );
          return () =>
            this.client.resources.put(source, text, {
              baseRevision: resource.revision,
              mutationId,
              signal,
            });
        },
        confirmed: async (_r, signal) => {
          this.retireModel();
          this.retireIndex();
          this.retireViews();
          // The feed can deliver this write while its confirmed model is being
          // read. Reread the latest generation under the same receipt deadline.
          await this.readCurrentGeneration(
            signal,
            "modelGeneration",
            () => this.initializeModel(signal),
            "on-conflict",
          );
        },
      },
      this.scope.signal,
    );
    this.emit("data");
    return this.taskConfiguration();
  }

  async cachedViews() {
    const catalog = structuredClone(this.viewCatalog);
    const writable = this.hasViewSourceGrant("records.edit");
    for (const document of catalog) {
      document.source.writable = writable;
      for (const view of document.views) view.source.writable = writable;
    }
    return catalog;
  }
  async listViews(): Promise<TaskViewDocument[]> {
    const signal = this.lifetimeSignal();
    if (this.catalogReady) {
      await this.ensureModel();
      if (this.catalogReady) return this.cachedViews();
    }
    return this.discoverNativeViews(signal);
  }
  /** The replica keeps ONE discovery cursor per session, and a new discovery
   * replaces it: the older pass's next page is refused as stale. Discovery
   * also pages through every record, so on a relayed collection one pass is
   * many round trips. Overlapping callers (navigation, its refresh when the
   * change watch starts, a view execution after invalidation) therefore join
   * the pass in flight rather than retiring each other until the foreground
   * budget expires (#449). A change to the view generation retires the pass. */
  private async discoverNativeViews(
    signal: AbortSignal,
  ): Promise<TaskViewDocument[]> {
    for (;;) {
      signal.throwIfAborted();
      if (!this.discovery) {
        const pending = this.runNativeDiscovery(signal).finally(() => {
          if (this.discovery?.pending === pending) this.discovery = null;
        });
        this.discovery = { pending, signal };
      }
      const run = this.discovery;
      try {
        const catalog = await untilAborted(run.pending, signal);
        signal.throwIfAborted();
        return structuredClone(catalog);
      } catch (reason) {
        signal.throwIfAborted();
        // A shared pass belongs to its initiating caller. Only that caller's
        // abort lets another caller start a pass under its own deadline;
        // refusals and channel loss reach every caller unchanged.
        if (
          !run.signal.aborted ||
          (reason !== run.signal.reason &&
            (!(reason instanceof MdbaseError) || reason.code !== "cancelled"))
        )
          throw reason;
        if (this.discovery === run) this.discovery = null;
      }
    }
  }
  private async runNativeDiscovery(
    signal: AbortSignal,
  ): Promise<TaskViewDocument[]> {
    return this.readCurrentGeneration(signal, "viewGeneration", async () => {
      // A fixed number of requests: one foreground deadline.
      await this.initializeModel(this.requestSignal(signal));
      const revision = this.viewGeneration;
      const descriptors = new Map<string, AppBasesDescriptor>();
      const documents = new Map<string, TaskViewDocument>();
      const timezone = this.timezone ?? runtimeTimezone();
      const unreadable: UnreadableViewSource[] = [];
      for await (const views of iterateNativeDiscovery(async (continuation) => {
        // Each page is one relayed round trip with its own deadline; the
        // number of pages grows with the collection's size (#436).
        const request = {
          captureTimezone: timezone,
          limit: 128,
          continuation,
          // One malformed view file must not hide every view. A replica that
          // grants `bases-discovery-unreadable-v1` skips and names it; an
          // older SDK or replica refuses the discovery as before.
          reportUnreadable: true,
        };
        const result = await this.client.listAppBasesViews(request, {
          signal: this.requestSignal(signal),
        });
        if (result.kind === "refusal") throw new MdbaseError(result.problem);
        unreadable.push(...unreadableViewSources(result));
        return result;
      }, signal)) {
        if (revision !== this.viewGeneration) throw collectionChanged();
        for (const descriptor of views) {
          const key = taskViewKey(
            descriptor.record,
            String(descriptor.ordinal),
          );
          descriptors.set(key, structuredClone(descriptor));
          let document = documents.get(descriptor.record);
          if (!document) {
            document = {
              id: descriptor.record,
              name: descriptor.path,
              source: {
                path: descriptor.path,
                revision: descriptor.sourceRevision,
                format: "obsidian.base",
                writable: this.hasViewSourceGrant("records.edit"),
              },
              views: [],
            };
            documents.set(descriptor.record, document);
          }
          document.views.push({
            key,
            declaration: {
              recordId: descriptor.record,
              path: descriptor.path,
              revision: descriptor.sourceRevision,
              ordinal: descriptor.ordinal,
              name: descriptor.name,
            },
            documentId: descriptor.record,
            documentName: descriptor.path,
            id: String(descriptor.ordinal),
            name: descriptor.name ?? "",
            properties: [],
            source: { ...document.source },
            presentation: {
              type: normalizePresentationType(descriptor.viewType),
              mappings: {},
              options: {},
            },
          });
        }
      }
      for (const source of unreadable) {
        if (documents.has(source.record)) continue;
        documents.set(source.record, {
          id: source.record,
          name: source.path,
          source: {
            path: source.path,
            revision: source.sourceRevision,
            format: "obsidian.base",
            writable: this.hasViewSourceGrant("records.edit"),
          },
          views: [],
          unreadable: { reason: source.reason, detail: source.detail },
        });
      }
      signal.throwIfAborted();
      if (revision !== this.viewGeneration) throw collectionChanged();
      for (const document of documents.values())
        this.sourceRecords.set(document.source.path, document.id);
      this.catalogReady = true;
      this.nativeViews = descriptors;
      this.viewCatalog = [...documents.values()];
      const live = new Set(
        this.viewCatalog.flatMap((document) =>
          document.views.map((view) => view.key),
        ),
      );
      for (const key of this.viewExecutions.keys())
        if (!live.has(key)) this.viewExecutions.delete(key);
      return this.viewCatalog;
    });
  }
  private viewExecutionSignature(view: TaskView, timezone: string): string {
    return JSON.stringify([timezone, view]);
  }
  async cachedViewExecution(view: TaskView): Promise<TaskViewExecution | null> {
    this.signal().throwIfAborted();
    const slot = this.viewExecutions.get(view.key);
    if (
      !slot?.execution ||
      slot.signature !==
        this.viewExecutionSignature(view, this.timezone ?? runtimeTimezone())
    )
      return null;
    // Cached rows are display-only; they never certify a live native cut or
    // permit manual ordering while the new execution is being loaded.
    return { ...structuredClone(slot.execution), stale: true };
  }
  private nativeSourceDescriptor(path: string): AppBasesDescriptor {
    const matches = [...this.nativeViews.values()].filter(
      (view) => view.path === path,
    );
    const descriptor = matches[0];
    if (!descriptor)
      throw nativeUnsupported(
        "Refresh the native view catalog before reading this source.",
      );
    if (
      matches.some(
        (view) =>
          view.record !== descriptor.record ||
          view.sourceRevision !== descriptor.sourceRevision,
      )
    )
      throw new Error("Native view path has ambiguous source identities.");
    return structuredClone(descriptor);
  }
  private nativeSourceId(path: string): string | undefined {
    // Discovery ambiguity still refuses writes. A remembered actual record is
    // used only when its obsolete descriptors were cleared by our local edit.
    if ([...this.nativeViews.values()].some((view) => view.path === path))
      return this.nativeSourceDescriptor(path).record;
    return this.sourceRecords.get(path);
  }
  private async readNativeSource(
    descriptor: AppBasesDescriptor,
    signal: AbortSignal,
    timezone = this.timezone ?? runtimeTimezone(),
  ) {
    signal.throwIfAborted();
    await this.initialize({ deferTaskIndex: true });
    const revision = this.dataRevision;
    const result = await this.client.readAppBasesViewSource(
      { ...nativeViewSelection(descriptor), captureTimezone: timezone },
      { signal },
    );
    if (result.kind === "refusal") throw new MdbaseError(result.problem);
    if (
      result.view.record !== descriptor.record ||
      result.view.path !== descriptor.path ||
      result.view.sourceRevision !== descriptor.sourceRevision ||
      result.view.ordinal !== descriptor.ordinal
    )
      throw new Error("Native view READ changed its selected source identity.");
    signal.throwIfAborted();
    this.assertCurrentData(revision);
    return result;
  }
  private hasViewSourceGrant(capability: "records.edit" | "records.delete") {
    const grant = this.client.hello.grant;
    return (
      grant.role !== "viewer" &&
      grant.capabilities.includes("collection.read") &&
      grant.capabilities.includes(capability) &&
      grant.fileFolders === undefined
    );
  }
  private requireViewSourceGrant(
    capability: "records.edit" | "records.delete",
  ) {
    if (!this.hasViewSourceGrant(capability))
      throw nativeUnsupported(
        "This session does not provide the required full-scope view-source grant.",
      );
  }
  private forgetNativeSource(record: string) {
    this.viewGeneration++;
    this.catalogReady = false;
    this.viewCatalog = this.viewCatalog.filter(
      (document) => document.id !== record,
    );
    for (const [key, descriptor] of this.nativeViews) {
      if (descriptor.record === record) this.nativeViews.delete(key);
    }
    this.emit("data");
  }
  private nativeView(view: TaskView): AppBasesDescriptor {
    const descriptor = this.nativeViews.get(view.key);
    if (
      !descriptor ||
      descriptor.record !== view.documentId ||
      String(descriptor.ordinal) !== view.id ||
      descriptor.path !== view.source.path ||
      descriptor.sourceRevision !== view.source.revision ||
      (view.declaration !== undefined &&
        (view.declaration.recordId !== descriptor.record ||
          view.declaration.path !== descriptor.path ||
          view.declaration.revision !== descriptor.sourceRevision ||
          view.declaration.ordinal !== descriptor.ordinal ||
          view.declaration.name !== descriptor.name))
    )
      throw nativeUnsupported(
        "Refresh the native view catalog before selecting this source.",
      );
    return structuredClone(descriptor);
  }
  private async executeNativeView(
    view: TaskView,
    signal: AbortSignal,
    window?: AppBasesWindow,
    repairDefaults = true,
  ): Promise<TaskViewExecution> {
    return this.readCurrentGeneration(signal, "dataRevision", async () => {
      await this.initializeModel(this.requestSignal(signal));
      signal.throwIfAborted();
      // A data push can invalidate discovery before the selected view reloads.
      // Rediscover through the original client, then enforce the same exact
      // source identity; never execute a retained descriptor as a stale fallback.
      if (!this.catalogReady) await this.discoverNativeViews(signal);
      signal.throwIfAborted();
      const revision = this.dataRevision;
      const descriptor = this.nativeView(view);
      const timezone = this.timezone ?? runtimeTimezone();
      const signature = this.viewExecutionSignature(view, timezone);
      const minute = this.lastViewMinute;
      const previous = this.viewExecutions.get(view.key);
      const slot = {
        signature,
        execution:
          previous?.signature === signature ? previous.execution : null,
      };
      this.viewExecutions.set(view.key, slot);
      const selected = await this.readNativeSource(
        descriptor,
        this.requestSignal(signal),
        timezone,
      );
      this.assertCurrentData(revision);
      const request = {
        ...nativeViewSelection(descriptor),
        hints: new Map<string, string>(),
        captureTimezone: timezone,
        ...(window === undefined ? {} : { window }),
      };
      // Summaries read only these properties, and edits re-read the whole
      // document, so the execution READ projects them instead of one get per row.
      const rowProperties = [
        ...new Set([
          "title",
          ...[...this.models.values()].flatMap((model) =>
            model.summaryFields(),
          ),
        ]),
      ];
      // Not a literal: the self-hosted direct SDK's request type predates it.
      const projectedRequest = { ...request, rowProperties };
      let result: Awaited<ReturnType<typeof this.client.executeAppBases>>;
      try {
        result = await this.client.executeAppBases(projectedRequest, {
          signal: this.requestSignal(signal),
        });
      } catch (error) {
        // Connected computers running Connect before 0.2.13 lack
        // bases-row-properties-v1; the SDK refuses locally before any READ.
        // Remove with readNativeRows once those daemons are unsupported.
        if (
          !isMdbaseError(error, "upgrade_required") ||
          error.reason !== "bases_row_properties_unsupported"
        )
          throw error;
        result = await this.client.executeAppBases(request, {
          signal: this.requestSignal(signal),
        });
      }
      if (result.kind === "refusal") {
        if (
          repairDefaults &&
          result.problem.reason === "view_unsupported_construct" &&
          result.problem.message === "base_display_order_missing" &&
          view.presentation?.type.startsWith("tasknotes.") &&
          this.hasViewSourceGrant("records.edit") &&
          view.declaration
        ) {
          const document = materializeDefaultViewOrder(
            {
              ...view.source,
              recordId: descriptor.record,
              format: "obsidian.base",
              document: selected.source,
            },
            view.declaration,
          );
          if (document !== null) {
            await this.updateViewSource(
              {
                path: descriptor.path,
                document,
                ifRevision: descriptor.sourceRevision,
              },
              true,
            );
            const documents = await this.discoverNativeViews(signal);
            const refreshed = documents
              .flatMap((document) => document.views)
              .find((candidate) => candidate.key === view.key);
            if (refreshed)
              return this.executeNativeView(refreshed, signal, window, false);
          }
        }
        throw new MdbaseError(result.problem);
      }
      if (
        result.view.record !== descriptor.record ||
        result.view.sourceRevision !== descriptor.sourceRevision ||
        result.view.ordinal !== descriptor.ordinal ||
        result.view.path !== descriptor.path
      )
        throw new Error(
          "Native execution changed its selected source identity.",
        );
      const metadata = nativePresentation(
        selected.source,
        result.view,
        result.columns,
      );
      if (result.groups.length && metadata.groupProperty === undefined)
        throw nativeUnsupported(
          "The native grouped view did not declare its group property.",
        );
      const values = nativeRowValues(
        result.columns,
        result.rows,
        result.groups,
        metadata.groupProperty,
      );
      const records: NativeRowRecord[] =
        projectedNativeRows(result.rows) ??
        (
          await readNativeRows(
            result.rows,
            (id, current) =>
              this.client.get(id, {
                include: { effective: true },
                signal: current,
              }),
            signal,
          )
        ).map((record) => ({
          id: record.id,
          path: record.path,
          revision: record.revision,
          types: record.types,
          frontmatter: record.effective ?? record.frontmatter,
        }));
      signal.throwIfAborted();
      this.assertCurrentData(revision);
      const totalCount = result.window?.totalMatchedRows ?? result.rows.length;
      let rowIndex = 0;
      const normalized = normalizeViewExecution(
        {
          ...view,
          properties: metadata.properties,
          presentation: metadata.presentation,
        },
        {
          results: records.map((record, index) => ({
            path: record.path,
            effectiveFrontmatter: record.frontmatter,
            types: [...record.types],
            values: values[index]!,
          })),
          meta: {
            totalCount,
            hasMore:
              result.window !== undefined &&
              result.window.offset + result.rows.length < totalCount,
            groups: result.groups.map((group, index) => ({
              values: { [metadata.groupProperty!]: nativeCellValue(group.key) },
              count:
                result.window?.groupPlacements[index]?.totalGroupRows ??
                group.rowIndices.length,
              summaries: {},
            })),
          },
        },
        () => nextTaskSummary(records[rowIndex++]!, this.models),
      );
      // Native rows come straight from the replica, one per file, so they need
      // the same uniqueness check as the index before they are shown (#630).
      const conflict = duplicatePortableTaskIdentity(
        normalized.rows.map(({ task }) => task),
      );
      if (conflict) throw this.refuseDuplicateIdentity(conflict);
      if (this.viewExecutions.get(view.key) === slot) {
        slot.execution = normalized;
        if (this.viewExecutions.set(view.key, slot))
          slot.execution = structuredClone(normalized);
        if (
          starterViewKind(view) === "inbox" &&
          !normalized.hasMore &&
          minute === this.lastViewMinute
        ) {
          // A Base can filter on inline tags or arbitrary user-authored rules.
          // Only its decoded task rows can certify the Inbox badge.
          const previous = this.cachedInboxCount(view);
          this.inboxCounts.set(view.key, {
            documentId: view.documentId,
            revision: view.source.revision,
            count: normalized.rows.length,
          });
          if (previous !== normalized.rows.length) this.notify("status");
        }
      }
      return normalized;
    });
  }
  /** A view may have to rediscover first (any data event retires the
   * catalog), so it is lifetime-owned and every request has its own deadline. */
  async executeView(view: TaskView): Promise<TaskViewExecution> {
    return this.executeNativeView(view, this.lifetimeSignal());
  }
  async *iterateView(
    view: TaskView,
    options: { signal?: AbortSignal; cumulative?: boolean } = {},
  ): AsyncIterable<TaskViewExecution> {
    const signal = this.lifetimeSignal(options.signal);
    if (!options.cumulative) {
      yield await this.executeNativeView(view, signal);
      return;
    }
    const first = await this.executeNativeView(view, signal, {
      offset: 0,
      limit: 200,
    });
    yield first;
    if (first.hasMore) {
      // Independent window requests are not leases. Replace, never append a
      // different cut: the full-load result is one complete native execution.
      yield await this.executeNativeView(view, signal);
    }
  }
  async readViewSource(path: string): Promise<TaskViewSourceDocument> {
    const result = await this.readNativeSource(
      this.nativeSourceDescriptor(path),
      this.signal(),
    );
    return {
      recordId: result.view.record,
      path: result.view.path,
      format: "obsidian.base",
      revision: result.view.sourceRevision,
      document: result.source,
    };
  }
  async createViewSource(
    input: CreateTaskViewSourceInput,
  ): Promise<TaskViewSourceDocument> {
    this.signal().throwIfAborted();
    const format =
      input.format ??
      (input.path ? viewSourceFormat(input.path) : "obsidian.base");
    const path =
      input.path ?? newViewSourcePath(format, input.name ?? "New view");

    if (
      format !== "obsidian.base" ||
      viewSourceFormat(path) !== "obsidian.base"
    )
      throw nativeUnsupported(
        "This native session supports only obsidian.base view sources.",
      );
    const document = input.document;
    viewSourceRecord(path, document);
    let recordId: string | undefined;
    const read = async (_receipt: Receipt, signal: AbortSignal) => {
      if (!recordId)
        throw new Error("The original native source identity is unavailable.");
      const record = await this.client.views.getSourceRecord(recordId, {
        signal,
      });
      signal.throwIfAborted();
      if (record.id !== recordId)
        throw new Error(
          "The native source READ changed its original record identity.",
        );
      return this.sourceDocument(record, path);
    };
    return this.mutations.run(
      {
        key: JSON.stringify(["view:create", path, document]),
        recordIds: () => (recordId ? [recordId] : []),
        prepare: async (mutationId, signal) => {
          this.requireViewSourceGrant("records.edit");
          if (await this.client.find({ path }, { signal }))
            throw new Error("A record already occupies this view source path.");
          signal.throwIfAborted();
          this.requireViewSourceGrant("records.edit");
          recordId = crypto.randomUUID();
          const id = recordId;
          return () =>
            this.client.views.createSource(
              { id, path, document },
              { mutationId, signal, wait: "pending" },
            );
        },
        local: async (receipt, signal) => {
          const source = await read(receipt, signal);
          if (source.document !== document)
            throw new Error(
              "The native source capture did not retain the submitted document.",
            );
          this.forgetNativeSource(source.recordId!);
          return source;
        },
        confirmed: read,
      },
      this.scope.signal,
    );
  }
  async updateViewSource(
    input: UpdateTaskViewSourceInput,
    waitForConfirmation = false,
  ): Promise<TaskViewSourceDocument> {
    let target: RecordView | undefined;
    const read = async (_receipt: Receipt, signal: AbortSignal) => {
      if (!target)
        throw new Error("The original native source identity is unavailable.");
      const record = await this.client.views.getSourceRecord(target.id, {
        signal,
      });
      signal.throwIfAborted();
      if (record.id !== target.id)
        throw new Error(
          "The native source READ changed its original record identity.",
        );
      return this.sourceDocument(record, target.path);
    };
    return this.mutations.run(
      {
        key: JSON.stringify(["view:update", input]),
        recordIds: () => (target ? [target.id] : []),
        prepare: async (mutationId, signal) => {
          this.requireViewSourceGrant("records.edit");
          viewSourceRecord(input.path, input.document);
          const id = this.nativeSourceId(input.path);
          if (!id)
            throw nativeUnsupported(
              "Refresh the native view catalog before editing this source.",
            );
          // Genuine current-layer full source, including native tentative CAS.
          const record = await this.client.views.getSourceRecord(id, {
            signal,
          });
          if (
            record.id !== id ||
            record.path !== input.path ||
            record.document === undefined ||
            !Number.isSafeInteger(record.state.confirmedSeq) ||
            record.state.hold ||
            record.state.unresolved
          )
            throw new Error(
              "The native source changed before its complete record READ.",
            );
          if (input.ifRevision && input.ifRevision !== record.revision)
            throw new Error(
              "The view source changed. Reload it before saving.",
            );
          const descriptor = [...this.nativeViews.values()].find(
            (view) => view.record === id,
          );
          if (record.state.state === "confirmed" && descriptor) {
            const source = await this.readNativeSource(descriptor, signal);
            if (
              record.revision !== source.view.sourceRevision ||
              record.document !== source.source
            )
              throw new Error(
                "The native source changed before its complete record READ.",
              );
          }
          signal.throwIfAborted();
          this.requireViewSourceGrant("records.edit");
          target = record;
          return () =>
            this.client.views.updateSource(record, input.document, {
              mutationId,
              signal,
              wait: "pending",
              include: { document: true, body: true },
            });
        },
        ...(waitForConfirmation
          ? {}
          : {
              local: async (receipt: Receipt, signal: AbortSignal) => {
                const source = await read(receipt, signal);
                if (source.document !== input.document)
                  throw new Error(
                    "The native source capture did not retain the submitted document.",
                  );
                this.forgetNativeSource(source.recordId!);
                return source;
              },
            }),
        // A late ACK reads the CURRENT layer, never relabels the earlier
        // receipt's document or overwrites a newer pending source edit.
        confirmed: async (receipt, signal) => {
          const source = await read(receipt, signal);
          if (waitForConfirmation) this.forgetNativeSource(source.recordId!);
          return source;
        },
      },
      this.scope.signal,
    );
  }
  private sourceDocument(
    record: RecordView,
    path: string,
  ): TaskViewSourceDocument {
    if (record.path === path) this.rememberWriteState(record);
    if (
      record.path !== path ||
      record.document === undefined ||
      !Number.isSafeInteger(record.state.confirmedSeq) ||
      record.state.hold ||
      record.state.unresolved
    )
      throw new Error(
        "The native source record is unavailable or has conflicting changes.",
      );
    viewSourceRecord(path, record.document);
    this.sourceRecords.set(path, record.id);
    this.rememberWriteState(record);
    return {
      recordId: record.id,
      path,
      format: "obsidian.base",
      revision: record.revision,
      document: record.document,
    };
  }
  async deleteViewSource(path: string, ifRevision?: string) {
    let target: RecordView | undefined;
    await this.mutations.runRecord(
      {
        recordIds: () => (target ? [target.id] : []),
        key: JSON.stringify(["view:delete", path, ifRevision]),
        prepare: async (mutationId, signal) => {
          this.requireViewSourceGrant("records.delete");
          const id = this.nativeSourceId(path);
          if (!id)
            throw nativeUnsupported(
              "Refresh the native view catalog before deleting this source.",
            );
          const record = await this.client.views.getSourceRecord(id, {
            signal,
          });
          signal.throwIfAborted();
          if (
            record.id !== id ||
            record.path !== path ||
            record.document === undefined ||
            record.state.hold ||
            record.state.unresolved
          )
            throw new Error(
              "The native source changed before its complete record READ.",
            );
          if (ifRevision && ifRevision !== record.revision)
            throw new Error(
              "The view source changed. Reload it before deleting.",
            );
          const descriptor = [...this.nativeViews.values()].find(
            (view) => view.record === id,
          );
          if (record.state.state === "confirmed" && descriptor)
            await this.readNativeSource(descriptor, signal);
          target = record;
          this.requireViewSourceGrant("records.delete");
          return () =>
            this.client.delete(record, {
              ifRevision: record.revision,
              mutationId,
              signal,
              wait: "pending",
            });
        },
        confirmed: async (_receipt, signal) => {
          if (!target)
            throw nativeUnsupported(
              "The original native source identity is unavailable.",
            );
          const record = await this.client.find(target.id, { signal });
          signal.throwIfAborted();
          if (record)
            throw new Error(
              "The original native source is still present after deletion.",
            );
          this.conflictedRecords.delete(target.id);
          this.forgetNativeSource(target.id);
        },
      },
      this.scope.signal,
    );
  }

  async collectionInfo() {
    const collection = this.client.collection;
    if (typeof this.authority !== "string")
      return {
        kind: "direct" as const,
        id: `direct:${this.authority.directServer}/${encodeURIComponent(collection)}`,
        collectionId: collection,
        name: this.displayName,
        location: this.displayName,
        runtime: "browser" as const,
      };
    return {
      kind: "connect" as const,
      id: `next:${this.authority}:${collection}`,
      collectionId: collection,
      name: this.displayName,
      location: this.displayName,
      runtime: Capacitor.isNativePlatform()
        ? ("native" as const)
        : ("browser" as const),
    };
  }
  unconfirmedTaskTitles(): string[] | undefined {
    const ids = this.mutations.unconfirmedRecordIds();
    if (!ids) return;
    return [...this.cache.values()]
      .filter((entry) => entry.recordId && ids.has(entry.recordId))
      .map((entry) => entry.task.title);
  }
  async connectionStatus(): Promise<RepositoryConnectionStatus> {
    if (typeof this.authority !== "string") return this.status;
    const writes = this.client.ledger.getSnapshot();
    const pending = Math.max(this.sync?.pending ?? 0, writes.pending.length);
    const refused = writes.rejected.filter(
      (entry) => entry.problem?.code !== "outcome_unknown",
    );
    const refusedWrites: RefusedCollectionWrite[] = [];
    if (refused.length) {
      const tasksByRecord = new Map(
        [...this.cache.values()].map(({ recordId, task }) => [recordId, task]),
      );
      for (const entry of refused) {
        const archive =
          entry.problem?.code === "invalid_request"
            ? this.archiveWrites.get(entry.mutationId)
            : undefined;
        refusedWrites.push({
          id: entry.mutationId,
          ...(archive
            ? { action: archive.archived ? "archive" : "restore" }
            : {}),
          records: entry.records.map((id) => {
            const task = tasksByRecord.get(id);
            return task
              ? { title: task.title, path: task.path }
              : { title: id };
          }),
          message: entry.problem?.message,
        });
      }
    }
    return {
      ...this.status,
      ...(this.sync
        ? {
            sync: {
              text: syncStatusText({ ...this.sync, pending }),
              pending,
              held: this.sync.holds,
            },
          }
        : {}),
      ...(writes.saveState === "saved_on_device"
        ? { savedOnDevice: true }
        : {}),
      ...(this.heldEdits.length ? { heldEdits: this.heldEdits } : {}),
      ...(refusedWrites.length ? { refusedWrites } : {}),
    };
  }
  async retryRefusedWrite(id: string): Promise<void> {
    const archive = this.archiveWrites.get(id);
    if (
      !archive ||
      !this.client.ledger
        .getSnapshot()
        .rejected.some(
          (entry) =>
            entry.mutationId === id &&
            entry.problem?.code === "invalid_request",
        )
    )
      return;
    this.archiveWrites.delete(id);
    try {
      await this.writeArchive(
        archive.taskId,
        archive.archived,
        archive.recordId,
      );
      await this.dismissRefusedWrite(id);
    } catch (reason) {
      // A fresh terminal receipt replaces the previous rejected attempt.
      if (reason instanceof RejectedNextMutation && reason.mutationId !== id)
        await this.dismissRefusedWrite(id);
      throw reason;
    } finally {
      if (
        this.client.ledger
          .getSnapshot()
          .rejected.some((entry) => entry.mutationId === id)
      ) {
        this.archiveWrites.set(id, archive);
        this.emit("status");
      }
    }
  }

  async dismissRefusedWrite(id: string): Promise<void> {
    const ledger = this.client.ledger;
    if (
      ledger
        .getSnapshot()
        .rejected.some(
          (entry) =>
            entry.mutationId === id &&
            entry.problem?.code !== "outcome_unknown",
        )
    )
      await ledger.acknowledge(id);
  }
  /** The user's choice for a protected edit: an ordinary change; the list refreshes from the backend's push. */
  async resolveHeldEdit(id: string, how: HeldEditResolution): Promise<void> {
    if (!this.heldEdits.some((edit) => edit.id === id))
      throw new Error("This protected edit is no longer waiting.");
    await this.client.resolveHold(id, how);
    this.invalidateRemoteData();
  }
  subscribe(listener: (change?: RepositoryChange) => void) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  suspend() {
    this.changeWindow.clear();
    const watch = this.changesWatch;
    if (watch)
      this.resumeCursor =
        watch.state !== "failed" &&
        watch.state !== "closed" &&
        "cursor" in watch &&
        typeof watch.cursor === "string"
          ? watch.cursor
          : undefined;
    this.changesWatch = null;
    watch?.();
    this.scope.abort(
      new DOMException("TaskNotes moved to the background.", "AbortError"),
    );
  }
  resume() {
    if (this.disposed)
      throw new Error("The native collection instance has been disposed.");
    if (this.scope.signal.aborted) {
      this.scope = new AbortController();
      this.retireModel();
      if (this.resumeCursor === undefined) {
        this.retireIndex();
        this.retireViews();
      }
      this.indexLoading = null;
      this.scratchFeedSnapshot = undefined;
      this.bodySearchCache.clear();
      this.emit("lifecycle");
    }
  }
  dispose() {
    this.changeWindow.clear();
    this.disposed = true;
    this.scope.abort();
    this.changesWatch?.();
    this.changesWatch = null;
    this.stopLink();
    this.stopStatus();
    this.stopLedger();
    this.stopHolds();
    if (this.clientOwnership === "owned") this.client.close();
    this.cache.clear();
    this.conflictedRecords.clear();
    this.sourceRecords.clear();
    this.viewCatalog = [];
    this.viewExecutions.clear();
    this.inboxCounts.clear();
    this.scratchFeedSnapshot = undefined;
    this.bodySearchCache.clear();
    this.listeners.clear();
  }
  private noteOperationFailure(reason: unknown, signal: AbortSignal): boolean {
    if (
      signal.aborted ||
      this.disposed ||
      !(reason instanceof MdbaseError) ||
      reason.code !== "unavailable"
    )
      return false;
    if (
      this.status.state !== "unavailable" ||
      this.status.message !== reason.message
    ) {
      this.status = {
        ...this.status,
        state: "unavailable",
        message: reason.message,
      };
      this.emit("status");
    }
    return true;
  }
  private reached(dataRead = true) {
    if (
      this.scope.signal.aborted ||
      this.changesWatch?.state !== "active" ||
      (!dataRead && this.status.state === "unavailable")
    )
      return;
    this.status = {
      state: "connected",
      lastReachedAt: new Date().toISOString(),
    };
  }
  private invalidateDataGeneration() {
    this.dataRevision++;
    this.viewExecutions.clear();
    this.inboxCounts.clear();
    this.scratchFeedSnapshot = undefined;
    this.bodySearchCache.clear();
  }
  private emit(kind: RepositoryChange["kind"]) {
    if (kind === "data") this.invalidateDataGeneration();
    this.notify(kind);
  }
  /** Tells listeners without retiring the current data generation. */
  private notify(kind: RepositoryChange["kind"]) {
    if (kind === "data")
      this.lastDataDay = todayString(new Date(), this.timezone);
    if (kind === "clock" || kind === "configuration" || kind === "lifecycle")
      this.inboxCounts.clear();
    if (kind === "data" || kind === "clock")
      this.lastViewMinute = Math.floor(Date.now() / 60_000);
    if (!this.disposed)
      this.listeners.forEach((listener) => listener({ kind }));
  }
  /** The task model a refresh rereads, to tell whether it changed. */
  private modelSignature(): string {
    return JSON.stringify([
      this.catalogSignature,
      this.settingsType,
      this.providers.map((provider) => [
        provider.typeName,
        provider.sourcePath,
        provider.model.configuration(),
      ]),
    ]);
  }
}

/** Settle with `pending`, or reject as soon as this caller's own signal
 * aborts; a shared read keeps running for its other callers. */
function untilAborted<Result>(
  pending: Promise<Result>,
  signal: AbortSignal,
): Promise<Result> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<Result>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    pending.then(resolve, reject).finally(() => {
      signal.removeEventListener("abort", abort);
    });
  });
}

function collectionChanged(): MdbaseError {
  return new MdbaseError({
    code: "conflict",
    recovery: "refresh",
    reason: "collection_changed",
    message:
      "The collection changed while data was loading. Refresh to read the current collection.",
  });
}

/**
 * The SDK's hold presentation, projected onto the app port. The app has no merge view,
 * so "compare" is not offered; "keep both" stands in for it. The compare deep link is a
 * desktop (daemon tray / Obsidian) hand-off and needs no collection id here.
 */
export function heldEditFromHold(hold: Hold): HeldEdit {
  const presented = describeHold(hold, {
    collectionId: "00000000-0000-0000-0000-000000000000",
    canCompare: false,
  });
  return {
    id: presented.id,
    path: presented.path,
    title: presented.title,
    cause: presented.cause,
    detail: presented.detail,
    reversibleNote: presented.reversibleNote,
    since: new Date(presented.since).toISOString(),
    saves: presented.saves,
    actions: presented.actions.flatMap((option) =>
      option.resolution
        ? [
            {
              action: option.resolution,
              label: option.label,
              description: option.description,
              discardsMine: option.discardsMine,
            },
          ]
        : [],
    ),
  };
}
