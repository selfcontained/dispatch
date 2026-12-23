/**
 * Gives html2canvas's clone the state that copying markup and styles loses:
 * scroll offsets, finished animations, open popovers, and the measured sizes
 * of `content-visibility` content. Without it, a selection can come out as an
 * empty background or a different part of the page.
 */
import type { Rect } from "./preview-inspector";

const set = (el: HTMLElement, name: string, value: string) =>
  el.style.setProperty(name, value, "important");

const matches = (el: Element, selector: string) => {
  try {
    return el.matches(selector);
  } catch {
    return false; // A browser without this feature can't be in this state.
  }
};

/** Elements in the order html2canvas clones them: shadow trees first. */
function* elementsIn(root: ParentNode): Generator<Element> {
  for (const el of root.children) {
    yield el;
    if (el.shadowRoot) yield* elementsIn(el.shadowRoot);
    yield* elementsIn(el);
  }
}

/**
 * The browser sizes unrendered content from what it last measured. The clone
 * has no such memory, and never renders this content itself. Render what the
 * crop needs and hold everything else at its size on the page.
 */
function keepSize(el: Element, copy: HTMLElement, crop: Rect) {
  const style = getComputedStyle(el);
  if (style.getPropertyValue("content-visibility") !== "auto") return;
  // Even on screen: near an edge, the page may not have rendered it yet.
  set(copy, "width", style.width);
  set(copy, "height", style.height);
  const box = el.getBoundingClientRect();
  if (
    box.right <= crop.x ||
    box.bottom <= crop.y ||
    box.left >= crop.x + crop.width ||
    box.top >= crop.y + crop.height
  ) {
    set(copy, "content-visibility", "hidden");
  } else {
    set(copy, "content-visibility", "visible");
    // `auto` also contains layout, which keeps child margins inside.
    if (!/strict|content/.test(style.contain)) {
      const contain = new Set(style.contain.split(" "));
      contain.delete("none");
      for (const kind of ["layout", "style", "paint"]) contain.add(kind);
      set(copy, "contain", [...contain].join(" "));
    }
  }
}

/** Captures turn animations off, so hold each animated value where it is. */
function holdAnimations(doc: Document, copies: Map<Element, HTMLElement>) {
  for (const { effect } of doc.getAnimations?.() ?? []) {
    const { target, pseudoElement } = (effect ?? {}) as KeyframeEffect;
    const copy = target && !pseudoElement && copies.get(target);
    if (!copy) continue;
    const style = getComputedStyle(target);
    for (const frame of (effect as KeyframeEffect).getKeyframes())
      for (const key of Object.keys(frame)) {
        if (/^(offset|computedOffset|easing|composite)$/.test(key)) continue;
        const name = key.startsWith("--")
          ? key
          : key
              .replace(/^css(?=[A-Z])/, "")
              .replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`)
              .replace(/^-(?=float|offset)/, "");
        const value = style.getPropertyValue(name);
        if (value) set(copy, name, value);
      }
  }
}

export function captureState(doc: Document, crop: Rect) {
  const cloned: Element[] = [];
  const scrolled: Array<[copy: Element, left: number, top: number]> = [];

  return {
    /** Call for each element html2canvas is about to clone. */
    visit(el: Element) {
      cloned.push(el);
    },

    /** Call in the same task that created the clone, so the two still match. */
    mount(clone: Document) {
      const copies = new Map<Element, HTMLElement>();
      let next = 0;
      for (const copy of elementsIn(clone.documentElement)) {
        const el = cloned[next];
        if (!el) break;
        // html2canvas adds nodes for pseudo-elements and generated styles, and
        // turns custom elements into plain ones.
        if (
          copy.localName !== el.localName &&
          !(el.localName.includes("-") && copy.localName === "div")
        )
          continue;
        next++;
        copies.set(el, copy as HTMLElement);
      }
      for (const [el, copy] of copies) {
        if (!copy.style) continue;
        keepSize(el, copy, crop);
        if (el.scrollLeft || el.scrollTop)
          scrolled.push([copy, el.scrollLeft, el.scrollTop]);
        if (matches(el, ":popover-open")) copy.showPopover();
      }
      holdAnimations(doc, copies);
    },

    /** Call once the clone's styles and fonts have settled its layout. */
    restoreScroll() {
      for (const [copy, left, top] of scrolled)
        copy.scrollTo({ left, top, behavior: "instant" });
    },
  };
}
