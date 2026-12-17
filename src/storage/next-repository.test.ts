import { buildCalendarEntries } from "@tasknotes/model/calendar";
import { Write, type PlainValue, type wire } from "@mdbase-dev/sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  nextTaskFixture,
  seedRecord,
  taskQueryWhere,
} from "../test/next-task-fixture";
import { heldEditFromHold, NextTaskRepository } from "./next-repository";
import { TaskNotesTaskModel } from "../domain/tasknotes-model";
import { defaultTaskCollectionConfiguration } from "../domain/task-configuration";
import {
  TaskDeletionNotStartedError,
  TaskRevisionChangedError,
  type TaskCreateIntent,
} from "../application/ports/task-repository";
import type { UpdateTaskInput } from "../domain/task";
import { AutoArchiveActivity } from "../application/auto-archive-activity";
import { TASKNOTES_REQUEST_BUDGETS } from "../cloud/request-budgets";

const fixtures: Awaited<ReturnType<typeof nextTaskFixture>>[] = [];
afterEach(() => {
  fixtures.splice(0).forEach((fixture) => fixture.close());
  vi.restoreAllMocks();
});
async function fixture(...args: Parameters<typeof nextTaskFixture>) {
  const f = await nextTaskFixture(...args);
  fixtures.push(f);
  return f;
}

it("uses a separate browser collection identity without an account", async () => {
  const { accountId, client, repository } = await fixture();
  const direct = new NextTaskRepository(
    client,
    "Local task collection",
    { directServer: "https://replica.example" },
    {
      clientOwnership: "borrowed",
    },
  );
  const other = new NextTaskRepository(
    client,
    "Local task collection",
    { directServer: "https://replica.example:9443" },
    { clientOwnership: "borrowed" },
  );
  try {
    expect(await direct.collectionInfo()).toEqual({
      kind: "direct",
      id: `direct:https://replica.example/${client.collection}`,
      collectionId: client.collection,
      name: "Local task collection",
      location: "Local task collection",
      runtime: "browser",
    });
    expect(await repository.collectionInfo()).toMatchObject({
      kind: "connect",
      id: `next:${accountId}:${client.collection}`,
      collectionId: client.collection,
    });
    expect((await other.collectionInfo()).id).not.toBe(
      (await direct.collectionInfo()).id,
    );
  } finally {
    other.dispose();
    direct.dispose();
  }
});

async function seed(
  f: Awaited<ReturnType<typeof fixture>>,
  title = "Portable task",
) {
  const portableId = crypto.randomUUID();
  const nativeId = crypto.randomUUID();
  const task = new TaskNotesTaskModel().create(
    { title, body: "Original body" },
    { id: portableId },
  );
  const write = await f.client.create({
    id: nativeId,
    type: "task",
    path: task.path,
    frontmatter: task.frontmatter as Record<string, PlainValue>,
    body: task.body,
  });
  await write.confirmed;
  return { portableId, nativeId, task };
}

