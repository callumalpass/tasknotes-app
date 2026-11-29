import { describe, expect, it } from "vitest";

import { taskRowRelations } from "./task-row-relations";

import type { TaskSummary } from "./task";

function task(id: string, patch: Partial<TaskSummary> = {}): TaskSummary {
  return {
    id,
    path: `Tasks/${id}.md`,
    title: id,
    status: "open",
    completed: false,
    archived: false,
    priority: "normal",
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
    tags: [],
    contexts: [],
    projects: [],
    attachments: [],
    blockedBy: [],
    completeInstances: [],
    skippedInstances: [],
    reminders: [],
    timeEntries: [],
    customProperties: {},
    revision: 1,
    frontmatter: {},
    ...patch,
  };
}

describe("taskRowRelations", () => {
  it("counts the tasks that name a task as their project", () => {
    const relations = taskRowRelations([
      task("parent"),
      task("one", { projects: ["![[parent]]"] }),
      task("two", { projects: ["[[Tasks/parent]]"], completed: true }),
      task("three", { projects: ["![Parent](Tasks/parent.md)"] }),
      task("elsewhere", { projects: ["[[Some note]]"] }),
    ]);
    expect(relations).toEqual({
      parent: { subtasks: 3, subtasksDone: 1, blockedBy: 0 },
    });
  });

  it("leaves archived subtasks out and counts a repeated link once", () => {
    const relations = taskRowRelations([
      task("parent"),
      task("old", { projects: ["[[parent]]"], archived: true }),
      task("twice", { projects: ["[[parent]]", "[[Tasks/parent]]"] }),
      task("self", { projects: ["[[self]]"] }),
    ]);
    expect(relations).toEqual({
      parent: { subtasks: 1, subtasksDone: 0, blockedBy: 0 },
    });
  });

  it("marks a task blocked only while a dependency is still open", () => {
    const relations = taskRowRelations([
      task("open"),
      task("done", { completed: true }),
      task("shelved", { archived: true }),
      task("waiting", {
        blockedBy: [
          { uid: "open", reltype: "FINISHTOSTART" },
          { uid: "[[done]]", reltype: "FINISHTOSTART" },
          { uid: "shelved", reltype: "FINISHTOSTART" },
          { uid: "[[missing]]", reltype: "FINISHTOSTART" },
        ],
      }),
      task("clear", { blockedBy: [{ uid: "done", reltype: "FINISHTOSTART" }] }),
      task("finished", {
        completed: true,
        blockedBy: [{ uid: "open", reltype: "FINISHTOSTART" }],
      }),
    ]);
    expect(relations).toEqual({
      waiting: { subtasks: 0, subtasksDone: 0, blockedBy: 1 },
    });
  });

  it("uses the first basename, last full path and last exact ID", () => {
    const tasks = [
      task("basename", { path: "旧/Équipe.md" }),
      task("older", { path: "Tasks/Équipe.md" }),
      task("path", { path: "Tasks/ÉQUIPE.md" }),
      task("Équipe", { path: "Active/UID.md" }),
      task("Équipe", { path: "Archive/UID.md", archived: true }),
      task("waiting", {
        projects: [
          "[[équipe|Équipe]]",
          "[Project](/Tasks/%C3%89quipe.md#Notes)",
          "[[Tasks\\Équipe]]",
          "[[missing %XX]]",
          "",
        ],
        blockedBy: [
          { uid: "Équipe", reltype: "FINISHTOSTART" },
          { uid: "[[Tasks/Équipe]]", reltype: "FINISHTOSTART" },
          { uid: "[Project](/Tasks/%C3%89quipe.md)", reltype: "FINISHTOSTART" },
        ],
      }),
    ];
    expect(taskRowRelations(tasks.values())).toEqual({
      basename: { subtasks: 1, subtasksDone: 0, blockedBy: 0 },
      path: { subtasks: 1, subtasksDone: 0, blockedBy: 0 },
      waiting: { subtasks: 0, subtasksDone: 0, blockedBy: 1 },
    });
  });

  it("rebuilds the lookups after an edit to the same collection", () => {
    const parent = task("parent", { path: "Tasks/%XX.md" });
    const child = task("child", {
      projects: ["[[Tasks/%XX]]"],
      blockedBy: [{ uid: "parent", reltype: "FINISHTOSTART" }],
    });
    const tasks = [parent, child];
    expect(taskRowRelations(tasks)).toEqual({
      parent: { subtasks: 1, subtasksDone: 0, blockedBy: 0 },
      child: { subtasks: 0, subtasksDone: 0, blockedBy: 1 },
    });

    tasks[0] = { ...parent, path: "Tasks/Renamed.md", completed: true };
    expect(taskRowRelations(tasks)).toEqual({});
    expect(taskRowRelations([])).toEqual({});
  });

  it("matches uppercase I using the runtime locale's lowercase spelling", () => {
    const target = "Tasks/INVEST".toLocaleLowerCase();
    expect(
      taskRowRelations([
        task("parent", { path: "Tasks/INVEST.md" }),
        task("child", { projects: [`[[${target}]]`] }),
      ]),
    ).toEqual({
      parent: { subtasks: 1, subtasksDone: 0, blockedBy: 0 },
    });
  });

  it("counts UID blockers across 10,000 tasks with floating and offset dates", () => {
    const tasks = Array.from({ length: 10_000 }, (_, index) =>
      task(String(index), {
        timezone: "America/New_York",
        scheduled: index % 2 ? "2026-03-08T01:30" : "2026-03-08T07:30:00Z",
        blockedBy: index ? [{ uid: "0", reltype: "FINISHTOSTART" }] : [],
      }),
    );
    const relations = taskRowRelations(tasks.values());
    expect(Object.keys(relations)).toHaveLength(9_999);
    expect(relations["9999"]).toEqual({
      subtasks: 0,
      subtasksDone: 0,
      blockedBy: 1,
    });
  });
});
