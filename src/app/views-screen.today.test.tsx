import { formatTaskDate } from "../i18n/presentation";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "../test/render";
import { expect, it, vi } from "vitest";

import { shiftTaskDate } from "../domain/task-date-actions";
import { todayString } from "../domain/task";
import { taskRepositoryStub } from "../test/task-repository-stub";
import { deferred } from "../test/deferred";
import { MemoryMutationJournal } from "../test/memory-mutation-journal";
import { RepositoryProvider } from "./repository-context";
import { ViewsScreen } from "./views-screen";

import type { Task, UpdateTaskInput } from "../domain/task";
import type { TaskView } from "../domain/view";
import type { TaskRepository } from "../application/ports/task-repository";

it("shows the collection's calendar day across midnight in the browser", async () => {
  vi.stubEnv("TZ", "Pacific/Honolulu");
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    vi.setSystemTime(new Date("2026-11-28T00:52:00Z"));
    expect(new Date().getDate()).toBe(27);
    const repo = repository([]);
    const configuration = await repo.taskConfiguration();
    repo.taskConfiguration = async () => ({
      ...configuration,
      timezone: "Pacific/Auckland",
    });
    renderToday(repo);
    expect(await screen.findByText("Saturday, November 28")).toBeVisible();
  } finally {
    vi.useRealTimers();
    vi.unstubAllEnvs();
  }
});

it("puts Today first and links directly to the expanded overdue section", async () => {
  renderToday(
    repository([
      task("late", "Late", { scheduled: shiftTaskDate(todayString(), -1) }),
      task("current", "Current", { scheduled: todayString() }),
    ]),
  );
  const link = await screen.findByRole("link", { name: "1 overdue" });
  const sections = document.querySelectorAll(".task-section");
  expect(sections[0]).toHaveAttribute("data-list-lane", "section:today");
  expect(sections[1]).toHaveAttribute("data-list-lane", "section:overdue");
  const overdue = screen.getByRole("button", { name: "Overdue 1" });
  fireEvent.click(overdue);
  expect(overdue).toHaveAttribute("aria-expanded", "false");
  const scroll = vi.fn();
  sections[1]!.scrollIntoView = scroll;
  fireEvent.click(link);
  expect(overdue).toHaveAttribute("aria-expanded", "true");
  expect(overdue).toHaveFocus();
  expect(scroll).toHaveBeenCalled();
});

it("links to the real overdue section when discovery has no presentation options", async () => {
  renderToday(
    repository([
      task("late", "Late saved task", {
        due: shiftTaskDate(todayString(), -1),
      }),
      task("current", "Current saved task", { scheduled: todayString() }),
    ]),
    {},
    { ...todayView, presentation: { ...todayView.presentation!, options: {} } },
  );
  const link = await screen.findByRole("link", { name: "1 overdue" });
  const section = document.querySelector(link.getAttribute("href")!)!;
  expect(section).toHaveAttribute("data-list-lane", "section:overdue");
  const toggle = within(section as HTMLElement).getByRole("button", {
    name: "Overdue 1",
  });
  fireEvent.click(toggle);
  section.scrollIntoView = vi.fn();
  fireEvent.click(link);
  expect(toggle).toHaveAttribute("aria-expanded", "true");
  expect(toggle).toHaveFocus();
  expect(section.scrollIntoView).toHaveBeenCalled();
});

it("moves every overdue task to today in one batch and offers Undo", async () => {
  const today = todayString();
  const tasks: Task[] = [
    task("late-scheduled", "Late scheduled", {
      scheduled: `${shiftTaskDate(today, -3)}T09:30`,
      due: shiftTaskDate(today, 4),
    }),
    task("late-due", "Late due", { due: shiftTaskDate(today, -1) }),
    task("current", "Current", { scheduled: today }),
  ];
  const write = deferred<void>();
  const updateMany = vi.fn<TaskRepository["updateMany"]>(async (updates) => {
    await write.promise;
    return updates.map(({ id, input }) => apply(tasks, id, input));
  });
  renderToday(repository(tasks, { updateMany }));

  const action = await screen.findByRole("button", {
    name: "Move all to today, 2 overdue tasks",
  });
  expect(action.closest("h2")).toBeNull();
  expect(
    screen.getByRole("button", { name: "Overdue 2" }).closest("h2"),
  ).not.toBeNull();
  fireEvent.click(action);
  fireEvent.click(screen.getByRole("button", { name: "Move due dates too" }));

  // Rows move before the batch is accepted.
  const todaySection = () =>
    screen.getByRole("button", { name: /^Today \d+$/ }).closest("section")!;
  expect(within(todaySection()).getByText("Late scheduled")).toBeVisible();
  expect(within(todaySection()).getByText("Late due")).toBeVisible();
  expect(screen.queryByRole("button", { name: /^Overdue/ })).toBeNull();
  await waitFor(() =>
    expect(updateMany).toHaveBeenCalledWith([
      { id: "late-scheduled", input: { scheduled: `${today}T09:30` } },
      { id: "late-due", input: { scheduled: today, due: today } },
    ]),
  );

  await act(async () => write.resolve());
  const undo = await screen.findByRole("button", { name: "Undo" });
  expect(screen.getByRole("status")).toHaveTextContent(
    "Moved 2 tasks to today, 1 deadline moved too",
  );
  await waitFor(() => expect(undo).toHaveFocus());

  fireEvent.click(undo);
  await waitFor(() =>
    expect(updateMany).toHaveBeenLastCalledWith([
      {
        id: "late-scheduled",
        input: { scheduled: `${shiftTaskDate(today, -3)}T09:30` },
      },
      {
        id: "late-due",
        input: { scheduled: null, due: shiftTaskDate(today, -1) },
      },
    ]),
  );
  const overdue = await screen.findByRole("button", { name: "Overdue 2" });
  expect(
    within(overdue.closest("section")!).getByText("Late due"),
  ).toBeVisible();
  expect(screen.queryByText(/^Moved 2 tasks to today/)).toBeNull();
});

