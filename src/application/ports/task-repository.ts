import type {
  CalendarTaskEdit,
  OccurrenceOverrides,
} from "../../domain/calendar-edit";
import type {
  CreateTaskInput,
  MaterializeOccurrenceResult,
  Task,
  TaskSummary,
  TaskSearchResult,
  TaskListQuery,
  TaskStats,
  TaskTimeEntry,
  UpdateTaskInput,
} from "../../domain/task";
import type {
  TaskCollectionConfiguration,
  TaskModelSettingsAccess,
  TaskModelSettingsPatch,
} from "../../domain/task-configuration";
import type { TaskRelationships } from "../../domain/task-relationships";
import type {
  ArchiveScratchpadInput,
  ReactivateScratchpadInput,
  ReactivateScratchpadResult,
  SaveScratchpadInput,
  ScratchpadArchiveResult,
  ScratchpadDocument,
  ScratchpadPage,
  ScratchpadPageRequest,
  ScratchpadReference,
  StartNewScratchpadInput,
  StartNewScratchpadResult,
} from "../../domain/scratchpad";
import type {
  ScratchFeedPage,
  ScratchFeedPageRequest,
} from "../../domain/scratch-feed";
import type {
  CreateScratchImageInput,
  ScratchImage,
} from "../../domain/scratch-image";
import type {
  FieldCompletion,
  FieldCompletionRequest,
} from "../../domain/completion";
import type {
  CreateTaskViewSourceInput,
  TaskView,
  TaskViewDocument,
  TaskViewExecution,
  TaskViewSourceDocument,
  UpdateTaskViewSourceInput,
} from "../../domain/view";
import type { CollectionFileStore } from "./collection-file-store";

/** Retain this object for one submission, including uncertain-outcome retries. */
export interface TaskCreateIntent {
  readonly id: string;
  /** The adapter pins only this intent's uncertain request; recovery never replays it. */
  authorityRequestId?: string;
}

export type RecordWriteTarget =
  | { kind: "task" | "scratchpad" | "image"; id: string }
  | { kind: "source"; path: string };
export type RecordWriteStatus = "pending" | "failed" | "unknown" | "conflicted";
/** Why the latest change to a record was refused. `changedElsewhere` means the
 * record had a newer revision, so the same edit can be re-applied on top of it. */
export interface RecordWriteRejection {
  readonly changedElsewhere: boolean;
  readonly message: string;
}

/**
 * Application-facing collection boundary. Storage and provider adapters
 * implement this port; React and domain services never depend on an adapter.
 */
