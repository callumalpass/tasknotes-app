import { t as translate } from "@lingui/core/macro";
import { useLingui, Trans } from "@lingui/react/macro";
import {
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type FormEvent,
  type KeyboardEvent,
} from "react";
import { registerReloadParticipant } from "../pwa/reload";

import {
  activeCaptureToken,
  applyCaptureSuggestion,
  captureSuggestionText,
  captureSuggestionRequest,
  captureTriggers,
  configuredCaptureSuggestions,
  linkCapturedProjects,
} from "../domain/capture-autosuggest";
import {
  currentCaptureHighlights,
  reflectedCaptureHighlights,
} from "../domain/capture-highlights";
import { preloadTaskCapture, taskCapturePreview } from "../domain/task-capture";
import {
  CaptureSession,
  type CaptureFollowUp as TaskCaptureFollowUp,
} from "../application/capture-session";
export type { CaptureFollowUp as TaskCaptureFollowUp } from "../application/capture-session";
import {
  combineTaskDateTime,
  formatTaskDate as formatDate,
  taskDatePart,
  taskTimePart,
  todayString,
} from "../domain/task";
import { recurrenceLabel } from "../i18n/presentation";
import { successFeedback } from "../native/feedback";
import { ArrowUp, Circle, Flag, X } from "lucide-react";

import { DependencyEditor } from "./dependency-editor";
import { MultiValueField } from "./multi-value-field";
import { OperationErrorNotice } from "./operation-error-notice";
import { RecurrenceField } from "./recurrence-field";
import {
  TaskNotesDateTimeField,
  TaskNotesSelectField,
} from "./tasknotes-controls";

import type { CreateTaskInput, Task, TaskSummary } from "../domain/task";
import type { TaskCreateIntent } from "../application/ports/task-repository";
import type { TaskCollectionConfiguration } from "../domain/task-configuration";
import { linkDisplayLabel } from "../domain/completion";
import type {
  FieldCompletion,
  FieldCompletionRequest,
} from "../domain/completion";

const emptyDefaults: Partial<CreateTaskInput> = {};
type CaptureDetailSection = "timing" | "organize" | "repeat" | "notes";

const FOLLOW_UP_MS = 12000;

