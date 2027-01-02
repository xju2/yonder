// Terminal tabs in a panel below the editor. Each runs the remote login shell
// on a pseudo-terminal owned by the agent; xterm.js draws it. Output streams
// in as raw bytes, and keystrokes go out without waiting for an answer.

import { Channel } from "@tauri-apps/api/core";
import { FitAddon } from "@xterm/addon-fit";
import { Terminal, type ITheme } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import * as api from "./api";

const LIGHT: ITheme = {
  background: "#ffffff",
  foreground: "#1d1d1f",
  cursor: "#1d1d1f",
  cursorAccent: "#ffffff",
  selectionBackground: "#b4d5fe",
};
const DARK: ITheme = {
  background: "#1e1e1e",
  foreground: "#e4e4e6",
  cursor: "#e4e4e6",
  cursorAccent: "#1e1e1e",
  selectionBackground: "#264f78",
};
const dark = window.matchMedia("(prefers-color-scheme: dark)");

/** Acknowledge drawn output in batches of about this many bytes. */
const ACK_BATCH = 64 * 1024;

interface Term {
  term: Terminal;
  /** The connection its shell runs on. */
  conn: number;
  /** The workspace it belongs to; other workspaces' terminals are hidden. */
  ws: string;
  fit: FitAddon;
  /** null until the shell has started. */
  pty: number | null;
  alive: boolean;
  view: HTMLElement;
  tab: HTMLElement;
  /** Bytes drawn but not yet acknowledged to the remote. */
  unacked: number;
  ackTimer: number;
  /** The tab was closed; its xterm is disposed. */
  closed: boolean;
  /** Set by `run`: the name it is reused by. */
  name?: string;
  /** Called once when the shell ends or the tab closes. */
  onEnd?: () => void;
}

/** The text size of every terminal, changed with Cmd+= / Cmd+- / Cmd+0 and remembered. */
let termFontSize = (() => {
  try {
    return Number(localStorage.getItem("yonder.term-font")) || 13;
  } catch {
    return 13;
  }
})();

export class TerminalPanel {
  /** Every workspace's terminals. */
  private terms: Term[] = [];
  private active: Term | null = null;
  /** By connection and terminal id: each connection numbers its own. */
  private byPty = new Map<string, Term>();
  private ws = "";
  /** The terminal each other workspace had showing. */
  private lastActive = new Map<string, Term>();
  constructor(
    private panel: HTMLElement,
    private sash: HTMLElement,
    private tabsEl: HTMLElement,
    private body: HTMLElement,
    /** Where new shells start: the open folder. */
    private cwd: () => string | null,
    /** The connection new shells run on. */
    private conn: () => number | null,
    /** `yonder FILE` was run in a terminal. */
    private onOpen: (path: string) => void,
    /** A command run with `create` reported it is done with this file. */
    private onDone: (path: string) => void,
  ) {
    void api.onPtyExit((e) => this.exited(e.conn, e.pty, e.code));
    dark.addEventListener("change", () => {
      for (const t of this.terms) t.term.options.theme = dark.matches ? DARK : LIGHT;
    });
    new ResizeObserver(() => this.fitActive()).observe(this.body);
  }

  get visible() {
    return !this.panel.hidden;
  }

  toggle() {
    if (this.visible) this.hide();
    else this.show();
  }

  /** This workspace's terminals. */
  private mine() {
    return this.terms.filter((t) => t.ws === this.ws);
  }

  /** Show workspace `key`'s terminals; the others keep running, hidden. */
  switchTo(key: string) {
    if (this.active) this.lastActive.set(this.ws, this.active);
    this.ws = key;
    this.active = null;
    for (const t of this.terms) {
      t.tab.hidden = t.ws !== key;
      t.view.hidden = true;
    }
    const next = this.lastActive.get(key) ?? this.mine()[0];
    this.lastActive.delete(key);
    if (next && !next.closed) this.select(next, false);
    else this.hide();
  }

  show() {
    this.panel.hidden = false;
    this.sash.hidden = false;
    if (this.mine().length === 0) void this.create();
    else {
      this.fitActive();
      this.active?.term.focus();
    }
  }

  hide() {
    this.panel.hidden = true;
    this.sash.hidden = true;
  }

  /**
   * Run `cmd` in this workspace's terminal called `name`, starting it if
   * needed, so repeated jobs share one tab. `onEnd` runs if that shell goes away.
   */
  run(name: string, cmd: string, onEnd: () => void) {
    const t = this.mine().find((x) => x.name === name && x.alive && !x.closed);
    if (!t) return void this.create(null, { name, cmd, onEnd });
    t.onEnd = onEnd;
    this.panel.hidden = false;
    this.sash.hidden = false;
    this.select(t);
    api.ptyWrite(t.conn, t.pty!, cmd + "\r").catch(() => this.markDead(t));
  }

