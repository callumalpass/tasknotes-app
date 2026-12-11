import { describe, expect, it, vi } from "vitest";

import {
  AutoArchiveActivity,
  type AutoArchiveClock,
  type AutoArchiveSchedule,
  type AutoArchiveScheduleStore,
} from "./auto-archive-activity";
import { defaultTaskCollectionConfiguration } from "../domain/task-configuration";

import type { Task } from "../domain/task";
import type { TaskRepository } from "./ports/task-repository";

class MemoryScheduleStore implements AutoArchiveScheduleStore {
  schedules: AutoArchiveSchedule[] = [];
  saves = 0;

  async load() {
    return structuredClone(this.schedules);
  }

  async save(schedules: readonly AutoArchiveSchedule[]) {
    this.schedules = structuredClone([...schedules]);
    this.saves += 1;
  }
}

class ManualClock implements AutoArchiveClock {
  private nextHandle = 1;
  private timers = new Map<number, { callback: () => void; at: number }>();

  constructor(private time = Date.parse("2026-07-26T10:00:00Z")) {}

  now() {
    return this.time;
  }

  setTimeout(callback: () => void, delay: number) {
    const handle = this.nextHandle++;
    this.timers.set(handle, { callback, at: this.time + delay });
    return handle as ReturnType<typeof setTimeout>;
  }

  clearTimeout(handle: ReturnType<typeof setTimeout>) {
    this.timers.delete(handle as number);
  }

  advance(milliseconds: number) {
    this.time += milliseconds;
    const due = [...this.timers.entries()]
      .filter(([, timer]) => timer.at <= this.time)
      .sort((left, right) => left[1].at - right[1].at);
    for (const [handle, timer] of due) {
      this.timers.delete(handle);
      timer.callback();
    }
  }
}

