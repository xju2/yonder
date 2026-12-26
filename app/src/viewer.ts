// Read-only viewers for images, PDFs and audio. Each viewer owns its DOM and can be
// re-loaded with new bytes when the file changes on the remote (a plot that a
// job regenerated), keeping the zoom and scroll position.

import { Menu } from "@tauri-apps/api/menu";
import type { PDFDocumentProxy, PDFPageProxy, PageViewport, RenderTask } from "pdfjs-dist";
import * as api from "./api";

export const IMAGE_TYPES: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  avif: "image/avif",
  bmp: "image/bmp",
  ico: "image/x-icon",
  svg: "image/svg+xml",
};

const AUDIO_TYPES: Record<string, string> = {
  mp3: "audio/mpeg",
  wav: "audio/wav",
  m4a: "audio/mp4",
};

export type ViewKind = "image" | "pdf" | "audio";

export const extension = (path: string) => path.split("/").pop()!.split(".").pop()!.toLowerCase();

export function viewKindFor(path: string): ViewKind | null {
  const ext = extension(path);
  if (ext === "pdf") return "pdf";
  if (ext in IMAGE_TYPES) return "image";
  if (ext in AUDIO_TYPES) return "audio";
  return null;
}

export interface Viewer {
  readonly el: HTMLElement;
  /** Show `bytes`, replacing what was shown before. */
  load(bytes: ArrayBuffer): Promise<void>;
  /** A short description for the status bar, e.g. "1200 × 800 px". */
  info(): string;
  dispose(): void;
}

export function createViewer(
  kind: ViewKind,
  path: string,
  onReload: () => void,
  status: (msg: string) => void,
): Viewer {
  if (kind === "audio") return new AudioViewer(path, onReload);
  return kind === "pdf" ? new PdfViewer(path, onReload) : new ImageViewer(path, onReload, status);
}

function button(label: string, title: string, onClick: () => void): HTMLButtonElement {
  const b = document.createElement("button");
  b.textContent = label;
  b.title = title;
  // The visible label may be a bare symbol (−, +, ↻); give it a spoken name.
  b.setAttribute("aria-label", title);
  b.addEventListener("click", onClick);
  return b;
}

function toolbar(info: HTMLElement, ...controls: HTMLElement[]): HTMLElement {
  const bar = document.createElement("div");
  bar.className = "viewer-toolbar";
  const spacer = document.createElement("span");
  spacer.className = "spacer";
  bar.append(info, spacer, ...controls);
  return bar;
}

// ---- images

/**
 * Whether an image file has its end marker. Browsers happily draw a
 * truncated PNG as a blank or partial picture, so decoding alone cannot tell
 * that a job is still writing it.
 */
export function looksComplete(bytes: Uint8Array, ext: string): boolean {
  const n = bytes.length;
  const tail = (k: number) => bytes.subarray(Math.max(0, n - k));
  switch (ext) {
    case "png": // the last chunk is IEND, followed by its 4-byte CRC
      return n >= 12 && String.fromCharCode(...tail(8).subarray(0, 4)) === "IEND";
    case "jpg":
    case "jpeg": {
      // End-of-image marker, sometimes followed by a few bytes of padding.
      const t = tail(16);
      for (let i = 0; i + 1 < t.length; i++) if (t[i] === 0xff && t[i + 1] === 0xd9) return true;
      return false;
    }
    case "gif": // trailer byte
      return n > 0 && bytes[n - 1] === 0x3b;
    default:
      return true;
  }
}

class ImageViewer implements Viewer {
  readonly el = document.createElement("div");
  private img = document.createElement("img");
  private url: string | null = null;
  private infoEl = document.createElement("span");
  private fitBtn: HTMLButtonElement;

