import { t as translate } from "@lingui/core/macro";
import { t, plural } from "@lingui/core/macro";
import { useLingui, Trans } from "@lingui/react/macro";
import { ChevronDown, X } from "lucide-react";
import { registerReloadParticipant } from "../pwa/reload";
import {
  lazy,
  Suspense,
  useCallback,
  useDeferredValue,
  useEffect,
  useMemo,
  useRef,
  useState,
  type RefObject,
} from "react";
import { createPortal } from "react-dom";

import {
  createViewDocument,
  emptyViewDraft,
  readViewDraft,
  removeViewFromDocument,
  updateViewDocument,
  type EditableViewDraft,
} from "../domain/view-document";
import {
  taskIdentificationFilter,
  taskNotesViewSourcePath,
} from "../domain/default-view-source";
import {
  previewViewDraft,
  type ViewDraftPreview,
} from "../domain/view-preview";
import { loadViewEditorForm } from "./view-editor-loader";
import type { ViewEditorSection } from "./view-editor-form";
import { useOverlay } from "../components/overlays/use-overlay";
import { useRepository } from "./repository-context";
import { VIEW_REFRESH_COALESCE_MS } from "./use-view-execution";

import type { TaskView, TaskViewSourceDocument } from "../domain/view";
import type { TaskSummary } from "../domain/task";
import { resolvedViewProperties } from "../domain/view-values";
import { propertyLabel } from "../i18n/view-presentation";

const ViewEditorForm = lazy(async () => ({
  default: (await loadViewEditorForm()).ViewEditorForm,
}));