export function TaskCapture({
  configuration,
  createTask,
  completeField,
  defaults,
  placeholder = translate({
    message: "What needs doing?",
  }),
  showGuide = false,
  retainFocusAfterCreate = false,
  externalSubmit = false,
  focusRequest,
  onCreated,
  onOpenCreated,
  session: providedSession,
  onAccepted,
}: {
  configuration: TaskCollectionConfiguration;
  createTask(input: CreateTaskInput, intent?: TaskCreateIntent): Promise<Task>;
  completeField?(request: FieldCompletionRequest): Promise<FieldCompletion[]>;
  defaults?: Partial<CreateTaskInput>;
  placeholder?: string;
  showGuide?: boolean;
  retainFocusAfterCreate?: boolean;
  externalSubmit?: boolean;
  focusRequest?: number;
  onCreated?(task: TaskSummary): Promise<TaskCaptureFollowUp | void>;
  onOpenCreated?(task: TaskSummary): void;
  session?: CaptureSession;
  onAccepted?(task: TaskSummary, version: number): void;
}) {
  const { t } = useLingui();
  const formatTaskDate = (value: string) =>
    formatDate(
      value,
      todayString(new Date(), configuration.timezone),
      configuration.timezone,
    );
  const [localSession] = useState(() => new CaptureSession());
  const session = providedSession ?? localSession;
  const snapshot = useSyncExternalStore(session.subscribe, session.getSnapshot);
  useEffect(
    () =>
      registerReloadParticipant({
        check: () => {
          const current = session.getSnapshot();
          if (current.text.trim() || current.status === "submitting")
            throw new Error(
              translate({
                message:
                  "Finish or discard the task you are adding before reloading.",
              }),
            );
        },
      }),
    [session],
  );
  const { text, parsedText, result, parsing, pendingTitle, error, accepted } =
    snapshot;
  const capturing = snapshot.status === "submitting";
  const warning = accepted?.task.operationWarnings
    ?.map(cleanTemplateWarning)
    .join(" ");
  const [dismissedFollowUp, setDismissedFollowUp] = useState<unknown>(null);
  const followUp =
    accepted?.followUp && accepted !== dismissedFollowUp
      ? { task: accepted.task, message: accepted.followUp }
      : null;
  const followUpShown = followUp ? accepted : null;
  useEffect(() => {
    if (!followUpShown) return;
    const timer = window.setTimeout(
      () => setDismissedFollowUp(followUpShown),
      FOLLOW_UP_MS,
    );
    return () => window.clearTimeout(timer);
  }, [followUpShown]);
  const [expanded, setExpanded] = useState(false);
  const [editingField, setEditingField] = useState<string | null>(null);
  const editTrigger = useRef<HTMLButtonElement | null>(null);
  const [focused, setFocused] = useState(false);
  const pointerActive = useRef(false);
  const deferredBlur = useRef(false);
  useEffect(() => {
    let frame = 0;
    const begin = () => {
      cancelAnimationFrame(frame);
      pointerActive.current = true;
    };
    const finish = () => {
      pointerActive.current = false;
      if (!deferredBlur.current) return;
      deferredBlur.current = false;
      setFocused(false);
    };
    const release = () => {
      frame = requestAnimationFrame(finish);
    };
    document.addEventListener("pointerdown", begin, true);
    document.addEventListener("pointerup", release);
    document.addEventListener("pointercancel", finish);
    document.addEventListener("click", finish);
    return () => {
      cancelAnimationFrame(frame);
      document.removeEventListener("pointerdown", begin, true);
      document.removeEventListener("pointerup", release);
      document.removeEventListener("pointercancel", finish);
      document.removeEventListener("click", finish);
    };
  }, []);
  const [detailSections, setDetailSections] = useState<
    Record<CaptureDetailSection, boolean>
  >({ timing: true, organize: false, repeat: false, notes: false });
  const [cursor, setCursor] = useState(0);
  const [suggestionResult, setSuggestionResult] = useState<{
    key: string;
    items: FieldCompletion[];
  }>({ key: "", items: [] });
  const [selectedSuggestion, setSelectedSuggestion] = useState<number>();
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const detailsRef = useRef<HTMLDivElement>(null);
  const focusDetails = useRef(false);
  const inputId = useId();
  const suggestionsId = useId();
  const creationDefaults = defaults ?? emptyDefaults;
  const triggers = useMemo(
    () => captureTriggers(configuration),
    [configuration],
  );
  const activeToken = useMemo(
    () => activeCaptureToken(text, cursor, triggers),
    [cursor, text, triggers],
  );
  const suggestionRequest = useMemo(
    () =>
      activeToken
        ? captureSuggestionRequest(activeToken, configuration)
        : undefined,
    [activeToken, configuration],
  );
  const suggestionKey = suggestionRequest
    ? [
        suggestionRequest.field,
        suggestionRequest.kind,
        suggestionRequest.query ?? "",
        activeToken?.start ?? 0,
      ].join("\0")
    : "";
  const loadedSuggestions =
    suggestionKey && suggestionResult.key === suggestionKey
      ? suggestionResult.items
      : [];
  // A fully typed value submits as typed, even when other substring matches
  // exist. Substring-only notes must never silently replace a project/context.
  const typedQuery = suggestionRequest?.query?.toLocaleLowerCase();
  const suggestions =
    typedQuery &&
    loadedSuggestions.some((item) =>
      suggestionMatches(item, typedQuery, "exact"),
    )
      ? []
      : loadedSuggestions;
  const activeSuggestion =
    selectedSuggestion ??
    (typedQuery
      ? suggestions.findIndex((item) =>
          suggestionMatches(item, typedQuery, "prefix"),
        )
      : suggestions.length
        ? 0
        : -1);

  useEffect(() => {
    if (!suggestionRequest || !suggestionKey) return;
    let active = true;
    const fallback = configuredCaptureSuggestions(suggestionRequest);
    // The collection's own list keeps its labels and rank, however long it is.
    const completion =
      completeField && !suggestionRequest.configuredValues?.length
        ? completeField(suggestionRequest)
        : Promise.resolve(fallback);
    void completion.then(
      (next) => {
        if (!active) return;
        setSuggestionResult({
          key: suggestionKey,
          items: next.length ? next : fallback,
        });
        setSelectedSuggestion(undefined);
      },
      () => {
        if (!active) return;
        setSuggestionResult({ key: suggestionKey, items: fallback });
        setSelectedSuggestion(undefined);
      },
    );
    return () => {
      active = false;
    };
  }, [completeField, suggestionKey, suggestionRequest]);

  useEffect(() => {
    if (!text.trim()) return;
    preloadTaskCapture();
  }, [text]);

  useEffect(() => {
    if (focusRequest === undefined) return;
    const frame = window.requestAnimationFrame(() => inputRef.current?.focus());
    return () => window.cancelAnimationFrame(frame);
  }, [focusRequest]);

  const projectField = configuration.fieldMapping.projects;
  const projectCompletion = configuration.fieldCompletions[projectField];
  const projectTrigger = captureTriggers(configuration).find(
    ({ propertyId }) => propertyId === "projects",
  )?.trigger;
  const typingProject = Boolean(
    projectTrigger && text.includes(projectTrigger),
  );
  useEffect(() => {
    if (!typingProject || !completeField) return;
    let current = true;
    void completeField({
      field: projectField,
      kind: projectCompletion?.kind ?? "records",
      query: "",
      limit: 200,
      targetTypes: projectCompletion?.targetTypes,
    }).then(
      (projects) => {
        if (!current) return;
        session.knownProjects = projects.map(({ label }) => label);
        void session.parse(configuration, creationDefaults);
      },
      () => undefined,
    );
    return () => {
      current = false;
    };
  }, [
    completeField,
    configuration,
    creationDefaults,
    projectCompletion,
    projectField,
    session,
    typingProject,
  ]);

  useEffect(() => {
    if (!text.trim()) return;
    const timeout = window.setTimeout(
      () => void session.parse(configuration, creationDefaults),
      80,
    );
    return () => window.clearTimeout(timeout);
  }, [session, configuration, creationDefaults, text]);

  // Keep the last settled reading while typing. The next parse replaces it
  // within a few frames, so swapping in a notice on every keystroke flickers.
  const settled = result && parsedText ? result : null;
  const slowParse = useDelayedFlag(parsing && !settled, 400, text);
  const preview = useMemo(
    () => (settled ? taskCapturePreview(settled.input, configuration) : []),
    [configuration, settled],
  );
  // Recognized phrases come from the same settled reading, so they move in
  // step with the chips rather than chasing each keystroke.
  const parsedHighlights = useMemo(
    () =>
      settled?.highlights
        ? reflectedCaptureHighlights(settled.highlights, settled.input)
        : [],
    [settled],
  );
  const highlights = useMemo(
    () => currentCaptureHighlights(parsedHighlights, parsedText, text),
    [parsedHighlights, parsedText, text],
  );
  const mirrorRef = useRef<HTMLSpanElement>(null);
  const syncMirror = () => {
    const input = inputRef.current;
    if (input && mirrorRef.current)
      mirrorRef.current.style.transform = `translate(${-input.scrollLeft}px, ${-input.scrollTop}px)`;
  };
  useLayoutEffect(() => {
    const input = inputRef.current;
    if (!input) return;
    if (!text && globalThis.CSS?.supports?.("field-sizing", "content")) {
      input.style.removeProperty("height");
      input.style.removeProperty("max-height");
      input.parentElement?.removeAttribute("data-overflow");
      input.parentElement?.style.removeProperty("--capture-scrollbar-width");
      // An empty mirror has no scrolled text. Reading the textarea offset
      // here forces layout during first paint and again after submission.
      mirrorRef.current?.style.removeProperty("transform");
      return;
    }
    const resize = () => {
      // Up to a quarter of the viewport, never less than one 43px line.
      const cap = Math.min(
        135,
        Math.max(
          43,
          (window.visualViewport?.height ?? window.innerHeight) * 0.24,
        ),
      );
      input.style.height = "0px";
      input.style.maxHeight = `${cap}px`;
      // scrollHeight already includes the first line and its padding.
      input.style.height = `${Math.min(cap, input.scrollHeight)}px`;
      input.parentElement?.toggleAttribute(
        "data-overflow",
        input.scrollHeight > input.clientHeight + 1,
      );
      input.parentElement?.style.setProperty(
        "--capture-scrollbar-width",
        `${input.offsetWidth - input.clientWidth}px`,
      );
      syncMirror();
    };
    resize();
    const observer =
      typeof ResizeObserver === "undefined" ? null : new ResizeObserver(resize);
    observer?.observe(input.parentElement!);
    window.visualViewport?.addEventListener("resize", resize);
    window.addEventListener("resize", resize);
    return () => {
      observer?.disconnect();
      window.visualViewport?.removeEventListener("resize", resize);
      window.removeEventListener("resize", resize);
    };
  }, [text]);
  useLayoutEffect(() => {
    if ((expanded || editingField) && inputRef.current) {
      inputRef.current.scrollTop = 0;
      syncMirror();
    }
  }, [expanded, editingField]);
  useLayoutEffect(() => {
    if (editingField && detailsRef.current && focusDetails.current) {
      const target =
        detailsRef.current.querySelector<HTMLElement>("input, textarea") ??
        detailsRef.current.querySelector<HTMLElement>(
          "[role='combobox'], button",
        );
      target?.focus();
      target?.scrollIntoView?.({ block: "nearest" });
      if (editingField === "status" || editingField === "priority")
        target?.click();
      focusDetails.current = false;
      return;
    }
    if (!expanded || !focusDetails.current || !detailsRef.current) return;
    detailsRef.current
      .querySelector<HTMLElement>("button, input, textarea")
      ?.focus();
    focusDetails.current = false;
  });

  function changeText(value: string, nextCursor = value.length) {
    session.editText(value);
    setCursor(nextCursor);
    setSelectedSuggestion(undefined);
    if (!value.trim()) setExpanded(false);
  }

  function chooseSuggestion(completion: FieldCompletion) {
    if (capturing || !activeToken) return;
    const next = applyCaptureSuggestion(
      text,
      activeToken,
      captureSuggestionText(completion),
    );
    changeText(next.text, next.cursor);
    setSuggestionResult({ key: "", items: [] });
    window.requestAnimationFrame(() => {
      inputRef.current?.focus();
      inputRef.current?.setSelectionRange(next.cursor, next.cursor);
    });
  }

  function revealChoices(trigger: string) {
    const value = `${text}${text && !/\s$/u.test(text) ? " " : ""}${trigger}`;
    changeText(value);
    requestAnimationFrame(() => {
      inputRef.current?.focus();
      inputRef.current?.setSelectionRange(value.length, value.length);
    });
  }

  function handleCaptureKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    // With no suggestions to dismiss, Escape returns to the list. A draft stays.
    if (event.key === "Escape" && !suggestions.length) {
      event.currentTarget.blur();
      return;
    }
    if (event.nativeEvent.isComposing) return;
    if (event.key === "Enter" && event.shiftKey) {
      event.preventDefault();
      setSuggestionResult({ key: "", items: [] });
      focusDetails.current = true;
      setEditingField(null);
      setDetailSections((current) => ({ ...current, timing: true }));
      setExpanded(true);
      return;
    }
    if (!suggestions.length) {
      if (event.key === "Enter") {
        event.preventDefault();
        event.currentTarget.form?.requestSubmit();
      }
      return;
    }
    if (event.key === "ArrowDown") {
      event.preventDefault();
      setSelectedSuggestion((activeSuggestion + 1) % suggestions.length);
      return;
    }
    if (event.key === "ArrowUp") {
      event.preventDefault();
      setSelectedSuggestion(
        ((activeSuggestion < 0 ? 0 : activeSuggestion) -
          1 +
          suggestions.length) %
          suggestions.length,
      );
      return;
    }
    if (event.key === "Enter" || (event.key === "Tab" && !event.shiftKey)) {
      if (activeSuggestion < 0) {
        if (event.key === "Enter") {
          event.preventDefault();
          event.currentTarget.form?.requestSubmit();
        }
        return;
      }
      event.preventDefault();
      chooseSuggestion(suggestions[activeSuggestion]);
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      setSuggestionResult({ key: "", items: [] });
    }
  }

  async function capture(event: FormEvent) {
    event.preventDefault();
    if (session.getSnapshot().status === "submitting") return;
    await session.submit({
      ...(completeField
        ? {
            finalizeInput: (input: CreateTaskInput) =>
              linkCapturedProjects(input, configuration, completeField),
          }
        : {}),
      configuration,
      defaults: creationDefaults,
      create: createTask,
      refresh: onCreated,
      onAccepted: (task, version) => {
        setExpanded(false);
        setEditingField(null);
        successFeedback();
        onAccepted?.(task, version);
        if (retainFocusAfterCreate)
          requestAnimationFrame(() =>
            inputRef.current?.focus({ preventScroll: true }),
          );
      },
    });
  }

  function change(patch: Partial<CreateTaskInput>) {
    session.editFields(patch, configuration);
  }

  return (
    <form
      className="capture-composer"
      aria-busy={capturing}
      onSubmit={(event) => void capture(event)}
    >
      <div className="quick-capture">
        <span aria-hidden="true" className="capture-plus">
          +
        </span>
        <label className="visually-hidden" htmlFor={inputId}>
          <Trans>New task title</Trans>
        </label>
        <span className="capture-field">
          <span aria-hidden="true" className="capture-highlights">
            <span ref={mirrorRef}>{highlightSegments(text, highlights)}</span>
          </span>
          <textarea
            rows={1}
            id={inputId}
            ref={inputRef}
            aria-activedescendant={
              suggestions.length && activeSuggestion >= 0
                ? `${suggestionsId}-option-${activeSuggestion}`
                : undefined
            }
            aria-autocomplete="list"
            aria-controls={suggestions.length ? suggestionsId : undefined}
            autoComplete="off"
            spellCheck={false}
            enterKeyHint="done"
            placeholder={placeholder}
            value={text}
            readOnly={capturing || error?.code === "outcome-unknown"}
            onChange={(event) =>
              changeText(
                event.target.value,
                event.target.selectionStart ?? event.target.value.length,
              )
            }
            onClick={(event) =>
              setCursor(event.currentTarget.selectionStart ?? text.length)
            }
            onFocus={() => {
              preloadTaskCapture();
              deferredBlur.current = false;
              setFocused(true);
            }}
            onBlur={() => {
              if (pointerActive.current) deferredBlur.current = true;
              else setFocused(false);
            }}
            onKeyDown={handleCaptureKeyDown}
            onKeyUp={(event) => {
              setCursor(event.currentTarget.selectionStart ?? text.length);
              syncMirror();
            }}
            onScroll={syncMirror}
            onSelect={syncMirror}
          />
        </span>
        {text.trim() && !externalSubmit ? (
          <button
            className="capture-submit"
            aria-label={
              capturing ? t({ message: "Adding" }) : t({ message: "Add" })
            }
            disabled={capturing || error?.code === "outcome-unknown"}
            type="submit"
          >
            <ArrowUp aria-hidden="true" size={20} />
          </button>
        ) : null}
        {session.canRecover && !session.recovering ? (
          <button disabled={capturing} type="submit">
            <Trans>Recover task</Trans>
          </button>
        ) : null}
      </div>

      {(showGuide || focused) && !text.trim() ? (
        <div className="capture-guide">
          <p>
            <Trans>Try tomorrow 9am, #tag, @context, +project.</Trans>
          </p>
          <div className="capture-guide-actions">
            {triggers
              .filter(
                ({ propertyId }) =>
                  (propertyId === "priority" &&
                    configuration.priorities.length > 0) ||
                  (propertyId === "status" &&
                    configuration.statuses.length > 0),
              )
              .map(({ propertyId, trigger }) => (
                <button
                  type="button"
                  key={propertyId}
                  aria-label={
                    propertyId === "priority" ? t`Priority` : t`Status`
                  }
                  title={captureOptionHelp(
                    configuration,
                    propertyId as "priority" | "status",
                  )}
                  onClick={() => revealChoices(trigger)}
                >
                  {propertyId === "priority" ? (
                    <Flag aria-hidden="true" size={16} />
                  ) : (
                    <Circle aria-hidden="true" size={16} />
                  )}
                  {propertyId === "priority" ? t`Priority` : t`Status`}
                  <span className="capture-guide-example">
                    {captureOptionExample(
                      configuration,
                      propertyId as "priority" | "status",
                    )}
                  </span>
                </button>
              ))}
          </div>
        </div>
      ) : null}

      {suggestions.length ? (
        <div
          id={suggestionsId}
          className="capture-suggestions"
          role="listbox"
          aria-label={t({ message: "Task field suggestions" })}
        >
          {suggestions.map((suggestion, index) => (
            <button
              id={`${suggestionsId}-option-${index}`}
              className={index === activeSuggestion ? "is-selected" : ""}
              key={`${suggestion.kind}:${suggestion.value}`}
              role="option"
              tabIndex={-1}
              aria-selected={index === activeSuggestion}
              type="button"
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => chooseSuggestion(suggestion)}
            >
              <span>{linkDisplayLabel(suggestion.label)}</span>
              {suggestion.detail ? (
                <small>{suggestionPlace(suggestion.detail)}</small>
              ) : null}
            </button>
          ))}
        </div>
      ) : null}

      {text.trim() ? (
        <div className="capture-interpretation" aria-live="polite">
          <div>
            {slowParse ? (
              <span className="capture-parsing">
                <Trans>Understanding…</Trans>
              </span>
            ) : (
              <>
                {settled && settled.input.title !== parsedText ? (
                  <span className="capture-title-preview visually-hidden">
                    <Trans>Task: </Trans>
                    {settled.input.title}
                  </span>
                ) : null}
                {preview.map((item) => {
                  const removal = capturePreviewRemoval(
                    item.key,
                    settled?.input,
                  );
                  const dated = item.key === "scheduled" || item.key === "due";
                  const priority =
                    item.key === "priority"
                      ? configuration.priorities.find(
                          (entry) => entry.value === settled?.input.priority,
                        )
                      : undefined;
                  const label =
                    item.key === "scheduled"
                      ? t`Scheduled ${item.label}`
                      : item.key === "due" && settled?.input.due
                        ? t`Due ${formatTaskDate(settled.input.due)}`
                        : item.key === "priority"
                          ? t`Priority: ${item.label}`
                          : item.key === "status"
                            ? t`Status: ${item.label}`
                            : item.key === "recurrence" &&
                                settled?.input.recurrence
                              ? recurrenceLabel(settled.input.recurrence)
                              : item.label;
                  return (
                    <span className="capture-token" key={item.key}>
                      <button
                        type="button"
                        disabled={capturing}
                        aria-label={t`Edit ${dated ? item.key : item.label}`}
                        onClick={(event) => {
                          editTrigger.current = event.currentTarget;
                          focusDetails.current = true;
                          setExpanded(false);
                          setEditingField(
                            item.key.startsWith("project:")
                              ? "projects"
                              : item.key.startsWith("context:")
                                ? "contexts"
                                : item.key.startsWith("tag:")
                                  ? "tags"
                                  : item.key,
                          );
                        }}
                      >
                        {priority?.color ? (
                          <span
                            aria-hidden="true"
                            className="value-color"
                            style={{ backgroundColor: priority.color }}
                          />
                        ) : null}
                        {label}
                      </button>
                      {removal ? (
                        <button
                          type="button"
                          disabled={capturing}
                          aria-label={t`Remove ${dated ? item.key : item.label}`}
                          onClick={() => change(removal)}
                        >
                          <X aria-hidden="true" size={14} />
                        </button>
                      ) : null}
                    </span>
                  );
                })}
              </>
            )}
          </div>
          <button
            className="text-action"
            type="button"
            aria-expanded={editingField === "notes"}
            onClick={(event) => {
              editTrigger.current = event.currentTarget;
              focusDetails.current = true;
              setExpanded(false);
              setEditingField((current) =>
                current === "notes" ? null : "notes",
              );
            }}
          >
            <Trans>Notes</Trans>
          </button>
          <button
            className="text-action"
            type="button"
            aria-expanded={expanded}
            title={t({ message: "Shift+Enter for details" })}
            onClick={() => {
              setEditingField(null);
              setExpanded((value) => !value);
            }}
          >
            {expanded
              ? t({ message: "Hide details" })
              : t({ message: "Add details" })}
          </button>
        </div>
      ) : null}

      {editingField && result && parsedText === text.trim() ? (
        <div
          className="capture-targeted-edit"
          ref={detailsRef}
          onKeyDownCapture={(event) => {
            if (event.key !== "Escape" || event.defaultPrevented) return;
            if (
              event.target instanceof HTMLElement &&
              event.target.getAttribute("aria-expanded") === "true"
            )
              return;
            event.preventDefault();
            event.stopPropagation();
            setEditingField(null);
            editTrigger.current?.focus();
          }}
        >
          <CaptureTargetField
            field={editingField}
            configuration={configuration}
            completeField={completeField}
            input={result.input}
            onChange={change}
          />
          <button
            aria-label={t`Close`}
            className="icon-action"
            type="button"
            onClick={() => {
              setEditingField(null);
              editTrigger.current?.focus();
            }}
          >
            <X aria-hidden="true" size={18} />
          </button>
        </div>
      ) : expanded && result && parsedText === text.trim() ? (
        <div ref={detailsRef}>
          <CaptureDetails
            configuration={configuration}
            completeField={completeField}
            openSections={detailSections}
            input={result.input}
            onChange={change}
            onToggleSection={(section, open) =>
              setDetailSections((current) => ({ ...current, [section]: open }))
            }
          />
        </div>
      ) : null}

      {error?.code === "outcome-unknown" && session.recovering ? (
        <p className="capture-pending" role="status">
          <Trans>Confirming that “</Trans>
          {text.trim()}
          <Trans>” was saved…</Trans>
        </p>
      ) : error ? (
        <OperationErrorNotice
          action={t({ message: "The task" })}
          message={error}
          recovery={t({
            message: "Your draft is still here. Check it and try again.",
          })}
        />
      ) : null}
      {pendingTitle ? (
        <p className="capture-pending" role="status">
          {t`Adding “${pendingTitle}”…`}
        </p>
      ) : null}
      {warning ? (
        <p className="capture-warning" role="status">
          {warning}
        </p>
      ) : null}
      {followUp ? (
        <div className="capture-follow-up" role="status">
          <span>{followUp.message}</span>
          {onOpenCreated ? (
            <button
              className="text-action"
              type="button"
              onClick={() => onOpenCreated(followUp.task)}
            >
              <Trans>Open task</Trans>
            </button>
          ) : null}
          <button
            className="text-action"
            type="button"
            onClick={() => setDismissedFollowUp(accepted)}
          >
            <Trans>Dismiss</Trans>
          </button>
        </div>
      ) : null}
    </form>
  );
}

