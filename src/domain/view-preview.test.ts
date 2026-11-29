import { describe, expect, it } from "vitest";

import { TaskNotesTaskModel } from "./tasknotes-model";
import { emptyViewDraft } from "./view-document";
import { previewViewDraft, tasksForViewDraft } from "./view-preview";

describe("previewViewDraft", () => {
  it("evaluates an unsaved Bases filter against collection tasks", () => {
    const model = new TaskNotesTaskModel();
    const tasks = [
      model.create(
        { title: "Open task", status: "open" },
        { id: "open", now: "2026-08-07T00:00:00Z" },
      ),
      model.create(
        { title: "Finished task", status: "open" },
        { id: "done", now: "2026-08-07T00:00:00Z" },
      ),
    ];
    const draft = {
      ...emptyViewDraft("obsidian-bases"),
      filter: 'note["title"] == "Finished task"',
    };

    expect(previewViewDraft(draft, tasks)).toEqual({
      kind: "live",
      count: 1,
      tasks: [tasks[1]],
    });
  });

  it("resolves the current note by filename while filtering on file and task fields", () => {
    const model = new TaskNotesTaskModel();
    const task = model.create({ title: "Planning" }, { id: "planning" });
    const draft = {
      ...emptyViewDraft("obsidian-bases"),
      filter:
        'link("PLANNING").asFile().path == file.path && note.title == "Planning"',
    };

    expect(previewViewDraft(draft, [task]).tasks).toEqual([task]);
  });

  it.each(["direct", "formula"])(
    "keeps repeated timed values intact in a %s date filter",
    (kind) => {
      const model = new TaskNotesTaskModel();
      const scheduled = "2026-08-07T14:00";
      const tasks = [scheduled, "2026-08-07T09:00", scheduled].map((value, i) =>
        model.create({ title: String(i), scheduled: value }, { id: String(i) }),
      );
      const draft = emptyViewDraft("obsidian-bases");
      const expression =
        'date(note.scheduled).date() == date("2026-08-07") && date(note.scheduled).time() == "14:00:00"';
      draft.filter = kind === "direct" ? expression : "formula.visible";
      if (kind === "formula") {
        draft.computedProperties = [
          { name: "visible", expression, scope: "view" },
        ];
      }
      expect(previewViewDraft(draft, tasks).tasks).toEqual([
        tasks[0],
        tasks[2],
      ]);
    },
  );

  it("sorts using a dependent formula across the repeated DST hour and keeps ties stable", () => {
    const model = new TaskNotesTaskModel();
    const task = model.create({ title: "Révision" }, { id: "series" });
    const tasks = [
      "2026-11-01T01:30:00-05:00",
      "2026-11-01T01:30:00-04:00",
      "2026-11-01T06:30:00Z",
    ].map((scheduled, index) => ({
      ...task,
      id: String(index),
      scheduled,
      frontmatter: { "formula.rank": 99 },
    }));
    const draft = emptyViewDraft("obsidian-bases");
    draft.computedProperties = [
      {
        name: "early",
        expression: 'date(note.scheduled) < date("2026-11-01T06:00:00Z")',
        scope: "source",
      },
      { name: " rank ", expression: "if(formula.early, 2, 1)", scope: "view" },
    ];
    draft.sort = [{ property: 'note["formula.rank"]', direction: "desc" }];
    expect(tasksForViewDraft(draft, [])).toEqual([]);
    expect(tasksForViewDraft(draft, tasks)).toEqual([
      tasks[1],
      tasks[0],
      tasks[2],
    ]);

    draft.computedProperties[1].expression = "if(formula.early, 0, 1)";
    expect(tasksForViewDraft(draft, tasks)).toEqual([
      tasks[0],
      tasks[2],
      tasks[1],
    ]);
    expect(tasks[1].frontmatter["formula.rank"]).toBe(99);
  });

  it("uses filter-only formulas and keeps undeclared formula keys from the note", () => {
    const model = new TaskNotesTaskModel();
    const task = model.create({ title: "親" }, { id: "parent" });
    const tasks = [1, 2, 3, 4, 5].map((rank) => ({
      ...task,
      id: String(rank),
      frontmatter: { "formula.順位": rank, points: rank },
    }));
    const draft = emptyViewDraft("obsidian-bases");
    draft.computedProperties = [
      { name: "visible", expression: "note.points > 1", scope: "view" },
    ];
    draft.filter = "formula.visible";
    draft.sort = [{ property: "formula.順位", direction: "desc" }];
    expect(previewViewDraft(draft, tasks)).toEqual({
      kind: "live",
      count: 4,
      tasks: [tasks[4], tasks[3], tasks[2]],
    });
  });

  it("evaluates nested filter formulas against each row and reads the current draft on every scan", () => {
    const model = new TaskNotesTaskModel();
    const base = model.create({ title: "Réviser" }, { id: "review" });
    const tasks = [
      "2026-11-01T01:30:00-05:00",
      "2026-11-01T01:30:00-04:00",
      "malformed date",
      undefined,
    ].map((scheduled, index) => ({
      ...base,
      id: String(index),
      scheduled,
      timezone: "America/New_York",
      frontmatter: { 次の手順: 0 },
      customProperties: { 次の手順: 1 },
    }));
    const draft = emptyViewDraft("obsidian-bases");
    draft.computedProperties = [
      {
        name: " eligible ",
        expression: 'note["次の手順"] == 1',
        scope: "source",
      },
      {
        name: "early",
        expression: 'date(note.scheduled) < date("2026-11-01T06:00:00Z")',
        scope: "source",
      },
      {
        name: "visible",
        expression: "formula.eligible && formula.early",
        scope: "view",
      },
    ];
    draft.filter = { and: ["formula.visible", 'note.title == "Réviser"'] };
    expect(tasksForViewDraft(draft, [])).toEqual([]);
    expect(tasksForViewDraft(draft, tasks)).toEqual([tasks[1]]);

    tasks[1] = { ...tasks[1], customProperties: { 次の手順: 0 } };
    expect(tasksForViewDraft(draft, tasks)).toEqual([]);

    draft.computedProperties[0].expression = 'note["次の手順"] == 0';
    expect(tasksForViewDraft(draft, tasks)).toEqual([tasks[1]]);
  });

  it.each([
    ["", "formula.visible == null", true],
    ["(", "formula.visible == null", false],
    ["true &&", "formula.visible", true],
    ["formula.visible", "formula.visible", false],
    ["true", "formula.visible &&", null],
  ] as const)(
    "preserves evaluator behavior for formula %j in filter %j",
    (expression, filter, matches) => {
      const task = new TaskNotesTaskModel().create(
        { title: "Task" },
        { id: "task" },
      );
      const draft = emptyViewDraft("obsidian-bases");
      draft.filter = filter;
      draft.computedProperties = [
        { name: "visible", expression, scope: "view" },
      ];
      expect(tasksForViewDraft(draft, [task])).toEqual(
        matches === null ? null : matches ? [task] : [],
      );
    },
  );

  it("lets the evaluator handle a formula that exceeds the parser stack", () => {
    const task = new TaskNotesTaskModel().create(
      { title: "Task" },
      { id: "task" },
    );
    const draft = emptyViewDraft("obsidian-bases");
    draft.filter = { or: ["formula.nested", "formula.keep"] };
    draft.computedProperties = [
      {
        name: "nested",
        expression: "(".repeat(30_000) + "true" + ")".repeat(30_000),
        scope: "view",
      },
      { name: "keep", expression: "note.title == 'Task'", scope: "view" },
    ];
    expect(tasksForViewDraft(draft, [task])).toEqual([task]);
    draft.filter = "formula.nested";
    expect(tasksForViewDraft(draft, [task])).toEqual([]);
  });

  it("keeps source order and per-row formula values across 10,000 tasks", () => {
    const task = new TaskNotesTaskModel().create(
      { title: "Task" },
      { id: "task" },
    );
    const tasks = Array.from({ length: 10_000 }, (_, index) => ({
      ...task,
      id: String(index),
      customProperties: { points: index % 10 },
    }));
    const draft = emptyViewDraft("obsidian-bases");
    draft.filter = "formula.keep";
    draft.computedProperties = [
      { name: "keep", expression: "note.points == 3", scope: "view" },
    ];
    expect(tasksForViewDraft(draft, tasks)).toEqual(
      tasks.filter((_, index) => index % 10 === 3),
    );
  });

  it("does not claim a live result for CEL drafts", () => {
    expect(previewViewDraft(emptyViewDraft("mdbase-cel"), [])).toEqual({
      kind: "unavailable",
      tasks: [],
    });
  });
});
