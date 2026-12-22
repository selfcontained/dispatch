// @vitest-environment happy-dom
import { expect, it, vi } from "vitest";
import { inspect } from "./preview-inspector";

it("omits custom textbox drafts from the element details sent with a crop", () => {
  document.body.innerHTML = `<section>Message
    <draft-editor role="textbox">private</draft-editor>
  </section>`;
  const section = document.querySelector("section")!;
  const shadow = section
    .querySelector("draft-editor")!
    .attachShadow({ mode: "open" });
  shadow.innerHTML = "<span>secret</span>";
  const hit = vi.spyOn(document, "elementFromPoint");
  try {
    for (const node of [section, shadow.querySelector("span")!]) {
      hit.mockReturnValue(node);
      const result = inspect(document, { x: 10, y: 20 }, true);
      expect(result.element?.text).toBe(node === section ? "Message" : "");
    }
  } finally {
    hit.mockRestore();
  }
});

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
