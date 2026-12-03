import { t as translate, plural } from "@lingui/core/macro";
import { Trans, useLingui } from "@lingui/react/macro";
import { X } from "lucide-react";
import { useEffect, useState } from "react";

import { OperationErrorNotice } from "../components/operation-error-notice";
import { FeedbackNotice } from "../components/workspace-feedback";
import { reminderFireTime } from "../domain/reminder";
import type { TaskSummary } from "../domain/task";
import {
  useReminderDelivery,
  type ReminderDeliveryProblem,
  type ReminderDeliveryState,
} from "./reminder-delivery";
import { useRepository } from "./repository-context";

const DISMISSED_KEY = "tasknotes:reminder-delivery-notice:v1";
/** A reminder that fired this long before the wake-up still counts as due. */
const DUE_WINDOW_MS = 15 * 60_000;

/** Problems a person can fix from TaskNotes or system settings. */
const ACTIONABLE: ReadonlySet<ReminderDeliveryProblem> = new Set([
  "off",
  "approval",
  "blocked",
]);

function problemMessage(problem: ReminderDeliveryProblem): string {
  switch (problem) {
    case "off":
      return translate({
        message:
          "Reminders are off on this device, so they won't notify you here.",
      });
    case "approval":
      return translate({
        message:
          "Reminders need your approval before they can notify this device.",
      });
    case "blocked":
      return translate({
        message:
          "Notifications are turned off for TaskNotes in system settings. Turn them on there to receive reminders.",
      });
    case "unavailable":
      return translate({
        message: "Reminder notifications aren't available on this device.",
      });
    case "error":
      return translate({
        message: "Couldn't check whether reminders can notify this device.",
      });
  }
}

function ProblemAction({
  delivery,
  problem,
}: {
  delivery: ReminderDeliveryState;
  problem: ReminderDeliveryProblem;
}) {
  if (problem === "off")
    return (
      <button
        type="button"
        disabled={delivery.busy}
        onClick={() => void delivery.setEnabled(true)}
      >
        <Trans>Turn on reminders</Trans>
      </button>
    );
  if (problem === "approval")
    return (
      <button type="button" onClick={delivery.reviewAccess}>
        <Trans>Review notification access</Trans>
      </button>
    );
  if (problem === "error")
    return (
      <button type="button" disabled={delivery.busy} onClick={delivery.retry}>
        <Trans>Retry notification check</Trans>
      </button>
    );
  return null;
}

/** Shown in the reminder editor when reminders will not notify this device. */
export function ReminderDeliveryNote() {
  const delivery = useReminderDelivery();
  const problem = delivery?.problem;
  if (!delivery || !problem) return null;
  return (
    <div className="reminder-delivery-warning" role="note">
      <p>{problemMessage(problem)}</p>
      <div className="reminder-delivery-warning-actions">
        <ProblemAction delivery={delivery} problem={problem} />
      </div>
    </div>
  );
}

function readDismissed(): string | null {
  try {
    return window.localStorage.getItem(DISMISSED_KEY);
  } catch {
    return null;
  }
}

/** Remember that the person has seen, or chose, this delivery problem. */
export function rememberReminderNoticeDismissed(
  problem: ReminderDeliveryProblem,
) {
  writeDismissed(problem);
}

function writeDismissed(problem: ReminderDeliveryProblem) {
  try {
    window.localStorage.setItem(DISMISSED_KEY, problem);
  } catch {
    // Dismissal is a convenience; the notice returns next session.
  }
}

function hasUpcomingReminder(tasks: TaskSummary[], now: number): boolean {
  return tasks.some(
    (task) =>
      !task.completed &&
      !task.archived &&
      task.reminders.some((reminder) => {
        const fireAt = reminderFireTime(task, reminder);
        return fireAt !== undefined && Date.parse(fireAt) > now;
      }),
  );
}

/**
 * A dismissible notice when tasks have upcoming reminders that this device
 * will not deliver. Dismissal is remembered per problem, so a new problem
 * shows again.
 */
