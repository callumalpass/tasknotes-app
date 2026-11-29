import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { cpus } from "node:os";
import { extname, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const [main, candidate, order] = process.argv.slice(2);
assert(
  main && candidate && ["main-first", "candidate-first"].includes(order),
  "Pass the main root, candidate root and main-first or candidate-first",
);
assert.equal(typeof globalThis.gc, "function", "Run Node with --expose-gc");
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
async function load(root) {
  const entry = resolve(root, "src/domain/task-row-relations.ts");
  return (await import(pathToFileURL(entry))).taskRowRelations;
}

function fixture(size, scenario) {
  const paths = Array.from({ length: size }, (_, i) =>
    i % 17 === 0 ? `Équipe/Projet 東京 ${i}.md` : `Tasks/Task ${i}.md`,
  );
  const ids = paths.map((_, i) => `task-${i}`);
  return paths.map((path, i) => {
    const task = {
      id: ids[i],
      path,
      completed: i % 7 === 4,
      archived: i % 41 === 40,
      projects: [],
      blockedBy: [],
    };
    if (i === 0 || scenario === "unlinked") return task;
    if (scenario === "uid-only") {
      if (i % 3 === 0) task.blockedBy = [{ uid: ids[i - 1] }];
      return task;
    }
    const parentPath = paths[scenario === "mixed" ? i % 12 : i - 1];
    const basename = parentPath.slice(parentPath.indexOf("/") + 1, -3);
    const wiki = `[[${basename}|alias]]`;
    const markdown = `[Project](/${encodeURI(parentPath)}#notes)`;
    if (i % 5 !== 0)
      task.projects =
        i % 11 === 0 ? [wiki, markdown] : [i % 2 ? wiki : markdown];
    if (i % 4 === 3)
      task.blockedBy = [
        { uid: i % 8 === 3 ? ids[i - 1] : markdown },
        ...(i % 13 === 0 ? [{ uid: "[[Missing %XX]]" }, { uid: wiki }] : []),
      ];
    return task;
  });
}

function measure(operation, tasks, batch) {
  const results = [];
  // Give each timed batch the same starting heap state. Otherwise one side
  // can pay for garbage from the preceding batch or its equality assertion.
  globalThis.gc();
  const start = performance.now();
  for (let i = 0; i < batch; i++) results.push(operation(tasks.values()));
  return { results, ms: (performance.now() - start) / batch };
}

function stats(samples) {
  const sorted = samples.toSorted((left, right) => left - right);
  const middle = sorted.length / 2;
  return {
    median: (sorted[middle - 1] + sorted[middle]) / 2,
    p95: sorted[Math.ceil(sorted.length * 0.95) - 1],
  };
}

const [first, second] = await Promise.all(
  (order === "main-first" ? [main, candidate] : [candidate, main]).map(load),
);
const pairs = 80;
const warmup = 24;
console.log(
  JSON.stringify({
    order,
    node: process.version,
    icu: process.versions.icu,
    cpu: cpus()[0].model,
    warmup,
    pairs,
  }),
);
for (const size of [60, 1000, 10000]) {
  for (const scenario of ["unlinked", "uid-only", "mixed", "dense"]) {
    const tasks = fixture(size, scenario);
    const batch = size === 60 ? 24 : size === 1000 ? 4 : 1;
    const samples = [[], []];
    for (let pair = 0; pair < warmup + pairs; pair++) {
      const reversed = pair % 2 !== 0;
      const left = measure(reversed ? second : first, tasks, batch);
      const right = measure(reversed ? first : second, tasks, batch);
      assert.deepStrictEqual(
        left.results,
        right.results,
        `${scenario}/${size}`,
      );
      assert.equal(JSON.stringify(left.results), JSON.stringify(right.results));
      if (pair >= warmup) {
        samples[0].push(reversed ? right.ms : left.ms);
        samples[1].push(reversed ? left.ms : right.ms);
      }
    }
    const mainIndex = order === "main-first" ? 0 : 1;
    const before = stats(samples[mainIndex]);
    const after = stats(samples[1 - mainIndex]);
    console.log(
      JSON.stringify({ size, scenario, batch, main: before, candidate: after }),
    );
    if (after.median > before.median || after.p95 > before.p95)
      process.exitCode = 1;
  }
}
