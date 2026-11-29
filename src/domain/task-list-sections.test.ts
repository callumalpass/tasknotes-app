import { describe, expect, it } from "vitest";

import {
  scheduleRowsTodayUpdates,
  sectionTaskViewRows,
  taskListSectionMoveInput,
  todayCaptureDefaults,
} from "./task-list-sections";
import { taskDatePart, taskTimePart } from "./task";

import type { Task } from "./task";
import type { TaskViewRow } from "./view";

describe("sectionTaskViewRows", () => {
  it("orders overdue by their oldest effective date unless an explicit order wins", () => {
    const rows = [
      row("newer", { scheduled: "2026-07-24" }),
      row("oldest", { scheduled: "2026-07-25", due: "2026-07-10" }),
      row("middle", { due: "2026-07-20" }),
    ];
    expect(
      sectionTaskViewRows(rows, "day", "2026-07-26")[0]?.rows.map(
        ({ task }) => task.id,
      ),
    ).toEqual(["oldest", "middle", "newer"]);
    expect(
      sectionTaskViewRows(rows, "day", "2026-07-26", { preserveOrder: true })[0]
        ?.rows,
    ).toEqual(rows);
  });
  it("keeps equal local days stable across the DST change and reorders edited dates", () => {
    const east = row("Réviser", {
      scheduled: "2026-11-01T03:30:00Z",
      timezone: "America/New_York", // October 31, before the clocks go back.
      recurrence: "FREQ=DAILY",
    });
    const west = row("東京", {
      scheduled: "2026-11-01T06:30:00Z",
      timezone: "America/Los_Angeles", // Still October 31.
      occurrenceDate: "2026-10-31",
    });
    const later = row("later", { due: "2026-11-01" });
    const rows = [later, west, east];
    const overdue = () =>
      sectionTaskViewRows(rows, "day", "2026-11-02")[0].rows;
    expect(overdue()).toEqual([west, east, later]);
    east.task.due = "2026-10-29";
    expect(overdue()).toEqual([east, west, later]);
    expect(rows).toEqual([later, west, east]);
  });

  it("accepts an empty collection and retains every tied row in a large section", () => {
    expect(sectionTaskViewRows([], "day", "2026-11-02")).toEqual([]);
    const rows = Array.from({ length: 1000 }, (_, index) =>
      row(String(index), { due: "2026-11-01" }),
    );
    expect(sectionTaskViewRows(rows, "day", "2026-11-02")[0].rows).toEqual(
      rows,
    );
  });

  it("adds a presentation hierarchy while preserving row order", () => {
    const rows = [
      row("anytime-1"),
      row("today-1", { scheduled: "2026-07-26T09:00" }),
      row("overdue-1", { due: "2026-07-25" }),
      row("today-2", { due: "2026-07-26" }),
      row("later-1", { scheduled: "2026-07-27" }),
      row("anytime-2"),
    ];

    expect(sectionTaskViewRows(rows, "day", "2026-07-26")).toEqual([
      {
        key: "today",
        label: "Today",
        rows: [rows[1], rows[3]],
      },
      {
        key: "overdue",
        label: "Overdue",
        rows: [rows[2]],
      },
      {
        key: "anytime",
        label: "Anytime",
        rows: [rows[0], rows[5]],
      },
      {
        key: "later",
        label: "Later",
        rows: [rows[4]],
      },
    ]);
  });

  it("can expose empty day lanes while arranging tasks", () => {
    expect(
      sectionTaskViewRows(
        [row("today", { due: "2026-07-26" })],
        "day",
        "2026-07-26",
        {
          includeEmpty: true,
        },
      ).map(({ key, rows }) => [key, rows.length]),
    ).toEqual([
      ["today", 1],
      ["overdue", 0],
      ["anytime", 0],
      ["later", 0],
    ]);
  });

  it("defines reusable mutations for every day destination", () => {
    const scheduled = row("scheduled", {
      scheduled: "2026-07-20T09:30",
      due: "2026-07-30",
    }).task;
    const due = row("due", { due: "2026-07-20T17:00" }).task;

    expect(
      taskListSectionMoveInput(scheduled, "day", "today", "2026-07-26"),
    ).toEqual({ scheduled: "2026-07-26T09:30" });
    expect(
      taskListSectionMoveInput(due, "day", "overdue", "2026-07-26"),
    ).toEqual({ due: "2026-07-25T17:00" });
    expect(taskListSectionMoveInput(due, "day", "later", "2026-07-26")).toEqual(
      { due: "2026-07-27T17:00" },
    );
    expect(
      taskListSectionMoveInput(scheduled, "day", "anytime", "2026-07-26"),
    ).toEqual({ scheduled: null, due: null });
  });

  it("uses the active local wall time when changing an instant's day", () => {
    const task = row("offset", {
      scheduled: "2026-07-20T23:30:00+10:00",
    }).task;

    const update = taskListSectionMoveInput(task, "day", "today", "2026-07-26");
    expect(taskDatePart(update?.scheduled ?? undefined)).toBe("2026-07-26");
    expect(taskTimePart(update?.scheduled ?? undefined)).toBe(
      taskTimePart(task.scheduled),
    );
  });
});

