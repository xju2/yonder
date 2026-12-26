// Editor tabs on top of Monaco. Every open file is a local Monaco model, so
// typing never touches the network; only saving does.

import * as monaco from "monaco-editor";
import EditorWorker from "monaco-editor/editor/editor.worker?worker";
import JsonWorker from "monaco-editor/language/json/json.worker?worker";
import CssWorker from "monaco-editor/language/css/css.worker?worker";
import HtmlWorker from "monaco-editor/language/html/html.worker?worker";
import TsWorker from "monaco-editor/language/typescript/ts.worker?worker";
import { parse as parseYaml } from "yaml";
import "./languages";
import "./latex";
// The code font, bundled: Zed's default is a variant of IBM Plex Mono.
import "@fontsource/ibm-plex-mono/400.css";
import "@fontsource/ibm-plex-mono/400-italic.css";
import "@fontsource/ibm-plex-mono/700.css";
import "@fontsource/ibm-plex-mono/700-italic.css";
import { merge3 } from "./merge";
import { drawMermaidIn, enhance, ID_PREFIX, marked, resolvePath } from "./markdown";
import { asError, gitDiff, readBytes, readFile, stat, writeFile } from "./api";
import type { DiffRequest } from "./git";
import { ask, tell } from "./modal";
import { createViewer, extension, IMAGE_TYPES, viewKindFor, type ViewKind, type Viewer } from "./viewer";

self.MonacoEnvironment = {
  getWorker(_id: string, label: string) {
    switch (label) {
      case "json":
        return new JsonWorker();
      case "css":
      case "scss":
      case "less":
        return new CssWorker();
      case "html":
      case "handlebars":
      case "razor":
        return new HtmlWorker();
      case "typescript":
      case "javascript":
        return new TsWorker();
      default:
        return new EditorWorker();
    }
  },
};

// Without the rest of the project the TypeScript service would flag every
// import as missing; keep syntax errors only.
for (const d of [monaco.typescript.typescriptDefaults, monaco.typescript.javascriptDefaults]) {
  d.setDiagnosticsOptions({ noSemanticValidation: true, noSyntaxValidation: false });
}

const dark = window.matchMedia("(prefers-color-scheme: dark)");
const applyTheme = () => monaco.editor.setTheme(dark.matches ? "vs-dark" : "vs");
dark.addEventListener("change", applyTheme);

/** A file-name glob where `*` is any run of characters. */
const globMatch = (glob: string, name: string) =>
  new RegExp(`^${glob.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*")}$`).test(name);

function languageFor(path: string): string {
  const name = path.split("/").pop()!.toLowerCase();
  for (const lang of monaco.languages.getLanguages()) {
    if (lang.filenames?.some((f) => f.toLowerCase() === name)) return lang.id;
  }
  for (const lang of monaco.languages.getLanguages()) {
    if (lang.filenamePatterns?.some((p) => globMatch(p.toLowerCase(), name))) return lang.id;
  }
  let best = "plaintext";
  let bestLen = 0;
  for (const lang of monaco.languages.getLanguages()) {
    for (const ext of lang.extensions ?? []) {
      if (name.endsWith(ext.toLowerCase()) && ext.length > bestLen) {
        best = lang.id;
        bestLen = ext.length;
      }
    }
  }
  return best;
}

/** Drop what could run or navigate from rendered Markdown (the CSP blocks most of it anyway). */
function sanitize(html: string): DocumentFragment {
  const doc = new DOMParser().parseFromString(html, "text/html");
  doc.querySelectorAll("script,style,link,meta,iframe,object,embed,form,base").forEach((n) => n.remove());
  doc.body.querySelectorAll("*").forEach((n) => {
    for (const a of [...n.attributes]) {
      if (/^on/i.test(a.name) || /^\s*javascript:/i.test(a.value)) n.removeAttribute(a.name);
      else if (a.name === "id" || a.name === "name") a.value = ID_PREFIX + a.value;
    }
  });
  const frag = document.createDocumentFragment();
  frag.append(...doc.body.childNodes);
  return frag;
}

/** A leading `---` YAML block, as a two-column table of its top-level keys. */
const FRONTMATTER = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/;

function yamlNode(v: unknown): Node {
  if (Array.isArray(v)) {
    const ul = document.createElement("ul");
    for (const item of v) {
      const li = ul.appendChild(document.createElement("li"));
      li.append(yamlNode(item));
    }
    return ul;
  }
  if (v && typeof v === "object") {
    const table = document.createElement("table");
    table.className = "md-frontmatter";
    for (const [k, val] of Object.entries(v)) {
      const row = table.insertRow();
      row.insertCell().textContent = k;
      row.insertCell().append(yamlNode(val));
    }
    return table;
  }
  return document.createTextNode(v === null ? "" : String(v));
}

/** The parsed frontmatter as nested tables and lists; the YAML as written if it does not parse. */
function frontmatterView(yaml: string): Node {
  try {
    const v = parseYaml(yaml);
    if (v && typeof v === "object" && !Array.isArray(v)) return yamlNode(v);
  } catch {
    // Fall through to the raw text.
  }
  const pre = document.createElement("pre");
  pre.textContent = yaml;
  return pre;
}

/**
 * `html` with each `<pre class="mermaid">` replaced by its drawing, or null if
 * there is none. Mermaid is large, so it loads on first use.
 */
async function drawMermaid(html: string): Promise<string | null> {
  const doc = new DOMParser().parseFromString(html, "text/html");
  const blocks = [...doc.querySelectorAll("pre.mermaid")];
  if (!blocks.length) return null;
  await drawMermaidIn(blocks, false);
  return "<!DOCTYPE html>\n" + doc.documentElement.outerHTML;
}

const isMarkdown = (path: string) => /\.(md|markdown|mdown|mkd)$/i.test(path);

export const baseName = (path: string) => path.split("/").pop() || path;

/** Where to put the cursor in a file that opens: 1-based, as Monaco counts. */
export interface Place {
  line: number;
  column: number;
  /** Characters to select from there. */
  length: number;
}

