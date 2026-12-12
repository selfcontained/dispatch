// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";

import { Button } from "./button";
import { DropdownMenuItem } from "./dropdown-menu";
import { IconButton } from "./icon-button";
import { Popover, PopoverContent, PopoverTrigger } from "./popover";
import { SegmentedControl, SegmentedControlItem } from "./segmented-control";
import { SplitButton } from "./split-button";
import { Hint } from "./tooltip";

vi.stubGlobal(
  "ResizeObserver",
  class {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
);
afterEach(cleanup);

it("lets wrap replace a size's fixed height", () => {
  render(<Button wrap>Long label</Button>);
  const classes = screen.getByRole("button").className.split(" ");
  expect(classes).toContain("h-auto");
  expect(classes).toContain("min-h-9");
  expect(classes).not.toContain("h-9");
});

it("keeps compact text and icon buttons fixed on touch with an invisible target", () => {
  render(
    <>
      <Button size="xs">XS</Button>
      <Button size="sm">SM</Button>
      <Button>MD</Button>
      <IconButton size="icon-xs" label="XS icon" />
      <IconButton size="icon-sm" label="Small icon" />
      <IconButton size="icon-md" label="Medium icon" />
    </>
  );
  const byName = (name: string) =>
    screen.getByRole("button", { name }).className.split(" ");

  expect(byName("XS")).toContain("h-[26px]");
  expect(byName("XS")).toContain("px-2.5");
  expect(byName("XS")).toContain("rounded-xs");
  expect(byName("SM")).toContain("h-[30px]");
  expect(byName("SM")).toContain("px-3");
  expect(byName("SM")).toContain("rounded-[5px]");
  expect(byName("MD")).toContain("h-9");
  expect(byName("MD")).toContain("px-3.5");
  expect(byName("MD")).toContain("rounded-[6px]");
  expect(byName("MD")).toContain("pointer-coarse:min-h-11");

  for (const name of ["XS", "SM"]) {
    const classes = byName(name);
    expect(classes).toContain("pointer-coarse:after:size-11");
    expect(classes).not.toContain("pointer-coarse:min-h-11");
    expect(classes).not.toContain("pointer-coarse:min-w-11");
  }
  for (const [name, box, radius] of [
    ["XS icon", "size-[26px]", "rounded-xs"],
    ["Small icon", "size-[30px]", "rounded-[5px]"],
    ["Medium icon", "size-8", "rounded-[6px]"],
  ]) {
    const classes = byName(name);
    expect(classes).toContain(box);
    expect(classes).toContain(radius);
    expect(classes).toContain("pointer-coarse:after:size-11");
    expect(classes).not.toContain("pointer-coarse:size-11");
  }
});

it("keeps field md buttons at px-3 on desktop and touch to match Input and SelectTrigger", () => {
  render(<Button variant="field">Default</Button>);
  const classes = screen.getByRole("button").className.split(" ");
  expect(classes).toContain("px-3");
  expect(classes).toContain("pointer-coarse:px-3");
  expect(classes).toContain("rounded-[6px]");
  expect(classes).not.toContain("px-3.5");
  expect(classes).not.toContain("pointer-coarse:px-5");
});

it("keeps a trigger's open state through IconButton and Hint", () => {
  render(
    <>
      <Popover>
        <PopoverTrigger asChild>
          <IconButton label="Settings" />
        </PopoverTrigger>
        <PopoverContent>Panel one</PopoverContent>
      </Popover>
      <Popover>
        <PopoverTrigger asChild>
          <Hint label="More">
            <button>More</button>
          </Hint>
        </PopoverTrigger>
        <PopoverContent>Panel two</PopoverContent>
      </Popover>
    </>
  );
  for (const name of ["Settings", "More"]) {
    const trigger = screen.getByRole("button", { name });
    fireEvent.click(trigger);
    expect(trigger.getAttribute("data-state")).toBe("open");
    fireEvent.click(trigger);
  }
});

it("shows a hint when tabbed to, not when focus is placed", () => {
  render(<IconButton label="Close" />);
  const button = screen.getByRole("button", { name: "Close" });
  fireEvent.keyDown(document.body, { key: "Escape" });
  fireEvent.focus(button);
  expect(screen.queryByRole("tooltip")).toBeNull();
  fireEvent.blur(button);
  fireEvent.keyDown(document.body, { key: "Tab" });
  fireEvent.focus(button);
  expect(screen.getByRole("tooltip").textContent).toBe("Close");
});

it("never clears a segmented control's selection", () => {
  const change = vi.fn();
  render(
    <SegmentedControl aria-label="View" value="a" onValueChange={change}>
      <SegmentedControlItem value="a" hint="The first">
        A
      </SegmentedControlItem>
      <SegmentedControlItem value="b">B</SegmentedControlItem>
    </SegmentedControl>
  );
  const selected = screen.getByRole("radio", { name: "A" });
  expect(selected.getAttribute("data-state")).toBe("on");
  fireEvent.click(selected);
  expect(change).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("radio", { name: "B" }));
  expect(change).toHaveBeenCalledWith("b");
});

it("runs each half of a split button on its own", async () => {
  const run = vi.fn();
  const pick = vi.fn();
  render(
    <SplitButton
      onClick={run}
      menuLabel="Choose"
      menu={<DropdownMenuItem onSelect={pick}>Other</DropdownMenuItem>}
    >
      Run
    </SplitButton>
  );
  fireEvent.click(screen.getByRole("button", { name: "Run" }));
  expect(run).toHaveBeenCalledOnce();
  fireEvent.keyDown(screen.getByRole("button", { name: "Choose" }), {
    key: "Enter",
  });
  fireEvent.click(await screen.findByRole("menuitem", { name: "Other" }));
  expect(pick).toHaveBeenCalledOnce();
  expect(run).toHaveBeenCalledOnce();
});
