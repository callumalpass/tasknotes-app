import { calendarDateToInstant } from "@tasknotes/model/calendar";
import { t } from "@lingui/core/macro";
import { parseDay, type Calendar, type ItemArg } from "@tasknotes/calendar";
import { useEffect, useMemo, useRef, useState, type RefObject } from "react";
import { dateFormatter } from "../i18n/date-formatter";
import { countLabel } from "../i18n/default-labels";
import { dateFromStorage, todayString, type TaskSummary } from "../domain/task";
import type { CalendarSettings } from "@tasknotes/model/calendar";
import type { TaskCollectionConfiguration } from "../domain/task-configuration";
import type { TaskViewExecution } from "../domain/view";
import { useCalendarEntries } from "./use-calendar-entries";
import type { CalendarEventData, TaskCalendarItem } from "./calendar-items";
import { compactAgendaDays } from "./calendar-agenda-days";

/** Where React draws a row: a task's own controls, or one Google event. */
const AGENDA_SLOTS = ".agenda-task-slot, .agenda-event-slot";

/** React owns row contents; the calendar retains its scrolling and drag layer. */
export function useCalendarAgenda({
  root,
  calendar,
  enabled,
  selected,
  items,
  locale,
  execution,
  identityTasks,
  configuration,
  display,
}: {
  root: RefObject<HTMLDivElement | null>;
  calendar: RefObject<Calendar<CalendarEventData> | null>;
  enabled: boolean;
  selected: string;
  items: readonly TaskCalendarItem[];
  locale: string;
  execution: TaskViewExecution;
  identityTasks: readonly TaskSummary[];
  configuration: TaskCollectionConfiguration;
  display: CalendarSettings;
}) {
  const zone = configuration.timezone;
  const previousSelection = useRef(selected);
  useEffect(() => {
    const changed = previousSelection.current !== selected;
    previousSelection.current = selected;
    if (!enabled || !changed) return;
    const frame = requestAnimationFrame(() => {
      root.current
        ?.querySelector<HTMLElement>(
          `.tnc-list-section[data-date="${selected}"]`,
        )
        ?.scrollIntoView({ block: "start" });
    });
    return () => cancelAnimationFrame(frame);
  }, [enabled, root, selected]);
  const [slots, setSlots] = useState<
    ReadonlyMap<HTMLElement, ItemArg<CalendarEventData>>
  >(new Map());
  const mountedSlots = useRef(
    new Map<HTMLElement, ItemArg<CalendarEventData>>(),
  );
  const publishing = useRef(false);
  // A calendar redraw mounts or removes a batch synchronously. Publish one
  // immutable portal snapshot after the batch instead of copying it per row.
  function publishSlots() {
    if (publishing.current) return;
    publishing.current = true;
    queueMicrotask(() => {
      publishing.current = false;
      setSlots(new Map(mountedSlots.current));
    });
  }
  // The strip owns its week (or expanded month). Its first DOM measurement
  // supplies the range, including past days omitted from the main agenda.
  const [stripRange, setStripRange] = useState<{
    start: Date;
    end: Date;
  } | null>(null);
  const entries = useCalendarEntries(
    execution,
    enabled ? stripRange : null,
    identityTasks,
    configuration,
    display,
  );

  function mount(arg: ItemArg<CalendarEventData>) {
    if (arg.variant !== "list" || arg.isMirror) return;
    const slot = arg.el.querySelector<HTMLElement>(AGENDA_SLOTS);
    if (!slot) return;
    // TaskRow supplies independent, named controls. The calendar wrapper must
    // not become a second button surrounding them. An event row has no
    // controls of its own, so its wrapper stays the one button that opens it.
    if (slot.matches(".agenda-task-slot")) {
      arg.el.removeAttribute("role");
      arg.el.removeAttribute("tabindex");
      arg.el.removeAttribute("aria-label");
    }
    mountedSlots.current.set(slot, arg);
    publishSlots();
  }

  function unmount({ el }: ItemArg<CalendarEventData>) {
    const slot = el.querySelector<HTMLElement>(AGENDA_SLOTS);
    if (!slot) return;
    if (mountedSlots.current.delete(slot)) publishSlots();
  }

  useEffect(() => {
    const host = root.current;
    if (!enabled || !host) return;
    // The calendar is an imperative renderer. Its strip is redrawn when the
    // list scrolls or another week is shown, independently of React. Decorate
    // those public DOM surfaces without taking ownership of their controls.
    function decorate() {
      const api = calendar.current;
      if (!api) return;
      const cells = host!.querySelectorAll<HTMLElement>(".tnc-strip-day");
      const firstDay = cells[0]?.dataset.date ?? "";
      const lastDay = cells[cells.length - 1]?.dataset.date ?? "";
      const startDay = dateFromStorage(firstDay);
      const endDay = dateFromStorage(lastDay);
      if (startDay && endDay) {
        endDay.setDate(endDay.getDate() + 1);
        const start = zone
          ? new Date(calendarDateToInstant(firstDay, zone))
          : startDay;
        const end = zone
          ? new Date(calendarDateToInstant(todayString(endDay), zone))
          : endDay;
        setStripRange((current) =>
          current?.start.getTime() === start.getTime() &&
          current.end.getTime() === end.getTime()
            ? current
            : { start, end },
        );
      }
      const fullDate = dateFormatter({
        weekday: "long",
        month: "long",
        day: "numeric",
        year: "numeric",
      });
      const shortWeekday = dateFormatter({ weekday: "short" });
      const today = todayString(new Date(), zone);
      let addedStripLabels = false;
      for (const cell of cells) {
        const value = cell.dataset.date ?? "";
        const day = parseDay(value);
        if (day === null) continue;
        const count = (entries.get(value) ?? []).filter(
          ({ modelEntry, timeEntry }) =>
            !timeEntry &&
            !modelEntry.isOverdueOnToday &&
            (api.opts.allDaySlot || !modelEntry.allDay),
        ).length;
        const date = new Date(`${value}T12:00:00`);
        const label = fullDate.format(date);
        // Let the rendered date and count name the button in reading order.
        // The description supplies the full date and explains the count.
        cell.removeAttribute("aria-label");
        cell.setAttribute(
          "aria-description",
          t`${label}, ${countLabel(count, "task")}`,
        );
        if (value === today) cell.setAttribute("aria-current", "date");
        else cell.removeAttribute("aria-current");
        let weekday = cell.querySelector<HTMLElement>(".agenda-strip-weekday");
        if (!weekday) {
          weekday = document.createElement("span");
          weekday.className = "agenda-strip-weekday";
          cell.prepend(weekday);
          addedStripLabels = true;
        }
        weekday.textContent = shortWeekday.format(date) + " ";
        let badge = cell.querySelector<HTMLElement>(".agenda-strip-count");
        if (!badge) {
          badge = document.createElement("span");
          badge.className = "agenda-strip-count";
          cell.append(badge);
        }
        badge.textContent = count ? " " + count : "";
        badge.hidden = count === 0;
      }
      const prev = host!.querySelector(".tnc-strip-prev");
      const next = host!.querySelector(".tnc-strip-next");
      prev?.setAttribute("aria-label", t`Previous week`);
      prev?.setAttribute("title", t`Previous week`);
      next?.setAttribute("aria-label", t`Next week`);
      next?.setAttribute("title", t`Next week`);
      host!.querySelector(".tnc-strip-today")?.removeAttribute("hidden");
      // The same controls expand to a month on phones; name that operation
      // accurately while retaining the familiar disclosure.
      if (host!.querySelector(".tnc-strip.is-expanded")) {
        prev?.setAttribute("aria-label", t`Previous month`);
        next?.setAttribute("aria-label", t`Next month`);
      }
      for (const section of host!.querySelectorAll<HTMLElement>(
        ".tnc-list-section",
      )) {
        const heading = section.querySelector<HTMLElement>(".tnc-list-day");
        if (!heading) continue;
        if (heading.querySelector(".task-section")) {
          heading.removeAttribute("role");
          heading.removeAttribute("aria-level");
          continue;
        }
        heading.setAttribute("role", "heading");
        heading.setAttribute("aria-level", "2");
        let badge = heading.querySelector<HTMLElement>(".agenda-day-count");
        if (!badge) {
          badge = document.createElement("span");
          badge.className = "agenda-day-count";
          const title = heading.querySelector(".tnc-list-lead-title");
          if (title) title.after(badge);
          else heading.append(badge);
        }
        const logicalCount =
          section.querySelector<HTMLElement>(".tnc-list-rows")?.dataset
            .agendaTaskCount;
        const count =
          logicalCount !== undefined
            ? Number(logicalCount)
            : section.querySelectorAll(
                ".tnc-item--list:not(.is-time-entry):not(.google-calendar-event)",
              ).length;
        badge.textContent = count ? " " + count : "";
        badge.hidden = count === 0;
        badge.setAttribute("aria-label", countLabel(count, "task"));
      }
      compactAgendaDays(host!, selected, locale, today);
      const sentinel = host!.querySelector<HTMLElement>(".tnc-list-more");
      if (sentinel) {
        let more = host!.querySelector<HTMLButtonElement>(".agenda-load-more");
        if (!more) {
          more = document.createElement("button");
          more.type = "button";
          more.className = "agenda-load-more";
          more.addEventListener("click", () => {
            const sections = host!.querySelectorAll<HTMLElement>(
              ".tnc-list-section[data-date]",
            );
            const last = parseDay(
              sections[sections.length - 1]?.dataset.date ?? "",
            );
            if (last !== null) api!.extendList(last + 8);
          });
          sentinel.after(more);
        }
        more.textContent = t`Show more days`;
      }
      // Navigation can measure the bare strip before its labels are restored.
      // If its final height is unchanged, ResizeObserver won't correct that value.
      if (addedStripLabels || !host!.ownerDocument.defaultView?.ResizeObserver)
        api.strip?.measure();
    }
    const observe = () =>
      observer.observe(host, { childList: true, subtree: true });
    const observer = new MutationObserver((changes) => {
      if (
        changes.every(
          ({ target }) =>
            target instanceof Element && target.closest(AGENDA_SLOTS),
        )
      )
        return;
      // Do not observe our own labels (or recursively redraw them).
      observer.disconnect();
      decorate();
      observe();
    });
    decorate();
    observe();
    const reveal = (event: MouseEvent) => {
      const day = (event.target as Element | null)?.closest<HTMLElement>(
        ".tnc-strip-day",
      )?.dataset.date;
      if (day) {
        observer.disconnect();
        compactAgendaDays(host, day, locale, todayString(new Date(), zone));
        observe();
      }
    };
    host.addEventListener("click", reveal, true);
    return () => {
      observer.disconnect();
      host.removeEventListener("click", reveal, true);
    };
  }, [root, calendar, enabled, items, locale, entries, selected, zone]);

  const stripTitle = useMemo(() => {
    if (!stripRange) return "";
    const lastShown = new Date(stripRange.end);
    lastShown.setDate(lastShown.getDate() - 1);
    return new Intl.DateTimeFormat(locale, {
      month: "short",
      day: "numeric",
    }).formatRange(stripRange.start, lastShown);
  }, [stripRange, locale]);
  const [expanded, setExpanded] = useState(false);
  useEffect(() => {
    const host = root.current;
    if (!enabled || !host) return;
    const update = () =>
      setExpanded(Boolean(host.querySelector(".tnc-strip.is-expanded")));
    const observer = new MutationObserver(update);
    observer.observe(host, {
      attributes: true,
      attributeFilter: ["class"],
      subtree: true,
    });
    update();
    return () => observer.disconnect();
  }, [enabled, root]);
  return { slots, mount, unmount, stripTitle, expanded };
}
