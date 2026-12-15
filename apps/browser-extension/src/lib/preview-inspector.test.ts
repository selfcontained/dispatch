// @vitest-environment happy-dom
import { expect, it, vi } from "vitest";
import { inspect } from "./preview-inspector";

it("only collects text and locators on selection and omits form values and editable content", () => {
  document.body.innerHTML = `<section data-testid="address">Address
    <input value="secret"><textarea>private</textarea><span contenteditable>draft</span>
    <script>ignored</script></section>`;
  const section = document.querySelector("section")!;
  vi.spyOn(document, "elementFromPoint").mockReturnValue(section);
  const point = { x: 10, y: 20 };
  expect(inspect(document, point, false).element).toBeUndefined();
  const { element } = inspect(document, point, true);
  expect(element).toMatchObject({
    selector: "[data-testid='address']",
    text: "Address",
    xpath: "//*[@data-testid='address']",
  });
  expect(JSON.stringify(element)).not.toMatch(/private|secret|draft|ignored/);
  vi.restoreAllMocks();
});
