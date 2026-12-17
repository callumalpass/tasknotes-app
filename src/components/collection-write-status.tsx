import { t as translate } from "@lingui/core/macro";
import { Trans } from "@lingui/react/macro";
import { useLingui } from "@lingui/react";
import {
  CollectionSaveWarning,
  useCollectionSaveWarning,
} from "@mdbase-dev/ui/collections";
import { CloudUpload, TriangleAlert } from "lucide-react";
import {
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react";
import { FeedbackNotice } from "./workspace-feedback";
import type {
  RecordWriteTarget,
  RepositoryConnectionStatus,
  TaskRepository,
} from "../application/ports/task-repository";

import {
  ConnectionNoticeContext,
  connectionNoticeLabel,
  type ConnectionNotice,
} from "../app/connection-notice";
import {
  WriteStatusContext,
  type RecordWriteEntry as Entry,
  type RegisterWriteStatus as Register,
} from "./record-write-status-context";
const keyFor = (target: RecordWriteTarget) =>
  JSON.stringify([
    target.kind,
    target.kind === "source" ? target.path : target.id,
  ]);

/** Presentation-only registry of known record outcomes. It observes existing
 * read-only write metadata and pending counts, never retrying a submission. */
export function CollectionWriteStatus({
  repository,
  connection,
  onReview,
  onReviewCollection,
  children,
}: {
  repository: TaskRepository;
  connection: RepositoryConnectionStatus;
  onReview(target: RecordWriteTarget): void;
  onReviewCollection?(): void;
  children: ReactNode;
}) {
  const [observed, setObserved] = useState({
    repository,
    entries: new Map<string, Entry>(),
  });
  const register = useCallback<Register>(
    (entry) => {
      setObserved((previous) => ({
        repository,
        entries: new Map(
          previous.repository === repository ? previous.entries : [],
        ).set(keyFor(entry.target), entry),
      }));
      // Keep a known outcome if its row is filtered out or navigation changes.
      // The read-only metadata subscription below retires it after confirmation.
      return () => {};
    },
    [repository],
  );
  useEffect(
    () =>
      repository.subscribe(() => {
        setObserved((previous) => {
          if (previous.repository !== repository) return previous;
          const next = new Map<string, Entry>();
          let changed = false;
          for (const [key, entry] of previous.entries) {
            const state = repository.writeState?.(entry.target);
            if (state) next.set(key, { target: entry.target, state });
            if (state !== entry.state) changed = true;
          }
          return changed ? { repository, entries: next } : previous;
        });
      }),
    [repository],
  );
  const unique = useMemo(
    () =>
      observed.repository === repository ? [...observed.entries.values()] : [],
    [observed, repository],
  );
  const pending = Math.max(
    connection.sync?.pending ?? 0,
    unique.filter((entry) => entry.state === "pending").length,
  );
  const problems = unique.filter((entry) => entry.state !== "pending");
  const notice = useContext(ConnectionNoticeContext);
  return (
    <WriteStatusContext.Provider value={register}>
      {children}
      <WriteStatusOverlay
        repository={repository}
        pending={pending}
        disconnected={
          connection.state === "unavailable" ||
          connection.savedOnDevice === true
        }
        notice={notice}
        problem={problems[0]}
        problemCount={problems.length}
        refusedCount={connection.refusedWrites?.length}
        onReview={onReview}
        onReviewCollection={
          connection.refusedWrites?.length ? onReviewCollection : undefined
        }
      />
    </WriteStatusContext.Provider>
  );
}

function useProlonged(
  repository: TaskRepository,
  active: boolean,
  delay: number,
) {
  const [expiredFor, setExpiredFor] = useState<TaskRepository>();
  useEffect(() => {
    if (!active) return;
    const timer = window.setTimeout(() => setExpiredFor(repository), delay);
    return () => {
      window.clearTimeout(timer);
      setExpiredFor(undefined);
    };
  }, [active, delay, repository]);
  return active && expiredFor === repository;
}

/** A single overlay, never a row or header inserted into document flow. */
export function WriteStatusOverlay({
  repository,
  pending,
  disconnected: reportedDisconnected = false,
  notice = null,
  problem,
  problemCount = problem ? 1 : 0,
  refusedCount = 0,
  onReview,
  onReviewCollection,
}: {
  repository: TaskRepository;
  pending: number;
  disconnected?: boolean;
  /** The SDK's offline, reconnecting or saved-on-device state, shown at once. */
  notice?: ConnectionNotice | null;
  problem?: Entry;
  problemCount?: number;
  refusedCount?: number;
  onReview?(target: RecordWriteTarget): void;
  onReviewCollection?(): void;
}) {
  useLingui();
  const saveWarning = useCollectionSaveWarning();
  const disconnected = reportedDisconnected || notice !== null;
  const syncing = useProlonged(repository, pending > 0, 2_000);
  // Only time spent connected counts as slow: changes kept while offline
  // start syncing on reconnect and usually finish within moments.
  const slow = useProlonged(repository, pending > 0 && !disconnected, 30_000);
  const offline = useProlonged(repository, pending > 0 && disconnected, 5_000);
  const queuedOffline =
    pending > 0 && (notice === "offline" || notice === "saved_on_device");
  const message = problem
    ? problem.state === "failed"
      ? translate({ message: "Change rejected" })
      : problem.state === "conflicted"
        ? translate({ message: "Conflicting changes" })
        : translate({ message: "Save outcome unknown" })
    : refusedCount > 0 && notice !== "outcome_unknown"
      ? translate({ message: "Change rejected" })
      : import.meta.env.MODE === "self-hosted"
        ? offline || slow
          ? translate({ message: "Check the collection before trying again." })
          : syncing
            ? translate({ message: "Saving…" })
            : ""
        : queuedOffline || (!notice && offline)
          ? translate({ message: "Saved on this device; waiting for sync" })
          : notice
            ? connectionNoticeLabel(notice)
            : slow
              ? translate({ message: "Sync is taking longer than usual" })
              : syncing
                ? translate({ message: "Syncing…" })
                : "";
  const needsAttention = Boolean(
    problem ||
    refusedCount ||
    (notice && notice !== "reconnecting") ||
    offline ||
    slow,
  );
  return (
    <FeedbackNotice>
      <div
        className={`collection-write-status${message || saveWarning ? " is-visible" : ""}${needsAttention ? " needs-attention" : ""}`}
        aria-hidden={!message && !saveWarning}
        role={needsAttention ? "status" : undefined}
        aria-live={needsAttention ? "polite" : "off"}
        aria-atomic="true"
        data-testid="collection-write-status"
      >
        {needsAttention ? (
          <TriangleAlert aria-hidden="true" size={16} />
        ) : (
          <CloudUpload aria-hidden="true" size={16} />
        )}
        <span>{message}</span>
        <CollectionSaveWarning />
        {problemCount > 1 ? (
          <span>
            {problemCount} <Trans>changes need review</Trans>
          </span>
        ) : null}
        {onReviewCollection && message ? (
          <button type="button" onClick={onReviewCollection}>
            <Trans context="settings access source label">
              Collection settings
            </Trans>
          </button>
        ) : problem && onReview ? (
          <button type="button" onClick={() => onReview(problem.target)}>
            <Trans>Review record</Trans>
          </button>
        ) : null}
      </div>
    </FeedbackNotice>
  );
}