  constructor(
    private path: string,
    onReload: () => void,
    private status: (msg: string) => void,
  ) {
    this.el.className = "viewer image-viewer fit";
    const stage = document.createElement("div");
    stage.className = "image-stage";
    stage.append(this.img);
    // Clicking the image toggles between fitting the window and actual size.
    this.img.addEventListener("click", () => this.toggleFit());
    // Our own menu instead of WebKit's: its Copy Image also puts HTML with a
    // blob: URL on the clipboard, which Google Slides fails to fetch.
    this.img.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      void Menu.new({
        items: [
          { text: "Copy Image", action: () => void this.copy() },
          { text: "Reload", action: onReload },
        ],
      }).then((m) => m.popup());
    });
    this.fitBtn = button("Actual size", "Toggle between fit to window and actual size", () =>
      this.toggleFit(),
    );
    this.el.append(
      toolbar(this.infoEl, this.fitBtn, button("↻", "Reload from the remote", onReload)),
      stage,
    );
  }

  private toggleFit() {
    const fit = this.el.classList.toggle("fit");
    this.fitBtn.textContent = fit ? "Actual size" : "Fit";
  }

  private size = "";

  async load(bytes: ArrayBuffer) {
    const ext = extension(this.path);
    if (!looksComplete(new Uint8Array(bytes), ext)) {
      throw new Error("the file looks incomplete; it may still be being written");
    }
    const type = IMAGE_TYPES[ext] ?? "application/octet-stream";
    const url = URL.createObjectURL(new Blob([bytes], { type }));
    // Decode off-screen first: a plot caught half-written must not replace
    // the last good picture.
    const probe = new Image();
    probe.src = url;
    try {
      await probe.decode();
    } catch {
      URL.revokeObjectURL(url);
      throw new Error("the image could not be decoded");
    }
    this.img.style.setProperty("--ar", String(probe.naturalWidth / probe.naturalHeight || 1));
    this.img.src = url;
    if (this.url) URL.revokeObjectURL(this.url);
    this.url = url;
    this.size = `${probe.naturalWidth} × ${probe.naturalHeight} px`;
    this.infoEl.textContent = this.size;
  }

  info() {
    return this.size;
  }

  /** Copy the picture as PNG (any format, SVG included, is redrawn as one). */
  private async copy() {
    try {
      const canvas = document.createElement("canvas");
      canvas.width = this.img.naturalWidth;
      canvas.height = this.img.naturalHeight;
      canvas.getContext("2d")!.drawImage(this.img, 0, 0);
      const blob = await new Promise<Blob | null>((r) => canvas.toBlob(r, "image/png"));
      if (!blob) throw new Error("the image could not be encoded");
      await api.copyPng(new Uint8Array(await blob.arrayBuffer()));
      this.status("Copied image");
    } catch (e) {
      this.status(`Could not copy: ${api.asError(e).message}`);
    }
  }

  dispose() {
    if (this.url) URL.revokeObjectURL(this.url);
  }
}

// ---- audio

// shortcut: the whole file is fetched before it plays, stream it if long recordings matter
class AudioViewer implements Viewer {
  readonly el = document.createElement("div");
  private audio = document.createElement("audio");
  private infoEl = document.createElement("span");
  private url: string | null = null;
  private length = "";

  constructor(
    private path: string,
    onReload: () => void,
  ) {
    this.el.className = "viewer";
    this.audio.controls = true;
    this.audio.setAttribute("aria-label", path.split("/").pop()!);
    const stage = document.createElement("div");
    stage.className = "audio-stage";
    stage.append(this.audio);
    this.el.append(toolbar(this.infoEl, button("↻", "Reload from the remote", onReload)), stage);
  }

  async load(bytes: ArrayBuffer) {
    const url = URL.createObjectURL(new Blob([bytes], { type: AUDIO_TYPES[extension(this.path)] }));
    // Check it off-screen first: a bad reload must not replace working audio.
    const probe = new Audio();
    probe.preload = "metadata";
    try {
      await new Promise<void>((resolve, reject) => {
        probe.onloadedmetadata = () => resolve();
        probe.onerror = () => reject(new Error("the audio could not be decoded"));
        probe.src = url;
      });
    } catch (e) {
      URL.revokeObjectURL(url);
      throw e;
    }
    // A reload keeps the place, and keeps playing.
    const { currentTime, paused } = this.audio;
    this.audio.src = url;
    if (currentTime) this.audio.currentTime = currentTime;
    if (!paused) void this.audio.play().catch(() => {});
    if (this.url) URL.revokeObjectURL(this.url);
    this.url = url;
    const s = Math.round(probe.duration);
    this.length = Number.isFinite(s) ? `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}` : "";
    this.infoEl.textContent = this.length;
  }

