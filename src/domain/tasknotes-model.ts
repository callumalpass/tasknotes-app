import {
  resolveModelConfig,
  isCompletedStatus,
  isSkippedStatus,
  getDefaultCompletedStatus,
  getDefaultSkippedStatus,
} from "@tasknotes/model/config";
import { planCalendarEdit } from "@tasknotes/model/calendar";
import type { CalendarTaskEdit, OccurrenceOverrides } from "./calendar-edit";
import {
  addDTSTARTToRecurrenceRule,
  updateToNextScheduledOccurrence,
} from "@tasknotes/model/recurrence";
import {
  mapTaskFromFrontmatter,
  mapTaskToFrontmatter,
  normalizeDependencyList,
} from "@tasknotes/model/mapping";
import {
  applyFrontmatterPatch,
  buildRecurringTaskCompletePlan,
  buildRecurringTaskSkippedPlan,
  buildMaterializeOccurrencePlan,
  buildMaterializedOccurrenceCompletePlan,
  buildMaterializedOccurrenceSkipPlan,
  buildMaterializedOccurrenceUncompletePlan,
  buildMaterializedOccurrenceUnskipPlan,
  buildTaskUpdatePlan,
  recurringCompletePlanToFrontmatterPatch,
  recurringSkippedPlanToFrontmatterPatch,
} from "@tasknotes/model/operations";
import {
  buildDeleteTimeEntryPlan,
  buildStartTimeTrackingPlan,
  buildStopTimeTrackingPlan,
  getActiveTimeEntry,
  replaceTimeEntries,
} from "@tasknotes/model/time";
import { evaluateCoreValidation } from "@tasknotes/model/validation";

import {
  makeTaskPath,
  normalizeTaskDateTime,
  readTaskInstant,
  todayString,
} from "./task";
import { expandTaskTemplate } from "./task-template";
import { normalizeCollectionFolder, taskPath } from "./task-path-policy";
import { isEmptyFieldValue as isEmptyCustomValue } from "./custom-field-value";

import type {
  CreateTaskInput,
  MaterializeOccurrenceResult,
  Task,
  TaskSummary,
  TaskTimeEntry,
  UpdateTaskInput,
} from "./task";
import type { TaskCollectionConfiguration } from "./task-configuration";
import type {
  TaskInfo,
  TaskNotesModelConfig,
  TaskValidationIssue,
} from "@tasknotes/model/types";

const READ_ALIASES: Partial<
  Record<keyof TaskNotesModelConfig["fieldMapping"], string[]>
> = {
  completedDate: ["completedDate", "completed_date"],
  dateCreated: ["dateCreated", "date_created"],
  dateModified: ["dateModified", "date_modified"],
  recurrenceAnchor: ["recurrence_anchor", "recurrenceAnchor"],
  completeInstances: ["complete_instances", "completeInstances"],
  skippedInstances: ["skipped_instances", "skippedInstances"],
  recurrenceParent: ["recurrence_parent", "recurrenceParent"],
  occurrenceDate: ["occurrence_date", "occurrenceDate"],
  occurrenceMaterialization: [
    "occurrence_materialization",
    "occurrenceMaterialization",
  ],
  occurrenceNextTrigger: ["occurrence_next_trigger", "occurrenceNextTrigger"],
  occurrenceTemplate: ["occurrence_template", "occurrenceTemplate"],
  occurrencePastHorizon: ["occurrence_past_horizon", "occurrencePastHorizon"],
  occurrenceFutureHorizon: [
    "occurrence_future_horizon",
    "occurrenceFutureHorizon",
  ],
  timeEstimate: ["timeEstimate", "time_estimate"],
  timeEntries: ["timeEntries", "time_entries"],
  blockedBy: ["blockedBy", "blocked_by"],
};

export class TaskNotesValidationError extends Error {
  constructor(readonly issues: TaskValidationIssue[]) {
    super(
      issues
        .map((issue) => `${issue.field ?? issue.code}: ${issue.message}`)
        .join("\n"),
    );
    this.name = "TaskNotesValidationError";
  }
}

export class DuplicatePortableTaskIdentityError extends Error {
  readonly portableId: string;
  readonly paths: readonly string[];

  constructor(portableId: string, paths: readonly (string | undefined)[] = []) {
    const distinct = [
      ...new Set(paths.filter((path): path is string => Boolean(path))),
    ].sort();
    const message =
      distinct.length >= 2
        ? `Two task files have the same portable TaskNotes identity (${portableId}): "${distinct[0]}" and "${distinct[1]}". Delete the duplicate copy or change its frontmatter "id" field, then retry.`
        : distinct.length === 1
          ? `Two task files have the same portable TaskNotes identity (${portableId}), including "${distinct[0]}". Delete the duplicate copy or change its frontmatter "id" field, then retry.`
          : `Two task files have the same portable TaskNotes identity (${portableId}). Delete the duplicate copy or change its frontmatter "id" field, then retry.`;
    super(message);
    this.name = "DuplicatePortableTaskIdentityError";
    this.portableId = portableId;
    this.paths = distinct;
  }
}

/**
 * The one portable-identity uniqueness check for every set of tasks the
 * repository publishes (index scans, change-feed applies, view rows). A task
 * repeated at its own path is the same file, not a duplicate.
 */
export function duplicatePortableTaskIdentity(
  tasks: Iterable<{ readonly id: string; readonly path: string }>,
): DuplicatePortableTaskIdentityError | null {
  const paths = new Map<string, string>();
  for (const { id, path } of tasks) {
    const existing = paths.get(id);
    if (existing === undefined) paths.set(id, path);
    else if (existing !== path)
      return new DuplicatePortableTaskIdentityError(id, [existing, path]);
  }
  return null;
}

export interface MaterializedOccurrenceTransition {
  occurrence: Task;
  parent: Task;
  materializeNextDate?: string;
}

export class TaskNotesTaskModel {
  readonly config: TaskCollectionConfiguration;
  private readonly fieldAliases: { canonical: string; aliases: string[] }[];
  private readonly customFieldsByLower = new Map<string, string[]>();
  private readonly recordsFolder: string;
  private readonly pathPattern?: string;

