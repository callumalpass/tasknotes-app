import {
  calendarDateToInstant,
  calendarInstantToDate,
  createCalendarEntryIndex,
  type CalendarContext,
  type CalendarEntry as ModelCalendarEntry,
  type CalendarRange,
  type CalendarSettings,
  type CalendarTask,
} from "@tasknotes/model/calendar";
import type { CalendarItem } from "@tasknotes/calendar";

import { runtimeTimezone } from "./runtime-timezone";
import { materializedOccurrenceKeys } from "./task-occurrence";
import { TaskNotesTaskModel } from "./tasknotes-model";
import { defaultTaskCollectionConfiguration } from "./task-configuration";
import type { TaskCollectionConfiguration } from "./task-configuration";
import {
  dateFromStorage,
  taskDatePart,
  taskDayStanding,
  todayString,
  type TaskSummary,
  type TaskTimeEntry,
} from "./task";
import type { TaskOccurrence } from "./task-occurrence";
import type { TaskViewExecution, TaskViewRow } from "./view";

export interface CalendarEntry {
  modelEntry: ModelCalendarEntry;
  task: TaskSummary;
  row: TaskViewRow;
  occurrence?: TaskOccurrence;
  timeEntry?: TaskTimeEntry;
}

/** The renderer mapping is deliberately mechanical; model permissions win. */
export function calendarItem(
  entry: ModelCalendarEntry,
  timezone: string,
  timedDates?: Map<string, string>,
): CalendarItem<{ entry: ModelCalendarEntry }> {
  const date = (value: string) => {
    if (entry.allDay) return value;
    const cached = timedDates?.get(value);
    if (cached !== undefined) return cached;
    const resolved = dateFromStorage(value, timezone)?.toISOString() ?? value;
    timedDates?.set(value, resolved);
    return resolved;
  };
  return {
    id: entry.id,
    title: entry.title,
    start: date(entry.start),
    end: entry.end ? date(entry.end) : null,
    allDay: entry.allDay,
    kind: entry.type,
    editable: entry.startEditable,
    startEditable: entry.startEditable,
    durationEditable: entry.durationEditable,
    completed: entry.isCompleted,
    lane: entry.type === "timeEntry" ? "actual" : undefined,
    data: { entry },
  };
}

export function calendarSettings(
  execution: TaskViewExecution,
  configuration: TaskCollectionConfiguration,
  display: CalendarSettings = {},
): CalendarSettings {
  // Only known boolean options cross this boundary. Explicit false survives.
  const options = execution.view.presentation?.options ?? {};
  const settings: CalendarSettings = {};
  for (const key of [
    "showScheduled",
    "showDue",
    "showScheduledToDueSpan",
    "showRecurring",
    "showCompletedRecurringInstances",
    "showSkippedRecurringInstances",
    "showTimeEntries",
    "showOverdueOnToday",
    "showAllDaySlot",
    "hideCompletedFromOverdue",
  ] as const) {
    if (typeof options[key] === "boolean") settings[key] = options[key];
  }
  return {
    ...display,
    ...settings,
    calendarView:
      display.calendarView ??
      (typeof options.calendarView === "string"
        ? options.calendarView
        : undefined),
    completedStatuses: configuration.statuses
      .filter((status) => status.isCompleted)
      .map((status) => status.value),
  };
}

/** One instance per view. No IO; unchanged tasks retain their range expansions. */
export class AppCalendarEntryIndex {
  private readonly model: TaskNotesTaskModel;
  private readonly index;
  private readonly tasks = new Map<
    string,
    { task: TaskSummary; revision: number; info: CalendarTask }
  >();
  private order: string[] = [];

  constructor(
    configuration = defaultTaskCollectionConfiguration(),
    context = calendarContext(configuration),
  ) {
    this.model = new TaskNotesTaskModel(configuration);
    this.index = createCalendarEntryIndex(context);
  }

