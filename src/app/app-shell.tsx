import { TaskSelectionProvider } from "./task-selection";
import { useLingui as useI18n } from "@lingui/react";
import { useLingui } from "@lingui/react/macro";
import { Trans } from "@lingui/react/macro";
import { plural, t as translate } from "@lingui/core/macro";
import {
  ClockAlert,
  PanelLeftClose,
  PanelLeftOpen,
  Columns3,
  Command,
  Ellipsis,
  FilePenLine,
  LayoutGrid,
  Library,
  Plus,
  Search,
  Settings,
  type LucideIcon,
} from "lucide-react";
import {
  useCallback,
  lazy,
  Suspense,
  useContext,
  useEffect,
  useId,
  useImperativeHandle,
  useRef,
  useState,
  type CSSProperties,
  type RefObject,
} from "react";
import { WaitingForComputerContext } from "./connection-notice";
import { createPortal } from "react-dom";
import { FeedbackButton } from "@mdbase-dev/ui/feedback";
import { moveMenuFocus } from "@mdbase-dev/ui/popover";
import { ReportFailure, useFeedbackView } from "./feedback-root";

import { CollectionAvailability } from "../components/collection-availability";
import {
  canShowAppSwitcher,
  TaskNotesAppsMenu,
  TaskNotesAppSwitcher,
} from "../components/app-switcher";
import { CollectionWriteStatus } from "../components/collection-write-status";
import {
  WorkspaceFeedback,
  FeedbackNotice,
} from "../components/workspace-feedback";
import { TaskAddedNotice } from "../components/task-added-notice";
import { TaskCompletedNotice } from "../components/task-completed-notice";
import { ReminderDeliveryProvider } from "./reminder-delivery";
import {
  ReminderDeliveryBanner,
  ReminderForegroundNotice,
} from "./reminder-delivery-notices";
import { RunningTimerNotice } from "./running-timer";
import { useTimerControl } from "./use-timer-control";
import {
  clearProjectJump,
  isProjectsPresentation,
  onProjectJump,
  requestProjectJump,
  setFocusedProject,
  useFocusedProject,
} from "./project-jump";
import { useProjectShortcuts } from "./use-project-shortcuts";
import {
  clearUndoHistory,
  forgetUndo,
  onUndoNotice,
  rememberUndo,
  takeUndo,
  type UndoEntry,
} from "./undo-history";
import { useStoreReviewPrompt } from "./use-store-review-prompt";
import {
  TaskCompletionReportContext,
  type TaskCompletion,
} from "../components/task-completion-motion";
import { DuplicatePortableTaskIdentityError } from "../domain/tasknotes-model";
import type { TaskSummary } from "../domain/task";
import { useKeyboardOcclusion } from "../components/use-keyboard-occlusion";
import { useSidebarReorder } from "./use-sidebar-reorder";
import { taskViewIcon } from "./views/view-icon";
import { useOverlay } from "../components/overlays/use-overlay";
import {
  useExitingValue,
  usePresence,
} from "../components/overlays/use-presence";
import { LoadingRows } from "../components/loading";
import { GlobalTaskCapture } from "../components/global-task-capture";
import { preloadTaskCapture } from "../domain/task-capture";
import { OperationErrorNotice } from "../components/operation-error-notice";
import {
  useWorkspaceNavigation,
  type Route,
  type WorkspaceRoute,
} from "./use-workspace-navigation";
import { tasknotesMarkUrl } from "./assets";
import { isAuthorizationError } from "./auth-error";
import {
  CollectionSwitcher,
  useCollectionUi,
  type CollectionUiOptions,
} from "@mdbase-dev/ui/collections";
import { useCollectionGate } from "./collection-context";
import { countLabel } from "../i18n/default-labels";
import type { TodayTaskCounts } from "../domain/today-summary";
import { useTodayTaskCounts } from "./use-today-task-counts";
import { TaskRowRelationsProvider } from "./task-row-relations";
import {
  useNavigationTaskCounts,
  type NavigationCounts,
} from "./use-navigation-task-counts";
import {
  readSidebarCollapsed,
  saveSidebarCollapsed,
} from "./sidebar-preferences";
import { starterViewKind } from "../domain/default-view-source";
import { viewNavigationShortcut } from "./palette-commands";
import { KeyboardLayer } from "./keyboard-layer";
import {
  focusRestoredTaskRow,
  isApplePlatform,
  isEditableTarget,
  shortcutLabel,
} from "./keyboard-shortcuts";
import { useRepository } from "./repository-context";
import { MoreScreen } from "./more-screen";
import { SearchScreen } from "./search-screen";
import {
  SCRATCHPAD_NAVIGATION_KEY,
  SEARCH_NAVIGATION_KEY,
} from "./navigation-views";
import { transitionSidebar } from "./navigation-transition";
import { TaskScreen, warmTaskNotesEditor } from "./task-screen";
import {
  useNavigationViews,
  type ViewDiscoveryFailure,
  type UnreadableViewFile,
} from "./use-navigation-views";
import { SelfHostedEntry } from "./self-hosted-entry";
import { useAddStarterViews } from "./use-starter-views";
import { ViewsScreen } from "./views-screen";
import { warmCalendarView } from "./views/calendar-view-presentation";
import { CaptureFab } from "../components/capture-fab";
import { requestRecordWriteReview } from "../components/record-write-status-context";
import {
  loadCalendarPreferences,
  saveCalendarPreferences,
  type CalendarPreferences,
} from "./calendar-preferences";

import type { ProjectShortcut } from "../domain/project-shortcuts";
import type { TaskView } from "../domain/view";
import type { OperationalError } from "../application/operational-error";

const ScratchpadScreen = lazy(() =>
  import("./scratchpad-screen").then((module) => ({
    default: module.ScratchpadScreen,
  })),
);

const ImportScreen =
  import.meta.env.MODE === "self-hosted"
    ? null
    : lazy(() =>
        import("./import-screen").then((module) => ({
          default: module.ImportScreen,
        })),
      );