  constructor(
    config: Partial<TaskCollectionConfiguration> = {},
    options: {
      recordsFolder?: string;
      pathPattern?: string;
    } = {},
  ) {
    const model = resolveModelConfig(config);
    this.config = {
      ...model,
      userFields: structuredClone(config.userFields ?? model.userFields),
      templating: config.templating ?? {
        enabled: false,
        failureMode: "warning_fallback",
        unknownVariablePolicy: "preserve",
      },
      archive: config.archive ?? {
        moveOnArchive: false,
        folder: "TaskNotes/Archive",
      },
      fieldCompletions: structuredClone(config.fieldCompletions ?? {}),
      linkWriteFormat: config.linkWriteFormat ?? "wikilink",
      timezone: config.timezone,
    };
    const mapping = this.config.fieldMapping;
    this.fieldAliases = Object.entries(READ_ALIASES).flatMap(
      ([role, aliases]) => {
        const canonical = mapping[role as keyof typeof mapping];
        return canonical
          ? [
              {
                canonical,
                aliases: aliases.filter((alias) => alias !== canonical),
              },
            ]
          : [];
      },
    );
    const reserved = new Set(
      [...Object.values(mapping), "id", "tags", "type", "types"].map((name) =>
        name.toLocaleLowerCase(),
      ),
    );
    for (const { key } of this.config.userFields) {
      const lower = key.toLocaleLowerCase();
      if (reserved.has(lower)) continue;
      const fields = this.customFieldsByLower.get(lower);
      if (fields) fields.push(key);
      else this.customFieldsByLower.set(lower, [key]);
    }
    this.recordsFolder = options.recordsFolder ?? "tasks";
    this.pathPattern = options.pathPattern;
  }

  configuration(): TaskCollectionConfiguration {
    return {
      ...resolveModelConfig(this.config),
      userFields: structuredClone(this.config.userFields),
      templating: { ...this.config.templating },
      archive: { ...this.config.archive },
      fieldCompletions: structuredClone(this.config.fieldCompletions),
      linkWriteFormat: this.config.linkWriteFormat,
      timezone: this.config.timezone,
    };
  }

  read(input: {
    path: string;
    frontmatter: Record<string, unknown>;
    body: string;
  }): Task {
    return this.toTask(
      this.readInfo(input),
      input.frontmatter,
      integerValue(input.frontmatter.mobileRevision) ?? 1,
    );
  }

  /** Persisted/effective fields consumed by the summary decoder, including
   * configured user fields and legacy aliases. Unmapped properties need a
   * complete document before mutation, not a place in the collection index.
   */
  summaryFields(): string[] {
    return [
      ...new Set([
        "id",
        "mobileRevision",
        "tags",
        ...Object.values(this.config.fieldMapping),
        ...Object.values(READ_ALIASES).flat(),
        ...this.config.userFields.map((field) => field.key),
      ]),
    ];
  }

  readSummary(input: {
    path: string;
    frontmatter: Record<string, unknown>;
  }): TaskSummary {
    return this.toTaskSummary(
      this.readInfo(input),
      input.frontmatter,
      integerValue(input.frontmatter.mobileRevision) ?? 1,
    );
  }

  private readInfo(input: {
    path: string;
    frontmatter: Record<string, unknown>;
    body?: string;
  }): TaskInfo {
    let readable = this.canonicalizeAliases(input.frontmatter, false);
    const projectsField = this.config.fieldMapping.projects;
    if (readable[projectsField] === null)
      readable = { ...readable, [projectsField]: [] };
    const mapped = mapTaskFromFrontmatter(
      this.config.fieldMapping,
      readable,
      input.path,
      this.config.storeTitleInFilename,
      this.config.userFields,
      this.config.statuses,
      this.config.priorities,
    );
    // Reading never validates. A record can break a rule (a status the
    // vocabulary doesn't list, a completed task with no completedDate) and it
    // is still the user's task: refusing it here made every list that holds
    // it fail (#446). Writes check rules, keeping the problems a record
    // already has; see assertValid.
    return this.completeTaskInfo(mapped, input.path, input.body);
  }

  create(
    input: CreateTaskInput,
    context: { id: string; now?: string; currentDate?: string },
  ): Task {
    const title = requiredTitle(input.title);
    const now =
      context.now === undefined
        ? new Date().toISOString()
        : taskWriteInstant(context.now);
    const info: TaskInfo = {
      id: context.id,
      path: makeTaskPath(title, context.id, this.recordsFolder),
      title,
      status: input.status ?? this.config.defaults.status,
      priority: input.priority ?? this.config.defaults.priority,
      due: normalizeTaskDateTime(input.due, this.config.timezone),
      scheduled: normalizeTaskDateTime(input.scheduled, this.config.timezone),
      details: input.body ?? "",
      tags: input.tags,
      contexts: input.contexts,
      projects: input.projects,
      attachments: input.attachments,
      assignees: input.assignees,
      blockedBy: normalizeDependencies(input.blockedBy),
      recurrence: input.recurrence,
      recurrence_anchor: input.recurrenceAnchor,
      occurrence_materialization: input.occurrenceMaterialization,
      occurrence_next_trigger: input.occurrenceNextTrigger,
      occurrence_template: input.occurrenceTemplate,
      occurrence_past_horizon: input.occurrencePastHorizon,
      occurrence_future_horizon: input.occurrenceFutureHorizon,
      reminders: normalizeReminders(input.reminders),
      timeEstimate: input.timeEstimate,
      sortOrder: input.sortOrder,
      customProperties: withUserFieldDefaults(
        this.config,
        input.customProperties,
      ),
      dateCreated: now,
      dateModified: now,
      archived: false,
    };
    if (info.recurrence && !info.scheduled) {
      // Persist the next planned occurrence so list filters and calendars use
      // the same date. Due remains the entered deadline relative to that date.
      const today =
        context.currentDate ?? todayString(new Date(now), this.config.timezone);
      const next = updateToNextScheduledOccurrence(
        // Recurrence uses calendar dates, not the UTC day of dateCreated.
        // Seed an undated rule with the local day; explicit DTSTART still wins.
        { ...info, scheduled: today },
        false,
        { today },
      );
      info.scheduled = next.scheduled ?? undefined;
    }
    if (
      !info.recurrence &&
      isCompletedStatus(info.status, this.config.statuses)
    )
      info.completedDate =
        context.currentDate ?? todayString(new Date(now), this.config.timezone);
    this.assertValid(info);
    this.assertCustomFields(info.customProperties);
    const frontmatter = this.writeFrontmatter(undefined, info, context.id, 1);
    if (this.pathPattern)
      info.path = this.taskPath(frontmatter, title, context.id, new Date(now));
    return this.toTask(info, frontmatter, 1);
  }

