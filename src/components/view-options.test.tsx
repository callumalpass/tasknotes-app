import { act, fireEvent, render, waitFor } from "../test/render";
import { dismissTopOverlay, hasOpenOverlay } from "./overlays/overlay-stack";
import { ViewOptions } from "./view-options";

it("lets Back close the view-options disclosure and restore focus", async () => {
  const { container, getByRole } = render(
    <ViewOptions>
      <button type="button">Example action</button>
    </ViewOptions>,
  );
  const details = container.querySelector("details")!;
  const summary = details.querySelector("summary")!;
  fireEvent.click(summary);
  await waitFor(() => expect(hasOpenOverlay()).toBe(true));

  getByRole("button", { name: "Example action" }).focus();
  act(() => expect(dismissTopOverlay()).toBe(true));

  await waitFor(() => {
    expect(details).not.toHaveAttribute("open");
    expect(summary).toHaveFocus();
    expect(hasOpenOverlay()).toBe(false);
  });
});

it("releases the overlay as soon as Escape dismisses it", async () => {
  const { container } = render(
    <ViewOptions>
      <button type="button">Example action</button>
    </ViewOptions>,
  );
  const details = container.querySelector("details")!;
  fireEvent.click(details.querySelector("summary")!);
  await waitFor(() => expect(hasOpenOverlay()).toBe(true));

  // The native toggle event follows a task later; shortcuts must not wait for it.
  act(() => {
    fireEvent.keyDown(document.activeElement ?? document.body, {
      key: "Escape",
    });
  });
  expect(details).not.toHaveAttribute("open");
  expect(hasOpenOverlay()).toBe(false);
});
