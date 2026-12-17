import { App as CapacitorApp } from "@capacitor/app";
import { Capacitor } from "@capacitor/core";
import { act, renderHook, waitFor } from "@testing-library/react";

import { registerOverlay } from "../components/overlays/overlay-stack";

import {
  bindDirectRoute,
  useWorkspaceNavigation,
} from "./use-workspace-navigation";

vi.mock("@capacitor/app", () => ({
  App: { addListener: vi.fn(), exitApp: vi.fn() },
}));

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.clearAllMocks();
  window.history.replaceState(null, "", "/");
});

it("puts direct task, occurrence and view identifiers only in the fragment, including after reopening", () => {
  vi.stubEnv("MODE", "self-hosted");
  bindDirectRoute("backend A / tasks");
  const first = renderHook(() => useWorkspaceNavigation());
  const task = {
    page: "task",
    id: "private/path?#.md",
    occurrence: "2026-11-21",
  } as const;
  act(() => first.result.current.navigate(task));
  expect(location.pathname + location.search).toBe("/");
  expect(location.hash).toBe(
    "#/task/private%2Fpath%3F%23.md?occurrence=2026-11-21",
  );
  first.unmount();
  const second = renderHook(() => useWorkspaceNavigation());
  expect(second.result.current.route).toEqual(task);
  act(() =>
    second.result.current.navigate({ page: "views", key: "private/view" }),
  );
  expect(location.pathname + location.search).toBe("/");
  expect(location.hash).toBe("#/views/private%2Fview");
  act(() => {
    history.replaceState(
      { directScope: "backend B / tasks" },
      "",
      "/#/task/private",
    );
    window.dispatchEvent(new PopStateEvent("popstate"));
  });
  expect(second.result.current.route).toEqual({ page: "home" });
  expect(location.hash).toBe("");
});

it("opens and navigates the integrated import route without losing app query state", () => {
  window.history.replaceState(null, "", "/import?demo=60");
  const { result } = renderHook(() => useWorkspaceNavigation());
  expect(result.current.route).toEqual({ page: "import" });
  act(() => result.current.navigate({ page: "home" }));
  act(() => result.current.navigate({ page: "import" }));
  expect(window.location.pathname + window.location.search).toBe(
    "/import?demo=60",
  );
});

it("keeps one panel entry when choosing another task", () => {
  window.history.replaceState(null, "", "/");
  const { result } = renderHook(() => useWorkspaceNavigation());
  const start = window.history.length;

  act(() => result.current.navigate({ page: "task", id: "tasks/a.md" }));
  act(() => result.current.navigate({ page: "task", id: "tasks/b.md" }));
  act(() => result.current.navigate({ page: "task", id: "tasks/c.md" }));

  expect(window.history.length).toBe(start + 1);
  expect(window.history.state).toEqual({ taskPanel: true });
  expect(result.current.route).toEqual({ page: "task", id: "tasks/c.md" });
  expect(result.current.workspaceRoute).toEqual({ page: "home" });
});

it("does not mark a directly opened task as covering the workspace", () => {
  window.history.replaceState(null, "", "/task/tasks%2Fa.md");
  const { result } = renderHook(() => useWorkspaceNavigation());

  act(() => result.current.navigate({ page: "task", id: "tasks/b.md" }));

  expect(window.history.state).toEqual({ taskPanel: false });
});

it("freezes the opening list order, preserves occurrences, and keeps it while browsing", () => {
  const { result } = renderHook(() => useWorkspaceNavigation());
  const order = [
    { id: "b" },
    { id: "a", occurrence: "2026-11-04" },
    { id: "a", occurrence: "2026-11-05" },
  ];
  act(() => result.current.navigate({ page: "task", id: "b" }, false, order));
  expect(result.current.taskOrder).toEqual(order);
  act(() =>
    result.current.navigate({
      page: "task",
      id: "a",
      occurrence: "2026-11-04",
    }),
  );
  expect(result.current.taskOrder).toEqual(order);
  act(() => result.current.navigate({ page: "home" }));
  expect(result.current.taskOrder).toEqual([]);
});

it("uses reading order for small rendered lists and excludes hidden rows", () => {
  const root = document.createElement("main");
  root.id = "main-content";
  root.innerHTML =
    '<div class="task-row" data-task-id="b"></div><div hidden><div class="task-row" data-task-id="hidden"></div></div><div class="task-row" data-task-id="a" data-occurrence="2026-11-04"></div>';
  document.body.append(root);
  try {
    const { result } = renderHook(() => useWorkspaceNavigation());
    act(() => result.current.navigate({ page: "task", id: "b" }));
    expect(result.current.taskOrder).toEqual([
      { id: "b" },
      { id: "a", occurrence: "2026-11-04" },
    ]);
  } finally {
    root.remove();
  }
});

