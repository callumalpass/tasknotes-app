import { act, render, screen } from "../test/render";
import { OperationErrorNotice } from "../components/operation-error-notice";
import { OperationalError } from "../application/operational-error";
import { CollectionWriteStatus } from "../components/collection-write-status";
import type { TaskRepository } from "../application/ports/task-repository";
import { beforeEach, expect, it, vi } from "vitest";
import type {
  MdbaseApplicationConnection,
  MdbaseSnapshot,
  Problem,
} from "@mdbase-dev/sdk";
import type { CollectionUiOptions } from "@mdbase-dev/ui/collections";

const created = vi.hoisted(() => ({ repositories: [] as unknown[] }));

vi.mock("../storage/next-repository", () => ({
  NextTaskRepository: class {
    readonly records: unknown;
    constructor(records: unknown) {
      this.records = records;
      created.repositories.push(this);
    }
    subscribe() {
      return () => {};
    }
    dispose() {}
  },
}));
vi.mock("../observability/startup-timing", () => ({
  registerStartupTiming: () => undefined,
}));
import { ReadyCollection } from "./held-collection";
import type { StarterViewArming } from "./starter-view-arming";

function connection(records: string): MdbaseApplicationConnection {
  return Object.freeze({
    id: "collection-1",
    generation: "generation-1",
    displayName: "Tasks",
    scope: { account: "a", collection: "collection-1", installation: "i" },
    records,
    isCurrent: () => true,
  }) as unknown as MdbaseApplicationConnection;
}

const ui = {
  mdbase: { subscribe: () => () => {}, getSnapshot: () => ({}) },
  app: {},
} as unknown as CollectionUiOptions;

function Workspace({ repository }: { repository: unknown }) {
  return <main>{(repository as { records: string }).records}</main>;
}

const arming = {
  subscribe: () => () => {},
  getArmed: () => null,
  take: () => false,
} as unknown as StarterViewArming;

beforeEach(() => {
  created.repositories.length = 0;
});

it("keeps the workspace for the same connection and restarts it for a new one in the same generation", () => {
  const first = connection("first ports");
  const view = render(
    <ReadyCollection
      arming={arming}
      connection={first}
      ui={ui}
      Workspace={Workspace as never}
    />,
  );
  expect(screen.getByText("first ports")).toBeTruthy();

  view.rerender(
    <ReadyCollection
      arming={arming}
      connection={first}
      ui={ui}
      Workspace={Workspace as never}
    />,
  );
  expect(created.repositories).toHaveLength(1);

  // An approval that grants reminders hands new ports onto the same replica:
  // a new connection object, same generation. The old ports are closed.
  view.rerender(
    <ReadyCollection
      arming={arming}
      connection={connection("renewed ports")}
      ui={ui}
      Workspace={Workspace as never}
    />,
  );
  expect(created.repositories).toHaveLength(2);
  expect(screen.getByText("renewed ports")).toBeTruthy();
});

it("shows the SDK sync outcome while keeping selected-computer availability available to views", () => {
  type Sync = NonNullable<MdbaseSnapshot["sync"]>;
  const saved: Sync = {
    state: "saved",
    connection: "online",
    health: null,
    live: true,
    pending: 0,
    pendingFor: null,
    conflicts: 0,
    holds: 0,
    incidents: [],
    writes: null,
    attention: [],
  };
  const entry = {
    mutationId: "11111111-1111-4111-8111-111111111111",
    records: [],
    createdAt: 0,
    state: "rejected",
  } as const;
  const rejected = (problem: Problem): Sync => ({
    ...saved,
    state: "attention",
    connection: "offline",
    attention: ["rejected"],
    // `deferred` is required from SDK 0.9.22; the assertion keeps this literal
    // valid on earlier SDKs. Offline writes cannot reach the log, so true.
    writes: {
      deferred: true,
      pending: [],
      rejected: [{ ...entry, problem }],
      restored: true,
      saveState: "rejected",
    } as NonNullable<Sync["writes"]>,
  });
  let sync = rejected({
    code: "outcome_unknown",
    recovery: "resolve_outcome",
    message: "Unconfirmed",
  });
  const listeners = new Set<() => void>();
  const update = (next: Sync) =>
    act(() => {
      sync = next;
      listeners.forEach((listener) => listener());
    });
  const fixture = {
    ...ui,
    mdbase: {
      subscribe: (listener: () => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      getSnapshot: () => ({
        sync,
        selectedCollectionId: "collection-1",
        collections: [
          {
            collectionId: "collection-1",
            availability: { state: "unavailable", reason: "device_offline" },
          },
        ],
      }),
    },
  } as unknown as CollectionUiOptions;
  function Status({ repository }: { repository: TaskRepository }) {
    return (
      <CollectionWriteStatus
        repository={repository}
        connection={{ state: "connected" }}
        onReview={vi.fn()}
      >
        <OperationErrorNotice
          action="Load tasks"
          message={
            new OperationalError(
              "unavailable",
              "Load tasks",
              true,
              "Unavailable",
            )
          }
          recovery="Refresh the collection."
        />
      </CollectionWriteStatus>
    );
  }
  render(
    <ReadyCollection
      arming={arming}
      connection={connection("records")}
      ui={fixture}
      Workspace={Status}
    />,
  );
  const status = screen.getByTestId("collection-write-status");
  expect(status).toHaveTextContent(
    "Can't confirm this change was saved yet. Keep your copy.",
  );
  expect(
    screen.getByText(
      "Waiting for your computer. Try this action again when it reconnects.",
    ),
  ).toBeVisible();
  expect(screen.queryByRole("button", { name: "Review record" })).toBeNull();
  update(
    rejected({
      code: "forbidden",
      recovery: "reauthorize",
      message: "Access denied",
    }),
  );
  expect(status).toHaveTextContent("Changes haven't reached the server");
  expect(status).not.toHaveTextContent("Keep your copy");
  update({ ...saved, connection: "offline", state: "saved_on_device" });
  expect(status).toHaveTextContent("Offline");
  update({ ...saved, connection: "local", live: null });
  expect(status).toHaveTextContent("Saved on this device");
  update(saved);
  expect(status).toHaveTextContent("Waiting for your computer");
});
