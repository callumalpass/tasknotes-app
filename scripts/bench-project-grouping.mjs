import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { stripTypeScriptTypes } from "node:module";

const [main, candidate, order] = process.argv.slice(2);
assert.match(main ?? "", /^[a-f0-9]{40}$/);
assert.match(candidate ?? "", /^[a-f0-9]{40}$/);
assert.ok(["main-first", "candidate-first"].includes(order));
const source = (sha, path) =>
  execFileSync("git", ["show", `${sha}:${path}`], { encoding: "utf8" });

async function load(sha) {
  // Load the pure production function and its helpers directly from the
  // specified commit, without loading React or transforming JSX.
  const view = source(sha, "src/app/views/projects-view.tsx");
  const grouping = view.slice(
    view.indexOf("function groupProjects("),
    view.indexOf("/**\n * Completing"),
  );
  const helpers = view.slice(view.indexOf("function listStrings("));
  const completion = source(sha, "src/domain/completion.ts");
  const code = stripTypeScriptTypes(
    `${completion}\n${grouping}\n${helpers}\nexport { groupProjects };\n//# sourceURL=projects-${sha}.ts`,
  );
  return (
    await import(
      `data:text/javascript;base64,${Buffer.from(code).toString("base64")}`
    )
  ).groupProjects;
}

function fixture(size, scenario) {
  const projectCount =
    scenario === "distinct" ? size : Math.max(6, Math.floor(size / 30));
  const records = Array.from({ length: projectCount }, (_, i) => ({
    path: `Teams/Équipe ${i % 3}/Project 東京 ${i}.md`,
    label: `Project 東京 ${i}`,
    frontmatter: {},
    types: ["project"],
  }));
  const tasks = Array.from({ length: size }, (_, i) => {
    const record = records[i % projectCount];
    const wiki = `[[${record.path}|Alias ${i % 2}]]`;
    const markdown = `[Project](/${encodeURI(record.path)}#details)`;
    const values =
      scenario === "mixed"
        ? [
            i % 2 ? wiki : markdown,
            i % 7 ? "[[Missing|Label]]" : "[[Project 東京 0|Shared basename]]",
          ]
        : [wiki];
    return {
      id: `task-${scenario === "mixed" && i % 19 === 18 ? i - 1 : i}`,
      projects: i % 5 === 0 ? [] : values,
      frontmatter: { related: i % 2 ? values : values[0] },
    };
  });
  if (scenario === "mixed")
    records.push({ ...records[0], path: "Other/Project 東京 0.md" });
  return [
    tasks,
    records,
    "related",
    scenario === "mixed" ? "markdown" : "wikilink",
  ];
}

function measure(group, args, batch) {
  const outputs = [];
  const started = performance.now();
  for (let i = 0; i < batch; i++) outputs.push(group(...args));
  return { outputs, ms: (performance.now() - started) / batch };
}

function stats(values) {
  const sorted = values.toSorted((a, b) => a - b);
  const middle = values.length / 2;
  return {
    median: (sorted[middle - 1] + sorted[middle]) / 2,
    p95: sorted[Math.ceil(values.length * 0.95) - 1],
  };
}

const firstIsMain = order === "main-first";
const firstOperation = await load(firstIsMain ? main : candidate);
const secondOperation = await load(firstIsMain ? candidate : main);
const warmups = 20;
const pairs = 60;
console.log(
  JSON.stringify({
    main,
    candidate,
    order,
    warmups,
    pairs,
    node: process.version,
  }),
);
for (const size of [60, 1000, 10000]) {
  for (const scenario of ["shared", "mixed", "distinct"]) {
    const args = fixture(size, scenario);
    const batch = size === 60 ? 24 : size === 1000 ? 4 : 1;
    const before = [];
    const after = [];
    for (let i = 0; i < warmups + pairs; i++) {
      const reversed = i % 2 !== 0;
      const mainFirst = firstIsMain !== reversed;
      const first = measure(
        reversed ? secondOperation : firstOperation,
        args,
        batch,
      );
      const second = measure(
        reversed ? firstOperation : secondOperation,
        args,
        batch,
      );
      assert.deepStrictEqual(first.outputs, second.outputs);
      assert.equal(
        JSON.stringify(first.outputs),
        JSON.stringify(second.outputs),
      );
      if (i < warmups) continue;
      before.push((mainFirst ? first : second).ms);
      after.push((mainFirst ? second : first).ms);
    }
    const a = stats(before);
    const b = stats(after);
    console.log(
      JSON.stringify({ size, scenario, batch, main: a, candidate: b }),
    );
    if (b.median >= a.median || b.p95 >= a.p95) process.exitCode = 1;
  }
}
