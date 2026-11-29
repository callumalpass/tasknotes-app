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
assert(baseline && candidate, "Pass baseline and candidate source roots");
const load = (root, name) =>
  import(pathToFileURL(resolve(root, "src/domain", name + ".ts")));

const fields = [
  {
    name: "score",
    expression: 'if(note.priority == "high", 10, 0) + note.points',
  },
  { name: "week", expression: "date(note.scheduled).date()" },
  { name: "label", expression: 'note.title + " (" + note.status + ")"' },
];
const drafts = Object.fromEntries(
  ["note.scheduled", "formula.score"].map((property) => [
    property,
    {
      dialect: "obsidian-bases",
      filter: 'note.status != "done"',
      computedProperties: fields,
      sort: [
        { property, direction: "desc" },
        { property: "note.title", direction: "asc" },
      ],
    },
  ]),
);

function makeTasks(size) {
  return Array.from({ length: size }, (_, i) => {
    const day = String(1 + ((i * 17) % 28)).padStart(2, "0");
    return {
      id: "task-" + i,
      path: "tasks/Équipe-" + i + ".md",
      title: "Réviser " + (i % 83),
      scheduled: "2026-03-" + day + (i % 4 ? "" : "T06:30:00Z"),
      timezone: "America/New_York",
      priority: i % 5 ? "normal" : "high",
      status: i % 7 ? "open" : "done",
      completed: i % 7 === 0,
      archived: false,
      tags: ["projet"],
      contexts: ["office"],
      projects: ["[[Équipe " + (i % 11) + "]]"],
      attachments: [],
      blockedBy: i % 13 ? [] : [{ uid: "task-1" }],
      frontmatter: { points: (i * 13) % 31 },
      customProperties: {},
      recurrence: i % 9 ? undefined : "FREQ=WEEKLY;BYDAY=MO,WE",
      completeInstances: [],
      skippedInstances: [],
    };
  });
}

function measure(operation) {
  const start = performance.now();
  const value = operation();
  return { value, ms: performance.now() - start };
}
function stats(samples) {
  const sorted = [...samples].sort((a, b) => a - b);
  return {
    median: (sorted[sorted.length / 2 - 1] + sorted[sorted.length / 2]) / 2,
    p95: sorted[Math.ceil(sorted.length * 0.95) - 1],
  };
}

const base = await load(baseline, "view-preview");
const head = await load(candidate, "view-preview");
console.log(JSON.stringify({ node: process.version, cpu: cpus()[0].model }));
for (const size of [60, 1000, 10000]) {
  const tasks = makeTasks(size);
  if (mode === "--profile") {
    const { taskRowRelations } = await load(baseline, "task-row-relations");
    const { projectShortcuts } = await load(baseline, "project-shortcuts");
    const { navigationTaskCounts } = await load(
      baseline,
      "navigation-task-counts",
    );
    const { projectUpcomingTasks } = await load(baseline, "task-occurrence");
    const operations = {
      preview: () => base.tasksForViewDraft(drafts["formula.score"], tasks),
      rowRelations: () => taskRowRelations(tasks),
      projects: () => projectShortcuts(tasks),
      navigation: () => navigationTaskCounts(tasks, "2026-03-08"),
      upcoming: () =>
        projectUpcomingTasks(tasks, "2026-03-08", "2026-04-08", 100),
    };
    for (const [name, operation] of Object.entries(operations)) {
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
  const headTasks = makeTasks(size);
  for (const [name, draft] of Object.entries(drafts)) {
    const operations = [
      () => base.tasksForViewDraft(draft, tasks),
      () => head.tasksForViewDraft(draft, headTasks),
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
    const main = stats(samples[0]);
    const candidate = stats(samples[1]);
    console.log(JSON.stringify({ size, name, main, candidate }));
    if (candidate.median > main.median || candidate.p95 > main.p95)
      process.exitCode = 1;
  }
}