it("schedules overdue work for another day and names moved deadlines in its undoable summary", async () => {
  const today = todayString();
  const date = shiftTaskDate(today, 3);
  const tasks = [
    task("late", "Late task", {
      scheduled: `${shiftTaskDate(today, -2)}T09:30`,
      due: shiftTaskDate(today, -1),
    }),
  ];
  const updateMany = vi.fn<TaskRepository["updateMany"]>(async (updates) =>
    updates.map(({ id, input }) => apply(tasks, id, input)),
  );
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  renderToday(repository(tasks, { updateMany }));
  fireEvent.click(await screen.findByRole("button", { name: "Choose date" }));
  const typed = screen.getByLabelText("Type a date");
  fireEvent.change(typed, { target: { value: date } });
  await screen.findByText(/^Enter to set/);
  fireEvent.keyDown(typed, { key: "Enter" });
  fireEvent.click(
    await screen.findByRole("button", { name: "Move due dates too" }),
  );
  await waitFor(() =>
    expect(updateMany).toHaveBeenCalledWith([
      { id: "late", input: { scheduled: `${date}T09:30`, due: date } },
    ]),
  );
  expect(await screen.findByRole("status")).toHaveTextContent(
    `Moved 1 task to ${formatTaskDate(date)}, 1 deadline moved too`,
  );
  fireEvent.click(screen.getByRole("button", { name: "Undo" }));
  await waitFor(() => expect(updateMany).toHaveBeenCalledTimes(2));
});

it("returns rows to Overdue when the batch is rejected", async () => {
  const today = todayString();
  const tasks = [task("late", "Late", { scheduled: shiftTaskDate(today, -2) })];
  renderToday(
    repository(tasks, {
      updateMany: async () => {
        throw new Error("The collection is read-only.");
      },
    }),
  );

  fireEvent.click(
    await screen.findByRole("button", {
      name: "Move all to today, 1 overdue task",
    }),
  );

  const overdue = await screen.findByRole("button", { name: "Overdue 1" });
  expect(within(overdue.closest("section")!).getByText("Late")).toBeVisible();
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "The view change could not finish.",
  );
  expect(
    screen.getByText(/Could not reschedule the task\./),
  ).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Undo" })).toBeNull();
});

it("says Today is clear and points to what comes next", async () => {
  const today = todayString();
  const later = task("later", "Plan the offsite", {
    scheduled: shiftTaskDate(today, 1),
  });
  const someday = task("someday", "Read the field guide");
  const onOpenView = vi.fn();
  const onOpenTask = vi.fn();
  renderToday(repository([someday], { summaries: [someday, later] }), {
    onOpenView,
    onOpenTask,
  });

  expect(await screen.findByText("Today is clear")).toBeVisible();
  const next = await screen.findByRole("button", { name: "Plan the offsite" });
  expect(next.parentElement).toHaveTextContent(
    "Next: Plan the offsite · Tomorrow",
  );
  fireEvent.click(next);
  expect(onOpenTask).toHaveBeenCalledWith(later, undefined);
  fireEvent.click(screen.getByRole("button", { name: "See Upcoming" }));
  expect(onOpenView).toHaveBeenCalledWith(upcomingView);
});

it("distinguishes a collection without tasks from a finished day", async () => {
  renderToday(repository([], { summaries: [] }));

  expect(await screen.findByText("No tasks yet")).toBeVisible();
  expect(screen.queryByText("Today is clear")).toBeNull();
});

