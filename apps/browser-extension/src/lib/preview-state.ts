/**
 * Gives html2canvas's clone the state that copying markup and styles loses:
 * scroll offsets, finished animations, open popovers, the measured sizes of
 * `content-visibility` content, and overflow that applies to the window.
 * Without it, a selection can come out as an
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

/** html2canvas replaces videos, and custom elements outside SVG. */
const isCopy = ({ localName: copy }: Element, { localName }: Element) =>
  copy === localName ||
  (copy === "canvas" && localName === "video") ||
  (copy === "div" && localName.includes("-"));

const sizes =
  /width|height|size|flex|grid|gap|padding|margin|spacing|^(top|right|bottom|left)$/;

/**
 * Parents of elements in a running size transition, which can also resize
 * their siblings. The clone is already at the end, so live sizes don't fit it.
 */
function resizingIn(doc: Document) {
  const parents = new Set<Element>();
  for (const animation of doc.getAnimations?.() ?? []) {
    if (!("transitionProperty" in animation)) continue;
    const target = (animation.effect as KeyframeEffect | null)?.target;
    if (target && sizes.test(String(animation.transitionProperty)))
      parents.add(target.parentElement ?? target);
  }
  return [...parents];
}

/**
 * The browser sizes unrendered content from what it last measured. The clone
 * has no such memory, and never renders this content itself. Render what the
 * crop needs and hold everything else at its size on the page.
 */
function keepSize(
  el: Element,
  copy: HTMLElement,
  crop: Rect,
  resizing: Element[]
) {
  const style = getComputedStyle(el);
  if (style.getPropertyValue("content-visibility") !== "auto") return;
  const settled = !resizing.some((parent) => parent.contains(el));
  if (settled) {
    // Even on screen: near an edge, the page may not have rendered it yet.
    set(copy, "width", style.width);
    set(copy, "height", style.height);
  }
  const box = el.getBoundingClientRect();
  if (
    settled &&
    (box.right <= crop.x ||
      box.bottom <= crop.y ||
      box.left >= crop.x + crop.width ||
      box.top >= crop.y + crop.height)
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

/** Containment on the root or body keeps the body's overflow its own. */
const isContained = (style: CSSStyleDeclaration) =>
  Object.entries({
    contain: "none",
    "container-type": "normal",
    "content-visibility": "visible",
  }).some(([name, off]) => (style.getPropertyValue(name) || off) !== off);

/**
 * The root's overflow clips to the window, never to the root's own box, which
 * is empty when the page is a fixed shell. html2canvas clips to the box. The
 * body's overflow does the same when the root has none.
 */
function clipToWindow(doc: Document, clone: Document) {
  const root = getComputedStyle(doc.documentElement);
  const body = doc.body && getComputedStyle(doc.body);
  const bodyClips = !!body && body.overflow !== "visible";
  const contained = isContained(root) || (!!body && isContained(body));
  if (root.overflow !== "visible") {
    set(clone.documentElement, "overflow", "visible");
    // Otherwise the body's overflow moves to the window and it can't scroll.
    if (bodyClips && !contained) set(clone.documentElement, "contain", "style");
  } else if (bodyClips && !contained) {
    set(clone.body, "overflow", "visible");
  }
}

/** Opens a popover without its focus steps or handlers reaching the page. */
function openPopover(copy: HTMLElement) {
  const { inert } = copy;
  copy.inert = true;
  copy.removeAttribute("onbeforetoggle");
  copy.removeAttribute("ontoggle");
  copy.popover = "manual"; // An `auto` one would close the others.
  copy.showPopover();
  copy.inert = inert;
}

/**
 * Captures turn animations off, so hold each animated value where it is.
 * Transitions need no help: without one, the clone is already at its end.
 */
function holdAnimations(doc: Document, copies: Map<Element, HTMLElement[]>) {
  for (const animation of doc.getAnimations?.() ?? []) {
    if ("transitionProperty" in animation) continue;
    const { effect } = animation;
    const { target, pseudoElement } = (effect ?? {}) as KeyframeEffect;
    const held = target && !pseudoElement && copies.get(target);
    if (!held) continue;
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
        if (value) for (const copy of held) set(copy, name, value);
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
      // Slotted content is cloned twice, and only the first copy is drawn.
      const copies = new Map<Element, HTMLElement[]>();
      let next = 0;
      for (const copy of elementsIn(clone.documentElement)) {
        const el = cloned[next];
        if (!el) break;
        // html2canvas adds nodes for pseudo-elements and generated styles.
        if (!isCopy(copy, el)) continue;
        next++;
        const held = copies.get(el);
        if (held) held.push(copy as HTMLElement);
        else copies.set(el, [copy as HTMLElement]);
      }
      const resizing = resizingIn(doc);
      for (const [el, held] of copies)
        for (const copy of held) {
          if (!copy.style) continue;
          keepSize(el, copy, crop, resizing);
          if (el.scrollLeft || el.scrollTop)
            scrolled.push([copy, el.scrollLeft, el.scrollTop]);
          if (matches(el, ":popover-open")) openPopover(copy);
        }
      holdAnimations(doc, copies);
    },

    /** Call once the clone's styles and fonts have settled its layout. */
    restoreScroll(clone: Document) {
      for (const [copy, left, top] of scrolled)
        copy.scrollTo({ left, top, behavior: "instant" });
      // Last: without a doctype, this can send the body's scroll to the window.
      clipToWindow(doc, clone);
    },
  };
}