function androidBack() {
  vi.spyOn(Capacitor, "getPlatform").mockReturnValue("android");
  vi.spyOn(Capacitor, "isNativePlatform").mockReturnValue(true);
  vi.spyOn(CapacitorApp, "exitApp").mockResolvedValue(undefined);
  let listener: (event: { canGoBack: boolean }) => void;
  vi.spyOn(CapacitorApp, "addListener").mockImplementation(
    async (_event, handleBack) => {
      listener = handleBack;
      return { remove: async () => undefined };
    },
  );
  return (canGoBack = true) => act(() => listener({ canGoBack }));
}

it("dismisses only the top overlay on Android Back, then leaves the task", async () => {
  const back = androidBack();
  const { result } = renderHook(() => useWorkspaceNavigation());
  act(() => result.current.navigate({ page: "task", id: "tasks/example.md" }));

  const menu = document.body.appendChild(document.createElement("div"));
  const sheet = document.body.appendChild(document.createElement("div"));
  const dismissMenu = vi.fn(() => releaseMenu());
  const dismissSheet = vi.fn(() => releaseSheet());
  const releaseMenu = registerOverlay({
    root: menu,
    modal: false,
    dismiss: dismissMenu,
  });
  const releaseSheet = registerOverlay({
    root: sheet,
    modal: true,
    dismiss: dismissSheet,
  });

  try {
    back();
    expect(dismissSheet).toHaveBeenCalledOnce();
    expect(dismissMenu).not.toHaveBeenCalled();
    expect(result.current.route.page).toBe("task");

    back();
    expect(dismissMenu).toHaveBeenCalledOnce();
    expect(result.current.route.page).toBe("task");

    back();
    await waitFor(() => expect(result.current.route.page).toBe("home"));
    expect(CapacitorApp.exitApp).not.toHaveBeenCalled();

    back();
    expect(CapacitorApp.exitApp).toHaveBeenCalledOnce();
  } finally {
    releaseSheet();
    releaseMenu();
    sheet.remove();
    menu.remove();
  }
});

it("returns through the visited Android tabs, including when Today was visited again", async () => {
  const back = androidBack();
  const { result } = renderHook(() => useWorkspaceNavigation());
  const upcoming = { page: "views", key: "upcoming" } as const;
  act(() => result.current.navigate(upcoming));
  act(() => result.current.navigate({ page: "scratchpad" }));
  act(() => result.current.navigate({ page: "scratchpad" }));
  act(() => result.current.navigate({ page: "home" }));

  back();
  await waitFor(() => expect(result.current.route.page).toBe("scratchpad"));
  back();
  await waitFor(() => expect(result.current.route).toEqual(upcoming));
  back();
  await waitFor(() => expect(result.current.route.page).toBe("home"));
  expect(CapacitorApp.exitApp).not.toHaveBeenCalled();
});

it.each(["system", "top bar"])(
  "returns from Collection to Settings with %s Back, then reopens More",
  async (fromCollection) => {
    const back = androidBack();
    const reopenMore = vi.fn();
    const moreMenu = { current: reopenMore };
    const { result } = renderHook(() => useWorkspaceNavigation(moreMenu));
    const upcoming = { page: "views", key: "upcoming" } as const;
    const settings = { page: "more" } as const;
    act(() => result.current.navigate(upcoming));
    act(() => result.current.navigate(settings, false, undefined, true));
    act(() => result.current.navigate({ page: "more", section: "collection" }));

    if (fromCollection === "system") back();
    else act(() => result.current.backToSettingsOverview());
    await waitFor(() => expect(result.current.route).toEqual(settings));
    expect(reopenMore).not.toHaveBeenCalled();

    back();
    await waitFor(() => expect(result.current.route).toEqual(upcoming));
    expect(reopenMore).toHaveBeenCalledOnce();
  },
);

it("returns a directly opened Settings section to the overview, even with unrelated WebView history", () => {
  window.history.replaceState(null, "", "/more/collection");
  const back = androidBack();
  const { result } = renderHook(() => useWorkspaceNavigation());
  back();
  expect(result.current.route).toEqual({ page: "more" });
  back();
  expect(result.current.route).toEqual({ page: "home" });
  expect(CapacitorApp.exitApp).not.toHaveBeenCalled();
});