it("shows a finished day when tasks exist but none remain for today", async () => {
  const today = todayString();
  const done = task("done", "Send the summary", {
    scheduled: today,
    completed: true,
    status: "done",
    completedDate: today,
  });
  renderToday(repository([], { summaries: [done] }));

  expect(await screen.findByText("Today is clear")).toBeVisible();
  expect(
    await screen.findByText("Nothing is scheduled after today."),
  ).toBeVisible();
  expect(screen.getByText(/· 1 of 1 done/)).toBeVisible();
});

it("counts tasks completed today that were planned for today", async () => {
  const today = todayString();
  const open = task("open", "Open today", { scheduled: today });
  const summaries = [
    open,
    task("done", "Done today", {
      due: today,
      completed: true,
      status: "done",
      completedDate: today,
    }),
    // Finished today but planned for yesterday: not part of today's list.
    task("late", "Late finish", {
      scheduled: shiftTaskDate(today, -1),
      completed: true,
      status: "done",
      completedDate: today,
    }),
    // Planned for today but finished earlier.
    task("early", "Early finish", {
      scheduled: today,
      completed: true,
      status: "done",
      completedDate: shiftTaskDate(today, -1),
    }),
  ];
  renderToday(repository([open], { summaries }));

  expect(await screen.findByText(/· 1 of 2 done/)).toBeVisible();
});

const todayView: TaskView = {
  key: "views/today.base#today",
  documentId: "today",
  documentName: "Today",
  id: "today",
  name: "Today",
  properties: [],
  source: {
    path: "views/today.base",
    format: "obsidian.base",
    revision: "one",
    writable: true,
  },
  presentation: {
    type: "tasknotes.task-list",
    mappings: {},
    options: { create: false, sections: "day" },
  },
};

const upcomingView: TaskView = {
  ...todayView,
  key: "views/upcoming.base#upcoming",
  documentId: "upcoming",
  documentName: "Upcoming",
  id: "upcoming",
  name: "Upcoming",
  source: { ...todayView.source, path: "views/upcoming.base" },
  presentation: {
    type: "tasknotes.calendar",
    mappings: {},
    options: { calendarView: "listWeek" },
  },
};

function repository(
  rows: Task[],
  options: {
    summaries?: Task[];
    updateMany?: TaskRepository["updateMany"];
    listSummaries?: TaskRepository["listSummaries"];
    executeView?: TaskRepository["executeView"];
  } = {},
): TaskRepository {
  return taskRepositoryStub(
    {
      listSummaries:
        options.listSummaries ?? (async () => options.summaries ?? rows),
      cachedViewExecution: async () => null,
      executeView:
        options.executeView ??
        (async () => ({
          view: todayView,
          rows: rows
            .filter((row) => !row.completed)
            .map((row) => ({ task: row, values: {} })),
          totalCount: rows.length,
          hasMore: false,
          groups: [],
        })),
      readViewSource: async () => ({
        path: todayView.source.path,
        format: "obsidian.base",
        revision: "one",
        document: `views:
  - type: tasknotesTaskList
    name: Today
    options: { sections: day }
`,
      }),
      updateMany: options.updateMany,
      collectionInfo: async () => ({
        kind: "connect" as const,
        id: "today-tests",
        name: "Today tests",
        location: "memory://today-tests",
        runtime: "browser" as const,
      }),
    },
    rows.length,
  );
}

function renderToday(
  repository: TaskRepository,
  handlers: {
    onOpenView?: (view: TaskView) => void;
    onOpenTask?: (task: Task, occurrence?: string) => void;
  } = {},
  catalogView = todayView,
  viewKey = todayView.key,
) {
  return render(
    <RepositoryProvider
      mutationJournal={new MemoryMutationJournal()}
      repository={repository}
    >
      <ViewsScreen
        documents={[catalogView, upcomingView].map((view) => ({
          id: view.documentId,
          name: view.documentName,
          source: view.source,
          views: [view],
        }))}
        navigationViewKeys={[todayView.key, upcomingView.key]}
        operational
        viewKey={viewKey}
        views={[catalogView, upcomingView]}
        onBack={() => undefined}
        onOpenTask={handlers.onOpenTask ?? (() => undefined)}
        onOpenView={handlers.onOpenView ?? (() => undefined)}
        onSearch={() => undefined}
        onMoveNavigationView={() => undefined}
        onToggleNavigationView={() => undefined}
        onViewsChanged={async () => undefined}
      />
    </RepositoryProvider>,
  );
}

function apply(tasks: Task[], id: string, input: UpdateTaskInput): Task {
  const target = tasks.find((candidate) => candidate.id === id)!;
  if (input.scheduled !== undefined)
    target.scheduled = input.scheduled ?? undefined;
  return target;
}

