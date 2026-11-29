import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "./local-test";

const view = (id: string, size = 50) =>
  `views/${encodeURIComponent(`TaskNotes/Views/${id}.base#${id}`)}?demo=${size}`;

test("Upcoming has named, counted week days, respects the first day preference and supports keyboard selection", async ({
  page,
}) => {
  await page.clock.setFixedTime(new Date("2026-11-04T12:00:00Z"));
  await page.addInitScript(() =>
    localStorage.setItem(
      "tasknotes:calendar-preferences:v1",
      JSON.stringify({ firstDay: 1 }),
    ),
  );
  await page.goto(view("upcoming"));
  // Persisting a preference makes this fixture a returning user, whose
  // one-time upgrade notice otherwise covers the sticky strip on phones.
  await page
    .getByRole("complementary", { name: "mdbase update" })
    .getByRole("button", { name: "Dismiss" })
    .click();
  const strip = page.locator(".tnc-strip");
  const days = strip.locator(".tnc-strip-day");
  await expect(days).toHaveCount(7);
  const first = await days.first().getAttribute("data-date");
  expect(new Date(`${first}T12:00:00`).getDay()).toBe(1);
  const today = strip.locator('.tnc-strip-day[aria-current="date"]');
  await expect(today).toHaveAccessibleDescription(
    /^Wednesday, November 4, 2026, \d+ tasks?$/,
  );
  for (const day of await days.all()) {
    await expect(day).toHaveAccessibleName(
      (await day.innerText()).trim().replace(/\s+/g, " "),
    );
  }
  const labelScan = await new AxeBuilder({ page })
    .include(".tnc-strip")
    .withRules(["label-content-name-mismatch"])
    .analyze();
  expect(labelScan.violations).toEqual([]);
  const date = await today.getAttribute("data-date");
  const group = page.locator(`.tnc-list-section[data-date="${date}"]`);
  await expect(group.getByRole("heading")).toContainText("Today ·");
  const count = await group
    .locator(".tnc-item--list:not(.is-time-entry)")
    .count();
  await expect(group.locator(".agenda-day-count")).toHaveText(String(count));
  await expect(today.locator(".agenda-strip-count")).toHaveText(String(count));
  const leadIds = await page
    .locator(".tnc-list-lead .tnc-item")
    .evaluateAll((nodes) => nodes.map((node) => node.getAttribute("data-id")));
  expect(
    await group
      .locator(".tnc-item")
      .evaluateAll((nodes) =>
        nodes.map((node) => node.getAttribute("data-id")),
      ),
  ).not.toEqual(expect.arrayContaining([leadIds[0]]));
  await today.focus();
  await page.keyboard.press("ArrowRight");
  const focused = strip.locator(".tnc-strip-day:focus");
  const selectedDate = await focused.getAttribute("data-date");
  await page.keyboard.press("Enter");
  await expect(
    strip.locator(`.tnc-strip-day[data-date="${selectedDate}"]`),
  ).toHaveAttribute("aria-pressed", "true");
  await expect(
    page.locator(
      `.tnc-list-section[data-date="${selectedDate}"] .tnc-list-day`,
    ),
  ).toBeInViewport();
  await page.getByRole("button", { name: "Next week", exact: true }).click();
  expect(await days.first().getAttribute("data-date")).not.toBe(first);
  await page
    .getByRole("button", { name: "Previous week", exact: true })
    .click();
  await expect(days.first()).toHaveAttribute("data-date", first!);
  const accessibility = await new AxeBuilder({ page })
    .include(".full-calendar-view")
    .analyze();
  expect(accessibility.violations).toEqual([]);
});

test("an empty agenda day creates a saved task on that day", async ({
  page,
  isMobile,
}) => {
  await page.goto(view("upcoming"));
  const strip = page.locator(".tnc-strip");
  for (let week = 0; week < 4; week++)
    await page.getByRole("button", { name: "Next week", exact: true }).click();
  const day = strip
    .locator(".tnc-strip-day")
    .filter({ has: page.locator(".agenda-strip-count[hidden]") })
    .first();
  await expect(day).toHaveAccessibleName(
    (await day.innerText()).trim().replace(/\s+/g, " "),
  );
  await expect(day).toHaveAccessibleDescription(/, 0 tasks$/);
  const scan = await new AxeBuilder({ page })
    .include(".tnc-strip")
    .withRules(["label-content-name-mismatch"])
    .analyze();
  expect(scan.violations).toEqual([]);
  const date = await day.getAttribute("data-date");
  await day.click();
  const section = page.locator(`.tnc-list-section[data-date="${date}"]`);
  await expect(section).toHaveClass(/is-empty/);
  await expect(section.locator(".agenda-day-count")).toBeHidden();
  await section.getByRole("button", { name: /^Add task,/ }).click();
  const capture = isMobile
    ? page.getByRole("dialog", { name: "New task" })
    : page.locator(".view-detail > .capture-composer");
  const input = capture.getByRole("textbox", { name: "New task title" });
  await expect(input).toBeFocused();
  await input.fill("Empty day capture regression");
  if (isMobile)
    await capture.getByRole("button", { name: "Add", exact: true }).click();
  else await input.press("Enter");
  await expect(
    section.getByRole("button", {
      name: "Empty day capture regression",
      exact: true,
    }),
  ).toBeVisible();
  await expect(section.locator(".agenda-day-count")).toHaveText("1");
});

