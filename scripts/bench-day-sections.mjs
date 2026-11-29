import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { cpus } from "node:os";
import { resolve, extname } from "node:path";
import { pathToFileURL } from "node:url";

// Node's TS loader needs the extension for the app's relative imports.
registerHooks({
  resolve(specifier, context, next) {
    return next(
      specifier.startsWith(".") && !extname(specifier)
        ? specifier + ".ts"
        : specifier,
      context,
    );
  },
});

const [baseline, candidate = "."] = process.argv.slice(2);
assert(baseline, "Pass the root of the baseline source tree");
const load = (root, name) =>
  import(pathToFileURL(resolve(root, "src/domain", name + ".ts")));
const today = "2026-11-01";
const sizes = [60, 1000, 10000];
function makeRows(size) {
  return Array.from({ length: size }, (_, i) => {
    const day = new Date(Date.UTC(2026, 9, 10 + ((i * 47) % 36)))
      .toISOString()
      .slice(0, 10);
    const id = "task-" + i;
    return {
      values: {},
      task: {
        id,
        title: "Réviser " + i,
        path: "tasks/" + id + ".md",
        scheduled:
          i % 5 === 0 ? undefined : day + (i % 4 === 0 ? "T03:30:00Z" : ""),
        due: i % 3 === 0 ? day : undefined,
        timezone: "America/New_York",
        projects: ["[[Project " + (i % 17) + "]]"],
        tags: ["plan"],
        blockedBy: i % 7 === 0 ? [{ uid: "task-1" }] : [],
        completed: false,
        archived: false,
      },
    };
  });
}
function measure(operation) {
  const start = performance.now();
  const value = operation();
  return { ms: performance.now() - start, value };
}
function stats(samples) {
  const times = [...samples].sort((a, b) => a - b);
  const middle = times.length / 2;
  return {
    medianMs: (times[middle - 1] + times[middle]) / 2,
    p95Ms: times[Math.ceil(times.length * 0.95) - 1],
  };
}
const base = await load(baseline, "task-list-sections");
const head = await load(candidate, "task-list-sections");
console.log({ node: process.version, cpu: cpus()[0].model });
for (const size of sizes) {
  const rows = makeRows(size);
  if (process.argv.includes("--profile")) {
    const tasks = rows.map((row) => row.task);
    const { taskRowRelations } = await load(baseline, "task-row-relations");
    const { projectShortcuts } = await load(baseline, "project-shortcuts");
    const { navigationTaskCounts } = await load(
      baseline,
      "navigation-task-counts",
    );
    for (const [name, operation] of Object.entries({
      daySections: () => base.sectionTaskViewRows(rows, "day", today),
      navigationCounts: () => navigationTaskCounts(tasks, today),
      projectShortcuts: () => projectShortcuts(tasks),
      rowRelations: () => taskRowRelations(tasks),
    })) {
      for (let i = 0; i < 4; i++) operation();
      console.log({
        size,
        name,
        ...stats(Array.from({ length: 12 }, () => measure(operation).ms)),
      });
    }
    continue;
  }
  const candidateRows = makeRows(size);
  const operations = [
    () => base.sectionTaskViewRows(rows, "day", today),
    () => head.sectionTaskViewRows(candidateRows, "day", today),
  ];
  const samples = [[], []];
  for (let pair = 0; pair < 48; pair++) {
    const first = pair % 2;
    const a = measure(operations[first]);
    const b = measure(operations[1 - first]);
    assert.deepStrictEqual(a.value, b.value);
    if (pair >= 8) {
      samples[first].push(a.ms);
      samples[1 - first].push(b.ms);
    }
  }
  console.log({
    size,
    baseline: stats(samples[0]),
    candidate: stats(samples[1]),
  });
}