function task(id: string, title: string, patch: Partial<Task> = {}): Task {
  return {
    id,
    path: `tasks/${id}.md`,
    title,
    status: "open",
    completed: false,
    archived: false,
    priority: "normal",
    body: "",
    createdAt: "2026-07-23T00:00:00Z",
    updatedAt: "2026-07-23T00:00:00Z",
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
    frontmatter: { status: "open" },
    ...patch,
  };
}

it("loads the full task list only after Today's view has answered", async () => {
  const execution =
    deferred<Awaited<ReturnType<TaskRepository["executeView"]>>>();
  const summaries = deferred<Task[]>();
  const listSummaries = vi.fn<TaskRepository["listSummaries"]>(
    () => summaries.promise,
  );
  renderToday(
    repository([], { listSummaries, executeView: () => execution.promise }),
  );
  await act(async () => undefined);
  expect(listSummaries).not.toHaveBeenCalled();
  execution.resolve({
    view: todayView,
    rows: [],
    totalCount: 0,
    hasMore: false,
    groups: [],
  });
  await waitFor(() =>
    expect(listSummaries).toHaveBeenCalledWith(
      expect.objectContaining({ status: "all", limit: 50_000 }),
    ),
  );
  // Still waiting for the list: an empty view is not yet an empty collection.
  expect(screen.queryByText("No tasks yet")).not.toBeInTheDocument();
  summaries.resolve([]);
  expect(await screen.findByText("No tasks yet")).toBeInTheDocument();
});

it("reads Today summaries when paging makes completion progress visible", async () => {
  const day = todayString();
  const open = task("open", "Work due today", { due: day });
  const done = task("done", "Finished today", {
    due: day,
    completed: true,
    completedDate: day,
  });
  const listSummaries = vi.fn(async () => [open, done]);
  const repo = repository([open], { listSummaries });
  repo.iterateView = async function* (view) {
    const page = {
      view,
      rows: [{ task: open, values: {} }],
      totalCount: 2,
      groups: [],
    };
    yield { ...page, hasMore: true };
    yield {
      ...page,
      rows: [...page.rows, { task: task("later", "Later", {}), values: {} }],
      hasMore: false,
    };
  };
  renderToday(repo);
  const more = await screen.findByRole("button", { name: "Load more tasks" });
  expect(listSummaries).not.toHaveBeenCalled();
  fireEvent.click(more);
  expect(await screen.findByText(/1 of 2 done/)).toBeVisible();
  expect(listSummaries).toHaveBeenCalledTimes(1);
});

it("reads the next suggestion for a partial page with empty Today and Overdue lanes", async () => {
  const later = task("later", "Future work", {
    scheduled: shiftTaskDate(todayString(), 1),
  });
  const listSummaries = vi.fn(async () => [later]);
  const repo = repository([later], { listSummaries });
  repo.iterateView = async function* (view) {
    yield {
      view,
      rows: [{ task: later, values: {} }],
      totalCount: 2,
      groups: [],
      hasMore: true,
    };
  };
  renderToday(repo);
  expect(await screen.findByText("Today is clear")).toBeVisible();
  await waitFor(() =>
    expect(document.querySelector(".today-clear-next")).toHaveTextContent(
      "Future work",
    ),
  );
  expect(listSummaries).toHaveBeenCalledTimes(1);
});

it("keeps missed deadlines when asked to move only the plan", async () => {
  const today = todayString();
  const tasks = [
    task("late", "Late task", {
      scheduled: `${shiftTaskDate(today, -2)}T09:30`,
      due: shiftTaskDate(today, -1),
    }),
  ];
  const updateMany = vi.fn<TaskRepository["updateMany"]>(async (updates) =>
    updates.map(({ id, input }) => apply(tasks, id, input)),
  );
  renderToday(repository(tasks, { updateMany }));
  fireEvent.click(
    await screen.findByRole("button", {
      name: "Move all to today, 1 overdue task",
    }),
  );
  expect(updateMany).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Keep due dates" }));
  await waitFor(() =>
    expect(updateMany).toHaveBeenCalledWith([
      { id: "late", input: { scheduled: `${today}T09:30` } },
    ]),
  );
});

it("requests occurrence identities when opening a calendar", async () => {
  const row = task("visible", "Visible task", { scheduled: todayString() });
  const listSummaries = vi.fn(async () => [row]);
  const repo = repository([row], {
    listSummaries,
    executeView: async () => ({
      view: upcomingView,
      rows: [{ task: row, values: {} }],
      groups: [],
      totalCount: 1,
      hasMore: false,
    }),
  });
  renderToday(repo, {}, todayView, upcomingView.key);
  await waitFor(() =>
    expect(listSummaries).toHaveBeenCalledWith(
      expect.objectContaining({ status: "all", limit: 50_000 }),
      { onlyWithOccurrenceChildren: true },
    ),
  );
});
