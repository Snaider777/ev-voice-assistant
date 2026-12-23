/** Linear-time HTML reader. Pages are untrusted (§53): nothing is executed and every scan moves forward only. */

export interface HtmlBlock {
  kind: "heading" | "text" | "row";
  text: string;
  /** Inside <main>, <article> or role="main". */
  main: boolean;
  linkChars: number;
}

export interface HtmlDocument {
  title: string;
  charset?: string;
  blocks: HtmlBlock[];
}

const words = (s: string) => new Set(s.split(" "));
const VOID = words("area base br col embed hr img input link meta param source track wbr");
const RAW_TEXT = words("script style textarea title iframe noembed noframes xmp");
const SKIP = words("script style noscript template svg math iframe object nav aside footer button select textarea dialog head");
const BLOCK = words(
  "address article aside blockquote body dd details div dl dt fieldset figcaption figure footer form h1 h2 h3 h4 h5 h6 header hr li main nav ol p pre section summary table tbody tfoot thead tr ul",
);
const SKIP_ROLES = words("navigation banner contentinfo search dialog alertdialog complementary");
const SKIP_CLASSES = words(
  "navbar nav sidebar breadcrumb breadcrumbs cookie-banner cookie-consent advertisement share-buttons social-share mw-editsection reference reflist navbox toc mw-jump-link hatnote",
);

export interface Tag {
  name: string;
  closing: boolean;
  attrs: Map<string, string>;
}

/** Calls `onTag` and `onText` in document order. Text inside script, style and similar elements is only reported for <title>. */
export function scanHtml(html: string, onTag: (tag: Tag) => void, onText: (text: string) => void): void {
  // Same length as `html`, so indexes match (toLowerCase can change the length of some characters)
  const lower = html.replace(/[A-Z]+/g, (s) => s.toLowerCase());
  let i = 0;
  while (i < html.length) {
    const lt = html.indexOf("<", i);
    if (lt === -1) return onText(html.slice(i));
    if (lt > i) onText(html.slice(i, lt));
    if (html.startsWith("<!--", lt)) {
      const end = html.indexOf("-->", lt + 4);
      if (end === -1) return;
      i = end + 3;
      continue;
    }
    const next = html[lt + 1] ?? "";
    if (next === "!" || next === "?") {
      const end = html.indexOf(">", lt);
      if (end === -1) return;
      i = end + 1;
      continue;
    }
    if (!/[a-z/]/i.test(next)) {
      onText("<");
      i = lt + 1;
      continue;
    }
    const parsed = readTag(html, lower, lt);
    if (!parsed) return; // cut in the middle of a tag
    i = parsed.end;
    onTag(parsed.tag);
    const { name, closing } = parsed.tag;
    if (!closing && RAW_TEXT.has(name)) {
      const end = lower.indexOf(`</${name}`, i);
      if (name === "title") onText(html.slice(i, end === -1 ? html.length : end));
      if (end === -1) return;
      i = end;
    }
  }
}

function readTag(html: string, lower: string, start: number): { tag: Tag; end: number } | null {
  const space = (c: string) => c === " " || c === "\n" || c === "\t" || c === "\r" || c === "\f";
  let i = start + 1;
  const closing = html[i] === "/";
  if (closing) i++;
  const nameStart = i;
  while (i < html.length && !space(html[i]!) && html[i] !== ">" && html[i] !== "/") i++;
  const tag: Tag = { name: lower.slice(nameStart, i), closing, attrs: new Map() };
  while (i < html.length) {
    const c = html[i]!;
    if (c === ">") return { tag, end: i + 1 };
    if (space(c) || c === "/") {
      i++;
      continue;
    }
    const attrStart = i++;
    while (i < html.length && !space(html[i]!) && html[i] !== "=" && html[i] !== ">" && html[i] !== "/") i++;
    const attr = lower.slice(attrStart, i);
    while (i < html.length && space(html[i]!)) i++;
    let value = "";
    if (html[i] === "=") {
      i++;
      while (i < html.length && space(html[i]!)) i++;
      const quote = html[i];
      if (quote === '"' || quote === "'") {
        const end = html.indexOf(quote, i + 1);
        if (end === -1) return null;
        value = html.slice(i + 1, end);
        i = end + 1;
      } else {
        const valueStart = i;
        while (i < html.length && !space(html[i]!) && html[i] !== ">") i++;
        value = html.slice(valueStart, i);
      }
    }
    if (!tag.attrs.has(attr)) tag.attrs.set(attr, value);
  }
  return null;
}

