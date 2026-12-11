import { readFileSync } from "node:fs";
import { parse } from "yaml";
import { buildTaskNotesMdbaseResources } from "@tasknotes/model/mdbase";
import type { PlainValue } from "@mdbase-dev/sdk";
import { expect, test, type Page } from "./local-test";
import { TaskNotesTaskModel } from "../src/domain/tasknotes-model";
import { openFixture } from "./next-fixture";
import { noteText, outlineOf } from "./scratchpad-editor";

test.afterEach(async ({ page }, testInfo) => {
  if (testInfo.status !== testInfo.expectedStatus) {
    const evidence = await page.evaluate(() => {
      const c = window.__TASKNOTES_NEXT_SMOKE_CONTROL__;
      return c
        ? {
            operations: c.operations,
            errors: c.errors,
            records: c.records().map((r) => ({
              id: r.id,
              path: r.path,
              title: r.frontmatter.title,
            })),
          }
        : null;
    });
    await testInfo.attach("synthetic-sdk-diagnostics", {
      body: JSON.stringify(evidence),
      contentType: "application/json",
    });
  }
});

function taskRecord(title: string, id: string) {
  const task = new TaskNotesTaskModel().create(
    { title },
    { id, now: "2026-07-22T00:00:00.000Z" },
  );
  return {
    path: task.path,
    frontmatter: task.frontmatter as Record<string, PlainValue>,
    body: task.body,
  };
}
async function nav(page: Page, name: string) {
  const direct = page.getByRole("button", { name, exact: true });
  if (await direct.isVisible()) await direct.click();
  else {
    await page.getByRole("button", { name: "More", exact: true }).click();
    await page.getByRole("menuitem", { name, exact: true }).click();
  }
}
async function openSettings(page: Page, section: string) {
  await nav(page, "Settings");
  await page
    .getByRole("navigation", { name: "Settings sections" })
    .getByText(section, { exact: true })
    .click();
}
async function operations(page: Page) {
  return page.evaluate(
    () => window.__TASKNOTES_NEXT_SMOKE_CONTROL__!.operations,
  );
}

// SDK protocol stand-ins port the application behaviours formerly tested via
// classic encrypted relay routes. They are not native authorization/READ proof.
test("reviews a rejected change from the collection banner", async ({
  page,
}) => {
  const title = "Rejected fixture task";
  await openFixture(page, {
    records: [taskRecord(title, "rejected-fixture")],
    slowConfirmation: true,
  });
  await page.getByRole("button", { name: `Task actions for ${title}` }).click();
  await page.getByRole("menuitem", { name: "Archive", exact: true }).click();
  await expect
    .poll(
      async () =>
        (await operations(page)).filter((operation) => operation === "update")
          .length,
    )
    .toBe(1);
  expect(
    await page.evaluate(() =>
      window.__TASKNOTES_NEXT_SMOKE_CONTROL__!.rejectPending(),
    ),
  ).toBe(1);
  const banner = page.getByTestId("collection-write-status");
  await expect(banner).toContainText("Change rejected");
  await banner.getByRole("button", { name: "Collection settings" }).click();
  const settings = page.getByRole("region", { name: "Collection" });
  await expect(settings.getByText(/plus 0 pending, plus 0 held/)).toBeVisible();
  await expect(settings.getByText(title, { exact: true })).toBeVisible();
  await expect(
    settings.getByText("A batch names one record more than once."),
  ).toBeVisible();
  await expect(
    settings.getByRole("button", { name: "Retry", exact: true }),
  ).toBeVisible();
  await settings.getByRole("button", { name: "Discard", exact: true }).click();
  await expect(banner).toBeHidden();
  expect(
    (await operations(page)).filter((operation) => operation === "update"),
  ).toHaveLength(1);
});