  info() {
    return this.length;
  }

  dispose() {
    this.audio.pause();
    if (this.url) URL.revokeObjectURL(this.url);
  }
}

// ---- PDF

type PdfJs = typeof import("pdfjs-dist");
let pdfjsPromise: Promise<PdfJs> | null = null;

/** Load pdf.js on first use; it is large and most sessions never need it. */
function loadPdfJs(): Promise<PdfJs> {
  pdfjsPromise ??= Promise.all([
    import("pdfjs-dist"),
    import("pdfjs-dist/build/pdf.worker.min.mjs?url"),
  ]).then(([pdfjs, worker]) => {
    pdfjs.GlobalWorkerOptions.workerSrc = worker.default;
    return pdfjs;
  });
  return pdfjsPromise;
}

/** Fonts, character maps and decoders pdf.js fetches on demand; see scripts/copy-pdfjs.mjs. */
const assets = (dir: string) => `${import.meta.env.BASE_URL}pdfjs/${dir}/`;

const ZOOMS = [0.5, 0.67, 0.8, 1, 1.25, 1.5, 2, 3, 4];
/** Zoom chosen per PDF path; a path missing from it fits the width. */
const PDF_ZOOM_KEY = "yonder.pdf-zoom";
const pdfZooms = (): Record<string, number> => JSON.parse(localStorage.getItem(PDF_ZOOM_KEY) ?? "{}");

class PdfViewer implements Viewer {
  readonly el = document.createElement("div");
  private pagesEl = document.createElement("div");
  private infoEl = document.createElement("span");
  private zoomEl = document.createElement("span");
  private doc: PDFDocumentProxy | null = null;
  /** null means "fit the page width to the window". */
  private zoom: number | null = null;
  private scale = 1;
  private pages: { el: HTMLElement; rendered: number; task: RenderTask | null }[] = [];
  private observer: IntersectionObserver;
  private resize: ResizeObserver;
  private generation = 0;
  /** Scroll position as a fraction of the content height, kept while the tab is hidden. */
  private pos = 0;
  /** Positions (as `pos`) left by following links, for Back and Forward. */
  private back: number[] = [];
  private forward: number[] = [];
  private backBtn = button("←", "Back (⌘[)", () => this.travel(this.back, this.forward));
  private fwdBtn = button("→", "Forward (⌘])", () => this.travel(this.forward, this.back));

  constructor(
    private path: string,
    onReload: () => void,
  ) {
    this.zoom = pdfZooms()[path] ?? null;
    this.el.className = "viewer pdf-viewer";
    this.pagesEl.className = "pdf-pages";
    this.zoomEl.className = "zoom";
    this.el.append(
      toolbar(
        this.infoEl,
        this.backBtn,
        this.fwdBtn,
        button("−", "Zoom out", () => this.step(-1)),
        this.zoomEl,
        button("+", "Zoom in", () => this.step(1)),
        button("Fit width", "Fit the page width to the window", () => this.setZoom(null)),
        button("↻", "Reload from the remote", onReload),
      ),
      this.pagesEl,
    );
    // Render pages only as they scroll into view; a thesis has hundreds.
    this.observer = new IntersectionObserver(
      (entries) => {
        for (const e of entries) {
          if (e.isIntersecting) void this.renderPage(Number((e.target as HTMLElement).dataset.page));
        }
      },
      { root: this.pagesEl, rootMargin: "100% 0px" },
    );
    // Detached (another tab showing) the element has no size and loses its scroll.
    this.pagesEl.addEventListener("scroll", () => {
      if (this.pagesEl.clientWidth > 0 && this.pagesEl.scrollHeight)
        this.pos = this.pagesEl.scrollTop / this.pagesEl.scrollHeight;
    });
    let lastWidth = 0;
    this.resize = new ResizeObserver(() => {
      const w = this.pagesEl.clientWidth;
      if (w === 0) return;
      if (this.zoom === null && w !== lastWidth) {
        lastWidth = w;
        void this.layout();
      } else this.restore();
    });
    this.resize.observe(this.pagesEl);
    this.updateNav();
    // Focusable so ⌘[ and ⌘] reach it after a click on a page.
    this.el.tabIndex = -1;
    this.el.addEventListener("keydown", (e) => {
      if (!e.metaKey || (e.key !== "[" && e.key !== "]")) return;
      e.preventDefault();
      if (e.key === "[") this.travel(this.back, this.forward);
      else this.travel(this.forward, this.back);
    });
    // The mouse's side buttons.
    this.el.addEventListener("mouseup", (e) => {
      if (e.button === 3) this.travel(this.back, this.forward);
      else if (e.button === 4) this.travel(this.forward, this.back);
    });
  }