function isHidden(tag: Tag): boolean {
  if (tag.attrs.has("hidden") || tag.attrs.get("aria-hidden") === "true") return true;
  if (/(?:display\s*:\s*none|visibility\s*:\s*hidden)/i.test(tag.attrs.get("style") ?? "")) return true;
  if (SKIP_ROLES.has((tag.attrs.get("role") ?? "").toLowerCase())) return true;
  return (tag.attrs.get("class") ?? "").toLowerCase().split(/\s+/).some((c) => SKIP_CLASSES.has(c));
}

/** Splits a page into readable blocks, without menus, hidden text or code. */
export function parseHtml(html: string): HtmlDocument {
  const doc: HtmlDocument = { title: "", blocks: [] };
  const stack: Array<{ name: string; skip: boolean; main: boolean; link: boolean }> = [];
  const open = new Map<string, number>();
  let skip = 0;
  let main = 0;
  let link = 0;
  let inTitle = false;
  let kind: HtmlBlock["kind"] = "text";
  let parts: string[] = [];
  let linkChars = 0;
  let hasText = false;

  const flush = () => {
    const text = cleanText(parts.join(""));
    if (text) doc.blocks.push({ kind, text, main: main > 0, linkChars });
    parts = [];
    linkChars = 0;
    hasText = false;
  };
  const pop = () => {
    const el = stack.pop()!;
    open.set(el.name, open.get(el.name)! - 1);
    if (BLOCK.has(el.name)) flush();
    if (el.skip) skip--;
    if (el.main) main--;
    if (el.link) link--;
    if (/^h[1-6]$/.test(el.name) || el.name === "tr") kind = "text";
  };

  scanHtml(
    html,
    (tag) => {
      const { name } = tag;
      if (tag.closing) {
        if (name === "title") inTitle = false;
        // The count makes a stray closing tag cheap; otherwise each one would search the whole stack
        if (!open.get(name)) return;
        while (stack[stack.length - 1]!.name !== name) pop();
        return pop();
      }
      if (name === "meta") {
        const declared = tag.attrs.get("charset") ?? /charset=([\w-]+)/i.exec(tag.attrs.get("content") ?? "")?.[1];
        if (declared) doc.charset ??= declared;
      }
      if (name === "br") parts.push("\n");
      if (VOID.has(name)) return;
      if (name === "title" && !doc.title && !open.get("svg")) inTitle = true;
      // <p> and <li> may be left open
      const top = stack[stack.length - 1]?.name;
      if ((top === "p" && BLOCK.has(name)) || (top === "li" && name === "li")) pop();
      if (BLOCK.has(name)) flush();
      if ((name === "td" || name === "th") && hasText) parts.push(", ");
      if (/^h[1-6]$/.test(name)) kind = "heading";
      else if (name === "tr") kind = "row";

      const el = {
        name,
        // The page header is noise, but an article's own header has its title and date
        skip: SKIP.has(name) || (name === "header" && main === 0) || (name !== "body" && name !== "html" && isHidden(tag)),
        main: name === "main" || name === "article" || tag.attrs.get("role") === "main",
        link: name === "a",
      };
      stack.push(el);
      open.set(name, (open.get(name) ?? 0) + 1);
      if (el.skip) skip++;
      if (el.main) main++;
      if (el.link) link++;
    },
    (text) => {
      if (inTitle) {
        doc.title = cleanText(text);
        inTitle = false;
      } else if (skip === 0) {
        parts.push(text);
        hasText ||= text.trim() !== "";
        if (link > 0) linkChars += text.trim().length;
      }
    },
  );
  flush();
  return doc;
}