  /** A new shell, in `cwd` or else the open folder. */
  async create(cwd: string | null = null, job?: { name: string; cmd: string; onEnd: () => void }) {
    const conn = this.conn();
    if (conn === null) return;
    this.panel.hidden = false;
    this.sash.hidden = false;
    const term = new Terminal({
      fontFamily: '"IBM Plex Mono", "SF Mono", Menlo, Monaco, "DejaVu Sans Mono", monospace',
      fontSize: termFontSize,
      cursorBlink: true,
      scrollback: 10_000,
      // Option works as Meta, as most shells and editors expect.
      macOptionIsMeta: true,
      theme: dark.matches ? DARK : LIGHT,
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    // `yonder FILE` in the shell prints ESC ] 7777 ; open ; PATH BEL.
    term.parser.registerOscHandler(7777, (data) => {
      // Only from the workspace showing: a hidden one may be on another host.
      if (data.startsWith("open;/") && t.ws === this.ws) this.onOpen(data.slice("open;".length));
      if (data.startsWith("done;/") && t.ws === this.ws) this.onDone(data.slice("done;".length));
      return true;
    });
    // Let the show/hide shortcut through instead of sending it to the shell.
    term.attachCustomKeyEventHandler((e) => {
      // Cmd+K clears the scrollback, as in Terminal.app; the shell's screen is untouched.
      if (e.metaKey && e.key === "k") {
        if (e.type === "keydown") term.clear();
        return false;
      }
      // Cmd+= / Cmd+- / Cmd+0: text size, for every terminal.
      const step = e.metaKey && !e.altKey ? { "=": 1, "+": 1, "-": -1, "0": 0 }[e.key] : undefined;
      if (step !== undefined) {
        if (e.type === "keydown") this.zoom(step);
        return false;
      }
      return !(e.ctrlKey && e.key === "`");
    });

    const view = document.createElement("div");
    view.className = "term-view";
    this.body.append(view);
    const t: Term = {
      term,
      conn,
      ws: this.ws,
      fit,
      pty: null,
      alive: false,
      view,
      tab: this.buildTab(job?.name),
      unacked: 0,
      ackTimer: 0,
      closed: false,
      name: job?.name,
      onEnd: job?.onEnd,
    };
    this.terms.push(t);
    this.select(t);
    term.open(view);
    fit.fit();

    const output = new Channel<ArrayBuffer>();
    // Acknowledge output once xterm has drawn it: the remote pauses a
    // program that gets too far ahead, as a local terminal would.
    output.onmessage = (bytes) => {
      if (!t.closed) term.write(new Uint8Array(bytes), () => this.drawn(t, bytes.byteLength));
    };
    const cols = term.cols;
    const rows = term.rows;
    let opened: api.PtyOpened;
    try {
      opened = await api.ptyOpen(conn, cols, rows, cwd ?? this.cwd(), output);
    } catch (e) {
      if (t.closed) return;
      const msg = api.asError(e).message;
      term.write(`\x1b[31mCould not start a terminal: ${msg}\x1b[0m\r\n`);
      this.markDead(t);
      return;
    }
    t.pty = opened.pty;
    if (t.closed) {
      // Closed while the shell was starting: hang it up rather than leave
      // it running on the remote.
      if (!opened.exited) api.ptyClose(conn, opened.pty).catch(() => {});
      return;
    }
    if (opened.exited) {
      this.showExit(t, opened.code);
      return;
    }
    t.alive = true;
    this.byPty.set(`${conn}:${opened.pty}`, t);
    this.flushAck(t);
    term.onData((data) => {
      if (t.alive && t.pty !== null) api.ptyWrite(conn, t.pty, data).catch(() => this.markDead(t));
    });
    term.onResize(({ cols, rows }) => {
      if (t.alive && t.pty !== null) api.ptyResize(conn, t.pty, cols, rows).catch(() => {});
    });
    // The shell reads it once it starts; the terminal holds it until then.
    if (job) api.ptyWrite(conn, t.pty, job.cmd + "\r").catch(() => this.markDead(t));
    // The panel may have been resized while the shell started.
    if (term.cols !== cols || term.rows !== rows) {
      api.ptyResize(conn, t.pty!, term.cols, term.rows).catch(() => {});
    }
    if (this.active === t) term.focus();
  }

  /** Connection `conn` is gone: its running shells ended with it. */
  disconnected(conn: number) {
    for (const [key, t] of this.byPty) {
      if (t.conn !== conn) continue;
      t.term.write("\r\n\x1b[2m[connection lost; open a new terminal after reconnecting]\x1b[0m\r\n");
      this.markDead(t);
      this.byPty.delete(key);
    }
  }

  private buildTab(name?: string): HTMLElement {
    const tab = document.createElement("div");
    tab.className = "term-tab";
    const label = document.createElement("span");
    if (!name) {
      // Lowest number not taken by this workspace's open shells.
      const used = new Set(this.mine().map((t) => t.tab.firstChild?.textContent));
      let n = 1;
      while (used.has(`shell ${n}`)) n++;
      name = `shell ${n}`;
    }
    label.textContent = name;
    const close = document.createElement("button");
    close.className = "close";
    close.textContent = "×";
    close.title = "Close terminal";
    close.setAttribute("aria-label", "Close terminal");
    tab.append(label, close);
    tab.addEventListener("click", () => {
      const t = this.terms.find((x) => x.tab === tab);
      if (t) this.select(t);
    });
    close.addEventListener("click", (e) => {
      e.stopPropagation();
      const t = this.terms.find((x) => x.tab === tab);
      if (t) this.close(t);
    });
    this.tabsEl.append(tab);
    return tab;
  }

  /** Close the active terminal if it has the keyboard; false otherwise. */
  /** Hang up and close every terminal of the workspace showing. */
  closeAll() {
    for (const t of this.mine()) this.close(t);
  }

  closeFocused(): boolean {
    if (!this.active || !this.panel.contains(document.activeElement)) return false;
    this.close(this.active);
    return true;
  }

  /** Show the next (1) or previous (-1) terminal if one has the keyboard; false otherwise. */
  stepFocused(by: 1 | -1): boolean {
    if (!this.active || !this.panel.contains(document.activeElement)) return false;
    const mine = this.mine();
    this.select(mine[(mine.indexOf(this.active) + by + mine.length) % mine.length]);
    return true;
  }

  private select(t: Term, focus = true) {
    this.active = t;
    for (const x of this.terms) {
      x.view.hidden = x !== t;
      x.tab.classList.toggle("active", x === t);
    }
    this.fitActive();
    if (focus) t.term.focus();
  }

  private ended(t: Term) {
    const f = t.onEnd;
    t.onEnd = undefined;
    f?.();
  }

  private close(t: Term) {
    t.closed = true;
    this.ended(t);
    clearTimeout(t.ackTimer);
    if (t.alive && t.pty !== null) api.ptyClose(t.conn, t.pty).catch(() => {});
    if (t.pty !== null) this.byPty.delete(`${t.conn}:${t.pty}`);
    const mine = this.mine();
    const i = mine.indexOf(t);
    this.terms.splice(this.terms.indexOf(t), 1);
    mine.splice(i, 1);
    t.term.dispose();
    t.view.remove();
    t.tab.remove();
    const next = mine[Math.min(i, mine.length - 1)];
    if (next) this.select(next);
    else {
      this.active = null;
      this.hide();
    }
  }

  private exited(conn: number, pty: number, code: number | null) {
    const t = this.byPty.get(`${conn}:${pty}`);
    if (!t) return;
    this.byPty.delete(`${conn}:${pty}`);
    this.showExit(t, code);
  }

  private showExit(t: Term, code: number | null) {
    const how = code === null ? "" : ` with code ${code}`;
    t.term.write(`\r\n\x1b[2m[process exited${how}]\x1b[0m\r\n`);
    this.markDead(t);
  }

  private drawn(t: Term, n: number) {
    t.unacked += n;
    if (t.unacked >= ACK_BATCH) this.flushAck(t);
    else if (!t.ackTimer) t.ackTimer = window.setTimeout(() => this.flushAck(t), 50);
  }

  private flushAck(t: Term) {
    clearTimeout(t.ackTimer);
    t.ackTimer = 0;
    // Output that arrived before the id was known is acknowledged later.
    if (!t.alive || t.pty === null || t.unacked === 0) return;
    api.ptyAck(t.conn, t.pty, t.unacked).catch(() => {});
    t.unacked = 0;
  }

  private markDead(t: Term) {
    t.alive = false;
    this.ended(t);
    t.tab.classList.add("dead");
  }

  private zoom(step: number) {
    termFontSize = step === 0 ? 13 : Math.min(Math.max(termFontSize + step, 8), 40);
    for (const t of this.terms) t.term.options.fontSize = termFontSize;
    try {
      localStorage.setItem("yonder.term-font", String(termFontSize));
    } catch {}
    this.fitActive();
  }

  private fitActive() {
    const t = this.active;
    if (!t || !this.visible || t.view.clientHeight === 0) return;
    try {
      t.fit.fit();
    } catch {
      // Not laid out yet.
    }
  }
}
