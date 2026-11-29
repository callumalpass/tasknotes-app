import { linkTarget } from "./completion";

import type { TaskSummary } from "./task";

/** What a list row says about a task's place among other tasks. */
export interface TaskRowRelation {
  /** Tasks that name this one as a project; archived ones are left out. */
  subtasks: number;
  subtasksDone: number;
  /** Dependencies that resolve to a task still waiting to be done. */
  blockedBy: number;
}

export type TaskRowRelations = Record<string, TaskRowRelation>;

/**
 * Only tasks with something to show appear in the result.
 */
export function taskRowRelations(
  tasks: Iterable<TaskSummary>,
): TaskRowRelations {
  const all = [...tasks];
  let byId: Map<string, TaskSummary> | undefined;
  let byTarget: Map<string, TaskSummary> | undefined;
  const resolved = new Map<string, TaskSummary | undefined>();
  const resolve = (link: string): TaskSummary | undefined => {
    if (resolved.has(link)) return resolved.get(link);
    byTarget ??= indexLinkTargets(all);
    const task = byTarget.get(normalize(link));
    resolved.set(link, task);
    return task;
  };

  const relations: TaskRowRelations = {};
  const relation = (id: string) =>
    (relations[id] ??= { subtasks: 0, subtasksDone: 0, blockedBy: 0 });

  for (const task of all) {
    if (!task.archived && task.projects?.length) {
      const parents = task.projects.length > 1 ? new Set<string>() : undefined;
      for (const project of task.projects) {
        const parent = resolve(project);
        if (!parent || parent.id === task.id || parents?.has(parent.id))
          continue;
        parents?.add(parent.id);
        const entry = relation(parent.id);
        entry.subtasks += 1;
        if (task.completed) entry.subtasksDone += 1;
      }
    }
    if (task.completed || task.archived || !task.blockedBy?.length) continue;
    byId ??= indexTaskIds(all);
    const blockers = task.blockedBy.length > 1 ? new Set<string>() : undefined;
    let count = 0;
    for (const { uid } of task.blockedBy) {
      const blocker = byId.get(uid) ?? resolve(uid);
      if (
        blocker &&
        blocker.id !== task.id &&
        !blocker.completed &&
        !blocker.archived
      ) {
        blockers?.add(blocker.id);
        count++;
      }
    }
    if (count) relation(task.id).blockedBy = blockers?.size ?? count;
  }
  return relations;
}

function indexTaskIds(tasks: readonly TaskSummary[]) {
  const byId = new Map<string, TaskSummary>();
  for (const task of tasks) byId.set(task.id, task);
  return byId;
}

function indexLinkTargets(tasks: readonly TaskSummary[]) {
  const byTarget = new Map<string, TaskSummary>();
  for (const task of tasks) {
    const path = normalize(task.path);
    const slash = path.lastIndexOf("/");
    // Full paths and basenames occupy distinct keys. A duplicate path uses
    // the last task at that path, while a basename uses the first match.
    if (slash >= 0) byTarget.set(path, task);
    const name = path.slice(slash + 1);
    if (name && !byTarget.has(name)) byTarget.set(name, task);
  }
  return byTarget;
}

function normalize(value: string): string {
  const target = linkTarget(value);
  // Printable ASCII has the same lowercase form in every locale except for
  // uppercase I in Turkish and Azerbaijani.
  return /^[ -~]*$/.test(target) && !target.includes("I")
    ? target.toLowerCase()
    : target.toLocaleLowerCase();
}