/** Readable text of a page: the main content when it is marked, without blocks that are just links. */
export function readableBlocks(doc: HtmlDocument): string[] {
  const isMenu = (b: HtmlBlock) => b.kind !== "heading" && b.text.length < 200 && b.linkChars > b.text.length * 0.7;
  const useful = doc.blocks.filter((b) => !isMenu(b));
  const inMain = useful.filter((b) => b.main);
  const size = (list: HtmlBlock[]) => list.reduce((n, b) => n + b.text.length, 0);
  const chosen = size(inMain) >= 200 || (inMain.length > 0 && size(inMain) >= size(useful) / 2) ? inMain : useful;
  return (chosen.length > 0 ? chosen : doc.blocks).map((b) => b.text);
}

/** Entity decoding, invisible characters out, whitespace collapsed. */
export function cleanText(s: string): string {
  return decodeEntities(s)
    // Zero-width, bidirectional and "tag" characters can hide text from the user
    .replace(/[\u00ad\u200b-\u200f\u202a-\u202e\u2060-\u2064\ufeff]|\u{e0000}|[\u{e0020}-\u{e007f}]/gu, "")
    .replace(/\s+/g, " ")
    .trim();
}

/** Plain text of a small HTML fragment, such as a search snippet with <strong> tags. */
export function fragmentToText(html: string): string {
  const out: string[] = [];
  scanHtml(html, (t) => void (BLOCK.has(t.name) || t.name === "br" ? out.push(" ") : 0), (t) => out.push(t));
  return cleanText(out.join(""));
}

const LATIN1 =
  "nbsp iexcl cent pound curren yen brvbar sect uml copy ordf laquo not shy reg macr deg plusmn sup2 sup3 acute micro para middot cedil sup1 ordm raquo frac14 frac12 frac34 iquest Agrave Aacute Acirc Atilde Auml Aring AElig Ccedil Egrave Eacute Ecirc Euml Igrave Iacute Icirc Iuml ETH Ntilde Ograve Oacute Ocirc Otilde Ouml times Oslash Ugrave Uacute Ucirc Uuml Yacute THORN szlig agrave aacute acirc atilde auml aring aelig ccedil egrave eacute ecirc euml igrave iacute icirc iuml eth ntilde ograve oacute ocirc otilde ouml divide oslash ugrave uacute ucirc uuml yacute thorn yuml";
const ENTITIES = new Map<string, string>([
  ...LATIN1.split(" ").map((name, i) => [name, String.fromCharCode(160 + i)] as [string, string]),
  ...Object.entries({
    amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", hellip: "…", mdash: "—", ndash: "–", lsquo: "‘", rsquo: "’", sbquo: "‚",
    ldquo: "“", rdquo: "”", bdquo: "„", euro: "€", bull: "•", trade: "™", ensp: " ", emsp: " ", thinsp: " ", zwnj: "", zwj: "",
    lsaquo: "‹", rsaquo: "›", minus: "−", le: "≤", ge: "≥", ne: "≠", asymp: "≈", infin: "∞", larr: "←", rarr: "→", uarr: "↑", darr: "↓",
    OElig: "Œ", oelig: "œ", Scaron: "Š", scaron: "š", permil: "‰", prime: "′", Prime: "″", check: "✓", star: "☆",
  }),
]);
// Numeric references 128-159 mean windows-1252 characters
const C1 = "€\u0081‚ƒ„…†‡ˆ‰Š‹Œ\u008dŽ\u008f\u0090‘’“”•–—˜™š›œ\u009džŸ";

/** Single pass, so "&amp;lt;" becomes the text "&lt;" and never a tag. */
export function decodeEntities(s: string): string {
  return s.replace(/&(?:#x([0-9a-f]{1,6});?|#(\d{1,7});?|([a-z][a-z0-9]{1,30});)/gi, (all, hex?: string, dec?: string, name?: string) => {
    if (name) return ENTITIES.get(name) ?? all;
    const code = hex ? parseInt(hex, 16) : Number(dec);
    if (code >= 128 && code <= 159) return C1[code - 128]!;
    if (code === 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) return "\ufffd";
    return String.fromCodePoint(code);
  });
}
