import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { cpus } from "node:os";
import { extname, resolve } from "node:path";
import { pathToFileURL } from "node:url";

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

const [baseline, candidate, mode] = process.argv.slice(2);
assert(
  baseline &&
    candidate &&
    ["--baseline-first", "--candidate-first", "--profile"].includes(mode),
  "Pass baseline root, candidate root and process order or --profile",
);
const candidateFirst = mode === "--candidate-first";
const roots = candidateFirst ? [candidate, baseline] : [baseline, candidate];
const load = (root, name) =>
  import(pathToFileURL(resolve(root, "src/domain", name + ".ts")));
const first = await load(roots[0], "task-occurrence");
const second = await load(roots[1], "task-occurrence");

function makeTasks(size) {
  return Array.from({ length: size }, (_, index) => {
    const day = String(1 + ((index * 17) % 28)).padStart(2, "0");
    const date = "2026-03-" + day;
    const id = "task-" + index;
    return {
      id,
      path: "tasks/" + id + ".md",
      title: "Réviser 東京 " + index,
      scheduled: [
        undefined,
        date,
        date + "T09:30",
        date + "T04:15:23.125Z",
        date + "T01:35:47-05:00",
      ][index % 5],
      createdAt: date + "T04:30:31Z",
      timezone: index % 7 ? "America/New_York" : "Asia/Kathmandu",
      recurrence: [
        undefined,
        "FREQ=DAILY;COUNT=28",
        undefined,
        "FREQ=WEEKLY;BYDAY=MO,WE",
        undefined,
        "FREQ=DAILY;UNTIL=20260325T235959Z",
      ][index % 6],
      completeInstances: index % 9 ? [] : ["2026-03-08"],
      skippedInstances: index % 11 ? [] : ["2026-03-11"],
      archived: index % 41 === 0,
      completed: index % 19 === 0,
      tags: ["équipe"],
      contexts: [],
      projects: ["[[Projet " + (index % 9) + "]]"],
      blockedBy: index % 13 ? [] : [{ uid: "task-1" }],
    };
  });
}

function operations(api, tasks) {
  return {
    today: () => api.projectTodayTasks(tasks, "2026-03-01", "2026-03-08", 100),
    upcoming: () =>
      api.projectUpcomingTasks(tasks, "2026-03-08", "2026-04-08", 100),
  };
}
function measure(operation) {
  const start = performance.now();
  const result = operation();
  return { result, ms: performance.now() - start };
}
function stats(samples) {
  const times = [...samples].sort((a, b) => a - b);
  const mid = times.length / 2;
  return {
    median: (times[mid - 1] + times[mid]) / 2,
    p95: times[Math.ceil(times.length * 0.95) - 1],
  };
}
console.log(
  JSON.stringify({ node: process.version, cpu: cpus()[0].model, mode }),
);
for (const size of [60, 1000, 10000]) {
  const tasks = makeTasks(size);
  const a = operations(first, tasks);
  if (mode === "--profile") {
    const { taskRowRelations } = await load(baseline, "task-row-relations");
    const { projectShortcuts } = await load(baseline, "project-shortcuts");
    const { navigationTaskCounts } = await load(
      baseline,
      "navigation-task-counts",
    );
    for (const [name, operation] of Object.entries({
      ...a,
      relations: () => taskRowRelations(tasks),
      projects: () => projectShortcuts(tasks),
      navigation: () => navigationTaskCounts(tasks, "2026-03-08"),
    })) {
      const samples = [];
      for (let i = 0; i < 16; i++) {
        await Promise.resolve();
        const { ms } = measure(operation);
        if (i >= 4) samples.push(ms);
      }
      console.log(JSON.stringify({ size, name, ...stats(samples) }));
    }
    continue;
  }
  const b = operations(second, makeTasks(size));
  for (const name of Object.keys(a)) {
    const ops = [a[name], b[name]];
    const samples = [[], []];
    for (let pair = 0; pair < 48; pair++) {
      const order = pair % 2;
      // Start each projection after pending per-batch caches have cleared.
      await Promise.resolve();
      const left = measure(ops[order]);
      await Promise.resolve();
      const right = measure(ops[1 - order]);
      assert.deepStrictEqual(left.result, right.result);
      if (pair >= 8) {
        samples[order].push(left.ms);
        samples[1 - order].push(right.ms);
      }
    }
    const [mainSamples, headSamples] = candidateFirst
      ? samples.toReversed()
      : samples;
    const main = stats(mainSamples);
    const head = stats(headSamples);
    console.log(JSON.stringify({ size, name, main, head }));
    if (head.median > main.median || head.p95 > main.p95) process.exitCode = 1;
  }
}
