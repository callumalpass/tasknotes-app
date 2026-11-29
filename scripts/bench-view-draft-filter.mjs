import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { registerHooks } from "node:module";
import { cpus } from "node:os";
import { extname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const [baseline, candidate, order] = process.argv.slice(2);
assert(baseline && candidate, "Pass baseline and candidate source roots");

// Short scans need more calls before the evaluator reaches optimized code.
const warmupPairsBySize = { 60: 160, 1000: 40, 10000: 12 };
const measuredPairs = 40;

if (!order) {
  console.log(
    JSON.stringify({
      node: process.version,
      cpu: cpus()[0].model,
      timezone: process.env.TZ,
      warmupPairsBySize,
      measuredPairs,
    }),
  );
  for (const first of ["baseline", "candidate"]) {
    const child = spawnSync(
      process.execPath,
      [
        ...process.execArgv,
        fileURLToPath(import.meta.url),
        baseline,
        candidate,
        first,
      ],
      { stdio: "inherit" },
    );
    if (child.error) throw child.error;
    if (child.status !== 0) process.exitCode = child.status ?? 1;
  }
} else {
  assert(order === "baseline" || order === "candidate");
  // The app uses extensionless imports and TypeScript parameter properties.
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

  const roots =
    order === "baseline" ? [baseline, candidate] : [candidate, baseline];
  const evaluators = [];
  for (const root of roots) {
    const { tasksForViewDraft } = await import(
      pathToFileURL(resolve(root, "src/domain/view-preview.ts"))
    );
    evaluators.push(tasksForViewDraft);
  }

  for (const size of [60, 1000, 10000]) {
    const warmupPairs = warmupPairsBySize[size];
    const inputs = [makeTasks(size), makeTasks(size)];
    for (const [workload, draft] of Object.entries(makeDrafts())) {
      const samples = [[], []];
      for (let pair = 0; pair < warmupPairs + measuredPairs; pair++) {
        const first = pair % 2;
        const a = measure(evaluators[first], draft, inputs[first]);
        const b = measure(evaluators[1 - first], draft, inputs[1 - first]);
        assert.deepStrictEqual(
          a.value,
          b.value,
          `${order}, ${size}, ${workload}, pair ${pair + 1}`,
        );
        if (pair < warmupPairs) continue;
        samples[first].push(a.ms);
        samples[1 - first].push(b.ms);
      }
      const [main, head] = (
        order === "baseline" ? samples : [...samples].reverse()
      ).map(stats);
      console.log(
        JSON.stringify({ first: order, workload, size, main, candidate: head }),
      );
      if (head.median > main.median || head.p95 > main.p95)
        process.exitCode = 1;
    }
  }
}

function makeTasks(size) {
  return Array.from({ length: size }, (_, i) => {
    const id = `task-${i}`;
    const title = (i % 5 ? "Réviser" : "確認") + " " + i;
    const status = i % 11 ? "open" : "done";
    const scheduled = [
      undefined,
      "invalid date",
      "2026-03-08T01:59:59-05:00",
      "2026-03-08T03:00:00-04:00",
      "2026-11-01T01:30:00-04:00",
      "2026-11-01T01:30:00-05:00",
      `2026-03-${String(1 + (i % 27)).padStart(2, "0")}`,
      "2026-03-09T08:00",
    ][i % 8];
    const tags = i % 7 ? ["plan"] : [];
    return {
      id,
      path: `tasks/Équipe/${id}.md`,
      title,
      status,
      priority: i % 3 ? "normal" : "high",
      completed: status === "done",
      archived: i % 29 === 0,
      scheduled,
      timezone: "America/New_York",
      tags,
      projects: ["[[Équipe]]"],
      contexts: ["office"],
      customProperties: { 次の手順: i % 4 },
      frontmatter: { id, title, status, tags, scheduled, list: [i % 5, i % 9] },
    };
  });
}

function makeDrafts() {
  return {
    metadata: {
      dialect: "obsidian-bases",
      filter: "formula.visible",
      computedProperties: [
        {
          name: "visible",
          expression:
            '!note.archived && note.status == "open" && note.title.contains("Réviser")',
        },
      ],
      sort: [],
    },
    dates: {
      dialect: "obsidian-bases",
      filter: { and: ["formula.visible", 'file.hasTag("plan")'] },
      computedProperties: [
        {
          name: "eligible",
          expression: 'note.status == "open" && note["次の手順"] > 0',
        },
        {
          name: "before",
          expression: 'date(note.scheduled) < date("2026-11-01T06:00:00Z")',
        },
        { name: "visible", expression: "formula.eligible && formula.before" },
      ],
      sort: [{ property: "note.priority", direction: "asc" }],
    },
  };
}

function measure(evaluate, draft, tasks) {
  const start = performance.now();
  const value = evaluate(draft, tasks);
  return { ms: performance.now() - start, value };
}

function stats(samples) {
  const sorted = samples.toSorted((a, b) => a - b);
  const middle = sorted.length / 2;
  return {
    median: (sorted[middle - 1] + sorted[middle]) / 2,
    p95: sorted[Math.ceil(sorted.length * 0.95) - 1],
  };
}
