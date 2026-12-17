import { Capacitor } from "@capacitor/core";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "../test/render";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { MdbaseNotificationStatus } from "../native/mdbase-notifications";
import { deferred } from "../test/deferred";
import { defaultCalendarPreferences } from "./calendar-preferences";
import type { RepositoryConnectionStatus } from "../application/ports/task-repository";
import type { SettingsSection } from "./settings-sections";

const fixture = vi.hoisted(() => ({
  narrow: false,
  status: vi.fn(),
  enable: vi.fn(),
  disable: vi.fn(),
  reauthorize: vi.fn(),
  reminderAuthority: "connect",
  connection: { state: "connected" } as RepositoryConnectionStatus,
  repository: {
    retryRefusedWrite: vi.fn(async () => undefined),
    dismissRefusedWrite: vi.fn(async () => undefined),
  },
  retrySummary: vi.fn(),
  summaryError: null as Error | null,
  resume: null as ((event: { isActive: boolean }) => void) | null,
  remove: vi.fn(async () => undefined),
  collectionUi: null as null | {
    mdbase: { subscribe(listener: () => void): () => void };
  },
}));
vi.mock("../native/mdbase-notifications", () => ({
  mdbaseNotifications: {
    status: fixture.status,
    enable: fixture.enable,
    disable: fixture.disable,
  },
}));
vi.mock("../cloud/connect", () => {
  throw new Error("Settings must not construct a legacy Connect owner");
});
vi.mock("./use-narrow-layout", () => ({
  useNarrowLayout: () => fixture.narrow,
}));
vi.mock("@capacitor/app", () => ({
  App: {
    addListener: vi.fn((_event, listener) => {
      fixture.resume = listener;
      return Promise.resolve({ remove: fixture.remove });
    }),
  },
}));
vi.mock("./repository-context", () => ({
  useCollectionSummary: () => ({
    info: { name: "My tasks", location: "Live connection through mdbase" },
    stats: fixture.summaryError ? null : { open: 3, total: 5 },
    loading: false,
    error: fixture.summaryError,
    retry: fixture.retrySummary,
  }),
  useRepository: () => ({
    connection: fixture.connection,
    repository: fixture.repository,
    lastRefresh: null,
    refresh: vi.fn(async () => undefined),
    refreshing: false,
    reminderAuthority: fixture.reminderAuthority,
  }),
}));
vi.mock("./collection-context", () => ({
  useCollectionGate: () => ({
    collectionUi: fixture.collectionUi,
    changeCollection: vi.fn(),
    reauthorizeCurrentCollection: fixture.reauthorize,
  }),
}));
vi.mock("../pwa/install", () => ({
  usePwaInstall: () => "available",
  requestPwaInstall: vi.fn(),
}));
vi.mock("../components/task-model-settings", () => ({
  TaskModelSettingsEditor: ({ part }: { part: string }) => (
    <p>Task model editor: {part}</p>
  ),
}));

import { MoreScreen } from "./more-screen";

beforeEach(() => {
  fixture.narrow = false;
  fixture.reminderAuthority = "connect";
  fixture.reauthorize.mockReset();
  fixture.connection = { state: "connected" };
  fixture.repository.retryRefusedWrite.mockClear();
  fixture.repository.dismissRefusedWrite.mockClear();
  fixture.status
    .mockReset()
    .mockResolvedValue({ state: "off", optedIn: false });
  fixture.enable
    .mockReset()
    .mockResolvedValue({ state: "enabled", optedIn: true });
  fixture.disable
    .mockReset()
    .mockResolvedValue({ state: "off", optedIn: false });
  fixture.retrySummary.mockReset();
  fixture.summaryError = null;
  fixture.resume = null;
  fixture.remove.mockClear();
  fixture.collectionUi = null;
  window.localStorage.clear();
  // jsdom has no layout, so it does not implement scrollIntoView.
  Element.prototype.scrollIntoView = () => undefined;
});
afterEach(() => {
  vi.restoreAllMocks();
  delete (Element.prototype as Partial<Element>).scrollIntoView;
});

function settings(
  section?: SettingsSection,
  onSection = vi.fn<(section?: SettingsSection, replace?: boolean) => void>(),
) {
  return (
    <MoreScreen
      calendarPreferences={defaultCalendarPreferences()}
      section={section}
      onCalendarPreferencesChange={vi.fn()}
      onSection={onSection}
    />
  );
}

