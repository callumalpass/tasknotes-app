import { describe, expect, it, vi } from "vitest";

import { taskDocumentSchema } from "@tasknotes/model/schema";
import { validateTask } from "@tasknotes/model/validation";
import { buildCalendarEntries } from "@tasknotes/model/calendar";

import { calendarOccurrenceChoice } from "./calendar-edit";
import { TaskNotesTaskModel } from "./tasknotes-model";

describe("TaskNotes task model app boundary", () => {
  const model = new TaskNotesTaskModel({
    statuses: [
      status("todo", "To do", 1),
      status("doing", "Doing", 2),
      status("done", "Done", 3, true),
      status("cancelled", "Cancelled", 4, false, true),
    ],
    priorities: [priority("later", "Later", 1), priority("now", "Now", 2)],
    defaults: { status: "todo", priority: "later", taskTag: "task" },
    userFields: [
      {
        id: "energy",
        key: "energy",
        displayName: "Energy",
        type: "number",
        defaultValue: 2,
      },
      {
        id: "client",
        key: "client",
        displayName: "Client",
        type: "text",
      },
    ],
  });

  it("retains full-schema diagnostics for ordinary and extended task records", () => {
    const schema = taskDocumentSchema.shape.task;
    for (const field of Object.keys(schema.shape)) {
      const task = { [field]: null, title: 42 };
      const expected = schema.safeParse(task);
      if (expected.success) throw new Error("Expected invalid task fields");
      expect(
        validateTask(task as unknown as Parameters<typeof validateTask>[0])
          .issues.filter((issue) => issue.code === "schema_invalid")
          .map(({ path, message }) => ({ path, message })),
      ).toEqual(
        expected.error.issues.map(({ path, message }) => ({ path, message })),
      );
    }
    for (const scheduled of ["2024-02-29", "2023-02-29", "2024-02-29"]) {
      expect(validateTask({ scheduled }).valid).toBe(
        scheduled === "2024-02-29",
      );
    }
  });

  it("preserves custom field alias precedence and removes legacy spellings only on write", () => {
    const frontmatter = {
      title: "Legacy",
      status: "todo",
      Energy: 1,
      ENERGY: 3,
      Client: "Legacy",
      client: "Canonical",
    };
    const input = { path: "tasks/legacy.md", body: "", frontmatter };
    expect(model.readSummary(input).customProperties).toMatchObject({
      energy: 1,
      client: "Canonical",
    });
    const saved = model.update(model.read(input), { title: "Edited" });
    expect(saved.frontmatter).toMatchObject({ energy: 1, client: "Canonical" });
    for (const alias of ["Energy", "ENERGY", "Client"])
      expect(saved.frontmatter).not.toHaveProperty(alias);
    expect(frontmatter.Energy).toBe(1);
  });

  it("uses a custom field's current key when resolving legacy spellings", () => {
    const configured = new TaskNotesTaskModel(model.configuration());
    const input = {
      path: "tasks/legacy.md",
      frontmatter: { title: "Legacy", Energy: 1, EFFORT: 3 },
    };
    expect(configured.readSummary(input).customProperties.energy).toBe(1);

    configured.config.userFields[0]!.key = "effort";

    expect(configured.readSummary(input).customProperties.effort).toBe(3);
    const saved = configured.update(configured.read({ ...input, body: "" }), {
      title: "Edited",
    });
    expect(saved.frontmatter.effort).toBe(3);
    expect(saved.frontmatter).not.toHaveProperty("EFFORT");
  });

  it("uses the current field mapping for legacy built-in aliases", () => {
    const configured = new TaskNotesTaskModel(model.configuration());
    const input = {
      path: "tasks/legacy.md",
      frontmatter: { title: "Legacy", time_estimate: 25 },
    };
    expect(configured.readSummary(input).timeEstimate).toBe(25);

    configured.config.fieldMapping.timeEstimate = "estimate";

    expect(configured.readSummary(input).timeEstimate).toBe(25);
  });

  it("reads Unicode custom spellings from each current record and schema", () => {
    const configured = (keys: string[]) =>
      new TaskNotesTaskModel({
        timezone: "America/New_York",
        userFields: keys.map((key) => ({
          id: key,
          key,
          type: "text",
          displayName: key,
        })),
      });
    const first = configured(["équipe", "ÉQUIPE", "client"]);
    const second = configured(["Équipe"]);
    const frontmatter: Record<string, unknown> = {
      title: "Réviser 東京",
      Équipe: ["Montréal", null],
      ÉqUiPe: "later spelling",
      CLIENT: "Legacy",
      client: null,
      dateCreated: "2026-03-08T03:30",
    };
    const input = { path: "tasks/東京.md", frontmatter };
    const summary = first.readSummary(input);
    expect(summary.customProperties).toEqual({
      équipe: ["Montréal", null],
      ÉQUIPE: ["Montréal", null],
      client: null,
    });
    expect(summary.createdAt).toBe("2026-03-08T07:30:00.000Z");
    expect(summary.frontmatter).toBe(frontmatter);
    delete frontmatter.Équipe;
    expect(second.readSummary(input).customProperties).toEqual({
      Équipe: "later spelling",
    });
    expect(first.readSummary(input).customProperties.équipe).toBe(
      "later spelling",
    );
    expect(Object.hasOwn(frontmatter, "équipe")).toBe(false);
    expect(
      first.readSummary({ ...input, frontmatter: {} }).customProperties,
    ).toEqual({});
  });

  it("keeps sparse custom fields and unrelated frontmatter in a wide schema", () => {
    const fields = Array.from({ length: 1000 }, (_, index) => ({
      key: `field${index}`,
      id: `field${index}`,
      type: "text" as const,
      displayName: `Field ${index}`,
    }));
    const wide = new TaskNotesTaskModel({ userFields: fields });
    const frontmatter = {
      Field999: false,
      Field3: 0,
      FieldUnknown: "untouched",
    };
    const input = { path: "tasks/wide.md", body: "", frontmatter };
    expect(wide.readSummary(input).customProperties).toEqual({
      field3: 0,
      field999: false,
    });
    const updated = wide.update(wide.read(input), { title: "Revised" });
    expect(updated.frontmatter).toMatchObject({
      field3: 0,
      field999: false,
      FieldUnknown: "untouched",
    });
    expect(Object.hasOwn(updated.frontmatter, "Field999")).toBe(false);
    expect(Object.hasOwn(updated.frontmatter, "Field3")).toBe(false);
    expect(frontmatter).toEqual({
      Field999: false,
      Field3: 0,
      FieldUnknown: "untouched",
    });
  });

  it("merges an editor property change or clear into the latest record", () => {
    const peer = model.create(
      {
        title: "Shared",
        customProperties: { energy: 4, client: "CLI" },
      },
      { id: "shared" },
    );
    for (const energy of [1, null]) {
      const saved = model.update(peer, { customPropertyPatch: { energy } });
      expect(saved.customProperties.client).toBe("CLI");
      expect(saved.customProperties.energy).toBe(energy ?? undefined);
      expect(saved.frontmatter.client).toBe("CLI");
      expect(saved.frontmatter.energy).toBe(energy ?? undefined);
    }
  });

  it("reads projects: null as an empty project list", () => {
    const created = model.create({ title: "No project" }, { id: "no-project" });
    const task = model.read({
      path: created.path,
      frontmatter: { ...created.frontmatter, projects: null },
      body: "",
    });
    expect(task.projects).toEqual([]);
  });

  // mdbase-connect#1336: a collection's records can hold statuses another
  // client defined (TaskNotes for Obsidian, say) that its type doesn't list.
  it("reads, edits and completes a task whose status the vocabulary doesn't list", () => {
    const created = model.create({ title: "Inbox item" }, { id: "inbox-item" });
    const task = model.read({
      path: created.path,
      frontmatter: { ...created.frontmatter, status: "inbox" },
      body: "",
    });
    expect(task.status).toBe("inbox");
    expect(task.completed).toBe(false);
    expect(
      model.readSummary({
        path: created.path,
        frontmatter: { ...created.frontmatter, status: "Inbox" },
      }).status,
    ).toBe("Inbox");

    const renamed = model.update(task, { title: "Renamed inbox item" });
    expect(renamed.status).toBe("inbox");
    expect(renamed.frontmatter.status).toBe("inbox");
    expect(model.update(task, { status: "doing" }).status).toBe("doing");
    expect(model.toggle(task).status).toBe("done");
    expect(() => model.update(task, { status: "someday" })).toThrow(
      'Unknown status "someday"',
    );
    expect(() =>
      model.create({ title: "New", status: "someday" }, { id: "new" }),
    ).toThrow('Unknown status "someday"');
  });

  // #446: one record breaking a rule made every list holding it fail.
  it("reads and edits a completed task with no completedDate, refusing only new problems", () => {
    const created = model.create({ title: "Old done" }, { id: "old-done" });
    const frontmatter: Record<string, unknown> = {
      ...model.toggle(created).frontmatter,
    };
    delete frontmatter.completedDate;
    const input = { path: created.path, frontmatter, body: "" };
    const task = model.read(input);
    expect(task.completed).toBe(true);
    expect(task.completedDate).toBeUndefined();
    expect(model.readSummary(input).id).toBe("old-done");

    const renamed = model.update(task, { title: "Renamed" });
    expect(renamed.title).toBe("Renamed");
    expect(renamed.frontmatter.completedDate).toBeUndefined();
    expect(() => model.update(task, { status: "someday" })).toThrow(
      'Unknown status "someday"',
    );
    expect(() => model.update(task, { due: "2026-02-30" })).toThrow(/due/);
  });

  it("reads a task whose stored date is invalid", () => {
    const created = model.create({ title: "Bad date" }, { id: "bad-date" });
    const input = {
      path: created.path,
      frontmatter: { ...created.frontmatter, dateModified: "yesterday" },
      body: "",
    };
    expect(() => model.read(input)).not.toThrow();
    expect(() => model.readSummary(input)).not.toThrow();
  });

  it("persists the first planned date for a due-only repeating task", () => {
    const task = model.create(
      {
        title: "Friday review",
        due: "2026-10-23",
        recurrence: "DTSTART:20261023;FREQ=WEEKLY;BYDAY=FR",
      },
      { id: "friday", now: "2026-10-13T16:00:00Z", currentDate: "2026-10-14" },
    );
    expect(task.scheduled).toBe("2026-10-23");
    expect(task.due).toBe("2026-10-23");
    expect(task.frontmatter.scheduled).toBe("2026-10-23");
  });

  it.each([
    {
      now: "2026-10-13T21:06:00Z",
      currentDate: "2026-10-14",
      frequency: "MONTHLY",
    },
    {
      now: "2026-10-14T01:06:00Z",
      currentDate: "2026-10-13",
      frequency: "MONTHLY",
    },
    {
      now: "2026-10-13T21:06:00Z",
      currentDate: "2026-10-14",
      frequency: "YEARLY",
    },
    {
      now: "2026-10-14T01:06:00Z",
      currentDate: "2026-10-13",
      frequency: "YEARLY",
    },
  ])(
    "anchors an undated $frequency rule to local $currentDate rather than its UTC creation day",
    (context) => {
      const task = model.create(
        { title: "Read book", recurrence: `FREQ=${context.frequency}` },
        { id: "local-month", ...context },
      );
      expect(task.scheduled).toBe(context.currentDate);
      expect(task.createdAt).toBe(context.now);
      expect(task.recurrence).toBe(`FREQ=${context.frequency}`);
    },
  );

  it("persists today for an undated recurrence with a later deadline", () => {
    const task = model.create(
      {
        title: "Wednesday review",
        due: "2026-10-23",
        recurrence: "DTSTART:20261014;FREQ=WEEKLY;BYDAY=WE",
      },
      {
        id: "wednesday",
        now: "2026-10-13T16:00:00Z",
        currentDate: "2026-10-14",
      },
    );
    expect(task.scheduled).toBe("2026-10-14");
    expect(task.due).toBe("2026-10-23");
  });

  it.each(["explicit", "default"])(
    "derives a completion date for %s completed creation",
    (selection) => {
      const completedModel =
        selection === "default"
          ? new TaskNotesTaskModel({
              ...model.config,
              defaults: { ...model.config.defaults, status: "done" },
            })
          : model;
      const task = completedModel.create(
        {
          title: "Already done",
          ...(selection === "explicit" ? { status: "done" } : {}),
        },
        {
          id: "completed-create",
          now: "2026-10-02T12:00:00Z",
          currentDate: "2026-10-01",
        },
      );
      expect(task).toMatchObject({
        completed: true,
        completedDate: "2026-10-01",
      });
      expect(completedModel.read(task).completedDate).toBe("2026-10-01");
      const inheritedDate = completedModel.create(
        { title: "Done", status: "done" },
        { id: "now", now: "2026-10-02T12:00:00Z" },
      );
      expect(inheritedDate.completedDate).toBe("2026-10-02");
    },
  );

  it("does not assign a series completion date to completed recurring creation", () => {
    const task = model.create(
      { title: "Series", status: "done", recurrence: "FREQ=DAILY" },
      { id: "series", now: "2026-10-02T12:00:00Z" },
    );
    expect(task.completedDate).toBeUndefined();
    expect(task.frontmatter).not.toHaveProperty(
      model.config.fieldMapping.completedDate,
    );
  });

  it.each(["reminders", "alerts"])(
    "retains an empty reminder array in the mapped %s field after removal",
    (field) => {
      const mappedModel = new TaskNotesTaskModel({
        fieldMapping: { ...model.config.fieldMapping, reminders: field },
      });
      const original = mappedModel.create(
        {
          title: "Clear reminders",
          body: "Keep my notes",
          reminders: [
            {
              id: "fixed",
              type: "absolute",
              absoluteTime: "2099-01-01T00:00:00Z",
            },
          ],
        },
        { id: "clear-reminders", now: "2026-09-20T00:00:00Z" },
      );
      const cleared = mappedModel.update(original, { reminders: [] });
      expect(cleared.reminders).toEqual([]);
      expect(cleared.frontmatter[field]).toEqual([]);
      expect(cleared.body).toBe("Keep my notes");
      const reloaded = mappedModel.read(cleared);
      expect(reloaded.reminders).toEqual([]);
      expect(
        mappedModel.update(reloaded, { title: "Still clear" }).frontmatter[
          field
        ],
      ).toEqual([]);
      if (field !== "reminders")
        expect(cleared.frontmatter).not.toHaveProperty("reminders");
    },
  );

  it("does not invent membership properties when creating a task", () => {
    const created = model.create(
      { title: "Buy milk" },
      { id: "implicit", now: "2026-09-14T00:00:00.000Z" },
    );
    expect(created.frontmatter).not.toHaveProperty("type");
    expect(created.frontmatter).not.toHaveProperty("types");
    expect(created.frontmatter).not.toHaveProperty("mdbase_type");
    expect(created.frontmatter.tags).toContain("task");
  });

  it.each(
    ["article-journal", "book", ["book", "article-journal"], null].map(
      (type) => ({ type }),
    ),
  )("preserves ordinary type metadata on edit: $type", ({ type }) => {
    const task = model.read({
      path: "tasks/paper.md",
      body: "Keep this body",
      frontmatter: {
        title: "Read paper",
        type,
        mdbase_type: "custom-task",
        types: ["literature"],
        tags: ["task"],
        id: "paper",
        dateCreated: "2026-09-14T00:00:00.000Z",
        dateModified: "2026-09-14T00:00:00.000Z",
        status: "todo",
        priority: "later",
      },
    });
    const updated = model.update(task, { title: "Read revised paper" });
    expect(updated.frontmatter.type).toEqual(type);
    expect(updated.frontmatter.mdbase_type).toBe("custom-task");
    expect(updated.frontmatter.types).toEqual(["literature"]);
    expect(updated.body).toBe("Keep this body");
  });

  it("preserves configured intermediate statuses during ordinary edits", () => {
    const task = model.read({
      path: "tasks/custom.md",
      body: "Notes",
      frontmatter: {
        type: "task",
        id: "custom",
        title: "Original",
        status: "doing",
        priority: "now",
        dateCreated: "2026-07-22T00:00:00.000Z",
        dateModified: "2026-07-22T00:00:00.000Z",
      },
    });

    const updated = model.update(task, {
      title: "Edited",
      status: task.status,
    });

    expect(updated.status).toBe("doing");
    expect(updated.frontmatter.status).toBe("doing");
  });

  it("removes the completion date when a completed task is reopened", () => {
    const created = model.create(
      { title: "Reopen me", status: "todo" },
      { id: "reopen", now: "2026-08-10T01:00:00.000Z" },
    );
    const completed = model.update(
      created,
      { status: "done" },
      {
        now: "2026-08-10T01:01:00.000Z",
        currentDate: "2026-08-10",
      },
    );
    const reopened = model.update(
      completed,
      { status: "todo" },
      {
        now: "2026-08-10T01:02:00.000Z",
        currentDate: "2026-08-10",
      },
    );

    expect(completed.completedDate).toBe("2026-08-10");
    expect(completed.frontmatter.completedDate).toBe("2026-08-10");
    expect(reopened.completedDate).toBeUndefined();
    expect(reopened.frontmatter).not.toHaveProperty("completedDate");
  });

  it("applies custom defaults and removes cleared custom properties", () => {
    const created = model.create(
      { title: "Configured", customProperties: { client: "Acme" } },
      { id: "configured", now: "2026-07-22T00:00:00.000Z" },
    );
    expect(created.customProperties).toEqual({ energy: 2, client: "Acme" });
    expect(created.frontmatter).toMatchObject({ energy: 2, client: "Acme" });

    const updated = model.update(created, {
      customProperties: { energy: 0 },
    });
    expect(updated.customProperties).toEqual({ energy: 0 });
    expect(updated.frontmatter.energy).toBe(0);
    expect(updated.frontmatter).not.toHaveProperty("client");
  });

  it("enforces required fields and protects read-only custom values", () => {
    const schemaModel = new TaskNotesTaskModel({
      ...model.configuration(),
      userFields: [
        {
          id: "owner",
          key: "owner",
          displayName: "Owner",
          type: "text",
          required: true,
        },
        {
          id: "external",
          key: "external",
          displayName: "External ID",
          type: "text",
          readOnly: true,
          defaultValue: "generated",
        },
      ],
    });
    expect(() =>
      schemaModel.create({ title: "Missing owner" }, { id: "missing" }),
    ).toThrow(/required_custom_field: Owner/);

    const created = schemaModel.create(
      {
        title: "Protected",
        customProperties: { owner: "Alex", external: "spoofed" },
      },
      { id: "protected" },
    );
    expect(created.customProperties).toEqual({
      owner: "Alex",
      external: "generated",
    });
    const updated = schemaModel.update(created, {
      customProperties: { owner: "Sam", external: "changed" },
    });
    expect(updated.customProperties).toEqual({
      owner: "Sam",
      external: "generated",
    });
  });

  it("creates canonical paths from the type path pattern", () => {
    const patterned = new TaskNotesTaskModel(model.configuration(), {
      pathPattern: "work/{status}/{id}",
    });
    expect(
      patterned.create({ title: "Patterned" }, { id: "patterned" }).path,
    ).toBe("work/todo/patterned.md");

    const missing = new TaskNotesTaskModel(model.configuration(), {
      pathPattern: "work/{owner}/{id}.md",
    });
    expect(() =>
      missing.create({ title: "Missing path field" }, { id: "missing" }),
    ).toThrow(/path_required/);

    const generated = new TaskNotesTaskModel(model.configuration(), {
      pathPattern: "tasks/{{zettel}}",
    });
    expect(
      generated.create(
        { title: "Generated filename" },
        { id: "generated", now: new Date("2026-07-26T12:34:56").toISOString() },
      ).path,
    ).toBe("tasks/20260726123456.md");

    const uuid = new TaskNotesTaskModel(model.configuration(), {
      pathPattern: "tasks/{{uuid}}",
    });
    expect(
      uuid.create({ title: "UUID filename" }, { id: "stable-id" }).path,
    ).toBe("tasks/stable-id.md");

    const unsafe = new TaskNotesTaskModel(
      {
        ...model.configuration(),
        userFields: [
          {
            id: "owner",
            key: "owner",
            displayName: "Owner",
            type: "text",
          },
        ],
      },
      { pathPattern: "work/{owner}/{id}.md" },
    );
    expect(() =>
      unsafe.create(
        { title: "Unsafe", customProperties: { owner: ".." } },
        { id: "unsafe" },
      ),
    ).toThrow(/path_invalid/);
  });

  it("rejects custom enum and date-time values outside the schema", () => {
    const schemaModel = new TaskNotesTaskModel({
      ...model.configuration(),
      userFields: [
        {
          id: "owner",
          key: "owner",
          displayName: "Owner",
          type: "text",
          inputKind: "enum",
          options: [{ value: "Alex" }, { value: "Sam" }],
        },
        {
          id: "reviewedAt",
          key: "reviewedAt",
          displayName: "Reviewed At",
          type: "text",
          inputKind: "datetime",
        },
      ],
    });
    expect(() =>
      schemaModel.create(
        { title: "Invalid enum", customProperties: { owner: "Other" } },
        { id: "enum" },
      ),
    ).toThrow(/allowed value/);
    expect(() =>
      schemaModel.create(
        {
          title: "Invalid datetime",
          customProperties: { reviewedAt: "2026-07-22T10:00" },
        },
        { id: "datetime" },
      ),
    ).toThrow(/RFC 3339/);
  });

  it("round-trips structured dependencies through the task contract", () => {
    const created = model.create(
      {
        title: "Dependent task",
        blockedBy: [
          {
            uid: " [[tasks/Blocker]] ",
            reltype: "STARTTOSTART",
            gap: " P2D ",
          },
          {
            uid: "[[tasks/Blocker]]",
            reltype: "FINISHTOSTART",
          },
        ],
      },
      { id: "dependent", now: "2026-07-22T00:00:00.000Z" },
    );

    expect(created.blockedBy).toEqual([
      {
        uid: "tasks/Blocker",
        reltype: "STARTTOSTART",
        gap: "P2D",
      },
    ]);
    expect(created.frontmatter.blockedBy).toEqual([
      {
        uid: "[[tasks/Blocker]]",
        reltype: "STARTTOSTART",
        gap: "P2D",
      },
    ]);

    const updated = model.update(created, {
      blockedBy: [
        {
          uid: "[Blocker](/tasks/Blocker.md)",
          reltype: "FINISHTOFINISH",
        },
      ],
    });
    expect(updated.frontmatter.blockedBy).toEqual([
      {
        uid: "[[/tasks/Blocker.md]]",
        reltype: "FINISHTOFINISH",
      },
    ]);
    expect(
      model.read({
        path: updated.path,
        body: updated.body,
        frontmatter: updated.frontmatter,
      }).blockedBy,
    ).toEqual(updated.blockedBy);
  });

  it("completes and skips individual recurring occurrences", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-05T00:00:00.000Z"));
    try {
      const created = model.create(
        {
          title: "Standup",
          scheduled: "2026-08-05T09:00",
          recurrence: "FREQ=DAILY;INTERVAL=1",
        },
        { id: "standup", now: "2026-08-01T00:00:00.000Z" },
      );
      const completed = model.toggle(created, {
        now: "2026-08-05T10:00:00.000Z",
        currentDate: "2026-08-05",
      });
      expect(completed.completeInstances).toEqual(["2026-08-05"]);
      expect(completed.scheduled).toBe("2026-08-06T09:00");

      const skipped = model.skip(completed, {
        now: "2026-08-06T10:00:00.000Z",
        currentDate: "2026-08-06",
      });
      expect(skipped.completeInstances).toEqual(["2026-08-05"]);
      expect(skipped.skippedInstances).toEqual(["2026-08-06"]);
      expect(skipped.scheduled).toBe("2026-08-07T09:00");
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    {
      name: "completion anchor",
      frontmatter: {
        recurrence: "DTSTART:20261209;FREQ=DAILY",
        recurrence_anchor: "completion",
        scheduled: "2026-12-09T09:00",
        due: "2026-12-12T17:00",
      },
      nextScheduled: "2026-12-10T09:00",
      nextDue: "2026-12-13T17:00",
    },
    {
      name: "moved scheduled occurrence",
      frontmatter: {
        recurrence: "DTSTART:20261209;FREQ=WEEKLY",
        recurrence_anchor: "scheduled",
        recurrence_original_date: "2026-12-09",
        scheduled: "2026-12-10T09:00",
        due: "2026-12-11T17:00",
      },
      nextScheduled: "2026-12-16T09:00",
      nextDue: "2026-12-17T17:00",
    },
    {
      name: "moved Google Calendar occurrence",
      frontmatter: {
        recurrence: "DTSTART:20261209;FREQ=WEEKLY",
        recurrence_anchor: "scheduled",
        googleCalendarExceptionOriginalScheduled: "2026-12-09",
        scheduled: "2026-12-10T09:00",
        due: "2026-12-11T17:00",
      },
      nextScheduled: "2026-12-16T09:00",
      nextDue: "2026-12-17T17:00",
      skippedDay: "2026-12-10",
      replacedDay: "2026-12-09",
    },
  ])(
    "matches the plugin skip for a $name",
    ({ frontmatter, nextScheduled, nextDue, skippedDay, replacedDay }) => {
      const current = model.read({
        path: "tasks/Recurring.md",
        body: "",
        frontmatter: { title: "Recurring", status: "todo", ...frontmatter },
      });
      const skipped = model.skip(current, { now: "2026-12-09T12:00:00Z" });
      expect(skipped.frontmatter).toMatchObject({
        recurrence: frontmatter.recurrence,
        recurrence_anchor: frontmatter.recurrence_anchor,
        scheduled: nextScheduled,
        due: nextDue,
        skipped_instances: [skippedDay ?? "2026-12-09"],
        complete_instances: [],
        ...(replacedDay
          ? { googleCalendarMovedOriginalDates: [replacedDay] }
          : {}),
      });
      expect(skipped.frontmatter).not.toHaveProperty(
        "recurrence_original_date",
      );
      expect(skipped.frontmatter).not.toHaveProperty(
        "googleCalendarExceptionOriginalScheduled",
      );
    },
  );

  it("manages canonical time sessions without losing unknown frontmatter", () => {
    const task = model.read({
      path: "tasks/timed.md",
      body: "Notes",
      frontmatter: {
        type: "task",
        id: "timed",
        title: "Timed task",
        status: "todo",
        priority: "later",
        dateCreated: "2026-07-22T00:00:00Z",
        dateModified: "2026-07-22T00:00:00Z",
        external_owner: "kept",
        time_entries: [
          {
            startTime: "2026-07-22T08:00:00Z",
            endTime: "2026-07-22T08:30:00Z",
            duration: 30,
          },
        ],
      },
    });

    const started = model.startTimeTracking(task, {
      now: "2026-07-22T19:00:00+10:00",
      description: "Review",
    });
    expect(started.timeEntries).toEqual([
      {
        startTime: "2026-07-22T08:00:00Z",
        endTime: "2026-07-22T08:30:00Z",
      },
      { startTime: "2026-07-22T09:00:00Z", description: "Review" },
    ]);
    expect(started.frontmatter.external_owner).toBe("kept");
    expect(started.frontmatter.timeEntries).toEqual(started.timeEntries);
    expect(() => model.startTimeTracking(started)).toThrow(
      /time_tracking_already_active/,
    );

    const stopped = model.stopTimeTracking(started, {
      now: "2026-07-22T09:45:00.987Z",
    });
    expect(stopped.timeEntries[1]).toEqual({
      startTime: "2026-07-22T09:00:00Z",
      endTime: "2026-07-22T09:45:00Z",
      description: "Review",
    });
    expect(() => model.stopTimeTracking(stopped)).toThrow(
      /no_active_time_entry/,
    );
  });

  it("validates, replaces, and deterministically removes time sessions", () => {
    const task = model.create(
      { title: "Sessions" },
      { id: "sessions", now: "2026-07-22T00:00:00Z" },
    );
    const replaced = model.replaceTimeEntries(task, [
      {
        startTime: "2026-07-22T09:00:00+10:00",
        endTime: "2026-07-22T10:00:00+10:00",
        description: "First",
      },
      { startTime: "2026-07-22T11:00:00+10:00" },
    ]);
    expect(replaced.timeEntries).toEqual([
      {
        startTime: "2026-07-21T23:00:00Z",
        endTime: "2026-07-22T00:00:00Z",
        description: "First",
      },
      { startTime: "2026-07-22T01:00:00Z" },
    ]);
    expect(model.removeTimeEntry(replaced, 0).timeEntries).toEqual([
      { startTime: "2026-07-22T01:00:00Z" },
    ]);
    expect(() => model.removeTimeEntry(replaced, 9)).toThrow(/Invalid/);
    expect(() =>
      model.replaceTimeEntries(task, [
        { startTime: "2026-07-22T09:00:00Z" },
        { startTime: "2026-07-22T10:00:00Z" },
      ]),
    ).toThrow(/multiple_active_time_entries/);
    expect(() =>
      model.replaceTimeEntries(task, [
        {
          startTime: "2026-07-22T10:00:00Z",
          endTime: "2026-07-22T09:00:00Z",
        },
      ]),
    ).toThrow(/cannot end before/);
    expect(() =>
      model.replaceTimeEntries(task, [{ startTime: "2026-07-22T10:00:00" }]),
    ).toThrow(/explicit timezone/);
  });

  it("auto-stops only on completion transitions when configured", () => {
    const autoStop = new TaskNotesTaskModel({
      ...model.configuration(),
      timeTracking: {
        ...model.configuration().timeTracking,
        autoStopOnComplete: true,
      },
    });
    const task = autoStop.startTimeTracking(
      autoStop.create(
        { title: "Finish me" },
        { id: "finish-me", now: "2026-07-22T08:00:00Z" },
      ),
      { now: "2026-07-22T09:00:00Z" },
    );
    const completed = autoStop.update(
      task,
      { status: "done" },
      { now: "2026-07-22T10:00:00Z" },
    );
    expect(completed.timeEntries[0].endTime).toBe("2026-07-22T10:00:00Z");

    const alreadyComplete = autoStop.startTimeTracking(completed, {
      now: "2026-07-22T11:00:00Z",
    });
    const edited = autoStop.update(
      alreadyComplete,
      { title: "Still complete" },
      { now: "2026-07-22T12:00:00Z" },
    );
    expect(edited.timeEntries[1].endTime).toBeUndefined();
  });

  it("archives through the configured tag and plans reversible file moves", () => {
    const archivable = new TaskNotesTaskModel({
      ...model.configuration(),
      archive: { moveOnArchive: true, folder: "TaskNotes/Archive" },
    });
    const task = archivable.read({
      path: "tasks/archive-me.md",
      body: "Kept body",
      frontmatter: {
        type: "task",
        id: "archive-me",
        title: "Archive me",
        status: "doing",
        priority: "later",
        dateCreated: "2026-07-22T00:00:00Z",
        dateModified: "2026-07-22T00:00:00Z",
        external_owner: "kept",
        tags: ["task", "history"],
      },
    });

    const archived = archivable.update(
      task,
      { archived: true },
      { now: "2026-07-22T01:00:00Z" },
    );
    expect(archived.archived).toBe(true);
    expect(archived.frontmatter.tags).toEqual(["task", "history", "archived"]);
    expect(archived.frontmatter.external_owner).toBe("kept");
    expect(archivable.archiveDestination(archived, true)).toBe(
      "TaskNotes/Archive/archive-me.md",
    );

    const moved = { ...archived, path: "TaskNotes/Archive/archive-me.md" };
    const restored = archivable.update(
      moved,
      { archived: false },
      { now: "2026-07-22T02:00:00Z" },
    );
    expect(restored.archived).toBe(false);
    expect(restored.frontmatter.tags).toEqual(["task", "history"]);
    expect(archivable.archiveDestination(restored, false)).toBe(
      "tasks/archive-me.md",
    );
  });

  it("materializes an occurrence idempotently and reconciles child state", async () => {
    const parent = model.read({
      path: "tasks/series.md",
      body: "Parent checklist",
      frontmatter: {
        type: "task",
        id: "series",
        title: "Daily review",
        status: "todo",
        priority: "later",
        scheduled: "2026-08-05",
        recurrence: "FREQ=DAILY;INTERVAL=1;DTSTART=20260805",
        occurrence_materialization: "on_completion",
        occurrence_next_trigger: "completion_or_skip",
        dateCreated: "2026-08-01T00:00:00Z",
        dateModified: "2026-08-01T00:00:00Z",
      },
    });
    const materialized = await model.materializeOccurrence(
      parent,
      "2026-08-05",
      [],
      { id: "occurrence", now: "2026-08-05T08:00:00Z" },
    );
    expect(materialized).toMatchObject({ created: true, warnings: [] });
    expect(materialized.task).toMatchObject({
      id: "occurrence",
      recurrenceParent: "[[tasks/series]]",
      occurrenceDate: "2026-08-05",
      scheduled: "2026-08-05",
      recurrence: undefined,
      body: "Parent checklist",
    });
    expect(materialized.task.frontmatter).toMatchObject({
      recurrence_parent: "[[tasks/series]]",
      occurrence_date: "2026-08-05",
    });

    const duplicate = await model.materializeOccurrence(
      parent,
      "2026-08-05",
      [materialized.task],
      { id: "ignored", now: "2026-08-05T08:01:00Z" },
    );
    expect(duplicate).toMatchObject({
      created: false,
      task: { id: "occurrence" },
    });
    expect(() =>
      model.update(
        materialized.task,
        { status: "done" },
        { now: "2026-08-05T08:30:00Z" },
      ),
    ).toThrow(/materialized_occurrence_transition_required/);
    expect(
      model.update(
        materialized.task,
        { status: "doing" },
        { now: "2026-08-05T08:30:00Z" },
      ).status,
    ).toBe("doing");

    const completed = model.transitionMaterializedOccurrence(
      materialized.task,
      parent,
      "toggle",
      { now: "2026-08-05T09:00:00Z" },
    );
    expect(completed.occurrence).toMatchObject({
      completed: true,
      status: "done",
    });
    expect(completed.parent.completeInstances).toContain("2026-08-05");
    expect(completed.materializeNextDate).toBe("2026-08-06");

    const reopened = model.transitionMaterializedOccurrence(
      completed.occurrence,
      completed.parent,
      "toggle",
      { now: "2026-08-05T09:30:00Z" },
    );
    expect(reopened.occurrence.completed).toBe(false);
    expect(reopened.occurrence.completedDate).toBeUndefined();
    expect(reopened.occurrence.frontmatter).not.toHaveProperty("completedDate");
    expect(model.read(reopened.occurrence).completedDate).toBeUndefined();
    expect(reopened.parent.completeInstances).toEqual([]);

    const skipped = model.transitionMaterializedOccurrence(
      materialized.task,
      parent,
      "skip",
      { now: "2026-08-05T09:00:00Z" },
    );
    expect(skipped.occurrence).toMatchObject({
      skipped: true,
      status: "cancelled",
    });
    expect(skipped.parent.skippedInstances).toContain("2026-08-05");
    expect(skipped.materializeNextDate).toBe("2026-08-06");
    const unskipped = model.transitionMaterializedOccurrence(
      skipped.occurrence,
      skipped.parent,
      "skip",
      { now: "2026-08-05T10:00:00Z" },
    );
    expect(unskipped.occurrence.skipped).toBe(false);
    expect(unskipped.parent.skippedInstances).toEqual([]);
    expect(model.read(unskipped.parent).skippedInstances).toEqual([]);
  });

  it("applies occurrence templates while retaining canonical identity", async () => {
    const parent = model.read({
      path: "tasks/template-series.md",
      body: "Parent body",
      frontmatter: {
        type: "task",
        id: "template-series",
        title: "Weekly planning",
        status: "todo",
        priority: "later",
        scheduled: "2026-08-05",
        recurrence: "FREQ=DAILY;INTERVAL=1;DTSTART=20260805",
        occurrence_template: "Templates/Occurrence.md",
        dateCreated: "2026-08-01T00:00:00Z",
        dateModified: "2026-08-01T00:00:00Z",
      },
    });
    const result = await model.materializeOccurrence(
      parent,
      "2026-08-05",
      [],
      { id: "templated-occurrence", now: "2026-08-05T08:00:00Z" },
      async () => `---
title: "{{title}} note"
scheduled: 2026-08-07
external_owner: portable
---
Occurrence body for {{title}}`,
    );
    expect(result.task).toMatchObject({
      title: "Weekly planning note",
      scheduled: "2026-08-07",
      body: "Occurrence body for Weekly planning",
      recurrenceParent: "[[tasks/template-series]]",
      occurrenceDate: "2026-08-05",
    });
    expect(result.task.frontmatter).toMatchObject({
      external_owner: "portable",
      recurrence_parent: "[[tasks/template-series]]",
      occurrence_date: "2026-08-05",
    });
  });

  it("stores floating due and scheduled and retains instants for timestamps, time entries, and reminders", () => {
    const model = new TaskNotesTaskModel({ timezone: "America/New_York" });
    const task = model.create(
      {
        title: "Call",
        due: "2026-03-08",
        scheduled: "2026-03-08T02:30",
        reminders: [
          {
            id: "call",
            type: "absolute",
            absoluteTime: "2026-03-08T07:00:00Z",
          },
        ],
      },
      { id: "call", now: "2026-03-07T18:00:00Z" },
    );
    expect(task.frontmatter).toMatchObject({
      due: "2026-03-08",
      scheduled: "2026-03-08T02:30",
      dateCreated: "2026-03-07T18:00:00Z",
      dateModified: "2026-03-07T18:00:00Z",
      reminders: [{ absoluteTime: "2026-03-08T07:00:00Z" }],
    });
    const updated = model.update(
      task,
      {
        due: "2026-03-08T07:12:30Z",
        timeEntries: [
          {
            startTime: "2026-03-08T07:00:00Z",
            endTime: "2026-03-08T07:15:00Z",
          },
        ],
      },
      { now: "2026-03-08T08:00:00Z" },
    );
    expect(updated.frontmatter).toMatchObject({
      due: "2026-03-08T03:12:30",
      scheduled: "2026-03-08T02:30",
      dateCreated: "2026-03-07T18:00:00Z",
      dateModified: "2026-03-08T08:00:00Z",
      timeEntries: [
        { startTime: "2026-03-08T07:00:00Z", endTime: "2026-03-08T07:15:00Z" },
      ],
    });
  });

  it("resolves old floating timestamps on read without changing legacy task dates", () => {
    const model = new TaskNotesTaskModel({ timezone: "America/New_York" });
    const frontmatter = {
      title: "Legacy",
      status: "open",
      dateCreated: "2026-03-08T02:30",
      dateModified: "2026-11-01T01:30:00",
      scheduled: "2026-11-01T01:30:00-05:00",
      due: "2026-11-01T01:30:00",
    };
    const task = model.read({ path: "tasks/legacy.md", frontmatter, body: "" });
    expect(task).toMatchObject({
      createdAt: "2026-03-08T07:30:00.000Z",
      updatedAt: "2026-11-01T05:30:00.000Z",
      scheduled: frontmatter.scheduled,
      due: frontmatter.due,
      frontmatter,
    });
    expect(
      model.update(task, { title: "Edited" }, { now: "2026-11-02T00:00:00Z" })
        .frontmatter,
    ).toMatchObject({
      dateCreated: frontmatter.dateCreated,
      dateModified: "2026-11-02T00:00:00Z",
      scheduled: frontmatter.scheduled,
    });
  });

  it("advances a recurring wall time across DST without changing its hour", () => {
    const model = new TaskNotesTaskModel({ timezone: "America/New_York" });
    const task = model.create(
      {
        title: "Standup",
        scheduled: "2026-03-07T09:00",
        due: "2026-03-07T10:00",
        recurrence: "DTSTART:20260307T090000Z;FREQ=DAILY",
      },
      { id: "standup", now: "2026-03-07T13:00:00Z" },
    );
    const advanced = model.toggle(task, {
      currentDate: "2026-03-07",
      now: "2026-03-07T14:00:00Z",
    });
    expect(advanced.frontmatter).toMatchObject({
      scheduled: "2026-03-08T09:00",
      due: "2026-03-08T10:00",
      dateModified: "2026-03-07T14:00:00Z",
    });
  });

  it("stores timed calendar moves as collection wall times", () => {
    const model = new TaskNotesTaskModel({ timezone: "Australia/Melbourne" });
    const task = model.create(
      { title: "Call", scheduled: "2026-10-29T00:30:00Z" },
      { id: "call", now: "2026-10-27T00:00:00Z" },
    );
    const timezone = "Australia/Melbourne";
    const [entry] = buildCalendarEntries({
      tasks: [model.calendarTaskInfo(task)],
      range: { start: "2026-10-26", end: "2026-11-02" },
      timezone,
      now: "2026-10-27T00:00:00Z",
    });
    const moved = model.editCalendar(task, {
      entry,
      change: { kind: "drop", start: "2026-10-30T11:30", allDay: false },
      timezone,
      now: "2026-10-27T01:00:00Z",
    });
    expect(moved.frontmatter.scheduled).toBe("2026-10-30T11:30");
  });

  it("keeps an evening task's day when it starts repeating west of UTC", () => {
    vi.stubEnv("TZ", "America/New_York");
    // Recurrence planning also reads today's date from the system clock.
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-27T03:30:00Z"));
    try {
      // Thursday 29 October, 8:41 PM in New York.
      const model = new TaskNotesTaskModel({ timezone: "America/New_York" });
      const task = model.create(
        { title: "Evening", scheduled: "2026-10-30T00:41:00Z" },
        { id: "evening", now: "2026-10-27T03:30:00Z" },
      );
      const repeating = model.update(
        task,
        { recurrence: "DTSTART:20261029T204100Z;FREQ=DAILY;INTERVAL=1" },
        { now: "2026-10-27T03:30:00Z", currentDate: "2026-10-26" },
      );
      expect(repeating.frontmatter.scheduled).toBe("2026-10-29T20:41:00");
    } finally {
      vi.useRealTimers();
      vi.unstubAllEnvs();
    }
  });

  it("stores a moved occurrence of a timed series as a wall time", async () => {
    const model = new TaskNotesTaskModel({ timezone: "America/New_York" });
    const series = model.create(
      {
        title: "Standup",
        scheduled: "2026-10-28T09:40:00Z",
        recurrence: "FREQ=DAILY",
      },
      { id: "standup", now: "2026-10-27T00:00:00Z" },
    );
    const timezone = "America/New_York";
    const entry = buildCalendarEntries({
      tasks: [model.calendarTaskInfo(series)],
      range: { start: "2026-10-26", end: "2026-11-02" },
      timezone,
      now: "2026-10-27T00:00:00Z",
    }).find((candidate) => candidate.start.startsWith("2026-10-30"))!;
    const choice = calendarOccurrenceChoice(
      series,
      {
        entry,
        change: { kind: "drop", start: "2026-11-03T10:44", allDay: false },
        timezone,
      },
      model.config,
    )!;
    const result = await model.materializeOccurrence(
      series,
      choice.occurrence.occurrenceDate,
      [],
      { id: "moved", overrides: choice.occurrence.overrides },
    );
    expect(result.task.frontmatter.scheduled).toBe("2026-11-03T10:44");
  });
});

function status(
  value: string,
  label: string,
  order: number,
  isCompleted = false,
  isSkipped = false,
) {
  return {
    id: value,
    value,
    label,
    color: "#808080",
    isCompleted,
    isSkipped,
    order,
    autoArchive: false,
    autoArchiveDelay: 5,
  };
}

function priority(value: string, label: string, weight: number) {
  return { id: value, value, label, color: "#808080", weight };
}