describe("AutoArchiveActivity", () => {
  it("archives at the exact persisted deadline after a status transition", async () => {
    const task = makeTask();
    const repository = taskRepository([task]);
    const store = new MemoryScheduleStore();
    const clock = new ManualClock();
    const onArchived = vi.fn();
    const activity = new AutoArchiveActivity({
      repository,
      store,
      clock,
      configuration: autoArchiveConfiguration,
      onArchived,
    });
    await activity.start();

    task.status = "done";
    task.completed = true;
    task.revision += 1;
    await activity.observe(task);

    expect(activity.pending()).toEqual([
      expect.objectContaining({
        taskId: task.id,
        status: "done",
        revision: 2,
        updatedAt: task.updatedAt,
        archiveAt: clock.now() + 5 * 60_000,
      }),
    ]);
    clock.advance(5 * 60_000 - 1);
    await activity.reconcile();
    expect(task.archived).toBe(false);

    clock.advance(1);
    await activity.reconcile();
    expect(task.archived).toBe(true);
    expect(activity.pending()).toEqual([]);
    expect(onArchived).toHaveBeenCalledOnce();
  });

  it("cancels a pending archive when the task is reopened or made recurring", async () => {
    const task = makeTask({ status: "done", completed: true });
    const activity = new AutoArchiveActivity({
      repository: taskRepository([task]),
      store: new MemoryScheduleStore(),
      clock: new ManualClock(),
      configuration: autoArchiveConfiguration,
    });
    await activity.start();
    expect(activity.pending()).toHaveLength(1);

    task.status = "open";
    task.completed = false;
    task.revision += 1;
    await activity.observe(task);
    expect(activity.pending()).toEqual([]);

    task.status = "done";
    task.completed = true;
    task.recurrence = "FREQ=DAILY;INTERVAL=1";
    task.revision += 1;
    await activity.observe(task);
    expect(activity.pending()).toEqual([]);
  });

  it("recovers and processes an overdue schedule after restart", async () => {
    const task = makeTask({ status: "done", completed: true });
    const repository = taskRepository([task]);
    const store = new MemoryScheduleStore();
    const clock = new ManualClock();
    const first = new AutoArchiveActivity({
      repository,
      store,
      clock,
      configuration: autoArchiveConfiguration,
    });
    await first.start();
    expect(store.schedules).toHaveLength(1);
    first.dispose();

    clock.advance(6 * 60_000);
    const restarted = new AutoArchiveActivity({
      repository,
      store,
      clock,
      configuration: autoArchiveConfiguration,
    });
    await restarted.start();
    expect(task.archived).toBe(true);
    expect(store.schedules).toEqual([]);
  });

  it("stops retrying a refused archive across reconciliation and restart", async () => {
    const task = makeTask({ status: "done", completed: true });
    const repository = taskRepository([task]);
    const archive = vi.spyOn(repository, "setArchived").mockRejectedValue(
      Object.assign(new Error("Invalid archive request"), {
        code: "invalid_request",
      }),
    );
    const store = new MemoryScheduleStore();
    const clock = new ManualClock();
    const options = {
      repository,
      store,
      clock,
      configuration: autoArchiveConfiguration,
      onError: vi.fn(),
    };
    const first = new AutoArchiveActivity(options);
    await first.start();
    clock.advance(5 * 60_000);
    await first.reconcile();
    expect(archive).toHaveBeenCalledOnce();
    first.dispose();

    clock.advance(6 * 60_000);
    const restarted = new AutoArchiveActivity(options);
    await restarted.start();
    await restarted.reconcile();
    expect(archive).toHaveBeenCalledOnce();
    expect(task.archived).toBe(false);
    restarted.dispose();
  });

  it("backs off a failed task read even when watch events immediately reconcile", async () => {
    const unavailable = makeTask({
      id: "unavailable",
      status: "done",
      completed: true,
    });
    const ready = makeTask({ id: "ready", status: "done", completed: true });
    const repository = taskRepository([unavailable, ready]);
    const getTask = repository.get.bind(repository);
    const get = vi.spyOn(repository, "get").mockImplementationOnce(async () => {
      throw new Error("Collection read interrupted");
    });
    const store = new MemoryScheduleStore();
    const clock = new ManualClock();
    const onError = vi.fn();
    const activity = new AutoArchiveActivity({
      repository,
      store,
      clock,
      onError,
      configuration: autoArchiveConfiguration,
    });
    await activity.start();
    clock.advance(5 * 60_000);
    await activity.reconcile();
    await activity.reconcile();
    expect(get.mock.calls.filter(([id]) => id === unavailable.id)).toHaveLength(
      1,
    );
    expect(onError).toHaveBeenCalledOnce();
    expect(ready.archived).toBe(true);
    expect(unavailable.archived).toBe(false);
    expect(store.schedules).toMatchObject([
      { taskId: unavailable.id, archiveAt: clock.now() + 60_000 },
    ]);

    clock.advance(60_000);
    await activity.reconcile();
    expect(await getTask(unavailable.id)).toMatchObject({ archived: true });
    activity.dispose();
  });

  it("holds a refused backlog without resubmitting it during a burst or after reopening", async () => {
    const tasks = Array.from({ length: 35 }, (_, index) =>
      makeTask({ id: `done-${index}`, status: "done", completed: true }),
    );
    const repository = taskRepository(tasks);
    const archive = vi
      .spyOn(repository, "setArchived")
      .mockImplementation(async () => {
        void activity.reconcile();
        throw Object.assign(
          new Error("A batch names one record more than once"),
          { code: "invalid_request", reason: "duplicate_batch_path" },
        );
      });
    const store = new MemoryScheduleStore();
    const clock = new ManualClock();
    const options = {
      repository,
      store,
      clock,
      configuration: autoArchiveConfiguration,
      onError: vi.fn(),
    };
    const activity = new AutoArchiveActivity(options);
    await activity.start();
    clock.advance(5 * 60_000);
    await activity.reconcile();
    expect(archive.mock.calls.map(([id]) => id)).toEqual(
      tasks.map(({ id }) => id),
    );
    expect(store.schedules).toHaveLength(tasks.length);
    expect(store.schedules.every(({ refused }) => refused)).toBe(true);
    activity.dispose();

    clock.advance(60_000);
    const reopened = new AutoArchiveActivity(options);
    await reopened.start();
    expect(archive).toHaveBeenCalledTimes(tasks.length);
    reopened.dispose();
  });

  it("holds a scheduled archive if a previous capture was refused before its timer fires", async () => {
    const task = makeTask({ status: "done", completed: true });
    const repository = taskRepository([task]);
    const archive = vi.spyOn(repository, "setArchived");
    repository.autoArchiveRefused = vi
      .fn()
      .mockReturnValueOnce(false)
      .mockReturnValue(true);
    const store = new MemoryScheduleStore();
    const clock = new ManualClock();
    const activity = new AutoArchiveActivity({
      repository,
      store,
      clock,
      configuration: autoArchiveConfiguration,
    });
    await activity.start();
    clock.advance(5 * 60_000);
    await activity.reconcile();
    expect(archive).not.toHaveBeenCalled();
    expect(store.schedules).toEqual([
      expect.objectContaining({ refused: true }),
    ]);
    activity.dispose();
  });

  it("restarts the debounce when a watched task revision changes", async () => {
    const task = makeTask({ status: "done", completed: true });
    const clock = new ManualClock();
    const activity = new AutoArchiveActivity({
      repository: taskRepository([task]),
      store: new MemoryScheduleStore(),
      clock,
      configuration: autoArchiveConfiguration,
    });
    await activity.start();
    const originalDeadline = activity.pending()[0]?.archiveAt;

    clock.advance(2 * 60_000);
    task.title = "Edited while done";
    task.revision += 1;
    task.updatedAt = "2026-07-26T10:02:00Z";
    await activity.reconcile();
    expect(activity.pending()[0]?.archiveAt).toBe(clock.now() + 5 * 60_000);
    expect(activity.pending()[0]?.archiveAt).toBeGreaterThan(
      originalDeadline ?? 0,
    );
  });

  it("clears schedules when auto-archive is disabled without listing tasks", async () => {
    const task = makeTask({ status: "done", completed: true });
    const repository = taskRepository([task]);
    const store = new MemoryScheduleStore();
    let configuration = autoArchiveConfiguration();
    const activity = new AutoArchiveActivity({
      repository,
      store,
      clock: new ManualClock(),
      configuration: () => configuration,
    });
    await activity.start();
    expect(activity.pending()).toHaveLength(1);
    configuration = defaultTaskCollectionConfiguration();
    const list = vi.spyOn(repository, "listSummaries");
    await activity.reconcile();
    expect(activity.pending()).toEqual([]);
    expect(store.schedules).toEqual([]);
    expect(list).not.toHaveBeenCalled();
  });
});

function autoArchiveConfiguration() {
  const configuration = defaultTaskCollectionConfiguration();
  configuration.statuses = configuration.statuses.map((status) =>
    status.value === "done"
      ? { ...status, autoArchive: true, autoArchiveDelay: 5 }
      : { ...status, autoArchive: false },
  );
  return configuration;
}

function makeTask(patch: Partial<Task> = {}): Task {
  return {
    id: "task-1",
    path: "tasks/task-1.md",
    title: "Test task",
    status: "open",
    completed: false,
    archived: false,
    priority: "normal",
    body: "",
    createdAt: "2026-07-26T09:00:00Z",
    updatedAt: "2026-07-26T09:00:00Z",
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
  };
}

function taskRepository(tasks: Task[]): TaskRepository {
  const byId = new Map(tasks.map((task) => [task.id, task]));
  return {
    listSummaries: async () => [...byId.values()],
    get: async (id: string) => byId.get(id) ?? null,
    setArchived: async (id: string, archived: boolean) => {
      const task = byId.get(id);
      if (!task) throw new Error("Task not found.");
      task.archived = archived;
      task.revision += 1;
      return task;
    },
  } as unknown as TaskRepository;
}