export function ViewEditor({
  view,
  duplicate = false,
  confirmDelete = false,
  initialSection,
  onClose,
  onChanged,
}: {
  view?: TaskView;
  duplicate?: boolean;
  confirmDelete?: boolean;
  initialSection?: ViewEditorSection;
  onClose(): void;
  onChanged(): Promise<void>;
}) {
  const { t } = useLingui();
  const { configuration, invalidation, repository } = useRepository();
  useEffect(
    () =>
      registerReloadParticipant({
        check: () => {
          throw new Error(
            translate({
              message: "Finish or close the view editor before reloading.",
            }),
          );
        },
      }),
    [],
  );
  const [source, setSource] = useState<TaskViewSourceDocument | null>(null);
  const [draft, setDraft] = useState<EditableViewDraft | null>(null);
  const [initialFingerprint, setInitialFingerprint] = useState("");
  const [tasks, setTasks] = useState<TaskSummary[] | null>(null);
  const [currentPreview, setCurrentPreview] = useState<ViewDraftPreview | null>(
    null,
  );
  const [filterValid, setFilterValid] = useState(true);
  const [computedValid, setComputedValid] = useState(true);
  const [confirmation, setConfirmation] = useState<"discard" | "delete" | null>(
    confirmDelete ? "delete" : null,
  );
  const [status, setStatus] = useState<"loading" | "ready" | "saving">(
    "loading",
  );
  const [error, setError] = useState("");
  const editorRef = useRef<HTMLElement>(null);
  const confirmationRef = useRef<HTMLElement>(null);
  const focusedInitialEditor = useRef(false);
  const fingerprint = useMemo(() => draftFingerprint(draft), [draft]);
  const { dialect, filter, computedProperties, sort } = draft ?? {};
  const previewQuery = useMemo(
    () =>
      dialect && computedProperties && sort
        ? { dialect, filter, computedProperties, sort }
        : null,
    [dialect, filter, computedProperties, sort],
  );
  const deferredDraft = useDeferredValue(previewQuery);
  const livePreview = useMemo(
    () =>
      deferredDraft && tasks
        ? previewViewDraft(deferredDraft, tasks)
        : ({ kind: "unavailable", tasks: [] } as ViewDraftPreview),
    [deferredDraft, tasks],
  );
  const preview =
    livePreview.kind === "live" ? livePreview : (currentPreview ?? livePreview);
  const changed = draft !== null && fingerprint !== initialFingerprint;
  // A new view can be saved as it stands; only an edit is worth guarding.
  const dirty = changed || (draft !== null && source === null);

  useEffect(() => {
    let active = true;
    void Promise.resolve(
      view ? repository.readViewSource(view.source.path) : null,
    ).then(
      (loadedSource) => {
        if (!active) return;
        const loadedDraft = loadedSource
          ? readViewDraft(loadedSource, view!.id, view!.declaration)
          : emptyViewDraft("obsidian-bases");
        const next = duplicate
          ? { ...loadedDraft, name: `${loadedDraft.name} copy` }
          : loadedDraft;
        setSource(duplicate ? null : loadedSource);
        setDraft(next);
        setInitialFingerprint(draftFingerprint(next));
        setStatus("ready");
      },
      (reason) => {
        if (!active) return;
        setError(message(reason));
        setStatus("ready");
      },
    );
    return () => {
      active = false;
    };
  }, [duplicate, repository, view]);

  useEffect(() => {
    let generation = 0;
    let refreshTimer: number | undefined;
    function loadPreview() {
      const request = generation;
      void repository
        .listSummaries({ status: "all", archived: "include", limit: 50_000 })
        .then((loadedTasks) => {
          if (request === generation) setTasks(loadedTasks);
        })
        .catch(() => undefined);
      if (view && typeof repository.executeView === "function")
        void repository.executeView(view).then(
          (execution) => {
            if (request !== generation) return;
            setCurrentPreview({
              kind: "current",
              count: execution.totalCount,
              tasks: execution.rows.slice(0, 3).map(({ task }) => task),
            });
          },
          () => undefined,
        );
    }
    // A committed write and its change-feed echo can both invalidate tasks.
    // Retire earlier reads immediately, then coalesce their replacements.
    const unsubscribe = invalidation.subscribe(
      "tasks:view-editor-preview",
      () => {
        generation++;
        window.clearTimeout(refreshTimer);
        refreshTimer = window.setTimeout(loadPreview, VIEW_REFRESH_COALESCE_MS);
      },
    );
    loadPreview();
    return () => {
      unsubscribe();
      generation++;
      window.clearTimeout(refreshTimer);
    };
  }, [invalidation, repository, view]);

  useEffect(() => {
    if (!draft || !view || initialSection || focusedInitialEditor.current)
      return;
    focusedInitialEditor.current = true;
    editorRef.current?.focus();
  }, [draft, initialSection, view]);

  useEffect(() => {
    if (!changed) return;
    const beforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
    };
    window.addEventListener("beforeunload", beforeUnload);
    return () => window.removeEventListener("beforeunload", beforeUnload);
  }, [changed]);

  const requestClose = useCallback(() => {
    if (changed) {
      setConfirmation("discard");
      return;
    }
    onClose();
  }, [changed, onClose]);

  useOverlay({
    open: true,
    rootRef: editorRef,
    modal: true,
    onDismiss: () => {
      if (status !== "saving") requestClose();
    },
  });
  useOverlay({
    open: Boolean(confirmation),
    rootRef: confirmationRef,
    modal: true,
    initialFocus: () =>
      confirmationRef.current?.querySelector<HTMLElement>("button") ?? null,
    onDismiss: () => {
      if (status !== "saving") setConfirmation(null);
    },
  });

  async function save() {
    if (!draft || !draft.name.trim() || !filterValid || !computedValid) return;
    setStatus("saving");
    setError("");
    try {
      let persisted: TaskViewSourceDocument;
      if (source) {
        persisted = await repository.updateViewSource({
          path: source.path,
          ifRevision: source.revision,
          document: updateViewDocument(source, draft),
        });
      } else {
        const format =
          draft.dialect === "obsidian-bases" ? "obsidian.base" : "mdbase.view";
        persisted = await repository.createViewSource({
          format,
          name: draft.name,
          ...(format === "obsidian.base"
            ? { path: taskNotesViewSourcePath(draft.name) }
            : {}),
          document: createViewDocument(
            format,
            draft,
            taskIdentificationFilter(configuration),
          ),
        });
      }
      setSource(persisted);
      setInitialFingerprint(draftFingerprint(draft));
      onClose();
      void onChanged().catch(() => undefined);
    } catch (reason) {
      setError(message(reason));
      setStatus("ready");
    }
  }

  async function remove() {
    if (!source || !view || !draft) return;
    setConfirmation(null);
    setStatus("saving");
    setError("");
    try {
      const result = removeViewFromDocument(source, view.id, view.declaration);
      if (result.deleteSource) {
        await repository.deleteViewSource(source.path, source.revision);
      } else {
        await repository.updateViewSource({
          path: source.path,
          ifRevision: source.revision,
          document: result.document!,
        });
      }
      onClose();
      void onChanged().catch(() => undefined);
    } catch (reason) {
      setError(message(reason));
      setStatus("ready");
    }
  }

  const title =
    draft?.name.trim() ||
    (duplicate ? t`Copy ${view?.name}` : view?.name) ||
    t`New view`;
  const canSave =
    Boolean(draft?.name.trim()) &&
    filterValid &&
    computedValid &&
    status === "ready" &&
    dirty;

  return createPortal(
    <div className="view-editor-layer">
      <button
        aria-label={t({ message: "Close view editor" })}
        className="view-editor-scrim"
        disabled={status === "saving"}
        type="button"
        onClick={requestClose}
      />
      <section
        aria-labelledby="view-editor-title"
        aria-modal="true"
        aria-busy={status === "loading" || status === "saving"}
        className="view-editor"
        ref={editorRef}
        role="dialog"
        tabIndex={-1}
      >
        <header className="view-editor-header">
          <div>
            <h1 id="view-editor-title">{title}</h1>
          </div>
          <button
            aria-label={t({ message: "Close view editor" })}
            className="quiet-icon"
            disabled={status === "saving"}
            type="button"
            onClick={requestClose}
          >
            <X aria-hidden="true" size={19} />
          </button>
        </header>

        <div className="view-editor-body">
          {error ? (
            <p className="inline-error" role="alert">
              {error}
            </p>
          ) : null}
          {!draft ? (
            <ViewEditorLoading />
          ) : (
            <Suspense fallback={<ViewEditorLoading />}>
              <ViewPreview preview={preview} draft={draft} />
              <ViewEditorForm
                initialSection={initialSection}
                autoFocusName={!view || duplicate}
                configuration={configuration}
                tasks={tasks}
                draft={draft}
                repository={repository}
                sourcePath={duplicate ? undefined : source?.path}
                onChange={setDraft}
                onComputedValidityChange={setComputedValid}
                onFilterValidityChange={setFilterValid}
              />
            </Suspense>
          )}
        </div>

        <footer className="view-editor-footer">
          {view && !duplicate ? (
            <button
              className="danger-text-action"
              disabled={status === "saving"}
              type="button"
              onClick={() => setConfirmation("delete")}
            >
              <Trans>Delete view</Trans>
            </button>
          ) : (
            <span />
          )}
          <div>
            <button
              className="text-action"
              disabled={status === "saving"}
              type="button"
              onClick={requestClose}
            >
              <Trans>Cancel</Trans>
            </button>
            <button
              className="save-view-action"
              disabled={!canSave}
              type="button"
              onClick={() => void save()}
            >
              {status === "saving"
                ? t({ message: "Saving…" })
                : t({ message: "Save view" })}
            </button>
          </div>
        </footer>
        {confirmation ? (
          <ViewEditorConfirmation
            kind={confirmation}
            busy={status !== "ready"}
            containerRef={confirmationRef}
            name={draft?.name || view?.name || t`this view`}
            onCancel={() => setConfirmation(null)}
            onConfirm={() => {
              if (confirmation === "discard") onClose();
              else void remove();
            }}
          />
        ) : null}
      </section>
    </div>,
    document.body,
  );
}

