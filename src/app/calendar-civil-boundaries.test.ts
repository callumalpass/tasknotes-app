import { expect, it } from "vitest";
import {
  ItemStore,
  getTimeZone,
  layoutRow,
  parseDay,
  segmentOn,
} from "@tasknotes/calendar/core";
import { todayString } from "../domain/task";
import {
  projectTodayTasks,
  projectUpcomingTasks,
} from "../domain/task-occurrence";
import { TaskNotesTaskModel } from "../domain/tasknotes-model";
import { seededChoices } from "../test/seeded-choices";
import { compactAgendaDays } from "./calendar-agenda-days";

// Each instant is midnight ending the named civil day. The DST cases use
// midnight *after* the transition, when the new offset is already in force.
const boundaries = [
  ["Pacific/Honolulu", "2026-12-31", "2027-01-01T10:00Z"],
  ["America/Los_Angeles", "2026-03-08", "2026-03-09T07:00Z"],
  ["America/Los_Angeles", "2026-11-01", "2026-11-02T08:00Z"],
  ["UTC", "2024-02-29", "2024-03-01T00:00Z"],
  ["Australia/Melbourne", "2026-04-05", "2026-04-05T14:00Z"],
  ["Australia/Melbourne", "2026-10-04", "2026-10-04T13:00Z"],
  ["Pacific/Kiritimati", "2026-12-31", "2026-12-31T10:00Z"],
] as const;

function dayAfter(day: string, offset: number) {
  const date = new Date(day + "T00:00Z");
  date.setUTCDate(date.getUTCDate() + offset);
  return date.toISOString().slice(0, 10);
}

it.each(boundaries)(
  "moves agenda and occurrence buckets across %s midnight ending %s",
  (timezone, day, midnight) => {
    const model = new TaskNotesTaskModel({ timezone });
    const next = dayAfter(day, 1);
    const last = dayAfter(day, 2);
    const choose = seededChoices(739);
    const boundary = Date.parse(midnight);
    const instant = (delta: number) => new Date(boundary + delta).toISOString();
    const task = (
      id: string,
      fields: { due?: string; scheduled?: string; recurrence?: string },
    ) =>
      model.create({ title: id, ...fields }, { id, now: instant(-86400000) });
    const tasks = [
      task("timed", { due: instant(-1 - choose(60000)) }),
      task("floating", { scheduled: next + "T00:01", due: day }),
      task("series", { scheduled: day, recurrence: "FREQ=DAILY" }),
    ];
    for (const after of [false, true]) {
      const now = instant(after ? choose(60000) : -1 - choose(60000));
      const today = todayString(new Date(now), timezone);
      expect(today).toBe(after ? next : day);
      const root = document.createElement("div");
      root.innerHTML = [day, next]
        .map(
          (date) =>
            `<section class="tnc-list-section is-empty" data-date="${date}"></section>`,
        )
        .join("");
      compactAgendaDays(root, last, "en", today);
      expect(root.querySelector(".is-add-day")?.getAttribute("data-date")).toBe(
        after ? next : day,
      );
      const daily = projectTodayTasks(tasks, day, today, 20);
      expect(daily.overdue.map((e) => e.key)).toEqual(
        after ? ["timed", "series:" + day] : [],
      );
      expect(daily.today.map((e) => e.key)).toEqual(
        after ? ["floating", "series:" + next] : ["timed", "series:" + day],
      );
      const upcoming = projectUpcomingTasks(tasks, today, last, 20);
      expect(
        upcoming.groups.map((g) => [g.date, g.tasks.map((e) => e.key)]),
      ).toEqual([
        ...(after ? [] : [[next, ["floating", "series:" + next]]]),
        [last, ["series:" + last]],
      ]);
    }
  },
);

it.each(boundaries)(
  "clips timed week segments and month rows in %s across %s",
  (timezone, day, midnight) => {
    const zone = getTimeZone(timezone);
    const store = new ItemStore(zone);
    const boundary = Date.parse(midnight);
    const minutes = 1 + seededChoices(738)(59);
    store.setAll([
      {
        id: "timed",
        title: "Overnight",
        start: new Date(boundary - minutes * 60000).toISOString(),
        end: new Date(boundary + minutes * 60000).toISOString(),
      },
      {
        id: "span",
        title: "Across rows",
        allDay: true,
        start: dayAfter(day, -2),
        end: dayAfter(day, 3),
      },
    ]);
    const timed = store.get("timed")!;
    const span = store.get("span")!;
    expect(segmentOn(timed, parseDay(day)!, zone)).toMatchObject({
      startMin: 1440 - minutes,
      endMin: 1440,
      isStart: true,
      isEnd: false,
    });
    expect(segmentOn(timed, parseDay(dayAfter(day, 1))!, zone)).toMatchObject({
      startMin: 0,
      endMin: minutes,
      isStart: false,
      isEnd: true,
    });
    for (const first of [-6, 1]) {
      const days = Array.from({ length: 7 }, (_, i) =>
        parseDay(dayAfter(day, first + i))!,
      );
      expect(layoutRow([span], days).placements).toMatchObject(
        first < 0
          ? [{ startCol: 4, endCol: 7, isStart: true, isEnd: false }]
          : [{ startCol: 0, endCol: 2, isStart: false, isEnd: true }],
      );
    }
  },
);
