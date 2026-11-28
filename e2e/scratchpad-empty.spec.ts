import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "./local-test";
import { openFixture } from "./next-fixture";

for (const viewport of [
  { width: 390, height: 844 },
  { width: 1280, height: 800 },
]) {
  for (const colorScheme of ["light", "dark"] as const) {
    test.describe(`${viewport.width}×${viewport.height} ${colorScheme}`, () => {
      test.use({ viewport, colorScheme, reducedMotion: "reduce" });
      test("empty Scratchpad and its loaded history meet WCAG AA", async ({
        page,
      }) => {
        await openFixture(page, { records: [] }, "scratchpad/");
        await expect(page.locator("html")).toHaveCSS(
          "color-scheme",
          colorScheme,
        );
        // Loaded, empty history occupies no vertical space. Its container
        // must participate in the scan even before it has a first entry.
        const history = page.locator(".scratchpad-history.is-loaded");
        await expect(history).toHaveCSS("visibility", "visible");
        await expect(history).toBeEmpty();
        await expect(page.locator(".cm-scratch-prompt")).toBeInViewport();
        const results = await new AxeBuilder({ page })
          .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"])
          .analyze();
        expect(
          results.violations.flatMap(({ id, nodes }) =>
            nodes.map(({ target, failureSummary }) => ({
              id,
              target,
              failureSummary,
            })),
          ),
        ).toEqual([]);
      });
    });
  }
}