test("desktop agenda tasks drag onto a week-strip day without opening details", async ({
  page,
  isMobile,
}) => {
  test.skip(
    isMobile,
    "Pointer drag is exercised on desktop; phones retain the calendar touch gesture",
  );
  // Midweek, so today always has a following day in the strip.
  await page.clock.setFixedTime(new Date("2026-11-04T12:00:00Z"));
  await page.goto(view("upcoming", 1000));
  const lead = page.locator(".tnc-list-lead");
  await lead.getByRole("heading").scrollIntoViewIfNeeded();
  const source = lead.getByRole("button", {
    name: "Book the project room",
    exact: true,
  });
  const target = page
    .locator(".tnc-strip-day[aria-current=date]")
    .locator("xpath=following-sibling::button[1]");
  const date = await target.getAttribute("data-date");
  await source.scrollIntoViewIfNeeded();
  const from = (await source.boundingBox())!;
  const to = (await target.boundingBox())!;
  await page.mouse.move(from.x + 20, from.y + from.height / 2);
  await page.mouse.down();
  await page.mouse.move(from.x + 20, from.y + from.height / 2 + 10, {
    steps: 3,
  });
  await page.mouse.move(to.x + to.width / 2, to.y + to.height / 2, {
    steps: 10,
  });
  await page.mouse.up();
  await expect(source).toHaveCount(0);
  // The target day can be far below a dense Overdue section.
  await target.click();
  const section = page.locator(`.tnc-list-section[data-date="${date}"]`);
  await expect(
    section.getByRole("button", { name: "Book the project room", exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("complementary", { name: "Task details" }),
  ).toHaveCount(0);
});

for (const [instant, timezoneId, from, to] of [
  ["2026-11-11T00:13:00Z", "UTC", "2026-11-10", "2026-11-04"],
  ["2026-11-11T00:13:00Z", "America/Los_Angeles", "2026-11-09", "2026-11-04"],
  // UTC has entered Sunday while California is still on Saturday.
  ["2026-11-29T00:05:00Z", "America/Los_Angeles", "2026-11-27", "2026-11-21"],
  // Yesterday is in the previous month, visible in December's first week.
  ["2026-12-01T00:05:00Z", "UTC", "2026-11-30", "2026-12-10"],
]) {
  test.describe(`calendar drops in ${timezoneId} at ${instant}`, () => {
    test.use({ timezoneId });
    test.skip(({ isMobile }) => isMobile, "Phone months draw indicator dots");
    test("a dropped task never returns to its old day before settling", async ({
      page,
    }) => {
      await page.clock.setFixedTime(new Date(instant));
      await page.goto(view("calendar"));
      const selector = '.tnc-dg .tnc-item[data-id="scheduled-demo-task-3"]';
      const event = page.locator(selector);
      const target = page.locator(`.tnc-dg-day[data-date="${to}"]`);
      await expect(event).toHaveAttribute("data-date", from);
      await expect(
        page.locator(`.tnc-dg .tnc-item[data-date="${to}"]`),
      ).toHaveCount(0);
      await page.evaluate((selector) => {
        const seen: string[] = [];
        (window as unknown as { __calendarDays: string[] }).__calendarDays =
          seen;
        new MutationObserver(() => {
          for (const node of document.querySelectorAll<HTMLElement>(selector))
            if (
              !node.classList.contains("is-dragging") &&
              getComputedStyle(node).visibility !== "hidden"
            )
              seen.push(node.dataset.date ?? "");
        }).observe(document.querySelector(".tnc")!, {
          subtree: true,
          childList: true,
          attributes: true,
        });
      }, selector);
      // The mouse does not scroll, so bring the week on screen first.
      await event.scrollIntoViewIfNeeded();
      const start = (await event.boundingBox())!;
      const end = (await target.boundingBox())!;
      await page.mouse.move(start.x + 20, start.y + start.height / 2);
      await page.mouse.down();
      await page.mouse.move(start.x + 20, start.y + start.height / 2 + 10, {
        steps: 3,
      });
      await page.mouse.move(end.x + end.width / 2, end.y + end.height / 2, {
        steps: 10,
      });
      await page.evaluate(() => {
        (
          window as unknown as { __calendarDays: string[] }
        ).__calendarDays.length = 0;
      });
      await page.mouse.up();
      await expect(event).toHaveAttribute("data-date", to);
      await page.waitForTimeout(500);
      const days = await page.evaluate(
        () =>
          (window as unknown as { __calendarDays: string[] }).__calendarDays,
      );
      expect(days).not.toContain(from);
    });
  });
}