function captureOptionExample(
  configuration: TaskCollectionConfiguration,
  field: "status" | "priority",
) {
  const trigger = captureTriggers(configuration).find(
    ({ propertyId }) => propertyId === field,
  )?.trigger;
  const options =
    field === "status" ? configuration.statuses : configuration.priorities;
  const option =
    options.find(
      ({ value }) =>
        value !== "none" && value !== configuration.defaults[field],
    ) ?? options[0];
  return trigger && option ? `${trigger}${option.value}` : "";
}

function captureOptionHelp(
  configuration: TaskCollectionConfiguration,
  field: "status" | "priority",
) {
  const example = captureOptionExample(configuration, field);
  return example ? translate`Type ${example} in the task title.` : undefined;
}

function CaptureTargetField({
  field,
  configuration,
  completeField,
  input,
  onChange,
}: {
  field: string;
  configuration: TaskCollectionConfiguration;
  completeField?(request: FieldCompletionRequest): Promise<FieldCompletion[]>;
  input: CreateTaskInput;
  onChange(patch: Partial<CreateTaskInput>): void;
}) {
  const { t } = useLingui();
  if (field === "notes")
    return (
      <label className="notes-field capture-notes">
        <span>
          <Trans>Notes</Trans>
        </span>
        <textarea
          aria-label={t({ message: "Notes" })}
          placeholder={t({ message: "Add notes" })}
          rows={3}
          value={input.body ?? ""}
          onChange={(event) => onChange({ body: event.target.value })}
        />
      </label>
    );
  if (field === "status" || field === "priority")
    return (
      <TaskNotesSelectField
        label={field === "status" ? t`Status` : t`Priority`}
        help={captureOptionHelp(configuration, field)}
        options={
          field === "status" ? configuration.statuses : configuration.priorities
        }
        value={input[field] ?? configuration.defaults[field]}
        onChange={(value) => onChange({ [field]: value })}
      />
    );
  if (field === "scheduled" || field === "due")
    return (
      <CaptureDateTime
        timezone={configuration.timezone}
        label={field === "scheduled" ? t`Scheduled` : t`Due`}
        value={input[field]}
        onChange={(value) => onChange({ [field]: value })}
      />
    );
  if (field === "estimate")
    return (
      <label className="form-field">
        <span>
          <Trans>Estimate (minutes)</Trans>
        </span>
        <input
          type="number"
          min="0"
          value={input.timeEstimate ?? ""}
          onChange={(event) =>
            onChange({
              timeEstimate: event.target.value
                ? Number(event.target.value)
                : undefined,
            })
          }
        />
      </label>
    );
  if (field === "recurrence")
    return (
      <RecurrenceField
        anchor={input.recurrenceAnchor}
        scheduled={input.scheduled}
        due={input.due}
        value={input.recurrence}
        onAnchorChange={(recurrenceAnchor) => onChange({ recurrenceAnchor })}
        onChange={(recurrence) => onChange({ recurrence })}
      />
    );
  if (field === "projects" || field === "contexts" || field === "tags") {
    const mapped =
      field === "tags" ? "tags" : configuration.fieldMapping[field];
    return (
      <CaptureList
        field={mapped}
        label={
          field === "projects"
            ? t`Projects`
            : field === "contexts"
              ? t`Contexts`
              : t`Tags`
        }
        value={input[field]}
        completion={
          configuration.fieldCompletions[mapped] ?? {
            kind: field === "projects" ? "records" : "values",
          }
        }
        completeField={completeField}
        onChange={(value) => onChange({ [field]: value })}
      />
    );
  }
  return null;
}

