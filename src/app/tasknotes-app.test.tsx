import { act, fireEvent, render, screen, waitFor } from "../test/render";
import { deferred } from "../test/deferred";
import { StrictMode } from "react";
import { expect, it, vi } from "vitest";
import {
  createApplicationFixture,
  createTestMdbase,
  type TestMdbase,
} from "@mdbase-dev/sdk/testing";
import type { MdbaseSetupPlan } from "@mdbase-dev/sdk";
import {
  CollectionSwitcher,
  type CollectionUiOptions,
} from "@mdbase-dev/ui/collections";

const starterViews = vi.hoisted(() => vi.fn(async () => []));
vi.mock("../application/ensure-default-view-source", () => ({
  addTaskNotesStarterViews: starterViews,
}));
vi.mock("../storage/next-repository", () => ({
  NextTaskRepository: class {
    constructor(readonly records: unknown) {}
    taskConfiguration = async () => ({});
    dispose() {}
  },
}));
vi.mock("../demo/demo-app", () => {
  throw new Error("Production entry must not import the demo app");
});

import { TaskNotesApp } from "./tasknotes-app";

function testMdbase() {
  return createTestMdbase({
    collections: [{ name: "Alpha" }, { name: "Beta" }],
  });
}

const collectionId = (mdbase: TestMdbase, index: number) =>
  mdbase.getSnapshot().collections[index]!.collectionId;

/** The Connect window is open; approving in it adds and opens `id`. */
function approveAdded(mdbase: TestMdbase, id: string) {
  const before = mdbase.fixture.mdbase.getSnapshot();
  act(() =>
    mdbase.fixture.controls.publishSnapshot({
      ...before,
      status: "authorizing",
      selection: { ...before.selection, state: "approving" },
    } as never),
  );
  approvalAdds(mdbase, id, before);
}

/** The next approval, whoever starts it, adds and opens `id`. */
function approvalAdds(
  mdbase: TestMdbase,
  id: string,
  before = mdbase.fixture.mdbase.getSnapshot(),
) {
  const { controls } = mdbase.fixture;
  const collection = before.collections.find((c) => c.collectionId === id);
  controls.setHandler(
    "approve",
    () =>
      ({
        ...before,
        selectedCollectionId: id,
        selection: {
          ...before.selection,
          usable: collection,
          requested: { ...before.selection.requested, collectionId: id },
          lastApproval: { kind: "add", outcome: "added", collectionId: id },
        },
      }) as never,
  );
}

function Workspace({
  repository,
}: {
  repository: { records: { collection: string } };
}) {
  return <main>Workspace {repository.records.collection}</main>;
}

it("adds starter views to the collection an approval opened, not on opening", async () => {
  starterViews.mockClear();
  const mdbase = await testMdbase();
  const [a, b] = [collectionId(mdbase, 0), collectionId(mdbase, 1)];
  render(
    <StrictMode>
      <TaskNotesApp mdbase={mdbase} Workspace={Workspace as never} />
    </StrictMode>,
  );
  expect(await screen.findByText(`Workspace ${a}`)).toBeVisible();

  approveAdded(mdbase, b);
  expect(
    screen.getByRole("heading", { name: /^Continue in the mdbase window\b/ }),
  ).toBeVisible();
  await act(() => mdbase.addCollection());
  expect(await screen.findByText(`Workspace ${b}`)).toBeVisible();
  await waitFor(() => expect(starterViews).toHaveBeenCalledOnce());
  expect(starterViews).toHaveBeenCalledWith(
    expect.objectContaining({ records: mdbase.fixture.client(b) }),
    {},
    { onlyIfNoViews: true },
  );

  // Switching back is navigation: nothing is written.
  await act(() => mdbase.select(a));
  expect(await screen.findByText(`Workspace ${a}`)).toBeVisible();
  expect(starterViews).toHaveBeenCalledOnce();
});