  entries(
    execution: TaskViewExecution,
    range: CalendarRange,
    identityTasks: readonly TaskSummary[],
    context: CalendarContext,
    { showMissedRepeats = false }: { showMissedRepeats?: boolean } = {},
  ): Map<string, CalendarEntry[]> {
    const materializedOccurrences: Record<string, string[]> = {};
    for (const key of materializedOccurrenceKeys(identityTasks)) {
      const separator = key.lastIndexOf(":");
      const id = key.slice(0, separator);
      (materializedOccurrences[id] ??= []).push(key.slice(separator + 1));
    }
    this.index.setContext({
      ...context,
      materializedOccurrences: {
        ...materializedOccurrences,
        ...context.materializedOccurrences,
      },
    });
    const ids = execution.rows.map(({ task }) => task.id || task.path);
    const membershipChanged =
      ids.length !== this.order.length ||
      ids.some((id, i) => id !== this.order[i]);
    const rows = new Map(
      execution.rows.map((row) => [row.task.id || row.task.path, row]),
    );
    for (const id of this.tasks.keys()) {
      if (!rows.has(id)) {
        this.tasks.delete(id);
        this.index.remove(id);
      }
    }
    for (const { task } of execution.rows) {
      const id = task.id || task.path;
      const previous = this.tasks.get(id);
      if (previous?.task === task && previous.revision === task.revision)
        continue;
      // Authorities can return new summary objects for unchanged records.
      const info =
        previous?.revision === task.revision &&
        JSON.stringify(previous.task.frontmatter) ===
          JSON.stringify(task.frontmatter)
          ? previous.info
          : task.recurrence
            ? this.model.calendarTaskInfo(task)
            : {
                // Ordinary rows already carry every field the placement model
                // reads. Series additionally need mapped provider exceptions.
                id,
                path: task.path,
                title: task.title,
                status: task.status,
                scheduled: task.scheduled,
                due: task.due,
                timeEstimate: task.timeEstimate,
                timeEntries: task.timeEntries,
                recurrence_parent: task.recurrenceParent,
                occurrence_date: task.occurrenceDate,
              };
      this.tasks.set(id, { task, revision: task.revision, info });
      this.index.upsert(id, info, task.revision);
    }
    if (membershipChanged) {
      // On the first population, upserts already installed rows in view order.
      if (this.order.length)
        this.index.setTasks(ids.map((id) => this.tasks.get(id)!.info));
      this.order = ids;
    }
    return groupCalendarEntries(
      this.index.entriesInRange(range),
      rows,
      context.timezone,
      range,
      showMissedRepeats
        ? todayString(new Date(context.now), context.timezone)
        : undefined,
    );
  }

  clear() {
    this.index.clear();
    this.tasks.clear();
    this.order = [];
  }
}

export function calendarContext(
  configuration?: Pick<TaskCollectionConfiguration, "timezone">,
): CalendarContext {
  return {
    timezone: configuration?.timezone ?? runtimeTimezone(),
    now: new Date().toISOString(),
  };
}

/** Also used by the small calendar; bounds are exclusive, just like the renderer. */
export function calendarEvents(
  execution: TaskViewExecution,
  rangeStart: Date,
  rangeEnd: Date,
  identityTasks: readonly TaskSummary[],
  display: CalendarSettings = {},
  configuration = defaultTaskCollectionConfiguration(),
): Map<string, CalendarEntry[]> {
  const context = calendarContext(configuration);
  return new AppCalendarEntryIndex(configuration, context).entries(
    execution,
    { start: rangeStart.toISOString(), end: rangeEnd.toISOString() },
    identityTasks,
    {
      ...context,
      settings: calendarSettings(execution, configuration, display),
    },
    { showMissedRepeats: true },
  );
}

export function calendarEntryKey(entry: CalendarEntry): string {
  return entry.modelEntry.id;
}

