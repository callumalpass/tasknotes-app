import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "../test/render";
import { parse } from "yaml";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { TaskNotesTaskModel } from "../domain/tasknotes-model";
import { defaultTaskCollectionConfiguration } from "../domain/task-configuration";
import { deferred } from "../test/deferred";
import { taskRepositoryStub } from "../test/task-repository-stub";
import { suggestedFilterAndSortFields } from "../domain/view-document";
import { DeletionFeedback } from "./app-shell";
import { RepositoryProvider, useRepository } from "./repository-context";
import { ViewEditor } from "./view-editor";
import { loadViewEditorForm } from "./view-editor-loader";

import type {
  CreateTaskViewSourceInput,
  TaskView,
  TaskViewSourceDocument,
  UpdateTaskViewSourceInput,
} from "../domain/view";
import type {
  RepositoryChange,
  TaskRepository,
} from "../application/ports/task-repository";
import type { TaskSummary } from "../domain/task";
import { MemoryMutationJournal } from "../test/memory-mutation-journal";

describe("ViewEditor", () => {
  afterEach(() => vi.restoreAllMocks());

  it.each(["expires", "is undone"] as const)(
    "keeps an open preview current when a pending deletion %s",
    async (outcome) => {
      const model = new TaskNotesTaskModel();
      const removed = model.create(
        { title: "Recoverable task" },
        { id: "one" },
      );
      const kept = model.create({ title: "Other task" }, { id: "two" });
      let tasks = [removed, kept];
      let publish!: (change: RepositoryChange) => void;
      const listSummaries = vi.fn(async () => tasks);
      const deleteTask = vi.fn(async (id: string) => {
        tasks = tasks.filter((task) => task.id !== id);
        publish({ kind: "data" });
      });
      const supplied = repository({
        collectionInfo: async () => ({
          kind: "direct",
          name: "View editor test",
          location: "view-editor-test",
          runtime: "browser",
        }),
        getSummary: async (id) => tasks.find((task) => task.id === id) ?? null,
        listSummaries,
        delete: deleteTask,
        subscribe: (listener) => {
          publish = listener;
          return () => undefined;
        },
      });
      render(
        <RepositoryProvider
          mutationJournal={new MemoryMutationJournal()}
          repository={supplied}
        >
          <DeletionControls taskId={removed.id} />
        </RepositoryProvider>,
      );

      const remove = screen.getByRole("button", { name: "Delete test task" });
      await waitFor(() => expect(remove).toBeEnabled());
      await loadViewEditorForm();
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
      try {
        await act(async () => fireEvent.click(remove));
        await act(async () => fireEvent.click(screen.getByText("Create view")));
        const name = screen.getByLabelText("View name");
        fireEvent.change(name, { target: { value: "Unsaved name" } });
        const previewToggle = screen.getByText("2 tasks match this draft");
        fireEvent.click(previewToggle);
        const preview = screen.getByRole("list", { name: "Preview tasks" });
        expect(within(preview).getByText(removed.title)).toBeVisible();
        const undo = screen.getByRole("button", { name: "Undo" });
        expect(deleteTask).not.toHaveBeenCalled();
        expect(listSummaries).toHaveBeenCalledOnce();

        if (outcome === "is undone") {
          await act(async () =>
            fireEvent.keyDown(previewToggle, { key: "z", ctrlKey: true }),
          );
        }
        await act(async () => vi.advanceTimersByTimeAsync(30_000));
        await act(async () => vi.advanceTimersByTimeAsync(500));

        expect(undo).not.toBeInTheDocument();
        expect(name).toHaveValue("Unsaved name");
        expect(within(preview).getByText(kept.title)).toBeVisible();
        if (outcome === "expires") {
          expect(deleteTask).toHaveBeenCalledExactlyOnceWith(removed.id);
          expect(within(preview).queryByText(removed.title)).toBeNull();
          expect(screen.getByText("1 task match this draft")).toBeVisible();
          expect(listSummaries).toHaveBeenCalledTimes(2);
        } else {
          expect(deleteTask).not.toHaveBeenCalled();
          expect(within(preview).getByText(removed.title)).toBeVisible();
          expect(screen.getByText("2 tasks match this draft")).toBeVisible();
          expect(listSummaries).toHaveBeenCalledOnce();
        }
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it("ignores a preview read that finishes after its replacement", async () => {
    const model = new TaskNotesTaskModel();
    const removed = model.create({ title: "Deleted task" }, { id: "one" });
    const kept = model.create({ title: "Other task" }, { id: "two" });
    const earlier = deferred<TaskSummary[]>();
    let publish!: (change: RepositoryChange) => void;
    const listSummaries = vi
      .fn<TaskRepository["listSummaries"]>(async () => [kept])
      .mockReturnValueOnce(earlier.promise);
    renderEditor({
      repository: repository({
        listSummaries,
        subscribe: (listener) => {
          publish = listener;
          return () => undefined;
        },
      }),
    });

    await screen.findByLabelText("View name");
    expect(listSummaries).toHaveBeenCalledOnce();
    act(() => publish({ kind: "data" }));
    fireEvent.click(await screen.findByText("1 task match this draft"));
    await act(async () => earlier.resolve([removed, kept]));

    const preview = screen.getByRole("list", { name: "Preview tasks" });
    expect(within(preview).getByText(kept.title)).toBeVisible();
    expect(within(preview).queryByText(removed.title)).toBeNull();
    expect(screen.getByText("1 task match this draft")).toBeVisible();
  });

  it("updates an open status filter from the collection without resetting the view draft", async () => {
    const configuration = defaultTaskCollectionConfiguration();
    const statuses = configuration.statuses;
    let current = configuration;
    let publish!: (change: RepositoryChange) => void;
    const refresh = vi.fn(async () => ({
      scanned: 0,
      changed: 0,
      removed: 0,
      elapsedMs: 0,
    }));
    const readViewSource = vi.fn(async () =>
      baseSource(
        `views: [{ type: tasknotesTaskList, name: Work, filters: 'status == "open"' }]`,
      ),
    );
    renderEditor({
      repository: repository({
        taskConfiguration: async () => current,
        collectionInfo: async () => ({
          kind: "direct",
          name: "View editor test",
          location: "view-editor-test",
          runtime: "browser",
        }),
        readViewSource,
        refresh,
        subscribe: (listener) => {
          publish = listener;
          return () => undefined;
        },
      }),
      view: savedView(),
      initialSection: "view-filter",
    });

    const name = await screen.findByLabelText("View name");
    await waitFor(() => expect(refresh).toHaveBeenCalledOnce());
    fireEvent.change(name, { target: { value: "Unsaved name" } });
    fireEvent.click(screen.getByRole("combobox", { name: "Filter value" }));
    expect(screen.getByRole("option", { name: "Open" })).toBeVisible();
    expect(screen.queryByRole("option", { name: "Review" })).toBeNull();

    current = {
      ...configuration,
      statuses: [
        ...statuses,
        { ...statuses[0]!, value: "review", label: "Review" },
      ],
    };
    await act(async () => publish({ kind: "configuration" }));
    expect(await screen.findByRole("option", { name: "Review" })).toBeVisible();
    current = configuration;
    await act(async () => publish({ kind: "configuration" }));
    await waitFor(() =>
      expect(screen.queryByRole("option", { name: "Review" })).toBeNull(),
    );
    expect(screen.getByRole("option", { name: "Open" })).toBeVisible();
    expect(name).toHaveValue("Unsaved name");
    expect(readViewSource).toHaveBeenCalledOnce();
  });

  it.each(["layout", "view-filter", "view-group-sort", "view-fields"] as const)(
    "opens the existing editor directly at %s",
    async (initialSection) => {
      renderEditor({
        repository: repository(),
        view: savedView(),
        initialSection,
      });
      const dialog = await screen.findByRole("dialog", { name: "Work" });
      await screen.findByLabelText("View name");
      if (initialSection === "layout") {
        const layout = dialog.querySelector(".view-layout-disclosure")!;
        expect(layout).toHaveAttribute("open");
        expect(layout.querySelector("summary")).toHaveFocus();
      } else {
        const title = dialog.querySelector(`#${initialSection}-title`)!;
        expect(title.closest("button")).toHaveAttribute(
          "aria-expanded",
          "true",
        );
        expect(title.closest("button")).toHaveFocus();
      }
    },
  );

  it("uses one complete editor for an existing view and saves organization changes", async () => {
    const source = baseSource(`views:
  - type: tasknotesTaskList
    name: Work
    order: [status, due]
    sort:
      - { property: priority, direction: DESC }
    groupBy: { property: status, direction: ASC }
`);
    const updateViewSource = vi.fn(
      async (input: UpdateTaskViewSourceInput) => ({
        ...source,
        document: input.document,
      }),
    );
    const onChanged = vi.fn(async () => undefined);
    renderEditor({
      repository: repository({ source, updateViewSource }),
      view: savedView(),
      onChanged,
    });

    const dialog = await screen.findByRole("dialog", { name: "Work" });
    expect(dialog).toBeVisible();
    await waitFor(() => expect(dialog).toHaveFocus());
    await screen.findByLabelText("View name");
    expect(screen.queryByText("Edit saved view")).not.toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "View details" })).toBeNull();
    for (const name of [
      "Advanced",
      "Filter",
      "Group & sort",
      "Fields shown",
      "New tasks",
    ])
      expect(screen.getByRole("heading", { name })).toBeVisible();
    const preview = screen.getByText("Preview", {
      selector: "summary",
      exact: false,
    });
    expect(preview).toBeVisible();
    expect(preview.closest("details")).not.toHaveAttribute("open");
    fireEvent.click(preview);
    expect(preview.closest("details")).toHaveAttribute("open");
    fireEvent.click(screen.getByRole("heading", { name: "Group & sort" }));
    expect(screen.getByRole("combobox", { name: "Group by" })).toHaveValue(
      "Status",
    );
    expect(
      screen.getByRole("combobox", { name: "Sort property 1" }),
    ).toHaveValue("Priority");

    const layout = dialog.querySelector(".view-layout-disclosure")!;
    expect(layout).not.toHaveAttribute("open");
    fireEvent.click(layout.querySelector("summary")!);
    expect(layout).toHaveAttribute("open");
    fireEvent.click(screen.getByRole("radio", { name: "Board" }));
    expect(layout).not.toHaveAttribute("open");
    expect(screen.getByRole("combobox", { name: "Board column" })).toHaveValue(
      "Status",
    );
    fireEvent.change(
      screen.getByRole("combobox", { name: "Sort property 1" }),
      {
        target: { value: "due" },
      },
    );
    fireEvent.click(screen.getByRole("button", { name: "Save view" }));

    await waitFor(() => expect(updateViewSource).toHaveBeenCalledOnce());
    const document = updateViewSource.mock.calls[0][0].document;
    const parsed = parse(document) as {
      views: Array<Record<string, unknown>>;
    };
    expect(parsed.views[0].type).toBe("tasknotesKanban");
    expect(parsed.views[0].sort).toEqual([
      { property: "due", direction: "DESC" },
    ]);
    expect(onChanged).toHaveBeenCalledOnce();
  });

  it("previews and saves a Projects condition with the selected stored target", async () => {
    const source = baseSource(
      `views: [{ type: tasknotesTaskList, name: Work, filters: 'projects.contains("old")' }]`,
    );
    const target = "Projects/Alpha Project.md";
    const task = new TaskNotesTaskModel().create(
      { title: "Prepare launch", projects: [target] },
      { id: "one" },
    );
    const updateViewSource = vi.fn(
      async (input: UpdateTaskViewSourceInput) => ({
        ...source,
        document: input.document,
      }),
    );
    renderEditor({
      repository: repository({
        source,
        listSummaries: async () => [task],
        updateViewSource,
      }),
      view: savedView(),
      initialSection: "view-filter",
    });
    const input = await screen.findByRole("combobox", { name: "Filter value" });
    fireEvent.change(input, { target: { value: "Alpha" } });
    const option = await screen.findByRole("option", {
      name: /Alpha Project.*Projects\/Alpha Project.md/,
    });
    fireEvent.click(option);
    expect(await screen.findByText("1 task match this draft")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Save view" }));
    await waitFor(() => expect(updateViewSource).toHaveBeenCalledOnce());
    expect(
      parse(updateViewSource.mock.calls[0][0].document).views[0].filters,
    ).toBe('projects.contains("Projects/Alpha Project.md")');
  });

  it("duplicates a saved view into a new provider-neutral source", async () => {
    const source = baseSource(
      "views: [{ type: tasknotesTaskList, name: Work }]\n",
    );
    const createViewSource = vi.fn(
      async (input: CreateTaskViewSourceInput) => ({
        path: "TaskNotes/Views/work-copy.base",
        format: "obsidian.base",
        revision: "two",
        document: input.document,
      }),
    );
    renderEditor({
      duplicate: true,
      repository: repository({ source, createViewSource }),
      view: savedView(),
    });

    await screen.findByRole("dialog", { name: "Work copy" });
    expect(screen.getByRole("heading", { name: "Work copy" })).toBeVisible();
    expect(screen.getByLabelText("View name")).toHaveValue("Work copy");
    fireEvent.click(screen.getByRole("button", { name: "Save view" }));

    await waitFor(() => expect(createViewSource).toHaveBeenCalledOnce());
    expect(createViewSource.mock.calls[0][0]).toEqual(
      expect.objectContaining({
        format: "obsidian.base",
        name: "Work copy",
        path: "TaskNotes/Views/work-copy.base",
      }),
    );
  });

  it("scopes a new Base to task files, keeping the view's own filter empty", async () => {
    const createViewSource = vi.fn(
      async (input: CreateTaskViewSourceInput) => ({
        path: "views/board.base",
        format: "obsidian.base",
        revision: "two",
        document: input.document,
      }),
    );
    renderEditor({ repository: repository({ createViewSource }) });

    await screen.findByRole("dialog", { name: "New view" });
    fireEvent.change(screen.getByLabelText("View name"), {
      target: { value: "Board" },
    });
    expect(screen.getByText("All tasks")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Save view" }));

    await waitFor(() => expect(createViewSource).toHaveBeenCalledOnce());
    const parsed = parse(createViewSource.mock.calls[0][0].document) as {
      filters?: unknown;
      views: Array<{ filters?: unknown }>;
    };
    expect(parsed.filters).toBe('file.hasTag("task")');
    expect(parsed.views[0].filters).toBeUndefined();
  });

  it("offers Manual order as a first-class descending sort", async () => {
    const createViewSource = vi.fn(
      async (input: CreateTaskViewSourceInput) => ({
        path: "views/manual.base",
        format: "obsidian.base",
        revision: "two",
        document: input.document,
      }),
    );
    renderEditor({ repository: repository({ createViewSource }) });

    await screen.findByRole("dialog", { name: "New view" });
    fireEvent.change(screen.getByLabelText("View name"), {
      target: { value: "Manual" },
    });
    fireEvent.click(screen.getByRole("heading", { name: "Group & sort" }));
    const property = screen.getByRole("combobox", {
      name: "Property to sort",
    });
    fireEvent.change(property, {
      target: { value: "tasknotes_manual_order" },
    });
    fireEvent.click(
      within(property.closest(".add-view-property")!).getByRole("button", {
        name: "Add",
      }),
    );

    expect(
      screen.getByText(
        "Manual order is active. Drag handles will appear on tasks.",
      ),
    ).toBeVisible();
    expect(
      screen.getByRole("combobox", { name: "Sort property 1" }),
    ).toHaveValue("Manual order");
    expect(
      screen.getByRole("combobox", { name: "Sort direction 1" }),
    ).toHaveAttribute("data-value", "desc");

    fireEvent.click(screen.getByRole("button", { name: "Save view" }));
    await waitFor(() => expect(createViewSource).toHaveBeenCalledOnce());
    const parsed = parse(createViewSource.mock.calls[0][0].document) as {
      views: Array<{ sort: unknown }>;
    };
    expect(parsed.views[0].sort).toEqual([
      {
        property: "tasknotes_manual_order",
        direction: "DESC",
      },
    ]);
  });

  it("offers Modified as a descending-first sort rule", async () => {
    const createViewSource = vi.fn(
      async (input: CreateTaskViewSourceInput) => ({
        path: "views/recent.base",
        format: "obsidian.base",
        revision: "two",
        document: input.document,
      }),
    );
    renderEditor({ repository: repository({ createViewSource }) });

    await screen.findByRole("dialog", { name: "New view" });
    fireEvent.change(screen.getByLabelText("View name"), {
      target: { value: "Recent" },
    });
    fireEvent.click(screen.getByRole("heading", { name: "Group & sort" }));
    const property = screen.getByRole("combobox", {
      name: "Property to sort",
    });
    fireEvent.change(property, {
      target: { value: "dateModified" },
    });
    fireEvent.click(
      within(property.closest(".add-view-property")!).getByRole("button", {
        name: "Add",
      }),
    );

    expect(
      screen.getByRole("combobox", { name: "Sort property 1" }),
    ).toHaveValue("Modified");
    expect(
      screen.getByRole("combobox", { name: "Sort direction 1" }),
    ).toHaveAttribute("data-value", "desc");

    fireEvent.click(screen.getByRole("button", { name: "Save view" }));
    await waitFor(() => expect(createViewSource).toHaveBeenCalledOnce());
    const parsed = parse(createViewSource.mock.calls[0][0].document) as {
      views: Array<{ sort: unknown }>;
    };
    expect(parsed.views[0].sort).toEqual([
      {
        property: "dateModified",
        direction: "DESC",
      },
    ]);
  });

  it.each(["tasknotesTaskList", "tasknotesKanban", "tasknotesCalendar"])(
    "resolves default fields in the %s editor and preview",
    async (type) => {
      renderEditor({
        repository: repository({
          source: baseSource(`views: [{ type: ${type}, name: Work }]\n`),
        }),
        view: savedView(),
        initialSection: "view-fields",
      });
      await screen.findByLabelText("View name");
      expect(
        screen.getByRole("button", { name: /Fields shown Default fields/ }),
      ).toBeVisible();
      const fields = document.querySelector(".selected-view-properties")!;
      expect(
        [...fields.querySelectorAll("strong")].map(
          (element) => element.textContent,
        ),
      ).toEqual(["Scheduled", "Due", "Priority", "Status", "Projects"]);
      expect(screen.queryByText("Only the task title is shown.")).toBeNull();
      fireEvent.click(
        screen.getByText("Preview", { selector: "summary", exact: false }),
      );
      expect(document.querySelector(".view-preview-fields")).toHaveTextContent(
        "Default fields: Scheduled, Due, Priority, Status, Projects",
      );
    },
  );

  it("closes an untouched new view without asking", async () => {
    const onClose = vi.fn();
    renderEditor({ repository: repository({}), onClose });
    await screen.findByLabelText("View name");
    fireEvent.click(
      screen.getAllByRole("button", { name: "Close view editor" }).at(-1)!,
    );
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("guards unsaved changes but closes an untouched existing view directly", async () => {
    const onClose = vi.fn();
    const source = baseSource(
      "views: [{ type: tasknotesTaskList, name: Work }]\n",
    );
    const { unmount } = renderEditor({
      repository: repository({ source }),
      view: savedView(),
      onClose,
    });
    await screen.findByRole("dialog", { name: "Work" });

    fireEvent.click(
      screen.getAllByRole("button", { name: "Close view editor" }).at(-1)!,
    );
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
    expect(onClose).toHaveBeenCalledOnce();

    unmount();
    onClose.mockClear();
    renderEditor({
      repository: repository({ source }),
      view: savedView(),
      onClose,
    });
    await screen.findByRole("dialog", { name: "Work" });
    fireEvent.change(await screen.findByLabelText("View name"), {
      target: { value: "Changed" },
    });
    fireEvent.click(
      screen.getAllByRole("button", { name: "Close view editor" }).at(-1)!,
    );
    expect(
      screen.getByRole("alertdialog", { name: "Discard changes?" }),
    ).toBeVisible();
    expect(
      screen.getByText("Your changes to this view have not been saved."),
    ).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Keep editing" }));
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
  });

  it("keeps the active field focused while editing an existing view", async () => {
    renderEditor({ repository: repository(), view: savedView() });

    await screen.findByRole("dialog", { name: "Work" });
    const name = await screen.findByLabelText("View name");
    name.focus();
    fireEvent.change(name, { target: { value: "W" } });

    expect(name).toHaveFocus();
    fireEvent.change(name, { target: { value: "Work" } });
    expect(name).toHaveFocus();
    expect(name).toHaveValue("Work");
  });

  it("closes after the write without waiting for catalogue reconciliation", async () => {
    const source = baseSource(
      "views: [{ type: tasknotesTaskList, name: Work }]\n",
    );
    const updateViewSource = vi.fn(
      async (input: UpdateTaskViewSourceInput) => ({
        ...source,
        revision: "two",
        document: input.document,
      }),
    );
    const onClose = vi.fn();
    let finishRefresh!: () => void;
    const refresh = new Promise<void>((resolve) => {
      finishRefresh = resolve;
    });
    const onChanged = vi.fn(() => refresh);
    renderEditor({
      repository: repository({ source, updateViewSource }),
      view: savedView(),
      onClose,
      onChanged,
    });
    await screen.findByRole("dialog", { name: "Work" });
    fireEvent.change(await screen.findByLabelText("View name"), {
      target: { value: "Saved work" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save view" }));

    await waitFor(() => expect(updateViewSource).toHaveBeenCalledOnce());
    expect(onChanged).toHaveBeenCalledOnce();
    expect(onClose).toHaveBeenCalledOnce();
    finishRefresh();
  });

  it("creates and edits formulas that become available to the view", async () => {
    const source = baseSource(`formulas:
  score: 'if(priority == "high", 2, 1)'
views:
  - type: tasknotesTaskList
    name: Work
    order: [title, formula.score]
`);
    const updateViewSource = vi.fn(
      async (input: UpdateTaskViewSourceInput) => ({
        ...source,
        document: input.document,
      }),
    );
    renderEditor({
      repository: repository({ source, updateViewSource }),
      view: savedView(),
    });

    await screen.findByRole("dialog", { name: "Work" });
    fireEvent.click(await screen.findByRole("heading", { name: "Advanced" }));
    expect(screen.getByLabelText("Computed property name 1")).toHaveValue(
      "score",
    );
    expect(screen.getAllByText("formula.score").length).toBeGreaterThan(0);
    fireEvent.change(screen.getByLabelText("Computed property expression 1"), {
      target: { value: 'if(priority == "high", 3, 1)' },
    });
    fireEvent.click(screen.getByRole("button", { name: "Add formula" }));
    fireEvent.change(screen.getByLabelText("Computed property name 2"), {
      target: { value: "label" },
    });
    fireEvent.change(screen.getByLabelText("Computed property expression 2"), {
      target: { value: 'if(formula.score > 1, "urgent", "normal")' },
    });
    await screen.findByText("Computed properties are valid");
    const save = screen.getByRole("button", { name: "Save view" });
    await waitFor(() => expect(save).toBeEnabled());
    fireEvent.click(save);

    await waitFor(() => expect(updateViewSource).toHaveBeenCalledOnce());
    expect(
      (
        parse(updateViewSource.mock.calls[0][0].document) as Record<
          string,
          unknown
        >
      ).formulas,
    ).toEqual({
      score: 'if(priority == "high", 3, 1)',
      label: 'if(formula.score > 1, "urgent", "normal")',
    });
  });

  it("does not suggest canonical projections for filters or sorts", async () => {
    const source = canonicalSource(`---
type: view
id: ranked
version: 1
name: Ranked
query:
  projections:
    score: { expr: 'priority == "high" ? 2 : 1' }
views:
  - id: ranked
    name: Ranked
    select: [title, projection.score]
    presentation: { type: tasknotes.task-list }
---
`);
    renderEditor({
      repository: repository({ source }),
      view: canonicalSavedView(),
    });

    expect(
      suggestedFilterAndSortFields("mdbase-cel", [
        { key: "priority", label: "Priority" },
        { key: "projection.score", label: "Score" },
        { key: 'projection["display score"]', label: "Display score" },
      ]).map(({ key }) => key),
    ).toEqual(["priority"]);

    await screen.findByRole("dialog", { name: "Ranked" });
    fireEvent.click(
      await screen.findByRole("heading", { name: "Group & sort" }),
    );
    const sortProperty = screen.getByRole("combobox", {
      name: "Property to sort",
    });
    fireEvent.focus(sortProperty);
    expect(
      within(
        screen.getByRole("listbox", {
          name: "Property to sort suggestions",
        }),
      ).queryByRole("option", { name: /projection\.score/ }),
    ).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("heading", { name: "Fields shown" }));
    const displayedProperty = screen.getByRole("combobox", {
      name: "Property to display",
    });
    fireEvent.focus(displayedProperty);
    expect(
      within(
        screen.getByRole("listbox", {
          name: "Property to display suggestions",
        }),
      ).getByRole("option", { name: /projection\.score/ }),
    ).toBeVisible();

    fireEvent.click(screen.getByRole("heading", { name: "Advanced" }));
    expect(
      screen.getByText("Reusable values for grouping and displayed fields."),
    ).toBeVisible();
  });

  it("can open directly into confirmed deletion from the catalog", async () => {
    const source = baseSource(
      "views: [{ type: tasknotesTaskList, name: Work }]\n",
    );
    const deleteViewSource = vi.fn(async () => undefined);
    renderEditor({
      confirmDelete: true,
      repository: repository({ source, deleteViewSource }),
      view: savedView(),
    });

    const confirmation = await screen.findByRole("alertdialog", {
      name: "Delete “Work”?",
    });
    const remove = within(confirmation).getByRole("button", {
      name: "Delete view",
    });
    await waitFor(() => expect(remove).toBeEnabled());
    fireEvent.click(remove);
    await waitFor(() =>
      expect(deleteViewSource).toHaveBeenCalledWith("views/work.base", "one"),
    );
  });
});

function DeletionControls({ taskId }: { taskId: string }) {
  const [editing, setEditing] = useState(false);
  const {
    deleteTask,
    deletionError,
    pendingDeletion,
    retryTaskDeletion,
    status,
    undoTaskDeletion,
  } = useRepository();
  return (
    <>
      <button
        disabled={status !== "ready"}
        onClick={() => void deleteTask(taskId)}
      >
        Delete test task
      </button>
      <button onClick={() => setEditing(true)}>Create view</button>
      <DeletionFeedback
        error={deletionError}
        pendingDeletion={pendingDeletion}
        onRetry={retryTaskDeletion}
        onUndo={undoTaskDeletion}
      />
      {editing ? (
        <ViewEditor
          onClose={() => setEditing(false)}
          onChanged={async () => undefined}
        />
      ) : null}
    </>
  );
}

function renderEditor({
  initialSection,
  repository: supplied,
  view,
  duplicate,
  confirmDelete,
  onClose = vi.fn(),
  onChanged = vi.fn(async () => undefined),
}: {
  initialSection?: import("./view-editor-form").ViewEditorSection;
  repository: TaskRepository;
  view?: TaskView;
  duplicate?: boolean;
  confirmDelete?: boolean;
  onClose?: () => void;
  onChanged?: () => Promise<void>;
}) {
  return render(
    <RepositoryProvider
      mutationJournal={new MemoryMutationJournal()}
      repository={supplied}
    >
      <ViewEditor
        initialSection={initialSection}
        confirmDelete={confirmDelete}
        duplicate={duplicate}
        view={view}
        onClose={onClose}
        onChanged={onChanged}
      />
    </RepositoryProvider>,
  );
}

function repository(
  overrides: Partial<TaskRepository> & { source?: TaskViewSourceDocument } = {},
): TaskRepository {
  const source =
    overrides.source ??
    baseSource("views: [{ type: tasknotesTaskList, name: Work }]\n");
  return taskRepositoryStub({
    listSummaries: async () => [],
    completeField: async () => [],
    readViewSource: async () => source,
    ...overrides,
  });
}

function savedView(): TaskView {
  return {
    key: "views/work.base#work",
    documentId: "work",
    documentName: "Work",
    id: "work",
    name: "Work",
    properties: [],
    source: {
      path: "views/work.base",
      format: "obsidian.base",
      revision: "one",
      writable: true,
    },
    presentation: {
      type: "tasknotes.task-list",
      mappings: {},
      options: {},
    },
  };
}

function canonicalSavedView(): TaskView {
  return {
    ...savedView(),
    key: "views/ranked.md#ranked",
    documentId: "ranked",
    documentName: "Ranked",
    id: "ranked",
    name: "Ranked",
    properties: [{ key: "title" }, { key: "projection.score" }],
    source: {
      path: "views/ranked.md",
      format: "mdbase.view",
      revision: "one",
      writable: true,
    },
  };
}

function canonicalSource(document: string): TaskViewSourceDocument {
  return {
    path: "views/ranked.md",
    format: "mdbase.view",
    revision: "one",
    document,
  };
}

function baseSource(document: string): TaskViewSourceDocument {
  return {
    path: "views/work.base",
    format: "obsidian.base",
    revision: "one",
    document,
  };
}
