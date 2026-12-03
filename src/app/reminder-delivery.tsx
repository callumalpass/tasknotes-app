import { t as translate } from "@lingui/core/macro";
import { App } from "@capacitor/app";
import { Capacitor } from "@capacitor/core";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";

import type { MdbaseNotificationStatus } from "../native/mdbase-notifications";
import { reconcileTaskNotifications } from "../native/notifications";
import { useCollectionGate } from "./collection-context";
import { changeNotificationLabel } from "./notification-label";
import { useRepository } from "./repository-context";

/** The notification manager loads with the first reminder check. */
let notifications:
  Promise<typeof import("../native/mdbase-notifications")> | undefined;
function loadNotifications() {
  // One shared load; a failed chunk load is retried on the next call.
  notifications ??= import("../native/mdbase-notifications").catch(
    (error: unknown) => {
      notifications = undefined;
      throw error;
    },
  );
  return notifications;
}

/** How long after its fire time a test reminder may still arrive. */
const TEST_GRACE_MS = 45_000;

/**
 * Why reminders set on tasks will not notify this device, or null when they
 * will (or when that is still being checked).
 */
export type ReminderDeliveryProblem =
  "off" | "approval" | "blocked" | "unavailable" | "error";

export type DeliveryTest =
  | { phase: "idle" }
  | { phase: "sending" }
  | { phase: "waiting"; hidden: boolean }
  | { phase: "arrived" }
  | { phase: "not_seen"; hidden: boolean }
  | { phase: "failed"; message: string };

export interface ReminderDeliveryState {
  delivers: boolean;
  status: MdbaseNotificationStatus;
  problem: ReminderDeliveryProblem | null;
  busy: boolean;
  error: string | null;
  label: string;
  test: DeliveryTest;
  /** Time of the latest reminder that arrived while TaskNotes was on screen
   * but the system did not show it (Android foreground delivery). */
  foregroundReminder: number | null;
  setEnabled(enabled: boolean): Promise<void>;
  reviewAccess(): void;
  retry(): void;
  sendTest(): Promise<void>;
  dismissForegroundReminder(): void;
}

function reminderDeliveryProblem(
  delivers: boolean,
  status: MdbaseNotificationStatus,
): ReminderDeliveryProblem | null {
  if (!delivers) return null;
  switch (status.state) {
    case "off":
      return "off";
    case "reauthorization_required":
      return "approval";
    case "denied":
      return "blocked";
    case "unavailable":
    case "not_configured":
      return "unavailable";
    case "error":
      return "error";
    case "checking":
    case "not_connected":
    case "enabled":
      return null;
  }
}

const ReminderDeliveryContext = createContext<ReminderDeliveryState | null>(
  null,
);

/** The shared reminder delivery state, or null outside a provider. */
export function useReminderDelivery(): ReminderDeliveryState | null {
  return useContext(ReminderDeliveryContext);
}

export function ReminderDeliveryProvider({
  children,
  listen = false,
  onReminderOpened,
}: {
  children: ReactNode;
  /** Receive reminder wake-ups. Exactly one mounted provider should listen. */
  listen?: boolean;
  onReminderOpened?(): void;
}) {
  const state = useReminderDeliveryState(listen, onReminderOpened);
  return (
    <ReminderDeliveryContext.Provider value={state}>
      {children}
    </ReminderDeliveryContext.Provider>
  );
}