function ViewPreview({
  preview,
  draft,
}: {
  preview: ViewDraftPreview;
  draft: EditableViewDraft;
}) {
  const { t } = useLingui();
  return (
    <details className="view-draft-preview">
      <summary>
        <Trans>Preview </Trans>
        <span aria-live="polite">{previewLabel(preview)}</span>
        <ChevronDown aria-hidden="true" size={16} strokeWidth={1.7} />
      </summary>
      <p className="view-preview-fields">
        {draft.properties.length ? t`Fields shown` : t`Default fields`}:{" "}
        {resolvedViewProperties(draft.properties.map((key) => ({ key })))
          .map(({ key }) => propertyLabel(key))
          .join(", ")}
      </p>
      {preview.tasks.length ? (
        <ol aria-label={t({ message: "Preview tasks" })}>
          {preview.tasks.map((task) => (
            <li key={task.id}>{task.title}</li>
          ))}
        </ol>
      ) : preview.kind === "live" ? (
        <p className="view-preview-empty">
          <Trans>No tasks match this draft.</Trans>
        </p>
      ) : null}
    </details>
  );
}

function previewLabel(preview: ViewDraftPreview): string {
  if (preview.kind === "unavailable")
    return t({ message: "Preview updates after saving" });
  const count = preview.count ?? 0;
  return preview.kind === "live"
    ? plural(count, {
        0: "# tasks match this draft",
        one: "# task match this draft",
        other: "# tasks match this draft",
      })
    : plural(count, {
        0: "# tasks currently in this view",
        one: "# task currently in this view",
        other: "# tasks currently in this view",
      });
}