function CaptureDetails({
  configuration,
  completeField,
  input,
  openSections,
  onChange,
  onToggleSection,
}: {
  configuration: TaskCollectionConfiguration;
  completeField?(request: FieldCompletionRequest): Promise<FieldCompletion[]>;
  input: CreateTaskInput;
  openSections: Record<CaptureDetailSection, boolean>;
  onChange(patch: Partial<CreateTaskInput>): void;
  onToggleSection(section: CaptureDetailSection, open: boolean): void;
}) {
  const { t } = useLingui();
  return (
    <div className="capture-details">
      <CaptureDetailGroup
        description={t({ message: "Dates and estimate" })}
        label={t({ message: "Timing" })}
        open={openSections.timing}
        onToggle={(open) => onToggleSection("timing", open)}
      >
        <div className="capture-details-grid">
          <CaptureDateTime
            timezone={configuration.timezone}
            label={t({ message: "Scheduled" })}
            value={input.scheduled}
            onChange={(scheduled) => onChange({ scheduled })}
          />
          <CaptureDateTime
            timezone={configuration.timezone}
            label={t({ message: "Due" })}
            value={input.due}
            onChange={(due) => onChange({ due })}
          />
          <label className="form-field">
            <span>
              <Trans>Estimate (minutes)</Trans>
            </span>
            <input
              inputMode="numeric"
              min="0"
              type="number"
              value={input.timeEstimate ?? ""}
              onChange={(event) =>
                onChange({
                  timeEstimate: event.target.value
                    ? Number(event.target.value)
                    : undefined,
                })
              }
            />
          </label>
        </div>
      </CaptureDetailGroup>
      <CaptureDetailGroup
        description={t({ message: "Status, priority, and relationships" })}
        label={t({ message: "Organize" })}
        open={openSections.organize}
        onToggle={(open) => onToggleSection("organize", open)}
      >
        <div className="capture-details-grid">
          <TaskNotesSelectField
            label={t({ message: "Status" })}
            help={captureOptionHelp(configuration, "status")}
            options={configuration.statuses}
            value={input.status ?? configuration.defaults.status}
            onChange={(status) => onChange({ status })}
          />
          <TaskNotesSelectField
            label={t({ message: "Priority" })}
            help={captureOptionHelp(configuration, "priority")}
            options={configuration.priorities}
            value={input.priority ?? configuration.defaults.priority}
            onChange={(priority) => onChange({ priority })}
          />
          <CaptureList
            field={configuration.fieldMapping.projects}
            label={t({ message: "Projects" })}
            value={input.projects}
            completion={
              configuration.fieldCompletions[
                configuration.fieldMapping.projects
              ] ?? { kind: "records" }
            }
            completeField={completeField}
            onChange={(projects) => onChange({ projects })}
          />
          <CaptureList
            field={configuration.fieldMapping.contexts}
            label={t({ message: "Contexts" })}
            value={input.contexts}
            completion={
              configuration.fieldCompletions[
                configuration.fieldMapping.contexts
              ] ?? { kind: "values" }
            }
            completeField={completeField}
            onChange={(contexts) => onChange({ contexts })}
          />
          <CaptureList
            field="tags"
            label={t({ message: "Tags" })}
            value={input.tags}
            completion={
              configuration.fieldCompletions.tags ?? { kind: "values" }
            }
            completeField={completeField}
            onChange={(tags) => onChange({ tags })}
          />
        </div>
        <DependencyEditor
          completeField={completeField ?? (async () => [])}
          dependencies={input.blockedBy ?? []}
          field={configuration.fieldMapping.blockedBy}
          onChange={(blockedBy) => onChange({ blockedBy })}
        />
      </CaptureDetailGroup>
      <CaptureDetailGroup
        description={t({ message: "Recurrence and template" })}
        label={t({ message: "Repeat" })}
        open={openSections.repeat}
        onToggle={(open) => onToggleSection("repeat", open)}
      >
        <RecurrenceField
          anchor={input.recurrenceAnchor}
          scheduled={input.scheduled}
          due={input.due}
          value={input.recurrence}
          onAnchorChange={(recurrenceAnchor) => onChange({ recurrenceAnchor })}
          onChange={(recurrence) => onChange({ recurrence })}
        />
        {configuration.templating.enabled ? (
          <label className="capture-template-choice">
            <input
              checked={input.useTemplate !== false}
              type="checkbox"
              onChange={(event) =>
                onChange({ useTemplate: event.target.checked })
              }
            />
            <span>
              {t`Use template${configuration.templating.templatePath ? ` · ${configuration.templating.templatePath}` : ""}`}
            </span>
          </label>
        ) : null}
      </CaptureDetailGroup>
      <CaptureDetailGroup
        description={t({ message: "Extra context for the task" })}
        label={t({ message: "Notes" })}
        open={openSections.notes}
        onToggle={(open) => onToggleSection("notes", open)}
      >
        <label className="notes-field capture-notes">
          <span className="visually-hidden">
            <Trans>Notes</Trans>
          </span>
          <textarea
            aria-label={t({ message: "Notes" })}
            placeholder={t({ message: "Add notes" })}
            rows={3}
            value={input.body ?? ""}
            onChange={(event) => onChange({ body: event.target.value })}
          />
        </label>
      </CaptureDetailGroup>
    </div>
  );
}

