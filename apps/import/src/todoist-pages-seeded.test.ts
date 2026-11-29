import { expect, it } from "vitest";
import { seededChoices } from "../../../src/test/seeded-choices";
import { TodoistApi } from "./todoist";

it.each([19, 421])(
  "preserves task text across page splits and refuses duplicate identities (seed %i)",
  async (seed) => {
    const choose = seededChoices(seed);
    const tasks = Array.from({ length: 9 }, (_, i) => ({
      id: String(i),
      content: '日本語, "call";\r\n  follow up',
      description: "",
      project_id: "work",
      priority: 1 + choose(4),
      labels: ["R&D"],
    }));
    for (const split of [1, 2 + choose(6), tasks.length - 1]) {
      const cursor = "続 +/?&=" + split;
      let duplicate = false;
      const api = new TodoistApi("test", async (input) => {
        const url = new URL(String(input));
        if (url.pathname.endsWith("/user"))
          return Response.json({ id: "account" });
        if (!url.pathname.endsWith("/tasks"))
          return Response.json({ results: [] });
        const next = url.searchParams.get("cursor");
        if (!next)
          return Response.json({
            results: tasks.slice(0, split),
            next_cursor: cursor,
          });
        expect(next).toBe(cursor);
        const rest = tasks.slice(split);
        if (duplicate) rest[choose(rest.length)] = tasks[choose(split)]!;
        return Response.json({ results: rest });
      });
      expect((await api.load()).tasks).toEqual(tasks);
      duplicate = true;
      await expect(api.load()).rejects.toThrow("duplicate task IDs");
    }
  },
);
