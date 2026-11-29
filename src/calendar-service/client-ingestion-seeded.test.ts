// @vitest-environment jsdom
import { expect, it } from "vitest";
import { seededChoices } from "../test/seeded-choices";
import { CalendarServiceClient } from "./client";

it.each([132, 857])(
  "validates event boundaries across pages (seed %i)",
  async (seed) => {
    const choose = seededChoices(seed);
    const calendar = "6f0e9a52-3a55-4c5e-9d1c-3d8c6d6c3f11";
    for (const boundary of ["start", "end"]) {
      for (const invalid of [
        undefined,
        null,
        { kind: "date", date: "2023-02-29" },
        {
          kind: "date_time",
          date_time: "2024-03-10T02:30:00",
          time_zone: "America/New_York",
        },
      ]) {
        const event = {
          id: "e1_a",
          status: "confirmed",
          calendar_id: calendar,
          etag: "one",
          title: 'Review, "日本語";\r\n next',
          location: null,
          description: null,
          recurrence: null,
          start: { kind: "date_time", date_time: "2024-03-10T06:30:00Z" },
          end: {
            kind: "date_time",
            date_time: "2024-03-10T03:30:00-04:00",
            time_zone: "America/New_York",
          },
        };
        const events = [event, { ...event, id: "e1_b" }];
        const index = choose(events.length);
        let damaged = true;
        const client = new CalendarServiceClient(
          "https://calendar.test",
          async (input) => {
            const second = new URL(String(input)).searchParams.has("cursor");
            return Response.json({
              events: second
                ? events.map((row, i) =>
                    damaged && i === index
                      ? { ...row, [boundary]: invalid }
                      : row,
                  )
                : [event],
              omitted_count: 0,
              next_cursor: second ? null : "next",
            });
          },
        );
        const read = () =>
          client.events(
            calendar,
            new Date("2024-03-10T00:00:00Z"),
            new Date("2024-03-11T00:00:00Z"),
            new AbortController().signal,
          );
        await expect(read()).rejects.toThrow();
        damaged = false;
        expect((await read()).events).toEqual(events);
      }
    }
  },
);