  async createWithTemplate(
    input: CreateTaskInput,
    context: { id: string; now?: string; currentDate?: string },
    loadTemplate: (path: string) => Promise<string>,
  ): Promise<Task> {
    const task = this.create(input, context);
    const template = this.config.templating;
    if (!template.enabled || input.useTemplate === false) return task;
    try {
      if (!template.templatePath)
        throw new Error("template_missing: The task template path is missing.");
      const source = await loadTemplate(template.templatePath);
      const expanded = expandTaskTemplate(
        source,
        task,
        input,
        template,
        new Date(context.now ?? new Date().toISOString()),
      );
      const frontmatter = { ...expanded.frontmatter, ...task.frontmatter };
      for (const field of [
        this.config.fieldMapping.due,
        this.config.fieldMapping.scheduled,
      ]) {
        const value = frontmatter[field];
        if (typeof value === "string")
          frontmatter[field] = normalizeTaskDateTime(
            value,
            this.config.timezone,
          );
      }
      const body = expanded.body.trim() ? expanded.body : task.body;
      return this.read({ path: task.path, frontmatter, body });
    } catch (reason) {
      const message =
        reason instanceof Error
          ? reason.message
          : `template_parse_failed: ${String(reason)}`;
      if (template.failureMode === "error")
        throw new Error(message, { cause: reason });
      return {
        ...task,
        operationWarnings: [
          message.startsWith("template_")
            ? message
            : `template_parse_failed: ${message}`,
        ],
      };
    }
  }

  update(
    current: Task,
    input: UpdateTaskInput,
    context: { now?: string; currentDate?: string } = {},
  ): Task {
    const original = this.taskInfo(current);
    const now =
      context.now === undefined
        ? new Date().toISOString()
        : taskWriteInstant(context.now);
    const updates: Partial<TaskInfo> & { details?: string } = {};
    if (input.title !== undefined) updates.title = requiredTitle(input.title);
    if (input.status !== undefined) updates.status = input.status;
    else if (input.completed !== undefined) {
      updates.status = input.completed
        ? getDefaultCompletedStatus(this.config.statuses)
        : this.config.defaults.status;
    }
    if (
      original.recurrence_parent &&
      original.occurrence_date &&
      updates.status !== undefined &&
      occurrenceState(original.status, this.config.statuses) !==
        occurrenceState(updates.status, this.config.statuses)
    )
      throw new Error(
        "materialized_occurrence_transition_required: Complete, reopen, skip, or unskip the occurrence through its occurrence operation.",
      );
    if (input.priority !== undefined) updates.priority = input.priority;
    if (input.archived !== undefined) updates.archived = input.archived;
    if (input.due !== undefined)
      updates.due = normalizeTaskDateTime(
        input.due ?? undefined,
        this.config.timezone,
      );
    if (input.scheduled !== undefined)
      updates.scheduled = normalizeTaskDateTime(
        input.scheduled ?? undefined,
        this.config.timezone,
      );
    if (input.body !== undefined) updates.details = input.body;
    if (input.tags !== undefined) updates.tags = input.tags;
    if (input.contexts !== undefined) updates.contexts = input.contexts;
    if (input.projects !== undefined) updates.projects = input.projects;
    if (input.assignees !== undefined) updates.assignees = input.assignees;
    if (input.attachments !== undefined)
      updates.attachments = input.attachments;
    if (input.blockedBy !== undefined)
      updates.blockedBy = normalizeDependencies(input.blockedBy);
    if (input.recurrence !== undefined)
      updates.recurrence = input.recurrence ?? undefined;
    if (input.recurrenceAnchor !== undefined)
      updates.recurrence_anchor = input.recurrenceAnchor;
    if (input.occurrenceMaterialization !== undefined)
      updates.occurrence_materialization = input.occurrenceMaterialization;
    if (input.occurrenceNextTrigger !== undefined)
      updates.occurrence_next_trigger = input.occurrenceNextTrigger;
    if (input.occurrenceTemplate !== undefined)
      updates.occurrence_template = input.occurrenceTemplate ?? undefined;
    if (input.occurrencePastHorizon !== undefined)
      updates.occurrence_past_horizon =
        input.occurrencePastHorizon ?? undefined;
    if (input.occurrenceFutureHorizon !== undefined)
      updates.occurrence_future_horizon =
        input.occurrenceFutureHorizon ?? undefined;
    if (input.reminders !== undefined)
      updates.reminders = normalizeReminders(input.reminders);
    if (input.timeEstimate !== undefined)
      updates.timeEstimate = input.timeEstimate ?? undefined;
    if (input.sortOrder !== undefined)
      updates.sortOrder = input.sortOrder ?? undefined;
    if (input.timeEntries !== undefined)
      updates.timeEntries = normalizeTimeEntries(input.timeEntries);
    const customProperties = input.customPropertyPatch
      ? {
          ...(input.customProperties ?? original.customProperties),
          ...input.customPropertyPatch,
        }
      : input.customProperties;
    if (customProperties) {
      for (const key of Object.keys(input.customPropertyPatch ?? {}))
        if (isEmptyCustomValue(customProperties[key]))
          delete customProperties[key];
    }
    if (customProperties !== undefined)
      updates.customProperties = updatedCustomProperties(
        this.config,
        original.customProperties,
        customProperties,
      );

    // The recurrence planner shifts civil dates. Convert existing instants
    // before planning, and retain original bytes for dates it did not change.
    const recurrenceChanged =
      updates.recurrence !== undefined &&
      updates.recurrence !== original.recurrence;
    const anchor = recurrenceChanged
      ? this.withFloatingTaskTimes(original)
      : original;
    const plan = buildTaskUpdatePlan({
      originalTask: anchor,
      updates,
      fieldMapping: this.config.fieldMapping,
      taskTag: this.config.defaults.taskTag,
      storeTitleInFilename: this.config.storeTitleInFilename,
      userFields: this.config.userFields,
      statuses: this.config.statuses,
      now,
      currentDateString:
        context.currentDate ?? todayString(new Date(now), this.config.timezone),
      maintainDueDateOffsetInRecurring:
        this.config.recurrence.maintainDueDateOffset,
    });
    if (
      recurrenceChanged &&
      this.config.timezone &&
      !input.preserveRecurrenceSchedule
    ) {
      const entered = { ...anchor, ...updates };
      if (!(
        original.recurrence &&
        entered.scheduled &&
        entered.recurrence_anchor === "completion"
      )) {
        const next = updateToNextScheduledOccurrence(
          {
            ...entered,
            dateCreated: normalizeTaskDateTime(
              entered.dateCreated,
              this.config.timezone,
            ),
          },
          this.config.recurrence.maintainDueDateOffset,
          { today: todayString(new Date(now), this.config.timezone) },
        );
        plan.updatedTask.scheduled = next.scheduled ?? entered.scheduled;
        plan.updatedTask.due = next.due ?? entered.due;
        if (entered.recurrence && !/DTSTART[:;]/.test(entered.recurrence))
          plan.updatedTask.recurrence =
            addDTSTARTToRecurrenceRule({
              ...plan.updatedTask,
              recurrence: entered.recurrence,
            }) ?? entered.recurrence;
      }
    }
    if (recurrenceChanged) {
      for (const field of ["due", "scheduled"] as const) {
        if (!(field in updates) && plan.updatedTask[field] === anchor[field])
          plan.updatedTask[field] = original[field];
      }
    }
    const plannedTask =
      input.preserveRecurrenceSchedule && input.recurrence !== undefined
        ? {
            ...plan.updatedTask,
            scheduled: original.scheduled,
            due: original.due,
          }
        : plan.updatedTask;
    const updatedTask = this.autoStopAfterCompletion(
      original,
      plannedTask,
      now,
    );
    this.assertValid(updatedTask, original);
    this.assertCustomFields(updatedTask.customProperties);
    const revision = current.revision + 1;
    const base = this.canonicalizeAliases(current.frontmatter, true);
    const patched = applyFrontmatterPatch(
      base,
      plan.frontmatterPatch.filter(
        ({ field }) => field !== this.config.fieldMapping.dateCreated,
      ),
    );
    for (const role of ["due", "scheduled"] as const) {
      if (plannedTask[role] === undefined)
        delete patched[this.config.fieldMapping[role]];
    }
    if (customProperties !== undefined) {
      for (const field of this.config.userFields.filter(
        (candidate) => !candidate.readOnly,
      )) {
        const value = customProperties[field.key];
        if (isEmptyCustomValue(value)) delete patched[field.key];
      }
    }
    const frontmatter = this.writeFrontmatter(
      patched,
      updatedTask,
      current.id,
      revision,
    );
    return this.toTask(updatedTask, frontmatter, revision);
  }

