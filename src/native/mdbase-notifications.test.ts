import { mdbaseError } from "@mdbase-dev/sdk";
import { describe, expect, it, vi } from "vitest";

import {
  MdbaseNotificationManager,
  mdbaseNotificationData,
  mdbaseWebPushWake,
  type MdbaseNotificationManagerOptions,
} from "./mdbase-notifications";

describe("mdbase native notifications", () => {
  it("requests permission only during explicit enablement and registers FCM", async () => {
    const fixture = manager();
    expect(await fixture.subject.status()).toEqual({
      state: "off",
      optedIn: false,
    });
    expect(fixture.messaging.requestPermissions).not.toHaveBeenCalled();
    // The SDK connection owns timer authority; no legacy capability probe.
    // No delivery grant/registration is needed merely to be connected or off.
    expect(fixture.connect.registerFcm).not.toHaveBeenCalled();

    expect(await fixture.subject.enable()).toEqual({
      state: "enabled",
      optedIn: true,
    });
    expect(fixture.messaging.requestPermissions).toHaveBeenCalledOnce();
    expect(fixture.messaging.createChannel).toHaveBeenCalledWith(
      expect.objectContaining({
        id: "mdbase-updates",
        importance: 4,
      }),
    );
    expect(fixture.connect.registerFcm).toHaveBeenCalledWith({
      token: "fcm-token",
      signal: expect.any(AbortSignal),
    });
  });

  it.each(["native", "web"] as const)(
    "bounds a stalled %s permission check and permits retry without prompting",
    async (runtime) => {
      vi.useFakeTimers();
      let finish!: (permission: { receive: string }) => void;
      const stalled = new Promise<{ receive: string }>((resolve) => {
        finish = resolve;
      });
      const check = vi
        .fn()
        .mockReturnValueOnce(stalled)
        .mockResolvedValue({ receive: "prompt" });
      const fixture = manager({
        isNative: vi.fn(() => runtime === "native"),
        webPushSupported: vi.fn(() => true),
        checkPermissions: check,
        webPushCheckPermissions: check,
      });
      try {
        const failure = expect(fixture.subject.status()).rejects.toThrow(
          "Checking notification permission timed out. Try again.",
        );
        await vi.advanceTimersByTimeAsync(10_000);
        await failure;
        expect(await fixture.subject.status()).toEqual({
          state: "off",
          optedIn: false,
        });
        expect(fixture.messaging.requestPermissions).not.toHaveBeenCalled();
        expect(fixture.webPush.requestPermissions).not.toHaveBeenCalled();
        expect(vi.getTimerCount()).toBe(0);
        finish({ receive: "granted" });
        await stalled;
        expect(
          fixture.storage.getItem("tasknotes:mdbase-notifications:v1"),
        ).toBeNull();
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it("cleans up the permission deadline when a check rejects", async () => {
    vi.useFakeTimers();
    try {
      const fixture = manager({
        checkPermissions: vi.fn().mockRejectedValue(new Error("Bridge failed")),
      });
      await expect(fixture.subject.status()).rejects.toThrow("Bridge failed");
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not start native listeners in an unconfigured build", () => {
    const fixture = manager({ isConfigured: vi.fn(() => false) });
    fixture.subject.listen(vi.fn())();
    expect(fixture.messaging.addListener).not.toHaveBeenCalled();
  });

  it("handles listener failures and removes listeners that arrive after disposal", async () => {
    const fixture = manager();
    const remove = vi.fn(async () => undefined);
    let finish!: (handle: { remove: typeof remove }) => void;
    const pending = new Promise<{ remove: typeof remove }>((resolve) => {
      finish = resolve;
    });
    fixture.messaging.addListener.mockRejectedValueOnce(
      new Error("Bridge failed"),
    );
    fixture.messaging.addListener.mockReturnValueOnce(pending);
    const dispose = fixture.subject.listen(vi.fn());
    dispose();
    finish({ remove });
    await vi.waitFor(() => expect(remove).toHaveBeenCalledOnce());
  });

  it("removes the Connect channel before deleting the local token", async () => {
    const order: string[] = [];
    const fixture = manager({
      unregisterFcm: vi.fn(async () => {
        order.push("connect");
      }),
      deleteToken: vi.fn(async () => {
        order.push("firebase");
      }),
    });
    await fixture.subject.enable();
    await fixture.subject.disable();
    expect(order).toEqual(["connect", "firebase"]);
    expect(fixture.storage.getItem("tasknotes:mdbase-notifications:v1")).toBe(
      null,
    );
  });

  it("requires renewed timer access before asking for notification permission", async () => {
    const fixture = manager({
      noTimers: vi.fn(() => true),
    });
    expect(await fixture.subject.enable()).toEqual({
      state: "reauthorization_required",
      optedIn: false,
    });
    expect(fixture.messaging.requestPermissions).not.toHaveBeenCalled();
  });

  it("reports native configuration without performing application discovery", async () => {
    const fixture = manager({
      isConfigured: vi.fn(() => false),
    });

    expect(await fixture.subject.status()).toEqual({
      state: "not_configured",
      optedIn: false,
    });
    expect(fixture.messaging.checkPermissions).not.toHaveBeenCalled();
  });

  it("reports browsers without standards-based push support as unavailable", async () => {
    const fixture = manager({
      isNative: vi.fn(() => false),
      webPushSupported: vi.fn(() => false),
    });

    expect(await fixture.subject.status()).toEqual({
      state: "unavailable",
      optedIn: false,
    });
    expect(fixture.messaging.checkPermissions).not.toHaveBeenCalled();
  });

  it("registers standards-based Web Push from an explicit browser opt-in", async () => {
    const fixture = manager({
      isNative: vi.fn(() => false),
      webPushSupported: vi.fn(() => true),
    });

    expect(await fixture.subject.status()).toEqual({
      state: "off",
      optedIn: false,
    });
    expect(await fixture.subject.enable()).toEqual({
      state: "enabled",
      optedIn: true,
    });
    expect(fixture.webPush.requestPermissions).toHaveBeenCalledOnce();
    expect(fixture.connect.registerWebPush).toHaveBeenCalledWith({
      serviceWorker: fixture.serviceWorker,
      signal: expect.any(AbortSignal),
    });
    expect(fixture.messaging.requestPermissions).not.toHaveBeenCalled();
    expect(fixture.messaging.getToken).not.toHaveBeenCalled();
  });

  it("unregisters the browser channel and push subscription on opt-out", async () => {
    const fixture = manager({
      isNative: vi.fn(() => false),
      webPushSupported: vi.fn(() => true),
    });
    await fixture.subject.enable();
    await fixture.subject.disable();
    expect(fixture.connect.unregisterWebPush).toHaveBeenCalledWith(
      fixture.serviceWorker,
      { signal: expect.any(AbortSignal) },
    );
    expect(fixture.storage.getItem("tasknotes:mdbase-notifications:v1")).toBe(
      null,
    );
  });

  it("does not contact either service when a disconnected collection was not opted in", async () => {
    const fixture = manager();
    await fixture.subject.disableIfEnabled();
    expect(fixture.connect.unregisterFcm).not.toHaveBeenCalled();
    expect(fixture.messaging.deleteToken).not.toHaveBeenCalled();
  });

  it("refreshes registration without prompting after an opted-in restart", async () => {
    const fixture = manager({
      checkPermissions: vi.fn(async () => ({ receive: "granted" })),
    });
    fixture.storage.setItem("tasknotes:mdbase-notifications:v1", "1");
    await fixture.subject.refreshRegistration();
    expect(fixture.messaging.requestPermissions).not.toHaveBeenCalled();
    expect(fixture.connect.registerFcm).toHaveBeenCalledWith({
      token: "fcm-token",
      signal: expect.any(AbortSignal),
    });
  });

  it("requires renewed approval when the grant predates manifest criteria", async () => {
    const fixture = manager({
      registerFcm: vi.fn(async () => {
        throw mdbaseError(
          "forbidden",
          "Review the updated criteria.",
          "timer_channel_reapproval_required",
        );
      }),
    });
    expect(await fixture.subject.enable()).toEqual({
      state: "reauthorization_required",
      optedIn: false,
    });
    expect(
      fixture.storage.getItem("tasknotes:mdbase-notifications:v1"),
    ).toBeNull();
  });

  it.each([
    ["timer_push_platform", "not_configured"],
    ["push_registration_missing", "reauthorization_required"],
  ])(
    "maps the SDK timer refusal %s without enabling delivery",
    async (reason, state) => {
      const fixture = manager({
        registerFcm: vi.fn(async () => {
          throw mdbaseError("forbidden", "Delivery refused.", reason);
        }),
      });
      expect(await fixture.subject.enable()).toEqual({ state, optedIn: false });
      expect(
        fixture.storage.getItem("tasknotes:mdbase-notifications:v1"),
      ).toBeNull();
    },
  );

  it("sends a test reminder through this device's reminder path", async () => {
    const fixture = manager({
      checkPermissions: vi.fn(async () => ({ receive: "granted" })),
    });
    await fixture.subject.enable();
    fixture.connect.registerFcm.mockClear();
    const before = Date.now();

    const result = await fixture.subject.sendTest();

    expect(result.scheduled).toBe(true);
    // The channel is registered again first, as a real reminder relies on it.
    expect(fixture.connect.registerFcm).toHaveBeenCalledOnce();
    expect(fixture.connect.put).toHaveBeenCalledWith(
      {
        namespace: "delivery-test",
        criterionId: "task.reminder",
        timer: {
          id: expect.stringMatching(/^test-[0-9a-f]{24}$/),
          fireAt: expect.any(String),
        },
      },
      { signal: expect.any(AbortSignal) },
    );
    const fireAt = Date.parse(
      (
        fixture.connect.put.mock.calls[0] as unknown as [
          { timer: { fireAt: string } },
        ]
      )[0].timer.fireAt,
    );
    expect(fireAt - before).toBeGreaterThanOrEqual(10_000);
    expect(fireAt - before).toBeLessThan(15_000);
  });

  it("does not send a test reminder unless reminders are on", async () => {
    const fixture = manager();
    expect(await fixture.subject.sendTest()).toEqual({
      scheduled: false,
      status: { state: "off", optedIn: false },
    });
    expect(fixture.connect.put).not.toHaveBeenCalled();
  });

  it("reports renewed approval when a test reminder's channel is refused", async () => {
    const fixture = manager({
      checkPermissions: vi.fn(async () => ({ receive: "granted" })),
    });
    await fixture.subject.enable();
    fixture.connect.registerFcm.mockImplementation(async () => {
      throw mdbaseError(
        "forbidden",
        "Review the updated criteria.",
        "timer_channel_reapproval_required",
      );
    });
    expect(await fixture.subject.sendTest()).toEqual({
      scheduled: false,
      status: { state: "reauthorization_required", optedIn: false },
    });
    expect(fixture.connect.put).not.toHaveBeenCalled();
  });

  it("lets observers see wake-ups received by the active listener", async () => {
    const fixture = manager();
    const onWake = vi.fn();
    const observer = vi.fn();
    const stopObserving = fixture.subject.observe(observer);
    fixture.subject.listen(onWake);
    await vi.waitFor(() =>
      expect(fixture.messaging.addListener).toHaveBeenCalledWith(
        "notificationReceived",
        expect.any(Function),
      ),
    );
    const received = (
      fixture.messaging.addListener.mock.calls as unknown as [
        string,
        (event: { notification: { data: unknown } }) => void,
      ][]
    ).find(([name]) => name === "notificationReceived")![1];
    const data = {
      type: "mdbase.notification",
      version: "1",
      signal_id: "signal",
      criterion_id: "task.reminder",
      cursor: "1",
    };

    received({ notification: { data } });
    stopObserving();
    received({ notification: { data } });

    expect(onWake).toHaveBeenCalledTimes(2);
    expect(observer).toHaveBeenCalledOnce();
    expect(observer).toHaveBeenCalledWith(
      expect.objectContaining({ opened: false }),
    );
  });

  it("routes only valid content-free mdbase notification data", () => {
    expect(
      mdbaseNotificationData({
        data: {
          type: "mdbase.notification",
          version: "1",
          signal_id: "signal",
          criterion_id: "task.changed",
          cursor: "42",
        },
      }),
    ).toEqual({
      version: 1,
      signalId: "signal",
      criterionId: "task.changed",
      cursor: "42",
      presentation: null,
    });
    expect(mdbaseNotificationData({ data: { path: "tasks/private.md" } })).toBe(
      null,
    );
  });

  it("routes only valid service-worker wake messages", () => {
    expect(
      mdbaseWebPushWake({
        type: "tasknotes:mdbase-notification",
        opened: true,
        notification: {
          version: 1,
          signalId: "signal",
          criterionId: "task.reminder",
          cursor: "42",
          presentation: null,
        },
      }),
    ).toEqual({
      opened: true,
      notification: {
        version: 1,
        signalId: "signal",
        criterionId: "task.reminder",
        cursor: "42",
        presentation: null,
      },
    });
    expect(
      mdbaseWebPushWake({
        type: "tasknotes:mdbase-notification",
        opened: false,
        notification: { path: "tasks/private.md" },
      }),
    ).toBeNull();
  });
});

function manager(
  overrides: Record<
    string,
    ReturnType<typeof vi.fn<(...args: never[]) => unknown>>
  > = {},
) {
  const storage = localStorage;
  storage.clear();
  const connect = {
    registerWebPush: overrides.registerWebPush ?? vi.fn(async () => ({})),
    unregisterWebPush:
      overrides.unregisterWebPush ?? vi.fn(async () => undefined),
    registerFcm: overrides.registerFcm ?? vi.fn(async () => ({})),
    unregisterFcm: overrides.unregisterFcm ?? vi.fn(async () => undefined),
    put: overrides.put ?? vi.fn(async () => ({})),
  };
  const messaging = {
    checkPermissions:
      overrides.checkPermissions ?? vi.fn(async () => ({ receive: "prompt" })),
    requestPermissions:
      overrides.requestPermissions ??
      vi.fn(async () => ({ receive: "granted" })),
    getToken: vi.fn(async () => ({ token: "fcm-token" })),
    deleteToken: overrides.deleteToken ?? vi.fn(async () => undefined),
    createChannel: vi.fn(async () => undefined),
    addListener: vi.fn(async () => ({ remove: vi.fn(async () => undefined) })),
  };
  const serviceWorker = {} as ServiceWorkerRegistration;
  const webPush = {
    isSupported: overrides.webPushSupported ?? vi.fn(() => false),
    checkPermissions:
      overrides.webPushCheckPermissions ??
      vi.fn(async () => ({ receive: "prompt" })),
    requestPermissions:
      overrides.webPushRequestPermissions ??
      vi.fn(async () => ({ receive: "granted" })),
    serviceWorker: vi.fn(async () => serviceWorker),
    addListener: vi.fn(async () => ({ remove: vi.fn(async () => undefined) })),
  };
  const subject = new MdbaseNotificationManager({
    connect: {
      connection:
        overrides.connection ??
        vi.fn(() => ({
          id: "collection",
          ...(overrides.noTimers?.() ? {} : { timers: connect }),
        })),
    },
    messaging,
    webPush,
    storage,
    isNative: overrides.isNative ?? (() => true),
    isConfigured: overrides.isConfigured ?? (() => true),
  } as unknown as MdbaseNotificationManagerOptions);
  return { subject, connect, messaging, webPush, serviceWorker, storage };
}