/** Tab menu actions; null where they do not apply. */
export interface TabActions {
  closeOthers: (() => void) | null;
  closeRight: (() => void) | null;
  duplicate: (() => void) | null;
}

/** Each model gets its own URI: two workspaces may open the same path. */
let modelSeq = 0;

interface Tab {
  path: string;
  /** null for files that cannot be shown as text. */
  model: monaco.editor.ITextModel | null;
  note: string;
  /** Hash of the remote content this tab is based on. */
  hash: string | null;
  /** The text that hash belongs to: the common ancestor when merging a remote change. */
  base: string | null;
  savedVersion: number;
  view: monaco.editor.ICodeEditorViewState | null;
  el: HTMLElement;
  /** Image, PDF or audio viewer, for files that are shown rather than edited. */
  viewer: Viewer | null;
  /** The remote file's size and mtime when last read or saved. */
  version: string | null;
  /** The pending load or reload; the next one waits for it. */
  loading: Promise<void> | null;
  /** A read-only comparison, for diff tabs. */
  diff: { original: monaco.editor.ITextModel; modified: monaco.editor.ITextModel } | null;
  /** Tab title when it is not the file name. */
  label: string | null;
  /** Rendered Markdown, shown instead of the text while set. */
  preview: HTMLElement | null;
}

const TEXT_OPTIONS: monaco.editor.IStandaloneEditorConstructionOptions = {
  automaticLayout: true,
  fontFamily: '"IBM Plex Mono", "SF Mono", Menlo, Monaco, "DejaVu Sans Mono", monospace',
  fontSize: 13,
  minimap: { enabled: false },
  scrollBeyondLastLine: false,
  renderWhitespace: "selection",
  // No suggestions while typing; Ctrl+Space (or a trigger character such as
  // the { of \cite) still asks for them.
  quickSuggestions: false,
  wordBasedSuggestions: "off",
  parameterHints: { enabled: false },
  wordWrap: storedWrap(),
};

function storedWrap(): "on" | "off" {
  try {
    return localStorage.getItem("yonder.wrap") === "on" ? "on" : "off";
  } catch {
    return "off";
  }
}

/** The status bar's cursor text: line and column, and how many characters are selected. */
function cursorText(editor: monaco.editor.IStandaloneCodeEditor) {
  const pos = editor.getPosition();
  const model = editor.getModel();
  if (!pos || !model) return "";
  const chars = editor.getSelections()?.reduce((n, s) => n + model.getValueInRange(s).length, 0) ?? 0;
  return `Ln ${pos.lineNumber}, Col ${pos.column}` + (chars ? ` (${chars} selected)` : "");
}

/** Word wrap for every editor, remembered across restarts. */
function toggleWrap() {
  TEXT_OPTIONS.wordWrap = TEXT_OPTIONS.wordWrap === "on" ? "off" : "on";
  for (const e of monaco.editor.getEditors()) e.updateOptions({ wordWrap: TEXT_OPTIONS.wordWrap });
  try {
    localStorage.setItem("yonder.wrap", TEXT_OPTIONS.wordWrap);
  } catch {}
}

/** Cmd+= / Cmd+- / Cmd+0 make the text of every editor larger, smaller or normal; remembered across restarts. */
function trackFontZoom() {
  try {
    monaco.editor.EditorZoom.setZoomLevel(Number(localStorage.getItem("yonder.zoom")) || 0);
  } catch {}
  document.addEventListener("keydown", (e) => {
    // Alt+Z: word wrap. Matched by code, since the key is "Ω" with Option held.
    if (e.altKey && !e.metaKey && !e.ctrlKey && !e.shiftKey && e.code === "KeyZ") {
      if (!(e.target as HTMLElement).closest?.(".monaco-editor")) return;
      e.preventDefault();
      toggleWrap();
      return;
    }
    if (!e.metaKey || e.altKey || !(e.target as HTMLElement).closest?.(".monaco-editor")) return;
    const step = { "=": 1, "+": 1, "-": -1, "0": 0 }[e.key];
    if (step === undefined) return;
    e.preventDefault();
    const level = step === 0 ? 0 : monaco.editor.EditorZoom.getZoomLevel() + step;
    monaco.editor.EditorZoom.setZoomLevel(level);
    try {
      localStorage.setItem("yonder.zoom", String(monaco.editor.EditorZoom.getZoomLevel()));
    } catch {}
  });
}

export class Editors {
  private tabs: Tab[] = [];
  private closed: string[] = [];
  private active: Tab | null = null;
  /** Tabs of the other workspaces, unsaved edits included, by workspace. */
  private kept = new Map<string, { tabs: Tab[]; active: Tab | null }>();
  /** Bumped by each switch; a file still loading for the old one is dropped. */
  private generation = 0;
  private editor: monaco.editor.IStandaloneCodeEditor;

  private diffEditor: monaco.editor.IStandaloneDiffEditor | null = null;
  /** A second editor beside the first, on one text tab's model. */
  private side: { editor: monaco.editor.IStandaloneCodeEditor; el: HTMLElement; tab: Tab } | null = null;