  editCalendar(current: Task, edit: CalendarTaskEdit): Task {
    const plan = planCalendarEdit({
      task: this.taskInfo(current),
      ...edit,
      timezone: this.config.timezone ?? edit.timezone,
      now:
        edit.now === undefined
          ? new Date().toISOString()
          : taskWriteInstant(edit.now),
      fieldMapping: this.config.fieldMapping,
    });
    this.assertValid(plan.updatedTask, this.taskInfo(current));
    this.assertCustomFields(plan.updatedTask.customProperties);
    const revision = current.revision + 1;
    // Apply the exact patch LAST: the generic mapper intentionally omits some
    // empty fields and would otherwise retain deleted history/provider metadata.
    const frontmatter = applyFrontmatterPatch(
      this.writeFrontmatter(
        this.canonicalizeAliases(current.frontmatter, true),
        plan.updatedTask,
        current.id,
        revision,
      ),
      plan.frontmatterPatch,
    );
    return this.toTask(plan.updatedTask, frontmatter, revision);
  }

  toggle(
    current: Task,
    context: { now?: string; currentDate?: string } = {},
  ): Task {
    if (current.recurrence) {
      const original = this.taskInfo(current);
      const now =
        context.now === undefined
          ? new Date().toISOString()
          : taskWriteInstant(context.now);
      const plan = buildRecurringTaskCompletePlan({
        freshTask: this.withFloatingTaskTimes(original),
        targetDate: this.recurringActionDate(
          original,
          now,
          context.currentDate,
        ),
        currentTimestamp: now,
        maintainDueDateOffsetInRecurring:
          this.config.recurrence.maintainDueDateOffset,
      });
      this.advanceRecurringDates(plan.updatedTask, original, now);
      const base = this.canonicalizeAliases(current.frontmatter, true);
      const patched = applyFrontmatterPatch(
        base,
        recurringCompletePlanToFrontmatterPatch(plan, this.config.fieldMapping),
      );
      const updatedTask =
        plan.newComplete && this.config.timeTracking.autoStopOnComplete
          ? stopActiveEntry(plan.updatedTask, now)
          : plan.updatedTask;
      const revision = current.revision + 1;
      const frontmatter = this.writeFrontmatter(
        patched,
        updatedTask,
        current.id,
        revision,
      );
      return this.toTask(updatedTask, frontmatter, revision);
    }
    return this.update(
      current,
      {
        status: current.completed
          ? this.config.defaults.status
          : getDefaultCompletedStatus(this.config.statuses),
      },
      context,
    );
  }

  skip(
    current: Task,
    context: { now?: string; currentDate?: string } = {},
  ): Task {
    if (!current.recurrence) throw new Error("Task is not recurring.");
    const original = this.taskInfo(current);
    const now =
      context.now === undefined
        ? new Date().toISOString()
        : taskWriteInstant(context.now);
    const plan = buildRecurringTaskSkippedPlan({
      freshTask: this.withFloatingTaskTimes(original),
      targetDate: this.recurringActionDate(original, now, context.currentDate),
      currentTimestamp: now,
      maintainDueDateOffsetInRecurring:
        this.config.recurrence.maintainDueDateOffset,
    });
    this.advanceRecurringDates(plan.updatedTask, original, now);
    const base = this.canonicalizeAliases(current.frontmatter, true);
    const patched = applyFrontmatterPatch(
      base,
      recurringSkippedPlanToFrontmatterPatch(plan, this.config.fieldMapping),
    );
    const revision = current.revision + 1;
    const frontmatter = this.writeFrontmatter(
      patched,
      plan.updatedTask,
      current.id,
      revision,
    );
    return this.toTask(plan.updatedTask, frontmatter, revision);
  }