export interface TaskRepository {
  /** Explicit setup only when the original collection owns a durable recovery journal. */
  /** Present for connected collections whose authority implements mdbase files. */
  readonly files?: CollectionFileStore;
  /** Local capture and authority confirmation are separate; no document replica. */
  writeState?(target: RecordWriteTarget): RecordWriteStatus | undefined;
  /** The refusal behind a "failed" write state, when the receipt names one. */
  writeRejection?(target: RecordWriteTarget): RecordWriteRejection | undefined;
  /** Forget a refused change after the person chose to discard it. */
  dismissWriteRejection?(target: RecordWriteTarget): void;
  autoArchiveRefused?(taskId: string): boolean;
  retryRefusedWrite?(id: string): Promise<void>;
  dismissRefusedWrite?(id: string): Promise<void>;
  /** Account/person discovery is unavailable in non-account demo repositories. */
  people?(
    signal?: AbortSignal,
  ): Promise<import("../../domain/people").PeopleDirectory>;
  /**
   * The person record path each saved assignee link of a task resolves to,
   * keyed by link value; null for links that do not resolve. Resolution is
   * the collection's, never reimplemented by the app.
   */
  resolveAssignees?(
    taskId: string,
    signal?: AbortSignal,
  ): Promise<Map<string, string | null>>;
  /** Workspace mode opens configuration without waiting for collection-wide indexes. */
  initialize(options?: { deferTaskIndex?: boolean }): Promise<void>;
  refresh(): Promise<RefreshResult>;
  /** Reconcile durable timer membership using this repository's authority and lifecycle. */
  reconcileReminders?(): Promise<void>;
  /** Lightweight metadata; no body is fetched or represented as empty. */
  listSummaries(
    query?: Omit<TaskListQuery, "search">,
    /** Calendar identity resolution needs the full alias set only when an occurrence child exists. */
    options?: { onlyWithOccurrenceChildren?: boolean },
  ): Promise<TaskSummary[]>;
  /** Metadata plus observed match evidence; never downloads bodies. */
  search(
    query: TaskListQuery,
    options?: { signal?: AbortSignal },
  ): Promise<TaskSearchResult[]>;
  /** Complete documents for callers explicitly requiring bodies. */
  list(
    query?: TaskListQuery,
    options?: { signal?: AbortSignal },
  ): Promise<Task[]>;
  /** Resolve metadata without waiting for a document body or revision read. */
  getSummary(id: string): Promise<TaskSummary | null>;
  get(id: string): Promise<Task | null>;
  relationships(id: string): Promise<TaskRelationships>;
  completeField(request: FieldCompletionRequest): Promise<FieldCompletion[]>;
  create(input: CreateTaskInput, intent?: TaskCreateIntent): Promise<Task>;
  update(
    id: string,
    input: UpdateTaskInput,
    options?: { expectedRevision?: number | string },
  ): Promise<Task>;
  /** Apply an exact calendar plan with normal authority/revision safeguards. */
  editCalendar(id: string, edit: CalendarTaskEdit): Promise<Task>;
  updateMany(
    updates: readonly { id: string; input: UpdateTaskInput }[],
  ): Promise<Task[]>;
  /** With completed supplied, converge to that state rather than blindly toggling. */
  toggle(
    id: string,
    occurrenceDate?: string,
    completed?: boolean,
  ): Promise<Task>;
  /** With skipped supplied, converge to that occurrence state. */
  skip(id: string, occurrenceDate: string, skipped?: boolean): Promise<Task>;
  materializeOccurrence(
    parentId: string,
    occurrenceDate: string,
    overrides?: OccurrenceOverrides,
  ): Promise<MaterializeOccurrenceResult>;
  startTimeTracking(id: string, description?: string): Promise<Task>;
  stopTimeTracking(id: string): Promise<Task>;
  replaceTimeEntries(id: string, entries: TaskTimeEntry[]): Promise<Task>;
  removeTimeEntry(id: string, index: number): Promise<Task>;
  setArchived(id: string, archived: boolean): Promise<Task>;
  delete(
    id: string,
    options?: { authorityRequestId?: string; expectedRevision?: number },
  ): Promise<void>;
  /**
   * Two task files share one portable id; set by any read that saw it and
   * cleared once a full index scan finds ids unique again. Never starts a read.
   */
  portableIdentityConflict?(): Error | null;
  /** Session metadata only; null until the existing index is complete. Never starts a read. */
  todayTaskCounts?(
    today: string,
    hidden?: readonly string[],
  ): import("../../domain/today-summary").TodayTaskCounts | null;
  /** Task rows from a current, complete Inbox execution. Reading never starts a query. */
  cachedInboxCount?(view: TaskView, hidden?: readonly string[]): number | null;
  navigationTaskCounts?(
    today: string,
    hidden?: readonly string[],
  ): { inbox: number; upcoming: number } | null;
  /**
   * Session metadata only; null until the index has loaded once. Never starts
   * a read.
   */
  taskRowRelations?():
    import("../../domain/task-row-relations").TaskRowRelations | null;
  /** Session metadata only, like todayTaskCounts. Never starts a read. */
  projectShortcuts?(): import("../../domain/project-shortcuts").ProjectShortcut[];
  /** Session metadata only; null until the index has loaded once. Never starts a read. */
  runningTimers?(): import("../../domain/running-timers").RunningTimer[] | null;
  stats(): Promise<TaskStats>;
  /** Intent policy only, never evidence of READ readiness or write authority.
   * Explicit-only repositories must not seed view sources during navigation.
   * Absence preserves the existing automatic-default behavior.
   */
  readonly defaultViewSourceCreation?: "explicit-only";
  cachedViews(): Promise<TaskViewDocument[]>;
  listViews(): Promise<TaskViewDocument[]>;
  cachedViewExecution(view: TaskView): Promise<TaskViewExecution | null>;
  executeView(view: TaskView): Promise<TaskViewExecution>;
  /** Caller-driven pages in authority order, with whole-query counts/groups.
   * cumulative returns immutable visible-prefix snapshots, accumulated once by the adapter.
   * Closing/aborting the iterator must release its read cursor. No UI provider branching.
   */
  iterateView?(
    view: TaskView,
    options?: { signal?: AbortSignal; cumulative?: boolean },
  ): AsyncIterable<TaskViewExecution>;
  readViewSource(path: string): Promise<TaskViewSourceDocument>;
  createViewSource(
    input: CreateTaskViewSourceInput,
  ): Promise<TaskViewSourceDocument>;
  updateViewSource(
    input: UpdateTaskViewSourceInput,
  ): Promise<TaskViewSourceDocument>;
  deleteViewSource(path: string, ifRevision?: string): Promise<void>;
  /** Mixed Scratchpad history; the sole current note is returned separately. */
  listScratchFeed?(request?: ScratchFeedPageRequest): Promise<ScratchFeedPage>;
  createScratchImage?(input: CreateScratchImageInput): Promise<ScratchImage>;
  getScratchImage?(id: string, path?: string): Promise<ScratchImage | null>;
  /** Removes metadata membership only. Binary bytes are deliberately retained. */
  removeScratchImage?(
    image: Pick<ScratchImage, "id" | "path" | "revision">,
  ): Promise<void>;
  /** @deprecated Compatibility projection used by older clients. */
  listScratchpads?(request?: ScratchpadPageRequest): Promise<ScratchpadPage>;
  getScratchpad?(id: string): Promise<ScratchpadDocument | null>;
  getActiveScratchpad?(): Promise<ScratchpadDocument>;
  saveScratchpad?(input: SaveScratchpadInput): Promise<ScratchpadDocument>;
  startNewScratchpad?(
    input: StartNewScratchpadInput,
  ): Promise<StartNewScratchpadResult>;
  reactivateScratchpad?(
    input: ReactivateScratchpadInput,
  ): Promise<ReactivateScratchpadResult>;
  /**
   * Permanently deletes a previous note's record. The current note is never
   * deletable; callers own any undo window before invoking this.
   */
  deleteScratchpad?(input: ScratchpadReference): Promise<void>;
  /** @deprecated Compatibility alias for startNewScratchpad. */
  archiveScratchpad?(
    input: ArchiveScratchpadInput,
  ): Promise<ScratchpadArchiveResult>;
  taskConfiguration(): Promise<TaskCollectionConfiguration>;
  taskModelSettingsAccess(): Promise<TaskModelSettingsAccess>;
  updateTaskModelSettings(
    patch: TaskModelSettingsPatch,
  ): Promise<TaskCollectionConfiguration>;
  collectionInfo(): Promise<CollectionInfo>;
  connectionStatus(): Promise<RepositoryConnectionStatus>;
  /** Submit a protected-edit choice. Returning is not a log-confirmed save. */
  resolveHeldEdit?(id: string, how: HeldEditResolution): Promise<void>;
  subscribe(listener: (change?: RepositoryChange) => void): () => void;
  /** Cancel active foreground authority work without discarding local UI state. */
  suspend?(): void;
  /** Open a fresh foreground cancellation scope after suspension. */
  resume?(): void;
  /** Permanently cancel this collection instance when selection changes. */
  dispose?(): void;
}

