import { useLingui, Trans } from "@lingui/react/macro";
import { Ellipsis } from "lucide-react";
import { useRef, useState, type ReactNode } from "react";
import { useOverlay } from "./overlays/use-overlay";

/** Native disclosure containing ordinary buttons, not a partially implemented ARIA menu. */
export function ViewOptions({
  children,
  label,
  icon,
  onManageViews,
}: {
  children: ReactNode;
  label?: string;
  icon?: ReactNode;
  onManageViews?(): void;
}) {
  const { t } = useLingui();
  const name = label ?? t({ message: "View options" });
  const ref = useRef<HTMLDetailsElement>(null);
  const summaryRef = useRef<HTMLElement>(null);
  const [open, setOpen] = useState(false);
  useOverlay({
    open,
    rootRef: ref,
    returnFocusRef: summaryRef,
    onDismiss: () => ref.current?.removeAttribute("open"),
  });
  return (
    <details
      className="view-options"
      ref={ref}
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary aria-label={name} ref={summaryRef} title={name}>
        {icon ?? <Ellipsis aria-hidden="true" size={20} />}
      </summary>
      <div
        className="view-options-panel"
        onClick={(event) => {
          if ((event.target as HTMLElement).closest("button")) {
            ref.current?.removeAttribute("open");
            summaryRef.current?.focus();
          }
        }}
      >
        {children}
        {onManageViews ? (
          <button type="button" onClick={onManageViews}>
            {/* Keeps the label in the column the options above share. */}
            <span aria-hidden="true" className="layout-option-space" />
            <Trans>Manage views</Trans>
          </button>
        ) : null}
      </div>
    </details>
  );
}
