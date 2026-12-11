import { App as CapacitorApp } from "@capacitor/app";
import { Capacitor } from "@capacitor/core";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type RefObject,
} from "react";
import { setOpenTask } from "./open-task";
import { dismissTopOverlay } from "../components/overlays/overlay-stack";
import { isSettingsSection, type SettingsSection } from "./settings-sections";
import {
  navigationMotion,
  transitionNavigation,
} from "./navigation-transition";

export type Route =
  | { page: "home" | "search" | "scratchpad" | "import" }
  | { page: "more"; section?: SettingsSection }
  | { page: "views"; key?: string }
  | { page: "task"; id: string; occurrence?: string };
export type TaskNavigationTarget = { id: string; occurrence?: string };
export type WorkspaceRoute = Exclude<Route, { page: "task" }>;

type WorkspaceHistoryEntry = {
  directScope?: string;
  taskPanel?: boolean;
  androidBack?: { from: string; reopenMore: boolean };
};

export function bindDirectRoute(scope: string): void {
  if (history.state?.directScope !== scope)
    history.replaceState({ directScope: scope }, "", "/");
}

// Screens that cannot be left yet (an unsaveable or refused draft) veto
// browser history navigation the same way their own Back button does.
const leaveGuards = new Set<() => boolean>();

/** While `blocked`, browser Back/Forward stays on this screen and calls `onBlocked`. */
export function useHistoryLeaveGuard(blocked: boolean, onBlocked: () => void) {
  const onBlockedRef = useRef(onBlocked);
  useEffect(() => {
    onBlockedRef.current = onBlocked;
  }, [onBlocked]);
  useEffect(() => {
    if (!blocked) return;
    const guard = () => {
      onBlockedRef.current();
      return true;
    };
    leaveGuards.add(guard);
    return () => {
      leaveGuards.delete(guard);
    };
  }, [blocked]);
}