export function AppShell() {
  const { t } = useLingui();
  const keyboardOccluded = useKeyboardOcclusion();
  const todayCounts = useTodayTaskCounts();
  const projectLinks = useProjectShortcuts();
  const [sidebarCollapsed, setSidebarCollapsed] =
    useState(readSidebarCollapsed);
  // The note renderer and the calendar load while the app is idle, so the
  // first task and the first calendar open without a loading state.
  useEffect(() => {
    if (import.meta.env.MODE === "test") return;
    const editorTimer = window.setTimeout(warmTaskNotesEditor, 1500);
    if (typeof window.requestIdleCallback === "function") {
      const handle = window.requestIdleCallback(warmCalendarView);
      return () => {
        window.cancelIdleCallback(handle);
        window.clearTimeout(editorTimer);
      };
    }
    const timer = window.setTimeout(warmCalendarView, 1500);
    return () => {
      window.clearTimeout(timer);
      window.clearTimeout(editorTimer);
    };
  }, []);
  const toggleSidebar = useCallback(
    () =>
      transitionSidebar(() =>
        setSidebarCollapsed((current) => {
          saveSidebarCollapsed(!current);
          return !current;
        }),
      ),
    [],
  );
  const {
    repository,
    connection,
    status,
    error,
    refresh,
    pendingDeletion,
    deletionError,
    undoTaskDeletion,
    retryTaskDeletion,
    deleteTask,
    setTaskCompletion,
    updateTask,
  } = useRepository();
  const { collectionUi, changeCollection, reauthorizeCurrentCollection } =
    useCollectionGate();
  const mdbasePhase = collectionUi?.mdbase.getSnapshot().phase;
  const connectedCollectionId =
    mdbasePhase?.kind === "ready" ? mdbasePhase.collectionId : undefined;
  const {
    documents,
    views,
    discovery,
    discoveryFailure,
    unreadableViewFiles,
    refreshing: discoveringViews,
    navigationViews,
    navigationKeys,
    homeKey,
    loading: viewsLoading,
    refresh: refreshViews,
    toggleNavigationView,
    moveNavigationView,
  } = useNavigationViews();
  const navigationCounts = useNavigationTaskCounts(navigationViews);
  const reopenMoreMenu = useRef<(() => void) | null>(null);
  const {
    route,
    workspaceRoute,
    navigate,
    detailRef,
    taskOrder,
    backToSettingsOverview,
  } = useWorkspaceNavigation(reopenMoreMenu);
  const [captureOpen, setCaptureOpen] = useState(false);
  const [paletteRequest, setPaletteRequest] = useState(0);
  const openCapture = useCallback(() => {
    preloadTaskCapture();
    setCaptureOpen(true);
  }, []);
  const [viewCreationRequest, setViewCreationRequest] = useState(0);
  const [addedNotice, setAddedNotice] = useState<{
    task: TaskSummary;
    repository: typeof repository;
    route: Route;
  }>();
  const reportAdded = (task: TaskSummary) => {
    setCompletedNotice(undefined);
    setAddedNotice({ task, repository, route });
  };
  const addedTask = addedNotice?.task;
  if (
    addedNotice &&
    (addedNotice.repository !== repository ||
      addedNotice.route !== route ||
      captureOpen ||
      pendingDeletion ||
      deletionError)
  ) {
    setAddedNotice(undefined);
  }
  // The latest confirmation wins; completing replaces Task added and vice versa.
  const [completedNotice, setCompletedNotice] = useState<{
    completion: TaskCompletion;
    repository: typeof repository;
    route: Route;
  }>();
  useFeedbackView(route.page);
  const routeRef = useRef(route);
  useEffect(() => {
    routeRef.current = route;
  });
  const projectsViewKey = views?.find((view) =>
    isProjectsPresentation(view),
  )?.key;
  useEffect(
    () =>
      onProjectJump(() => {
        if (!projectsViewKey) return;
        const current = routeRef.current;
        const alreadyOnProjects =
          (current.page === "views" && current.key === projectsViewKey) ||
          (current.page === "home" && homeKey === projectsViewKey);
        if (!alreadyOnProjects)
          navigate(
            projectsViewKey === homeKey
              ? { page: "home" }
              : { page: "views", key: projectsViewKey },
          );
      }),
    [homeKey, navigate, projectsViewKey],
  );
  const timerControl = useTimerControl();
  const completionUndo = useRef<UndoEntry | undefined>(undefined);
  const undoCompletion = useCallback(
    async ({ task, occurrenceDate, advanced, completed }: TaskCompletion) => {
      const origin = routeRef.current;
      const reopened = await setTaskCompletion({
        id: task.id,
        occurrenceDate,
        completed: completed === false,
      });
      const { status } = task;
      if (advanced || reopened.status !== status)
        await updateTask(task.id, {
          ...advanced,
          ...(reopened.status !== status ? { status } : {}),
        });
      setCompletedNotice(undefined);
      if (routeRef.current === origin) focusRestoredTaskRow(task.id);
    },
    [setTaskCompletion, updateTask],
  );
  const promptStoreReview = useStoreReviewPrompt(
    route.page === "task" ||
      captureOpen ||
      status !== "ready" ||
      Boolean(error) ||
      Boolean(discoveryFailure) ||
      Boolean(pendingDeletion) ||
      Boolean(deletionError),
  );
  const reportCompleted = useCallback(
    (completion: TaskCompletion) => {
      promptStoreReview(completion);
      setAddedNotice(undefined);
      setCompletedNotice({ completion, repository, route: routeRef.current });
      completionUndo.current = {
        label: completion.task.title,
        undoNotice:
          completion.completed === false
            ? translate`Completed “${completion.task.title}”`
            : translate`Reopened “${completion.task.title}”`,
        run: () => undoCompletion(completion),
      };
      rememberUndo(completionUndo.current);
    },
    [promptStoreReview, repository, undoCompletion],
  );
  const dismissCompleted = useCallback(() => setCompletedNotice(undefined), []);
  useEffect(
    () =>
      onUndoNotice(() => {
        setAddedNotice(undefined);
        setCompletedNotice(undefined);
      }),
    [],
  );
  if (
    completedNotice &&
    (completedNotice.repository !== repository ||
      completedNotice.route !== route ||
      captureOpen ||
      pendingDeletion ||
      deletionError)
  ) {
    setCompletedNotice(undefined);
  }
  const [calendarPreferences, setCalendarPreferences] =
    useState<CalendarPreferences>(loadCalendarPreferences);
  const updateCalendarPreferences = useCallback((next: CalendarPreferences) => {
    saveCalendarPreferences(next);
    setCalendarPreferences(next);
  }, []);
  const pinchCalendarSlotHeight = useCallback((slotHeight: number) => {
    setCalendarPreferences((current) => {
      const next = { ...current, slotHeight };
      saveCalendarPreferences(next);
      return next;
    });
  }, []);
  const closeCapture = useCallback(() => setCaptureOpen(false), []);
  const viewsCatalogOpen = route.page === "views" && !route.key;

  useEffect(() => {
    if (viewsCatalogOpen) void refreshViews();
  }, [refreshViews, viewsCatalogOpen]);

  useEffect(() => {
    const shortcut = (event: KeyboardEvent) => {
      if (
        event.key.toLocaleLowerCase() !== "n" ||
        (!event.metaKey && !event.ctrlKey) ||
        event.altKey
      )
        return;
      event.preventDefault();
      openCapture();
    };
    window.addEventListener("keydown", shortcut);
    return () => window.removeEventListener("keydown", shortcut);
  }, [openCapture]);

  if (status === "opening") {
    return (
      <main className="opening-screen">
        <img alt="" src={tasknotesMarkUrl} />
        <p>
          <Trans>Opening your tasks</Trans>
        </p>
        <LoadingRows count={4} />
        <button
          className="text-action opening-change-collection"
          type="button"
          onClick={changeCollection}
        >
          <Trans>Choose a different collection</Trans>
        </button>
      </main>
    );
  }
  if (status === "error") {
    return (
      <StorageErrorScreen
        changeCollection={changeCollection}
        error={error}
        reauthorizeCurrentCollection={reauthorizeCurrentCollection}
        retry={() => void refresh().catch(() => undefined)}
      />
    );
  }

  const workspace: WorkspaceRoute =
    route.page === "task" ? workspaceRoute : route;
  const workspacePage =
    workspace.page === "home"
      ? homeKey === SCRATCHPAD_NAVIGATION_KEY
        ? "scratchpad"
        : homeKey === SEARCH_NAVIGATION_KEY
          ? "search"
          : "view"
      : workspace.page;
  if (workspacePage !== "views" && viewCreationRequest)
    setViewCreationRequest(0);
  const workspaceViewKey =
    workspacePage === "view"
      ? homeKey
      : workspace.page === "views"
        ? workspace.key
        : undefined;
  const workspaceIsNavigationView = Boolean(
    workspaceViewKey &&
    navigationViews.some((view) => view.key === workspaceViewKey),
  );
  const workspaceView = workspaceViewKey
    ? views?.find((view) => view.key === workspaceViewKey)
    : undefined;
  // A view that turns task creation off (Archive) has nothing to add to; the
  // Projects overview still offers capture for a task without a project.
  const workspaceViewRefusesCreate =
    workspaceView?.presentation?.options.create === false &&
    !isProjectsPresentation(workspaceView);
  const showGlobalCaptureFab =
    !viewsLoading &&
    !workspaceViewRefusesCreate &&
    (workspacePage === "search" ||
      workspacePage === "view" ||
      Boolean(workspacePage === "views" && workspaceViewKey));
  const showBottomNavigation =
    route.page !== "task" && !(workspace.page === "home" && viewsLoading);
  const activePage =
    workspaceViewKey && workspaceIsNavigationView
      ? `view:${workspaceViewKey}`
      : workspacePage === "views"
        ? "views"
        : workspacePage;
  const discoveryNotice = (
    <ViewDiscoveryNotice
      outcome={discovery}
      failure={discoveryFailure}
      unreadableFiles={unreadableViewFiles}
      managingViews={route.page === "views" && !route.key}
      refreshing={discoveringViews}
      onRetry={() => void refreshViews()}
      onStarterViewsAdded={refreshViews}
      onCreate={() => {
        setViewCreationRequest((request) => request + 1);
        navigate({ page: "views" });
      }}
    />
  );
  const shell = (
    <div
      className={`app-shell${sidebarCollapsed ? " sidebar-collapsed" : ""}${route.page === "task" ? " has-detail" : ""}${keyboardOccluded ? " keyboard-occluded" : ""}`}
    >
      <a
        className="skip-link"
        href="#main-content"
        onClick={
          import.meta.env.MODE === "self-hosted"
            ? (event) => {
                event.preventDefault();
                document.getElementById("main-content")?.focus();
              }
            : undefined
        }
      >
        <Trans>Skip to content</Trans>
      </a>
      <aside className="navigation-rail" aria-label={t({ message: "Primary" })}>
        <div className="rail-heading">
          {canShowAppSwitcher() ? (
            <TaskNotesAppSwitcher collectionId={connectedCollectionId} />
          ) : (
            <button
              aria-label="TaskNotes"
              title="TaskNotes"
              className="wordmark"
              type="button"
              onClick={() => navigate({ page: "home" })}
            >
              <img alt="" src={tasknotesMarkUrl} />
              <span>TaskNotes</span>
            </button>
          )}
          <button
            className="sidebar-toggle icon-action"
            type="button"
            aria-expanded={!sidebarCollapsed}
            aria-label={
              sidebarCollapsed
                ? t({ message: "Expand sidebar" })
                : t({ message: "Collapse sidebar" })
            }
            title={
              sidebarCollapsed ? t`Expand sidebar (M)` : t`Collapse sidebar (M)`
            }
            aria-keyshortcuts="Shift+M"
            onClick={toggleSidebar}
          >
            {sidebarCollapsed ? (
              <PanelLeftOpen aria-hidden="true" size={20} />
            ) : (
              <PanelLeftClose aria-hidden="true" size={20} />
            )}
          </button>
        </div>
        {collectionUi ? (
          <CollectionSwitcher
            {...collectionUi}
            className="rail-collection-switcher"
            icon="mark"
            signedOutExtra={<SelfHostedEntry />}
            variant="compact"
          />
        ) : null}
        <button
          aria-keyshortcuts="Control+N Meta+N"
          aria-label={t({ message: "New task" })}
          className="global-capture-navigation"
          title={translate`New task (Q / N / ${shortcutLabel("N")})`}
          type="button"
          onClick={openCapture}
        >
          <Plus aria-hidden="true" size={19} strokeWidth={1.8} />
          <span>
            <Trans>New task</Trans>
          </span>
          {isApplePlatform() ? <kbd>{shortcutLabel("N")}</kbd> : null}
        </button>
        <Navigation
          active={activePage}
          homeKey={homeKey}
          onMove={moveNavigationView}
          todayCounts={todayCounts}
          navigationCounts={navigationCounts}
          projects={views && !projectsViewKey ? [] : projectLinks}
          mode="desktop"
          navigationKeys={navigationKeys}
          views={views ?? []}
          onNavigate={navigate}
          onCommands={() => setPaletteRequest((request) => request + 1)}
        />
      </aside>
      <main id="main-content" className="page-surface" tabIndex={-1}>
        {route.page !== "task" ? (
          <CollectionAvailability
            onSettings={
              workspace.page === "more" && workspace.section === "collection"
                ? undefined
                : () => navigate({ page: "more", section: "collection" })
            }
          />
        ) : null}
        {route.page !== "task" ? discoveryNotice : null}
        {workspace.page === "home" &&
        discovery === "error" &&
        documents === null ? null : workspacePage === "search" ? (
          <SearchScreen
            onBack={
              workspace.page === "home"
                ? undefined
                : () => navigate({ page: "home" }, true)
            }
            onOpen={(task, order) =>
              navigate({ page: "task", id: task.id }, false, order)
            }
          />
        ) : workspacePage === "scratchpad" ? (
          <Suspense fallback={<LoadingRows />}>
            <ScratchpadScreen
              onOpenTask={(task) => navigate({ page: "task", id: task.id })}
            />
          </Suspense>
        ) : workspacePage === "import" && ImportScreen ? (
          <Suspense fallback={<LoadingRows />}>
            <ImportScreen />
          </Suspense>
        ) : workspacePage === "more" ? (
          <MoreScreen
            onImport={
              ImportScreen ? () => navigate({ page: "import" }) : undefined
            }
            calendarPreferences={calendarPreferences}
            section={workspace.page === "more" ? workspace.section : undefined}
            onCalendarPreferencesChange={updateCalendarPreferences}
            onSection={(section, replace) => {
              if (section) navigate({ page: "more", section }, replace);
              else backToSettingsOverview();
            }}
          />
        ) : workspace.page === "home" && viewsLoading ? (
          <HomeViewLoading />
        ) : workspacePage === "views" || workspacePage === "view" ? (
          <ViewsScreen
            onCalendarSlotHeightChange={pinchCalendarSlotHeight}
            onManageViews={() => navigate({ page: "views" })}
            onTaskAdded={reportAdded}
            calendarPreferences={calendarPreferences}
            documents={documents}
            creationRequest={viewCreationRequest}
            navigationViewKeys={navigationKeys}
            operational={workspaceIsNavigationView}
            views={views}
            viewKey={workspaceViewKey}
            onBack={() =>
              navigate(
                workspaceViewKey ? { page: "views" } : { page: "more" },
                true,
              )
            }
            onOpenTask={(task, occurrence, order) =>
              navigate({ page: "task", id: task.id, occurrence }, false, order)
            }
            onSearch={() =>
              navigate(
                homeKey === SEARCH_NAVIGATION_KEY
                  ? { page: "home" }
                  : { page: "search" },
              )
            }
            onOpenView={(view) =>
              navigate(
                view.key === homeKey
                  ? { page: "home" }
                  : { page: "views", key: view.key },
              )
            }
            onOpenScratchpad={() =>
              navigate(
                homeKey === SCRATCHPAD_NAVIGATION_KEY
                  ? { page: "home" }
                  : { page: "scratchpad" },
              )
            }
            onToggleNavigationView={toggleNavigationView}
            onMoveNavigationView={moveNavigationView}
            onViewsChanged={refreshViews}
          />
        ) : null}
      </main>
      {route.page === "task" ? (
        <aside
          className="detail-inspector"
          aria-label={t({ message: "Task details" })}
          tabIndex={-1}
          ref={detailRef}
        >
          <CollectionAvailability
            onSettings={() => navigate({ page: "more", section: "collection" })}
          />
          {discoveryNotice}
          <TaskScreen
            id={route.id}
            occurrenceDate={route.occurrence}
            taskOrder={taskOrder}
            onNavigate={(target, order) =>
              navigate({ page: "task", ...target }, true, order)
            }
            onBack={() => {
              if (window.history.state?.taskPanel) window.history.back();
              else navigate(workspaceRoute, true);
            }}
            onMaterialized={(task) =>
              navigate({ page: "task", id: task.id }, true)
            }
          />
        </aside>
      ) : null}
      {showBottomNavigation ? (
        <nav
          className={`bottom-navigation items-${Math.min(navigationKeys.length, 2) + 2}`}
          aria-label={t({ message: "Primary" })}
        >
          <Navigation
            active={activePage}
            collectionUi={collectionUi}
            homeKey={homeKey}
            mdbaseApps={
              canShowAppSwitcher()
                ? { collectionId: connectedCollectionId }
                : null
            }
            mode="mobile"
            navigationKeys={navigationKeys}
            views={views ?? []}
            moreMenuRef={reopenMoreMenu}
            onNavigate={navigate}
            onNavigateFromMenu={(next) =>
              navigate(next, false, undefined, true)
            }
          />
        </nav>
      ) : null}
      {route.page !== "task" && showGlobalCaptureFab ? (
        <CaptureFab
          aria-keyshortcuts="Control+N Meta+N"
          onClick={openCapture}
        />
      ) : null}
      <KeyboardLayer
        homeKey={homeKey}
        navigate={navigate}
        navigationKeys={navigationKeys}
        newTask={openCapture}
        toggleSidebar={toggleSidebar}
        paletteRequest={paletteRequest}
        route={route}
        timers={timerControl}
        views={views ?? []}
      />
      <RunningTimerNotice
        control={timerControl}
        onOpen={(id) => navigate({ page: "task", id })}
      />
      <GlobalTaskCapture
        onAdded={reportAdded}
        open={captureOpen}
        onClose={closeCapture}
        onOpenTask={(task) => navigate({ page: "task", id: task.id })}
      />
      <TaskAddedNotice
        repository={repository}
        onUndo={(task) => deleteTask(task.id)}
        task={!pendingDeletion && !deletionError ? addedTask : undefined}
        onDismiss={() => setAddedNotice(undefined)}
        onOpen={(task) => navigate({ page: "task", id: task.id })}
        aboveMobileControls={
          route.page !== "task" &&
          (showBottomNavigation || showGlobalCaptureFab)
        }
      />
      <UndoFeedback
        aboveMobileControls={
          route.page !== "task" &&
          (showBottomNavigation || showGlobalCaptureFab)
        }
        hidden={Boolean(addedTask || completedNotice)}
        paused={Boolean(pendingDeletion)}
        repository={repository}
      />
      <ReminderForegroundNotice
        aboveMobileControls={
          route.page !== "task" &&
          (showBottomNavigation || showGlobalCaptureFab)
        }
        onOpenTask={(id) => navigate({ page: "task", id })}
        onOpenTasks={() => navigate({ page: "home" })}
      />
      <ReminderDeliveryBanner
        aboveMobileControls={
          route.page !== "task" &&
          (showBottomNavigation || showGlobalCaptureFab)
        }
      />
      <TaskCompletedNotice
        completion={completedNotice?.completion}
        aboveMobileControls={
          route.page !== "task" &&
          (showBottomNavigation || showGlobalCaptureFab)
        }
        onDismiss={dismissCompleted}
        onUndo={async (completion) => {
          await undoCompletion(completion);
          if (completionUndo.current) forgetUndo(completionUndo.current);
        }}
      />
      <FeedbackNotice>
        <DeletionFeedback
          aboveMobileControls={
            route.page !== "task" &&
            (showBottomNavigation || showGlobalCaptureFab)
          }
          error={deletionError}
          pendingDeletion={pendingDeletion}
          onRetry={retryTaskDeletion}
          onUndo={undoTaskDeletion}
        />
      </FeedbackNotice>
    </div>
  );
  return (
    <ReminderDeliveryProvider
      listen
      onReminderOpened={() => navigate({ page: "home" }, true)}
    >
      <WorkspaceFeedback
        aboveMobileControls={
          route.page !== "task" &&
          (showBottomNavigation || showGlobalCaptureFab)
        }
      >
        <CollectionWriteStatus
          repository={repository}
          connection={connection}
          onReviewCollection={() =>
            navigate({ page: "more", section: "collection" })
          }
          onReview={(target) => {
            // An editor already showing this record presents its own resolution.
            if (requestRecordWriteReview(target)) return;
            navigate(
              target.kind === "task"
                ? { page: "task", id: target.id }
                : target.kind === "source"
                  ? { page: "views" }
                  : { page: "scratchpad" },
            );
          }}
        >
          <TaskCompletionReportContext.Provider value={reportCompleted}>
            <TaskSelectionProvider navigationKey={JSON.stringify(route)}>
              <TaskRowRelationsProvider>{shell}</TaskRowRelationsProvider>
            </TaskSelectionProvider>
          </TaskCompletionReportContext.Provider>
        </CollectionWriteStatus>
      </WorkspaceFeedback>
    </ReminderDeliveryProvider>
  );
}

