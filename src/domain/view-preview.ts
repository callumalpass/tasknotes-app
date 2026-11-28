import {
  compileFilter,
  createFileContext,
  createLinkResolutionMap,
  dateValue,
  evaluateExpression,
  evaluateToPlain,
  nullValue,
  stringifyValue,
  type EvaluationContext,
  type RuntimeValue,
} from "obsidian-bases-expression";

import type { TaskSummary } from "./task";
import type { EditableViewDraft } from "./view-document";

type PreviewQuery = Pick<
  EditableViewDraft,
  "dialect" | "filter" | "computedProperties" | "sort"
>;

export interface ViewDraftPreview {
  kind: "live" | "current" | "unavailable";
  count?: number;
  tasks: TaskSummary[];
}

export function previewViewDraft(
  draft: PreviewQuery,
  tasks: readonly TaskSummary[],
): ViewDraftPreview {
  if (
    draft.dialect === "obsidian-bases" &&
    draft.filter == null &&
    !draft.sort.length
  )
    return { kind: "live", count: tasks.length, tasks: tasks.slice(0, 3) };
  const matching = tasksForViewDraft(draft, tasks);
  if (!matching) return { kind: "unavailable", tasks: [] };
  return {
    kind: "live",
    count: matching.length,
    tasks: matching.slice(0, 3),
  };
}

/** Evaluate an editable Obsidian Bases view against an in-memory task set. */
export function tasksForViewDraft<Value extends TaskSummary>(
  draft: PreviewQuery,
  tasks: readonly Value[],
): Value[] | null {
  if (draft.dialect !== "obsidian-bases") return null;

  const filter = compileFilter(
    draft.filter as Parameters<typeof compileFilter>[0],
  );
  if (!filter.valid) return null;
  const formulas = Object.fromEntries(
    draft.computedProperties.map(({ name, expression }) => [
      name.trim(),
      expression,
    ]),
  );
  const functions = calendarFunctions(filter.dependencies.functions);
  const matching =
    draft.filter == null
      ? tasks
      : tasks.filter((task) =>
          filter.evaluateToBoolean(
            evaluationContext(task, formulas, functions),
          ),
        );
  return sortTasks(matching, draft);
}

export function computedViewValues(
  draft: PreviewQuery,
  task: TaskSummary,
): Record<string, unknown> {
  if (draft.dialect !== "obsidian-bases" || !draft.computedProperties.length)
    return {};
  const formulas = Object.fromEntries(
    draft.computedProperties.map(({ name, expression }) => [
      name.trim(),
      expression,
    ]),
  );
  const context = evaluationContext(task, formulas);
  return Object.fromEntries(
    draft.computedProperties.map(({ name, expression }) => [
      `formula.${name.trim()}`,
      evaluateToPlain(expression, context),
    ]),
  );
}

function taskProperties(task: TaskSummary): Record<string, unknown> {
  return {
    ...task.frontmatter,
    ...task.customProperties,
    title: task.title,
    status: task.status,
    priority: task.priority,
    due: task.due,
    scheduled: task.scheduled,
    tags: task.tags,
    projects: task.projects,
    contexts: task.contexts,
    archived: task.archived,
    completed: task.completed,
    sortOrder: task.sortOrder,
    dateModified:
      task.frontmatter.dateModified ?? (task.updatedAt || undefined),
  };
}

function sortTasks<Value extends TaskSummary>(
  tasks: readonly Value[],
  draft: PreviewQuery,
): Value[] {
  if (!draft.sort.length) return [...tasks];
  const rules = draft.sort.map((rule) => ({
    key: propertyKey(rule.property),
    direction: rule.direction,
  }));
  const sorted = tasks.map((task) => {
    const values = taskProperties(task);
    if (draft.computedProperties.length)
      Object.assign(values, computedViewValues(draft, task));
    return { task, keys: rules.map(({ key }) => values[key]) };
  });
  sorted.sort((left, right) => {
    for (const [index, rule] of rules.entries()) {
      const compared = compare(left.keys[index], right.keys[index]);
      if (compared) return rule.direction === "desc" ? -compared : compared;
    }
    return 0;
  });
  return sorted.map(({ task }) => task);
}

/** Calendar days often repeat across thousands of tasks. Keep the Bases
 * parser's date semantics and share its results only during this scan. */
function calendarFunctions(
  names: readonly string[],
): EvaluationContext["functions"] {
  if (!names.includes("date") && !names.includes("today")) return undefined;
  const functions: NonNullable<EvaluationContext["functions"]> =
    Object.create(null);
  if (names.includes("today")) {
    const today = evaluateExpression("today()").value;
    functions.today = () => today;
  }
  if (!names.includes("date")) return functions;
  const dates = new Map<string, RuntimeValue>();
  functions.date = (value = nullValue()) => {
    const text = stringifyValue(value);
    const cached = dates.get(text);
    if (cached) return cached;
    const parsed = dateValue(text);
    dates.set(text, parsed);
    return parsed;
  };
  return functions;
}

function evaluationContext(
  task: TaskSummary,
  formulas: Record<string, string>,
  functions?: EvaluationContext["functions"],
) {
  const file = createFileContext({
    path: task.path,
    properties: task.frontmatter,
    tags: task.tags,
  });
  const files = file.path ? [file] : [];
  let resolutions: ReturnType<typeof createLinkResolutionMap> | undefined;
  return {
    note: taskProperties(task),
    file,
    files,
    formulas,
    functions,
    // A filter on task fields or file tags never resolves a link.
    get linkResolutions() {
      return (resolutions ??= createLinkResolutionMap(files));
    },
  };
}

function propertyKey(reference: string): string {
  const bracket = reference.match(/^note\[["'](.+)["']\]$/);
  if (bracket) return bracket[1];
  return reference.startsWith("note.") ? reference.slice(5) : reference;
}

const collator = new Intl.Collator(undefined, {
  numeric: true,
  sensitivity: "base",
});

function compare(left: unknown, right: unknown): number {
  if (left === right) return 0;
  if (left === undefined || left === null || left === "") return 1;
  if (right === undefined || right === null || right === "") return -1;
  if (typeof left === "number" && typeof right === "number")
    return left - right;
  return collator.compare(String(left), String(right));
}