  constructor(
    private host: HTMLElement,
    private viewerHost: HTMLElement,
    private diffHost: HTMLElement,
    private tabsEl: HTMLElement,
    private placeholder: HTMLElement,
    private status: (msg: string) => void,
    private onActive: (path: string | null) => void,
    private position: (text: string) => void,
    private onSaved: () => void,
    private onTabMenu: (path: string, reload: (() => void) | null, split: (() => void) | null, more: TabActions) => void,
    /** A tab was double-clicked: show its file in the tree. */
    private onReveal: (path: string) => void,
    /** The Jupyter page for a notebook; it may take a while to start. */
    private notebookPage: (path: string) => Promise<string>,
  ) {
    this.editor = monaco.editor.create(host, { ...TEXT_OPTIONS, model: null });
    applyTheme();
    // Monaco measures characters once; measure again once the font is in.
    void document.fonts.load('13px "IBM Plex Mono"').then(() => monaco.editor.remeasureFonts());
    this.editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, () => void this.save());
    trackFontZoom();
    this.editor.onDidChangeCursorSelection(() => this.position(cursorText(this.editor)));
    this.show(null);
  }

  hasUnsaved(): boolean {
    const all = [this.tabs, ...[...this.kept.values()].map((k) => k.tabs)].flat();
    return all.some((t) => this.isDirty(t));
  }

  hasUnsavedHere(): boolean {
    return this.tabs.some((t) => this.isDirty(t));
  }

  /** Whether workspace `key`, put away by switchTo, has unsaved edits. */
  hasUnsavedIn(key: string): boolean {
    return !!this.kept.get(key)?.tabs.some((t) => this.isDirty(t));
  }

  /** Drop this workspace's tabs, unsaved edits included; the caller has asked. */
  closeAll() {
    this.generation++;
    this.unsplit();
    for (const t of this.tabs) {
      t.el.remove();
      if (!t.model?.isDisposed()) t.model?.dispose();
      t.viewer?.dispose();
      this.dropDiff(t);
    }
    this.tabs = [];
    this.show(null);
  }

  /**
   * Put away this workspace's tabs and bring back those of workspace `key`.
   * False if it had none put away: it was not open in this session.
   */
  switchTo(from: string | null, key: string): boolean {
    this.generation++;
    this.unsplit();
    if (this.active?.model) this.active.view = this.editor.saveViewState();
    if (from) this.kept.set(from, { tabs: this.tabs, active: this.active });
    for (const t of this.tabs) t.el.remove();
    const kept = this.kept.get(key);
    const next = kept ?? { tabs: [], active: null };
    this.kept.delete(key);
    this.tabs = next.tabs;
    for (const t of this.tabs) this.tabsEl.append(t.el);
    // Its view state is saved above; show() must not save it again.
    this.active = null;
    this.show(next.active);
    return !!kept;
  }

  /** The open files, for reopening them next time; diffs are left out. */
  openFiles(): { files: string[]; active: string | null } {
    const files = this.tabs.map((t) => t.path).filter((p) => !p.startsWith("diff:"));
    const active = this.active && files.includes(this.active.path) ? this.active.path : null;
    return { files, active };
  }

  /** Reopen files from an earlier session; ones that are gone are skipped. */
  async reopen(files: string[], active: string | null) {
    const gen = this.generation;
    for (const f of files) {
      if (gen !== this.generation) return;
      await this.openTab(f, true);
    }
    const tab = this.tabs.find((t) => t.path === active);
    if (tab && gen === this.generation) this.show(tab);
  }

  /** The selected text, if it is on one line: a search to start with. */
  selection(): string {
    const sel = this.editor.getSelection();
    if (!sel || sel.isEmpty() || sel.startLineNumber !== sel.endLineNumber) return "";
    return this.editor.getModel()?.getValueInRange(sel) ?? "";
  }

  /** Open `path` in a tab, or show its tab; `at` selects a place in it. */
  async open(path: string, at?: Place) {
    await this.openTab(path);
    const tab = this.active;
    if (!at || tab?.path !== path || !tab.model) return;
    const range = new monaco.Range(at.line, at.column, at.line, at.column + at.length);
    this.editor.setSelection(range);
    this.editor.revealRangeInCenter(range);
    this.editor.focus();
  }

  /** `quiet`: a file that cannot be opened is skipped without a word. */
  private async openTab(path: string, quiet = false) {
    const existing = this.tabs.find((t) => t.path === path);
    if (existing) return this.show(existing);
    const kind = viewKindFor(path);
    if (kind) return this.openViewer(path, kind, quiet);
    if (/\.ipynb$/i.test(path)) return this.openNotebook(path);
    this.status(`Opening ${baseName(path)}…`);
    const gen = this.generation;
    let file;
    try {
      file = await readFile(path);
    } catch (e) {
      const err = asError(e);
      this.status("");
      if (quiet) return;
      if (err.kind === "too_large") {
        await tell(`${baseName(path)} is too large to open in the editor.`, err.message);
      } else {
        await tell(`Could not open ${baseName(path)}.`, err.message);
      }
      return;
    }
    if (gen !== this.generation) return;
    // Another click may have opened it while we waited.
    const raced = this.tabs.find((t) => t.path === path);
    if (raced) return this.show(raced);

    const tab: Tab = {
      path,
      model: null,
      note: "",
      hash: file.hash,
      base: file.text,
      savedVersion: 0,
      view: null,
      el: document.createElement("div"),
      viewer: null,
      version: file.version,
      loading: null,
      diff: null,
      label: null,
      preview: null,
    };
    if (file.text === null) {
      tab.note = `${baseName(path)} is not a text file (${file.size.toLocaleString()} bytes).`;
    } else {
      const uri = monaco.Uri.from({ scheme: "yonder", authority: String(++modelSeq), path });
      tab.model = monaco.editor.createModel(file.text, languageFor(path), uri);
      // Make needs real tabs before recipe lines.
      if (tab.model.getLanguageId() === "makefile") tab.model.updateOptions({ insertSpaces: false });
      tab.savedVersion = tab.model.getAlternativeVersionId();
      tab.model.onDidChangeContent(() => this.paintTab(tab));
    }
    this.buildTab(tab);
    this.tabs.push(tab);
    this.status("");
    this.show(tab);
  }

  private async openViewer(path: string, kind: ViewKind, quiet: boolean) {
    const name = baseName(path);
    this.status(`Opening ${name}…`);
    const gen = this.generation;
    let version: string;
    let bytes: ArrayBuffer;
    try {
      version = (await stat(path)).version;
      bytes = await readBytes(path);
    } catch (e) {
      const err = asError(e);
      this.status("");
      const what = err.kind === "too_large" ? `${name} is too large to view.` : `Could not open ${name}.`;
      if (!quiet) await tell(what, err.message);
      return;
    }
    if (gen !== this.generation) return;
    const raced = this.tabs.find((t) => t.path === path);
    if (raced) return this.show(raced);

    const tab: Tab = {
      path,
      model: null,
      note: "",
      hash: null,
      base: null,
      savedVersion: 0,
      view: null,
      el: document.createElement("div"),
      viewer: null,
      version,
      loading: null,
      diff: null,
      label: null,
      preview: null,
    };
    const viewer = createViewer(
      kind,
      path,
      () => void this.refreshViewer(tab, true),
      (msg) => this.status(msg),
    );
    tab.viewer = viewer;
    // Reloads requested while the first load runs wait for it.
    let firstLoaded!: () => void;
    const first = new Promise<void>((resolve) => (firstLoaded = resolve));
    tab.loading = first;
    this.buildTab(tab);
    this.tabs.push(tab);
    // Show first: fitting a PDF to the window needs the window's size.
    this.show(tab);
    try {
      await viewer.load(bytes);
      this.status("");
      if (this.active === tab) this.position(viewer.info());
    } catch (e) {
      viewer.dispose();
      tab.viewer = null;
      tab.note = `Could not show ${name}: ${e instanceof Error ? e.message : String(e)}`;
      this.status("");
      if (this.active === tab) this.show(tab);
    } finally {
      if (tab.loading === first) tab.loading = null;
      firstLoaded();
    }
  }

  /** A notebook, in Jupyter on the remote. */
  private async openNotebook(path: string) {
    const name = baseName(path);
    const tab: Tab = {
      path,
      model: null,
      note: `Starting Jupyter for ${name}…`,
      hash: null,
      base: null,
      savedVersion: 0,
      view: null,
      el: document.createElement("div"),
      viewer: null,
      version: null,
      loading: null,
      diff: null,
      label: null,
      preview: null,
    };
    this.buildTab(tab);
    this.tabs.push(tab);
    this.show(tab);
    try {
      const url = await this.notebookPage(path);
      if (!this.tabs.includes(tab) && ![...this.kept.values()].some((k) => k.tabs.includes(tab))) return;
      const frame = document.createElement("iframe");
      frame.className = "notebook";
      // Its own origin, so it cannot reach the app; no top navigation.
      frame.sandbox.value =
        "allow-scripts allow-same-origin allow-forms allow-modals allow-popups allow-downloads";
      frame.allow = "clipboard-read; clipboard-write";
      frame.src = url;
      tab.preview = frame;
    } catch (e) {
      tab.note = `Could not open ${name} in Jupyter. ${e instanceof Error ? e.message : asError(e).message}`;
    }
    if (this.active === tab) this.show(tab);
  }

  /** Open a read-only comparison of one file. */
  async openDiff(req: DiffRequest) {
    const key = `diff:${req.rev ?? "work"}:${req.repo}/${req.path}`;
    const name = baseName(req.path);
    const existing = this.tabs.find((t) => t.path === key);
    // Uncommitted changes may have moved on since the tab was opened.
    if (existing && req.rev) return this.show(existing);
    this.status(`Comparing ${name}…`);
    const gen = this.generation;
    let d;
    try {
      d = await gitDiff(req.repo, req.path, req.oldPath, req.rev);
    } catch (e) {
      this.status("");
      await tell(`Could not compare ${name}.`, asError(e).message);
      return;
    }
    this.status("");
    if (gen !== this.generation) return;
    const lang = languageFor(req.path);
    const raced = this.tabs.find((t) => t.path === key);
    if (raced) {
      this.setDiff(raced, name, lang, d.original, d.modified);
      return this.show(raced);
    }
    const tab: Tab = {
      path: key,
      model: null,
      note: "",
      hash: null,
      base: null,
      savedVersion: 0,
      view: null,
      el: document.createElement("div"),
      viewer: null,
      version: null,
      loading: null,
      diff: null,
      label: req.rev ? `${name} @ ${req.short}` : `${name} (changes)`,
      preview: null,
    };
    this.setDiff(tab, name, lang, d.original, d.modified);
    this.buildTab(tab);
    tab.el.title = req.oldPath ? `${req.oldPath} → ${req.path}` : req.path;
    this.tabs.push(tab);
    this.show(tab);
  }

  /** Open a read-only comparison of two files; `b` is the right side. */
  async compare(a: string, b: string) {
    // The key's middle part is the left file, escaped to hold no colon.
    const key = `diff:${encodeURIComponent(a)}:${b}`;
    const name = `${baseName(a)} ↔ ${baseName(b)}`;
    this.status(`Comparing ${name}…`);
    const gen = this.generation;
    let fa, fb;
    try {
      [fa, fb] = await Promise.all([readFile(a), readFile(b)]);
    } catch (e) {
      this.status("");
      await tell(`Could not compare ${name}.`, asError(e).message);
      return;
    }
    this.status("");
    if (gen !== this.generation) return;
    this.diffTab(key, name, name, `${a} ↔ ${b}`, languageFor(b), fa.text, fb.text);
  }

  /**
   * Save the active text tab and say what to work on: its selected lines, or
   * null for the whole file. Null if there is no text tab or it did not save.
   */
  async snapshot(): Promise<{ path: string; text: string; lines: [number, number] | null } | null> {
    const tab = this.active;
    if (!tab?.model) return null;
    const sel = this.editor.getModel() === tab.model ? this.editor.getSelection() : null;
    let lines: [number, number] | null = null;
    if (sel && !sel.isEmpty()) {
      // A selection of whole lines ends at column 1 of the next one.
      const end = sel.endColumn === 1 && sel.endLineNumber > sel.startLineNumber ? sel.endLineNumber - 1 : sel.endLineNumber;
      lines = [sel.startLineNumber, end];
    }
    if (this.isDirty(tab)) await this.save(tab);
    if (this.isDirty(tab)) return null;
    return { path: tab.path, text: tab.model.getValue(), lines };
  }

  /** Reload `path` and show what changed since it read `before`. */
  async showChanges(path: string, before: string, who: string) {
    const name = baseName(path);
    const gen = this.generation;
    const open = this.tabs.find((t) => t.path === path);
    if (open) await this.refreshViewer(open);
    let after;
    try {
      after = await readFile(path);
    } catch (e) {
      await tell(`Could not read ${name}.`, asError(e).message);
      return;
    }
    if (gen !== this.generation) return;
    if (after.text === before) {
      this.status(`${who} made no changes to ${name}.`);
      return;
    }
    this.diffTab(`diff:${who}:${path}`, name, `${name} (${who})`, path, languageFor(path), before, after.text);
  }

  /** Files someone else (Claude) is rewriting: read-only until they finish. */
  private locked = new Set<string>();

  lock(path: string, on: boolean) {
    if (on) this.locked.add(path);
    else this.locked.delete(path);
    this.applyLocks();
  }

  private applyLocks() {
    const readOnlyMessage = { value: "Claude is editing this file; it unlocks when Claude finishes." };
    const active = this.active?.path;
    this.editor.updateOptions({ readOnly: !!active && this.locked.has(active), readOnlyMessage });
    this.side?.editor.updateOptions({ readOnly: this.locked.has(this.side.tab.path), readOnlyMessage });
  }

  /** Show a comparison in tab `key`, opening it if needed. */
  private diffTab(
    key: string,
    name: string,
    label: string,
    title: string,
    lang: string,
    original: string | null,
    modified: string | null,
  ) {
    const raced = this.tabs.find((t) => t.path === key);
    if (raced) {
      this.setDiff(raced, name, lang, original, modified);
      return this.show(raced);
    }
    const tab: Tab = {
      path: key,
      model: null,
      note: "",
      hash: null,
      base: null,
      savedVersion: 0,
      view: null,
      el: document.createElement("div"),
      viewer: null,
      version: null,
      loading: null,
      diff: null,
      label,
      preview: null,
    };
    this.setDiff(tab, name, lang, original, modified);
    this.buildTab(tab);
    tab.el.title = title;
    this.tabs.push(tab);
    this.show(tab);
  }

  /** Give a diff tab new contents; either side null means not text. */
  private setDiff(
    tab: Tab,
    name: string,
    lang: string,
    original: string | null,
    modified: string | null,
  ) {
    if (original === null || modified === null) {
      // Now binary: drop any text comparison shown before.
      this.dropDiff(tab);
      tab.note = `${name} is not a text file, so there is no line-by-line comparison.`;
    } else if (tab.diff) {
      tab.diff.original.setValue(original);
      tab.diff.modified.setValue(modified);
    } else {
      tab.note = "";
      tab.diff = {
        original: monaco.editor.createModel(original, lang),
        modified: monaco.editor.createModel(modified, lang),
      };
    }
  }

  private dropDiff(tab: Tab) {
    if (!tab.diff) return;
    // Detach before disposing, or the diff editor keeps dead models.
    if (this.diffEditor?.getModel()?.original === tab.diff.original) this.diffEditor.setModel(null);
    tab.diff.original.dispose();
    tab.diff.modified.dispose();
    tab.diff = null;
  }

  private getDiffEditor(): monaco.editor.IStandaloneDiffEditor {
    this.diffEditor ??= monaco.editor.createDiffEditor(this.diffHost, {
      automaticLayout: true,
      readOnly: true,
      originalEditable: false,
      fontFamily: '"IBM Plex Mono", "SF Mono", Menlo, Monaco, "DejaVu Sans Mono", monospace',
      fontSize: 13,
      minimap: { enabled: false },
      scrollBeyondLastLine: false,
      // Narrow windows show the change inline instead of side by side.
      useInlineViewWhenSpaceIsLimited: true,
    });
    return this.diffEditor;
  }

  /** Re-check the active file and reload it if it changed on the remote. */
  refreshActive() {
    if (this.active) void this.refreshViewer(this.active);
  }

  /**
   * Reload the tab if its file changed (a viewer always, with `force`).
   * One load per tab at a time, so an older file never replaces a newer one;
   * a check requested while another is queued joins it.
   */
  private refreshViewer(tab: Tab, force = false): Promise<void> {
    if (tab.loading && !force) return tab.loading;
    const next: Promise<void> = (tab.loading ?? Promise.resolve())
      .then(() => this.reloadIfChanged(tab, force))
      .finally(() => {
        if (tab.loading === next) tab.loading = null;
      });
    tab.loading = next;
    return next;
  }

  private async reloadIfChanged(tab: Tab, force: boolean) {
    if (tab.model) return this.reloadTextIfChanged(tab);
    const viewer = tab.viewer;
    if (!viewer) return;
    const name = baseName(tab.path);
    try {
      const s = await stat(tab.path);
      if (!force && s.version === tab.version) return;
      const bytes = await readBytes(tab.path);
      await viewer.load(bytes);
      tab.version = s.version;
      if (this.active === tab) this.position(viewer.info());
      this.status(`Reloaded ${name}`);
    } catch (e) {
      // The previous content stays on screen; the next check tries again.
      const err = e instanceof Error ? { kind: "other", message: e.message } : asError(e);
      if (err.kind === "not_found") this.status(`${name} no longer exists on the remote.`);
      else if (err.kind !== "disconnected") this.status(`Could not reload ${name}: ${err.message}`);
    }
  }

  /**
   * A text file a job or `git pull` rewrote: take the new text if there are
   * no unsaved edits, as an edit that Undo takes back. With unsaved edits it
   * is only reported; saving then asks what to do.
   */
  private async reloadTextIfChanged(tab: Tab) {
    const model = tab.model!;
    const name = baseName(tab.path);
    try {
      const s = await stat(tab.path);
      if (s.version === tab.version || model.isDisposed()) return;
      if (this.isDirty(tab)) {
        tab.version = s.version;
        this.status(`${name} changed on the remote. Saving will merge in its changes.`);
        return;
      }
      const file = await readFile(tab.path);
      // Typing while it was read wins; saving will ask.
      if (model.isDisposed() || this.isDirty(tab)) return;
      tab.version = file.version;
      if (file.hash === tab.hash || file.text === null) return;
      const view = this.active === tab ? this.editor.saveViewState() : null;
      model.pushEditOperations([], [{ range: model.getFullModelRange(), text: file.text }], () => null);
      if (view && this.active === tab) this.editor.restoreViewState(view);
      tab.hash = file.hash;
      tab.base = file.text;
      tab.savedVersion = model.getAlternativeVersionId();
      this.paintTab(tab);
      this.status(`Reloaded ${name}: it changed on the remote.`);
    } catch (e) {
      const err = asError(e);
      if (err.kind === "not_found") this.status(`${name} no longer exists on the remote.`);
    }
  }

  /** Save the active tab, resolving conflicts with the person. */
  async save(tab = this.active) {
    if (!tab?.model) return;
    const model = tab.model;
    // Format JSON first (an undoable edit); text with syntax errors is left as it is.
    if (/\.json$/i.test(tab.path) && this.editor.getModel() === model) {
      await this.editor.getAction("editor.action.formatDocument")?.run();
    }
    let text = model.getValue();
    let version = model.getAlternativeVersionId();
    const name = baseName(tab.path);
    let expected = tab.hash;
    let merged = false;
    for (;;) {
      try {
        const w = await writeFile(tab.path, text, expected);
        tab.hash = w.hash;
        tab.base = text;
        tab.version = w.version;
        tab.savedVersion = version;
        this.paintTab(tab);
        this.status(`Saved ${name}`);
        this.onSaved();
        return;
      } catch (e) {
        const err = asError(e);
        if (err.kind === "conflict" && !merged) {
          merged = true;
          const m = await this.mergeRemote(tab);
          if (m === "clean") {
            text = model.getValue();
            version = model.getAlternativeVersionId();
            expected = tab.hash;
            continue;
          }
          if (m === "conflicts") return;
        }
        if (err.kind === "conflict") {
          const choice = await ask(
            `${name} changed on the remote since you opened it.`,
            [
              { value: "cancel", label: "Cancel", primary: true },
              { value: "reload", label: "Discard my edits and reload" },
              { value: "overwrite", label: "Overwrite the remote file", danger: true },
            ],
          );
          if (choice === "overwrite") {
            expected = null;
            continue;
          }
          if (choice === "reload") await this.reload(tab);
          return;
        }
        if (err.kind === "disconnected") {
          this.status(`Not saved: not connected. Your edits are kept; reconnect to save.`);
          return;
        }
        await tell(`Could not save ${name}.`, err.message);
        return;
      }
    }
  }

  /**
   * Merge the remote file's changes into the unsaved edits, as git would, as
   * one edit Undo takes back. Overlapping changes get conflict markers to fix
   * by hand before saving again. "failed" means the person must choose.
   */
  private async mergeRemote(tab: Tab): Promise<"clean" | "conflicts" | "failed"> {
    const model = tab.model!;
    const name = baseName(tab.path);
    let file;
    try {
      file = await readFile(tab.path);
    } catch {
      return "failed";
    }
    if (tab.base === null || file.text === null || model.isDisposed()) return "failed";
    const m = merge3(tab.base, model.getValue(), file.text, "Yonder (your edits)", "remote");
    if (!m) return "failed";
    const view = this.active === tab ? this.editor.saveViewState() : null;
    model.pushEditOperations([], [{ range: model.getFullModelRange(), text: m.text }], () => null);
    model.pushStackElement();
    if (view && this.active === tab) this.editor.restoreViewState(view);
    // The merge now builds on the remote file.
    tab.hash = file.hash;
    tab.base = file.text;
    tab.version = file.version;
    this.paintTab(tab);
    if (m.conflicts === 0) return "clean";
    await tell(
      `${name} changed on the remote; ${m.conflicts} change${m.conflicts === 1 ? "" : "s"} overlap yours.`,
      "Both versions are in the file between <<<<<<< and >>>>>>> markers. Keep what you want, remove the markers, and save again. Undo takes the merge back.",
    );
    return "conflicts";
  }

  /** Replace the tab's content with what is on the remote now. */
  private async reload(tab: Tab) {
    try {
      const file = await readFile(tab.path);
      if (!tab.model || file.text === null) return;
      tab.model.setValue(file.text);
      tab.hash = file.hash;
      tab.base = file.text;
      tab.version = file.version;
      tab.savedVersion = tab.model.getAlternativeVersionId();
      this.paintTab(tab);
      this.status(`Reloaded ${baseName(tab.path)}`);
    } catch (e) {
      await tell(`Could not reload ${baseName(tab.path)}.`, asError(e).message);
    }
  }

  async close(tab: Tab) {
    // A duplicate keeps the file open, unsaved edits and all.
    const twin = tab.model !== null && this.tabs.some((t) => t !== tab && t.model === tab.model);
    if (this.isDirty(tab) && !twin) {
      const choice = await ask(`Save changes to ${baseName(tab.path)}?`, [
        { value: "save", label: "Save", primary: true },
        { value: "discard", label: "Don't save", danger: true },
        { value: "cancel", label: "Cancel" },
      ]);
      if (choice === "cancel") return;
      if (choice === "save") {
        await this.save(tab);
        if (this.isDirty(tab)) return;
      }
    }
    if (this.side?.tab === tab) this.unsplit();
    if (!tab.diff) this.closed.push(tab.path);
    const i = this.tabs.indexOf(tab);
    this.tabs.splice(i, 1);
    tab.el.remove();
    if (!twin) tab.model?.dispose();
    tab.viewer?.dispose();
    this.dropDiff(tab);
    if (this.active === tab) this.show(this.tabs[Math.min(i, this.tabs.length - 1)] ?? null);
    if (tab.el.classList.contains("dirty")) this.tabsEl.dispatchEvent(new Event("dirtychange"));
  }

  /** Switch the active Markdown or HTML tab between its text and a rendered view. */
  togglePreview() {
    const tab = this.active;
    if (!tab?.model) return;
    if (tab.preview) {
      tab.preview = null;
    } else if (/\.html?$/i.test(tab.path)) {
      const frame = document.createElement("iframe");
      frame.className = "md-preview html-preview";
      // Empty sandbox: no scripts, forms or navigating the app. Relative
      // assets (./style.css) are not fetched from the remote.
      frame.sandbox.value = "";
      const html = tab.model.getValue();
      frame.srcdoc = html;
      // The frame runs no scripts, so Yonder draws the page's diagrams.
      if (html.includes("mermaid")) {
        void drawMermaid(html).then((drawn) => {
          if (drawn && tab.preview === frame) frame.srcdoc = drawn;
        });
      }
      tab.preview = frame;
    } else if (isMarkdown(tab.path)) {
      const frame = document.createElement("div");
      frame.className = "md-preview";
      // Each top-level block carries its first source line, for double click.
      let source = tab.model.getValue();
      let line = 1;
      const fm = FRONTMATTER.exec(source);
      if (fm) {
        const block = document.createElement("div");
        block.style.display = "contents";
        block.dataset.line = "1";
        block.dataset.raw = fm[0];
        block.append(frontmatterView(fm[1]));
        frame.append(block);
        line += fm[0].split("\n").length - 1;
        source = source.slice(fm[0].length);
      }
      const tokens = marked.lexer(source);
      for (const t of tokens) {
        const block = document.createElement("div");
        block.style.display = "contents";
        block.dataset.line = String(line);
        block.dataset.raw = t.raw;
        line += t.raw.split("\n").length - 1;
        block.append(sanitize(marked.parser(Object.assign([t], { links: tokens.links }))));
        frame.append(block);
      }
      // The page cannot fetch remote files, so relative images come in as blobs.
      // shortcut: blob URLs are never revoked; revoke on preview close if memory matters.
      const dir = tab.path.slice(0, tab.path.lastIndexOf("/"));
      for (const img of frame.querySelectorAll("img")) {
        const src = img.getAttribute("src") ?? "";
        if (!src || /^([a-z][a-z0-9+.-]*:|\/\/|#)/i.test(src)) continue;
        const rel = decodeURIComponent(src.split(/[?#]/)[0]);
        const path = resolvePath(dir, rel);
        img.removeAttribute("src");
        void readBytes(path).then(
          (bytes) => {
            const type = IMAGE_TYPES[extension(path)] ?? "application/octet-stream";
            img.src = URL.createObjectURL(new Blob([bytes], { type }));
          },
          () => (img.title = `Could not read ${path}`),
        );
      }
      void enhance(frame);
      // Links must not navigate the app: #anchors scroll, relative paths open in a tab.
      frame.addEventListener("click", (e) => {
        const a = (e.target as Element).closest("a");
        if (!a) return;
        e.preventDefault();
        const href = a.getAttribute("href") ?? "";
        if (href.startsWith("#")) {
          const id = CSS.escape(ID_PREFIX + decodeURIComponent(href.slice(1)));
          frame.querySelector(`[id="${id}"], [name="${id}"]`)?.scrollIntoView();
        } else if (href && !/^([a-z][a-z0-9+.-]*:|\/\/)/i.test(href)) {
          const rel = decodeURIComponent(href.split(/[?#]/)[0]);
          if (rel) void this.open(resolvePath(dir, rel));
        }
      });
      frame.addEventListener("dblclick", (e) => {
        const block = (e.target as Element).closest<HTMLElement>("[data-line]");
        if (!block || !tab.model) return;
        const raw = block.dataset.raw ?? "";
        const word = String(getSelection() ?? "").trim();
        const at = word ? raw.indexOf(word) : -1;
        const before = raw.slice(0, Math.max(at, 0)).split("\n");
        const position = {
          lineNumber: Number(block.dataset.line) + before.length - 1,
          column: at < 0 ? 1 : before[before.length - 1].length + 1,
        };
        tab.preview = null;
        this.show(tab);
        this.editor.setPosition(position);
        this.editor.revealPositionInCenter(position);
        this.editor.focus();
      });
      tab.preview = frame;
    }
    this.show(tab);
  }

  /**
   * Show the active text file in a second editor beside the first, or close
   * that one. It shares the file's model, so edits, undo and saving are one.
   */
  /** View > Toggle Word Wrap. */
  toggleWrap = toggleWrap;

  toggleSplit() {
    if (this.side) return this.unsplit();
    const tab = this.active;
    if (!tab?.model) return;
    const el = document.createElement("div");
    el.id = "editor-side";
    this.host.after(el);
    const editor = monaco.editor.create(el, { ...TEXT_OPTIONS, model: tab.model });
    editor.restoreViewState(this.editor.saveViewState());
    editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, () => void this.save(tab));
    editor.onDidChangeCursorSelection(() => {
      if (editor.hasTextFocus()) this.position(cursorText(editor));
    });
    this.side = { editor, el, tab };
    this.applyLocks();
    editor.focus();
  }

  private unsplit() {
    this.side?.editor.dispose();
    this.side?.el.remove();
    this.side = null;
  }

  /** File > Close All Tabs: asks about unsaved edits file by file; Cancel keeps that tab and stops. */
  async closeAllTabs() {
    for (const tab of [...this.tabs]) {
      await this.close(tab);
      if (this.tabs.includes(tab)) return;
    }
  }

  /** File > Close Other Tabs: all but `keep`; Cancel on an unsaved file stops. */
  async closeOthers(keep = this.active) {
    for (const tab of [...this.tabs]) {
      if (tab === keep) continue;
      await this.close(tab);
      if (this.tabs.includes(tab)) return;
    }
  }

  /** Close the tabs right of `tab`; Cancel on an unsaved file stops. */
  async closeRight(tab: Tab) {
    for (const t of this.tabs.slice(this.tabs.indexOf(tab) + 1)) {
      await this.close(t);
      if (this.tabs.includes(t)) return;
    }
  }

  /**
   * A second tab on the same text file, beside it: one model, so edits and
   * saving are shared; the view and preview are its own.
   */
  duplicate(tab: Tab) {
    const dup: Tab = {
      ...tab,
      el: document.createElement("div"),
      view: this.active === tab ? this.editor.saveViewState() : tab.view,
      preview: null,
    };
    // The file's state lives on the first tab; both read and write it there.
    for (const k of ["model", "note", "hash", "base", "savedVersion", "version", "loading"] as const) {
      Object.defineProperty(dup, k, { get: () => tab[k], set: (v) => Object.assign(tab, { [k]: v }) });
    }
    this.buildTab(dup);
    tab.el.after(dup.el);
    this.tabs.splice(this.tabs.indexOf(tab) + 1, 0, dup);
    this.show(dup);
  }

  /** Close the tabs of `path` and of files under it, asking about unsaved edits; false if one stays open. */
  async closeUnder(path: string) {
    for (const tab of [...this.tabs]) {
      if (tab.path !== path && !tab.path.startsWith(path + "/")) continue;
      await this.close(tab);
      if (this.tabs.includes(tab)) return false;
    }
    return true;
  }

  /** View > Next Tab / Previous Tab, wrapping around. */
  stepTab(by: 1 | -1) {
    const i = this.active ? this.tabs.indexOf(this.active) : -1;
    if (i >= 0 && this.tabs.length > 1) this.show(this.tabs[(i + by + this.tabs.length) % this.tabs.length]);
  }

  /** File > Save All: every tab with unsaved edits, one after another (a conflict asks, as for one file). */
  async saveAll() {
    for (const tab of [...this.tabs]) if (this.isDirty(tab)) await this.save(tab);
  }

  /** File > Reopen Closed Tab: the most recently closed file, most recent first. */
  reopenClosed() {
    const path = this.closed.pop();
    if (path) void this.open(path);
  }

  closeActive() {
    if (this.active) void this.close(this.active);
  }

  private isDirty(t: Tab) {
    return t.model !== null && t.model.getAlternativeVersionId() !== t.savedVersion;
  }

  private buildTab(tab: Tab) {
    tab.el.className = "tab";
    tab.el.title = tab.path;
    const name = document.createElement("span");
    name.className = "name";
    name.textContent = tab.label ?? baseName(tab.path);
    const close = document.createElement("button");
    close.className = "close";
    close.title = "Close";
    close.textContent = "×";
    close.addEventListener("click", (e) => {
      e.stopPropagation();
      void this.close(tab);
    });
    tab.el.append(name, close);
    tab.el.addEventListener("click", () => this.show(tab));
    tab.el.addEventListener("dblclick", (e) => {
      if (e.target !== close) this.onReveal(tab.path.replace(/^diff:[^:]*:/, ""));
    });
    tab.el.addEventListener("auxclick", (e) => {
      if (e.button === 1) void this.close(tab);
    });
    tab.el.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      // Reload would throw away unsaved edits, so those tabs don't offer it.
      const frame = /\.ipynb$/i.test(tab.path) ? (tab.preview as HTMLIFrameElement | null) : null;
      const reload = tab.viewer
        ? () => void this.refreshViewer(tab, true)
        : frame
          ? () => (frame.src = frame.src)
        : tab.model && !this.isDirty(tab)
          ? () => void this.reload(tab)
          : null;
      // A diff tab's key is diff:<rev>:<file>.
      const split = tab.model
        ? () => {
            this.show(tab);
            if (this.side && this.side.tab !== tab) this.unsplit();
            this.toggleSplit();
          }
        : null;
      const i = this.tabs.indexOf(tab);
      this.onTabMenu(tab.path.replace(/^diff:[^:]*:/, ""), reload, split, {
        closeOthers: this.tabs.length > 1 ? () => void this.closeOthers(tab) : null,
        closeRight: i < this.tabs.length - 1 ? () => void this.closeRight(tab) : null,
        duplicate: tab.model && !tab.diff ? () => this.duplicate(tab) : null,
      });
    });
    this.tabsEl.append(tab.el);
  }

  private paintTab(tab: Tab) {
    // A duplicate shares its file's dirty state.
    for (const t of this.tabs) if (t !== tab && tab.model && t.model === tab.model) this.paintOne(t);
    this.paintOne(tab);
  }

  private paintOne(tab: Tab) {
    const dirty = this.isDirty(tab);
    // Tell the workspace bar only when it flips, not on every keystroke.
    const flipped = dirty !== tab.el.classList.contains("dirty");
    tab.el.classList.toggle("dirty", dirty);
    if (flipped) this.tabsEl.dispatchEvent(new Event("dirtychange"));
    tab.el.classList.toggle("active", tab === this.active);
  }

  private show(tab: Tab | null) {
    if (this.active?.model) this.active.view = this.editor.saveViewState();
    this.active = tab;
    this.tabs.forEach((t) => this.paintTab(t));
    const hasText = !!tab?.model;
    const viewer = tab?.viewer ?? null;
    const diff = tab?.diff ?? null;
    const preview = tab?.preview ?? null;
    this.host.style.visibility = hasText ? "visible" : "hidden";
    this.host.style.display = viewer || diff || preview ? "none" : "";
    this.diffHost.hidden = !diff;
    if (diff) {
      this.getDiffEditor().setModel(diff);
      this.position("");
    }
    this.viewerHost.hidden = !viewer && !preview;
    const shown = viewer?.el ?? preview;
    // Re-attaching a frame reloads it; leave one that is already showing.
    if (!shown) this.viewerHost.replaceChildren();
    else if (this.viewerHost.firstChild !== shown) this.viewerHost.replaceChildren(shown);
    this.placeholder.hidden = hasText || !!viewer || !!diff || !!preview;
    this.placeholder.textContent = tab ? tab.note : "Open a file from the tree.";
    this.editor.setModel(tab?.model ?? null);
    this.applyLocks();
    if (tab?.model) {
      if (tab.view) this.editor.restoreViewState(tab.view);
      if (!preview) this.editor.focus();
    }
    if (viewer) this.position(viewer.info());
    // A plot may have been regenerated, or a file rewritten, while another
    // tab was showing.
    if (viewer || tab?.model) void this.refreshViewer(tab!);
    tab?.el.scrollIntoView({ block: "nearest", inline: "nearest" });
    this.onActive(tab?.path ?? null);
  }
}
