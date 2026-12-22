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

const fontBytes = new Map<string, Promise<ArrayBuffer | null>>();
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

/** The page's readable CSS in cascade order, with its web fonts set aside. */
function readStyles(doc: Document) {
  const faces: Face[] = [];
  const read = (sheet: CSSStyleSheet, base: string): string => {
    let css = "";
    for (const rule of rulesOf(sheet) ?? []) {
      if (isImport(rule)) {
        if (!rule.styleSheet) continue;
        let inner = read(rule.styleSheet, rule.styleSheet.href ?? base);
        if (rule.layerName != null)
          inner = `@layer ${rule.layerName} {${inner}}`;
        if (rule.supportsText)
          inner = `@supports ${rule.supportsText} {${inner}}`;
        if (rule.media.length)
          inner = `@media ${rule.media.mediaText} {${inner}}`;
        css += inner;
      } else if (isFontFace(rule)) {
        const src = absoluteUrls(rule.style.getPropertyValue("src"), base);
        const url = /url\("([^"]+)"\)/.exec(src)?.[1];
        const get = (name: string) => rule.style.getPropertyValue(name);
        // Installed fonts need no download, so their rule can stay.
        if (!url) css += rule.cssText;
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
    return css;
  };
  const sheets = [...doc.styleSheets, ...doc.adoptedStyleSheets].filter(
    (sheet) => !sheet.disabled && rulesOf(sheet)
  );
  return {
    faces,
    owners: new Set(sheets.map((sheet) => sheet.ownerNode)),
    sheets: sheets.map((sheet) => ({
      css: read(sheet, sheet.href ?? doc.baseURI),
      media: sheet.media.mediaText,
    })),
  };
}

/** Download the web fonts this page is using, once per page. */
function loadFonts(doc: Document, faces: Face[]) {
  const used = new Set<string>();
  doc.fonts.forEach((font) => {
    if (font.status === "loaded")
      used.add(`${unquote(font.family)}|${font.style}|${font.weight}`);
  });
  return faces
    .filter(({ family, descriptors: { style, weight } }) =>
      used.has(`${family}|${style}|${weight}`)
    )
    .map((face) => {
      let bytes = fontBytes.get(face.url);
      if (!bytes) {
        bytes = fetch(face.url)
          .then((response) => (response.ok ? response.arrayBuffer() : null))
          .catch(() => null);
        fontBytes.set(face.url, bytes);
      }
      return { ...face, bytes };
    });
}

/** Start the font downloads when Markup opens, ahead of the first capture. */
export function warmCaptureAssets(doc: Document) {
  loadFonts(doc, readStyles(doc).faces);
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

export function captureAssets(doc: Document, crop: Rect, scale: number) {
  const styles = readStyles(doc);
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
      // Cloned images keep document order. Pseudo-elements can add more.
      let next = 0;
      for (const copy of clone.images) {
        const image = images[next];
        if (!image) break;
        if (copy.src !== (image.currentSrc || image.src)) continue;
        next++;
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
          const font = new view.FontFace(family, data, descriptors);
          clone.fonts.add(await font.load());
        })
      ).catch(() => {});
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