  private updateNav() {
    this.backBtn.disabled = this.back.length === 0;
    this.fwdBtn.disabled = this.forward.length === 0;
  }

  /** Go to the last position of `from`, leaving the current one on `to`. */
  private travel(from: number[], to: number[]) {
    const pos = from.pop();
    if (pos === undefined) return;
    to.push(this.pos);
    this.pos = pos;
    this.restore();
    this.updateNav();
  }

  /** Follow an internal link: a named destination or an explicit one. */
  private async goTo(dest: unknown) {
    const doc = this.doc;
    if (!doc) return;
    const d = (typeof dest === "string" ? await doc.getDestination(dest) : dest) as any[] | null;
    if (!Array.isArray(d)) return;
    const index = typeof d[0] === "number" ? d[0] : await doc.getPageIndex(d[0]);
    const slot = this.pages[index];
    if (!slot || doc !== this.doc) return;
    // XYZ gives the top as d[3]; FitH and FitBH as d[2]. Other kinds show the page top.
    const kind = d[1]?.name;
    const top = kind === "XYZ" ? d[3] : kind === "FitH" || kind === "FitBH" ? d[2] : null;
    let y = 0;
    if (typeof top === "number") {
      const vp = (await doc.getPage(index + 1)).getViewport({ scale: this.scale });
      y = Math.max(0, vp.convertToViewportPoint(0, top)[1]);
    }
    this.back.push(this.pos);
    this.forward = [];
    this.updateNav();
    const offset = slot.el.getBoundingClientRect().top - this.pagesEl.getBoundingClientRect().top;
    this.pagesEl.scrollTop += offset + y;
  }

  /** Clickable boxes over the page's link annotations. */
  private async links(page: PDFPageProxy, viewport: PageViewport): Promise<HTMLElement[]> {
    const out: HTMLElement[] = [];
    for (const a of await page.getAnnotations({ intent: "display" })) {
      if (a.subtype !== "Link" || (!a.url && a.dest == null)) continue;
      const [x1, y1] = viewport.convertToViewportPoint(a.rect[0], a.rect[1]);
      const [x2, y2] = viewport.convertToViewportPoint(a.rect[2], a.rect[3]);
      const link = document.createElement("a");
      link.className = "pdf-link";
      link.style.left = `${Math.min(x1, x2)}px`;
      link.style.top = `${Math.min(y1, y2)}px`;
      link.style.width = `${Math.abs(x2 - x1)}px`;
      link.style.height = `${Math.abs(y2 - y1)}px`;
      link.href = a.url ?? "#";
      if (a.url) link.title = a.url;
      link.addEventListener("click", (e) => {
        e.preventDefault();
        if (a.url) void api.openUrl(a.url).catch(() => {});
        else void this.goTo(a.dest);
      });
      out.push(link);
    }
    return out;
  }

  private loads = 0;

  async load(bytes: ArrayBuffer) {
    const load = ++this.loads;
    const pdfjs = await loadPdfJs();
    const doc = await pdfjs.getDocument({
      data: new Uint8Array(bytes),
      cMapUrl: assets("cmaps"),
      cMapPacked: true,
      // Without it WebKit paints pages in software, and the window freezes on a complex plot.
      enableHWA: true,
      standardFontDataUrl: assets("standard_fonts"),
      wasmUrl: assets("wasm"),
      iccUrl: assets("iccs"),
    }).promise;
    // A newer load started while this one parsed; it wins.
    if (load !== this.loads) {
      void doc.loadingTask.destroy();
      return;
    }
    const old = this.doc;
    this.doc = doc;
    await this.layout();
    void old?.loadingTask.destroy();
    this.infoEl.textContent = this.info();
  }

