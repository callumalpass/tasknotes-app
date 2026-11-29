import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { cpus } from "node:os";
import { extname, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const [baseline, candidate, order] = process.argv.slice(2);
assert(
  baseline && candidate && ["baseline", "candidate", "profile"].includes(order),
  "Pass baseline root, candidate root, and baseline, candidate or profile",
);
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
const load = (root, name) =>
  import(pathToFileURL(resolve(root, "src/domain", name + ".ts")));
const context = {
  timezone: "America/New_York",
  now: "2026-03-08T15:00:00Z",
  settings: { showScheduledToDueSpan: true },
};
const range = { start: "2026-03-01", end: "2026-04-01" };
function makeTasks(size) {
  const day = (n) => new Date(Date.UTC(2026, 2, n)).toISOString().slice(0, 10);
  return Array.from({ length: size }, (_, i) => {
    const start = ((i * 17) % 35) - 2;
    const id = "task-" + i;
    return {
      id,
      path: "tasks/" + id + ".md",
      title: "Réviser 東京 " + i,
      scheduled: day(start) + (i % 7 === 0 ? "T09:00" : ""),
      due: i % 4 ? day(start + 2 + (i % 12)) : undefined,
      status: "open",
      projects: ["[[Project " + (i % 13) + "]]"],
      blockedBy: i % 11 ? [] : [{ uid: "task-1" }],
      timeEntries: [],
      revision: 1,
      frontmatter: {},
    };
  });
}

async function calendarOperation(root, tasks) {
  const { AppCalendarEntryIndex } = await load(root, "calendar-events");
  const index = new AppCalendarEntryIndex(undefined, context);
  const execution = { rows: tasks.map((task) => ({ task, values: {} })) };
  return () => index.entries(execution, range, tasks, context);
}

function measure(operation) {
  const start = performance.now();
  const value = operation();
  return { ms: performance.now() - start, value };
}
function stats(samples) {
  const times = [...samples].sort((a, b) => a - b);
  return {
    median: (times[times.length / 2 - 1] + times[times.length / 2]) / 2,
    p95: times[Math.ceil(times.length * 0.95) - 1],
  };
}

console.log(
  JSON.stringify({ node: process.version, cpu: cpus()[0].model, order }),
);
for (const size of [60, 1000, 10000]) {
  const roots =
    order === "candidate" ? [candidate, baseline] : [baseline, candidate];
  const tasks = makeTasks(size);
  const first = await calendarOperation(roots[0], tasks);
  if (order === "profile") {
    const { projectShortcuts } = await load(baseline, "project-shortcuts");
    const { taskRowRelations } = await load(baseline, "task-row-relations");
    for (const [name, op] of Object.entries({
      calendar: first,
      projects: () => projectShortcuts(tasks),
      relations: () => taskRowRelations(tasks),
    })) {
      for (let i = 0; i < 6; i++) op();
      console.log(
        JSON.stringify({
          size,
          name,
          ...stats(Array.from({ length: 12 }, () => measure(op).ms)),
        }),
      );
    }
    continue;
  }
  const operations = [
    first,
    await calendarOperation(roots[1], makeTasks(size)),
  ];
  const samples = [[], []];
  const warmup = size === 60 ? 100 : size === 1000 ? 24 : 8;
  for (let pair = 0; pair < warmup + 40; pair++) {
    const i = pair % 2;
    const a = measure(operations[i]);
    const b = measure(operations[1 - i]);
    // Array comparison verifies the observable insertion order of Map keys too.
    assert.deepStrictEqual([...a.value], [...b.value]);
    if (pair >= warmup) {
      samples[i].push(a.ms);
      samples[1 - i].push(b.ms);
    }
  }
  const base = order === "baseline" ? 0 : 1;
  const before = stats(samples[base]);
  const after = stats(samples[1 - base]);
  console.log(JSON.stringify({ size, baseline: before, candidate: after }));
  if (after.median > before.median || after.p95 > before.p95)
    process.exitCode = 1;
}
