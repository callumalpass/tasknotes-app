import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { DEFAULT_MODEL_CONFIG } from "@tasknotes/model";
import {
  parseFrontmatter,
  serializeMarkdownDocument,
} from "@tasknotes/model/frontmatter";
import { MemoryReplica } from "@mdbase-dev/sdk/testing";

import { attachTaskNotes, seedRecord } from "../test/next-task-fixture";
import { resolveTaskTypeDefinition } from "./tasknotes-collection";

import rehearsalType from "../../tests/fixtures/mdbase-upgrades/v5-rehearsal/task.md?raw";
import historicalPack from "../../vendor/mdbase-contracts/tasknotes.task-0.3.0-rc.20.json";
import customType from "../../tests/fixtures/mdbase-upgrades/app-custom/task.md?raw";
import customRecord from "../../tests/fixtures/mdbase-upgrades/app-custom/record.json";
import userfieldsType from "../../tests/fixtures/mdbase-upgrades/matrix-userfields/task.md?raw";

function definition(document: string): Record<string, unknown> {
  return parse(document.split("---")[1]);
}

describe("real migrated TaskNotes type bootstrap", () => {
  it("reads 765 filename-titled v5 plugin tasks after setup without a settings record", async () => {
    const replica = new MemoryReplica({});
    const fixture = await attachTaskNotes(replica);
    try {
      replica.seedResource("_types/task.md", rehearsalType);
      const contract = historicalPack.provides.find(
        ({ id }) => id === "tasknotes.task",
      )!;
      Object.assign(fixture.catalog.contracts[0]!, contract);
      fixture.catalog.types[0]!.implements[0]!.version = contract.version;
      const expected = Array.from({ length: 765 }, (_, index) => {
        const title = `Rehearsal ${index}`;
        const path = `Tasks/${title}.md`;
        const status = `legacy-${index % 12}`;
        const completed = index % 12 === 11;
        const priority = ["legacy-normal", "legacy-high"][index % 2]!;
        const due = index < 6 ? "2025-10-06T22:32" : "2025-10-07";
        seedRecord(replica, {
          path,
          types: ["task"],
          frontmatter: {
            tags: ["task"],
            status,
            priority,
            date_due: due,
            date_scheduled: "2025-10-01",
            date_created: "2025-09-30T19:20:00Z",
            ...(completed ? { date_completed: "2025-10-08" } : {}),
          },
        });
        return [
          path,
          {
            title,
            status,
            priority,
            due,
            completed,
            scheduled: "2025-10-01",
            ...(completed ? { completedDate: "2025-10-08" } : {}),
          },
        ] as const;
      });

      await fixture.repository.initialize({ deferTaskIndex: true });
      const rows = await fixture.repository.listSummaries({
        limit: 765,
        status: "all",
      });
      const byPath = new Map(rows.map((task) => [task.path, task]));
      expect(rows).toHaveLength(expected.length);
      for (const [path, fields] of expected) {
        expect(byPath.get(path), path).toMatchObject(fields);
      }
    } finally {
      fixture.close();
    }
  });

  it("completes a task beside a completed task when the schema still names the role", async () => {
    const modelConfig = structuredClone(DEFAULT_MODEL_CONFIG);
    modelConfig.fieldMapping = {
      ...modelConfig.fieldMapping,
      dateCreated: "created-date",
      completedDate: "completed-date",
    };
    const replica = new MemoryReplica({});
    const fixture = await attachTaskNotes(replica, undefined, { modelConfig });
    const type = await fixture.client.resources.get("_types/task.md");
    const typeDefinition = parseFrontmatter(type.text!).frontmatter as {
      schema: { value: { properties: Record<string, unknown> } };
    };
    typeDefinition.schema.value.properties.completedDate = {
      type: "string",
      format: "date",
    };
    replica.seedResource(
      "_types/task.md",
      serializeMarkdownDocument(typeDefinition as never, "Task type"),
    );
    const task = {
      tags: ["task"],
      "created-date": "2026-11-01T00:00:00Z",
      dateModified: "2026-11-01T00:00:00Z",
    };
    seedRecord(replica, {
      path: "tasks/open.md",
      types: ["task"],
      body: "",
      frontmatter: { ...task, id: "open", title: "Open", status: "open" },
    });
    seedRecord(replica, {
      path: "tasks/done.md",
      types: ["task"],
      body: "",
      frontmatter: {
        ...task,
        id: "done",
        title: "Done",
        status: "done",
        "completed-date": "2026-10-30",
      },
    });

    const saved = await fixture.repository.toggle("open", undefined, true);

    expect(saved.status).toBe("done");
    expect(saved.completedDate).toBeTruthy();
    fixture.close();
  });

  it("keeps a mapped role when the schema still names its contract field", () => {
    const { model } = resolveTaskTypeDefinition({
      name: "task",
      schema: {
        value: {
          type: "object",
          properties: {
            status: { enum: ["active", "completed"], default: "active" },
            deadline: { type: "string" },
            "created-date": { type: "string" },
            "modified-date": { type: "string" },
            "completed-date": { type: "string" },
            due: { type: "string" },
            dateCreated: { type: "string" },
            completedDate: { type: "string" },
            recurrence_anchor: { type: "string" },
            effort: { type: "number" },
          },
        },
      },
      implements: [
        {
          contract: "tasknotes.task",
          version: "0.3.0-rc.6",
          fields: {
            status: "status",
            due: "deadline",
            dateCreated: "created-date",
            dateModified: "modified-date",
            completedDate: "completed-date",
          },
          binding: {
            status: {
              values: ["active", "completed"],
              default: "active",
              completed_values: ["completed"],
            },
          },
        },
      ],
    });
    expect(model.config.userFields.map(({ key }) => key)).toEqual(["effort"]);

    const task = model.read({
      path: "tasks/a.md",
      body: "",
      frontmatter: {
        title: "A",
        status: "active",
        tags: ["task"],
        deadline: "2026-11-09",
        "created-date": "2026-11-01T00:00:00Z",
        "modified-date": "2026-11-01T00:00:00Z",
      },
    });
    expect(task.due).toBe("2026-11-09");

    const done = model.toggle(task, { currentDate: "2026-11-06" });
    expect(done.frontmatter["completed-date"]).toBe("2026-11-06");
    expect(done.frontmatter).not.toHaveProperty("completedDate");
    expect(
      model.read({ path: task.path, body: "", frontmatter: done.frontmatter })
        .completedDate,
    ).toBe("2026-11-06");
  });

  it("exposes Effort and reads its captured value without modifying the schema", () => {
    const type = definition(customType);
    const before = structuredClone(type);
    const { model } = resolveTaskTypeDefinition(type);
    const record = structuredClone(customRecord);
    const task = model.read(record);
    expect(model.config.userFields).toContainEqual({
      id: "schema:effort",
      key: "effort",
      displayName: "Effort",
      type: "number",
    });
    expect(task.customProperties.effort).toBe(0.5);
    expect(task.frontmatter.effort).toBe(0.5);
    expect(task.body).toBe(record.body);
    expect(type).toEqual(before);
    const updated = model.update(task, { customProperties: { effort: 2 } });
    expect(updated.frontmatter.effort).toBe(2);
    expect(updated.body).toBe(record.body);
  });

  it("infers all five captured migrated custom-field kinds", () => {
    const { model } = resolveTaskTypeDefinition(definition(userfieldsType));
    expect(
      model.config.userFields.map(({ key, type }) => ({ key, type })),
    ).toEqual([
      { key: "custom_text", type: "text" },
      { key: "custom_number", type: "number" },
      { key: "custom_date", type: "date" },
      { key: "custom_boolean", type: "boolean" },
      { key: "custom_list", type: "list" },
    ]);
    const values = {
      custom_text: "Client",
      custom_number: 0.5,
      custom_date: "2026-10-02",
      custom_boolean: false,
      custom_list: ["one", "two"],
    };
    const task = model.read({
      path: "tasks/migrated.md",
      body: "Preserve me",
      frontmatter: {
        tags: ["task"],
        status: "open",
        dateCreated: "2026-10-02T00:00:00Z",
        dateModified: "2026-10-02T00:00:00Z",
        ...values,
      },
    });
    expect(task.customProperties).toEqual(values);
  });
});
