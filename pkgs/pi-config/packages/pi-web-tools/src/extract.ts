/**
 * HTML -> (title, readable text) extraction using parse5 (no DOM).
 *
 * Replaces the legacy regex pipeline: entities are decoded by the parser,
 * malformed HTML is handled by tree construction, and block boundaries
 * produce line breaks. Removed tag and class-word sets match the legacy
 * implementation.
 */

import { parse, type DefaultTreeAdapterTypes } from "parse5";

type Element = DefaultTreeAdapterTypes.Element;
type TextNode = DefaultTreeAdapterTypes.TextNode;
type AnyNode =
  | DefaultTreeAdapterTypes.Document
  | DefaultTreeAdapterTypes.DocumentFragment
  | Element
  | DefaultTreeAdapterTypes.Template
  | DefaultTreeAdapterTypes.CommentNode
  | TextNode
  | DefaultTreeAdapterTypes.DocumentType;

export type Extraction = {
  /** The page title, if one was found and non-empty. */
  title?: string;
  /** Readable text content (whitespace-normalized, line breaks at blocks). */
  text: string;
};

/** Controls how <a> elements are rendered. */
export type LinkPolicy = {
  /** "markdown" (default): emit [text](href) for eligible anchors.
   *  "off": plain text, no link markup. */
  mode?: "markdown" | "off";
  /** Lowercase schemes eligible for links (no colon). Default ["http", "https"]. */
  schemes?: string[];
};

type ResolvedLinkPolicy = {
  mode: "markdown" | "off";
  schemes: Set<string>;
  baseUrl: URL | undefined;
};

/** Elements whose entire subtree is removed. */
const SKIP_TAGS = new Set([
  "script",
  "style",
  "noscript",
  "nav",
  "footer",
  "header",
  "aside",
  "iframe",
  "object",
  "embed",
  "svg",
]);

/**
 * Elements whose class attribute contains one of these words (compared as
 * whole hyphen-separated tokens) are dropped, e.g. "ad-banner" matches.
 */
const SKIP_CLASS_WORDS = new Set([
  "ad",
  "advertisement",
  "adsbygoogle",
  "nav",
  "navigation",
  "sidebar",
  "widget",
  "comment",
  "share",
  "social",
]);

/** Block-level tags that end with a line break. */
const BLOCK_TAGS = new Set([
  "address",
  "article",
  "aside",
  "blockquote",
  "dd",
  "details",
  "div",
  "dl",
  "dt",
  "fieldset",
  "figcaption",
  "figure",
  "footer",
  "form",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "header",
  "hr",
  "li",
  "main",
  "nav",
  "ol",
  "p",
  "pre",
  "section",
  "table",
  "tr",
  "ul",
]);

function childNodes(node: AnyNode): AnyNode[] {
  return "childNodes" in node ? node.childNodes : [];
}

function hasSkipClass(el: Element): boolean {
  const cls = el.attrs.find((a) => a.name === "class")?.value;
  if (!cls) return false;
  return cls
    .split(/\s+/)
    .flatMap((token) => token.split("-"))
    .some((word) => SKIP_CLASS_WORDS.has(word.toLowerCase()));
}

/** All descendant text of a node, joined with single spaces. */
function nodeText(node: AnyNode): string {
  if (node.nodeName === "#text") {
    return (node as TextNode).value;
  }
  return childNodes(node)
    .map(nodeText)
    .join(" ");
}

function collapse(s: string): string {
  return s.replace(/\s+/g, " ").trim();
}

/** Punctuation that suppresses the joining space when it leads a fragment
 * (e.g. ", the" must not become ",  the" or " ", the"). */
const LEAD_NO_SPACE = new Set([
  ",", ".", ";", ":", "!", "?", "%", ")", '"', "'", "]", "}", "`",
]);

/** Characters that suppress the joining space when they trail the output
 * (e.g. "(" must not become " (" before a link: "([text](url))"). */
const TRAIL_NO_SPACE = new Set([" ", "'", '"', "(", "[", "`"]);

/**
 * Build the Markdown link for an anchor, or undefined to emit the anchor's
 * plain text instead: requires a resolvable href whose scheme is in the
 * allowlist, non-empty text, and text different from the (fragment-stripped)
 * URL.
 */
