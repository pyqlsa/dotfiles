import { describe, expect, test } from "bun:test";

import { extractHtml } from "../src/extract.ts";

describe("extractHtml: title", () => {
  test("extracts the head title", () => {
    const html = `
      <html>
        <head><title>Hello &amp; World</title></head>
        <body><p>Body</p></body>
      </html>`;
    expect(extractHtml(html).title).toBe("Hello & World");
  });

  test("decodes numeric entities in the title", () => {
    const html = `<html><head><title>Caf&#233;</title></head><body>x</body></html>`;
    expect(extractHtml(html).title).toBe("Café");
  });

  test("collapses whitespace in the title", () => {
    const html = `<html><head><title>
       Lots    of
       spaces
    </title></head><body>x</body></html>`;
    expect(extractHtml(html).title).toBe("Lots of spaces");
  });

  test("returns no title when absent", () => {
    expect(extractHtml("<html><body><p>Body text here</p></body></html>").title).toBeUndefined();
  });

  test("returns no title for an empty title element", () => {
    const html = `<html><head><title>   </title></head><body>x</body></html>`;
    expect(extractHtml(html).title).toBeUndefined();
  });

  test("prefers the head title over an SVG title later in the document", () => {
    const html = `<html>
      <head><title>Real Title</title></head>
      <body>
        <svg><title>tooltip text</title></svg>
      </body>
    </html>`;
    expect(extractHtml(html).title).toBe("Real Title");
  });

  test("falls back to a body-level title when there is no head", () => {
    const html = `<body><title>Fallback</title><p>content</p></body>`;
    expect(extractHtml(html).title).toBe("Fallback");
  });
});

describe("extractHtml: text", () => {
  test("extracts plain paragraphs with line breaks between blocks", () => {
    const html = `<html><body><p>Hi</p><p>Para one</p></body></html>`;
    expect(extractHtml(html).text).toBe("Hi\nPara one");
  });

  test("keeps inline markup text inline", () => {
    const html = `<html><body><div><a href="#">link text</a> more words</div></body></html>`;
    expect(extractHtml(html).text).toBe("link text more words");
  });

  test("decodes entities in body text", () => {
    const html = `<html><body><p>a &amp; b &lt;tags&gt; &quot;quoted&quot;</p></body></html>`;
    expect(extractHtml(html).text).toBe('a & b <tags> "quoted"');
  });

  test("removes script, style and noscript subtrees", () => {
    const html = `<html><body>
      <script>var x = "script text";</script>
      <style>.a { color: red; } /* style text */</style>
      <noscript>enable js</noscript>
      <p>Visible text that is long enough to pass the threshold.</p>
    </body></html>`;
    const { text } = extractHtml(html);
    expect(text).toBe("Visible text that is long enough to pass the threshold.");
    expect(text).not.toContain("script text");
    expect(text).not.toContain("style text");
    expect(text).not.toContain("enable js");
  });

  test("removes nav, footer, header, aside subtrees", () => {
    const html = `<html><body>
      <nav>menu items here</nav>
      <header>site header content</header>
      <article><p>Main content of the article, long enough to count.</p></article>
      <aside>sidebar notes</aside>
      <footer>footer content</footer>
    </body></html>`;
    const { text } = extractHtml(html);
    expect(text).toBe("Main content of the article, long enough to count.");
  });

  test("removes iframe, object and embed", () => {
    const html = `<html><body>
      <iframe src="x">frame fallback</iframe>
      <object data="x">object fallback</object>
      <embed src="x">
      <p>Real content of the page, long enough to count as content.</p>
    </body></html>`;
    const { text } = extractHtml(html);
    expect(text).toBe("Real content of the page, long enough to count as content.");
  });

  test("removes svg subtrees", () => {
    const html = `<html><body>
      <svg><text x="0" y="0">icon label</text></svg>
      <p>Body copy of the page, long enough to count as content.</p>
    </body></html>`;
    expect(extractHtml(html).text).toBe("Body copy of the page, long enough to count as content.");
  });

  test("removes elements with ad/nav/sidebar-style classes", () => {
    const html = `<html><body>
      <div class="ad-banner">Sponsored content block</div>
      <div class="site-navigation">navigation links</div>
      <div class="sidebar">sidebar widget content</div>
      <div class="comment-thread">user comments here</div>
      <div class="social-share">share buttons</div>
      <p>Article body copy, long enough to count as meaningful content.</p>
    </body></html>`;
    const { text } = extractHtml(html);
    expect(text).toBe("Article body copy, long enough to count as meaningful content.");
  });

  test("class matching is word-wise: 'badge' and 'adjective' do not match", () => {
    const html = `<html><body>
      <div class="badge">keep me</div>
      <div class="adjective">keep me too</div>
      <p>Padding text so the extraction has a meaningful length overall.</p>
    </body></html>`;
    const { text } = extractHtml(html);
    expect(text).toContain("keep me");
    expect(text).toContain("keep me too");
  });

  test("handles malformed HTML without throwing", () => {
    const html = `<html><body><div><p>Unclosed paragraph<span>and span<br>text here` +
      "long enough to count as meaningful content for the extractor.";
    const { text } = extractHtml(html);
    expect(text.length).toBeGreaterThan(50);
    expect(text).toContain("Unclosed paragraph");
  });

  test("returns empty string for an empty document", () => {
    expect(extractHtml("").text).toBe("");
  });

  test("collapses runs of whitespace inside text nodes", () => {
    const html = `<html><body><p>a\t\n   b   c</p></body></html>`;
    expect(extractHtml(html).text).toBe("a b c");
  });

  test("does not add a trailing line break", () => {
    const html = `<html><body><p>One</p><p>Two</p></body></html>`;
    const { text } = extractHtml(html);
    expect(text).not.toMatch(/\n$/);
  });

  test("does not leak head content (e.g. the title) into body text", () => {
    const html = `<html>
      <head><title>Head Only Title Text</title></head>
      <body><p>Body copy that is long enough to count as meaningful content.</p></body>
    </html>`;
    const { title, text } = extractHtml(html);
    expect(title).toBe("Head Only Title Text");
    expect(text).toBe("Body copy that is long enough to count as meaningful content.");
  });

  test("does not insert a space before leading punctuation (artifact fix)", () => {
    const html = `<html><body><p>In deep learning<span>, the transformer architecture</span> is used.</p></body></html>`;
    expect(extractHtml(html).text).toBe(
      "In deep learning, the transformer architecture is used.",
    );
  });

  test("does not insert a space after trailing openers", () => {
    const html = `<html><body><p>(see <em>the notes</em>) and [x] items</p></body></html>`;
    expect(extractHtml(html).text).toBe("(see the notes) and [x] items");
  });
});

