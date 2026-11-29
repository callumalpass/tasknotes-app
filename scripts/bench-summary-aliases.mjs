import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { cpus } from "node:os";
import { extname, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const [baseline, candidate, order] = process.argv.slice(2);
assert(
  baseline && candidate && ["baseline", "candidate", "profile"].includes(order),
  "Pass baseline root, candidate root and baseline, candidate or profile",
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
const fields = [
  "Client",
  "Équipe",
  "Budget",
  "Owner",
  "Milestone",
  "Location",
  "Review",
  "Sprint",
  "Risk",
  "Phase",
  "Region",
  "Reference",
];
const config = {
  timezone: "America/New_York",
  userFields: fields.map((key) => ({
    id: key,
    key,
    displayName: key,
    type: "text",
  })),
};
function records(size) {
  return Array.from({ length: size }, (_, i) => {
    const id = "task-" + i;
    const field = fields[i % fields.length];
    return {
      path: "tasks/" + id + ".md",
      frontmatter: {
        id,
        title: "Réviser 東京 " + i,
        status: i % 9 ? "open" : "done",
        priority: "normal",
        tags: ["action", "équipe"],
        contexts: ["office"],
        projects: ["[[Project " + (i % 17) + "]]"],
        blockedBy: i % 8 ? [] : [{ uid: "task-1" }],
        scheduled: "2026-03-08",
        due: "2026-03-09",
        dateCreated: "2026-03-08T06:30:00Z",
        ...(i % 10 === 0
          ? Object.fromEntries(fields.map((name) => [name, "Valeur " + i]))
          : i % 5 === 0
            ? {}
            : { [i % 3 ? field : field.toLowerCase()]: "Valeur " + i }),
      },
    };
  });
}

function measure(operation, batch = 1) {
  const start = performance.now();
  const result = Array.from({ length: batch }, operation);
  return { result, ms: (performance.now() - start) / batch };
}
function stats(samples) {
  const times = [...samples].sort((a, b) => a - b);
  const mid = times.length / 2;
  return {
    median: (times[mid - 1] + times[mid]) / 2,
    p95: times[Math.ceil(times.length * 0.95) - 1],
  };
}
async function hydration(root, size) {
  const { TaskNotesTaskModel } = await load(root, "tasknotes-model");
  const model = new TaskNotesTaskModel(config);
  const input = records(size);
  return () => input.map((record) => model.readSummary(record));
}

console.log(
  JSON.stringify({ order, node: process.version, cpu: cpus()[0].model }),
);
for (const size of [60, 1000, 10000]) {
  const roots =
    order === "candidate" ? [candidate, baseline] : [baseline, candidate];
  const first = await hydration(roots[0], size);
  if (order === "profile") {
    const tasks = first();
    const { projectShortcuts } = await load(baseline, "project-shortcuts");
    const { taskRowRelations } = await load(baseline, "task-row-relations");
    for (const [name, operation] of Object.entries({
      hydration: first,
      projects: () => projectShortcuts(tasks),
      relations: () => taskRowRelations(tasks),
    })) {
      for (let i = 0; i < 4; i++) operation();
      console.log(
        JSON.stringify({
          size,
          name,
          ...stats(Array.from({ length: 12 }, () => measure(operation).ms)),
        }),
      );
    }
    continue;
  }
  const ops = [first, await hydration(roots[1], size)];
  const samples = [[], []];
  const warmup = size === 60 ? 40 : 8;
  for (let pair = 0; pair < warmup + 40; pair++) {
    const index = pair % 2;
    const batch = size === 60 ? 8 : 1;
    const a = measure(ops[index], batch);
    const b = measure(ops[1 - index], batch);
    assert.deepStrictEqual(a.result, b.result);
    if (pair >= warmup) {
      samples[index].push(a.ms);
      samples[1 - index].push(b.ms);
    }
  }
  const base = order === "baseline" ? 0 : 1;
  const before = stats(samples[base]);
  const after = stats(samples[1 - base]);
  console.log(JSON.stringify({ size, baseline: before, candidate: after }));
  if (after.median > before.median || after.p95 > before.p95)
    process.exitCode = 1;
}