  async materializeOccurrence<Existing extends TaskSummary>(
    parent: Task,
    targetDate: string,
    existingOccurrences: readonly Existing[],
    context: { id: string; now?: string; overrides?: OccurrenceOverrides },
    loadTemplate?: (path: string) => Promise<string>,
  ): Promise<
    | (MaterializeOccurrenceResult & { created: true })
    | { created: false; task: Existing; warnings: string[] }
  > {
    const now =
      context.now === undefined
        ? new Date().toISOString()
        : taskWriteInstant(context.now);
    const parentInfo = this.withFloatingTaskTimes(this.taskInfo(parent));
    const occurrenceInfos = existingOccurrences.map((task) =>
      this.taskInfo(task),
    );
    // A note for a completed or skipped date keeps that state.
    const recordedState = {
      completedStatus: getDefaultCompletedStatus(this.config.statuses),
      skippedStatus: getDefaultSkippedStatus(this.config.statuses),
    };
    let plan = buildMaterializeOccurrencePlan({
      parentTask: parentInfo,
      targetDate,
      currentTimestamp: now,
      existingOccurrences: occurrenceInfos,
      defaultStatus: this.config.defaults.status,
      defaultPriority: this.config.defaults.priority,
      ...recordedState,
      overrides: context.overrides,
    });
    const existing = plan.existingOccurrence
      ? existingOccurrences.find(
          (task) =>
            task.id === plan.existingOccurrence?.id ||
            task.path === plan.existingOccurrence?.path,
        )
      : undefined;
    if (!plan.created) {
      if (!existing)
        throw new Error("The existing occurrence could not be resolved.");
      return {
        task: existing,
        created: false,
        warnings: plan.issues.map((issue) => issue.message),
      };
    }

    let templateFrontmatter: Record<string, unknown> = {};
    let templateWarning: string | undefined;
    if (parentInfo.occurrence_template && loadTemplate) {
      try {
        const draft = this.materializedTaskFromPlan(
          plan.occurrenceTask,
          context.id,
          {},
        );
        const source = await loadTemplate(parentInfo.occurrence_template);
        const input = taskAsCreateInput(draft);
        const expanded = expandTaskTemplate(
          source,
          draft,
          input,
          { ...this.config.templating, enabled: true },
          new Date(now),
        );
        templateFrontmatter = expanded.frontmatter;
        const templateInfo: Partial<TaskInfo> = {
          ...mapTaskFromFrontmatter(
            this.config.fieldMapping,
            this.canonicalizeAliases(expanded.frontmatter, false),
            draft.path,
            this.config.storeTitleInFilename,
            this.config.userFields,
            this.config.statuses,
            this.config.priorities,
          ),
          details: expanded.body,
        };
        plan = buildMaterializeOccurrencePlan({
          parentTask: parentInfo,
          targetDate,
          currentTimestamp: now,
          existingOccurrences: occurrenceInfos,
          defaultStatus: this.config.defaults.status,
          defaultPriority: this.config.defaults.priority,
          ...recordedState,
          templateTask: templateInfo,
          overrides: context.overrides,
        });
      } catch (reason) {
        const message =
          reason instanceof Error
            ? reason.message
            : `template_parse_failed: ${reason}`;
        if (this.config.templating.failureMode === "error") throw reason;
        templateWarning = message.startsWith("template_")
          ? message
          : `template_parse_failed: ${message}`;
      }
    }
    const task = this.materializedTaskFromPlan(
      plan.occurrenceTask,
      context.id,
      templateFrontmatter,
    );
    return {
      task,
      created: true,
      warnings: [
        ...plan.issues.map((issue) => issue.message),
        ...(templateWarning ? [templateWarning] : []),
      ],
    };
  }

  transitionMaterializedOccurrence(
    occurrence: Task,
    parent: Task,
    action: "toggle" | "skip",
    context: { now?: string } = {},
  ): MaterializedOccurrenceTransition {
    const now =
      context.now === undefined
        ? new Date().toISOString()
        : taskWriteInstant(context.now);
    const occurrenceInfo = this.taskInfo(occurrence);
    const originalParent = this.taskInfo(parent);
    const parentInfo = this.withFloatingTaskTimes(originalParent);
    const plan =
      action === "toggle"
        ? isCompletedStatus(occurrenceInfo.status, this.config.statuses)
          ? buildMaterializedOccurrenceUncompletePlan({
              occurrenceTask: occurrenceInfo,
              parentTask: parentInfo,
              activeStatus: this.config.defaults.status,
              currentTimestamp: now,
            })
          : buildMaterializedOccurrenceCompletePlan({
              occurrenceTask: occurrenceInfo,
              parentTask: parentInfo,
              completedStatus: getDefaultCompletedStatus(this.config.statuses),
              currentTimestamp: now,
              maintainDueDateOffsetInRecurring:
                this.config.recurrence.maintainDueDateOffset,
            })
        : isSkippedStatus(occurrenceInfo.status, this.config.statuses)
          ? buildMaterializedOccurrenceUnskipPlan({
              occurrenceTask: occurrenceInfo,
              parentTask: parentInfo,
              activeStatus: this.config.defaults.status,
              currentTimestamp: now,
            })
          : buildMaterializedOccurrenceSkipPlan({
              occurrenceTask: occurrenceInfo,
              parentTask: parentInfo,
              skippedStatus: getDefaultSkippedStatus(this.config.statuses),
              currentTimestamp: now,
              maintainDueDateOffsetInRecurring:
                this.config.recurrence.maintainDueDateOffset,
            });
    const updatedOccurrence = this.autoStopAfterCompletion(
      occurrenceInfo,
      plan.updatedOccurrenceTask,
      now,
    );
    this.preserveUnchangedTaskTimes(plan.updatedParentTask, originalParent);
    return {
      occurrence: this.finishPlannedTask(occurrence, updatedOccurrence),
      parent: this.finishPlannedTask(parent, plan.updatedParentTask),
      materializeNextDate: plan.materializeNextDate,
    };
  }

  startTimeTracking(
    current: Task,
    context: { now?: string; start?: string; description?: string } = {},
  ): Task {
    const original = this.taskInfo(current);
    if (getActiveTimeEntry(original))
      throw new Error(
        "time_tracking_already_active: This task is already being timed.",
      );
    const now = canonicalMutationInstant(
      context.now ?? new Date().toISOString(),
      original,
    );
    const start = canonicalInstant(context.start ?? now);
    const plan = buildStartTimeTrackingPlan(
      original,
      now,
      start,
      context.description ?? this.config.timeTracking.defaultSessionDescription,
    );
    return this.finishPlannedTask(current, plan.updatedTask);
  }

  stopTimeTracking(
    current: Task,
    context: { now?: string; stop?: string } = {},
  ): Task {
    const original = this.taskInfo(current);
    const active = getActiveTimeEntry(original);
    if (!active)
      throw new Error("no_active_time_entry: This task has no running timer.");
    const now = canonicalMutationInstant(
      context.now ?? new Date().toISOString(),
      original,
    );
    const stop = canonicalInstant(context.stop ?? now);
    if (new Date(stop).getTime() < new Date(active.startTime).getTime())
      throw new Error(
        "invalid_time_entry: A session cannot end before it starts.",
      );
    const plan = buildStopTimeTrackingPlan(original, active, now, stop);
    return this.finishPlannedTask(current, plan.updatedTask);
  }

  replaceTimeEntries(
    current: Task,
    entries: readonly TaskTimeEntry[],
    context: { now?: string } = {},
  ): Task {
    const original = this.taskInfo(current);
    const now = canonicalMutationInstant(
      context.now ?? new Date().toISOString(),
      original,
    );
    const updated = replaceTimeEntries(
      original,
      normalizeTimeEntries(entries),
      now,
    );
    return this.finishPlannedTask(current, updated);
  }

  removeTimeEntry(
    current: Task,
    index: number,
    context: { now?: string } = {},
  ): Task {
    const original = this.taskInfo(current);
    const now = canonicalMutationInstant(
      context.now ?? new Date().toISOString(),
      original,
    );
    const plan = buildDeleteTimeEntryPlan(original, index, now);
    return this.finishPlannedTask(current, plan.updatedTask);
  }