function hrefToLink(
  href: string | undefined,
  text: string,
  policy: ResolvedLinkPolicy,
): string | undefined {
  if (!href || !text) return undefined;
  let u: URL;
  try {
    u = new URL(href, policy.baseUrl);
  } catch {
    return undefined; // unresolvable relative href (no baseUrl)
  }
  const scheme = u.protocol.replace(":", "").toLowerCase();
  if (!policy.schemes.has(scheme)) return undefined;
  u.hash = ""; // strip #fragment
  const linkUrl = u.toString();
  if (text === linkUrl) return undefined; // bare-URL anchor: emit plain
  return `[${text}](${linkUrl})`;
}

/**
 * Find the page title: the <title> inside <head> when present, otherwise the
 * first <title> element anywhere in the document (e.g. in <body>, or inside
 * SVG foreign content).
 */
function findTitle(doc: DefaultTreeAdapterTypes.Document): string | undefined {
  const firstTitle = (root: AnyNode): Element | undefined => {
    const queue: AnyNode[] = [root];
    while (queue.length > 0) {
      const node = queue.shift() as AnyNode;
      if (node.nodeName === "title") {
        return node as Element;
      }
      queue.push(...childNodes(node));
    }
    return undefined;
  };

  const html = childNodes(doc).find((n) => n.nodeName === "html") as
    | Element
    | undefined;
  const head = html ? childNodes(html).find((n) => n.nodeName === "head") : undefined;
  const titleEl = (head ? firstTitle(head) : undefined) ?? firstTitle(doc);
  if (!titleEl) return undefined;
  const text = collapse(nodeText(titleEl));
  return text.length > 0 ? text : undefined;
}

/**
 * Walk a subtree, accumulating text: skipped subtrees are dropped, block
 * elements add a trailing line break, whitespace collapses to single spaces,
 * and eligible <a> elements become atomic Markdown links.
 */
function extractText(doc: DefaultTreeAdapterTypes.Document, policy: ResolvedLinkPolicy): string {
  let out = "";

  const appendText = (raw: string): void => {
    const text = collapse(raw);
    if (!text) return;
    if (
      out.length > 0 &&
      !out.endsWith("\n") &&
      !TRAIL_NO_SPACE.has(out.charAt(out.length - 1)) &&
      !LEAD_NO_SPACE.has(text.charAt(0))
    ) {
      out += " ";
    }
    out += text;
  };

  const walk = (node: AnyNode): void => {
    if (node.nodeName === "#text") {
      appendText((node as TextNode).value);
      return;
    }
    if (node.nodeName.startsWith("#")) return; // comments, doctype
    const el = node as Element;
    if (SKIP_TAGS.has(el.nodeName) || hasSkipClass(el)) return;

    if (el.nodeName === "a" && policy.mode === "markdown") {
      const href = el.attrs.find((a) => a.name === "href")?.value;
      const link = hrefToLink(href, collapse(nodeText(el)), policy);
      if (link !== undefined) {
        appendText(link); // atomic: no joining inside [text](href)
        return;
      }
      // Ineligible: fall through and emit the anchor's plain text.
    }

    for (const child of childNodes(el)) {
      walk(child);
    }
    if (BLOCK_TAGS.has(el.nodeName)) {
      out += "\n";
    }
  };

  // Walk <body> when present so head content (e.g. <title> text) does not
  // leak into the text; fall back to the whole document. Start below the
  // document node: its "#document" name is filtered as non-element.
  const html = childNodes(doc).find((n) => n.nodeName === "html") as
    | Element
    | undefined;
  const body = html
    ? (childNodes(html).find((n) => n.nodeName === "body") as
        | Element
        | undefined)
    : undefined;
  if (body) {
    walk(body);
  } else {
    for (const child of childNodes(doc)) {
      walk(child);
    }
  }

  return out
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/**
 * Extract the page title and readable text from an HTML document.
 * `baseUrl` (the page URL) resolves relative hrefs; `linkPolicy` controls
 * anchor rendering (see LinkPolicy).
 */
export function extractHtml(
  html: string,
  baseUrl?: string,
  linkPolicy?: LinkPolicy,
): Extraction {
  const doc = parse(html);
  const title = findTitle(doc);

  let base: URL | undefined;
  if (baseUrl) {
    try {
      base = new URL(baseUrl);
    } catch {
      base = undefined;
    }
  }
  const policy: ResolvedLinkPolicy = {
    mode: linkPolicy?.mode ?? "markdown",
    schemes: new Set(
      (linkPolicy?.schemes ?? ["http", "https"]).map((s) => s.toLowerCase()),
    ),
    baseUrl: base,
  };

  const text = extractText(doc, policy);
  return title !== undefined ? { title, text } : { text };
}