function CaptureDetailGroup({
  children,
  description,
  label,
  open,
  onToggle,
}: {
  children: React.ReactNode;
  description: string;
  label: string;
  open: boolean;
  onToggle(open: boolean): void;
}) {
  return (
    <details
      className="capture-details-section"
      open={open}
      onToggle={(event) => onToggle(event.currentTarget.open)}
    >
      <summary>
        <span>
          <strong>{label}</strong>
          <small>{description}</small>
        </span>
      </summary>
      <div className="capture-details-section-content">{children}</div>
    </details>
  );
}

function cleanTemplateWarning(value: string): string {
  return value
    .replace(/^template_missing:\s*/i, () => translate`Template unavailable. `)
    .replace(
      /^template_parse_failed:\s*/i,
      () => translate`Template could not be read. `,
    );
}

function CaptureDateTime({
  label,
  timezone,
  value,
  onChange,
}: {
  label: string;
  timezone?: string;
  value?: string;
  onChange(value?: string): void;
}) {
  return (
    <TaskNotesDateTimeField
      combineValue={combineTaskDateTime}
      label={label}
      splitValue={(current) => ({
        date: taskDatePart(current, timezone) || undefined,
        time: taskTimePart(current, timezone) || undefined,
      })}
      value={value}
      onChange={onChange}
    />
  );
}

