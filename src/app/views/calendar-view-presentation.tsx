import { useEffect, useState, type ComponentProps } from "react";

import { LoadingRows } from "../../components/loading";
import { MiniCalendarView } from "./mini-calendar-view";
import { preloadable } from "../preloadable";

import type { CalendarPreferences } from "../calendar-preferences";
import type { CalendarTaskEdit } from "../../domain/calendar-edit";
import type { TaskSummary } from "../../domain/task";
import type { TaskViewExecution, TaskViewRow } from "../../domain/view";

const calendarView = preloadable(
  async () => (await import("../task-calendar-view")).TaskCalendarView,
);

/** Fetches the calendar ahead of the first view that shows one. */
export function warmCalendarView(): void {
  calendarView.preload();
}

export function CalendarViewPresentation({
  execution,
  preferences,
  onSlotHeightChange,
  identityTasks,
  selected,
  selectedCreateValue,
  titleProperty,
  onSelect,
  onCreate,
  onOpen,
  onToggle,
  onEdit,
  onMoveOverdueToToday,
  movingOverdue,
}: {
  execution: TaskViewExecution;
  preferences: CalendarPreferences;
  onSlotHeightChange?(slotHeight: number): void;
  identityTasks: readonly TaskSummary[];
  selected: string;
  selectedCreateValue: string;
  titleProperty: string;
  onSelect(date: string, createValue?: string): void;
  onCreate(date: string, createValue?: string, timeEstimate?: number): void;
  onOpen(task: TaskSummary, occurrenceDate?: string): void;
  onToggle(task: TaskSummary, occurrenceDate?: string): void;
  onEdit(task: TaskSummary, edit: CalendarTaskEdit): Promise<void>;
  onMoveOverdueToToday?(
    rows: readonly TaskViewRow[],
    date: string,
    keepDeadlines: boolean,
  ): Promise<void>;
  movingOverdue?: boolean;
}) {
  return execution.view.presentation?.type === "tasknotes.calendar" ? (
    <LoadedCalendar
      execution={execution}
      preferences={preferences}
      onSlotHeightChange={onSlotHeightChange}
      identityTasks={identityTasks}
      selected={selected}
      selectedCreateValue={selectedCreateValue}
      titleProperty={titleProperty}
      onSelect={onSelect}
      onCreate={onCreate}
      onOpen={onOpen}
      onToggle={onToggle}
      onEdit={onEdit}
      onMoveOverdueToToday={onMoveOverdueToToday}
      movingOverdue={movingOverdue}
    />
  ) : (
    <MiniCalendarView
      execution={execution}
      firstDay={preferences.firstDay}
      identityTasks={identityTasks}
      selected={selected}
      titleProperty={titleProperty}
      onSelect={onSelect}
      onCreate={onCreate}
      onOpen={onOpen}
      onToggle={onToggle}
    />
  );
}

// An idle preload can still be in flight when navigation starts. Commit the
// ready calendar directly once it resolves, including on a cold deep link.
function LoadedCalendar(
  props: ComponentProps<
    typeof import("../task-calendar-view").TaskCalendarView
  >,
) {
  const [Calendar, setCalendar] = useState(calendarView.current);
  const [failure, setFailure] = useState<{ error: unknown }>();
  useEffect(() => {
    if (Calendar) return;
    let mounted = true;
    void calendarView.load().then(
      (component) => {
        if (mounted) setCalendar(() => component);
      },
      (error) => {
        if (mounted) setFailure({ error });
      },
    );
    return () => {
      mounted = false;
    };
  }, [Calendar]);
  if (failure) throw failure.error;
  return Calendar ? <Calendar {...props} /> : <LoadingRows count={6} />;
}
