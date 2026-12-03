import { afterEach, beforeEach, expect, it, vi } from "vitest";

import type { TaskSummary } from "../domain/task";
import type {
  MdbaseNotificationStatus,
  MdbaseNotificationWake,
} from "../native/mdbase-notifications";
import { act, fireEvent, render, screen } from "../test/render";

const fixture = vi.hoisted(() => ({
  platform: "web",
  status: vi.fn<() => Promise<MdbaseNotificationStatus>>(),
  enable: vi.fn<() => Promise<MdbaseNotificationStatus>>(),
  disable: vi.fn<() => Promise<MdbaseNotificationStatus>>(),
  sendTest: vi.fn(),
  observers: new Set<(event: MdbaseNotificationWake) => void>(),
  onWake: null as null | ((event: MdbaseNotificationWake) => void),
  reauthorize: vi.fn(),
  refresh: vi.fn(async () => undefined),
  tasks: [] as TaskSummary[],
}));

vi.mock("../native/mdbase-notifications", () => ({
  mdbaseNotifications: {
    status: fixture.status,
    enable: fixture.enable,
    disable: fixture.disable,
    sendTest: fixture.sendTest,
    observe: (listener: (event: MdbaseNotificationWake) => void) => {
      fixture.observers.add(listener);
      return () => fixture.observers.delete(listener);
    },
    listen: (onWake: (event: MdbaseNotificationWake) => void) => {
      fixture.onWake = onWake;
      return () => {
        fixture.onWake = null;
      };
    },
  },
}));
vi.mock("@capacitor/core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@capacitor/core")>();
  return {
    ...actual,
    Capacitor: {
      ...actual.Capacitor,
      getPlatform: () => fixture.platform,
      isNativePlatform: () => false,
    },
  };
});
vi.mock("./repository-context", () => ({
  useRepository: () => ({
    reminderAuthority: "connect",
    repository: {
      listSummaries: vi.fn(async () => fixture.tasks),
      reconcileReminders: vi.fn(async () => undefined),
    },
    refresh: fixture.refresh,
    lastRefresh: null,
  }),
}));
vi.mock("./collection-context", () => ({
  useCollectionGate: () => ({
    collectionUi: null,
    reauthorizeCurrentCollection: fixture.reauthorize,
  }),
}));

import {
  ReminderDeliveryProvider,
  useReminderDelivery,
} from "./reminder-delivery";
import {
  ReminderDeliveryBanner,
  ReminderDeliveryNote,
  ReminderForegroundNotice,
  ReminderTestControl,
} from "./reminder-delivery-notices";

function task(overrides: Partial<TaskSummary>): TaskSummary {
  return {
    id: "tasks/call.md",
    title: "Call the bank",
    completed: false,
    archived: false,
    reminders: [],
    ...overrides,
  } as TaskSummary;
}

function inMinutes(minutes: number): string {
  return new Date(Date.now() + minutes * 60_000).toISOString();
}

function TestControl() {
  const delivery = useReminderDelivery();
  return delivery ? <ReminderTestControl delivery={delivery} /> : null;
}

function renderWith(children: React.ReactNode, listen = false) {
  return render(
    <ReminderDeliveryProvider listen={listen}>
      {children}
    </ReminderDeliveryProvider>,
  );
}

beforeEach(() => {
  fixture.platform = "web";
  fixture.status
    .mockReset()
    .mockResolvedValue({ state: "off", optedIn: false });
  fixture.enable
    .mockReset()
    .mockResolvedValue({ state: "enabled", optedIn: true });
  fixture.disable
    .mockReset()
    .mockResolvedValue({ state: "off", optedIn: false });
  fixture.sendTest.mockReset();
  fixture.observers.clear();
  fixture.onWake = null;
  fixture.reauthorize.mockReset();
  fixture.tasks = [];
  window.localStorage.clear();
});
afterEach(() => {
  vi.useRealTimers();
});

it("warns in the reminder editor when reminders are off on this device", async () => {
  renderWith(<ReminderDeliveryNote />);
  expect(
    await screen.findByText(
      "Reminders are off on this device, so they won't notify you here.",
    ),
  ).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "Turn on reminders" }));
  await vi.waitFor(() => expect(fixture.enable).toHaveBeenCalledOnce());
  await vi.waitFor(() => expect(screen.queryByRole("note")).toBeNull());
});

it("offers approval from the reminder editor when access must be renewed", async () => {
  fixture.status.mockResolvedValue({
    state: "reauthorization_required",
    optedIn: false,
  });
  renderWith(<ReminderDeliveryNote />);
  fireEvent.click(
    await screen.findByRole("button", { name: "Review notification access" }),
  );
  expect(fixture.reauthorize).toHaveBeenCalledOnce();
});

it("says nothing in the reminder editor when reminders will notify", async () => {
  fixture.status.mockResolvedValue({ state: "enabled", optedIn: true });
  renderWith(<ReminderDeliveryNote />);
  await vi.waitFor(() => expect(fixture.status).toHaveBeenCalled());
  expect(screen.queryByRole("note")).toBeNull();
});