function CaptureList({
  field,
  label,
  value = [],
  completion,
  completeField,
  onChange,
}: {
  field: string;
  label: string;
  value?: string[];
  completion: import("../domain/task-configuration").TaskFieldCompletionConfiguration;
  completeField?(request: FieldCompletionRequest): Promise<FieldCompletion[]>;
  onChange(value: string[]): void;
}) {
  const { t } = useLingui();
  if (completeField)
    return (
      <MultiValueField
        completion={completion}
        completeField={completeField}
        field={field}
        label={label}
        placeholder={t`Add ${label.toLocaleLowerCase()}`}
        values={value}
        onChange={onChange}
      />
    );
  return (
    <label className="form-field">
      <span>{label}</span>
      <input
        value={value.join(", ")}
        onChange={(event) =>
          onChange(
            event.target.value
              .split(",")
              .map((entry) => entry.trim())
              .filter(Boolean),
          )
        }
      />
    </label>
  );
}

function highlightSegments(
  text: string,
  highlights: readonly { start: number; end: number }[],
) {
  const segments = [];
  let position = 0;
  for (const { start, end } of highlights) {
    if (start > position) segments.push(text.slice(position, start));
    // Keyed by position so a phrase that grows ("tomorrow at 3pm") keeps its
    // tint instead of fading in again.
    segments.push(
      <mark key={start}>{linkBrackets(text.slice(start, end))}</mark>,
    );
    position = end;
  }
  segments.push(text.slice(position));
  return segments;
}