it("shows one desktop section at a time beside a section index", () => {
  const onSection = vi.fn();
  const view = render(settings(undefined, onSection));
  const index = screen.getByRole("navigation", { name: "Settings sections" });
  expect(
    within(index)
      .getAllByRole("button")
      .map((button) => button.textContent),
  ).toEqual([
    "Collection",
    "Task properties",
    "Workflow",
    "Reminders",
    "On this device",
    "About & help",
  ]);
  expect(
    within(index).getByRole("button", { name: "Collection" }),
  ).toHaveAttribute("aria-current", "page");
  expect(screen.getByRole("region", { name: "Collection" })).toBeVisible();
  expect(screen.queryByRole("region", { name: "Reminders" })).toBeNull();
  // Storage is explained once, in the Collection disclosure.
  expect(screen.queryByText("Where are my tasks saved?")).toBeNull();
  fireEvent.click(within(index).getByRole("button", { name: "Reminders" }));
  expect(onSection).toHaveBeenCalledWith("reminders", true);

  view.rerender(settings("device", onSection));
  expect(screen.getByText("This device only")).toBeVisible();
  expect(screen.queryByRole("region", { name: "Collection" })).toBeNull();
  view.rerender(settings("properties", onSection));
  expect(
    screen.getByText("Shared with everyone using this collection"),
  ).toBeVisible();
  expect(screen.getByText("Task model editor: properties")).toBeVisible();
  view.rerender(settings("behavior", onSection));
  expect(screen.getByText("Task model editor: behavior")).toBeVisible();
});

it("merges collection identity and connection into one card", () => {
  render(settings());
  const collection = screen.getByRole("region", { name: "Collection" });
  expect(within(collection).getByText("My tasks")).toBeVisible();
  expect(within(collection).getByText("Connected")).toBeVisible();
  expect(within(collection).getByText("· 3 open · 5 total")).toBeVisible();
  expect(
    within(collection).getByRole("button", { name: "Refresh now" }),
  ).toBeVisible();
  expect(
    within(collection).getByRole("button", { name: "Change collection" }),
  ).toBeVisible();
  expect(screen.queryByRole("heading", { name: "Connection" })).toBeNull();
});

it("names refused changes and only offers retry when the archive intent is available", async () => {
  fixture.connection = {
    state: "connected",
    sync: {
      text: "Confirmed through 8, plus 0 pending, plus 0 held",
      pending: 0,
      held: 0,
    },
    refusedWrites: [
      {
        id: "archive",
        action: "archive",
        records: [{ title: "Pack bags", path: "tasks/pack.md" }],
        message: "Archive refused",
      },
      {
        id: "old",
        records: [{ title: "Book train" }],
        message: "Original change refused",
      },
    ],
  };
  render(settings("collection"));
  expect(
    screen.getByText("Confirmed through 8, plus 0 pending, plus 0 held"),
  ).toBeVisible();
  expect(
    screen.getByRole("heading", { name: "2 changes need review" }),
  ).toBeVisible();
  expect(screen.getByText("Pack bags")).toBeVisible();
  expect(screen.getByText("tasks/pack.md")).toBeVisible();
  expect(screen.getByText("Book train")).toBeVisible();
  expect(screen.getAllByRole("button", { name: /^Retry$/ })).toHaveLength(1);
  await act(async () =>
    fireEvent.click(screen.getByRole("button", { name: /^Retry$/ })),
  );
  expect(fixture.repository.retryRefusedWrite).toHaveBeenCalledWith("archive");
  await act(async () =>
    fireEvent.click(screen.getByRole("button", { name: /^Discard$/ })),
  );
  expect(fixture.repository.dismissRefusedWrite).toHaveBeenCalledWith(
    "archive",
  );
  await act(async () =>
    fireEvent.click(screen.getByRole("button", { name: /^Dismiss$/ })),
  );
  expect(fixture.repository.dismissRefusedWrite).toHaveBeenLastCalledWith(
    "old",
  );
});

it("turns reminders on and off with one switch", async () => {
  render(settings("reminders"));
  const reminders = await screen.findByRole("switch", {
    name: "Task reminders",
  });
  expect(reminders).not.toBeChecked();
  fireEvent.click(reminders);
  await vi.waitFor(() => expect(fixture.enable).toHaveBeenCalledOnce());
  await vi.waitFor(() => expect(reminders).toBeChecked());
  fireEvent.click(reminders);
  await vi.waitFor(() => expect(fixture.disable).toHaveBeenCalledOnce());
});

it("delegates notification access review to the original SDK collection gate", async () => {
  fixture.status.mockResolvedValue({
    state: "reauthorization_required",
    optedIn: false,
  });
  render(settings("reminders"));
  fireEvent.click(
    await screen.findByRole("button", { name: "Review notification access" }),
  );
  expect(fixture.reauthorize).toHaveBeenCalledOnce();
  expect(fixture.enable).not.toHaveBeenCalled();
});

