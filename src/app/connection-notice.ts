import { t } from "@lingui/core/macro";
import type { MdbaseSnapshot } from "@mdbase-dev/sdk";
import {
  connectionNoticeLabels,
  type ConnectionNotice as SyncNotice,
} from "@mdbase-dev/ui/connection-notice";
import { createContext } from "react";

export type ConnectionNotice = SyncNotice | "waiting_for_computer";

export function connectionNoticeLabel(notice: ConnectionNotice): string {
  return notice === "waiting_for_computer"
    ? t({ message: "Waiting for your computer" })
    : connectionNoticeLabels[notice];
}

export function waitingForComputer(
  snapshot: Pick<MdbaseSnapshot, "selectedCollectionId" | "collections">,
): boolean {
  const availability = snapshot.collections?.find(
    (collection) => collection.collectionId === snapshot.selectedCollectionId,
  )?.availability;
  return (
    availability?.state === "unavailable" &&
    availability.reason === "device_offline"
  );
}

export const WaitingForComputerContext = createContext(false);
export const ConnectionNoticeContext = createContext<ConnectionNotice | null>(
  null,
);
