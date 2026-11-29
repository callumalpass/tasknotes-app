import { expect, it } from "vitest";
import type { TaskSummary } from "../domain/task";
import { TaskNotesTaskModel } from "../domain/tasknotes-model";
import { emptyViewDraft } from "../domain/view-document";
import { groupTaskViewRows } from "../domain/view-grouping";
import { tasksForViewDraft } from "../domain/view-preview";
import { seededChoices } from "../test/seeded-choices";
import { ConnectedTaskIndex } from "./connected-task-index";

const now = "2024-02-29T00:05:00Z";
const statuses = ["open", "done"] as const;
const priorities = ["high", "low"] as const;
const contexts = ["desk", "away"] as const;
const projects = ["Alpha", "Beta"] as const;

it.each([19, 173, 4021])(
  "matches fresh task projection, filters and groups (seed %i)",
  (seed) => {
    const choose = seededChoices(seed);
    const model = new TaskNotesTaskModel({ timezone: "America/Los_Angeles" });
    const draft = emptyViewDraft("obsidian-bases");
    const index = new ConnectedTaskIndex<{
      task: TaskSummary;
      recordId: string;
    }>();
    const records = new Map<
      string,
      { path: string; frontmatter: Record<string, unknown> }
    >();
    const seenPaths = new Set<string>();
    const recordId = (id: string) => `record-${id}`;
    const project = (id: string) => {
      const task = model.readSummary(records.get(id)!);
      index.set(id, { task, recordId: recordId(id) });
    };
    const fields = (step: number) => ({
      title: `Task at step ${step}`,
      status: statuses[choose(statuses.length)]!,
      priority: priorities[choose(priorities.length)]!,
      contexts: [contexts[choose(contexts.length)]!],
      projects: [projects[choose(projects.length)]!],
    });

    for (let step = 0; step < 100; step++) {
      const ids = [...records.keys()];
      const operation = ids.length === 0 ? 0 : choose(5);
      const id = ids[choose(Math.max(1, ids.length))]!;
      const current = records.get(id)!;
      switch (operation) {
        case 0: {
          const created = model.create(fields(step), {
            id: `task-${step}`,
            now,
          });
          records.set(created.id, {
            path: created.path,
            frontmatter: created.frontmatter,
          });
          seenPaths.add(created.path);
          project(created.id);
          break;
        }
        case 1: {
          current.frontmatter = { ...current.frontmatter, ...fields(step) };
          project(id);
          break;
        }
        case 2:
          current.path = `Moved/${step}.md`;
          seenPaths.add(current.path);
          project(id);
          break;
        case 3:
          records.delete(id);
          index.delete(id);
          break;
        case 4: {
          const done = model.config.statuses.find(
            ({ value }) => value === "done",
          )!;
          done.isCompleted = !done.isCompleted;
          model.config.timezone =
            model.config.timezone === "Pacific/Auckland"
              ? "America/Los_Angeles"
              : "Pacific/Auckland";
          for (const key of records.keys()) project(key);
          break;
        }
      }

      const message = `seed=${seed} step=${step} operation=${operation}`;
      const fresh = new TaskNotesTaskModel(model.configuration());
      const expected = [...records.values()].map((record) =>
        fresh.readSummary(record),
      );
      const actual = index.list({ status: "all" });
      expect(actual, message).toHaveLength(expected.length);
      expect(new Map(actual.map((task) => [task.id, task])), message).toEqual(
        new Map(expected.map((task) => [task.id, task])),
      );
      expect(index.list(), message).toHaveLength(
        expected.filter((task) => !task.completed).length,
      );
      const byPath = new Map(expected.map((task) => [task.path, task.id]));
      for (const path of seenPaths) {
        expect(index.atPath(path)?.task.id, `${message} path=${path}`).toBe(
          byPath.get(path),
        );
      }
      if (operation === 3)
        expect(index.taskIdForRecord(recordId(id)), message).toBeUndefined();

      // Rotate every clause through independent choices while reusing the draft.
      const status = statuses[choose(statuses.length)];
      const priority = priorities[choose(priorities.length)];
      const context = contexts[choose(contexts.length)];
      const projectName = projects[choose(projects.length)];
      const predicates = [
        [
          `status == "${status}"`,
          (task: TaskSummary) => task.status === status,
        ],
        [
          `priority == "${priority}"`,
          (task: TaskSummary) => task.priority === priority,
        ],
        [
          `list(contexts).contains("${context}")`,
          (task: TaskSummary) => task.contexts.includes(context!),
        ],
        [
          `list(projects).contains("${projectName}")`,
          (task: TaskSummary) => task.projects.includes(projectName!),
        ],
      ] as const;
      for (const clauses of [...predicates.map((pair) => [pair]), predicates]) {
        draft.filter = clauses.map(([source]) => source).join(" && ");
        const matched = tasksForViewDraft(draft, actual);
        const matching = expected.filter((task) =>
          clauses.every(([, test]) => test(task)),
        );
        expect(
          matched?.map(({ id }) => id).sort(),
          `${message} filter=${draft.filter}`,
        ).toEqual(matching.map(({ id }) => id).sort());
      }

      const rows = actual.map((task) => ({
        task,
        values: { status: task.status, priority: task.priority },
      }));
      const groups = statuses.flatMap((status) =>
        priorities.map((priority) => ({
          values: { status, priority },
          count: expected.filter(
            (task) => task.status === status && task.priority === priority,
          ).length,
          summaries: {},
        })),
      );
      expect(
        groupTaskViewRows({ rows, groups }).map((group) => ({
          values: group.values,
          ids: group.rows.map(({ task }) => task.id).sort(),
        })),
        message,
      ).toEqual(
        groups.map(({ values }) => ({
          values,
          ids: expected
            .filter(
              (task) =>
                task.status === values.status &&
                task.priority === values.priority,
            )
            .map(({ id }) => id)
            .sort(),
        })),
      );
    }
  },
);