function SwitcherWorkspace({
  actions,
  repository,
}: {
  actions: { collectionUi: CollectionUiOptions };
  repository: { records: { collection: string } };
}) {
  return (
    <main>
      <CollectionSwitcher
        mdbase={actions.collectionUi.mdbase}
        app={actions.collectionUi.app}
        variant="compact"
      />
      Workspace {repository.records.collection}
    </main>
  );
}

it("adds starter views when the shared switcher's Add a collection approves one", async () => {
  starterViews.mockClear();
  const mdbase = await testMdbase();
  const [a, b] = [collectionId(mdbase, 0), collectionId(mdbase, 1)];
  render(
    <StrictMode>
      <TaskNotesApp mdbase={mdbase} Workspace={SwitcherWorkspace as never} />
    </StrictMode>,
  );
  expect(await screen.findByText(`Workspace ${a}`)).toBeVisible();

  // The switcher calls the SDK itself; TaskNotes sees only the outcome.
  approvalAdds(mdbase, b);
  fireEvent.click(screen.getByRole("button", { name: "Alpha" }));
  fireEvent.click(await screen.findByText("Add a collection…"));
  expect(await screen.findByText(`Workspace ${b}`)).toBeVisible();
  await waitFor(() => expect(starterViews).toHaveBeenCalledOnce());
  expect(starterViews).toHaveBeenCalledWith(
    expect.objectContaining({ records: mdbase.fixture.client(b) }),
    {},
    { onlyIfNoViews: true },
  );
  expect(
    mdbase.fixture.controls.observedActions().map((call) => call.action),
  ).toContain("approve");
});

it.each(["choosing", "ready"] as const)(
  "offers one unified Add from the %s surface without a Private shortcut",
  async (phase) => {
    const mdbase = await createTestMdbase({
      phase,
      collections: [{ name: "Alpha" }, { name: "Beta" }],
    });
    const addCollection = vi.fn(
      (options: Parameters<TestMdbase["addCollection"]>[0]) =>
        mdbase.addCollection(options),
    );
    render(
      <TaskNotesApp
        mdbase={{ ...mdbase, addCollection }}
        Workspace={SwitcherWorkspace as never}
      />,
    );
    if (phase === "ready") {
      fireEvent.click(await screen.findByRole("button", { name: "Alpha" }));
    }
    // jsdom's native-popover stub leaves the dialog role-hidden; query its
    // actual mounted content, as the existing switcher approval test does.
    const add = await screen.findAllByText("Add a collection…");
    expect(add).toHaveLength(1);
    expect(add[0]!.tagName).toBe("BUTTON");
    expect(screen.queryByText("Add a Private collection")).toBeNull();
    fireEvent.click(add[0]!);
    // The original SDK facade is invoked inside the click, with cancellation.
    expect(addCollection).toHaveBeenCalledExactlyOnceWith({
      signal: expect.any(AbortSignal),
    });
    await waitFor(() =>
      expect(
        mdbase.fixture.controls
          .observedActions()
          .filter((call) => call.action === "approve"),
      ).toHaveLength(1),
    );
    // The public fixture normalizes approve(null) to an omitted target.
    expect(
      mdbase.fixture.controls
        .observedActions()
        .find((call) => call.action === "approve")?.collectionId,
    ).toBeUndefined();
  },
);

