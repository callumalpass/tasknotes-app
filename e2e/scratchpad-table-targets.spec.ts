import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "./local-test";
import { outlineOf } from "./scratchpad-editor";

for (const [width, height, hasTouch] of [
  [1042, 662, false],
  [1280, 800, false],
  [390, 844, false],
  [390, 844, true],
] as const) {
  test.describe(`${width}×${height} ${hasTouch ? "coarse" : "fine"}`, () => {
    test.use({
      viewport: { width, height },
      hasTouch,
      reducedMotion: "reduce",
    });
    test("Scratchpad checkbox sits on its text and clears inactive and active table controls", async ({
      page,
    }) => {
      await page.goto("scratchpad/?demo=60");
      const current = page.locator(".scratchpad-current-document");
      const editor = outlineOf(current);
      const checkbox = current.getByRole("checkbox").first();
      await expect(checkbox).toBeVisible();
      const controls = current.locator(".cm-lp-table-controls > button");
      await expect(controls).toHaveCount(4);
      expect(
        await controls.evaluateAll((buttons) =>
          buttons.map((button) => button.getAttribute("title")),
        ),
      ).toEqual(["Column options", "Row options", "Add row", "Add column"]);
      const measure = () =>
        checkbox.evaluate((box) => {
          const rect = box.getBoundingClientRect();
          const overlaps = Array.from(
            box
              .closest(".cm-editor")!
              .querySelectorAll(".cm-lp-table-controls > button"),
          )
            .filter((el) => {
              const other = el.getBoundingClientRect();
              return (
                Math.min(rect.right, other.right) >
                  Math.max(rect.left, other.left) &&
                Math.min(rect.bottom, other.bottom) >
                  Math.max(rect.top, other.top)
              );
            })
            .map((el) => el.getAttribute("title"));
          // How far the box's middle sits from the middle of the capitals of
          // its line's text: the baseline less half the cap height.
          const line = box.closest(".cm-line")!;
          const walker = document.createTreeWalker(line, NodeFilter.SHOW_TEXT);
          let text: Node | null;
          while ((text = walker.nextNode())) {
            if (
              text.textContent?.trim() &&
              !text.parentElement?.closest(".cm-lp-list-prefix")
            )
              break;
          }
          const probe = document.createElement("span");
          probe.style.cssText =
            "display:inline-block;width:0;height:0;vertical-align:baseline";
          text!.parentElement!.insertBefore(probe, text);
          const baseline = probe.getBoundingClientRect().top;
          probe.remove();
          const style = getComputedStyle(text!.parentElement!);
          const context = document.createElement("canvas").getContext("2d")!;
          context.font = `${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
          const cap = context.measureText("H").actualBoundingBoxAscent;
          return {
            x: rect.x,
            y: rect.y,
            width: rect.width,
            height: rect.height,
            textOffset: rect.top + rect.height / 2 - (baseline - cap / 2),
            overlaps,
          };
        });
      const inactive = await measure();
      await test.info().attach("inactive geometry", {
        body: JSON.stringify(inactive),
        contentType: "application/json",
      });
      expect
        .soft(inactive, JSON.stringify(inactive))
        .toMatchObject({ overlaps: [] });
      expect
        .soft(Math.abs(inactive.textOffset), JSON.stringify(inactive))
        .toBeLessThanOrEqual(1);
      await editor.fill(
        "- [ ] Draft\n\n| Item | Value |\n| --- | --- |\n| One | Two |\n\n",
      );
      await editor.getByText("One", { exact: true }).click();
      await expect(
        current.locator(".cm-lp-table-controls-visible"),
      ).toHaveCount(1);
      for (const button of await controls.all()) {
        await expect(button).toBeVisible();
      }
      const active = await measure();
      await test.info().attach("active geometry", {
        body: JSON.stringify(active),
        contentType: "application/json",
      });
      expect(active).toMatchObject({ overlaps: [] });
      expect(Math.abs(active.textOffset)).toBeLessThanOrEqual(1);
      expect(
        await page.evaluate(
          () => document.documentElement.scrollWidth - innerWidth,
        ),
      ).toBeLessThanOrEqual(0);
      for (const colorScheme of ["light", "dark"] as const) {
        await page.emulateMedia({ colorScheme });
        await expect(page.locator("html")).toHaveCSS(
          "color-scheme",
          colorScheme,
        );
        expect(
          (
            await new AxeBuilder({ page })
              .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"])
              .analyze()
          ).violations,
        ).toEqual([]);
      }
    });
  });
}
