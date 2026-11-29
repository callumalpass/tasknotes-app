import type { CalendarItem } from "@tasknotes/calendar";
import { parseOrder, type ItemOrder } from "@tasknotes/calendar";
import { compareOverdueTasks } from "../domain/overdue-order";
import type { GoogleCalendar, GoogleEvent } from "../calendar-service/client";
import {
  calendarContext,
  calendarItem,
  type CalendarEntry,
} from "../domain/calendar-events";
import { type TaskOccurrence } from "../domain/task-occurrence";
import type { TaskCollectionConfiguration } from "../domain/task-configuration";
import type { TaskViewExecution } from "../domain/view";
import {
  formatPropertyValue,
  relativeDateDetail,
  viewPropertyDetails,
  type ViewPropertyDetail,
} from "../i18n/view-presentation";
import {
  calendarPriorityMarker,
  withPriorityDetail,
  type CalendarPriorityMarker,
} from "./calendar-event-presentation";

export interface CalendarEventMetadata {
  entry: CalendarEntry;
  dateField?: "scheduled" | "due";
  occurrence?: TaskOccurrence;
  timeEntryIndex?: number;
}

/** What an entry draws; the calendar redraws an item only when this changes. */
interface CalendarEventPresentation {
  marker?: CalendarPriorityMarker;
  details: (ViewPropertyDetail & { overdue?: boolean })[];
  kind?: string;
  recurring: boolean;
}

/**
 * Presentation plus the task records handlers act on. The records are left
 * out of the item's `rev`, so a change the calendar does not draw costs no
 * redraw; handlers still see the latest item passed to the calendar.
 */
export interface CalendarEventData extends CalendarEventPresentation {
  /** Task entries only; Google events carry `google` instead. */
  metadata?: CalendarEventMetadata;
  google?: { event: GoogleEvent; calendar: GoogleCalendar };
}

export type TaskCalendarItem = CalendarItem<CalendarEventData>;

export function calendarAgendaOrder(
  execution: TaskViewExecution,
  /** In the agenda, a day opens with what is on all day before its tasks. */
  eventsLead = false,
): ItemOrder<CalendarEventData> {
  const fallback = parseOrder<CalendarEventData>(
    "start,-duration,allDay,title",
  );
  const order = new Map(
    execution.rows.map((row, index) => [row.task.id, index]),
  );
  return (left, right) => {
    if (eventsLead && left.allDay && right.allDay) {
      const lead =
        Number(Boolean(right.item.data?.google)) -
        Number(Boolean(left.item.data?.google));
      if (lead) return lead;
    }
    const leftEntry = left.item.data?.metadata?.entry;
    const rightEntry = right.item.data?.metadata?.entry;
    if (
      leftEntry?.modelEntry.isOverdueOnToday &&
      rightEntry?.modelEntry.isOverdueOnToday
    ) {
      if (execution.view.sort?.length)
        return (
          (order.get(leftEntry.task.id) ?? 0) -
          (order.get(rightEntry.task.id) ?? 0)
        );
      return compareOverdueTasks(leftEntry.task, rightEntry.task);
    }
    return fallback(left, right);
  };
}

export function calendarItems(
  entries: Map<string, CalendarEntry[]>,
  execution: TaskViewExecution,
  titleProperty: string,
  configuration: TaskCollectionConfiguration,
  deferDetails = false,
): { items: TaskCalendarItem[] } {
  const { timezone } = calendarContext(configuration);
  const items: TaskCalendarItem[] = [];
  const seen = new Set<string>();
  const timedDates = new Map<string, string>();
  const rowDetails = new Map<
    CalendarEntry["row"],
    CalendarEventData["details"]
  >();
  // Scope repeated labels to this projection so locale, device time zone,
  // day rollover and configuration changes always get fresh presentation.
  const dateLabels = new Map<string, string | null>();
  const relativeLabels = new Map<
    string,
    Pick<ViewPropertyDetail, "value"> & { overdue?: boolean }
  >();
  const formatValue: typeof formatPropertyValue = (value, format, zone) => {
    if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}/.test(value))
      return formatPropertyValue(value, format, zone);
    const key = JSON.stringify([value, format, zone]);
    if (!dateLabels.has(key))
      dateLabels.set(key, formatPropertyValue(value, format, zone));
    return dateLabels.get(key)!;
  };
  for (const values of entries.values()) {
    for (const entry of values) {
      const neutral = entry.modelEntry;
      if (seen.has(neutral.id)) continue;
      seen.add(neutral.id);
      const displayed = {
        completed: entry.occurrence?.completed ?? entry.task.completed,
        priority: entry.task.priority,
        timezone: entry.task.timezone,
      };
      const tracked = neutral.type === "timeEntry";
      const marker = tracked
        ? undefined
        : calendarPriorityMarker(displayed, configuration);
      const buildDetails = () => {
        if (tracked) return [];
        if (!entry.occurrence) {
          const cached = rowDetails.get(entry.row);
          if (cached) return cached;
        }
        const details = withPriorityDetail(
          viewPropertyDetails(entry.row, execution.view.properties, {
            identityProperty: titleProperty,
            formatValue,
            occurrence: entry.occurrence,
          }) ?? [],
          marker,
          configuration,
        ).map((detail) => {
          if (
            typeof detail.rawValue !== "string" ||
            !/^\d{4}-\d{2}-\d{2}/.test(detail.rawValue)
          )
            return relativeDateDetail(detail, displayed, configuration);
          const key = JSON.stringify([
            detail.key,
            detail.rawValue,
            detail.value,
            displayed.completed,
            displayed.timezone,
          ]);
          let label = relativeLabels.get(key);
          if (!label) {
            const { value, overdue } = relativeDateDetail(
              detail,
              displayed,
              configuration,
            );
            label = { value, overdue };
            relativeLabels.set(key, label);
          }
          return { ...detail, ...label };
        });
        if (!entry.occurrence) rowDetails.set(entry.row, details);
        return details;
      };
      let details = deferDetails ? undefined : buildDetails();
      items.push({
        ...calendarItem(neutral, timezone, timedDates),
        ...(tracked ? { color: "var(--success)" } : {}),
        className: [
          "task-calendar-event",
          neutral.isCompleted ? "is-complete" : "",
          neutral.recurringKind ? "is-recurring" : "",
          neutral.recurringKind === "next-scheduled" ? "is-recurring-next" : "",
          neutral.recurringKind === "pattern" ? "is-recurring-pattern" : "",
          tracked ? "is-time-entry" : "",
        ].filter(Boolean),
        data: {
          ...(marker ? { marker } : {}),
          // Windowed agenda rows format their own fields. The calendar only
          // needs this presentation when it draws a drag mirror.
          get details() {
            return (details ??= buildDetails());
          },
          ...(tracked
            ? { kind: "Tracked time" }
            : neutral.type === "due" &&
                (entry.occurrence || entry.task.scheduled)
              ? { kind: "Due" }
              : {}),
          recurring: Boolean(neutral.recurringKind),
          metadata: {
            entry,
            dateField: neutral.type === "due" ? "due" : "scheduled",
            occurrence: entry.occurrence,
            timeEntryIndex: neutral.timeEntryIndex,
          },
        },
      });
    }
  }
  return { items };
}