test("opens the original held client without relay traffic and preserves navigation across fixture owner recreation", async ({
  page,
}) => {
  const outside: string[] = [];
  page.on("request", (request) => {
    if (
      page.url() !== "about:blank" &&
      new URL(request.url()).origin !== new URL(page.url()).origin
    )
      outside.push(request.url());
  });
  await openFixture(page, {
    records: [taskRecord("Task from the held client", "held-task")],
  });
  await expect(
    page.getByText("Task from the held client", { exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("heading", { name: "TaskNotes could not open." }),
  ).toHaveCount(0);
  expect(await operations(page)).toEqual(
    expect.arrayContaining(["describe", "query", "bases-discovery"]),
  );
  expect(outside).toEqual([]);
  await nav(page, "Views");
  await expect(
    page.getByRole("heading", { name: "Views", exact: true }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Create view", exact: true }).click();
  await expect(page.getByRole("dialog", { name: "New view" })).toBeVisible();
  await page
    .getByRole("dialog", { name: "New view" })
    .getByRole("button", { name: "Close view editor" })
    .click();
  await expect(
    page.getByRole("button", { name: "Remove Search from navigation" }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Reorder", exact: true }).click();
  await page.getByRole("button", { name: "Move Search earlier" }).click();
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          Object.values(
            JSON.parse(
              localStorage.getItem("tasknotes:navigation-views:v4") ?? "{}",
            ),
          )[0],
      ),
    )
    .toEqual([
      "33333333-3333-4333-8333-000000000001#0",
      "33333333-3333-4333-8333-000000000002#0",
      "tasknotes:search",
      "tasknotes:scratchpad",
      "33333333-3333-4333-8333-000000000003#0",
      "33333333-3333-4333-8333-000000000004#0",
      "33333333-3333-4333-8333-000000000005#0",
    ]);
  await page
    .getByRole("button", { name: "Remove Search from navigation" })
    .click();
  await expect(
    page.getByRole("button", { name: "Add Search to navigation" }),
  ).toBeVisible();
  await openSettings(page, "Reminders");
  await expect(page.getByRole("heading", { name: "Reminders" })).toBeVisible();
  await expect(page.getByText("Not available", { exact: true })).toBeVisible();
  await expect(
    page.getByText(
      /this version of TaskNotes does not send reminder notifications/,
    ),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Turn on reminders", exact: true }),
  ).toHaveCount(0);
  await expect(page.getByText(/Hosted collections only/)).toHaveCount(0);
  await openSettings(page, "Collection");
  await expect(
    page.getByRole("button", { name: "Change collection", exact: true }),
  ).toBeVisible();
  // This held-client fixture has no collection picker: Change collection is a
  // no-op, not the old installation gate. Reload explicitly recreates its owner.
  await page.reload();
  await expect(
    page.getByRole("heading", { name: "Open TaskNotes", exact: true }),
  ).toBeVisible();
  await page
    .getByRole("button", { name: "Open synced fixture collection" })
    .click();
  await page.getByRole("button", { name: /^Today(?: \d+)?$/ }).click();
  await expect(
    page.getByText("Task from the held client", { exact: true }),
  ).toBeVisible();
  await nav(page, "Views");
  await expect(
    page.getByRole("button", { name: "Add Search to navigation" }),
  ).toBeVisible();
  expect(outside).toEqual([]);
});

test("reviews a held-client scratchpad selectively and collapses outline branches", async ({
  page,
}) => {
  await openFixture(page, {
    records: [
      {
        path: "scratchpads/Scratchpad.md",
        types: ["tasknotes-scratch"],
        frontmatter: {
          type: "tasknotes-scratch",
          id: "scratchpad-smoke",
          state: "active",
          dateCreated: "2026-08-06T00:00:00.000Z",
          dateModified: "2026-08-06T00:00:00.000Z",
        },
        body: "- [ ] Parent task\n  - [ ] Child task\n- [ ] Independent task\n- Context that should stay a note\n",
      },
    ],
  });
  await page.getByRole("button", { name: "Scratchpad", exact: true }).click();
  const note = outlineOf(page.locator(".scratchpad-current-document"));
  await expect(note).toContainText("Parent task");
  // The note is shown as it was written: three drafts and a plain point.
  await expect
    .poll(() => noteText(note))
    .toBe(
      "- [ ] Parent task\n  - [ ] Child task\n- [ ] Independent task\n- Context that should stay a note",
    );
  await page
    .getByRole("button", { name: "Collapse Parent task, 1 nested item" })
    .click();
  await expect(note).not.toContainText("Child task");
  await page
    .getByRole("button", { name: "Expand Parent task, 1 nested item" })
    .click();
  await note.locator(".cm-line", { hasText: "Child task" }).click();
  await expect(note).toBeFocused();
  if ((page.viewportSize()?.width ?? 1000) <= 560) {
    await expect(
      page.getByRole("button", { name: "Outdent", exact: true }),
    ).toBeVisible();
    await expect(
      page.getByRole("button", { name: "Indent", exact: true }),
    ).toBeVisible();
  }
  await page.getByRole("button", { name: "Create tasks" }).click();
  const review = page.getByRole("dialog", { name: "Create tasks" });
  await expect(review).toContainText("1 of 3 selected");
  await expect(
    review.getByRole("checkbox", { name: "Child task" }),
  ).toBeChecked();
  await expect(
    review.getByRole("checkbox", { name: "Parent task" }),
  ).not.toBeChecked();
  await expect(
    review.getByRole("checkbox", { name: "Independent task" }),
  ).not.toBeChecked();
  await review.getByRole("button", { name: "Select all", exact: true }).click();
  await expect(review).toContainText("3 of 3 selected");
  await page.getByRole("checkbox", { name: "Child task" }).uncheck();
  await expect(review).toContainText("2 of 3 selected");
  await page.getByRole("button", { name: "Select all", exact: true }).click();
  await page
    .getByRole("button", { name: "Clear selection", exact: true })
    .click();
  await page
    .getByRole("button", { name: "Select branch", exact: true })
    .click();
  await expect(review).toContainText("2 of 3 selected");
  await page.getByRole("button", { name: "Keep writing" }).click();
  await expect(review).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: "Create tasks", exact: true }),
  ).toBeFocused();
  await expect(
    page.getByRole("button", { name: "New note", exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "More scratchpad actions" }),
  ).toHaveCount(0);
});

test("acknowledges local capture before confirmation and prefetches actual record revisions before delete", async ({
  page,
}) => {
  const throttle = Number(process.env.TASKNOTES_SMOKE_CPU_THROTTLE ?? "1");
  if (throttle > 1) {
    const session = await page.context().newCDPSession(page);
    await session.send("Emulation.setCPUThrottlingRate", { rate: throttle });
  }
  const existing = taskRecord("Delete through the held client", "held-delete");
  await openFixture(page, {
    records: [existing],
    slowConfirmation: true,
    holdBodyReadPath: existing.path,
  });
  await expect(
    page.getByText("Delete through the held client", { exact: true }),
  ).toBeVisible();
  if (!(await page.getByLabel("New task title").isVisible()))
    await page.locator(".view-context-capture").click();
  const input = page.getByLabel("New task title").filter({ visible: true });
  await input.fill("Create through the held client");
  await page.getByRole("button", { name: "Add", exact: true }).click();
  await expect
    .poll(
      async () =>
        (await operations(page)).filter((op) => op === "create").length,
    )
    .toBe(1);
  // Capture is already readable from the original client, while its authority
  // confirmation remains held. The composer is free for the next task; only
  // this record is pending, and it must not be presented as authority-saved.
  const createdRow = page.locator(".task-row").filter({
    has: page.getByRole("button", {
      name: "Create through the held client",
      exact: true,
    }),
  });
  await expect(createdRow).toBeVisible();
  await expect(createdRow.getByRole("status")).toHaveCount(0);
  await expect(page.getByTestId("collection-write-status")).toBeHidden();
  await expect(page.getByTestId("collection-write-status")).toContainText(
    "Syncing…",
  );
  await expect(page.getByTestId("collection-write-status")).toHaveAttribute(
    "aria-live",
    "off",
  );
  const mobileCapture = (page.viewportSize()?.width ?? 1000) <= 560;
  if (mobileCapture) {
    // Phone capture closes after local acceptance. Reopening must offer an
    // empty, editable composer even while the original record awaits its ACK.
    await expect(input).toHaveCount(0);
    await page.getByRole("button", { name: "Add task", exact: true }).click();
  }
  await expect(input).toHaveValue("");
  await expect(input).toBeEditable();
  if (mobileCapture) await page.keyboard.press("Escape");
  await expect(
    page.getByRole("button", {
      name: "Create through the held client",
      exact: true,
    }),
  ).toBeVisible();
  expect((await operations(page)).filter((op) => op === "create")).toHaveLength(
    1,
  );
  await page.evaluate(() => window.__TASKNOTES_NEXT_SMOKE_CONTROL__!.confirm());
  await expect(createdRow.getByRole("status")).toHaveCount(0);
  await expect(page.getByTestId("collection-write-status")).toBeHidden();
  expect((await operations(page)).filter((op) => op === "create")).toHaveLength(
    1,
  );
  await expect(
    page.getByRole("button", {
      name: "Create through the held client",
      exact: true,
    }),
  ).toBeVisible();
  const nativeId = await page.evaluate((path) => {
    const c = window.__TASKNOTES_NEXT_SMOKE_CONTROL__!;
    const id = c.records().find((r) => r.path === path)!.id;
    if (c.holdRead !== id)
      throw new Error("Original body-read gate is not armed.");
    return id;
  }, existing.path);
  await page
    .getByRole("button", {
      name: "Task actions for Delete through the held client",
    })
    .click();
  await expect(
    page.getByRole("button", {
      name: "Task actions for Delete through the held client",
    }),
  ).toHaveAttribute("aria-expanded", "true");
  await expect
    .poll(() =>
      page.evaluate(
        (id) =>
          window.__TASKNOTES_NEXT_SMOKE_CONTROL__!.pendingBodyReads[id] ?? 0,
        nativeId,
      ),
    )
    .toBe(1);
  expect(
    await page.evaluate(
      (id) => window.__TASKNOTES_NEXT_SMOKE_CONTROL__!.prefetchReads[id],
      nativeId,
    ),
  ).toBe(1);
  await page.getByRole("menuitem", { name: "Delete", exact: true }).click();
  await page.evaluate((id) => {
    window.__TASKNOTES_NEXT_SMOKE_CONTROL__!.holdSummaryRead = id;
  }, nativeId);
  await page.getByRole("button", { name: "Delete task", exact: true }).click();
  // Queuing the undo command needs its original task summary, while the
  // independent full-body prefetch is still pending. Hold that summary READ
  // explicitly rather than depending on a transient disabled dialog frame.
  await expect
    .poll(() =>
      page.evaluate(
        (id) =>
          window.__TASKNOTES_NEXT_SMOKE_CONTROL__!.pendingSummaryReads[id] ?? 0,
        nativeId,
      ),
    )
    .toBe(1);
  await expect(
    page.getByRole("button", { name: "Delete task", exact: true }),
  ).toBeDisabled();
  expect((await operations(page)).filter((op) => op === "delete")).toHaveLength(
    0,
  );
  await page.evaluate(() =>
    window.__TASKNOTES_NEXT_SMOKE_CONTROL__!.releaseReads(),
  );
  await expect(page.locator(".undo-toast")).toContainText(
    "Deleted “Delete through the held client”",
  );
  await page
    .getByRole("button", {
      name: "Task actions for Create through the held client",
    })
    .click();
  await page.getByRole("menuitem", { name: "Delete", exact: true }).click();
  await page.getByRole("button", { name: "Delete task", exact: true }).click();
  await expect
    .poll(
      async () =>
        (await operations(page)).filter((op) => op === "delete").length,
      { timeout: 12000 },
    )
    .toBe(1);
  await expect(page.locator(".undo-toast")).toContainText(
    "Deleted “Create through the held client”",
  );
  await page.getByRole("button", { name: "Undo", exact: true }).click();
  await expect(
    page.getByText("Delete through the held client", { exact: true }),
  ).toHaveCount(0);
  // Exactly one original prefetch; fresh SDK GETs for CAS and row hydration
  // are separate native reads, not duplicate prefetch requests.
  expect(
    await page.evaluate(
      (id) => window.__TASKNOTES_NEXT_SMOKE_CONTROL__!.prefetchReads[id] ?? 0,
      nativeId,
    ),
  ).toBe(1);
});

function status(
  value: string,
  label: string,
  order: number,
  isCompleted = false,
) {
  return {
    id: value,
    value,
    label,
    color: "#808080",
    isCompleted,
    order,
    autoArchive: false,
    autoArchiveDelay: 5,
  };
}
function priority(value: string, label: string, weight: number) {
  return { id: value, value, label, color: "#808080", weight };
}

test("edits a contract-defined task without collapsing custom status or fields through the held client", async ({
  page,
}) => {
  const configuration = {
    statuses: [
      status("todo", "To do", 1),
      status("doing", "In flight", 2),
      status("done", "Finished", 3, true),
    ],
    priorities: [
      priority("later", "Whenever", 1),
      priority("now", "Right now", 2),
    ],
    defaults: { status: "todo", priority: "later", taskTag: "task" },
    userFields: [
      {
        id: "energy",
        key: "energy",
        displayName: "Energy level",
        type: "number" as const,
      },
      {
        id: "client",
        key: "client",
        displayName: "Client",
        type: "text" as const,
      },
      {
        id: "owner",
        key: "owner",
        displayName: "Owner",
        type: "text" as const,
      },
      {
        id: "reviewedAt",
        key: "reviewedAt",
        displayName: "Reviewed At",
        type: "text" as const,
      },
      {
        id: "externalId",
        key: "externalId",
        displayName: "External ID",
        type: "text" as const,
      },
    ],
  };
  const generated = buildTaskNotesMdbaseResources({
    profiles: ["core-lite"],
    modelConfig: configuration,
  });
  const definition = generated.type as unknown as {
    schema: {
      value: { properties: Record<string, unknown>; required?: string[] };
    };
  };
  Object.assign(definition.schema.value.properties, {
    energy: { type: "integer", title: "Energy level" },
    client: { type: "string", title: "Client" },
    owner: { type: "string", title: "Owner", enum: ["Alex", "Sam"] },
    reviewedAt: { type: "string", title: "Reviewed At", format: "date-time" },
    externalId: { type: "string", title: "External ID", readOnly: true },
  });
  definition.schema.value.required = [
    ...(definition.schema.value.required ?? []),
    "owner",
  ];
  const task = new TaskNotesTaskModel(configuration).create(
    {
      title: "Respect the collection contract",
      priority: "now",
      customProperties: {
        energy: 4,
        client: "Acme",
        owner: "Alex",
        reviewedAt: "2026-07-22T10:00:00Z",
        externalId: "server-owned",
      },
    },
    { id: "configured-task", now: "2026-07-22T00:00:00.000Z" },
  );
  task.frontmatter.status = "doing";
  await openFixture(page, {
    records: [
      {
        path: task.path,
        frontmatter: task.frontmatter as Record<string, PlainValue>,
        body: task.body,
      },
    ],
    typeDefinition: generated.type,
  });
  await page
    .getByText("Respect the collection contract", { exact: true })
    .click();
  await expect(page.getByRole("combobox", { name: "Status" })).toHaveAttribute(
    "data-value",
    "doing",
  );
  await expect(page.getByRole("combobox", { name: "Status" })).toBeVisible();
  await expect(
    page.getByRole("combobox", { name: "Priority" }),
  ).toHaveAttribute("data-value", "now");
  await expect(page.getByLabel("Energy level")).toHaveValue("4");
  await expect(page.getByLabel("Client")).toHaveValue("Acme");
  await expect(page.getByRole("combobox", { name: "Owner *" })).toHaveAttribute(
    "data-value",
    "Alex",
  );
  await expect(
    page.getByRole("button", { name: "Reviewed At date" }),
  ).toHaveAttribute("data-value", "2026-07-22");
  await expect(page.getByLabel("External ID")).toHaveAttribute("readonly", "");
  await page
    .getByLabel("Task title", { exact: true })
    .fill("Preserve the collection contract");
  await page.getByLabel("Client").fill("");
  await page.getByRole("combobox", { name: "Owner *" }).click();
  await page.getByRole("option").filter({ hasText: "Sam" }).click();
  await expect
    .poll(() =>
      page.evaluate(
        () => window.__TASKNOTES_NEXT_SMOKE_CONTROL__!.updates.length,
      ),
    )
    .toBeGreaterThan(0);
  await expect(page.getByText("Saved", { exact: true })).toBeVisible();
  const evidence = await page.evaluate(() => ({
    updates: window.__TASKNOTES_NEXT_SMOKE_CONTROL__!.updates,
    record: window.__TASKNOTES_NEXT_SMOKE_CONTROL__!.records()[0],
  }));
  const patch = Object.assign({}, ...evidence.updates.map((u) => u.patch));
  expect(patch).toMatchObject({
    title: "Preserve the collection contract",
    owner: "Sam",
  });
  // The native SDK represents removals explicitly, not classic relay null patches.
  expect(evidence.updates.flatMap((u) => u.unset)).toContain("client");
  expect(patch).not.toHaveProperty("status");
  expect(evidence.record.frontmatter.status).toBe("doing");
  expect(evidence.record.frontmatter.energy).toBe(4);
  expect(evidence.record.frontmatter).not.toHaveProperty("client");
  expect(
    evidence.updates.every((u) => u.ifRevision?.startsWith("sha256:")),
  ).toBe(true);
});

test("edits the captured migrated numeric property through the held client", async ({
  page,
}) => {
  const root = "tests/fixtures/mdbase-upgrades/app-custom/";
  const definition = parse(
    readFileSync(`${root}task.md`, "utf8").split("---")[1],
  );
  const captured = JSON.parse(readFileSync(`${root}record.json`, "utf8"));
  await openFixture(page, { records: [captured], typeDefinition: definition });
  await page
    .getByRole("button", { name: captured.frontmatter.summary, exact: true })
    .click();
  await expect(page.getByLabel("Effort", { exact: true })).toHaveValue("0.5");
  await page.getByLabel("Effort", { exact: true }).fill("2");
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          window.__TASKNOTES_NEXT_SMOKE_CONTROL__!.updates.at(-1)?.patch.effort,
      ),
    )
    .toBe(2);
  const record = await page.evaluate(
    () => window.__TASKNOTES_NEXT_SMOKE_CONTROL__!.records()[0],
  );
  expect(record.frontmatter.effort).toBe(2);
  expect(record.body).toBe(captured.body);
});

test("keeps collection availability visible across cached search and explicit retry with a held client", async ({
  page,
}) => {
  await openFixture(page, {
    records: [taskRecord("Availability test task", "availability-task")],
  });
  await expect(
    page.getByText("Availability test task", { exact: true }),
  ).toBeVisible();
  await openSettings(page, "Collection");
  await page.evaluate(() => {
    window.__TASKNOTES_NEXT_SMOKE_CONTROL__!.offline = true;
  });
  await page.getByRole("button", { name: "Refresh now", exact: true }).click();
  const notice = page.getByRole("region", { name: "Collection connection" });
  await expect(notice).toContainText("Collection unavailable");
  await nav(page, "Search");
  await page.getByRole("searchbox").fill("Availability");
  await expect(
    page.getByText("Availability test task", { exact: true }),
  ).toBeVisible();
  await expect(notice).toContainText("Showing previously loaded tasks");
  await page.evaluate(() => {
    window.__TASKNOTES_NEXT_SMOKE_CONTROL__!.offline = false;
  });
  await notice
    .getByRole("button", { name: "Retry connection", exact: true })
    .click();
  await expect(notice).toHaveCount(0);
});