describe("extractHtml: markdown links", () => {
  test("emits an absolute http link as Markdown", () => {
    const html = `<html><body><p>See <a href="https://x.com/a">the page</a> now.</p></body></html>`;
    expect(extractHtml(html).text).toBe("See [the page](https://x.com/a) now.");
  });

  test("resolves a relative href against the page URL", () => {
    const html = `<html><body><p><a href="b/c">BC</a></p></body></html>`;
    expect(extractHtml(html, "https://page.com/dir/").text).toBe("[BC](https://page.com/dir/b/c)");
  });

  test("relative href without baseUrl is not linkified", () => {
    const html = `<html><body><p><a href="b/c">BC</a></p></body></html>`;
    expect(extractHtml(html).text).toBe("BC");
  });

  test("strips the #fragment from the link URL", () => {
    const html = `<html><body><p><a href="https://x.com/a#sec">A</a></p></body></html>`;
    expect(extractHtml(html).text).toBe("[A](https://x.com/a)");
  });

  test("schemes outside the allowlist are emitted as plain text", () => {
    const html = `<html><body>
      <p><a href="mailto:x@example.com">Mail</a> <a href="javascript:void(0)">JS</a>
         <a href="tel:+15551234">Call</a> <a href="ftp://files.example.com/x">FTP</a></p>
    </body></html>`;
    expect(extractHtml(html).text).toBe("Mail JS Call FTP");
  });

  test("a custom scheme allowlist links those schemes", () => {
    const html = `<html><body><p><a href="ftp://files.example.com/x">F</a></p></body></html>`;
    const text = extractHtml(html, undefined, { schemes: ["http", "https", "ftp"] }).text;
    expect(text).toBe("[F](ftp://files.example.com/x)");
  });

  test("empty-text anchors emit nothing", () => {
    const html = `<html><body><p>Before <a href="https://x.com">   </a> after</p></body></html>`;
    expect(extractHtml(html).text).toBe("Before after");
  });

  test("anchors whose text is their own URL are emitted plain", () => {
    const html = `<html><body><p><a href="https://x.com/a">https://x.com/a</a></p></body></html>`;
    expect(extractHtml(html).text).toBe("https://x.com/a");
  });

  test("anchors whose text equals the fragment-stripped URL are emitted plain", () => {
    const html = `<html><body><p><a href="https://x.com/a#sec">https://x.com/a</a></p></body></html>`;
    expect(extractHtml(html).text).toBe("https://x.com/a");
  });

  test("parenthesized links render without inner spaces", () => {
    const html = `<html><body><p>See (<a href="https://x.com/a">link</a>) for details.</p></body></html>`;
    expect(extractHtml(html).text).toBe("See ([link](https://x.com/a)) for details.");
  });

  test("link text with markup is collapsed into the link", () => {
    const html = `<html><body><p><a href="https://x.com/a"><strong>bold</strong> rest</a></p></body></html>`;
    expect(extractHtml(html).text).toBe("[bold rest](https://x.com/a)");
  });

  test("mode off emits plain text with no link markup", () => {
    const html = `<html><body><p>See <a href="https://x.com/a">the page</a> now.</p></body></html>`;
    const text = extractHtml(html, "https://x.com/a", { mode: "off" }).text;
    expect(text).toBe("See the page now.");
  });

  test("an empty scheme allowlist behaves like mode off", () => {
    const html = `<html><body><p><a href="https://x.com/a">the page</a></p></body></html>`;
    const text = extractHtml(html, undefined, { schemes: [] }).text;
    expect(text).toBe("the page");
  });

  test("nested anchors do not produce nested link markup", () => {
    // Per the HTML spec, parse5 closes the outer <a> at the inner start tag,
    // so the anchors become siblings and the inner one is what survives.
    const html = `<html><body><p><a href="https://x.com/a"><a href="https://y.com/b">inner</a></a></p></body></html>`;
    expect(extractHtml(html).text).toBe("[inner](https://y.com/b)");
  });
});