it("shows changed setup for renewed consent, never deletion copy or an automatic second apply", async () => {
  const mdbase = await createTestMdbase({ phase: "needs_setup" });
  const reviewed = (digest: string, message: string): MdbaseSetupPlan => ({
    status: "setup",
    canApply: true,
    digest,
    summary: "This app will make 1 change to this collection.",
    changes: [{ kind: "create", target: "_types/task.md", message }],
    conflicts: [],
    adoptable: {},
    packs: [],
    staged: [],
    records: [],
  });
  mdbase.fixture.controls.setSetupPlan(
    reviewed(`sha256:${"ab".repeat(32)}`, "Add the original note type."),
  );
  render(<TaskNotesApp mdbase={mdbase} Workspace={Workspace as never} />);
  expect(await screen.findByText("Add the original note type.")).toBeVisible();
  mdbase.fixture.controls.setSetupPlan(
    reviewed(`sha256:${"cd".repeat(32)}`, "Add the newly reviewed note type."),
  );
  mdbase.fixture.fail({ action: "applySetup", reason: "setup_changed" });
  fireEvent.click(screen.getByRole("button", { name: /^Set up$/ }));
  expect(
    await screen.findByText("Add the newly reviewed note type."),
  ).toBeVisible();
  expect(screen.getByText("This collection changed")).toBeVisible();
  expect(screen.queryByText(/not found|deleted on another device/i)).toBeNull();
  expect(
    mdbase.fixture.controls
      .observedActions()
      .filter((call) => call.action === "applySetup"),
  ).toHaveLength(1);
  expect(screen.queryByText(/^Workspace /)).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: /^Set up$/ }));
  expect(
    await screen.findByText(`Workspace ${collectionId(mdbase, 0)}`),
  ).toBeVisible();
  expect(
    mdbase.fixture.controls
      .observedActions()
      .filter((call) => call.action === "applySetup"),
  ).toHaveLength(2);
});

it("signs out through the SDK and never just closes the entry", async () => {
  const mdbase = await testMdbase();
  mdbase.fixture.set("choosing");
  window.history.replaceState(null, "", "/?demo=50");
  render(<TaskNotesApp mdbase={mdbase} />);
  fireEvent.click(await screen.findByRole("button", { name: "Sign out" }));
  await waitFor(() =>
    expect(mdbase.getSnapshot().phase.kind).toBe("signed_out"),
  );
  const actions = mdbase.fixture.controls
    .observedActions()
    .map((call) => call.action);
  expect(actions).toContain("signOut");
  expect(actions).not.toContain("close");
});

it("offers to start without connecting when signed out, through the SDK", async () => {
  const mdbase = await createTestMdbase({ phase: "signed_out" });
  render(<TaskNotesApp mdbase={mdbase} unsynced />);
  fireEvent.click(
    await screen.findByRole("button", { name: "Continue without connecting" }),
  );
  await waitFor(() =>
    expect(
      mdbase.fixture.controls.observedActions().map((call) => call.action),
    ).toContain("openUnsynced"),
  );
});