  info() {
    const n = this.doc?.numPages ?? 0;
    return n ? `${n} page${n === 1 ? "" : "s"}` : "";
  }

  /** The next preset zoom above (dir > 0) or below the current scale. */
  private step(dir: number) {
    const eps = 0.005;
    const next =
      dir > 0
        ? ZOOMS.find((z) => z > this.scale + eps)
        : [...ZOOMS].reverse().find((z) => z < this.scale - eps);
    if (next !== undefined) this.setZoom(next);
  }

  private setZoom(zoom: number | null) {
    this.zoom = zoom;
    // shortcut: keyed by path alone, so the same path on two hosts shares a zoom.
    const zooms = pdfZooms();
    if (zoom === null) delete zooms[this.path];
    else zooms[this.path] = zoom;
    localStorage.setItem(PDF_ZOOM_KEY, JSON.stringify(zooms));
    void this.layout();
  }

  /** Size every page placeholder for the current zoom; render the visible ones. */
  private async layout() {
    const doc = this.doc;
    if (!doc) return;
    const generation = ++this.generation;
    const first = await doc.getPage(1);
    const base = first.getViewport({ scale: 1 });
    const avail = this.pagesEl.clientWidth - 32;
    this.scale = this.zoom ?? (avail > 0 ? avail / base.width : 1);
    this.zoomEl.textContent = `${Math.round(this.scale * 100)}%`;

    const sizes = [];
    for (let i = 1; i <= doc.numPages; i++) {
      const page = i === 1 ? first : await doc.getPage(i);
      sizes.push(page.getViewport({ scale: this.scale }));
    }
    if (generation !== this.generation || doc !== this.doc) return;

    this.observer.disconnect();
    for (const p of this.pages) p.task?.cancel();
    this.pages = sizes.map((vp, i) => {
      const el = document.createElement("div");
      el.className = "pdf-page";
      el.dataset.page = String(i + 1);
      el.style.width = `${Math.floor(vp.width)}px`;
      el.style.height = `${Math.floor(vp.height)}px`;
      return { el, rendered: 0, task: null };
    });
    this.pagesEl.replaceChildren(...this.pages.map((p) => p.el));
    // Keep the reading position across zooms, resizes and reloads.
    this.restore();
    for (const p of this.pages) this.observer.observe(p.el);
  }

  private restore() {
    this.pagesEl.scrollTop = this.pos * this.pagesEl.scrollHeight;
  }

  private async renderPage(n: number) {
    const slot = this.pages[n - 1];
    const doc = this.doc;
    if (!slot || !doc || slot.rendered === this.scale || slot.task) return;
    const scale = this.scale;
    const page = await doc.getPage(n);
    const viewport = page.getViewport({ scale });
    const dpr = window.devicePixelRatio || 1;
    const canvas = document.createElement("canvas");
    canvas.width = Math.floor(viewport.width * dpr);
    canvas.height = Math.floor(viewport.height * dpr);
    canvas.style.width = `${Math.floor(viewport.width)}px`;
    canvas.style.height = `${Math.floor(viewport.height)}px`;
    slot.task = page.render({
      canvas,
      viewport,
      transform: dpr === 1 ? undefined : [dpr, 0, 0, dpr, 0, 0],
    });
    try {
      await slot.task.promise;
      const links = await this.links(page, viewport).catch(() => []);
      slot.el.replaceChildren(canvas, ...links);
      slot.rendered = scale;
    } catch {
      // Cancelled by a newer zoom or reload.
    } finally {
      slot.task = null;
    }
  }

  dispose() {
    this.observer.disconnect();
    this.resize.disconnect();
    for (const p of this.pages) p.task?.cancel();
    void this.doc?.loadingTask.destroy();
  }
}
