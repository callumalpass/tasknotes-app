import { App } from "@capacitor/app";
import { Browser } from "@capacitor/browser";
import { Capacitor } from "@capacitor/core";
import type { Mdbase } from "@mdbase-dev/sdk";
import manifest from "../generated/mdbase-app.json";
import { grantCallbackFromHandoff, nativeGrantReturnUrl } from "./grant-return";

export const TASKNOTES_NATIVE_RETURN_URL =
  "dev.tasknotes.app://auth/mdbase/callback";

export const nativeSignIn = {
  returnUrl: TASKNOTES_NATIVE_RETURN_URL,
  open: (url: string) => Browser.open({ url }),
  close: () => Browser.close(),
};

export function nativeSignInOpener() {
  const grantReturnUrl =
    Capacitor.getPlatform() === "android"
      ? nativeGrantReturnUrl(manifest)
      : null;
  return { ...nativeSignIn, ...(grantReturnUrl ? { grantReturnUrl } : {}) };
}

export function isNativeSignInReturn(value: string): boolean {
  try {
    const url = new URL(value);
    return (
      url.protocol === "dev.tasknotes.app:" &&
      url.host === "auth" &&
      url.pathname === "/mdbase/callback" &&
      !url.username &&
      !url.password &&
      !url.hash
    );
  } catch {
    return false;
  }
}

/** Warm and cold returns wake the SAME SDK owner. Sign-in URL codes are never
 * exchanged here; a Private grant's hand-off goes to the SDK flow waiting for
 * it, which checks its state and holds the only PKCE verifier. */
export function followNativeSignInReturn(
  mdbase: Mdbase,
  deliverGrant: (url: string) => Promise<void> = async (url) =>
    (await import("@mdbase-dev/sdk/app-grant")).deliverAppGrantCallback(url),
): () => void {
  const { grantReturnUrl } = nativeSignInOpener();
  let active = true;
  const returned = async (url: string) => {
    if (!active) return;
    const grant = grantReturnUrl
      ? grantCallbackFromHandoff(url, grantReturnUrl)
      : null;
    if (grant) void deliverGrant(grant).catch(() => undefined);
    else {
      if (!isNativeSignInReturn(url)) return;
      const { searchParams } = new URL(url);
      if (
        searchParams.get("state") &&
        (searchParams.get("code") || searchParams.get("error"))
      ) {
        await deliverGrant(url).catch(() => undefined);
        if (!active) return;
      }
    }
    void Browser.close().catch(() => undefined);
    mdbase.setForeground(true);
  };
  const listener = App.addListener("appUrlOpen", ({ url }) => {
    void returned(url);
  });
  void App.getLaunchUrl()
    .then((launch) => {
      if (launch) return returned(launch.url);
    })
    .catch(() => undefined);
  return () => {
    active = false;
    void listener.then((handle) => handle.remove()).catch(() => undefined);
  };
}
