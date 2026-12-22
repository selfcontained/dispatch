/**
 * Gives html2canvas's clone what this page already has. The clone is a second
 * document, so by default it downloads every stylesheet, font and image again
 * (the preview proxy sends `no-store`), and a slow link misses the deadline.
 */
import type { Rect } from "./preview-inspector";

type Face = {
  family: string;
  url: string;
  descriptors: FontFaceDescriptors;
};

const downloads = new Map<string, Promise<ArrayBuffer | null>>();

/** Fetch a file once per page. A failure is tried again next time. */
function download(url: string) {
  let bytes = downloads.get(url);
  if (!bytes) {
    bytes = fetch(url)
      .then((response) => (response.ok ? response.arrayBuffer() : null))
      .catch(() => null)
      .then((data) => {
        if (!data) downloads.delete(url);
        return data;
      });
    downloads.set(url, bytes);
  }
  return bytes;
}

const unquote = (value: string) => value.replace(/^["']|["']$/g, "");

/** A sheet's rules, or null when it is cross-origin and unreadable. */
function rulesOf(sheet: CSSStyleSheet | null | undefined) {
  try {
    return sheet?.cssRules ?? null;
  } catch {
    return null;
  }
}

function absoluteUrls(css: string, base: string) {
  return css.replace(
    /url\((?:"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'|([^"')\s]+))\)/g,
    (match, double, single, bare) => {
      const url: string = double ?? single ?? bare;
      if (!url || /^(data:|blob:|#)/i.test(url)) return match;
      try {
        return `url("${new URL(url, base).href}")`;
      } catch {
        return match;
      }
    }
  );
}

// The page can be another realm, where `instanceof` never matches.
const isImport = (rule: CSSRule): rule is CSSImportRule => "styleSheet" in rule;
const isFontFace = (rule: CSSRule): rule is CSSFontFaceRule =>
  rule.cssText.startsWith("@font-face");

// Browsers serialize a `var()` shorthand with a longhand override as empty
// values (`background-image: ;`), which loses the declaration.
const lossy = /[{;]\s*(?!--)[a-z-]+:\s*(?:!important)?;/;

/**
 * The page's readable CSS in cascade order, with its web fonts set aside.
 * Reused CSS applies after everything the clone loads itself, so only sheets
 * after the last one that can't be read (cross-origin, or importing such a
 * sheet) are reused. The clone loads the earlier ones again.
 *
 * `sources` holds the original text of sheets that don't survive serializing,
 * or null if it couldn't be had. Any still needed are listed in `missing`.
 */
function readStyles(doc: Document, sources = new Map<string, string | null>()) {
  const faces: Face[] = [];
  const missing = new Set<string>();
  const read = (sheet: CSSStyleSheet, base: string): string | null => {
    const rules = rulesOf(sheet);
    if (!rules) return null;
    let css = "";
    let imports = "";
    let localFonts = "";
    let complete = true;
    for (const rule of rules) {
      if (isImport(rule)) {
        if (!rule.styleSheet) continue;
        let inner = read(rule.styleSheet, rule.styleSheet.href ?? base);
        if (inner === null) {
          complete = false;
          continue;
        }
        if (rule.layerName != null)
          inner = `@layer ${rule.layerName} {${inner}}`;
        if (rule.supportsText)
          inner = `@supports ${rule.supportsText} {${inner}}`;
        if (rule.media.length)
          inner = `@media ${rule.media.mediaText} {${inner}}`;
        css += inner;
        imports = css;
      } else if (isFontFace(rule)) {
        const src = absoluteUrls(rule.style.getPropertyValue("src"), base);
        const url = /url\("([^"]+)"\)/.exec(src)?.[1];
        const get = (name: string) => rule.style.getPropertyValue(name);
        // Installed fonts need no download, so their rule can stay.
        if (!url) localFonts += rule.cssText;
        else
          faces.push({
            family: unquote(get("font-family")),
            url,
            descriptors: {
              style: get("font-style") || "normal",
              weight: get("font-weight") || "normal",
              stretch: get("font-stretch") || "normal",
              unicodeRange: get("unicode-range") || "U+0-10FFFF",
            },
          });
      } else css += absoluteUrls(rule.cssText, base);
    }
    if (!complete) return null;
    if (lossy.test(css.slice(imports.length))) {
      let source: string | null | undefined = sheet.ownerNode?.textContent;
      if (sheet.href) {
        source = sources.get(sheet.href);
        if (source === null) return null;
        if (source === undefined) missing.add(sheet.href);
      }
      // Constructed sheets ignore the `@import` rules inlined above.
      if (source)
        css =
          imports +
          absoluteUrls(source.replace(/@font-face\s*\{[^}]*\}/gi, ""), base);
    }
    return css + localFonts;
  };
  const owners = new Set<Element | ProcessingInstruction | null>();
  let sheets: Array<{ css: string; media: string }> = [];
  for (const sheet of [...doc.styleSheets, ...doc.adoptedStyleSheets]) {
    const css = sheet.disabled ? "" : read(sheet, sheet.href ?? doc.baseURI);
    if (css === null) {
      owners.clear();
      sheets = [];
      continue;
    }
    owners.add(sheet.ownerNode);
    if (css) sheets.push({ css, media: sheet.media.mediaText });
  }
  return { faces, missing, owners, sheets };
}

/** Every image in the order html2canvas clones them: shadow trees first. */
function* imagesIn(root: ParentNode): Generator<HTMLImageElement> {
  for (const el of root.children) {
    if (el.localName === "img") yield el as HTMLImageElement;
    if (el.shadowRoot) yield* imagesIn(el.shadowRoot);
    yield* imagesIn(el);
  }
}

/** Download the web fonts this page is using, once per page. */
function loadFonts(doc: Document, faces: Face[]) {
  const view = doc.defaultView as Window & typeof globalThis;
  const key = (font: FontFace) =>
    [unquote(font.family), font.style, font.weight, font.unicodeRange]
      .join()
      .toLowerCase();
  const used = new Set<string>();
  doc.fonts.forEach((font) => {
    if (font.status === "loaded") used.add(key(font));
  });
  return faces
    .filter(({ family, descriptors }) => {
      try {
        // An unloaded face, so the browser writes both keys the same way.
        return used.has(
          key(new view.FontFace(family, "local(x)", descriptors))
        );
      } catch {
        return false;
      }
    })
    .map((face) => ({ ...face, bytes: download(face.url) }));
}

/** Start the downloads when Markup opens, ahead of the first capture. */
export function warmCaptureAssets(doc: Document) {
  const { faces, missing } = readStyles(doc);
  loadFonts(doc, faces);
  missing.forEach(download);
}

/** The visible pixels of a loaded image, or null when it is cross-origin. */
function pixels(image: HTMLImageElement, scale: number) {
  const { width, height } = image.getBoundingClientRect();
  const ratio = Math.min(
    1,
    (Math.max(width / image.naturalWidth, height / image.naturalHeight) || 1) *
      scale
  );
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(image.naturalWidth * ratio));
  canvas.height = Math.max(1, Math.round(image.naturalHeight * ratio));
  try {
    const context = canvas.getContext("2d")!;
    context.imageSmoothingQuality = "high";
    context.drawImage(image, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL();
  } catch {
    return null;
  }
}

export async function captureAssets(doc: Document, crop: Rect, scale: number) {
  let styles = readStyles(doc);
  if (styles.missing.size) {
    const sources = await Promise.all(
      [...styles.missing].map(async (url) => {
        const data = await download(url);
        return [url, data && new TextDecoder().decode(data)] as const;
      })
    );
    styles = readStyles(doc, new Map(sources));
  }
  const fonts = loadFonts(doc, styles.faces);
  const images: HTMLImageElement[] = [];

  return {
    /** Leave out what `mount` supplies, and anything else that only loads. */
    skips(el: Element) {
      if (el.localName === "img") images.push(el as HTMLImageElement);
      if (el.localName === "link") {
        const link = el as HTMLLinkElement;
        return (
          !link.relList.contains("stylesheet") ||
          !link.sheet ||
          styles.owners.has(link)
        );
      }
      return el.matches("head > style") && styles.owners.has(el);
    },

    /** Call in the same task that created the clone, before it can load. */
    mount(clone: Document) {
      const view = clone.defaultView as Window & typeof globalThis;
      clone.adoptedStyleSheets = styles.sheets.map(({ css, media }) => {
        const sheet = new view.CSSStyleSheet({ media });
        sheet.replaceSync(css);
        return sheet;
      });
      // Pseudo-elements can add images that the page has no element for.
      let next = 0;
      for (const copy of imagesIn(clone)) {
        const at = images.findIndex(
          (image, index) =>
            index >= next && copy.src === (image.currentSrc || image.src)
        );
        const image = images[at];
        if (!image) continue;
        next = at + 1;
        // A finished image without pixels is broken: it shows its alt text.
        if (image.complete && !image.naturalWidth) continue;
        const box = image.getBoundingClientRect();
        const visible =
          image.complete &&
          box.right > crop.x &&
          box.bottom > crop.y &&
          box.left < crop.x + crop.width &&
          box.top < crop.y + crop.height;
        const src = visible ? pixels(image, scale) : "";
        if (src === null) continue;
        const { width, height } = getComputedStyle(image);
        if (width.endsWith("px") && height.endsWith("px")) {
          copy.style.setProperty("width", width, "important");
          copy.style.setProperty("height", height, "important");
        }
        copy
          .closest("picture")
          ?.querySelectorAll("source")
          .forEach((source) => {
            source.remove();
          });
        copy.removeAttribute("srcset");
        if (src) copy.src = src;
        else copy.removeAttribute("src");
      }
    },

    /** Add the fonts that arrive in time. The rest fall back, not fail. */
    async addFonts(clone: Document, budget: number) {
      const view = clone.defaultView as Window & typeof globalThis;
      const added = Promise.all(
        fonts.map(async ({ family, descriptors, bytes }) => {
          const data = await bytes;
          if (!data) return;
          try {
            const font = new view.FontFace(family, data, descriptors);
            clone.fonts.add(await font.load());
          } catch {
            // This font falls back. The others still count.
          }
        })
      );
      let timer: number | undefined;
      await Promise.race([
        added,
        new Promise((resolve) => {
          timer = window.setTimeout(resolve, budget);
        }),
      ]);
      window.clearTimeout(timer);
    },
  };
}