describe("native TaskRepository operations (SDK stand-in, not LAB/Core/Noise)", () => {
  it("guards conversion recovery writes against a later task revision", async () => {
    const f = await fixture();
    const created = await f.repository.create({ title: "Converted draft" });
    const edited = await f.repository.update(created.id, {
      title: "Later edit",
    });
    await expect(
      f.repository.delete(created.id, { expectedRevision: created.revision }),
    ).rejects.toBeInstanceOf(TaskRevisionChangedError);
    await expect(
      f.repository.update(
        created.id,
        { projects: [] },
        { expectedRevision: created.revision },
      ),
    ).rejects.toBeInstanceOf(TaskRevisionChangedError);
    expect((await f.repository.get(created.id))?.title).toBe("Later edit");
    await f.repository.delete(created.id, {
      expectedRevision: edited.revision,
    });
    expect(await f.repository.get(created.id)).toBeNull();
  });

  it("identifies a deletion cancelled before index loading submits a write", async () => {
    const f = await fixture();
    // A watch without a resumable cursor (an SDK before 0.1.21), so resume
    // reloads the index and the deletion waits for it.
    const watch = f.client.watchChanges.bind(f.client);
    vi.spyOn(f.client, "watchChanges").mockImplementation((cb, options) => {
      const original = watch(cb, options);
      return Object.defineProperties(() => original(), {
        ready: { value: original.ready },
        subscribe: { value: original.subscribe },
        state: { get: () => original.state },
        error: { get: () => original.error },
        cursor: { get: () => undefined },
      }) as typeof original;
    });
    const task = await seed(f);
    await f.repository.get(task.portableId);
    f.repository.suspend();
    f.repository.resume();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let reading!: () => void;
    const started = new Promise<void>((resolve) => {
      reading = resolve;
    });
    const query = f.client.query.bind(f.client);
    vi.spyOn(f.client, "query").mockImplementation(async (...args) => {
      reading();
      await gate;
      return query(...args);
    });
    const remove = vi.spyOn(f.client, "delete");
    const result = f.repository.delete(task.portableId);
    const refused = expect(result).rejects.toBeInstanceOf(
      TaskDeletionNotStartedError,
    );
    await started;
    f.repository.suspend();
    f.repository.resume();
    release();
    await refused;
    expect(remove).not.toHaveBeenCalled();
  });

  it("persists the plugin 5.1.0 skip and unskip frontmatter for a future occurrence", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-09T12:00:00Z"));
    try {
      const f = await fixture();
      const { fieldMapping: fields } = await f.repository.taskConfiguration();
      const recurrence = "DTSTART:20261209;FREQ=DAILY";
      const path = "tasks/Subscription.md";
      seedRecord(f.replica, {
        path,
        body: "Keep the notes.",
        types: ["task"],
        frontmatter: {
          id: "subscription",
          tags: ["task"],
          title: "Subscription",
          [fields.recurrence]: recurrence,
          [fields.recurrenceAnchor]: "scheduled",
          [fields.scheduled]: "2026-12-09T09:00",
          [fields.due]: "2026-12-12T17:00",
          [fields.completeInstances]: ["2026-12-11"],
          unrelated: "Keep metadata",
        },
      });
      await f.repository.initialize();

      const skip = await f.repository.skip("subscription", "2026-12-11", true);
      const kept = {
        [fields.recurrence]: recurrence,
        [fields.recurrenceAnchor]: "scheduled",
        [fields.completeInstances]: [],
        [fields.due]: "2026-12-13T17:00",
        unrelated: "Keep metadata",
      };
      expect(
        (await f.repository.get("subscription"))?.frontmatter,
      ).toMatchObject({
        ...kept,
        [fields.skippedInstances]: ["2026-12-11"],
        [fields.scheduled]: "2026-12-12T09:00",
      });

      const repeatedSkip = await f.repository.skip(
        "subscription",
        "2026-12-11",
        true,
      );
      expect(repeatedSkip.revision).toBe(skip.revision);
      await f.repository.skip("subscription", "2026-12-11", false);
      const restored = await f.repository.get("subscription");
      expect(restored?.frontmatter).toMatchObject({
        ...kept,
        [fields.skippedInstances]: [],
        [fields.scheduled]: "2026-12-11T09:00",
      });
      expect(restored?.body).toBe("Keep the notes.");
    } finally {
      vi.useRealTimers();
    }
  });

  it("persists exact calendar history deletions without generic recurrence advancement", async () => {
    const f = await fixture();
    const configuration = await f.repository.taskConfiguration();
    const model = new TaskNotesTaskModel(configuration);
    const original = model.create(
      {
        title: "Calendar series",
        scheduled: "2026-03-07T09:00:00Z",
        recurrence: "DTSTART:20260307T090000Z;FREQ=DAILY",
        body: "Keep notes",
      },
      { id: crypto.randomUUID(), now: "2026-03-01T00:00:00Z" },
    );
    const write = await f.client.create({
      type: "task",
      path: original.path,
      body: original.body,
      frontmatter: {
        ...original.frontmatter,
        [configuration.fieldMapping.completeInstances]: ["2026-03-09"],
        [configuration.fieldMapping.skippedInstances]: ["2026-03-10"],
        unrelated: "Keep metadata",
      } as Record<string, PlainValue>,
    });
    await write.confirmed;
    const before = (await f.repository.get(original.id))!;
    const entry = buildCalendarEntries({
      tasks: [model.taskInfo(before)],
      timezone: "UTC",
      now: "2026-03-07T12:00:00Z",
      range: { start: "2026-03-07", end: "2026-03-11" },
    }).find((entry) => entry.recurringKind === "next-scheduled")!;
    await f.repository.editCalendar(before.id, {
      entry,
      timezone: "UTC",
      now: "2026-03-07T12:00:00Z",
      change: { kind: "drop", start: "2026-03-08T11:30", allDay: false },
    });
    const after = (await f.repository.get(before.id))!;
    expect(after).toMatchObject({
      scheduled: "2026-03-08T11:30",
      recurrence: before.recurrence,
      completeInstances: [],
      skippedInstances: [],
      body: "Keep notes",
    });
    expect(after.frontmatter).not.toHaveProperty(
      configuration.fieldMapping.completeInstances,
    );
    expect(after.frontmatter).not.toHaveProperty(
      configuration.fieldMapping.skippedInstances,
    );
    expect(after.frontmatter.unrelated).toBe("Keep metadata");
    expect(after.revision).toBe(before.revision + 1);
  });

  it("keeps portable selection identity distinct from the stable account-scoped preference identity", async () => {
    const f = await fixture();
    const info = await f.repository.collectionInfo();
    expect(info.collectionId).toBe(f.client.collection);
    expect(info.id).not.toBe(info.collectionId);
    expect(info.id).toMatch(/^next:/);
    expect(info.id.endsWith(`:${f.client.collection}`)).toBe(true);
  });
  it("older creation ACKs read current metadata after a newer pending deletion, never recreate the task", async () => {
    const f = await fixture({ confirmDelayMs: null });
    const create = vi.spyOn(f.client, "create");
    const remove = vi.spyOn(f.client, "delete");
    const task = await f.repository.create({ title: "Locally deleted" });
    const nativeId = create.mock.calls[0]![0].id!;
    await f.repository.delete(task.id);
    expect(await f.client.find(nativeId)).toBeNull();
    f.replica.confirmAll();
    await vi.waitFor(() =>
      expect(
        f.repository.writeState({ kind: "task", id: task.id }),
      ).toBeUndefined(),
    );
    expect(await f.repository.get(task.id)).toBeNull();
    expect(create).toHaveBeenCalledOnce();
    expect(remove).toHaveBeenCalledOnce();
  });
  it("keeps portable IDs separate and updates the observed native record", async () => {
    const f = await fixture();
    const s = await seed(f);
    await f.repository.initialize();
    expect((await f.repository.get(s.portableId))!.id).toBe(s.portableId);
    expect(await f.repository.get(s.nativeId)).toBeNull();
    const update = vi.spyOn(f.client, "update");
    const changed = await f.repository.update(s.portableId, {
      title: "Edited",
      body: "Changed body",
    });
    expect(changed.id).toBe(s.portableId);
    expect(changed.title).toBe("Edited");
    expect(changed.body).toBe("Changed body");
    const record = update.mock.calls[0]![0] as wire.RecordView;
    expect(record.id).toBe(s.nativeId);
    expect(record.revision).toMatch(/^sha256:/);
    expect(update.mock.calls[0]![1].ifRevision).toBe(record.revision);
    expect((await f.client.get(s.nativeId)).frontmatter["id"]).toBe(
      s.portableId,
    );
  });

  describe.each([false, true])("array clearing (mapped=%s)", (mapped) => {
    const cases = [
      {
        field: "projects",
        values: ["[[Projects/One.md]]", "[[Projects/Two.md]]"],
        unset: true,
      },
      { field: "contexts", values: ["home", "work"], unset: true },
      {
        field: "attachments",
        values: ["[[files/one.pdf]]", "[[files/two.pdf]]"],
        unset: true,
      },
      {
        field: "blockedBy",
        values: [{ uid: "tasks/one.md" }, { uid: "tasks/two.md" }],
        unset: true,
      },
      {
        field: "assignees",
        values: ["[[people/One.md]]", "[[people/Two.md]]"],
        unset: false,
      },
      {
        field: "reminders",
        values: [
          { id: "one", type: "absolute", absoluteTime: "2099-01-01T00:00:00Z" },
          { id: "two", type: "absolute", absoluteTime: "2099-01-02T00:00:00Z" },
        ],
        unset: false,
      },
      {
        field: "timeEntries",
        values: [
          {
            startTime: "2026-01-01T10:00:00Z",
            endTime: "2026-01-01T11:00:00Z",
          },
          {
            startTime: "2026-01-02T10:00:00Z",
            endTime: "2026-01-02T11:00:00Z",
          },
        ],
        unset: false,
      },
    ] satisfies {
      field: keyof UpdateTaskInput;
      values: unknown[];
      unset: boolean;
    }[];

    it.each(cases)(
      "clears the last $field without a null SDK patch",
      async ({ field, values, unset }) => {
        const config = defaultTaskCollectionConfiguration();
        const storedField = mapped ? `mapped_${field}` : field;
        const f = await fixture({}, false, {
          fieldMapping: { ...config.fieldMapping, [field]: storedField },
        });
        const create = vi.spyOn(f.client, "create");
        const task = await f.repository.create({
          title: "Clear an array",
          ...(field === "timeEntries" ? {} : { [field]: values }),
          body: "Preserve this body",
        });
        if (field === "timeEntries")
          await f.repository.update(task.id, { [field]: values });
        const nativeId = create.mock.calls[0]![0].id!;
        const before = await f.client.get(nativeId);
        expect(before.frontmatter[storedField]).toHaveLength(2);
        const submit = vi.spyOn(f.client, "submit");

        // Removing a non-final member still writes an array, not a deletion.
        const remaining = await f.repository.update(task.id, {
          [field]: values.slice(1),
        });
        expect(remaining[field]).toHaveLength(1);
        const partial = submit.mock.calls[0]![0][0]!;
        expect(partial.kind).toBe("update");
        if (partial.kind !== "update")
          throw new Error("Expected a native update");
        expect(partial.patch?.get(storedField)).toHaveLength(1);
        expect(partial.unset ?? []).not.toContain(storedField);
        const last = await f.client.get(nativeId);

        const cleared = await f.repository.update(task.id, { [field]: [] });
        expect(cleared.id).toBe(task.id);
        expect(cleared[field]).toEqual([]);
        expect(cleared.body).toBe("Preserve this body");
        expect(submit).toHaveBeenCalledTimes(2);
        const op = submit.mock.calls[1]![0][0]!;
        expect(op.kind).toBe("update");
        if (op.kind !== "update") throw new Error("Expected a native update");
        expect(op.id).toBe(nativeId);
        expect(op.ifRevision).toBe(last.revision);
        expect(op.patch?.get(storedField)).not.toBeNull();
        if (unset) {
          expect(op.patch?.has(storedField) ?? false).toBe(false);
          expect(op.unset).toContain(storedField);
        } else {
          expect(op.patch?.get(storedField)).toEqual([]);
          expect(op.unset ?? []).not.toContain(storedField);
        }
        if (mapped) {
          expect(op.patch?.has(field) ?? false).toBe(false);
          expect(op.unset ?? []).not.toContain(field);
        }
        const stored = await f.client.get(nativeId);
        expect(Object.hasOwn(stored.frontmatter, storedField)).toBe(!unset);
        if (!unset) expect(stored.frontmatter[storedField]).toEqual([]);
        await f.repository.refresh();
        expect((await f.repository.get(task.id))?.[field]).toEqual([]);
        expect(create).toHaveBeenCalledOnce();
      },
    );
  });

  it("completes and reopens a materialized occurrence with its parent atomically", async () => {
    const f = await fixture();
    const parent = await f.repository.create({
      title: "Series",
      scheduled: "2026-08-05",
      recurrence: "FREQ=DAILY;INTERVAL=1;DTSTART=20260805",
    });
    const occurrence = await f.repository.materializeOccurrence(
      parent.id,
      "2026-08-05",
    );
    const submit = vi.spyOn(f.client, "submit");
    expect(
      (await f.repository.toggle(occurrence.task.id, undefined, true))
        .completed,
    ).toBe(true);
    expect((await f.repository.get(parent.id))!.completeInstances).toContain(
      "2026-08-05",
    );
    expect(submit).toHaveBeenCalledOnce();
    expect(submit.mock.calls[0]![0].map((op) => op.kind)).toEqual([
      "update",
      "update",
    ]);
    const ops = submit.mock.calls[0]![0];
    expect(ops.every((op) => op.kind === "update" && op.ifRevision)).toBe(true);
    expect(
      (await f.repository.toggle(occurrence.task.id, undefined, false))
        .completed,
    ).toBe(false);
    expect(
      (await f.repository.get(parent.id))!.completeInstances,
    ).not.toContain("2026-08-05");
  });

  it("skips and unskips a materialized occurrence with its parent", async () => {
    const base = defaultTaskCollectionConfiguration();
    const f = await fixture({}, false, {
      statuses: [
        ...base.statuses,
        {
          ...base.statuses[0]!,
          id: "skipped",
          value: "skipped",
          label: "Skipped",
          isCompleted: false,
          isSkipped: true,
        },
      ],
    });
    const parent = await f.repository.create({
      title: "Series",
      scheduled: "2026-08-05",
      recurrence: "FREQ=DAILY;INTERVAL=1;DTSTART=20260805",
    });
    const occurrence = await f.repository.materializeOccurrence(
      parent.id,
      "2026-08-05",
    );
    expect(
      (await f.repository.skip(occurrence.task.id, "2026-08-05")).skipped,
    ).toBe(true);
    expect((await f.repository.get(parent.id))!.skippedInstances).toContain(
      "2026-08-05",
    );
    expect(
      (await f.repository.skip(occurrence.task.id, "2026-08-05")).skipped,
    ).toBe(false);
    expect((await f.repository.get(parent.id))!.skippedInstances).not.toContain(
      "2026-08-05",
    );
  });

  it("refuses a missing skipped status before submitting a transition", async () => {
    const f = await fixture();
    const parent = await f.repository.create({
      title: "Series",
      scheduled: "2026-08-05",
      recurrence: "FREQ=DAILY;INTERVAL=1;DTSTART=20260805",
    });
    const occurrence = await f.repository.materializeOccurrence(
      parent.id,
      "2026-08-05",
    );
    const submit = vi.spyOn(f.client, "submit");
    await expect(
      f.repository.skip(occurrence.task.id, "2026-08-05"),
    ).rejects.toThrow("missing_skipped_status");
    expect(submit).not.toHaveBeenCalled();
    expect(
      (await f.repository.toggle(occurrence.task.id, undefined, true))
        .completed,
    ).toBe(true);
  });

  it("a locally captured transition reports rejection and rereads both rolled-back records", async () => {
    const f = await fixture({ confirmDelayMs: null });
    const parent = await f.repository.create({
      title: "Series",
      scheduled: "2026-08-05",
      recurrence: "FREQ=DAILY;INTERVAL=1;DTSTART=20260805",
    });
    const occurrence = await f.repository.materializeOccurrence(
      parent.id,
      "2026-08-05",
    );
    f.replica.confirmAll();
    await vi.waitFor(async () =>
      expect(await f.client.pendingWrites()).toEqual([]),
    );
    f.replica.setOnline(false);
    const submit = vi.spyOn(f.client, "submit");
    const local = await f.repository.toggle(
      occurrence.task.id,
      undefined,
      true,
    );
    expect(local.completed).toBe(true);
    const pending = (await f.client.pendingWrites())[0]!;
    expect((await f.client.pendingWrites()).length).toBe(1);
    expect(
      f.repository.writeState({ kind: "task", id: occurrence.task.id }),
    ).toBe("pending");
    f.replica.reject(pending.receipt.mutation, {
      code: "conflict",
      recovery: "refresh",
      message: "Parent revision changed",
    });
    await vi.waitFor(() =>
      expect(
        f.repository.writeState({ kind: "task", id: occurrence.task.id }),
      ).toBe("failed"),
    );
    expect(submit).toHaveBeenCalledOnce();
    expect((await f.repository.get(occurrence.task.id))!.completed).toBe(false);
    expect(
      (await f.repository.get(parent.id))!.completeInstances,
    ).not.toContain("2026-08-05");
  });

  it("creates a requested next occurrence in the same atomic transition", async () => {
    const f = await fixture();
    const parent = await f.repository.create({
      title: "Series",
      scheduled: "2026-08-05",
      recurrence: "FREQ=DAILY;INTERVAL=1;DTSTART=20260805",
      occurrenceMaterialization: "on_completion",
      occurrenceNextTrigger: "completion",
    });
    const occurrence = await f.repository.materializeOccurrence(
      parent.id,
      "2026-08-05",
    );
    const submit = vi.spyOn(f.client, "submit");
    await f.repository.toggle(occurrence.task.id, undefined, true);
    expect(submit).toHaveBeenCalledOnce();
    expect(submit.mock.calls[0]![0].map((op) => op.kind)).toEqual([
      "update",
      "update",
      "create",
    ]);
    const tasks = await f.repository.listSummaries();
    expect(
      tasks.filter((task) => task.occurrenceDate === "2026-08-06"),
    ).toHaveLength(1);
    expect(
      tasks.find((task) => task.occurrenceDate === "2026-08-06")!.completed,
    ).toBe(false);
  });

  it("recovers a lost occurrence transition ACK without another toggle or batch", async () => {
    const f = await fixture();
    const parent = await f.repository.create({
      title: "Series",
      scheduled: "2026-08-05",
      recurrence: "FREQ=DAILY;INTERVAL=1;DTSTART=20260805",
    });
    const occurrence = await f.repository.materializeOccurrence(
      parent.id,
      "2026-08-05",
    );
    const submit = f.client.submit.bind(f.client);
    const spy = vi
      .spyOn(f.client, "submit")
      .mockImplementationOnce(async (...args) => {
        await submit(...args);
        throw new Error("Lost transition ACK");
      });
    await expect(f.repository.toggle(occurrence.task.id)).rejects.toMatchObject(
      { code: "outcome_unknown" },
    );
    expect(f.repository.unconfirmedTaskTitles()).toContain(
      occurrence.task.title,
    );
    expect((await f.repository.toggle(occurrence.task.id)).completed).toBe(
      true,
    );
    expect((await f.repository.get(parent.id))!.completeInstances).toContain(
      "2026-08-05",
    );
    expect(spy).toHaveBeenCalledOnce();
  });

  it("namespaces persisted intents by backend, consenting account and collection", async () => {
    const f = await fixture();
    const s = await seed(f);
    await f.repository.initialize();
    expect((await f.repository.collectionInfo()).id).toBe(
      `next:${f.accountId}:${f.client.collection}`,
    );
    f.repository.dispose();
    await expect(f.repository.get(s.portableId)).rejects.toThrow("disposed");
  });

  it("an uncertain update never remaps its original native target after refresh", async () => {
    const f = await fixture();
    const s = await seed(f);
    await f.repository.initialize();
    const update = f.client.update.bind(f.client);
    const spy = vi
      .spyOn(f.client, "update")
      .mockImplementationOnce(async (...args) => {
        await update(...args);
        throw new Error("Lost ACK");
      });
    await expect(
      f.repository.update(s.portableId, { title: "Original edit" }),
    ).rejects.toMatchObject({ code: "outcome_unknown" });
    await (
      await f.client.delete(await f.client.get(s.nativeId))
    ).confirmed;
    const replacementId = crypto.randomUUID();
    await (
      await f.client.create({
        id: replacementId,
        type: "task",
        path: s.task.path,
        frontmatter: s.task.frontmatter as Record<string, PlainValue>,
        body: "Replacement",
      })
    ).confirmed;
    await f.repository.refresh();
    await expect(
      f.repository.update(s.portableId, { title: "Original edit" }),
    ).rejects.toMatchObject({
      code: "outcome_unknown",
      mutationId: spy.mock.calls[0]![2]!.mutationId,

      cause: { code: "not_found" },
    });
    expect(spy).toHaveBeenCalledOnce();
    expect(
      (await f.client.get(replacementId, { include: { body: true } })).body,
    ).toBe("Replacement");
  });

  it("returns summaries without body reads and hydrates only requested documents", async () => {
    const f = await fixture();
    const s = await seed(f);
    const get = vi.spyOn(f.client, "get");
    const summaries = await f.repository.listSummaries();
    expect(summaries[0]).not.toHaveProperty("body");
    // Only the settings record is read by path; no task is read.
    expect(
      get.mock.calls.filter(
        ([ref]) =>
          JSON.stringify(ref) !==
            '{"path":"_mdbase/settings/dev.tasknotes.md"}' &&
          JSON.stringify(ref) !== '{"path":"_settings/dev.tasknotes.md"}',
      ),
    ).toEqual([]);
    expect((await f.repository.get(s.portableId))!.body).toBe("Original body");
    expect(get.mock.calls.at(-1)![1]).toMatchObject({
      include: { body: true },
    });
  });

  it("returns genuine local capture before ACK and deduplicates the original intent without another submit", async () => {
    const f = await fixture({ confirmDelayMs: null });
    const intent: TaskCreateIntent = { id: crypto.randomUUID() };
    const create = vi.spyOn(f.client, "create");
    let done = false;
    const result = f.repository
      .create({ title: "One capture" }, intent)
      .then((task) => {
        done = true;
        return task;
      });
    await vi.waitFor(() => expect(create).toHaveBeenCalledOnce());
    await vi.waitFor(async () =>
      expect((await f.client.pendingWrites()).length).toBe(1),
    );
    const saved = await result;
    expect(done).toBe(true);
    expect(saved.id).toBe(intent.id);
    expect(
      (await f.client.get(intent.id, { include: { body: true } })).state.state,
    ).toBe("pending");
    const originalRequest = intent.authorityRequestId;
    expect(originalRequest).toBe(create.mock.calls[0]![1]!.mutationId);
    expect(
      await f.repository.create({ title: "Not another capture" }, intent),
    ).toMatchObject({
      id: saved.id,
      title: "One capture",
    });
    expect(intent.authorityRequestId).toBe(originalRequest);
    expect(create).toHaveBeenCalledOnce();
    f.replica.confirmAll();
    await vi.waitFor(() => expect(intent.authorityRequestId).toBeUndefined());
    expect(
      await f.repository.create({ title: "Still not another capture" }, intent),
    ).toMatchObject({
      id: saved.id,
      title: "One capture",
    });
    expect(create).toHaveBeenCalledOnce();
  });

  it("a failed native create read keeps exact capture recovery instead of inviting a replacement create", async () => {
    const f = await fixture({ confirmDelayMs: null });
    await f.repository.initialize({ deferTaskIndex: true });
    const create = vi.spyOn(f.client, "create");
    const intent = {
      id: crypto.randomUUID(),
      authorityRequestId: undefined as string | undefined,
    };
    const get = f.client.get.bind(f.client);
    let interrupted = false;
    const read = vi
      .spyOn(f.client, "get")
      .mockImplementation(async (...args) => {
        if (args[0] === intent.id && !interrupted) {
          interrupted = true;
          throw new Error("Confirmed record read interrupted");
        }
        return get(...args);
      });
    const failure = await f.repository
      .create({ title: "Original captured title" }, intent)
      .catch((reason: unknown) => reason);
    const requestId = create.mock.calls[0]![1]!.mutationId;
    expect(failure).toMatchObject({
      code: "outcome_unknown",
      recovery: "resolve_outcome",
      mutationId: requestId,

      cause: { message: "Confirmed record read interrupted" },
    });
    expect(intent.authorityRequestId).toBe(requestId);
    const lookup = vi.spyOn(f.client, "receipt");
    const saved = await f.repository.create(
      { title: "Must not replace original input" },
      intent,
    );
    expect(saved.id).toBe(intent.id);
    expect(saved.title).toBe("Original captured title");
    expect(create).toHaveBeenCalledOnce();
    expect(
      read.mock.calls
        .filter(([target]) => target === intent.id)
        .map(([target]) => target),
    ).toEqual([intent.id, intent.id]);
    expect(lookup).toHaveBeenCalledWith(requestId, {
      signal: expect.any(AbortSignal),
    });
    expect(intent.authorityRequestId).toBe(requestId);
    expect(
      (await f.client.get(intent.id, { include: { body: true } })).state.state,
    ).toBe("pending");
    f.replica.confirmAll();
    await vi.waitFor(() => expect(intent.authorityRequestId).toBeUndefined());
    expect(create).toHaveBeenCalledOnce();
  });

  it("recovers a lost create ACK with the original mutation and record ID", async () => {
    const f = await fixture();
    const intent: TaskCreateIntent = { id: crypto.randomUUID() };
    const create = f.client.create.bind(f.client);
    const spy = vi
      .spyOn(f.client, "create")
      .mockImplementationOnce(async (...args) => {
        await create(...args);
        throw new Error("Lost ACK");
      });
    await expect(
      f.repository.create({ title: "Captured once" }, intent),
    ).rejects.toMatchObject({ code: "outcome_unknown" });
    expect(intent.authorityRequestId).toBe(spy.mock.calls[0]![1]!.mutationId);
    const task = await f.repository.create(
      { title: "Changed retry input must not resubmit" },
      intent,
    );
    expect(task.title).toBe("Captured once");
    expect(task.id).toBe(intent.id);
    expect(spy).toHaveBeenCalledOnce();
  });

  it("an independent second local capture never adopts or reissues an earlier uncertain capture", async () => {
    // Keep admission pending deterministically; a slower quiet-window READ may
    // otherwise allow the original's genuine automatic confirmation to arrive.
    const f = await fixture({ confirmDelayMs: null });
    const first: TaskCreateIntent = { id: crypto.randomUUID() };
    const second: TaskCreateIntent = { id: crypto.randomUUID() };
    const create = f.client.create.bind(f.client);
    const spy = vi
      .spyOn(f.client, "create")
      .mockImplementationOnce(async (...args) => {
        await create(...args);
        throw new Error("Lost ACK");
      });
    await expect(
      f.repository.create({ title: "First" }, first),
    ).rejects.toMatchObject({ code: "outcome_unknown" });
    const originalRequest = first.authorityRequestId;
    expect((await f.repository.create({ title: "Second" }, second)).title).toBe(
      "Second",
    );
    expect(spy.mock.calls[1]![1]!.mutationId).not.toBe(originalRequest);
    expect(first.authorityRequestId).toBe(originalRequest);
    expect(spy).toHaveBeenCalledTimes(2);
    expect(
      (await f.repository.create({ title: "Must not replace First" }, first))
        .title,
    ).toBe("First");
    expect(
      (await f.repository.create({ title: "Must not replace Second" }, second))
        .title,
    ).toBe("Second");
    expect(spy).toHaveBeenCalledTimes(2);
  });

  it("a later create rejection remains visible and the same intent cannot reissue it", async () => {
    const f = await fixture({ confirmDelayMs: null });
    const intent: TaskCreateIntent = { id: crypto.randomUUID() };
    const create = vi.spyOn(f.client, "create");
    expect(
      (await f.repository.create({ title: "Rejected input" }, intent)).title,
    ).toBe("Rejected input");
    const rejectedId = intent.authorityRequestId!;
    f.replica.reject(rejectedId, {
      code: "invalid_request",
      recovery: "fix_request",
      message: "Missing required field",
    });
    await vi.waitFor(() =>
      expect(f.repository.writeState({ kind: "task", id: intent.id })).toBe(
        "failed",
      ),
    );
    expect(await f.client.find(intent.id)).toBeNull();
    await expect(
      f.repository.create({ title: "Must not reissue" }, intent),
    ).rejects.toMatchObject({ mutationId: rejectedId });
    expect(intent.authorityRequestId).toBe(rejectedId);
    expect(create).toHaveBeenCalledOnce();
    // A distinct, explicit new capture is not recovery of the rejected intent.
    const corrected: TaskCreateIntent = { id: crypto.randomUUID() };
    expect(
      (await f.repository.create({ title: "Corrected input" }, corrected))
        .title,
    ).toBe("Corrected input");
    expect(corrected.authorityRequestId).not.toBe(rejectedId);
    f.replica.confirmAll();
    await vi.waitFor(() =>
      expect(corrected.authorityRequestId).toBeUndefined(),
    );
    expect(create).toHaveBeenCalledTimes(2);
    expect(intent.authorityRequestId).toBe(rejectedId);
  });

  it("serializes overlapping edits without reading both from a stale revision", async () => {
    const f = await fixture();
    const s = await seed(f);
    await f.repository.initialize();
    await Promise.all([
      f.repository.update(s.portableId, { title: "First edit" }),
      f.repository.update(s.portableId, { priority: "high" }),
    ]);
    const task = (await f.repository.get(s.portableId))!;
    expect(task.title).toBe("First edit");
    expect(task.priority).toBe("high");
  });

  it("converges concurrent complete requests instead of toggling twice", async () => {
    const f = await fixture();
    const s = await seed(f);
    await f.repository.initialize();
    await Promise.all([
      f.repository.toggle(s.portableId, undefined, true),
      f.repository.toggle(s.portableId, undefined, true),
    ]);
    expect((await f.repository.get(s.portableId))!.completed).toBe(true);
  });

  it("archives and restores with one operation per mutation and updates links on each move", async () => {
    const f = await fixture({}, true);
    const s = await seed(f);
    await f.repository.initialize();
    const submit = vi.spyOn(f.client, "submit");
    const archived = await f.repository.setArchived(s.portableId, true);
    expect(archived).toMatchObject({ archived: true, body: "Original body" });
    expect(archived.path).toMatch(/^TaskNotes\/Archive\//);
    expect((await f.client.get(s.nativeId)).path).toBe(archived.path);
    const restored = await f.repository.setArchived(s.portableId, false);
    expect(restored).toMatchObject({ archived: false, body: "Original body" });
    expect(restored.path).not.toMatch(/^TaskNotes\/Archive\//);
    expect(submit.mock.calls.map(([ops]) => ops)).toEqual([
      [
        expect.objectContaining({
          kind: "rename",
          id: s.nativeId,
          updateRefs: true,
          ifRevision: expect.any(String),
        }),
      ],
      [
        expect.objectContaining({
          kind: "update",
          id: s.nativeId,
          requireLive: true,
        }),
      ],
      [
        expect.objectContaining({
          kind: "rename",
          id: s.nativeId,
          updateRefs: true,
          ifRevision: expect.any(String),
        }),
      ],
      [
        expect.objectContaining({
          kind: "update",
          id: s.nativeId,
          requireLive: true,
        }),
      ],
    ]);
  });

  it("processes an overdue auto-archive through separate move and flag mutations", async () => {
    const f = await fixture({}, true);
    const task = await f.repository.create({
      title: "Completed fixture",
      status: "done",
    });
    const config = await f.repository.taskConfiguration();
    const configuration = () => ({
      ...config,
      statuses: config.statuses.map((status) =>
        status.value === "done"
          ? { ...status, autoArchive: true, autoArchiveDelay: 5 }
          : status,
      ),
    });
    const store = {
      load: async () => [
        {
          taskId: task.id,
          status: task.status,
          revision: task.revision,
          updatedAt: task.updatedAt,
          archiveAt: 0,
        },
      ],
      save: vi.fn(async () => {}),
    };
    const onError = vi.fn();
    const submit = vi.spyOn(f.client, "submit");
    const activity = new AutoArchiveActivity({
      repository: f.repository,
      configuration,
      store,
      onError,
    });
    try {
      await activity.start();
      await activity.reconcile();
      expect(onError).not.toHaveBeenCalled();
      expect(
        submit.mock.calls.map(([ops]) => ops.map((op) => op.kind)),
      ).toEqual([["rename"], ["update"]]);
      expect(await f.repository.get(task.id)).toMatchObject({
        archived: true,
        path: expect.stringMatching(/^TaskNotes\/Archive\//),
      });
      expect(store.save).toHaveBeenLastCalledWith([]);
    } finally {
      activity.dispose();
    }
  });

  it("retries a refused archive flag after a confirmed move without renaming twice", async () => {
    const f = await fixture({}, true);
    const task = await seed(f);
    await f.repository.initialize();
    const originalSubmit = f.client.submit.bind(f.client);
    const submit = vi.spyOn(f.client, "submit");
    submit
      .mockImplementationOnce(originalSubmit)
      .mockImplementationOnce(async (ops, options) => {
        f.replica.stallConfirmations();
        const write = await originalSubmit(ops, options);
        void write.confirmed.catch(() => undefined);
        f.replica.reject(write.receipt.mutation, {
          code: "invalid_request",
          recovery: "fix_request",
          message: "Archive flag refused",
        });
        return new Write(await f.client.receipt(write.receipt.mutation));
      });
    await expect(
      f.repository.setArchived(task.portableId, true),
    ).rejects.toMatchObject({ code: "invalid_request" });
    const moved = await f.repository.get(task.portableId);
    expect(moved?.path).toMatch(/^TaskNotes\/Archive\//);
    expect(moved?.archived).toBe(false);
    const refused = (await f.repository.connectionStatus()).refusedWrites![0]!;
    expect(refused).toMatchObject({
      action: "archive",
      message: "Archive flag refused",
    });
    expect(submit).toHaveBeenCalledTimes(2);

    f.replica.stallConfirmations(false);
    await f.repository.retryRefusedWrite(refused.id);
    expect((await f.repository.get(task.portableId))?.archived).toBe(true);
    expect(
      (await f.repository.connectionStatus()).refusedWrites,
    ).toBeUndefined();
    expect(submit.mock.calls.map(([ops]) => ops[0]!.kind)).toEqual([
      "rename",
      "update",
      "update",
    ]);
    expect(submit.mock.calls[2]![1]!.mutationId).not.toBe(refused.id);
  });

  it("deletes the observed native record, not a portable UUID guessed as native", async () => {
    const f = await fixture();
    const s = await seed(f);
    await f.repository.initialize();
    await f.repository.delete(s.portableId);
    expect(await f.client.find(s.nativeId)).toBeNull();
    expect(await f.repository.get(s.portableId)).toBeNull();
  });

  it("refuses duplicate portable identities and names both conflicting paths", async () => {
    const f = await fixture();
    const s = await seed(f);
    const write = await f.client.create({
      type: "task",
      path: "duplicate.md",
      frontmatter: s.task.frontmatter as Record<string, PlainValue>,
      body: "Another record",
    });
    await write.confirmed;
    const expectedPaths = [s.task.path, "duplicate.md"].sort();
    await expect(f.repository.initialize()).rejects.toThrow(
      `Two task files have the same portable TaskNotes identity (${s.portableId}): "${expectedPaths[0]}" and "${expectedPaths[1]}". Delete the duplicate copy or change its frontmatter "id" field, then retry.`,
    );
  });

  it("refuses an incomplete index rather than presenting an empty collection", async () => {
    const f = await fixture();
    vi.spyOn(f.client, "query").mockResolvedValue({
      records: [],
      complete: false,
      asOf: 0,
    });
    await expect(f.repository.listSummaries()).rejects.toMatchObject({
      reason: "unsupported",
    });
  });

  it("refuses missing native view metadata without calling a placeholder executor", async () => {
    const f = await fixture();
    const execute = vi.spyOn(f.client.views, "execute");
    await expect(
      f.repository.executeView({
        key: "unadmitted#0",
        documentId: "unadmitted",
        documentName: "unadmitted",
        id: "0",
        name: "unadmitted",
        properties: [],
        source: {
          path: "unadmitted.base",
          format: "obsidian.base",
          revision: "sha256:" + "00".repeat(32),
          writable: false,
        },
      }),
    ).rejects.toMatchObject({
      reason: "unsupported",
    });
    expect(execute).not.toHaveBeenCalled();
  });

  it("lifecycle cancellation prevents late create-read UI/cache installation", async () => {
    const f = await fixture({ confirmDelayMs: null });
    const create = vi.spyOn(f.client, "create");
    const intent: TaskCreateIntent = { id: crypto.randomUUID() };
    const get = f.client.get.bind(f.client);
    let entered!: () => void, release!: () => void;
    const reading = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let delayed = false;
    vi.spyOn(f.client, "get").mockImplementation(async (...args) => {
      const record = await get(...args);
      if (args[0] === intent.id && !delayed) {
        delayed = true;
        entered();
        await gate; // genuine decoded local result arriving after owner abort
      }
      return record;
    });
    const result = f.repository.create(
      { title: "Backgrounded capture" },
      intent,
    );
    const refused = expect(result).rejects.toMatchObject({
      code: "outcome_unknown",
    });
    await reading;
    expect(create).toHaveBeenCalledOnce();
    await vi.waitFor(async () =>
      expect((await f.client.pendingWrites()).length).toBe(1),
    );
    const originalRequest = intent.authorityRequestId;
    f.repository.suspend();
    const lateChange = vi.fn();
    const stop = f.repository.subscribe(lateChange);
    release();
    await refused;
    expect(lateChange).not.toHaveBeenCalled();
    stop();
    expect(intent.authorityRequestId).toBe(originalRequest);
    f.replica.confirmAll();
    f.repository.resume();
    expect(
      (await f.repository.create({ title: "No replay" }, intent)).title,
    ).toBe("Backgrounded capture");
    expect(create).toHaveBeenCalledOnce();
  });
});

describe("protected edits and sync position (hold UX)", () => {
  it("reports the backend's sync position in the connection status", async () => {
    const f = await fixture({ confirmDelayMs: null });
    await f.repository.refresh();
    await new Promise((resolve) => setTimeout(resolve, 0));
    const status = await f.repository.connectionStatus();
    expect(status.sync?.text).toMatch(/plus \d+ pending, plus \d+ held$/);
    expect(status.heldEdits).toBeUndefined();
    await expect(
      f.repository.resolveHeldEdit(
        "018f6d2e-1c3a-7b4d-9e1f-2a3b4c5d6e7f",
        "keep_mine",
      ),
    ).rejects.toThrow(/no longer waiting/);
  });
  it("shows an invalid request when replica pending and held counts are zero", async () => {
    const f = await fixture();
    const task = await seed(f);
    await f.repository.initialize();
    f.replica.stallConfirmations();
    const submit = vi.spyOn(f.client, "submit");
    await f.repository.update(task.portableId, { body: "Rejected change" });
    const id = submit.mock.calls[0]![1]!.mutationId!;
    f.replica.reject(id, {
      code: "invalid_request",
      recovery: "fix_request",
      reason: "duplicate_batch_path",
      message: "A batch names one record more than once.",
    });
    await vi.waitFor(async () => {
      expect(await f.repository.connectionStatus()).toMatchObject({
        sync: { pending: 0, held: 0 },
        refusedWrites: [
          {
            id,
            records: [{ title: task.task.title, path: task.task.path }],
            message: "A batch names one record more than once.",
          },
        ],
      });
    });
    await f.repository.dismissRefusedWrite(id);
    expect(
      (await f.repository.connectionStatus()).refusedWrites,
    ).toBeUndefined();
    expect((await f.client.receipt(id)).state).toBe("rejected");
    expect(submit).toHaveBeenCalledOnce();
  });

  it("projects a hold as 'mdbase protected your edit' with the backend's own resolutions", () => {
    const edit = heldEditFromHold({
      id: "018f6d2e-1c3a-7b4d-9e1f-2a3b4c5d6e7f",
      path: "Tasks/plan.md",
      reason: "conflict",
      since: 1_700_000_000_000,
      mine: "mine",
      theirs: "theirs",
      saves: 2,
    });
    expect(edit.title).toBe("mdbase protected your edit");
    expect(edit.cause).not.toMatch(/stuck/i);
    expect(edit.actions.map((a) => a.action)).toEqual([
      "keep_mine",
      "take_theirs",
      "keep_both",
    ]);
    expect(
      edit.actions.find((a) => a.action === "take_theirs")?.discardsMine,
    ).toBe(true);
    expect(edit.saves).toBe(2);
    expect(edit.since).toBe("2023-11-14T22:13:20.000Z");
    const gone = heldEditFromHold({
      id: "018f6d2e-1c3a-7b4d-9e1f-2a3b4c5d6e7f",
      path: "Tasks/plan.md",
      reason: "deleted_elsewhere",
      since: 1,
      mine: "mine",
      saves: 0,
    });
    expect(gone.actions.map((a) => a.action)).toEqual(["keep_mine", "delete"]);
  });
});

describe("a relayed collection slower than one foreground budget (#512)", () => {
  const budgets = TASKNOTES_REQUEST_BUDGETS as { foregroundMs: number };
  const foregroundMs = budgets.foregroundMs;
  afterEach(() => {
    budgets.foregroundMs = foregroundMs;
  });
  const delay = (ms: number) =>
    new Promise((resolve) => setTimeout(resolve, ms));
  type Query = Parameters<
    Awaited<ReturnType<typeof fixture>>["client"]["query"]
  >[0];
  const indexScan = (query: Query) =>
    !!query.types?.length &&
    (query.where === undefined || query.where.startsWith("file.path > "));
  /** Each query is one relayed round trip of `ms`, one record per page. */
  function relayed(f: Awaited<ReturnType<typeof fixture>>, ms: number) {
    const query = f.client.query.bind(f.client);
    return vi
      .spyOn(f.client, "query")
      .mockImplementation(async (input, options) => {
        await delay(ms);
        options?.signal?.throwIfAborted();
        const page = await query({ ...input, limit: 1 }, options);
        return { ...page, hasMore: !!page.cursor };
      });
  }
  async function externalWrite(f: Awaited<ReturnType<typeof fixture>>) {
    const changed = vi.fn();
    const stop = f.repository.subscribe(changed);
    const other = new TaskNotesTaskModel().create(
      { title: "Written elsewhere" },
      { id: crypto.randomUUID() },
    );
    await (
      await f.client.create({
        id: crypto.randomUUID(),
        type: "task",
        path: other.path,
        frontmatter: other.frontmatter as Record<string, PlainValue>,
        body: other.body,
      })
    ).confirmed;
    await vi.waitFor(() =>
      expect(changed).toHaveBeenCalledWith({ kind: "data" }),
    );
    stop();
  }

  it("edits a listed task without reloading the task index", async () => {
    const f = await fixture();
    const s = await seed(f);
    await seed(f, "Second");
    await f.repository.initialize();
    await externalWrite(f);
    budgets.foregroundMs = 400;
    // A full index pass (three pages) is longer than the edit's deadline.
    const query = relayed(f, 250);
    const task = await f.repository.update(s.portableId, { priority: "high" });
    expect(task.priority).toBe("high");
    expect(query.mock.calls.filter(([input]) => indexScan(input))).toHaveLength(
      0,
    );
  });

  it("an edit of a task deleted elsewhere says it is gone", async () => {
    const f = await fixture();
    const s = await seed(f);
    await f.repository.initialize();
    await (
      await f.client.delete(s.nativeId)
    ).confirmed;
    await expect(
      f.repository.update(s.portableId, { priority: "high" }),
    ).rejects.toThrow("The task is no longer available.");
  });

  it("searches when every page fits its own budget but the pass does not", async () => {
    const f = await fixture({ where: taskQueryWhere });
    await f.repository.create({ title: "Probe one", body: "rarebody" });
    await f.repository.create({ title: "Probe two" });
    await f.repository.create({ title: "Other" });
    await externalWrite(f);
    budgets.foregroundMs = 400;
    const query = relayed(f, 150);
    const started = performance.now();
    const results = await f.repository.search({ search: "rarebody" });
    expect(performance.now() - started).toBeGreaterThan(400);
    expect(results.map((r) => r.task.title)).toEqual(["Probe one"]);
    expect(results[0]!.bodyMatches).toEqual(["rarebody"]);
    expect(query.mock.calls.length).toBeGreaterThan(3);
  });

  it("a page that outlives its own budget still fails", async () => {
    const f = await fixture({ where: taskQueryWhere });
    await f.repository.create({ title: "Probe", body: "rarebody" });
    await externalWrite(f);
    budgets.foregroundMs = 200;
    vi.spyOn(f.client, "query").mockImplementation(
      (_input, options) =>
        new Promise((_, reject) => {
          const signal = options!.signal!;
          signal.addEventListener("abort", () => reject(signal.reason), {
            once: true,
          });
        }),
    );
    await expect(
      f.repository.search({ search: "rarebody" }),
    ).rejects.toMatchObject({ name: "TimeoutError" });
  });
});
