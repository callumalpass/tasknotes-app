import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpus } from "node:os";
import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const [baseline, candidate, first] = process.argv.slice(2);
assert(baseline && candidate, "Pass baseline and candidate source roots");
const warmup = 40;
const measured = 40;

if (!first) {
  console.log(
    JSON.stringify({
      node: process.version,
      cpu: cpus()[0].model,
      warmup,
      measured,
    }),
  );
  for (const order of ["baseline", "candidate"]) {
    const child = spawnSync(
      process.execPath,
      [
        ...process.execArgv,
        fileURLToPath(import.meta.url),
        baseline,
        candidate,
        order,
      ],
      { stdio: "inherit" },
    );
    if (child.error) throw child.error;
    if (child.status !== 0) process.exitCode = child.status ?? 1;
  }
} else {
  assert(first === "baseline" || first === "candidate");
  const roots =
    first === "baseline" ? [baseline, candidate] : [candidate, baseline];
  const implementations = [];
  for (const root of roots) {
    const { scratchpadPreview } = await import(
      pathToFileURL(resolve(root, "src/domain/scratchpad.ts"))
    );
    implementations.push(scratchpadPreview);
  }
  for (const size of [60, 1000, 10000]) {
    for (const workload of ["mixed", "sparse"]) {
      const documents = makePage(size, workload);
      const samples = [[], []];
      for (let pair = 0; pair < warmup + measured; pair++) {
        const a = pair % 2;
        const b = 1 - a;
        const left = measure(implementations[a], documents);
        const right = measure(implementations[b], documents);
        assert.deepStrictEqual(
          left.output,
          right.output,
          `${first} ${size} ${workload} pair ${pair}`,
        );
        if (pair >= warmup) {
          samples[a].push(left.ms);
          samples[b].push(right.ms);
        }
      }
      const [main, head] = (
        first === "baseline" ? samples : samples.reverse()
      ).map(stats);
      console.log(JSON.stringify({ first, size, workload, main, head }));
      if (head.median > main.median || head.p95 > main.p95)
        process.exitCode = 1;
    }
  }
}

// One history page of 20 collapsed, titled notes. Sparse notes have fewer
// than three text items and require a scan to the end of every body.
function makePage(size, workload) {
  const perNote = size / 20;
  return Array.from({ length: 20 }, (_, note) => {
    const lines = Array.from({ length: perNote }, (_, index) => {
      if (workload === "sparse" && index < perNote - 2) return "- [ ]";
      const id = note * perNote + index;
      return [
        `- [ ] Réviser 東京 ${id}`,
        `  + [[Tasks/Équipe/${id}|Résumé]]`,
        `* [X] Review ${id} at 2026-11-01T01:30:00-05:00`,
        `\t- [broken link ${id}`,
      ][id % 4];
    });
    return {
      title: `Outline ${note}`,
      body: lines.join(note % 2 ? "\r\n" : "\n"),
    };
  });
}

function measure(preview, documents) {
  const start = performance.now();
  const output = documents.map(preview);
  return { ms: performance.now() - start, output };
}

function stats(samples) {
  const sorted = samples.toSorted((a, b) => a - b);
  const middle = sorted.length / 2;
  return {
    median: (sorted[middle - 1] + sorted[middle]) / 2,
    p95: sorted[Math.ceil(sorted.length * 0.95) - 1],
  };
}
