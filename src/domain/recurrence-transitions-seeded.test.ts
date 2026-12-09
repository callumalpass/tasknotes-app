import { expect, it } from "vitest";
import { TaskNotesTaskModel } from "./tasknotes-model";
import { taskOccurrenceForDate } from "./task-occurrence";
import { seededChoices } from "../test/seeded-choices";

const scenarios = [
  {
    timezone: "America/Los_Angeles",
    utcHour: "00:05",
    rule: "DTSTART:20240228T090000Z;FREQ=DAILY",
    days: [
      "2024-02-28",
      "2024-02-29",
      "2024-03-01",
      "2024-03-02",
      "2024-03-03",
    ],
    utcDays: ["2024-02-29", "2024-03-01", "2024-03-02", "2024-03-03"],
  },
  {
    timezone: "Pacific/Auckland",
    utcHour: "12:00",
    rule: "DTSTART:20240228T090000Z;FREQ=DAILY",
    days: [
      "2024-02-28",
      "2024-02-29",
      "2024-03-01",
      "2024-03-02",
      "2024-03-03",
    ],
    utcDays: ["2024-02-27", "2024-02-28", "2024-02-29", "2024-03-01"],
  },
  {
    timezone: "America/Los_Angeles",
    utcHour: "00:05",
    rule: "DTSTART:20240131T090000Z;FREQ=MONTHLY;BYMONTHDAY=-1",
    days: ["2024-01-31", "2024-02-29", "2024-03-31", "2024-04-30"],
    utcDays: ["2024-02-01", "2024-03-01", "2024-04-01"],
  },
  {
    timezone: "Pacific/Auckland",
    utcHour: "12:00",
    rule: "DTSTART:20250131T090000Z;FREQ=MONTHLY;BYMONTHDAY=-1",
    days: ["2025-01-31", "2025-02-28", "2025-03-31", "2025-04-30"],
    utcDays: ["2025-01-30", "2025-02-27", "2025-03-30"],
  },
] as const;

it.each(scenarios)(
  "replays completion, skip and their inverses for $rule in $timezone",
  ({ timezone, utcHour, days, utcDays, rule }) => {
    for (const seed of [17, 139, 4093]) {
      const choose = seededChoices(seed);
      const model = new TaskNotesTaskModel({ timezone });
      let task = model.create(
        {
          title: "Recurring check",
          scheduled: `${days[0]}T09:00`,
          due: `${days[0]}T10:00`,
          recurrence: rule,
        },
        { id: "series", now: "2024-02-25T00:00:00Z" },
      );
      const histories = new Map<string, "toggle" | "skip">();
      let expectedDueDay: string = days[0];
      for (const [step, instantDay] of utcDays.entries()) {
        const currentDate = days[step]!;
        const nextDate = days[step + 1]!;
        const now = `${instantDay}T${utcHour}:00Z`;
        const first = choose(2) === 0 ? "toggle" : "skip";
        const second = first === "toggle" ? "skip" : "toggle";
        // Apply, reverse, reapply, then replace the state with the other action.
        const actions = [first, first, first, second] as const;
        for (const [transition, action] of actions.entries()) {
          const message = `${timezone} seed=${seed} day=${currentDate} transition=${transition} action=${action}`;
          const context = { now, currentDate };
          const updated = model[action](task, context);
          expect(model[action](model.read(task), context), message).toEqual(
            updated,
          );
          const previousScheduledDay = histories.has(currentDate)
            ? nextDate
            : currentDate;
          if (histories.get(currentDate) === action)
            histories.delete(currentDate);
          else histories.set(currentDate, action);
          const scheduledDay = histories.has(currentDate)
            ? nextDate
            : currentDate;
          expect(updated.scheduled, message).toBe(`${scheduledDay}T09:00`);
          // The plugin measures a skip's due offset from the selected occurrence.
          // Unskipping can move the schedule back while leaving the due day in place.
          const offsetBase =
            action === "skip" ? currentDate : previousScheduledDay;
          expectedDueDay = new Date(
            Date.parse(expectedDueDay) +
              Date.parse(scheduledDay) -
              Date.parse(offsetBase),
          )
            .toISOString()
            .slice(0, 10);
          expect(updated.due, message).toBe(`${expectedDueDay}T10:00`);
          const reloaded = model.read(updated);
          expect(reloaded.completeInstances, message).toEqual(
            [...histories]
              .filter(([, state]) => state === "toggle")
              .map(([day]) => day),
          );
          expect(reloaded.skippedInstances, message).toEqual(
            [...histories]
              .filter(([, state]) => state === "skip")
              .map(([day]) => day),
          );
          expect(
            taskOccurrenceForDate(reloaded, nextDate),
            message,
          ).toMatchObject({
            completed: false,
            skipped: false,
          });
          expect(model.read(reloaded), message).toEqual(reloaded);
          task = reloaded;
        }
      }
    }
  },
);