export function ViewDiscoveryNotice({
  outcome,
  failure = null,
  unreadableFiles = [],
  managingViews = false,
  refreshing,
  onRetry,
  onCreate,
  onStarterViewsAdded,
}: {
  outcome: "loading" | "ok" | "empty" | "error";
  failure?: ViewDiscoveryFailure | null;
  /** Files discovery skipped (whether they hold views is unknown); named
   * instead of the empty-views notice. */
  unreadableFiles?: readonly UnreadableViewFile[];
  managingViews?: boolean;
  refreshing: boolean;
  onRetry(): void;
  onCreate(): void;
  /** Present only where the person can explicitly add the starter views. */
  onStarterViewsAdded?(): Promise<void>;
}) {
  const waitingForComputer = useContext(WaitingForComputerContext);
  if (waitingForComputer && outcome === "error") return null;
  if (
    (outcome === "empty" || (outcome === "ok" && managingViews)) &&
    unreadableFiles.length
  )
    return <UnreadableViewsNotice files={unreadableFiles} />;
  if (outcome === "empty" && onStarterViewsAdded)
    return (
      <EmptyViewsNotice
        refreshing={refreshing}
        onCreate={onCreate}
        onStarterViewsAdded={onStarterViewsAdded}
      />
    );
  if (outcome !== "error" && outcome !== "empty") return null;
  return (
    <section
      className="view-discovery-notice"
      aria-label={translate({ message: "Views availability" })}
      aria-busy={refreshing}
    >
      <p role={outcome === "error" ? "alert" : "status"}>
        {outcome !== "error"
          ? translate({ message: "No views yet." })
          : failure === "unreadable_source"
            ? translate({
                message:
                  "Couldn't load your views because a file in this collection can't be read.",
              })
            : translate({ message: "Couldn't load your views." })}
      </p>
      <button
        className="text-action"
        type="button"
        disabled={refreshing}
        onClick={outcome === "error" ? onRetry : onCreate}
      >
        {outcome === "error"
          ? refreshing
            ? translate({ message: "Retrying…" })
            : translate({ message: "Retry" })
          : translate({ message: "Create a view" })}
      </button>
    </section>
  );
}