describe("scheduleRowsTodayUpdates", () => {
  it("schedules overdue rows today like the t shortcut, moving only a missed Due", () => {
    const rows = [
      row("scheduled", { scheduled: "2026-07-20T09:30", due: "2026-07-30" }),
      row("due-only", { due: "2026-07-24" }),
      row("repeating", {
        scheduled: "2026-07-22",
        recurrence: "FREQ=DAILY",
      }),
      row("done", { scheduled: "2026-07-21", completed: true }),
    ];

    expect(scheduleRowsTodayUpdates(rows, "2026-07-26")).toEqual([
      {
        id: "scheduled",
        input: { scheduled: "2026-07-26T09:30" },
        undo: { scheduled: "2026-07-20T09:30" },
      },
      {
        id: "due-only",
        input: { scheduled: "2026-07-26", due: "2026-07-26" },
        undo: { scheduled: null, due: "2026-07-24" },
      },
      {
        id: "repeating",
        input: { scheduled: "2026-07-26" },
        undo: { scheduled: "2026-07-22" },
      },
    ]);
  });

  it("places every rescheduled row in the Today section", () => {
    const rows = [
      row("scheduled", { scheduled: "2026-07-20T09:30" }),
      row("due-only", { due: "2026-07-24" }),
    ];
    const moved = scheduleRowsTodayUpdates(rows, "2026-07-26").map(
      ({ input }, index) => ({
        ...rows[index],
        task: { ...rows[index].task, scheduled: input.scheduled ?? undefined },
      }),
    );

    expect(
      sectionTaskViewRows(moved, "day", "2026-07-26").map(({ key, rows }) => [
        key,
        rows.length,
      ]),
    ).toEqual([["today", 2]]);
  });
});

function row(id: string, patch: Partial<Task> = {}): TaskViewRow {
  return {
    values: {},
    task: {
      id,
      path: `tasks/${id}.md`,
      title: id,
      status: "open",
      completed: false,
      archived: false,
      priority: "normal",
      body: "",
      createdAt: "2026-07-26T00:00:00Z",
      updatedAt: "2026-07-26T00:00:00Z",
      tags: [],
      contexts: [],
      projects: [],
      blockedBy: [],
      completeInstances: [],
      skippedInstances: [],
      reminders: [],
      timeEntries: [],
      customProperties: {},
      revision: 1,
      frontmatter: {},
      ...patch,
      attachments: patch.attachments ?? [],
    },
  };
}

describe("todayCaptureDefaults", () => {
  it("schedules a task added to Today for today unless a date is set", () => {
    const tasks = sectionTaskViewRows(
      [
        row("added", {
          scheduled: todayCaptureDefaults({ tags: ["x"] }, "2026-07-26")
            .scheduled,
        }),
      ],
      "day",
      "2026-07-26",
    );
    expect(tasks.map((section) => section.key)).toEqual(["today"]);
    expect(todayCaptureDefaults({ due: "2026-07-30" }, "2026-07-26")).toEqual({
      due: "2026-07-30",
    });
  });

  it("agrees with Upcoming about a missed deadline behind a later date", () => {
    const today = "2026-07-26";
    const sections = sectionTaskViewRows(
      [
        row("deferred", { scheduled: "2026-07-30", due: "2026-07-25" }),
        row("answered", { scheduled: today, due: "2026-07-25" }),
        row("slipped", { scheduled: "2026-07-25", due: "2026-07-30" }),
      ],
      "day",
      today,
    );
    expect(
      sections.map(({ key, rows }) => [key, rows.map(({ task }) => task.id)]),
    ).toEqual([
      ["today", ["answered"]],
      ["overdue", ["deferred", "slipped"]],
    ]);
  });

  it("clears a missed deadline when a task is dropped on Later", () => {
    const task = row("late", { scheduled: "2026-07-20", due: "2026-07-25" });
    expect(
      taskListSectionMoveInput(task.task, "day", "later", "2026-07-26"),
    ).toEqual({ scheduled: "2026-07-27", due: "2026-07-27" });
  });
});