  private completeTaskInfo(
    mapped: Partial<TaskInfo>,
    path: string,
    body: string | undefined,
  ): TaskInfo {
    const normalized = mapped as Partial<TaskInfo> & Record<string, unknown>;
    // Each caller supplies a freshly decoded record or a fresh plan copy.
    for (const field of this.config.userFields) delete normalized[field.key];
    return Object.assign(normalized, {
      id: normalized.id,
      path,
      title: normalized.title ?? "",
      status: normalized.status ?? "",
      priority: normalized.priority ?? this.config.defaults.priority,
      archived: normalized.archived ?? false,
      details: body,
    });
  }

  private toTask(
    info: TaskInfo,
    frontmatter: Record<string, unknown>,
    revision: number,
  ): Task {
    return Object.assign(this.toTaskSummary(info, frontmatter, revision), {
      body: info.details ?? "",
    });
  }

  private toTaskSummary(
    info: TaskInfo,
    frontmatter: Record<string, unknown>,
    revision: number,
  ): TaskSummary {
    const storedDependencies = normalizeDependencyList(
      frontmatter[this.config.fieldMapping.blockedBy],
    );
    return {
      id: info.id ?? info.path,
      path: info.path,
      title: info.title,
      status: info.status,
      completed: isCompletedStatus(info.status, this.config.statuses),
      archived: info.archived,
      priority: info.priority,
      due: info.due,
      scheduled: info.scheduled,
      timezone: this.config.timezone,
      createdAt: readTaskInstant(info.dateCreated, this.config.timezone) ?? "",
      updatedAt: readTaskInstant(info.dateModified, this.config.timezone) ?? "",
      completedDate: info.completedDate,
      tags: info.tags ?? [],
      contexts: info.contexts ?? [],
      projects: info.projects ?? [],
      attachments: info.attachments ?? [],
      assignees: info.assignees ?? [],
      blockedBy: storedDependencies ?? info.blockedBy ?? [],
      recurrence: info.recurrence,
      recurrenceAnchor: info.recurrence_anchor,
      recurrenceParent: info.recurrence_parent,
      occurrenceDate: info.occurrence_date,
      occurrenceMaterialization:
        info.occurrence_materialization ??
        this.config.occurrences.defaultMaterialization,
      occurrenceNextTrigger:
        info.occurrence_next_trigger ??
        this.config.occurrences.defaultNextTrigger,
      occurrenceTemplate: info.occurrence_template,
      occurrencePastHorizon:
        info.occurrence_past_horizon ?? this.config.occurrences.pastHorizon,
      occurrenceFutureHorizon:
        info.occurrence_future_horizon ?? this.config.occurrences.futureHorizon,
      skipped: isSkippedStatus(info.status, this.config.statuses),
      completeInstances: info.complete_instances ?? [],
      skippedInstances: info.skipped_instances ?? [],
      reminders: info.reminders ?? [],
      timeEstimate: info.timeEstimate,
      sortOrder: info.sortOrder,
      timeEntries: normalizeTimeEntries(info.timeEntries ?? []),
      customProperties: info.customProperties ?? {},
      revision,
      frontmatter,
    };
  }

  private writeFrontmatter(
    base: Record<string, unknown> | undefined,
    info: Partial<TaskInfo>,
    id: string,
    revision: number,
  ): Record<string, unknown> {
    const fields = this.config.fieldMapping;
    const mapped = mapTaskToFrontmatter(
      fields,
      info,
      this.config.defaults.taskTag,
      this.config.storeTitleInFilename,
      this.config.userFields,
    );
    const result = base ? { ...base, ...mapped } : mapped;
    const created = base?.[fields.dateCreated];
    if (
      typeof created === "string" &&
      readTaskInstant(created, this.config.timezone) === info.dateCreated
    )
      result[fields.dateCreated] = created;
    // The mapper omits empty reminders and skipped history. A Connect patch
    // must retain [] when the user clears either field.
    if (info.reminders?.length === 0) result[fields.reminders] = [];
    if (
      info.skipped_instances?.length === 0 &&
      base &&
      Object.hasOwn(base, fields.skippedInstances)
    )
      result[fields.skippedInstances] = [];
    result.id = id;
    result.mobileRevision = revision;
    return result;
  }

  private canonicalizeAliases(
    source: Record<string, unknown>,
    removeAliases: boolean,
  ): Record<string, unknown> {
    let result = removeAliases ? { ...source } : source;
    for (const { canonical, aliases } of this.fieldAliases) {
      if (!Object.hasOwn(result, canonical)) {
        for (const alias of aliases) {
          if (!Object.hasOwn(result, alias)) continue;
          if (result === source) result = { ...source };
          result[canonical] = result[alias];
          break;
        }
      }
      if (removeAliases) {
        for (const alias of aliases) delete result[alias];
      }
    }
    if (
      !this.customFieldsByLower.size ||
      (!removeAliases &&
        this.config.userFields.every(({ key }) => Object.hasOwn(result, key)))
    )
      return result;

    // A sparse record may omit most configured fields. Scan its keys once,
    // retaining only legacy spellings in their original precedence order.
    const matches = new Map<string, string[]>();
    for (const spelling of Object.keys(result)) {
      const fields = this.customFieldsByLower.get(spelling.toLocaleLowerCase());
      if (!fields) continue;
      for (const key of fields) {
        if (spelling === key) continue;
        const aliases = matches.get(key);
        if (aliases) aliases.push(spelling);
        else matches.set(key, [spelling]);
      }
    }
    if (matches.size) {
      for (const { key } of this.config.userFields) {
        const aliases = matches.get(key);
        if (!aliases) continue;
        if (!Object.hasOwn(result, key)) {
          if (result === source) result = { ...source };
          result[key] = result[aliases[0]!];
        }
        if (removeAliases) {
          for (const alias of aliases) delete result[alias];
        }
      }
    }
    return result;
  }

  /**
   * Refuse a task that breaks a rule. `kept` is the record before an edit:
   * an error it already had, with the same code, field and message, is
   * allowed, so a task with a status the vocabulary doesn't list, or a
   * completed task with no completedDate, can still be renamed or moved.
   * An edit that introduces a problem, such as choosing an unlisted status,
   * is still refused.
   */
  private assertValid(task: Partial<TaskInfo>, kept?: Partial<TaskInfo>): void {
    const { issues } = evaluateCoreValidation(task, this.config.statuses);
    if (!issues.some((issue) => issue.severity === "error")) return;
    if (!kept) throw new TaskNotesValidationError(issues);

    const key = (issue: TaskValidationIssue) =>
      `${issue.code}\u0000${issue.field ?? ""}\u0000${issue.message}`;
    const existing = new Set(
      evaluateCoreValidation(kept, this.config.statuses)
        .issues.filter((issue) => issue.severity === "error")
        .map(key),
    );
    const introduced = issues.filter(
      (issue) => issue.severity !== "error" || !existing.has(key(issue)),
    );
    if (introduced.some((issue) => issue.severity === "error"))
      throw new TaskNotesValidationError(introduced);
  }

