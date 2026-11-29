import {
  compileExpression,
  compileFilter,
  createFileContext,
  createLinkResolutionMap,
  dateValue,
  evaluateExpression,
  evaluateToPlain,
  nullValue,
  parseExpression,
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
  const hasFormulaFilter = filter.dependencies.formulaProperties.length > 0;
  const functions = calendarFunctions(
    filter.dependencies.functions,
    hasFormulaFilter,
  );
  // The filter evaluator otherwise parses each formula source for every row.
  const filterFormulas =
    tasks.length && hasFormulaFilter
      ? Object.fromEntries(
          Object.entries(formulas).map(([name, source]) => {
            try {
              return [name, parseExpression(source).ast ?? source];
            } catch {
              // The evaluator handles parse exceptions, including deeply nested drafts.
              return [name, source];
            }
          }),
        )
      : formulas;
  return sortTasks(
    tasks,
    draft,
    formulas,
    draft.filter == null
      ? undefined
      : (task) => {
          const context = new TaskEvaluationContext(
            task,
            filterFormulas,
            functions,
          );
          return filter.evaluateToBoolean(context) ? context : undefined;
        },
  );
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
  const context = new TaskEvaluationContext(task, formulas);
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
  formulas: Record<string, string>,
  match?: (task: Value) => TaskEvaluationContext | undefined,
): Value[] {
  if (!draft.sort.length)
    return match ? tasks.filter((task) => Boolean(match(task))) : [...tasks];
  const rules = draft.sort.map((rule) => ({
    key: propertyKey(rule.property),
    direction: rule.direction === "desc" ? -1 : 1,
  }));
  // Display-only formulas do not contribute sort keys. Keep every definition
  // available to the evaluator for formulas that reference other formulas.
  const sortFormulas = Object.entries(formulas)
    .filter(([name]) => rules.some(({ key }) => key === `formula.${name}`))
    .map(([name, source]) => ({
      key: `formula.${name}`,
      expression: compileExpression(source),
    }));
  const sorted: { task: Value; keys: unknown[] }[] = [];
  for (const task of tasks) {
    const context = match?.(task);
    if (match && !context) continue;
    const values = context?.note ?? taskProperties(task);
    if (sortFormulas.length) {
      const formulaContext = new TaskEvaluationContext(task, formulas);
      for (const { key, expression } of sortFormulas)
        values[key] = expression.evaluateToPlain(formulaContext);
    }
    sorted.push({ task, keys: rules.map(({ key }) => values[key]) });
  }
  sorted.sort((left, right) => {
    for (let index = 0; index < rules.length; index++) {
      const compared = compare(left.keys[index], right.keys[index]);
      if (compared) return rules[index].direction * compared;
    }
    return 0;
  });
  return sorted.map(({ task }) => task);
}

const completeDate =
  /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})?)?$/;

/** Share date parse results only during this scan. */
function calendarFunctions(
  names: readonly string[],
  hasFormulaFilter: boolean,
): EvaluationContext["functions"] {
  const hasFilterDate = names.includes("date");
  const hasFilterToday = names.includes("today");
  if (!hasFilterDate && !hasFilterToday && !hasFormulaFilter) return undefined;
  const functions: NonNullable<EvaluationContext["functions"]> =
    Object.create(null);
  if (hasFilterToday) {
    const today = evaluateExpression("today()").value;
    functions.today = () => today;
  }
  if (!hasFilterDate && !hasFormulaFilter) return functions;
  let dates: Map<string, RuntimeValue> | undefined;
  functions.date = (value = nullValue()) => {
    const text = stringifyValue(value);
    // A formula can pass an incomplete date whose defaults depend on the clock.
    if (!hasFilterDate && !completeDate.test(text)) return dateValue(text);
    dates ??= new Map();
    const cached = dates.get(text);
    if (cached) return cached;
    const parsed = dateValue(text);
    dates.set(text, parsed);
    return parsed;
  };
  return functions;
}

/** Share accessor implementations across rows. Only materialize the parts a
 * Bases expression reads, and reuse them if a sort follows its filter. */
class TaskEvaluationContext implements EvaluationContext {
  private properties?: Record<string, unknown>;
  private currentFile?: NonNullable<EvaluationContext["files"]>[number];
  private currentFiles?: NonNullable<EvaluationContext["files"]>;
  private resolutions?: ReturnType<typeof createLinkResolutionMap>;

  constructor(
    private readonly task: TaskSummary,
    readonly formulas: EvaluationContext["formulas"],
    readonly functions?: EvaluationContext["functions"],
  ) {}

  get note() {
    return (this.properties ??= taskProperties(this.task));
  }

  get file() {
    return (this.currentFile ??= createFileContext({
      path: this.task.path,
      properties: this.task.frontmatter,
      tags: this.task.tags,
    }));
  }

  get files() {
    return (this.currentFiles ??= this.task.path ? [this.file] : []);
  }

  get linkResolutions() {
    return (this.resolutions ??= createLinkResolutionMap(this.files));
  }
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