/** Link markup recedes so a project reads by its name while typing. */
function linkBrackets(phrase: string) {
  return phrase.split(/([^\s]*\[\[|\]\])/u).map((part, index) =>
    index % 2 ? (
      <span className="capture-link-bracket" key={index}>
        {part}
      </span>
    ) : (
      part
    ),
  );
}

/** True once `active` has held for `delay` ms without `restart` changing;
 * false as soon as either changes. */
function useDelayedFlag(
  active: boolean,
  delay: number,
  restart: unknown,
): boolean {
  const [elapsed, setElapsed] = useState(false);
  useEffect(() => {
    if (!active) return;
    const timeout = window.setTimeout(() => setElapsed(true), delay);
    return () => {
      window.clearTimeout(timeout);
      setElapsed(false);
    };
  }, [active, delay, restart]);
  return active && elapsed;
}

/** A note's folder tells same-named links apart without showing a file path. */
function suggestionPlace(detail: string) {
  return /\.md$/i.test(detail) ? detail.replace(/\/?[^/]*$/, "") : detail;
}

function suggestionMatches(
  suggestion: FieldCompletion,
  query: string,
  mode: "exact" | "prefix",
): boolean {
  return [
    suggestion.value,
    linkDisplayLabel(suggestion.value),
    linkDisplayLabel(suggestion.label),
  ].some((candidate) =>
    mode === "exact"
      ? candidate.toLocaleLowerCase() === query
      : candidate.toLocaleLowerCase().startsWith(query),
  );
}

function capturePreviewRemoval(
  key: string,
  input: CreateTaskInput | undefined,
): Partial<CreateTaskInput> | null {
  if (!input) return null;
  const [kind, value] = key.split(/:(.*)/s);
  if (kind === "project")
    return { projects: input.projects?.filter((item) => item !== value) };
  if (kind === "context")
    return { contexts: input.contexts?.filter((item) => item !== value) };
  if (kind === "tag")
    return { tags: input.tags?.filter((item) => item !== value) };
  if (
    kind === "scheduled" ||
    kind === "due" ||
    kind === "recurrence" ||
    kind === "priority" ||
    kind === "status"
  )
    return { [kind]: undefined };
  if (kind === "estimate") return { timeEstimate: undefined };
  return null;
}
