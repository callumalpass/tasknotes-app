import {
  generateRecurringInstances,
  getNextUncompletedOccurrence,
  updateToNextScheduledOccurrence,
} from "@tasknotes/model/recurrence";
import type { TaskInfo } from "@tasknotes/model/types";
import { setTaskDate, shiftTaskDate } from "./task-date-actions";
import { taskDatePart } from "./task";

function utcDay(day: string): Date {
  return new Date(`${day}T00:00:00Z`);
}

function owningDay(task: TaskInfo, day: string): string | undefined {
  const recurrence = task.recurrence!;
  const target = utcDay(day);
  if (generateRecurringInstances(task, target, target).length) return day;
  if (task.recurrence_original_date && day === taskDatePart(task.scheduled))
    return task.recurrence_original_date;

  // Legacy files may have an off-rule scheduled date without a move marker.
  // Use the plugin's frequency-aware window to find its most recent open date.
  const interval = Number(recurrence.match(/\bINTERVAL=(\d+)/)?.[1] ?? 1);
  const searchDays = recurrence.includes("FREQ=DAILY")
    ? Math.max(30, interval * 2)
    : recurrence.includes("FREQ=WEEKLY")
      ? Math.max(90, interval * 14)
      : recurrence.includes("FREQ=MONTHLY")
        ? Math.max(400, interval * 62)
        : recurrence.includes("FREQ=YEARLY")
          ? Math.max(800, interval * 732)
          : 365;
  const processed = new Set([
    ...(task.complete_instances ?? []),
    ...(task.skipped_instances ?? []),
  ]);
  const previous = generateRecurringInstances(
    task,
    utcDay(shiftTaskDate(day, -searchDays)),
    target,
  )
    .reverse()
    .find((date) => !processed.has(date.toISOString().slice(0, 10)));
  return (previous ?? getNextUncompletedOccurrence(task, { today: day }))
    ?.toISOString()
    .slice(0, 10);
}

/** Plan the two history lists and the next dates together, as in the plugin. */
export function planRecurringSkip(
  original: TaskInfo,
  actionDay: string,
  today: string,
  maintainDueOffset: boolean,
  desired?: boolean,
): TaskInfo | undefined {
  const history = original.skipped_instances ?? [];
  const recorded = history.includes(actionDay);
  // A saved history date is always addressable, including older legacy files.
  const completionAnchor = original.recurrence_anchor === "completion";
  const googleOriginal = taskDatePart(
    original.googleCalendarExceptionOriginalScheduled,
  );
  const ownDay =
    completionAnchor || googleOriginal
      ? undefined
      : recorded
        ? actionDay
        : owningDay(original, actionDay);
  const day = ownDay ?? actionDay;
  const wasSkipped = history.includes(day);
  const skip = desired ?? !wasSkipped;
  if (skip === wasSkipped) return;
  if (!ownDay && !completionAnchor && !googleOriginal && !recorded)
    throw new Error(
      "This recurring task has no occurrence to update on that date.",
    );

  const updated = {
    ...original,
    skipped_instances: skip
      ? [...history, day]
      : history.filter((date) => date !== day),
    complete_instances: (original.complete_instances ?? []).filter(
      (date) => !skip || date !== day,
    ),
  };

  const movedOriginal = completionAnchor
    ? undefined
    : original.recurrence_original_date;
  const resolvesGoogleMove =
    !completionAnchor &&
    googleOriginal &&
    day === taskDatePart(original.scheduled);
  if (resolvesGoogleMove) {
    updated.googleCalendarMovedOriginalDates = [
      ...new Set([
        ...(original.googleCalendarMovedOriginalDates ?? []),
        googleOriginal,
      ]),
    ].sort();
    updated.googleCalendarExceptionOriginalScheduled = undefined;
  }

  // If a moved occurrence is still pending, leave its placement intact when
  // reopening a date or skipping a different occurrence.
  if (movedOriginal && (!skip || day !== movedOriginal)) return updated;

  const next = updateToNextScheduledOccurrence(
    {
      ...updated,
      scheduled:
        ownDay && !movedOriginal
          ? setTaskDate(original.scheduled, ownDay)
          : original.scheduled,
      skipped_instances: completionAnchor
        ? updated.skipped_instances
        : [
            ...updated.skipped_instances,
            ...(updated.googleCalendarMovedOriginalDates ?? []).map((date) =>
              taskDatePart(date),
            ),
          ],
    },
    maintainDueOffset,
    { today: day > today ? day : today },
  );
  if (next.scheduled) {
    updated.scheduled = next.scheduled;
    updated.recurrence_original_date = undefined;
  }
  if (next.due) updated.due = next.due;
  return updated;
}