it("shows the banner only while upcoming reminders won't notify, until dismissed", async () => {
  fixture.tasks = [
    task({
      reminders: [{ id: "r1", type: "absolute", absoluteTime: inMinutes(60) }],
    }),
  ];
  const view = renderWith(
    <ReminderDeliveryBanner aboveMobileControls={false} />,
  );
  expect(
    await screen.findByText(
      "Reminders are off on this device, so they won't notify you here.",
    ),
  ).toBeVisible();
  fireEvent.click(
    screen.getByRole("button", { name: "Dismiss reminder notice" }),
  );
  expect(
    screen.queryByText(
      "Reminders are off on this device, so they won't notify you here.",
    ),
  ).toBeNull();

  view.unmount();
  renderWith(<ReminderDeliveryBanner aboveMobileControls={false} />);
  await vi.waitFor(() => expect(fixture.status).toHaveBeenCalledTimes(2));
  expect(
    screen.queryByText(
      "Reminders are off on this device, so they won't notify you here.",
    ),
  ).toBeNull();
});

it("shows no banner when no task has an upcoming reminder", async () => {
  fixture.tasks = [
    task({
      reminders: [{ id: "r1", type: "absolute", absoluteTime: inMinutes(-60) }],
    }),
  ];
  renderWith(<ReminderDeliveryBanner aboveMobileControls={false} />);
  await vi.waitFor(() => expect(fixture.status).toHaveBeenCalled());
  await act(async () => undefined);
  expect(screen.queryByRole("status")).toBeNull();
});

it("shows a reminder that Android received while TaskNotes was open", async () => {
  fixture.platform = "android";
  fixture.tasks = [
    task({
      reminders: [{ id: "r1", type: "absolute", absoluteTime: inMinutes(0) }],
    }),
    task({ id: "tasks/later.md", title: "Later", reminders: [] }),
  ];
  const onOpenTask = vi.fn();
  renderWith(
    <ReminderForegroundNotice
      aboveMobileControls={false}
      onOpenTask={onOpenTask}
      onOpenTasks={vi.fn()}
    />,
    true,
  );
  await vi.waitFor(() => expect(fixture.onWake).not.toBeNull());
  act(() =>
    fixture.onWake!({
      notification: {} as MdbaseNotificationWake["notification"],
      opened: false,
    }),
  );
  expect(await screen.findByText("Reminder: “Call the bank”")).toBeVisible();
  expect(fixture.refresh).toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Open task" }));
  expect(onOpenTask).toHaveBeenCalledWith("tasks/call.md");
  expect(screen.queryByText("Reminder: “Call the bank”")).toBeNull();
});

it("leaves foreground reminders to the system outside Android", async () => {
  renderWith(
    <ReminderForegroundNotice
      aboveMobileControls={false}
      onOpenTask={vi.fn()}
      onOpenTasks={vi.fn()}
    />,
    true,
  );
  await vi.waitFor(() => expect(fixture.onWake).not.toBeNull());
  act(() =>
    fixture.onWake!({
      notification: {} as MdbaseNotificationWake["notification"],
      opened: false,
    }),
  );
  expect(screen.queryByRole("alert")).toBeNull();
});

it("sends a test reminder and reports when it arrives", async () => {
  fixture.status.mockResolvedValue({ state: "enabled", optedIn: true });
  fixture.sendTest.mockResolvedValue({
    scheduled: true,
    fireAt: new Date(Date.now() + 10_000).toISOString(),
  });
  renderWith(<TestControl />);
  fireEvent.click(
    await screen.findByRole("button", { name: "Send test reminder" }),
  );
  expect(
    await screen.findByText(
      "Test reminder sent. It should arrive in about 10 seconds.",
    ),
  ).toBeVisible();
  expect(
    screen.getByRole("button", { name: "Send test reminder" }),
  ).toBeDisabled();
  act(() => {
    for (const observer of fixture.observers)
      observer({
        notification: {} as MdbaseNotificationWake["notification"],
        opened: false,
      });
  });
  expect(
    await screen.findByText("The test reminder arrived on this device."),
  ).toBeVisible();
  expect(fixture.observers.size).toBe(0);
});

it("explains what to check when a test reminder never arrives", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  fixture.status.mockResolvedValue({ state: "enabled", optedIn: true });
  fixture.sendTest.mockResolvedValue({
    scheduled: true,
    fireAt: new Date(Date.now() + 10_000).toISOString(),
  });
  renderWith(<TestControl />);
  fireEvent.click(
    await screen.findByRole("button", { name: "Send test reminder" }),
  );
  await screen.findByText(
    "Test reminder sent. It should arrive in about 10 seconds.",
  );
  await act(async () => {
    await vi.advanceTimersByTimeAsync(60_000);
  });
  expect(
    screen.getByText(/The test reminder didn't reach TaskNotes\./),
  ).toBeVisible();
  expect(
    screen.getByRole("button", { name: "Send test reminder" }),
  ).toBeEnabled();
});

it("shows the approval problem when a test reminder can't be sent", async () => {
  fixture.status.mockResolvedValue({ state: "enabled", optedIn: true });
  fixture.sendTest.mockResolvedValue({
    scheduled: false,
    status: { state: "reauthorization_required", optedIn: false },
  });
  renderWith(
    <>
      <TestControl />
      <ReminderDeliveryNote />
    </>,
  );
  fireEvent.click(
    await screen.findByRole("button", { name: "Send test reminder" }),
  );
  expect(
    await screen.findByText(
      "Reminders need your approval before they can notify this device.",
    ),
  ).toBeVisible();
});