it.each(["not_connected", "reauthorization_required"] as const)(
  "rechecks reminders from %s when the SDK becomes ready without a reload",
  async (state) => {
    const listeners = new Set<() => void>();
    fixture.collectionUi = {
      mdbase: {
        subscribe(listener) {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
      },
    };
    fixture.status.mockResolvedValue({ state, optedIn: false });
    render(settings("reminders"));
    expect(
      await screen.findByText(
        state === "not_connected"
          ? "Open a collection first"
          : "Approval required",
      ),
    ).toHaveAttribute("role", "status");
    // Subscribing and releasing both happen in passive effects, which can run
    // after the screen they follow is already painted.
    await waitFor(() => expect(listeners.size).toBe(1));

    // The retried collection now has timer access.
    fixture.status.mockResolvedValue({ state: "off", optedIn: false });
    act(() => listeners.forEach((listener) => listener()));
    expect(
      await screen.findByRole("switch", { name: "Task reminders" }),
    ).not.toBeChecked();
    expect(
      screen.queryByRole("button", { name: "Review notification access" }),
    ).toBeNull();
    expect(fixture.enable).not.toHaveBeenCalled();
    // Once approved, ordinary SDK updates no longer recheck.
    await waitFor(() => expect(listeners.size).toBe(0));
  },
);

it("does not load or authorize reminders without delivery authority", () => {
  fixture.reminderAuthority = "none";
  render(settings());
  expect(
    screen.queryByRole("button", { name: "Review notification access" }),
  ).not.toBeInTheDocument();
  expect(fixture.status).not.toHaveBeenCalled();
  expect(fixture.reauthorize).not.toHaveBeenCalled();
});

it("explains reminder failures before their technical detail", async () => {
  fixture.status.mockRejectedValueOnce(new Error("socket hang up"));
  render(settings("reminders"));
  const alert = await screen.findByRole("alert");
  expect(alert).toHaveTextContent("Reminder setup could not finish.");
  expect(alert).not.toHaveTextContent("socket hang up");
  expect(screen.getByText("socket hang up")).toBeInTheDocument();
});

it("lists categories on phones and opens each as its own page", async () => {
  fixture.narrow = true;
  const onSection = vi.fn();
  const view = render(settings(undefined, onSection));
  expect(screen.queryByText(/Task model editor/)).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: /Workflow/ }));
  expect(onSection).toHaveBeenCalledWith("behavior");

  view.rerender(settings("behavior", onSection));
  expect(
    screen.getByRole("heading", { level: 1, name: "Workflow" }),
  ).toBeVisible();
  expect(screen.getByText("Task model editor: behavior")).toBeVisible();
  expect(screen.queryByRole("region", { name: "Reminders" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Back to Settings" }));
  expect(onSection).toHaveBeenLastCalledWith(undefined, true);
});

it("does not offer PWA installation on the worker-free self-hosted site", () => {
  vi.stubEnv("MODE", "self-hosted");
  try {
    render(settings("about"));
    expect(
      screen.queryByRole("complementary", { name: "Install TaskNotes" }),
    ).toBeNull();
    expect(screen.queryByRole("button", { name: /Install app/ })).toBeNull();
  } finally {
    vi.unstubAllEnvs();
  }
});

it("offers installation once at the top and remembers dismissal", () => {
  render(settings("about"));
  const banner = screen.getByRole("complementary", {
    name: "Install TaskNotes",
  });
  fireEvent.click(within(banner).getByRole("button", { name: "Not now" }));
  expect(
    screen.queryByRole("complementary", { name: "Install TaskNotes" }),
  ).toBeNull();
  // Still reachable from About.
  expect(
    within(screen.getByRole("region", { name: "About & help" })).getByRole(
      "button",
      { name: /Install app/ },
    ),
  ).toBeVisible();
});

it("remembers whether storage details are open", () => {
  const first = render(settings());
  fireEvent.click(screen.getByRole("button", { name: "How tasks are stored" }));
  expect(screen.getByText("Live connection through mdbase")).toBeVisible();
  first.unmount();
  render(settings());
  expect(
    screen.getByRole("button", { name: "How tasks are stored" }),
  ).toHaveAttribute("aria-expanded", "true");
});

it("links to mdbase from storage details and About", () => {
  const view = render(settings());
  fireEvent.click(screen.getByRole("button", { name: "How tasks are stored" }));
  expect(
    screen.getByRole("link", {
      name: "Manage your collections in mdbase Connect",
    }),
  ).toHaveAttribute("href", "https://connect.mdbase.dev/");
  view.rerender(settings("about"));
  const about = screen.getByRole("region", { name: "About & help" });
  const explore = within(about).getByRole("link", {
    name: "Explore mdbase apps",
  });
  expect(explore).toHaveAttribute("href", "https://mdbase.dev/");
  expect(explore).toHaveAttribute("target", "_blank");
  expect(explore).toHaveAttribute("rel", "noopener noreferrer");
});

it("keeps mdbase links out of the iOS app", () => {
  vi.spyOn(Capacitor, "isNativePlatform").mockReturnValue(true);
  vi.spyOn(Capacitor, "getPlatform").mockReturnValue("ios");
  render(settings());
  fireEvent.click(screen.getByRole("button", { name: "How tasks are stored" }));
  expect(screen.queryByRole("link", { name: /mdbase/ })).toBeNull();
});

it("offers retry after a failed permission check and only enables on explicit opt-in", async () => {
  fixture.status.mockRejectedValueOnce(
    new Error("Checking notification permission timed out. Try again."),
  );
  render(settings("reminders"));
  expect(await screen.findByText("Setup needs attention")).toBeVisible();
  expect(screen.getByRole("alert")).toHaveTextContent(
    "Reminder setup could not finish.",
  );
  expect(screen.getByText(/timed out/)).toBeInTheDocument();
  expect(fixture.enable).not.toHaveBeenCalled();
  fireEvent.click(
    screen.getByRole("button", { name: "Retry notification check" }),
  );
  const toggle = await screen.findByRole("switch", {
    name: "Task reminders",
  });
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  fireEvent.click(toggle);
  await vi.waitFor(() => expect(fixture.enable).toHaveBeenCalledOnce());
  await vi.waitFor(() => expect(toggle).toBeChecked());
});

it("shows the collection name and actionable errors instead of zero counts", async () => {
  fixture.summaryError = new Error("Statistics unavailable");
  render(settings());
  const collection = screen.getByRole("region", { name: "Collection" });
  expect(within(collection).getByText("My tasks")).toBeVisible();
  expect(within(collection).getByText(/Details need attention/)).toBeVisible();
  expect(within(collection).getByRole("alert")).toHaveTextContent(
    "Statistics unavailable",
  );
  expect(
    within(collection).queryByText(/0 open · 0 total/),
  ).not.toBeInTheDocument();
  fireEvent.click(
    within(collection).getByRole("button", {
      name: "Retry collection details",
    }),
  );
  expect(fixture.retrySummary).toHaveBeenCalledOnce();
  await vi.waitFor(() => expect(fixture.status).toHaveBeenCalled());
});

it("rechecks native permissions on resume and removes its listener", async () => {
  vi.spyOn(Capacitor, "isNativePlatform").mockReturnValue(true);
  const view = render(settings("reminders"));
  await screen.findByRole("switch", { name: "Task reminders" });
  fixture.status.mockResolvedValueOnce({ state: "denied", optedIn: false });
  act(() => fixture.resume!({ isActive: true }));
  expect(await screen.findByText("Disabled in system settings")).toBeVisible();
  view.unmount();
  await waitFor(() => expect(fixture.remove).toHaveBeenCalledOnce());
});

it("ignores an old passive check after explicit enablement", async () => {
  vi.spyOn(Capacitor, "isNativePlatform").mockReturnValue(true);
  render(settings("reminders"));
  const toggle = await screen.findByRole("switch", {
    name: "Task reminders",
  });
  const pending = deferred<MdbaseNotificationStatus>();
  fixture.status.mockReturnValueOnce(pending.promise);
  act(() => fixture.resume!({ isActive: true }));
  // Let the passive recheck start (and stay pending) before toggling.
  await vi.waitFor(() => expect(fixture.status).toHaveBeenCalledTimes(2));
  fireEvent.click(toggle);
  await vi.waitFor(() => expect(fixture.enable).toHaveBeenCalledOnce());
  await vi.waitFor(() => expect(toggle).toBeChecked());
  await act(async () => pending.resolve({ state: "off", optedIn: false }));
  expect(screen.getByRole("switch", { name: "Task reminders" })).toBeChecked();
});

it("retains an actionable approval result from explicit registration", async () => {
  fixture.enable.mockResolvedValueOnce({
    state: "reauthorization_required",
    optedIn: false,
  });
  render(settings("reminders"));
  fireEvent.click(
    await screen.findByRole("switch", { name: "Task reminders" }),
  );
  expect(
    await screen.findByRole("button", { name: "Review notification access" }),
  ).toBeVisible();
});
