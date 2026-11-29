import { expect, it, vi } from "vitest";
import { stringify } from "yaml";
import { seededChoices } from "../test/seeded-choices";
import { parseTaskCapture } from "./task-capture";
import { defaultTaskCollectionConfiguration } from "./task-configuration";
import { TaskNotesTaskModel } from "./tasknotes-model";
import { readViewDraft, updateViewDocument } from "./view-document";

it.each([17, 825])(
  "extracts capture metadata across civil-day boundaries (seed %i)",
  async (seed) => {
    const choose = seededChoices(seed);
    const config = {
      ...defaultTaskCollectionConfiguration(),
      timezone: "America/New_York",
    };
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      for (const [instant, day] of [
        ["2024-02-29T02:00:00Z", "2024-02-29"],
        ["2024-03-01T02:00:00Z", "2024-03-01"],
        ["2024-03-10T17:00:00Z", "2024-03-11"],
        ["2024-11-03T17:00:00Z", "2024-11-04"],
      ] as const) {
        vi.setSystemTime(new Date(instant));
        const project = ["Café launch", "R&D review"][choose(2)]!;
        const tokens = [
          "tomorrow at 9am",
          "#finance",
          "@home",
          "+" + project,
          "!high",
        ];
        const parts = [];
        while (tokens.length)
          parts.push(tokens.splice(choose(tokens.length), 1)[0]);
        const title = 'Review "報告"';
        const { input } = await parseTaskCapture(
          [title, ...parts].join(" "),
          config,
          "en-US",
          [project],
        );
        expect(input).toMatchObject({
          title: "Review 報告",
          scheduled: day + "T09:00",
          tags: ["finance"],
          contexts: ["home"],
          projects: [project],
          priority: "high",
        });
      }
    } finally {
      vi.useRealTimers();
    }
  },
);

it.each([13, 721])(
  "preserves expression strings and sort precedence during view edits (seed %i)",
  (seed) => {
    const choose = seededChoices(seed);
    for (const label of ['a"b', "é: #1", "x\\y", "[日]"]) {
      const formula = "if(title == " + JSON.stringify(label) + ", 2, 1)";
      const direction = choose(2) ? "ASC" : "DESC";
      const filter = {
        and: ["formula.score > 0", "status != " + JSON.stringify(label)],
      };
      const source = {
        path: "views/work.base",
        format: "obsidian.base" as const,
        revision: "one",
        document: stringify({
          formulas: { score: formula },
          views: [
            {
              type: "table",
              name: "Ranked",
              filters: filter,
              sort: [
                { property: "formula.score", direction },
                { property: "title", direction: "ASC" },
              ],
            },
          ],
        }),
      };
      const draft = readViewDraft(source, "ranked");
      const edited = updateViewDocument(source, { ...draft, name: "Renamed" });
      for (const result of [
        draft,
        readViewDraft({ ...source, document: edited }, "renamed"),
      ]) {
        expect(result.filter).toEqual(filter);
        expect(result.computedProperties[0]?.expression).toBe(formula);
        expect(result.sort).toEqual([
          { property: "formula.score", direction: direction.toLowerCase() },
          { property: "title", direction: "asc" },
        ]);
      }
    }
  },
);

it.each([31, 533])(
  "keeps a readable task beside malformed frontmatter (seed %i)",
  (seed) => {
    const choose = seededChoices(seed);
    const model = new TaskNotesTaskModel();
    for (const value of [null, [], { bad: "value" }]) {
      const field = ["priority", "due", "scheduled"][choose(3)]!;
      const record = {
        path: "tasks/legacy.md",
        frontmatter: {
          title: "Legacy",
          status: "archived-elsewhere",
          recurrence: "FREQ=???;BYDAY=!?",
          [field]: value,
        },
      };
      const original = structuredClone(record);
      expect(model.readSummary(record)).toMatchObject({
        title: "Legacy",
        status: "archived-elsewhere",
        path: record.path,
      });
      expect(record).toEqual(original);
    }
  },
);

it.each([
  ["en-US", "2024-03-04"],
  ["en-AU", "2024-04-03"],
])("interprets an ambiguous numeric date in %s", async (locale, expected) => {
  const { input } = await parseTaskCapture(
    "Review due 03/04/2024",
    defaultTaskCollectionConfiguration(),
    locale,
  );
  expect(input).toMatchObject({ title: "Review", due: expected });
});