export interface CollectionInfo {
  kind: "connect" | "direct";
  /** Stable application preference scope, which may include an account. */
  id?: string;
  /** Actual selectable collection ID for portable links, not a preference scope. */
  collectionId?: string;
  name: string;
  location: string;
  runtime: "browser" | "native";
}

/** Legacy producers may omit the event; omission means data may have changed. */
export interface RepositoryChange {
  /** lifecycle means foreground cursors were interrupted and must be reopened;
   * it does not imply collection data or availability changed. */
  kind: "data" | "status" | "lifecycle" | "clock" | "configuration";
}

export interface RepositoryConnectionStatus {
  state: "connecting" | "connected" | "unavailable";
  lastReachedAt?: string;
  message?: string;
  sync?: { text: string; pending: number; held: number };
  /** The SDK is keeping unsynced changes on this device because it cannot
   * reach mdbase right now (offline, unreachable or busy). */
  savedOnDevice?: boolean;
  heldEdits?: HeldEdit[];
  refusedWrites?: RefusedCollectionWrite[];
}

export interface RefusedCollectionWrite {
  id: string;
  action?: "archive" | "restore";
  records: { title: string; path?: string }[];
  message?: string;
}

/** The backend's resolve_hold vocabulary, not a second resolution protocol. */
export type HeldEditResolution =
  "keep_mine" | "take_theirs" | "keep_both" | "delete" | "use";
export interface HeldEditAction {
  action: HeldEditResolution;
  label: string;
  description: string;
  discardsMine: boolean;
}
export interface HeldEdit {
  id: string;
  path: string;
  title: string;
  cause: string;
  detail: string;
  reversibleNote: string;
  since: string;
  saves: number;
  actions: HeldEditAction[];
  /** Read-only, bounded text previews; never submitted as a merged document. */
  comparison?: { mine: string; theirs: string; shortened: boolean };
  comparisonUnavailable?: string;
}

export interface RefreshResult {
  /** Records examined in this refresh, not the collection's total size. */
  scanned: number;
  changed: number;
  removed: number;
  elapsedMs: number;
}

/** The repository cancelled deletion before creating or submitting a write. */
export class TaskDeletionNotStartedError extends Error {}

export class TaskRevisionChangedError extends Error {}
