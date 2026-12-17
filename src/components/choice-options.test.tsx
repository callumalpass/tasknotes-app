import { Capacitor } from "@capacitor/core";
import { cleanup, fireEvent, render, screen } from "../test/render";
import { afterEach, expect, it, vi } from "vitest";
import { ChoiceOptions } from "./choice-options";

afterEach(cleanup);

it("preserves keyboard navigation when scrolling moves an option under a stationary pointer", () => {
  render(
    <ChoiceOptions
      label="Priority"
      value="first"
      options={[
        { value: "first", label: "First" },
        { value: "middle", label: "Middle" },
        { value: "last", label: "Last" },
      ]}
      onChoose={vi.fn()}
    />,
  );
  expect(screen.queryByRole("combobox")).toBeNull();
  const first = screen.getByRole("option", { name: "First" });
  const middle = screen.getByRole("option", { name: "Middle" });
  const last = screen.getByRole("option", { name: "Last" });
  fireEvent.keyDown(first, { key: "End" });
  fireEvent.mouseEnter(middle);
  expect(last).toHaveFocus();
  expect(last).toHaveClass("is-active");
  fireEvent.mouseMove(middle);
  expect(middle).toHaveClass("is-active");
});

it("keeps the long-picker viewport when filtering to one or zero results", () => {
  const options = Array.from({ length: 12 }, (_, index) => ({
    value: `${index}`,
    label: index === 11 ? "Someday" : `Option ${index}`,
  }));
  const { container } = render(
    <ChoiceOptions
      options={options}
      value=""
      label="Status"
      onChoose={vi.fn()}
    />,
  );
  const filter = screen.getByRole("combobox", { name: "Filter Status" });
  expect(container.querySelector(".choice-options")).toHaveClass("is-long");
  fireEvent.change(filter, { target: { value: "Someday" } });
  expect(screen.getAllByRole("option")).toHaveLength(1);
  expect(container.querySelector(".choice-options")).toHaveClass("is-long");
  fireEvent.change(filter, { target: { value: "No match" } });
  expect(screen.queryAllByRole("option")).toHaveLength(0);
  expect(container.querySelector(".choice-options")).toHaveClass("is-long");
});

it("names a short picker and focuses its choice without search chrome", () => {
  const close = vi.fn();
  const { container } = render(
    <ChoiceOptions
      label="Theme"
      value="light"
      options={[{ value: "light", label: "Light" }]}
      onChoose={vi.fn()}
      onClose={close}
    />,
  );
  expect(container.querySelector(".choice-options-header")).toHaveTextContent(
    "Theme",
  );
  expect(screen.queryByRole("combobox")).toBeNull();
  expect(screen.getByRole("option", { name: "Light" })).toHaveFocus();
  fireEvent.click(screen.getByRole("button", { name: "Close" }));
  expect(close).toHaveBeenCalledOnce();
});

it("starts on the selected value and skips a disabled first match after filtering", () => {
  const choose = vi.fn();
  render(
    <ChoiceOptions
      label="Priority"
      value="current"
      options={[
        { value: "disabled", label: "Custom disabled", disabled: true },
        { value: "enabled", label: "Custom enabled" },
        { value: "current", label: "Current priority" },
        ...Array.from({ length: 4 }, (_, index) => ({
          value: `extra-${index}`,
          label: `Extra ${index}`,
        })),
      ]}
      onChoose={choose}
    />,
  );
  const filter = screen.getByRole("combobox", { name: "Filter Priority" });
  expect(filter).toHaveAttribute(
    "aria-activedescendant",
    screen.getByRole("option", { selected: true }).id,
  );
  fireEvent.keyDown(filter, { key: "Enter" });
  expect(choose).toHaveBeenLastCalledWith("current");
  fireEvent.change(filter, { target: { value: "Custom" } });
  fireEvent.keyDown(filter, { key: "Enter" });
  expect(choose).toHaveBeenLastCalledWith("enabled");
});

it("filters arbitrary options immediately and chooses the active enabled match", () => {
  const choose = vi.fn();
  render(
    <ChoiceOptions
      label="Status"
      value=""
      options={[
        { value: "one", label: "Custom waiting", color: "#0066cc" },
        { value: "two", label: "Custom blocked", disabled: true },
        { value: "three", label: "Custom active" },
        { value: "four", label: "Unrelated" },
        ...Array.from({ length: 3 }, (_, index) => ({
          value: `extra-${index}`,
          label: `Extra ${index}`,
        })),
      ]}
      onChoose={choose}
    />,
  );
  const filter = screen.getByRole("combobox", { name: "Filter Status" });
  expect(filter).toHaveFocus();
  fireEvent.change(filter, { target: { value: "custom" } });
  expect(screen.queryByRole("option", { name: "Unrelated" })).toBeNull();
  fireEvent.keyDown(filter, { key: "ArrowDown" });
  fireEvent.keyDown(filter, { key: "Enter" });
  expect(choose).toHaveBeenLastCalledWith("three");
  fireEvent.keyDown(filter, { key: "Home" });
  fireEvent.keyDown(filter, { key: "Enter" });
  expect(choose).toHaveBeenLastCalledWith("one");
  fireEvent.change(filter, { target: { value: "no-such-option" } });
  expect(screen.getByRole("status")).toHaveTextContent("No matches");
  fireEvent.keyDown(filter, { key: "Enter" });
  expect(choose).toHaveBeenCalledTimes(2);
});

it("opens a 12-option status sheet on Android without focusing the filter", () => {
  const platform = vi
    .spyOn(Capacitor, "getPlatform")
    .mockReturnValue("android");
  const choose = vi.fn();
  try {
    render(
      <ChoiceOptions
        label="Status"
        value="0"
        options={Array.from({ length: 12 }, (_, index) => ({
          value: String(index),
          label: `Status ${index}`,
        }))}
        onChoose={choose}
      />,
    );

    const selected = screen.getByRole("option", { selected: true });
    const filter = screen.getByRole("combobox", { name: "Filter Status" });
    expect(selected).toHaveFocus();
    expect(filter).not.toHaveFocus();
    fireEvent.keyDown(selected, { key: "ArrowDown" });
    expect(screen.getByRole("option", { name: /^Status 1$/ })).toHaveFocus();

    filter.focus();
    fireEvent.change(filter, { target: { value: "Status 11" } });
    fireEvent.keyDown(filter, { key: "Enter" });
    expect(choose).toHaveBeenCalledWith("11");
  } finally {
    platform.mockRestore();
  }
});