/** Discovery skipped these files: any record it cannot read, plain notes
 * included, since it cannot tell whether one held views. Every other view
 * still loaded. The notice
 * clears itself when a fixed file is rediscovered on the next data change. */
function UnreadableViewsNotice({
  files,
}: {
  files: readonly UnreadableViewFile[];
}) {
  const unreadable = files.filter(
    (file) =>
      file.reason !== "view_metadata_unavailable" ||
      file.detail !== "record_types_unresolved",
  );
  const unresolved = files.length - unreadable.length;
  return (
    <details className="view-discovery-notice view-discovery-details">
      <summary>
        {translate({ message: "Views availability" })} ({files.length})
      </summary>
      {unresolved > 0 && (
        <p role="status">
          {translate`Files skipped because their types could not be resolved: ${unresolved}. Check the type definitions if these files contain views.`}
        </p>
      )}
      {unreadable.length > 0 && (
        <>
          <p role="status">
            {plural(unreadable.length, {
              1: "Couldn't read this file, so any views in it aren't shown:",
              other:
                "Couldn't read # files, so any views in them aren't shown:",
            })}
          </p>
          <ul className="view-discovery-sources">
            {unreadable.map(({ path, reason, detail }) => (
              <li key={path}>
                <span translate="no">{path}</span>
                {" — "}
                {detail === "base_raw_frontmatter_unavailable" ? (
                  translate({
                    message: "Check that the file's YAML frontmatter is valid.",
                  })
                ) : (
                  <span translate="no">{detail || reason}</span>
                )}
              </li>
            ))}
          </ul>
        </>
      )}
    </details>
  );
}