  private assertCustomFields(
    values: Record<string, unknown> | undefined,
  ): void {
    for (const field of this.config.userFields) {
      const value = values?.[field.key];
      if (field.required && !field.readOnly && isEmptyCustomValue(value))
        throw new Error(
          `required_custom_field: ${field.displayName || field.key} is required.`,
        );
      if (isEmptyCustomValue(value)) continue;
      if (
        field.inputKind === "enum" &&
        !field.options?.some((option) => option.value === value)
      )
        throw new Error(
          `invalid_custom_field: ${field.displayName || field.key} must use an allowed value.`,
        );
      if (
        field.inputKind === "datetime" &&
        (typeof value !== "string" ||
          !/(?:Z|[+-]\d{2}:\d{2})$/.test(value) ||
          Number.isNaN(Date.parse(value)))
      )
        throw new Error(
          `invalid_custom_field: ${field.displayName || field.key} must be an RFC 3339 date-time.`,
        );
    }
  }

  private taskPath(
    frontmatter: Record<string, unknown>,
    title: string,
    id: string,
    now = new Date(),
  ): string {
    return taskPath(
      this.recordsFolder,
      this.pathPattern,
      frontmatter,
      title,
      id,
      now,
    );
  }

  /** Calendar rows may come from any implementing type, not just the primary
   * collection configuration. Their decoded semantic fields are authoritative;
   * reuse mapping for aliases/custom/provider metadata rather than remapping rows. */
  calendarTaskInfo(current: TaskSummary): TaskInfo {
    return {
      ...this.taskInfo(current),
      id: current.id || current.path,
      title: current.title,
      status: current.status,
      priority: current.priority,
      archived: current.archived,
      scheduled: current.scheduled,
      due: current.due,
      dateCreated: current.createdAt || undefined,
      dateModified: current.updatedAt || undefined,
      recurrence: current.recurrence,
      recurrence_anchor: current.recurrenceAnchor,
      complete_instances: current.completeInstances,
      skipped_instances: current.skippedInstances,
      recurrence_parent: current.recurrenceParent,
      occurrence_date: current.occurrenceDate,
      timeEstimate: current.timeEstimate,
      timeEntries: current.timeEntries,
    };
  }

  /** Shared normalized adapter, including configured aliases and provider metadata. */
  taskInfo(current: TaskSummary): TaskInfo {
    const info = this.completeTaskInfo(
      mapTaskFromFrontmatter(
        this.config.fieldMapping,
        this.canonicalizeAliases(current.frontmatter, false),
        current.path,
        this.config.storeTitleInFilename,
        this.config.userFields,
        this.config.statuses,
        this.config.priorities,
      ),
      current.path,
      "body" in current && typeof current.body === "string"
        ? current.body
        : undefined,
    );
    return {
      ...info,
      dateCreated: readTaskInstant(info.dateCreated, this.config.timezone),
      dateModified: readTaskInstant(info.dateModified, this.config.timezone),
    };
  }

  private withFloatingTaskTimes<T extends Partial<TaskInfo>>(task: T): T {
    return {
      ...task,
      scheduled: normalizeTaskDateTime(task.scheduled, this.config.timezone),
      due: normalizeTaskDateTime(task.due, this.config.timezone),
    };
  }

  private advanceRecurringDates(
    updated: TaskInfo,
    original: TaskInfo,
    now: string,
  ): void {
    const anchor = this.withFloatingTaskTimes(original);
    const next = updateToNextScheduledOccurrence(
      { ...updated, scheduled: anchor.scheduled, due: anchor.due },
      this.config.recurrence.maintainDueDateOffset,
      { today: todayString(new Date(now), this.config.timezone) },
    );
    updated.scheduled = next.scheduled ?? anchor.scheduled;
    updated.due = next.due ?? anchor.due;
    this.preserveUnchangedTaskTimes(updated, original);
  }

  private preserveUnchangedTaskTimes(
    updated: TaskInfo,
    original: TaskInfo,
  ): void {
    for (const field of ["due", "scheduled"] as const) {
      if (
        updated[field] ===
        normalizeTaskDateTime(original[field], this.config.timezone)
      )
        updated[field] = original[field];
    }
  }

  private recurringActionDate(
    task: TaskInfo,
    now: string,
    date?: string,
  ): Date | undefined {
    const day =
      date ??
      (task.recurrence_anchor === "completion" || !task.scheduled
        ? todayString(new Date(now), this.config.timezone)
        : undefined);
    return day ? new Date(`${day}T00:00:00Z`) : undefined;
  }

  private finishPlannedTask(current: Task, updated: TaskInfo): Task {
    this.assertValid(updated, this.taskInfo(current));
    const revision = current.revision + 1;
    const base = this.canonicalizeAliases(current.frontmatter, true);
    if (updated.completedDate === undefined)
      delete base[this.config.fieldMapping.completedDate];
    const frontmatter = this.writeFrontmatter(
      base,
      updated,
      current.id,
      revision,
    );
    return this.toTask(updated, frontmatter, revision);
  }

  private materializedTaskFromPlan(
    planned: Partial<TaskInfo>,
    id: string,
    base: Record<string, unknown>,
  ): Task {
    const title = requiredTitle(planned.title ?? "");
    const fallbackPath = makeTaskPath(title, id, this.recordsFolder);
    const info = this.completeTaskInfo(
      {
        ...this.withFloatingTaskTimes(planned),
        dateCreated:
          planned.dateCreated &&
          taskWriteInstant(
            readTaskInstant(planned.dateCreated, this.config.timezone) ??
              planned.dateCreated,
          ),
        dateModified:
          planned.dateModified &&
          taskWriteInstant(
            readTaskInstant(planned.dateModified, this.config.timezone) ??
              planned.dateModified,
          ),
        reminders: normalizeReminders(planned.reminders),
        id,
        path: fallbackPath,
        title,
        archived: false,
      },
      fallbackPath,
      planned.details ?? "",
    );
    this.assertValid(info);
    this.assertCustomFields(info.customProperties);
    const frontmatter = this.writeFrontmatter(base, info, id, 1);
    const withPath = {
      ...info,
      path: this.taskPath(frontmatter, title, id),
    };
    return this.toTask(withPath, frontmatter, 1);
  }

