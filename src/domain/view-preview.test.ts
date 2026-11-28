import { describe, expect, it } from "vitest";

import { TaskNotesTaskModel } from "./tasknotes-model";
import { emptyViewDraft } from "./view-document";
import { previewViewDraft } from "./view-preview";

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

  it("keeps repeated timed values intact when filtering by day and time", () => {
    const model = new TaskNotesTaskModel();
    const scheduled = "2026-08-07T14:00";
    const tasks = [scheduled, "2026-08-07T09:00", scheduled].map((value, i) =>
      model.create({ title: String(i), scheduled: value }, { id: String(i) }),
    );
    const draft = {
      ...emptyViewDraft("obsidian-bases"),
      filter:
        'date(note.scheduled).date() == date("2026-08-07") && date(note.scheduled).time() == "14:00:00"',
    };
    expect(previewViewDraft(draft, tasks).tasks).toEqual([tasks[0], tasks[2]]);
  });

  it("does not claim a live result for CEL drafts", () => {
    expect(previewViewDraft(emptyViewDraft("mdbase-cel"), [])).toEqual({
      kind: "unavailable",
      tasks: [],
    });
  });
});
