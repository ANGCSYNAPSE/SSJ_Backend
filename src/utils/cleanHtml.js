/**
 * Makes HTML from the text editor (blog articles, event descriptions) safe to show. It does not hunt for bad things: it
 * reads the text and writes out again only the tags and attributes listed here. Anything else is dropped, or kept as plain
 * text, so a script can never come out of it.
 */
const TAGS = new Set(
  ("p br hr div span h1 h2 h3 h4 h5 h6 strong b em i u s strike del small sub sup mark ul ol li blockquote a code pre img figure figcaption " +
    "table thead tbody tr th td").split(" "),
);
const VOID = new Set(["br", "hr", "img"]);
/** Dropped together with everything inside them. */
const DROP_WHOLE = new Set(["script", "style", "iframe", "object", "embed", "svg", "math", "template", "noscript", "noembed", "noframes", "title", "textarea", "xmp", "select", "plaintext", "head"]);

const STYLE_OK = {
  "font-size": /^\d{1,3}(\.\d+)?(px|pt|em|rem|%)$/,
  "text-align": /^(left|right|center|justify|start|end)$/,
  "font-weight": /^(normal|bold|[1-9]00)$/,
  "font-style": /^(normal|italic)$/,
  "text-decoration": /^(none|underline|line-through)$/,
  color: /^(#[0-9a-f]{3,8}|rgba?\([\d\s.,%]+\)|[a-z]{3,20})$/i,
  "background-color": /^(#[0-9a-f]{3,8}|rgba?\([\d\s.,%]+\)|[a-z]{3,20})$/i,
};

const escapeAttr = (v) => v.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const NAMED = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", colon: ":", tab: "\t", newline: "\n", sol: "/", nbsp: " " };
/** An attribute's value as a browser would read it, so "java&#115;cript:" cannot hide. */
const decode = (v) =>
  v.replace(/&(?:#x([0-9a-f]{1,6})|#(\d{1,7})|([a-z]+));?/gi, (whole, hex, dec, name) => {
    if (name) return NAMED[name.toLowerCase()] ?? whole;
    const n = hex ? parseInt(hex, 16) : Number(dec);
    return n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : "";
  });

/** An address that may be opened: the web, an email, a phone number, or a place on this site. */
function safeUrl(value, { image = false } = {}) {
  // browsers ignore spaces and control characters inside an address
  // eslint-disable-next-line no-control-regex
  const url = value.replace(/[\u0000- \u007f- ]+/g, "");
  if (/^https?:\/\//i.test(url)) return url;
  if (!image && /^(mailto|tel):/i.test(url)) return url;
  if (/^(\/(?![/\\])|#)/.test(url)) return url;
  return null;
}

function cleanStyle(value) {
  const out = [];
  for (const part of value.split(";")) {
    const at = part.indexOf(":");
    if (at < 0) continue;
    const name = part.slice(0, at).trim().toLowerCase();
    const v = part.slice(at + 1).trim();
    if (STYLE_OK[name]?.test(v)) out.push(`${name}: ${v}`);
  }
  return out.join("; ");
}

function cleanAttrs(tag, raw) {
  const given = {};
  for (const m of raw.matchAll(/([a-z][a-z0-9-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/gi)) {
    given[m[1].toLowerCase()] ??= decode(m[2] ?? m[3] ?? m[4] ?? "");
  }
  const out = {};
  if (given.style) out.style = cleanStyle(given.style);
  if (tag === "a") {
    const href = given.href && safeUrl(given.href);
    if (href) {
      out.href = href;
      if (/^https?:/i.test(href)) Object.assign(out, { target: "_blank", rel: "noopener noreferrer nofollow" });
    }
  }
  if (tag === "img") {
    const src = given.src && safeUrl(given.src, { image: true });
    if (!src) return null;
    out.src = src;
    out.alt = given.alt ?? "";
    for (const k of ["width", "height"]) if (/^\d{1,4}$/.test(given[k] ?? "")) out[k] = given[k];
  }
  if (tag === "td" || tag === "th") for (const k of ["colspan", "rowspan"]) if (/^\d{1,2}$/.test(given[k] ?? "")) out[k] = given[k];
  if (tag === "ol" && /^\d{1,4}$/.test(given.start ?? "")) out.start = given.start;
  return Object.entries(out)
    .filter(([k, v]) => v || k === "alt")
    .map(([k, v]) => ` ${k}="${escapeAttr(v)}"`)
    .join("");
}

const TAG = /<(\/?)([a-zA-Z][a-zA-Z0-9-]*)((?:[^"'<>]|"[^"]*"|'[^']*')*)>/y;
const textOut = (t) => t.replace(/</g, "&lt;").replace(/>/g, "&gt;");

export function cleanHtml(html) {
  if (typeof html !== "string") return html;
  // ordinary text with no tags in it is left exactly as written
  if (!/<[a-z/!?]/i.test(html)) return html;
  let out = "";
  let at = 0;
  const open = [];
  while (at < html.length) {
    const lt = html.indexOf("<", at);
    if (lt < 0) {
      out += textOut(html.slice(at));
      break;
    }
    out += textOut(html.slice(at, lt));
    if (html.startsWith("<!--", lt)) {
      const end = html.indexOf("-->", lt + 4);
      at = end < 0 ? html.length : end + 3;
      continue;
    }
    TAG.lastIndex = lt;
    const m = TAG.exec(html);
    if (!m) {
      out += "&lt;";
      at = lt + 1;
      continue;
    }
    at = TAG.lastIndex;
    const closing = m[1] === "/";
    const tag = m[2].toLowerCase();
    if (DROP_WHOLE.has(tag)) {
      if (!closing) {
        const rest = html.slice(at).search(new RegExp(`</${tag}[\\s/>]`, "i"));
        if (rest < 0) break;
        const gt = html.indexOf(">", at + rest);
        at = gt < 0 ? html.length : gt + 1;
      }
      continue;
    }
    if (!TAGS.has(tag)) continue;
    if (closing) {
      const i = open.lastIndexOf(tag);
      if (i < 0) continue;
      while (open.length > i) out += `</${open.pop()}>`;
      continue;
    }
    const attrs = cleanAttrs(tag, m[3]);
    if (attrs === null) continue;
    out += `<${tag}${attrs}>`;
    if (!VOID.has(tag)) open.push(tag);
  }
  while (open.length) out += `</${open.pop()}>`;
  return out;
}