function ViewEditorConfirmation({
  kind,
  busy,
  containerRef,
  name,
  onCancel,
  onConfirm,
}: {
  kind: "discard" | "delete";
  busy: boolean;
  containerRef: RefObject<HTMLElement | null>;
  name: string;
  onCancel(): void;
  onConfirm(): void;
}) {
  const { t } = useLingui();
  const deleting = kind === "delete";
  return (
    <div className="view-editor-confirmation-layer">
      <button
        aria-label={t({ message: "Cancel confirmation" })}
        className="view-editor-confirmation-scrim"
        type="button"
        onClick={onCancel}
      />
      <section
        aria-labelledby="view-editor-confirmation-title"
        className="view-editor-confirmation"
        ref={containerRef}
        role="alertdialog"
      >
        <h2 id="view-editor-confirmation-title">
          {deleting ? t`Delete “${name}”?` : t({ message: "Discard changes?" })}
        </h2>
        <p>
          {deleting
            ? t({
                message:
                  "This removes the saved view only. Your tasks won’t be deleted.",
              })
            : t({ message: "Your changes to this view have not been saved." })}
        </p>
        <div>
          <button className="text-action" type="button" onClick={onCancel}>
            {deleting
              ? t({ message: "Cancel" })
              : t({ message: "Keep editing" })}
          </button>
          <button
            className="danger-outline-action"
            disabled={busy}
            type="button"
            onClick={onConfirm}
          >
            {deleting
              ? t({ message: "Delete view" })
              : t({ message: "Discard changes" })}
          </button>
        </div>
      </section>
    </div>
  );
}

function ViewEditorLoading() {
  const { t } = useLingui();
  return (
    <div
      aria-label={t({ message: "Opening view editor" })}
      className="view-editor-loading"
    >
      <span />
      <span />
      <span />
    </div>
  );
}

function draftFingerprint(draft: EditableViewDraft | null): string {
  if (!draft) return "";
  return JSON.stringify({
    name: draft.name,
    renderer: draft.renderer,
    filter: draft.filter,
    computedProperties: draft.computedProperties,
    properties: draft.properties,
    sort: draft.sort,
    groupProperty: draft.groupProperty,
    groupDirection: draft.groupDirection,
    options: draft.options,
  });
}

function message(reason: unknown): string {
  return reason instanceof Error ? reason.message : String(reason);
}