it("offers sign-in beside the browser save without transferring the local tasks", async () => {
  const local = await testMdbase();
  const signedOut = await createTestMdbase({ phase: "signed_out" });
  const { mdbase, controls } = createApplicationFixture({
    declaration: signedOut.fixture.controls.declaration,
    connections: [],
    initialSnapshot: signedOut.getSnapshot(),
    unsynced: local.connection(collectionId(local, 0))!,
  });
  try {
    await mdbase.unsynced.open();
    controls.publishSnapshot({
      ...mdbase.getSnapshot(),
      unsyncedWork: { since: 1 },
    });
    render(
      <TaskNotesApp mdbase={mdbase} Workspace={Workspace as never} unsynced />,
    );
    expect(await screen.findByText("Saved only in this browser")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Sign in to sync" }));
    await waitFor(() =>
      expect(controls.observedActions().map(({ action }) => action)).toContain(
        "authorize",
      ),
    );
    expect(
      controls.observedActions().map(({ action }) => action),
    ).not.toContain("transferUnsynced");
  } finally {
    controls.close();
    await local.fixture.close();
    await signedOut.fixture.close();
  }
});

it("keeps requiring a collection where work before connecting is off", async () => {
  const mdbase = await createTestMdbase({ phase: "signed_out" });
  render(<TaskNotesApp mdbase={mdbase} unsynced={false} />);
  expect(await screen.findByRole("button", { name: /sign in/i })).toBeVisible();
  expect(
    screen.queryByRole("button", { name: "Continue without connecting" }),
  ).toBeNull();
});

it("offers work before connecting by default on the web", async () => {
  const mdbase = await createTestMdbase({ phase: "signed_out" });
  render(<TaskNotesApp mdbase={mdbase} />);

  expect(await screen.findByRole("button", { name: "Sign in" })).toBeVisible();
  expect(
    screen.getByRole("button", { name: "Continue without connecting" }),
  ).toBeVisible();
});

it("offers the configured separate static site without carrying managed URL state", async () => {
  vi.stubGlobal("__SELF_HOSTED_UI_ORIGIN__", "https://ui.example");
  try {
    const mdbase = await createTestMdbase({ phase: "signed_out" });
    render(<TaskNotesApp mdbase={mdbase} />);
    const link = await screen.findByRole("link", {
      name: "Connect to your own server",
    });
    expect(link).toHaveAttribute("href", "https://ui.example");
    expect(link).toHaveAttribute("rel", "noreferrer");
    expect(screen.getByRole("button", { name: "Sign in" })).toBeVisible();
  } finally {
    vi.unstubAllGlobals();
  }
});

it.each(["open_failed", "collection_setup_namespace_conflict"] as const)(
  "keeps the workspace and starter writes behind the SDK gate on %s",
  async (problem) => {
    starterViews.mockClear();
    const mdbase = await createTestMdbase({ phase: "opening" });
    const id = collectionId(mdbase, 0);
    const before = mdbase.fixture.mdbase.getSnapshot();
    const workspace = vi.fn(Workspace);
    render(<TaskNotesApp mdbase={mdbase} Workspace={workspace as never} />);
    act(() =>
      mdbase.fixture.controls.publishSnapshot({
        ...before,
        status: "blocked",
        problem,
        selection: {
          ...before.selection,
          lastApproval: { kind: "add", outcome: "added", collectionId: id },
        },
      } as never),
    );
    expect(
      await screen.findByRole("heading", { name: /Can't open/ }),
    ).toBeVisible();
    expect(workspace).not.toHaveBeenCalled();
    expect(starterViews).not.toHaveBeenCalled();
    expect(
      mdbase.fixture.controls
        .observedActions()
        .some(({ action }) => action === "applySetup"),
    ).toBe(false);
    // Once the SDK opens this approval's collection, the ordinary first-join
    // starter check runs once against its ready repository.
    act(() => mdbase.fixture.set("ready", id));
    expect(await screen.findByText(`Workspace ${id}`)).toBeVisible();
    await waitFor(() => expect(starterViews).toHaveBeenCalledOnce());
  },
);

it.each(["refused", "approval_window_closed", "expired"] as const)(
  "allows a fresh sign-in after the SDK ends authorization with %s",
  async (problem) => {
    const mdbase = await testMdbase();
    const ready = mdbase.getSnapshot();
    const id = collectionId(mdbase, 0);
    const { controls } = mdbase.fixture;
    mdbase.fixture.set("signed_out");
    const signedOut = mdbase.getSnapshot();
    const outcome = deferred<void>();
    controls.setHandler("authorize", async () => {
      controls.publishSnapshot({ ...signedOut, status: "authorizing" });
      await outcome.promise;
      controls.publishSnapshot({ ...signedOut, problem });
    });
    render(
      <TaskNotesApp
        mdbase={mdbase}
        Workspace={Workspace as never}
        unsynced={false}
      />,
    );

    fireEvent.click(await screen.findByRole("button", { name: "Sign in" }));
    expect(
      await screen.findByRole("heading", {
        name: /^Continue in the mdbase window/,
      }),
    ).toBeVisible();
    await act(async () => outcome.resolve());
    const retry = await screen.findByRole("button", { name: "Sign in" });
    expect(
      screen.queryByRole("heading", { name: /^Continue in the mdbase window/ }),
    ).toBeNull();
    expect(screen.queryByText(`Workspace ${id}`)).toBeNull();

    controls.setHandler("authorize", () => ready);
    fireEvent.click(retry);
    expect(await screen.findByText(`Workspace ${id}`)).toBeVisible();
  },
);
