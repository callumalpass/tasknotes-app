import { expect, it } from "vitest";
import { DemoTaskRepository } from "./demo-task-repository";

it("keeps whole-board group counts and page snapshots while projecting pages on demand", async () => {
  const repository = new DemoTaskRepository(405);
  const view = (await repository.listViews())
    .flatMap((doc) => doc.views)
    .find((view) => view.id === "work-board")!;
  const full = await repository.executeView(view);
  const pages = repository.iterateView(view, { cumulative: true });
  const iterator = pages[Symbol.asyncIterator]();
  const page = await iterator.next();
  if (page.done) throw new Error("Expected the first board page");
  const first = page.value;
  expect(first.rows).toEqual(full.rows.slice(0, 200));
  expect(first.groups).toEqual(full.groups);
  expect(first.groups.reduce((sum, group) => sum + group.count, 0)).toBe(405);
  first.rows[0]!.task.tags.push("external");
  expect((await repository.cachedViewExecution(view))?.rows).toEqual(
    full.rows.slice(0, 200),
  );
  expect((await iterator.next()).value?.rows).toEqual(full.rows.slice(0, 400));
  const last = (await iterator.next()).value!;
  expect(last.rows).toEqual(full.rows);
  expect(last.hasMore).toBe(false);
  expect((await iterator.next()).done).toBe(true);
});

it("projects selected columns and keeps their values detached", async () => {
  const repository = new DemoTaskRepository(1);
  const board = (await repository.listViews())
    .flatMap((doc) => doc.views)
    .find((view) => view.id === "work-board")!;
  const view = {
    ...board,
    properties: [{ key: "note.tags" }],
  };
  const { rows } = await repository.executeView(view);
  const row = rows[0]!;
  expect(Object.keys(row.values).sort()).toEqual(["note.tags", "status"]);
  (row.values["note.tags"] as string[]).push("external");
  const next = (await repository.executeView(view)).rows[0]!;
  expect(next.values["note.tags"]).not.toContain("external");

  await repository.update(row.task.id, { tags: ["edited"] });
  const edited = (await repository.executeView(view)).rows[0]!;
  expect(edited.values["note.tags"]).toContain("edited");
  expect(next.values["note.tags"]).not.toContain("edited");
});