function groupCalendarEntries(
  entries: ModelCalendarEntry[],
  rows: Map<string, TaskViewRow>,
  timezone: string,
  range: CalendarRange,
  today?: string,
): Map<string, CalendarEntry[]> {
  const result = new Map<string, CalendarEntry[]>();
  // Implicit one-day tasks sharing a start also share their clipped civil
  // day, including across DST. Reuse the bucket after its first conversion.
  const singleDayBuckets = new Map<string, CalendarEntry[]>();
  // Timed entries often share starts and ends. Zone conversion includes
  // DST rules, so reuse the result only within this range and timezone.
  const instants = new Map<string, number>();
  const civilDays = new Map<number, string>();
  const nextDays = new Map<string, string>();
  function instant(value: string) {
    let result = instants.get(value);
    if (result === undefined) {
      result = calendarDateToInstant(value, timezone);
      instants.set(value, result);
    }
    return result;
  }
  function civilDay(value: number) {
    let result = civilDays.get(value);
    if (result === undefined) {
      result = calendarInstantToDate(value, timezone, true);
      civilDays.set(value, result);
    }
    return result;
  }
  const rangeStart = instant(range.start);
  const rangeEnd = instant(range.end);
  const inRange =
    today &&
    today >= calendarInstantToDate(rangeStart, timezone, true) &&
    today < calendarInstantToDate(rangeEnd, timezone, true);
  if (inRange) {
    for (const repeat of missedRepeats(entries, rows, today))
      entries.push(repeat);
  }
  for (const modelEntry of entries) {
    const row = rows.get(modelEntry.taskId);
    if (!row) continue;
    const entry: CalendarEntry = {
      modelEntry,
      task: row.task,
      row,
      ...(modelEntry.instanceDate
        ? {
            occurrence: {
              task: row.task,
              key: `${row.task.id}:${modelEntry.instanceDate}`,
              date: modelEntry.instanceDate,
              completed: modelEntry.isCompleted,
              skipped: modelEntry.isSkipped,
            },
          }
        : {}),
      ...(modelEntry.timeEntryIndex !== undefined
        ? { timeEntry: row.task.timeEntries[modelEntry.timeEntryIndex] }
        : {}),
    };
    const singleDay =
      modelEntry.allDay &&
      !modelEntry.end &&
      modelEntry.durationMinutes === 1440;
    const bucket = singleDay && singleDayBuckets.get(modelEntry.start);
    if (bucket) {
      bucket.push(entry);
      continue;
    }
    const entryStart = instant(modelEntry.start);
    const start = Math.max(entryStart, rangeStart);
    const entryEnd = modelEntry.end
      ? instant(modelEntry.end)
      : modelEntry.allDay
        ? instant(
            shiftCalendarDay(
              modelEntry.start.slice(0, 10),
              modelEntry.durationMinutes / 1440,
            ),
          )
        : entryStart + modelEntry.durationMinutes * 60_000;
    const end = Math.min(entryEnd, rangeEnd);
    const first = civilDay(start);
    const last = civilDay(Math.max(start, end - 1));
    // Group across every touched civil day without projecting/deduplicating tasks again.
    for (let day = first; day <= last;) {
      let values = result.get(day);
      if (!values) {
        values = [];
        result.set(day, values);
      }
      values.push(entry);
      if (day === last) {
        if (singleDay && first === last)
          singleDayBuckets.set(modelEntry.start, values);
        break;
      }
      // Overlapping spans traverse the same civil days within this range.
      let next = nextDays.get(day);
      if (!next) {
        next = shiftCalendarDay(day, 1);
        nextDays.set(day, next);
      }
      day = next;
    }
  }
  return result;
}

/**
 * The model leaves repeating tasks out of its overdue reading. Today lists a
 * missed one, so Upcoming gets the same row, on the same terms as other
 * overdue entries: drawn today and carrying the occurrence it stands for.
 */
function missedRepeats(
  entries: ModelCalendarEntry[],
  rows: Map<string, TaskViewRow>,
  today: string,
): ModelCalendarEntry[] {
  const overdue = new Set(
    entries
      .filter((entry) => entry.isOverdueOnToday)
      .map(({ taskId }) => taskId),
  );
  const missed: ModelCalendarEntry[] = [];
  for (const [taskId, { task }] of rows) {
    if (!task.recurrence) continue;
    const instanceDate = taskDatePart(task.scheduled, task.timezone);
    if (
      instanceDate &&
      !task.completed &&
      !task.archived &&
      !overdue.has(taskId) &&
      taskDayStanding(task, today) === "overdue"
    )
      missed.push({
        id: `${taskId}-missed-repeat`,
        taskId,
        title: task.title,
        type: "scheduled" as const,
        start: today,
        allDay: true,
        durationMinutes: 1440,
        isCompleted: false,
        isSkipped: false,
        isOverdueOnToday: true,
        startEditable: false,
        durationEditable: false,
        editReason: "next-occurrence" as const,
        instanceDate,
      });
  }
  return missed;
}

function shiftCalendarDay(day: string, days: number): string {
  const next = new Date(`${day}T00:00:00Z`);
  next.setUTCDate(next.getUTCDate() + days);
  return next.toISOString().slice(0, 10);
}