function EmptyViewsNotice({
  refreshing,
  onCreate,
  onStarterViewsAdded,
}: {
  refreshing: boolean;
  onCreate(): void;
  onStarterViewsAdded(): Promise<void>;
}) {
  const { add, adding, error } = useAddStarterViews(onStarterViewsAdded);
  return (
    <section
      className="view-discovery-notice"
      aria-label={translate({ message: "Views availability" })}
      aria-busy={refreshing || adding}
    >
      <p role="status">
        <Trans>No views yet.</Trans>
      </p>
      <button
        className="text-action"
        type="button"
        disabled={refreshing || adding}
        onClick={() => void add()}
      >
        {adding
          ? translate({ message: "Adding starter views…" })
          : translate({ message: "Add starter views" })}
      </button>
      <button
        className="text-action"
        type="button"
        disabled={refreshing || adding}
        onClick={onCreate}
      >
        <Trans>Create a view</Trans>
      </button>
      {error ? <p role="alert">{error}</p> : null}
    </section>
  );
}

function SidebarProjects({ projects }: { projects: ProjectShortcut[] }) {
  const { t } = useLingui();
  const focused = useFocusedProject();
  const tooltipId = useId();
  const [tooltip, setTooltip] = useState<{
    label: string;
    text: string;
    left: number;
    top: number;
  } | null>(null);
  if (!projects.length) return null;
  return (
    <div
      aria-label={t`Busiest projects`}
      className="navigation-project-section"
      role="group"
    >
      {projects.map(({ label, count }, index) => {
        const accessibleLabel = t`${label}, ${countLabel(count, "task")}`;
        const words = label.trim().split(/\s+/u);
        const monogram = (
          words.length > 1
            ? words
                .slice(0, 2)
                .map((word) => Array.from(word)[0])
                .join("")
            : Array.from(label.trim()).slice(0, 2).join("")
        ).toLocaleUpperCase();
        const showTooltip = (button: HTMLButtonElement) => {
          // The expanded rail already shows the name and count; only the
          // collapsed rail, which shows just the monogram, needs a tooltip.
          if (!button.closest(".sidebar-collapsed")) return;
          const bounds = button.getBoundingClientRect();
          setTooltip({
            label,
            text: accessibleLabel,
            left: bounds.right + 8,
            top: bounds.top + bounds.height / 2,
          });
        };
        return (
          <button
            // Label in name: the visible "Field research 3", described in full.
            aria-label={`${label} ${count}`}
            aria-describedby={
              tooltip?.label === label ? tooltipId : `${tooltipId}-${index}`
            }
            aria-current={focused === label ? "page" : undefined}
            className={focused === label ? "is-active" : undefined}
            key={label}
            type="button"
            onFocus={(event) => showTooltip(event.currentTarget)}
            onBlur={() => setTooltip(null)}
            onMouseEnter={(event) => showTooltip(event.currentTarget)}
            onMouseLeave={(event) => {
              if (document.activeElement !== event.currentTarget)
                setTooltip(null);
            }}
            onKeyDown={(event) => {
              if (event.key === "Escape") setTooltip(null);
            }}
            onClick={() => requestProjectJump(label)}
          >
            {/* Drawn by CSS so the monogram stays out of the visible label. */}
            <strong
              aria-hidden="true"
              className="project-monogram"
              data-monogram={monogram}
              style={{ "--project-hue": projectHue(label) } as CSSProperties}
            />
            <span>{label}</span> <small aria-hidden="true">{count}</small>
            <span hidden id={`${tooltipId}-${index}`}>
              {accessibleLabel}
            </span>
          </button>
        );
      })}
      {tooltip
        ? createPortal(
            <div
              className="project-shortcut-tooltip"
              id={tooltipId}
              role="tooltip"
              style={{ left: tooltip.left, top: tooltip.top }}
            >
              {tooltip.text}
            </div>,
            document.body,
          )
        : null}
    </div>
  );
}

const UNDO_NOTICE_MS = 10000;

/** Confirms a quiet edit with Undo; Ctrl or Cmd+Z reverses it at any time. */
function UndoFeedback({
  aboveMobileControls,
  hidden,
  paused,
  repository,
}: {
  aboveMobileControls: boolean;
  hidden: boolean;
  paused: boolean;
  repository: unknown;
}) {
  const { t } = useLingui();
  const [notice, setNotice] = useState<{
    message: string;
    entry?: UndoEntry;
  }>();
  useEffect(() => clearUndoHistory, [repository]);
  useEffect(
    () =>
      onUndoNotice((entry) =>
        setNotice({ message: entry.notice ?? entry.label, entry }),
      ),
    [],
  );
  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(undefined), UNDO_NOTICE_MS);
    return () => window.clearTimeout(timer);
  }, [notice]);
  const undo = useCallback(
    (entry: UndoEntry) => {
      const { label } = entry;
      void entry.run().then(
        () =>
          setNotice({
            message: entry.undoNotice ?? t`Undid change to “${label}”`,
          }),
        () => setNotice({ message: t`Couldn’t undo. Try again.` }),
      );
    },
    [t],
  );
  useEffect(() => {
    if (paused) return;
    const undoShortcut = (event: KeyboardEvent) => {
      if (
        event.key.toLocaleLowerCase() !== "z" ||
        (!event.metaKey && !event.ctrlKey) ||
        event.altKey ||
        event.shiftKey ||
        event.defaultPrevented ||
        isEditableTarget(event.target)
      )
        return;
      const entry = takeUndo();
      if (!entry) return;
      event.preventDefault();
      undo(entry);
    };
    window.addEventListener("keydown", undoShortcut);
    return () => window.removeEventListener("keydown", undoShortcut);
  }, [paused, undo]);
  if (!notice || hidden) return null;
  const { entry, message } = notice;
  return (
    <FeedbackNotice>
      <div
        className={`undo-toast${aboveMobileControls ? " is-above-mobile-controls" : ""}`}
        role="status"
      >
        <span>{message}</span>
        {entry ? (
          <button
            type="button"
            onClick={() => {
              forgetUndo(entry);
              undo(entry);
            }}
          >
            {t`Undo`}
          </button>
        ) : null}
      </div>
    </FeedbackNotice>
  );
}