// Navigation owns the mounted workspace, history, and detail return target.
// Capture and notices intentionally remain with the shell.
export function useWorkspaceNavigation(
  reopenMoreMenu?: RefObject<(() => void) | null>,
) {
  const android = Capacitor.getPlatform() === "android";
  const [route, setRoute] = useState<Route>(() => parseRoute());
  const [workspaceRoute, setWorkspaceRoute] = useState<WorkspaceRoute>(() => {
    const initial = parseRoute();
    return initial.page === "task" ? { page: "home" } : initial;
  });
  const [taskOrder, setTaskOrder] = useState<readonly TaskNavigationTarget[]>(
    [],
  );
  const taskReturn = useRef<{
    element: HTMLElement | null;
    scrollY: number;
    workspaceUrl: string;
  } | null>(null);
  const currentRouteUrl = routeUrl(route);
  const routeRef = useRef(route);
  const historyEntry = useRef<WorkspaceHistoryEntry | null>(history.state);
  const androidTraversal =
    useRef<WorkspaceHistoryEntry["androidBack"]>(undefined);
  const directScope = useRef<string | undefined>(
    import.meta.env.MODE === "self-hosted"
      ? history.state?.directScope
      : undefined,
  );
  const detailRef = useRef<HTMLElement>(null);
  const previousPage = useRef(route.page);
  const lastTaskId = useRef<string | null>(null);
  const openTaskId = route.page === "task" ? route.id : null;
  // Restore before paint so a route's view transition captures the result.
  useLayoutEffect(() => {
    const wasTask = previousPage.current === "task";
    previousPage.current = route.page;
    setOpenTask(openTaskId);
    if (route.page === "task") {
      lastTaskId.current = openTaskId;
      detailRef.current?.focus({ preventScroll: true });
    } else if (wasTask && taskReturn.current) {
      const target = taskReturn.current;
      taskReturn.current = null;
      if (target.workspaceUrl !== currentRouteUrl) return;
      window.scrollTo({ top: target.scrollY, left: 0 });
      // Stepping through tasks moves the reader on: return to where they got to.
      const reached = document.querySelector<HTMLElement>(
        `#main-content .task-row[data-task-id="${CSS.escape(lastTaskId.current ?? "")}"] .task-row-title`,
      );
      if (reached) {
        reached.focus({ preventScroll: true });
        reached.scrollIntoView?.({ block: "nearest" });
      } else if (target.element?.isConnected)
        target.element.focus({ preventScroll: true });
      else
        document.getElementById("main-content")?.focus({ preventScroll: true });
    }
  }, [route.page, openTaskId, currentRouteUrl]);

  useEffect(() => {
    const pop = (event: PopStateEvent) => {
      if (directScope.current) bindDirectRoute(directScope.current);
      const traversal = androidTraversal.current;
      androidTraversal.current = undefined;
      if ([...leaveGuards].some((blocked) => blocked())) {
        window.history.pushState(
          historyEntry.current,
          "",
          routeUrl(routeRef.current),
        );
        return;
      }
      historyEntry.current = history.state;
      const next = parseRoute();
      const previous = routeRef.current;
      routeRef.current = next;
      const apply = () => {
        setRoute(next);
        if (next.page !== "task") setWorkspaceRoute(next);
        if (traversal?.reopenMore) reopenMoreMenu?.current?.();
      };
      // A browser swipe-back has already animated the change.
      if (event.hasUAVisualTransition) apply();
      else
        transitionNavigation(navigationMotion(previous, next), apply, {
          traversal: true,
        });
    };
    window.addEventListener("popstate", pop);
    return () => window.removeEventListener("popstate", pop);
  }, [reopenMoreMenu]);

  const navigate = useCallback(
    (
      next: Route,
      replace = false,
      order?: readonly TaskNavigationTarget[],
      fromMoreMenu = false,
    ) => {
      const current = routeRef.current;
      const url = routeUrl(next);
      if (
        android &&
        !replace &&
        !fromMoreMenu &&
        next.page !== "task" &&
        url === routeUrl(current)
      )
        return;
      if (next.page === "task" && (current.page !== "task" || order)) {
        // Presentations may supply their full order, including virtual rows.
        // Search and other small lists use their rendered reading order.
        const rows =
          order ??
          Array.from(
            document.querySelectorAll<HTMLElement>(
              "#main-content .task-row[data-task-id]",
            ),
          )
            .filter((row) => !row.closest("[hidden], [inert], .is-departing"))
            .map((row) => ({
              id: row.dataset.taskId!,
              occurrence: row.dataset.occurrence,
            }));
        const seen = new Set<string>();
        setTaskOrder(
          rows.filter((target) => {
            const key = JSON.stringify([target.id, target.occurrence]);
            if (seen.has(key)) return false;
            seen.add(key);
            return true;
          }),
        );
      }
      if (next.page !== "task") setTaskOrder([]);
      // Choosing another task swaps the open panel's entry, so Back closes the
      // panel instead of revisiting earlier selections. `taskPanel` marks an
      // entry pushed over the workspace and survives the swap.
      if (next.page === "task" && current.page === "task") replace = true;
      const state: WorkspaceHistoryEntry = {};
      if (next.page === "task")
        state.taskPanel = replace ? Boolean(history.state?.taskPanel) : true;
      if (directScope.current) state.directScope = directScope.current;
      if (android) {
        const back = replace
          ? historyEntry.current?.androidBack
          : { from: routeUrl(current), reopenMore: fromMoreMenu };
        if (back) state.androidBack = back;
      }
      const entry = Object.keys(state).length ? state : null;
      if (replace) window.history.replaceState(entry, "", url);
      else window.history.pushState(entry, "", url);
      historyEntry.current = entry;
      routeRef.current = next;
      if (next.page === "task" && current.page !== "task")
        taskReturn.current = {
          element:
            document.activeElement instanceof HTMLElement
              ? document.activeElement
              : null,
          scrollY: window.scrollY,
          workspaceUrl: routeUrl(current),
        };
      transitionNavigation(navigationMotion(current, next), () => {
        if (next.page !== "task") setWorkspaceRoute(next);
        else if (current.page !== "task") setWorkspaceRoute(current);
        setRoute(next);
        if (next.page !== "task") window.scrollTo({ top: 0, left: 0 });
      });
    },
    [android],
  );

  useEffect(() => {
    if (!android) return;
    let disposed = false;
    let remove: (() => Promise<void>) | undefined;
    void CapacitorApp.addListener("backButton", ({ canGoBack }) => {
      // Android consumes Back while the soft keyboard is visible. Once the
      // gesture reaches Capacitor, dismiss a single app layer or go back.
      if (disposed || dismissTopOverlay() || androidTraversal.current) return;
      if ([...leaveGuards].some((blocked) => blocked())) return;

      const back = historyEntry.current?.androidBack;
      if (canGoBack && back) {
        androidTraversal.current = back;
        window.history.back();
        return;
      }

      // A directly opened route has no TaskNotes entry behind it.
      const current = routeRef.current;
      if (current.page === "more" && current.section)
        navigate({ page: "more" }, true);
      else if (current.page !== "home") navigate({ page: "home" }, true);
      else void CapacitorApp.exitApp();
    }).then((handle) => {
      if (disposed) void handle.remove();
      else remove = () => handle.remove();
    });
    return () => {
      disposed = true;
      void remove?.();
    };
  }, [android, navigate]);

  function backToSettingsOverview() {
    const overview = { page: "more" } as const;
    if (historyEntry.current?.androidBack?.from === routeUrl(overview))
      window.history.back();
    else navigate(overview, true);
  }

  return {
    route,
    workspaceRoute,
    navigate,
    detailRef,
    taskOrder,
    backToSettingsOverview,
  };
}