export function ReminderDeliveryBanner({
  aboveMobileControls,
}: {
  aboveMobileControls: boolean;
}) {
  const { t } = useLingui();
  const delivery = useReminderDelivery();
  const { repository, lastRefresh } = useRepository();
  const problem = delivery?.problem ?? null;
  const actionable = problem !== null && ACTIONABLE.has(problem);
  const [dismissed, setDismissed] = useState(readDismissed);
  const [upcoming, setUpcoming] = useState(false);

  useEffect(() => {
    if (!actionable || dismissed === problem) return;
    let active = true;
    repository
      .listSummaries({ status: "open", archived: "exclude" })
      .then((tasks) => {
        if (active) setUpcoming(hasUpcomingReminder(tasks, Date.now()));
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [actionable, dismissed, problem, repository, lastRefresh]);

  if (
    !delivery ||
    !problem ||
    !actionable ||
    !upcoming ||
    dismissed === problem
  )
    return null;
  return (
    <FeedbackNotice>
      <div
        className={`undo-toast reminder-notice reminder-delivery-banner${aboveMobileControls ? " is-above-mobile-controls" : ""}`}
        role="status"
      >
        <span>{problemMessage(problem)}</span>
        <div className="task-added-actions">
          <ProblemAction delivery={delivery} problem={problem} />
          <button
            type="button"
            aria-label={t({ message: "Dismiss reminder notice" })}
            onClick={() => {
              writeDismissed(problem);
              setDismissed(problem);
            }}
          >
            <X aria-hidden="true" size={18} />
          </button>
        </div>
      </div>
    </FeedbackNotice>
  );
}

function dueTasks(tasks: TaskSummary[], at: number): TaskSummary[] {
  return tasks.filter((task) =>
    task.reminders.some((reminder) => {
      const fireAt = reminderFireTime(task, reminder);
      const time = fireAt ? Date.parse(fireAt) : Number.NaN;
      return time <= at + 60_000 && time >= at - DUE_WINDOW_MS;
    }),
  );
}

/**
 * Android does not display a reminder that arrives while TaskNotes is open,
 * so show it in the app instead.
 */
export function ReminderForegroundNotice({
  aboveMobileControls,
  onOpenTask,
  onOpenTasks,
}: {
  aboveMobileControls: boolean;
  onOpenTask(id: string): void;
  onOpenTasks(): void;
}) {
  const { t } = useLingui();
  const delivery = useReminderDelivery();
  const { repository } = useRepository();
  const at = delivery?.foregroundReminder ?? null;
  const [due, setDue] = useState<{ at: number; tasks: TaskSummary[] } | null>(
    null,
  );

  useEffect(() => {
    if (at === null) return;
    let active = true;
    repository
      .listSummaries({ status: "open", archived: "exclude" })
      .then((tasks) => {
        if (active) setDue({ at, tasks: dueTasks(tasks, at) });
      })
      .catch(() => {
        if (active) setDue({ at, tasks: [] });
      });
    return () => {
      active = false;
    };
  }, [at, repository]);

  if (!delivery || at === null) return null;
  const tasks = due?.at === at ? due.tasks : [];
  const only = tasks.length === 1 ? tasks[0] : undefined;
  const title = only?.title;
  const message = only
    ? t`Reminder: “${title}”`
    : tasks.length > 1
      ? plural(tasks.length, {
          one: "# reminder is due",
          other: "# reminders are due",
        })
      : t({ message: "Task reminder" });
  return (
    <FeedbackNotice>
      <div
        className={`undo-toast reminder-notice reminder-foreground-notice${aboveMobileControls ? " is-above-mobile-controls" : ""}`}
        role="alert"
      >
        <span>{message}</span>
        <div className="task-added-actions">
          {only ? (
            <button
              type="button"
              onClick={() => {
                delivery.dismissForegroundReminder();
                onOpenTask(only.id);
              }}
            >
              <Trans>Open task</Trans>
            </button>
          ) : (
            <button
              type="button"
              onClick={() => {
                delivery.dismissForegroundReminder();
                onOpenTasks();
              }}
            >
              <Trans>Open</Trans>
            </button>
          )}
          <button
            type="button"
            aria-label={t({ message: "Dismiss reminder notice" })}
            onClick={delivery.dismissForegroundReminder}
          >
            <X aria-hidden="true" size={18} />
          </button>
        </div>
      </div>
    </FeedbackNotice>
  );
}

/** Settings control that sends one reminder to this device. */
export function ReminderTestControl({
  delivery,
}: {
  delivery: ReminderDeliveryState;
}) {
  const { test } = delivery;
  if (delivery.status.state !== "enabled" && test.phase === "idle") return null;
  const pending = test.phase === "sending" || test.phase === "waiting";
  return (
    <>
      <div className="settings-actions">
        <button
          className="secondary-action"
          disabled={pending || delivery.busy}
          type="button"
          onClick={() => void delivery.sendTest()}
        >
          <Trans>Send test reminder</Trans>
        </button>
      </div>
      {test.phase === "waiting" ? (
        <p className="setting-hint" role="status">
          <Trans>
            Test reminder sent. It should arrive in about 10 seconds.
          </Trans>
        </p>
      ) : null}
      {test.phase === "arrived" ? (
        <p className="setting-hint" role="status">
          <Trans>The test reminder arrived on this device.</Trans>
        </p>
      ) : null}
      {test.phase === "not_seen" ? (
        <p className="setting-hint" role="status">
          {test.hidden ? (
            <Trans>
              If the test reminder didn't appear, check that notifications for
              TaskNotes are allowed and not silenced, and that battery settings
              let TaskNotes run in the background.
            </Trans>
          ) : (
            <Trans>
              The test reminder didn't reach TaskNotes. Check that notifications
              for TaskNotes are allowed and not silenced, and that battery
              settings let TaskNotes run in the background.
            </Trans>
          )}
        </p>
      ) : null}
      {test.phase === "failed" ? (
        <OperationErrorNotice
          action={translate({ message: "Reminder setup" })}
          message={test.message}
          recovery={translate({
            message: "Check that the collection is connected, then try again.",
          })}
        />
      ) : null}
    </>
  );
}