export function DeletionFeedback({
  aboveMobileControls = false,
  error,
  pendingDeletion,
  onRetry,
  onUndo,
}: {
  aboveMobileControls?: boolean;
  error: OperationalError | null;
  pendingDeletion: {
    id: string;
    title: string;
    ids?: string[];
    outcomeUnknown?: boolean;
  } | null;
  onRetry(): Promise<void>;
  onUndo(): Promise<void>;
}) {
  const { t } = useLingui();
  useEffect(() => {
    if (!pendingDeletion || pendingDeletion.outcomeUnknown) return;
    const undoShortcut = (event: KeyboardEvent) => {
      if (
        event.key.toLocaleLowerCase() !== "z" ||
        (!event.metaKey && !event.ctrlKey) ||
        event.altKey ||
        event.shiftKey ||
        isEditableTarget(event.target)
      )
        return;
      event.preventDefault();
      void onUndo().catch(() => undefined);
    };
    window.addEventListener("keydown", undoShortcut);
    return () => window.removeEventListener("keydown", undoShortcut);
  }, [onUndo, pendingDeletion]);

  if (error)
    return (
      <DeletionRecoveryNotice
        aboveMobileControls={aboveMobileControls}
        error={error}
        outcomeUnknown={pendingDeletion?.outcomeUnknown ?? false}
        title={pendingDeletion?.title}
        onRetry={pendingDeletion ? onRetry : undefined}
        onUndo={pendingDeletion ? onUndo : undefined}
      />
    );
  if (!pendingDeletion) return null;
  const positionClass = aboveMobileControls ? " is-above-mobile-controls" : "";
  return (
    <>
      <p aria-atomic="true" className="visually-hidden" role="status">
        {pendingDeletion.ids && pendingDeletion.ids.length > 1
          ? t`${pendingDeletion.ids.length} tasks scheduled for deletion. Undo is available for 30 seconds.`
          : t`Deleted “${pendingDeletion.title}”. Undo is available for 30 seconds.`}
      </p>
      <div className={`undo-toast${positionClass}`}>
        <span>
          {pendingDeletion.ids && pendingDeletion.ids.length > 1
            ? t`${pendingDeletion.ids.length} tasks scheduled for deletion`
            : t`Deleted “${pendingDeletion.title}”`}
        </span>
        <button
          aria-keyshortcuts="Control+Z Meta+Z"
          type="button"
          onClick={() => void onUndo().catch(() => undefined)}
        >
          <Trans>Undo</Trans>
        </button>
      </div>
    </>
  );
}

function DeletionRecoveryNotice({
  aboveMobileControls,
  error,
  outcomeUnknown,
  title,
  onRetry,
  onUndo,
}: {
  aboveMobileControls: boolean;
  error: OperationalError;
  outcomeUnknown: boolean;
  title?: string;
  onRetry?: () => Promise<void>;
  onUndo?: () => Promise<void>;
}) {
  const { t } = useLingui();
  const headingId = useId();
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const positionClass = aboveMobileControls ? " is-above-mobile-controls" : "";
  return (
    <section
      aria-labelledby={headingId}
      className={`deletion-recovery-notice${positionClass}`}
    >
      <header>
        <h2 id={headingId}>
          {outcomeUnknown || import.meta.env.MODE === "self-hosted"
            ? t({ message: "Deletion needs review" })
            : t({ message: "Deletion waiting" })}
        </h2>
        {title ? (
          <p>
            {outcomeUnknown
              ? t`TaskNotes could not confirm whether “${title}” was deleted.`
              : t`“${title}” is still in the collection.`}
          </p>
        ) : null}
      </header>
      <OperationErrorNotice
        action={t({ message: "The deletion" })}
        message={error}
        recovery={
          onRetry
            ? outcomeUnknown
              ? t({
                  message:
                    "Retry checks the saved request without sending a new deletion. Discard requires confirmation and disconnects this collection.",
                })
              : t({ message: "Retry, or undo to restore the task here." })
            : import.meta.env.MODE === "self-hosted"
              ? t({ message: "Check the collection before trying again." })
              : t({ message: "The task remains in the collection. Try again." })
        }
      />
      {onRetry && onUndo ? (
        <div className="deletion-recovery-actions">
          <button
            className="retry-deletion-action"
            type="button"
            onClick={() => void onRetry().catch(() => undefined)}
          >
            <Trans>Retry</Trans>
          </button>
          {outcomeUnknown && confirmDiscard ? (
            <>
              <p>
                <Trans>
                  Discarding removes all saved recovery and disconnects this
                  collection. It does not reverse a deletion that may have
                  completed.
                </Trans>
              </p>
              <button
                type="button"
                onClick={() => void onUndo().catch(() => undefined)}
              >
                <Trans>Confirm discard and disconnect</Trans>
              </button>
              <button type="button" onClick={() => setConfirmDiscard(false)}>
                <Trans>Keep saved recovery</Trans>
              </button>
            </>
          ) : (
            <button
              aria-keyshortcuts={
                outcomeUnknown ? undefined : "Control+Z Meta+Z"
              }
              type="button"
              onClick={() =>
                outcomeUnknown
                  ? setConfirmDiscard(true)
                  : void onUndo().catch(() => undefined)
              }
            >
              {outcomeUnknown
                ? t({ message: "Discard recovery" })
                : t({ message: "Undo" })}
            </button>
          )}
        </div>
      ) : null}
    </section>
  );
}

export function StorageErrorScreen({
  changeCollection,
  error,
  reauthorizeCurrentCollection,
  retry,
}: {
  changeCollection(): void;
  error: Error | null;
  reauthorizeCurrentCollection(): void;
  retry(): void;
}) {
  useI18n();
  const authorizationExpired =
    import.meta.env.MODE !== "self-hosted" && isAuthorizationError(error);
  return (
    <main className="opening-screen storage-error">
      {authorizationExpired ? null : (
        <ReportFailure code="source_open_failed" />
      )}
      <img alt="" src={tasknotesMarkUrl} />
      <h1>
        {authorizationExpired
          ? translate({ message: "Review TaskNotes’ access" })
          : translate({ message: "TaskNotes could not open." })}
      </h1>
      <p>
        {authorizationExpired
          ? translate({
              message:
                "TaskNotes needs your approval in mdbase again before it can open this collection.",
            })
          : error instanceof DuplicatePortableTaskIdentityError
            ? error.message
            : translate({
                message: "The collection is unavailable right now.",
              })}
      </p>
      <div className="welcome-actions">
        {authorizationExpired ? (
          <button
            className="outline-action"
            type="button"
            onClick={reauthorizeCurrentCollection}
          >
            <Trans>Review access</Trans>
          </button>
        ) : (
          <button className="outline-action" type="button" onClick={retry}>
            <Trans>Try again</Trans>
          </button>
        )}
        <button
          className="text-action"
          type="button"
          onClick={changeCollection}
        >
          <Trans>Choose a different collection</Trans>
        </button>
      </div>
      <FeedbackButton className="failure-feedback" topic="problem" />
    </main>
  );
}