function parseRoute(): Route {
  const direct = import.meta.env.MODE === "self-hosted";
  const [fragmentPath, fragmentSearch] = location.hash.slice(1).split("?");
  const path = direct ? fragmentPath : appPathname();
  const task = /^\/task\/([^/]+)$/.exec(path);
  if (task)
    return {
      page: "task",
      id: decodeURIComponent(task[1]),
      occurrence:
        new URLSearchParams(direct ? fragmentSearch : location.search).get(
          "occurrence",
        ) ?? undefined,
    };
  const view = /^\/views\/([^/]+)$/.exec(path);
  if (view) return { page: "views", key: decodeURIComponent(view[1]) };
  if (path === "/views") return { page: "views" };
  if (path === "/search") return { page: "search" };
  if (path === "/import" && import.meta.env.MODE !== "self-hosted")
    return { page: "import" };
  if (path === "/scratchpad") return { page: "scratchpad" };
  if (path === "/more") return { page: "more" };
  const settings = /^\/more\/([^/]+)$/.exec(path);
  if (settings) {
    const section = decodeURIComponent(settings[1]);
    return isSettingsSection(section)
      ? { page: "more", section }
      : { page: "more" };
  }
  return { page: "home" };
}

function routeUrl(route: Route): string {
  const path =
    route.page === "task"
      ? `/task/${encodeURIComponent(route.id)}`
      : route.page === "views" && route.key
        ? `/views/${encodeURIComponent(route.key)}`
        : route.page === "more" && route.section
          ? `/more/${route.section}`
          : route.page === "home"
            ? "/"
            : `/${route.page}`;
  if (import.meta.env.MODE === "self-hosted") {
    const search =
      route.page === "task" && route.occurrence
        ? `?${new URLSearchParams({ occurrence: route.occurrence })}`
        : "";
    return `/#${path}${search}`;
  }
  const base = import.meta.env.BASE_URL.replace(/\/$/, "");
  const url = new URL(location.href);
  url.pathname = `${base}${path}` || "/";
  url.searchParams.delete("occurrence");
  if (route.page === "task" && route.occurrence) {
    url.searchParams.set("occurrence", route.occurrence);
  }
  return `${url.pathname}${url.search}${url.hash}`;
}

function appPathname(): string {
  const base = import.meta.env.BASE_URL.replace(/\/$/, "");
  let path = window.location.pathname;
  if (base && path.startsWith(base)) path = path.slice(base.length) || "/";

  if (path.length > 1) path = path.replace(/\/+$/u, "");
  return path;
}
