// GitHub-flavoured extras for the Markdown preview: math, footnotes, alerts,
// heading anchors, highlighted code and Mermaid diagrams.
import * as monaco from "monaco-editor";
import { marked, type Tokens } from "marked";

const esc = (s: string) =>
  s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);

const at = (i: number | undefined) => (i === undefined || i < 0 ? undefined : i);

/** Prefix of every id the page sets, as on GitHub, so none can clash with the app's own. */
export const ID_PREFIX = "user-content-";

marked.use({
  extensions: [
    {
      name: "mathBlock",
      level: "block",
      start: (src) => at(src.match(/^\$\$/m)?.index),
      tokenizer(src) {
        const m = /^\$\$([\s\S]+?)\$\$[ \t]*(?:\n|$)/.exec(src);
        if (m) return { type: "mathBlock", raw: m[0], text: m[1].trim() };
      },
      renderer: (t) => `<div class="math math-display">${esc(t.text)}</div>\n`,
    },
    {
      name: "mathInline",
      level: "inline",
      start: (src) => at(src.indexOf("$")),
      tokenizer(src) {
        // $`…`$, or $…$ with no space just inside the dollars and no digit after.
        const m = /^\$`([^`]+)`\$/.exec(src) ?? /^\$(?![\s$])((?:\\.|[^\\$\n])+?)(?<!\s)\$(?!\d)/.exec(src);
        if (m) return { type: "mathInline", raw: m[0], text: m[1] };
      },
      renderer: (t) => `<span class="math">${esc(t.text)}</span>`,
    },
    {
      name: "footnoteDef",
      level: "block",
      start: (src) => at(src.match(/^\[\^/m)?.index),
      tokenizer(src) {
        const m = /^\[\^([^\]\s]+)\]:[ \t]?(.*(?:\n(?: {2,}|\t).*)*)(?:\n|$)/.exec(src);
        if (!m) return;
        const tokens = this.lexer.blockTokens(m[2].replace(/^(?: {2,4}|\t)/gm, ""), []);
        return { type: "footnoteDef", raw: m[0], id: m[1], tokens };
      },
      renderer(t) {
        return `<div class="fn-def" data-fn="${esc(t.id)}">${this.parser.parse(t.tokens ?? [])}</div>\n`;
      },
    },
    {
      name: "footnoteRef",
      level: "inline",
      start: (src) => at(src.indexOf("[^")),
      tokenizer(src) {
        const m = /^\[\^([^\]\s]+)\](?!:)/.exec(src);
        if (m) return { type: "footnoteRef", raw: m[0], id: m[1] };
      },
      renderer: (t) => `<sup class="fn-ref" data-fn="${esc(t.id)}">[^${esc(t.id)}]</sup>`,
    },
  ],
  renderer: {
    code({ text, lang }: Tokens.Code) {
      const l = (lang ?? "").trim().split(/\s/)[0].toLowerCase();
      if (l === "mermaid") return `<pre class="mermaid">${esc(text)}</pre>\n`;
      if (l === "math") return `<div class="math math-display">${esc(text)}</div>\n`;
      return false;
    },
  },
});

export { marked };

/** `rel` against folder `dir`, with `.` and `..` resolved. */
export function resolvePath(dir: string, rel: string): string {
  const out: string[] = [];
  for (const part of (rel.startsWith("/") ? rel : `${dir}/${rel}`).split("/")) {
    if (part === "..") out.pop();
    else if (part && part !== ".") out.push(part);
  }
  return "/" + out.join("/");
}

/** GitHub's anchor for a heading's text. */
export const slug = (text: string) =>
  text.trim().toLowerCase().replace(/[^\p{L}\p{M}\p{N}\s_-]/gu, "").replace(/\s/g, "-");

const ALERTS: Record<string, string> = {
  note: "Note",
  tip: "Tip",
  important: "Important",
  warning: "Warning",
  caution: "Caution",
};

let mermaidSeq = 0;

/** Draw each `<pre class="mermaid">` in place. Mermaid is large, so it loads on first use. */
export async function drawMermaidIn(blocks: Element[], dark: boolean) {
  if (!blocks.length) return;
  const { default: mermaid } = await import("mermaid");
  mermaid.initialize({ startOnLoad: false, securityLevel: "strict", theme: dark ? "dark" : "default" });
  for (const pre of blocks) {
    try {
      const { svg } = await mermaid.render(`yonder-mermaid-${mermaidSeq++}`, pre.textContent ?? "");
      // The class pages written for Claude style the drawn diagram with.
      const div = pre.ownerDocument.createElement("div");
      div.className = "mermaid-diagram";
      div.innerHTML = svg;
      pre.replaceWith(div);
    } catch {
      // A diagram with a syntax error stays as its source text.
    }
  }
}

function monacoLanguage(name: string): string | null {
  for (const l of monaco.languages.getLanguages()) {
    if (l.id === name || l.aliases?.some((a) => a.toLowerCase() === name) || l.extensions?.includes(`.${name}`)) {
      return l.id;
    }
  }
  return null;
}

/** The finishing passes over a rendered, sanitized preview. */
export async function enhance(root: HTMLElement) {
  const dark = matchMedia("(prefers-color-scheme: dark)").matches;

  const seen = new Map<string, number>();
  for (const h of root.querySelectorAll<HTMLElement>("h1,h2,h3,h4,h5,h6")) {
    const base = slug(h.textContent ?? "");
    const n = seen.get(base) ?? 0;
    seen.set(base, n + 1);
    h.id = ID_PREFIX + (n ? `${base}-${n}` : base);
  }

  for (const q of root.querySelectorAll("blockquote")) {
    const p = q.firstElementChild;
    const first = p?.tagName === "P" ? p.firstChild : null;
    const m = first?.nodeType === Node.TEXT_NODE ? /^\s*\[!(\w+)\][ \t]*(?:\n|$)/.exec(first.textContent!) : null;
    const kind = m?.[1].toLowerCase();
    if (!m || !kind || !(kind in ALERTS)) continue;
    first!.textContent = first!.textContent!.slice(m[0].length);
    if (!p!.textContent!.trim() && !p!.querySelector("img")) p!.remove();
    q.classList.add("markdown-alert", `markdown-alert-${kind}`);
    const title = document.createElement("p");
    title.className = "markdown-alert-title";
    title.textContent = ALERTS[kind];
    q.prepend(title);
  }

  // Footnotes: numbered by first reference, listed at the end.
  const defs = new Map<string, Element>();
  for (const d of root.querySelectorAll<HTMLElement>(".fn-def")) defs.set(d.dataset.fn!, d);
  const order: string[] = [];
  for (const r of root.querySelectorAll<HTMLElement>(".fn-ref")) {
    const id = r.dataset.fn!;
    if (!defs.has(id)) continue;
    if (!order.includes(id)) order.push(id);
    const a = document.createElement("a");
    a.href = `#fn-${id}`;
    if (!root.querySelector(`#${CSS.escape(`${ID_PREFIX}fnref-${id}`)}`)) a.id = `${ID_PREFIX}fnref-${id}`;
    a.textContent = String(order.indexOf(id) + 1);
    r.replaceChildren(a);
  }
  if (defs.size) {
    const section = document.createElement("section");
    section.className = "footnotes";
    const ol = section.appendChild(document.createElement("ol"));
    for (const id of [...order, ...[...defs.keys()].filter((k) => !order.includes(k))]) {
      const li = ol.appendChild(document.createElement("li"));
      li.id = `${ID_PREFIX}fn-${id}`;
      li.append(...defs.get(id)!.childNodes);
      if (order.includes(id)) {
        const back = document.createElement("a");
        back.href = `#fnref-${id}`;
        back.className = "fn-back";
        back.textContent = "↩";
        (li.lastElementChild?.tagName === "P" ? li.lastElementChild : li).append(" ", back);
      }
    }
    for (const d of defs.values()) d.remove();
    root.append(section);
  }

  for (const code of root.querySelectorAll<HTMLElement>("pre > code[class*='language-']")) {
    const lang = monacoLanguage(/language-(\S+)/.exec(code.className)![1].toLowerCase());
    if (!lang) continue;
    void monaco.editor.colorize(code.textContent ?? "", lang, {}).then((html) => {
      code.innerHTML = html;
    });
  }

  const math = [...root.querySelectorAll<HTMLElement>(".math")];
  if (math.length) {
    const [{ default: katex }] = await Promise.all([import("katex"), import("katex/dist/katex.min.css")]);
    for (const el of math) {
      katex.render(el.textContent ?? "", el, {
        displayMode: el.classList.contains("math-display"),
        throwOnError: false,
      });
    }
  }

  await drawMermaidIn([...root.querySelectorAll("pre.mermaid")], dark);
}
