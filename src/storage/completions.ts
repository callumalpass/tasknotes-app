import {
  completionMatches,
  linkDisplayLabel,
  linkTarget,
  recordCompletion,
  type CollectionRecord,
  type FieldCompletion,
  type FieldCompletionRequest,
} from "../domain/completion";

import type { TaskSummary } from "../domain/task";

export function completeTaskValues(
  tasks: Iterable<TaskSummary>,
  request: FieldCompletionRequest,
): FieldCompletion[] {
  const values = new Map<string, FieldCompletion>();
  for (const configured of request.configuredValues ?? []) {
    const value = configured.value.trim();
    if (!value) continue;
    values.set(value.toLocaleLowerCase(), {
      kind: "value",
      value,
      label: configured.label?.trim() || value,
    });
  }
  const keys = new Map<string, string>();
  for (const task of tasks) {
    const raw = task.frontmatter[request.field];
    const entries = Array.isArray(raw) ? raw : raw == null ? [] : [raw];
    for (const entry of entries) {
      if (typeof entry !== "string" && typeof entry !== "number") continue;
      const value = String(entry).trim();
      if (!value) continue;
      let key = keys.get(value);
      if (key === undefined) {
        key = value.toLocaleLowerCase();
        keys.set(value, key);
      }
      const existing = values.get(key);
      if (existing?.value === value && existing.label === value) continue;
      values.set(key, {
        kind: "value",
        value,
        label: value,
      });
    }
  }
  return [...values.values()]
    .filter((completion) => completionMatches(completion, request.query ?? ""))
    .sort(compareCompletions)
    .slice(0, completionLimit(request));
}

export function completeRecords(
  records: Iterable<CollectionRecord>,
  request: FieldCompletionRequest,
  writeFormat: "wikilink" | "markdown",
): FieldCompletion[] {
  const query = request.query?.trim().toLocaleLowerCase() ?? "";
  const targetTypes = new Set(
    (request.targetTypes ?? []).map((value) => value.toLocaleLowerCase()),
  );
  const values = new Map<string, FieldCompletion>();
  for (const record of records) {
    if (
      targetTypes.size &&
      record.types.length &&
      !record.types.some((type) => targetTypes.has(type.toLocaleLowerCase()))
    )
      continue;
    if (
      query &&
      !record.label.toLocaleLowerCase().includes(query) &&
      !record.path.toLocaleLowerCase().includes(query)
    )
      continue;
    const completion = recordCompletion(record, writeFormat);
    values.set(record.path.toLocaleLowerCase(), completion);
  }
  return [...values.values()]
    .sort(compareCompletions)
    .slice(0, completionLimit(request));
}

/**
 * Values the collection already uses come before other linkable records, so a
 * project reads as a project even when it was never given a note of its own.
 */
export function usedValuesFirst(
  tasks: Iterable<TaskSummary>,
  request: FieldCompletionRequest,
  records: FieldCompletion[],
): FieldCompletion[] {
  const used = completeTaskValues(tasks, {
    ...request,
    configuredValues: undefined,
  }).map((completion) => ({
    ...completion,
    label: linkDisplayLabel(completion.value),
  }));
  const linked = new Set(
    used
      .filter(({ value }) => linkTarget(value) !== value)
      .map(({ label }) => label.toLocaleLowerCase()),
  );
  // Text left over from before a link existed is the same project by another spelling.
  const distinct = used.filter(
    ({ value, label }) =>
      linkTarget(value) !== value || !linked.has(label.toLocaleLowerCase()),
  );
  const seen = new Set(distinct.map(({ value }) => value));
  const labels = new Set(
    distinct.map(({ label }) => label.toLocaleLowerCase()),
  );
  return [
    ...distinct,
    ...records.filter(
      ({ value, label }) =>
        !seen.has(value) && !labels.has(label.toLocaleLowerCase()),
    ),
  ].slice(0, completionLimit(request));
}

export function completionLimit(request: FieldCompletionRequest): number {
  const limit = request.limit ?? 12;
  return Math.max(1, Math.min(50, Math.trunc(limit)));
}

function compareCompletions(
  left: FieldCompletion,
  right: FieldCompletion,
): number {
  return (
    left.label.localeCompare(right.label) ||
    (left.detail ?? "").localeCompare(right.detail ?? "")
  );
}