  recordsFolderPath(): string {
    return this.recordsFolder;
  }

  archiveDestination(task: Task, archived: boolean): string | undefined {
    if (!this.config.archive.moveOnArchive) return undefined;
    const folder = normalizeCollectionFolder(
      archived ? this.config.archive.folder : this.recordsFolder,
    );
    const name = task.path.slice(task.path.lastIndexOf("/") + 1);
    const path = `${folder}/${name}`;
    return path === task.path ? undefined : path;
  }

  private autoStopAfterCompletion(
    original: TaskInfo,
    updated: TaskInfo,
    now: string,
  ): TaskInfo {
    if (
      !this.config.timeTracking.autoStopOnComplete ||
      isCompletedStatus(original.status, this.config.statuses) ||
      !isCompletedStatus(updated.status, this.config.statuses)
    )
      return updated;
    return stopActiveEntry(updated, now);
  }
}

function stopActiveEntry(task: TaskInfo, now: string): TaskInfo {
  const active = getActiveTimeEntry(task);
  if (!active) return task;
  const modified = canonicalMutationInstant(now, task);
  const stop =
    Date.parse(modified) < Date.parse(active.startTime)
      ? canonicalInstant(active.startTime)
      : modified;
  return buildStopTimeTrackingPlan(task, active, stop, stop).updatedTask;
}

function occurrenceState(
  value: string | undefined,
  statuses: TaskNotesModelConfig["statuses"],
): "active" | "completed" | "skipped" {
  if (isCompletedStatus(value, statuses)) return "completed";
  if (isSkippedStatus(value, statuses)) return "skipped";
  return "active";
}

function normalizeTimeEntries(
  entries: readonly TaskTimeEntry[],
): TaskTimeEntry[] {
  let active = 0;
  return entries.map((entry) => {
    const startTime = canonicalInstant(entry.startTime);
    const endTime = entry.endTime ? canonicalInstant(entry.endTime) : undefined;
    if (endTime && new Date(endTime).getTime() < new Date(startTime).getTime())
      throw new Error(
        "invalid_time_entry: A session cannot end before it starts.",
      );
    if (!endTime && ++active > 1)
      throw new Error(
        "multiple_active_time_entries: A task can have only one running timer.",
      );
    return {
      startTime,
      ...(endTime ? { endTime } : {}),
      ...(entry.description === undefined
        ? {}
        : { description: entry.description }),
    };
  });
}

function taskWriteInstant(value: string): string {
  if (!/(?:Z|[+-]\d{2}:\d{2})$/i.test(value))
    throw new Error(
      "invalid_datetime_value: An explicit timezone is required.",
    );
  if (!Number.isFinite(Date.parse(value)))
    throw new Error("invalid_datetime_value: The timestamp is invalid.");
  return value;
}

function canonicalInstant(value: string): string {
  const trimmed = value.trim();
  if (!/(?:Z|[+-]\d{2}:\d{2})$/.test(trimmed))
    throw new Error(
      "invalid_datetime_value: Time entries require an explicit timezone.",
    );
  const parsed = new Date(trimmed);
  if (Number.isNaN(parsed.getTime()))
    throw new Error(
      "invalid_datetime_value: The time entry datetime is invalid.",
    );
  return parsed.toISOString().replace(/\.\d{3}Z$/, "Z");
}

function canonicalMutationInstant(
  value: string,
  task: Partial<TaskInfo>,
): string {
  const candidate = canonicalInstant(value);
  const stored = [task.dateCreated, task.dateModified]
    .map((entry) => (entry ? Date.parse(entry) : Number.NaN))
    .filter(Number.isFinite);
  const minimum = stored.length
    ? Math.max(...stored)
    : Number.NEGATIVE_INFINITY;
  if (Date.parse(candidate) >= minimum) return candidate;
  return new Date(Math.ceil(minimum / 1_000) * 1_000)
    .toISOString()
    .replace(/\.\d{3}Z$/, "Z");
}

function withUserFieldDefaults(
  config: TaskCollectionConfiguration,
  supplied: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  const values: Record<string, unknown> = {};
  for (const field of config.userFields) {
    if (field.defaultValue !== undefined)
      values[field.key] = field.defaultValue;
  }
  for (const [key, value] of Object.entries(supplied ?? {})) {
    const field = config.userFields.find((candidate) => candidate.key === key);
    if (!field?.readOnly) values[key] = value;
  }
  return Object.keys(values).length ? values : undefined;
}

function updatedCustomProperties(
  config: TaskCollectionConfiguration,
  current: Record<string, unknown> | undefined,
  supplied: Record<string, unknown>,
): Record<string, unknown> {
  const result = { ...supplied };
  for (const field of config.userFields) {
    if (!field.readOnly) continue;
    if (current && Object.prototype.hasOwnProperty.call(current, field.key))
      result[field.key] = current[field.key];
    else delete result[field.key];
  }
  return result;
}

function taskAsCreateInput(task: Task): CreateTaskInput {
  return {
    title: task.title,
    status: task.status,
    priority: task.priority,
    due: task.due,
    scheduled: task.scheduled,
    body: task.body,
    tags: task.tags,
    contexts: task.contexts,
    projects: task.projects,
    attachments: task.attachments,
    assignees: task.assignees,
    blockedBy: task.blockedBy,
    reminders: task.reminders,
    timeEstimate: task.timeEstimate,
    customProperties: task.customProperties,
  };
}

function normalizeReminders(
  reminders: CreateTaskInput["reminders"],
): CreateTaskInput["reminders"] {
  return reminders?.map((reminder) =>
    reminder.type === "absolute" && reminder.absoluteTime
      ? { ...reminder, absoluteTime: taskWriteInstant(reminder.absoluteTime) }
      : reminder,
  );
}

function normalizeDependencies(
  dependencies: CreateTaskInput["blockedBy"],
): NonNullable<CreateTaskInput["blockedBy"]> | undefined {
  if (dependencies === undefined) return undefined;
  const seen = new Set<string>();
  return dependencies.flatMap((dependency) => {
    const uid = dependency.uid.trim();
    const key = uid.toLocaleLowerCase();
    if (!uid || seen.has(key)) return [];
    seen.add(key);
    const gap = dependency.gap?.trim();
    return [
      {
        uid,
        reltype: dependency.reltype ?? "FINISHTOSTART",
        ...(gap ? { gap } : {}),
      },
    ];
  });
}

function requiredTitle(value: string): string {
  const title = value.trim();
  if (!title) throw new Error("A task title is required.");
  return title;
}

function integerValue(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value > 0
    ? value
    : undefined;
}