function useReminderDeliveryState(
  listen: boolean,
  onReminderOpened: (() => void) | undefined,
): ReminderDeliveryState {
  const { collectionUi, reauthorizeCurrentCollection } = useCollectionGate();
  const mdbase = collectionUi?.mdbase;
  const { reminderAuthority, repository, refresh } = useRepository();
  const delivers = reminderAuthority !== "none";
  const [status, setStatus] = useState<MdbaseNotificationStatus>({
    state: "checking",
    optedIn: false,
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [revision, setRevision] = useState(0);
  const [test, setTest] = useState<DeliveryTest>({ phase: "idle" });
  const [foregroundReminder, setForegroundReminder] = useState<number | null>(
    null,
  );
  const busyRef = useRef(false);
  const operation = useRef(0);
  const testing = useRef(false);
  const cancelTest = useRef<(() => void) | undefined>(undefined);
  const openedRef = useRef(onReminderOpened);
  const refreshRef = useRef(refresh);
  useEffect(() => {
    openedRef.current = onReminderOpened;
    refreshRef.current = refresh;
  });

  useEffect(() => {
    if (import.meta.env.MODE === "self-hosted" || !delivers || busyRef.current)
      return;
    let active = true;
    const current = ++operation.current;
    void loadNotifications()
      .then(({ mdbaseNotifications }) => mdbaseNotifications.status())
      .then((next) => {
        if (active && current === operation.current) {
          setStatus(next);
          setError(null);
        }
      })
      .catch((reason: unknown) => {
        if (active && current === operation.current) {
          setStatus((value) => ({ ...value, state: "error" }));
          setError(reason instanceof Error ? reason.message : String(reason));
        }
      });
    return () => {
      active = false;
    };
  }, [delivers, revision]);

  useEffect(() => {
    if (!delivers) return;
    const recheck = () => {
      if (!busyRef.current) setRevision((value) => value + 1);
    };
    const onVisibility = () => {
      if (document.visibilityState === "visible") recheck();
    };
    document.addEventListener("visibilitychange", onVisibility);
    const listener = Capacitor.isNativePlatform()
      ? App.addListener("appStateChange", ({ isActive }) => {
          if (isActive) recheck();
        }).catch(() => null)
      : null;
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      void listener?.then((handle) => handle?.remove()).catch(() => undefined);
    };
  }, [delivers]);

  // A collection can become ready after the foreground check, and approval
  // can grant timers to an already open connection. Recheck on SDK updates.
  const awaitingConnection =
    status.state === "not_connected" ||
    status.state === "reauthorization_required";
  useEffect(() => {
    if (!delivers || !awaitingConnection || !mdbase) return;
    return mdbase.subscribe(() => {
      if (!busyRef.current) setRevision((value) => value + 1);
    });
  }, [awaitingConnection, delivers, mdbase]);

  // Only collections whose reminders mdbase delivers listen for wake-ups.
  useEffect(() => {
    if (
      !listen ||
      import.meta.env.MODE === "self-hosted" ||
      reminderAuthority !== "connect"
    )
      return;
    let active = true;
    let stop: (() => void) | undefined;
    void loadNotifications()
      .then(({ mdbaseNotifications }) => {
        if (!active) return;
        stop = mdbaseNotifications.listen(({ opened }) => {
          void refreshRef.current().catch(() => undefined);
          if (opened) {
            setForegroundReminder(null);
            openedRef.current?.();
          } else if (!testing.current && showsNoForegroundNotification()) {
            setForegroundReminder(Date.now());
          }
        });
      })
      .catch(() => undefined);
    return () => {
      active = false;
      stop?.();
    };
  }, [listen, reminderAuthority]);

  const retry = useCallback(() => {
    if (busyRef.current) return;
    setStatus((value) => ({ ...value, state: "checking" }));
    setError(null);
    setRevision((value) => value + 1);
  }, []);

  const setEnabled = useCallback(
    async (enabled: boolean) => {
      if (import.meta.env.MODE === "self-hosted" || !delivers) return;
      // An older passive check must not overwrite explicit enable/disable results.
      operation.current += 1;
      busyRef.current = true;
      setBusy(true);
      setError(null);
      setTest({ phase: "idle" });
      try {
        const { mdbaseNotifications } = await loadNotifications();
        const next = enabled
          ? await mdbaseNotifications.enable()
          : await mdbaseNotifications.disable();
        setStatus(next);
        // Timers set before access was approved were skipped; schedule them now.
        if (next.state === "enabled")
          void reconcileTaskNotifications(repository, reminderAuthority).catch(
            () => undefined,
          );
      } catch (reason) {
        setError(reason instanceof Error ? reason.message : String(reason));
      } finally {
        busyRef.current = false;
        setBusy(false);
      }
    },
    [delivers, reminderAuthority, repository],
  );

  const reviewAccess = useCallback(() => {
    if (!delivers) return;
    // The collection gate delegates to the one SDK entry and checks its scope.
    reauthorizeCurrentCollection();
  }, [delivers, reauthorizeCurrentCollection]);

  const sendTest = useCallback(async () => {
    if (import.meta.env.MODE === "self-hosted" || !delivers || testing.current)
      return;
    testing.current = true;
    setTest({ phase: "sending" });
    let stopObserving: (() => void) | undefined;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    let hidden = document.visibilityState === "hidden";
    const onVisibility = () => {
      if (document.visibilityState !== "hidden" || hidden) return;
      hidden = true;
      setTest((value) =>
        value.phase === "waiting" ? { ...value, hidden: true } : value,
      );
    };
    document.addEventListener("visibilitychange", onVisibility);
    const stop = () => {
      stopObserving?.();
      clearTimeout(timeout);
      document.removeEventListener("visibilitychange", onVisibility);
      testing.current = false;
      cancelTest.current = undefined;
    };
    cancelTest.current = stop;
    const finish = (next: DeliveryTest) => {
      if (!testing.current) return;
      stop();
      setTest(next);
    };
    try {
      const { mdbaseNotifications } = await loadNotifications();
      // Observe before scheduling, so a fast delivery is not missed.
      stopObserving = mdbaseNotifications.observe(() =>
        finish({ phase: "arrived" }),
      );
      const result = await mdbaseNotifications.sendTest();
      if (!result.scheduled) {
        setStatus(result.status);
        finish({ phase: "idle" });
        return;
      }
      // A delivery observed while scheduling has already finished the test.
      if (!testing.current) return;
      setTest({ phase: "waiting", hidden });
      const wait = Math.max(0, Date.parse(result.fireAt) - Date.now());
      timeout = setTimeout(
        () => finish({ phase: "not_seen", hidden }),
        wait + TEST_GRACE_MS,
      );
    } catch (reason) {
      finish({
        phase: "failed",
        message: reason instanceof Error ? reason.message : String(reason),
      });
    }
  }, [delivers]);

  useEffect(() => () => cancelTest.current?.(), []);

  const dismissForegroundReminder = useCallback(
    () => setForegroundReminder(null),
    [],
  );

  return {
    delivers,
    status,
    problem: reminderDeliveryProblem(delivers, status),
    busy,
    error,
    label: delivers
      ? changeNotificationLabel(status)
      : translate({ message: "Not available" }),
    test,
    foregroundReminder,
    setEnabled,
    reviewAccess,
    retry,
    sendTest,
    dismissForegroundReminder,
  };
}

/**
 * Android does not display a push notification while the app is in the
 * foreground; the app receives it instead. Browsers and iOS show it anyway.
 */
function showsNoForegroundNotification(): boolean {
  return (
    Capacitor.getPlatform() === "android" &&
    document.visibilityState === "visible"
  );
}