function HomeViewLoading() {
  return (
    <section
      aria-busy="true"
      aria-labelledby="home-view-loading-title"
      className="screen views-screen view-detail"
    >
      <header className="view-header operational">
        <div>
          <h1 id="home-view-loading-title">
            <Trans>Opening your view</Trans>
          </h1>
          <small>
            <Trans>Restoring your home view</Trans>
          </small>
        </div>
      </header>
      <LoadingRows count={6} />
    </section>
  );
}

function MenuCollectionItem({
  collectionUi,
  onChoose,
}: {
  collectionUi: CollectionUiOptions;
  onChoose(): void;
}) {
  const { view } = useCollectionUi(collectionUi);
  const name = view.current?.name;
  return (
    <button
      className="navigation-menu-collection"
      role="menuitem"
      type="button"
      onClick={onChoose}
    >
      <Library aria-hidden="true" size={19} strokeWidth={1.7} />
      <span>
        {name ? <strong>{name}</strong> : null}
        <small>
          <Trans>Switch collection</Trans>
        </small>
      </span>
    </button>
  );
}

export function Navigation({
  active,
  collectionUi,
  homeKey,
  mdbaseApps,
  mode,
  navigationKeys,
  views,
  moreMenuRef,
  onNavigate,
  onNavigateFromMenu = onNavigate,
  onMove,
  onCommands,
  todayCounts,
  navigationCounts,
  projects = [],
}: {
  active: string;
  /** Phones reach the collection from More; the desktop rail has its own switcher. */
  collectionUi?: CollectionUiOptions | null;
  homeKey?: string;
  /** Phones open the mdbase apps from More; the desktop rail's wordmark opens them there. */
  mdbaseApps?: { collectionId?: string | null } | null;
  mode: "desktop" | "mobile";
  navigationKeys: string[];
  views: TaskView[];
  moreMenuRef?: RefObject<(() => void) | null>;
  onNavigate(route: Route): void;
  onNavigateFromMenu?(route: Route): void;
  onMove?(key: string, direction: -1 | 1): void;
  onCommands?(): void;
  todayCounts?: TodayTaskCounts | null;
  navigationCounts?: NavigationCounts | null;
  projects?: ProjectShortcut[];
}) {
  const { t } = useLingui();
  const navigationEntries: {
    key: string;
    navigationKey: string;
    label: string;
    icon: LucideIcon;
    route: Route;
    shortcut?: string;
    today?: boolean;
    kind?: ReturnType<typeof starterViewKind>;
  }[] = [];
  for (const key of navigationKeys) {
    if (key === SCRATCHPAD_NAVIGATION_KEY) {
      navigationEntries.push({
        shortcut: "g s",
        key: "scratchpad",
        navigationKey: key,
        label: t({ message: "Scratchpad" }),
        icon: FilePenLine,
        route: key === homeKey ? { page: "home" } : { page: "scratchpad" },
      });
      continue;
    }
    if (key === SEARCH_NAVIGATION_KEY) {
      navigationEntries.push({
        shortcut: "/",
        key: "search",
        navigationKey: key,
        label: t({ message: "Search" }),
        icon: Search,
        route: key === homeKey ? { page: "home" } : { page: "search" },
      });
      continue;
    }
    const view = views.find((candidate) => candidate.key === key);
    if (view)
      navigationEntries.push({
        shortcut: viewNavigationShortcut(view),
        today: starterViewKind(view) === "today",
        kind: starterViewKind(view),
        key: `view:${view.key}`,
        navigationKey: key,
        label: view.name,
        icon: taskViewIcon(view),
        route:
          view.key === homeKey
            ? { page: "home" }
            : { page: "views", key: view.key },
      });
  }
  const reorder = useSidebarReorder(
    navigationEntries.map((entry) => entry.navigationKey),
    mode === "desktop" ? onMove : undefined,
  );
  const visibleViews = navigationEntries.slice(0, 3);
  const additionalViews = navigationEntries.slice(visibleViews.length);
  const hiddenNavigationViewActive = additionalViews.some(
    (view) => active === view.key,
  );
  const items = visibleViews;
  const [menuPosition, setMenuPosition] = useState<{
    left: number;
    top: number;
  } | null>(null);
  const menuId = useId();
  const menuRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const [appsOpen, setAppsOpen] = useState(false);
  /** False while More hands focus to the apps menu instead of its own button. */
  const restoreMenuFocusRef = useRef(true);

  useOverlay({
    open: Boolean(menuPosition),
    rootRef: menuRef,
    returnFocusRef: triggerRef,
    restoreFocusRef: restoreMenuFocusRef,
    dismissOnTab: "always",
    onDismiss: closeMenu,
    initialFocus: () =>
      menuRef.current?.querySelector<HTMLButtonElement>("[role='menuitem']") ??
      null,
  });
  const exitingMenu = useExitingValue(menuPosition);
  const shownMenuPosition = exitingMenu.value;
  const menuPresent = usePresence(
    Boolean(menuPosition),
    menuRef,
    exitingMenu.clear,
  );
  useEffect(() => {
    if (!menuPosition) return;
    window.addEventListener("resize", closeMenu);
    return () => window.removeEventListener("resize", closeMenu);
  }, [menuPosition]);

  function openMenu() {
    if (appsOpen) {
      setAppsOpen(false);
      return;
    }
    if (menuPosition) {
      closeMenu();
      return;
    }
    restoreMenuFocusRef.current = true;
    const rect = triggerRef.current?.getBoundingClientRect();
    const width = Math.min(236, innerWidth - 16);
    const height = Math.min(
      (additionalViews.length + (collectionUi ? 3 : 2) + (mdbaseApps ? 1 : 0)) *
        46 +
        16,
      innerHeight - 96,
    );
    const left =
      mode === "mobile"
        ? Math.max(
            8,
            Math.min(
              (rect?.left ?? innerWidth / 2) +
                (rect?.width ?? 0) / 2 -
                width / 2,
              innerWidth - width - 8,
            ),
          )
        : Math.min((rect?.right ?? 190) + 8, innerWidth - width - 8);
    const top =
      mode === "mobile"
        ? Math.max(8, (rect?.top ?? innerHeight) - height - 8)
        : Math.max(8, Math.min(rect?.top ?? 80, innerHeight - height - 8));
    setMenuPosition({ left, top });
  }

  function closeMenu() {
    setMenuPosition(null);
  }

  useImperativeHandle(moreMenuRef, () => () => {
    if (!menuPosition) openMenu();
  });

  function choose(route: Route) {
    closeMenu();
    onNavigateFromMenu(route);
  }

  function openApps() {
    restoreMenuFocusRef.current = false;
    closeMenu();
    setAppsOpen(true);
  }

  function renderDestination(entry: (typeof navigationEntries)[number]) {
    const {
      key,
      navigationKey,
      label,
      icon: Icon,
      route,
      shortcut,
      today,
    } = entry;
    const count =
      entry.kind === "inbox" && navigationCounts?.inboxByView
        ? navigationCounts.inboxByView[navigationKey]
        : entry.kind === "inbox" || entry.kind === "upcoming"
          ? navigationCounts?.[entry.kind]
          : null;
    const counts =
      mode !== "desktop"
        ? null
        : today
          ? todayCounts
          : count != null
            ? { total: count, overdue: 0 }
            : null;
    const accessibleLabel = counts
      ? counts.overdue
        ? t`${label}, ${countLabel(counts.total, "task")}, ${counts.overdue} overdue`
        : t`${label}, ${countLabel(counts.total, "task")}`
      : label;
    return (
      <button
        {...reorder.itemProps(navigationKey, label)}
        // The name starts with the visible "Today 5" (WCAG 2.5.3); the title
        // still describes the full count. Collapsed, only the icon shows.
        aria-label={counts ? `${label} ${counts.total}` : label}
        aria-current={active === key ? "page" : undefined}
        className={active === key ? "is-active" : undefined}
        key={key}
        title={
          mode === "desktop"
            ? shortcut
              ? `${accessibleLabel} (${shortcut})`
              : accessibleLabel
            : undefined
        }
        type="button"
        onClick={() => {
          clearProjectJump();
          setFocusedProject(null);
          onNavigate(route);
        }}
      >
        <Icon aria-hidden="true" size={22} strokeWidth={1.7} />
        <span>{label}</span>{" "}
        {mode === "desktop" && (today || counts) ? (
          <small
            aria-hidden="true"
            className={`navigation-count${counts ? "" : " is-unknown"}`}
          >
            {counts?.overdue ? <ClockAlert size={13} /> : null}
            {counts?.total ?? "0"}
          </small>
        ) : null}
      </button>
    );
  }

  return (
    <>
      {mode === "desktop" ? (
        <div className="navigation-destinations">
          {items.map(renderDestination)}
          <SidebarProjects projects={projects} />
          <div
            aria-label={t({ message: "Views" })}
            className="navigation-view-section"
            role="group"
          >
            {additionalViews.map(renderDestination)}
          </div>
        </div>
      ) : (
        <>
          {items.map(renderDestination)}
          <button
            aria-controls={menuPosition ? menuId : undefined}
            aria-current={
              active === "views" ||
              active === "more" ||
              hiddenNavigationViewActive
                ? "page"
                : undefined
            }
            aria-expanded={Boolean(menuPosition) || appsOpen}
            aria-haspopup="menu"
            className={
              active === "views" ||
              active === "more" ||
              hiddenNavigationViewActive
                ? "is-active"
                : undefined
            }
            ref={triggerRef}
            type="button"
            onClick={openMenu}
          >
            <Ellipsis aria-hidden="true" size={22} strokeWidth={1.7} />
            <span>
              <Trans>More</Trans>
            </span>
          </button>
          {menuPresent && shownMenuPosition
            ? createPortal(
                <div
                  aria-hidden={menuPosition ? undefined : true}
                  aria-label={t({ message: "More" })}
                  className="navigation-views-menu"
                  data-state={menuPosition ? "open" : "closed"}
                  id={menuId}
                  inert={!menuPosition}
                  ref={menuRef}
                  role="menu"
                  onKeyDown={(event) => moveMenuFocus(event, menuRef.current)}
                  style={shownMenuPosition}
                >
                  {collectionUi ? (
                    <MenuCollectionItem
                      collectionUi={collectionUi}
                      onChoose={() =>
                        choose({ page: "more", section: "collection" })
                      }
                    />
                  ) : null}
                  {mdbaseApps ? (
                    <button
                      aria-haspopup="menu"
                      role="menuitem"
                      type="button"
                      onClick={openApps}
                    >
                      <LayoutGrid
                        aria-hidden="true"
                        size={19}
                        strokeWidth={1.7}
                      />
                      <span>
                        <Trans context="More menu">mdbase apps</Trans>
                      </span>
                    </button>
                  ) : null}
                  {collectionUi || mdbaseApps ? <hr /> : null}
                  {additionalViews.map((view) => {
                    const Icon = view.icon;
                    return (
                      <button
                        aria-current={active === view.key ? "page" : undefined}
                        key={view.key}
                        role="menuitem"
                        type="button"
                        onClick={() => choose(view.route)}
                      >
                        <Icon aria-hidden="true" size={19} strokeWidth={1.7} />
                        <span>{view.label}</span>
                      </button>
                    );
                  })}
                  {additionalViews.length ? <hr /> : null}
                  <button
                    role="menuitem"
                    type="button"
                    onClick={() => choose({ page: "views" })}
                  >
                    <Columns3 aria-hidden="true" size={19} strokeWidth={1.7} />
                    <span>
                      <Trans>Views</Trans>
                    </span>
                  </button>
                  <button
                    role="menuitem"
                    type="button"
                    onClick={() => choose({ page: "more" })}
                  >
                    <Settings aria-hidden="true" size={19} strokeWidth={1.7} />
                    <span>
                      <Trans>Settings</Trans>
                    </span>
                  </button>
                </div>,
                document.body,
              )
            : null}
          {/* Outside the bottom navigation, whose tab styles would reach its rows. */}
          {mdbaseApps
            ? createPortal(
                <TaskNotesAppsMenu
                  anchorRef={triggerRef}
                  collectionId={mdbaseApps.collectionId}
                  open={appsOpen}
                  onOpenChange={setAppsOpen}
                />,
                document.body,
              )
            : null}
        </>
      )}
      {mode === "desktop" ? (
        <p aria-live="polite" className="visually-hidden">
          {reorder.announcement}
        </p>
      ) : null}
      {mode === "desktop" ? (
        <div
          aria-label={translate({ message: "Manage" })}
          className="navigation-utility"
          role="group"
        >
          <button
            aria-current={active === "views" ? "page" : undefined}
            className={
              active === "views"
                ? "navigation-views is-active"
                : "navigation-views"
            }
            aria-label={t({ message: "Views" })}
            title={t({ message: "Views" })}
            type="button"
            onClick={() => onNavigate({ page: "views" })}
          >
            <Columns3 aria-hidden="true" size={20} strokeWidth={1.7} />
            <span>
              <Trans>Views</Trans>
            </span>
          </button>
          {onCommands ? (
            <button
              aria-label={t({ message: "Quick actions" })}
              aria-keyshortcuts="Control+K Meta+K"
              className="navigation-commands"
              title={translate`Quick actions (${shortcutLabel("K")})`}
              type="button"
              onClick={onCommands}
            >
              <Command aria-hidden="true" size={20} strokeWidth={1.7} />
              <span>
                <Trans>Quick actions</Trans>
              </span>
              {isApplePlatform() ? <kbd>{shortcutLabel("K")}</kbd> : null}
            </button>
          ) : null}
          {/* Phones reach feedback from Settings → About & help instead. */}
          {mode === "desktop" ? (
            <FeedbackButton className="navigation-feedback" />
          ) : null}
          <button
            aria-current={active === "more" ? "page" : undefined}
            className={active === "more" ? "is-active" : undefined}
            aria-label={t({ message: "Settings" })}
            title={t({ message: "Settings" })}
            type="button"
            onClick={() => onNavigate({ page: "more" })}
          >
            <Settings aria-hidden="true" size={20} strokeWidth={1.7} />
            <span>
              <Trans>Settings</Trans>
            </span>
          </button>
        </div>
      ) : null}
    </>
  );
}

/** A stable hue for a project, so its monogram keeps one colour. */
function projectHue(label: string): number {
  let hash = 0;
  for (const character of label)
    hash = (hash * 31 + (character.codePointAt(0) ?? 0)) % 360;
  return hash;
}
