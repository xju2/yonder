import { Menu } from "@tauri-apps/api/menu";
import { getCurrentWindow, LogicalSize } from "@tauri-apps/api/window";
import * as api from "./api";
import { baseName, Editors, type TabActions } from "./editor";
import { Finder, Picker } from "./finder";
import { GitPanel } from "./git";
import { Jupyter } from "./jupyter";
import { Languages } from "./lsp";
import { ask, askText, tell } from "./modal";
import { SearchPanel } from "./search";
import { TerminalPanel } from "./terminal";
import { FileTree, joinPath } from "./tree";

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

const connectView = $("connect-view");
const workspace = $("workspace");
const form = $<HTMLFormElement>("connect-form");
const hostInput = $<HTMLInputElement>("host");
const folderInput = $<HTMLInputElement>("folder");
const connectBtn = $<HTMLButtonElement>("connect-btn");
const connectLog = $("connect-log");
const connectError = $("connect-error");
const banner = $("banner");
const statusConn = $("status-conn");
const statusMsg = $("status-msg");

let conn: api.ConnInfo | null = null;
/** The open workspace as typed: what reconnecting connects to. */
let target = { host: "", folder: "" };
/** The open workspace as resolved: host and folder. */
let wsKey: string | null = null;
/** Workspaces opened in this window, in the order of the bar on the left (⌘1…⌘9). */
const opened: { key: string; host: string; folder: string }[] = [];
/** Live connections by host; the workspaces on a host share one. */
const hosts = new Map<string, api.ConnInfo>();

// ---- recent connections (a per-machine convenience; failures are harmless)

interface Recent {
  host: string;
  folder: string;
}
const RECENT_KEY = "yonder.recent";

function loadRecent(): Recent[] {
  try {
    return JSON.parse(localStorage.getItem(RECENT_KEY) ?? "[]");
  } catch {
    return [];
  }
}

function saveRecent(r: Recent) {
  const list = [r, ...loadRecent().filter((x) => x.host !== r.host || x.folder !== r.folder)];
  try {
    localStorage.setItem(RECENT_KEY, JSON.stringify(list.slice(0, 50)));
  } catch {
    /* storage unavailable */
  }
}

/** Offer this Mac and the hosts in ~/.ssh/config; typing any destination still works. */
async function paintHosts() {
  const hosts = await api.sshHosts().catch(() => ["local"]);
  $("host-list").replaceChildren(
    ...hosts.map((h) => {
      const o = document.createElement("option");
      o.value = h;
      if (h === "local") o.label = "Local folder on this Mac";
      return o;
    }),
  );
}

function paintRecent() {
  const box = $("recent");
  const all = loadRecent();
  const typed = hostInput.value.trim();
  const list = all.filter((r) => r.host.startsWith(typed)).slice(0, 5);
  box.replaceChildren(
    ...list.map((r) => {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "recent";
      b.textContent = `${r.host}:${r.folder || "~"}`;
      b.addEventListener("click", () => {
        hostInput.value = r.host;
        folderInput.value = r.folder;
        form.requestSubmit();
      });
      return b;
    }),
  );
  if (all.length === 0) hostInput.focus();
}
hostInput.addEventListener("input", paintRecent);

// ---- connection log and status

let statusTimer = 0;
const status = (msg: string) => {
  statusMsg.textContent = msg;
  clearTimeout(statusTimer);
  if (msg) statusTimer = window.setTimeout(() => (statusMsg.textContent = ""), 6000);
};

void api.onLog((e) => {
  const li = document.createElement("li");
  li.className = e.level;
  li.textContent = e.message;
  connectLog.append(li);
  li.scrollIntoView({ block: "nearest" });
  if (!connectView.hidden) return;
  if (e.level === "step") status(e.message);
});

// ssh's questions: passwords and one-time codes, or whether to trust a host.
void api.onAskpass(async ({ id, prompt }) => {
  const text = prompt.trim();
  let answer: string | null;
  if (/\(yes\/no/i.test(text)) {
    const choice = await ask(
      "Trust this host?",
      [
        { value: "no", label: "Cancel" },
        { value: "yes", label: "Trust and connect", primary: true },
      ],
      text,
    );
    answer = choice === "yes" ? "yes" : null;
  } else {
    answer = await askText(text || "Password:", true, target.host ? `ssh ${target.host}` : undefined);
  }
  await api.askpassAnswer(id, answer);
});

/** The connection dropped while another attempt ran; that attempt decides. */
let droppedWhileConnecting: string | null = null;

void api.onClosed((e) => {
  for (const [h, c] of hosts) if (c.generation === e.generation) hosts.delete(h);
  terminals.disconnected(e.generation);
  paintWsBar();
  if (!conn || e.generation !== conn.generation) return;
  if (connecting) droppedWhileConnecting = e.reason;
  else connectionLost(e.reason);
});

function connectionLost(reason: string) {
  statusConn.classList.add("down");
  scheduleReconnect(reason);
}

// ---- reconnecting on its own

/** Seconds between attempts; the last repeats. */
const RETRY_DELAYS = [1, 2, 5, 10, 20, 30];
const retry = { attempt: 0, timer: 0, tick: 0 };

/** One connection attempt at a time: a second would share its password
 * prompts, and whichever finished last would win. */
let connecting = false;

function stopRetrying() {
  clearTimeout(retry.timer);
  clearInterval(retry.tick);
  retry.timer = retry.tick = 0;
}

function showBanner(text: string, button: string | null) {
  banner.replaceChildren();
  const span = document.createElement("span");
  span.textContent = text;
  banner.append(span);
  if (button) {
    const btn = document.createElement("button");
    btn.textContent = button;
    btn.addEventListener("click", () => void reconnectNow());
    banner.append(btn);
  }
  banner.hidden = false;
}

function scheduleReconnect(reason: string) {
  stopRetrying();
  const host = conn?.host ?? target.host;
  reason = reason.replace(/[.\s]+$/, "");
  let left = RETRY_DELAYS[Math.min(retry.attempt, RETRY_DELAYS.length - 1)];
  const paint = () =>
    showBanner(
      `Disconnected from ${host}: ${reason}. Reconnecting in ${left} s… Your open files and edits are kept.`,
      "Reconnect now",
    );
  paint();
  retry.tick = window.setInterval(() => {
    left = Math.max(0, left - 1);
    paint();
  }, 1000);
  retry.timer = window.setTimeout(() => void reconnectNow(), left * 1000);
}

/** Failures that retrying cannot fix: the person has to act. */
function needsPerson(e: api.CmdError) {
  return /permission denied|host key|authentication/i.test(`${e.message} ${e.hint ?? ""}`);
}

async function reconnectNow() {
  if (connecting) return;
  stopRetrying();
  connecting = true;
  showBanner(`Reconnecting to ${target.host}…`, null);
  try {
    const oldRoot = conn?.root;
    const info = await api.connect(target.host, target.folder || "~");
    hosts.set(info.host, info);
    retry.attempt = 0;
    await startSession(info);
    // The folder may resolve differently now (a moved symlink, say).
    if (info.root === oldRoot) await tree.refresh();
    else await tree.setRoot(info.root);
    wsKey = `${info.host}:${info.root}`;
    void git.refreshChanges();
    status(`Reconnected to ${info.host}`);
  } catch (err) {
    const ce = api.asError(err);
    if (needsPerson(ce)) {
      showBanner(`Could not reconnect: ${ce.message}`, "Try again");
    } else {
      retry.attempt++;
      scheduleReconnect(ce.message);
    }
  } finally {
    connecting = false;
    droppedWhileConnecting = null;
  }
}

// Back online after sleep or a network change: try at once.
window.addEventListener("online", () => {
  if (conn && statusConn.classList.contains("down")) void reconnectNow();
});

// ---- views

async function copyPath(path: string | null, relative: boolean) {
  if (!path || !conn) return;
  const root = conn.root.replace(/\/$/, "");
  let text = path;
  if (relative && path === root) text = ".";
  else if (relative && path.startsWith(root + "/")) text = path.slice(root.length + 1);
  try {
    await api.copyText(text);
    status(`Copied ${text}`);
  } catch (e) {
    status(`Could not copy: ${api.asError(e).message}`);
  }
}

let compareBase: string | null = null;
/** What the right-click menu's items do; they come back as "ctx-*" menu events. */
let ctxActions: Record<string, () => void> = {};

/** Create an empty file named by the user in `path` (a folder) or beside it (a file), then open it. */
async function newFile(path: string) {
  const dir = await api.listDir(path).then(() => path, () => path.replace(/\/[^/]*$/, "") || "/");
  const name = (await askText("New file name", false, dir))?.trim();
  if (!name) return;
  const target = joinPath(dir, name);
  try {
    if (await api.stat(target).then(() => true, () => false)) throw new Error(`${name} already exists.`);
    await api.writeFile(target, "", null);
    refreshTree();
    await editors.open(target);
  } catch (e) {
    status(`Could not create ${name}: ${api.asError(e).message}`);
  }
}

/** Create a folder named by the user in `path` (a folder) or beside it (a file). */
async function newFolder(path: string) {
  const dir = await api.listDir(path).then(() => path, () => path.replace(/\/[^/]*$/, "") || "/");
  const name = (await askText("New folder name", false, dir))?.trim();
  if (!name) return;
  try {
    await api.makeDir(joinPath(dir, name));
    refreshTree();
  } catch (e) {
    status(`Could not create ${name}: ${api.asError(e).message}`);
  }
}

/** Open a terminal in `path` (a folder) or in the folder of a file. */
async function terminalHere(path: string) {
  const dir = await api.listDir(path).then(() => path, () => path.replace(/\/[^/]*$/, "") || "/");
  void terminals.create(dir);
}

/** Copy a file under a name the user gives (default: "name copy.ext" beside it), then open the copy. */
async function duplicate(path: string) {
  const base = baseName(path);
  const dot = base.lastIndexOf(".");
  const suggested = dot > 0 ? `${base.slice(0, dot)} copy${base.slice(dot)}` : `${base} copy`;
  const name = (await askText("Duplicate as", false, path))?.trim();
  if (name === undefined || name === null) return;
  const to = joinPath(path.replace(/\/[^/]*$/, "") || "/", name || suggested);
  try {
    await api.copyFile(path, to);
    refreshTree();
    await editors.open(to);
  } catch (e) {
    status(`Could not duplicate ${base}: ${api.asError(e).message}`);
  }
}

/** Delete a file or folder for good (the remote has no trash), after asking. */
async function deletePath(path: string) {
  const choice = await ask(`Delete ${baseName(path)}?`, [
    { value: "cancel", label: "Cancel", primary: true },
    { value: "delete", label: "Delete", danger: true },
  ], `${path} will be removed from the remote, with everything in it. This cannot be undone.`);
  if (choice !== "delete" || !(await editors.closeUnder(path))) return;
  try {
    await api.remove(path);
    refreshTree();
  } catch (e) {
    status(`Could not delete ${baseName(path)}: ${api.asError(e).message}`);
  }
}

/** Rename a file or folder in place. Its open tabs are closed first, so none is left saving to the old name. */
async function renamePath(path: string) {
  const name = (await askText("Rename to", false, path))?.trim();
  if (!name || name === baseName(path)) return;
  const to = name.startsWith("/") ? name : joinPath(path.replace(/\/[^/]*$/, "") || "/", name);
  if (!(await editors.closeUnder(path))) return;
  try {
    await api.rename(path, to);
    refreshTree();
  } catch (e) {
    status(`Could not rename ${baseName(path)}: ${api.asError(e).message}`);
  }
}

const pathMenu = (
  path: string,
  reload: (() => void) | null = null,
  split: (() => void) | null = null,
  tab: TabActions | null = null,
) => {
  const items: [string, string, (() => void) | null, boolean?][] = [
    ["ctx-close-others", "Close Other Tabs", tab?.closeOthers ?? null],
    ["ctx-close-right", "Close Tabs to the Right", tab?.closeRight ?? null],
    ["ctx-duplicate-tab", "Duplicate Tab", tab?.duplicate ?? null],
    [
      "ctx-select",
      "Select for Comparison",
      () => {
        compareBase = path;
        status(`Selected ${baseName(path)} for comparison.`);
      },
    ],
    [
      "ctx-compare",
      compareBase ? `Compare with Selected (${baseName(compareBase)})` : "Compare with Selected",
      () => compareBase && void editors.compare(compareBase, path),
      !!compareBase && compareBase !== path,
    ],
    ["ctx-reload", "Reload", reload],
    ["ctx-split", "Split view", split],
    ["ctx-jupyter", "Show Jupyter Log", /\.ipynb$/i.test(path) && conn ? showJupyterLog : null],
    ["ctx-new-file", "New File…", conn ? () => void newFile(path) : null],
    ["ctx-terminal", "Open in Terminal", conn ? () => void terminalHere(path) : null],
    ["ctx-new-folder", "New Folder…", conn ? () => void newFolder(path) : null],
    ["ctx-duplicate", "Duplicate…", conn && path !== conn.root ? () => void duplicate(path) : null],
    ["ctx-rename", "Rename…", conn && path !== conn.root ? () => void renamePath(path) : null],
    ["ctx-delete", "Delete…", conn && path !== conn.root ? () => void deletePath(path) : null],
    ["ctx-copy", "Copy Path", () => void copyPath(path, false)],
    ["ctx-copy-rel", "Copy Relative Path", () => void copyPath(path, true)],
  ];
  popupMenu(items);
};

/** A right-click menu; items without an action are left out, `enabled: false` greys one out. */
function popupMenu(items: [string, string, (() => void) | null, boolean?][]) {
  ctxActions = Object.fromEntries(items.flatMap(([id, , f]) => (f ? [[id, f]] : [])));
  void Menu.new({
    items: items
      .filter(([, , f]) => f)
      .map(([id, text, , enabled]) => ({ id, text, enabled: enabled ?? true })),
  }).then((m) => m.popup());
}

function showJupyterLog() {
  const log = conn && jupyter.log(conn.host, conn.root);
  const lines = (log ?? "").trim().split("\n").slice(-60).join("\n");
  void tell("Jupyter log", lines || "Jupyter has not been started in this workspace.");
}

const refreshTree = () => {
  void tree.refresh();
  void git.refreshChanges();
};
const tree = new FileTree($("tree"), (path) => void editors.open(path), (path) =>
  pathMenu(path, refreshTree),
);

/** Show `path` in the file tree: double-clicking a tab does this. */
async function reveal(path: string) {
  workspace.classList.remove("sidebar-hidden");
  await showSideView("files");
  if (!(await tree.reveal(path))) status(`${baseName(path)} is not in the folder's tree.`);
}

const editors = new Editors(
  $("editor"),
  $("viewer"),
  $("diff"),
  $("tabs"),
  $("placeholder"),
  (msg) => status(msg),
  (path) => {
    tree.setActive(path);
    // Runs whenever a tab opens, closes or comes to the front.
    saveTabs();
  },
  (pos) => ($("status-pos").textContent = pos),
  () => void git.refreshChanges(),
  pathMenu,
  (path) => void reveal(path),
  (path) => jupyter.page(conn!.host, conn!.root, path),
);
const jupyter = new Jupyter((host) => hosts.get(host)?.generation ?? null);
new Languages(
  () => (conn ? { host: conn.host, root: conn.root } : null),
  (host) => hosts.get(host)?.generation ?? null,
  (path, at) => void editors.open(path, at),
  (msg) => status(msg),
);
const picker = new Picker();
const finder = new Finder(
  picker,
  () => (conn && !workspace.hidden ? conn.root : null),
  (path, line) => void editors.open(path, line ? { line, column: 1, length: 0 } : undefined),
);
const search = new SearchPanel(
  $("search-view"),
  () => conn?.root ?? null,
  (path, at) => void editors.open(path, at),
);

const toggleSidebar = () => workspace.classList.toggle("sidebar-hidden");
$("toggle-sidebar").addEventListener("click", toggleSidebar);

/** Next or previous tab: of the terminals if one has the keyboard, else of the editor. */
const stepTab = (by: 1 | -1) => {
  if (!terminals.stepFocused(by)) editors.stepTab(by);
};

// Menu items, so their shortcuts work wherever the keyboard is.
void api.onMenu((id) => {
  if (id.startsWith("ctx-")) return ctxActions[id]?.();
  if (document.querySelector("dialog[open]")) return;
  if (id === "install-cli") return void installCli();
  if (!conn) return;
  if (id === "new-workspace") return showConnect();
  if (id === "close-workspace") return void closeWorkspace();
  if (workspace.hidden) return;
  if (id === "go-to-file") finder.open();
  else if (id === "switch-workspace") pickWorkspace();
  else if (id === "find-in-folder") {
    workspace.classList.remove("sidebar-hidden");
    void showSideView("search");
    search.focus(editors.selection());
  }
  else if (id === "toggle-sidebar") toggleSidebar();
  else if (id === "markdown-preview") editors.togglePreview();
  else if (id === "polish") void polish();
  else if (id === "split-editor") editors.toggleSplit();
  else if (id === "reveal-in-tree") {
    const path = tree.chosen();
    if (path) void reveal(path);
  } else if (id === "close-all-tabs") void editors.closeAllTabs();
  else if (id === "close-other-tabs") void editors.closeOthers();
  else if (id === "go-to-tab") {
    const files = editors.openFiles().files;
    if (conn && files.length) void picker.open("Go to open tab", files, (f) => void editors.open(f));
  } else if (id === "next-tab") stepTab(1);
  else if (id === "prev-tab") stepTab(-1);
  else if (id === "auto-save") toggleAutoSave();
  else if (id === "save-all") void editors.saveAll();
  else if (id === "reopen-tab") editors.reopenClosed();
  else if (id === "toggle-wrap") editors.toggleWrap();
  else if (id === "copy-path") void copyPath(tree.chosen(), false);
  else if (id === "copy-relative-path") void copyPath(tree.chosen(), true);
  // Cmd+W closes the terminal that has the keyboard, else the editor tab.
  else if (id === "close-tab" && !terminals.closeFocused()) editors.closeActive();
});
// The menu shows ⇧⌘[ / ⇧⌘]; ⌥⌘← / ⌥⌘→ still switch tabs too.
document.addEventListener(
  "keydown",
  (e) => {
    if (!e.metaKey || !e.altKey || e.shiftKey || e.ctrlKey || workspace.hidden) return;
    const step = ({ ArrowRight: 1, ArrowLeft: -1 } as const)[e.key as "ArrowRight"];
    if (!step || !conn || document.querySelector("dialog[open]")) return;
    e.preventDefault();
    e.stopPropagation();
    stepTab(step);
  },
  true,
);
const terminals = new TerminalPanel(
  $("terminal-panel"),
  $("panel-sash"),
  $("term-tabs"),
  $("term-body"),
  () => conn?.root ?? null,
  () => conn?.generation ?? null,
  (path) => conn && void showFile(conn.host, path),
  (path) => {
    const before = polishing.get(path);
    polishing.delete(path);
    editors.lock(path, false);
    if (before !== undefined) void editors.showChanges(path, before, "Claude");
  },
);

// ---- Polish with Claude: a preset prompt run by Claude Code in a terminal on the remote

const POLISH = [
  { label: "Fix grammar", ask: "Fix grammar, spelling and punctuation, and smooth awkward phrasing" },
  { label: "More concise", ask: "Make it more concise: cut redundant words and sentences" },
  { label: "Clearer", ask: "Improve its clarity and the flow between sentences" },
  { label: "Academic tone", ask: "Make the tone fit a scientific paper: precise and formal, without hype" },
];
/** The text of each file Claude is working on, from before it started. */
const polishing = new Map<string, string>();

/** Quote for a POSIX shell. */
// shortcut: assumes bash/zsh on the remote; fish quotes differently.
const sq = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;

/** The Claude terminal closed or lost its connection before finishing. */
function abandonPolish() {
  for (const path of polishing.keys()) editors.lock(path, false);
  if (polishing.size) status("Claude stopped before finishing; the file is editable again.");
  polishing.clear();
}

async function polish() {
  const busy = [...polishing.keys()][0];
  if (busy) return status(`Claude is still working on ${baseName(busy)}.`);
  const snap = await editors.snapshot();
  if (!snap) return;
  const [a, b] = snap.lines ?? [0, 0];
  const what = snap.lines ? (a === b ? `line ${a}` : `lines ${a}-${b}`) : "the whole file";
  const choice = await ask(`Polish ${what} of ${baseName(snap.path)} with Claude`, [
    ...POLISH.map((p, i) => ({ value: String(i), label: p.label })),
    { value: "cancel", label: "Cancel" },
  ]);
  const preset = POLISH[Number(choice)];
  if (!preset) return;
  const scope = snap.lines ? ` Change only ${what}; leave the rest of the file as it is.` : "";
  const prompt =
    `In ${snap.path}: ${preset.ask}.${scope} Keep the meaning, and keep LaTeX commands, ` +
    `math, citations, references and labels unchanged. Edit the file directly; do not ask questions.`;
  // Claude edits the file on the remote; typing meanwhile would be overwritten.
  polishing.set(snap.path, snap.text);
  editors.lock(snap.path, true);
  // When Claude exits, the shell tells Yonder, which shows the diff.
  const done = `printf '\\033]7777;done;%s\\007' ${sq(snap.path)}`;
  terminals.run("claude", `claude -p --permission-mode acceptEdits ${sq(prompt)}; ${done}`, abandonPolish);
}

$("toggle-terminal").addEventListener("click", () => terminals.toggle());
$("term-new").addEventListener("click", () => void terminals.create());
$("term-hide").addEventListener("click", () => terminals.hide());
// Ctrl+` shows and hides terminals, as in most editors. Caught before the
// editor or a terminal sees it.
window.addEventListener(
  "keydown",
  (e) => {
    if (e.ctrlKey && e.key === "`" && conn && !workspace.hidden) {
      e.preventDefault();
      e.stopPropagation();
      terminals.toggle();
    }
  },
  true,
);

async function startSession(info: api.ConnInfo) {
  conn = info;
  api.useConnection(info.generation);
  stopRetrying();
  retry.attempt = 0;
  git.reset();
  if (sideView !== "files") void showSideView(sideView);
  connectView.hidden = true;
  workspace.hidden = false;
  banner.hidden = true;
  statusConn.classList.remove("down");
  statusConn.textContent = `${info.host}:${info.root}`;
  statusConn.title = `Connected to ${info.hostname}. Click to switch workspace (⌥⌘O).`;
  const home = info.home.replace(/\/$/, "");
  const shown =
    info.root === home ? "~" : info.root.startsWith(home + "/") ? "~" + info.root.slice(home.length) : info.root;
  $("root-name").textContent = shown;
  $("root-name").title = info.root;
  const title = `${info.root.split("/").pop() || "/"} — ${info.host} — Yonder`;
  document.title = title;
  void getCurrentWindow().setTitle(title);
  paintWsBar();
}

// ---- workspaces: one folder on one host each, switched in this window

/**
 * Open `folder` on `host`, putting the current workspace aside: its tabs,
 * unsaved edits, terminals and tree come back as they were when it is opened
 * again. Each host's connection stays open, so going back needs no login.
 */
async function openWorkspace(host: string, folder: string): Promise<boolean> {
  if (connecting) return false;
  connecting = true;
  let ok = false;
  let reopen: SavedTabs | null = null;
  try {
    const live = hosts.get(host);
    const info: api.ConnInfo = live
      ? { ...live, root: await api.openFolder(live.generation, folder || "~") }
      : await api.connect(host, folder || "~");
    hosts.set(host, info);
    ok = true;
    target = { host, folder };
    saveRecent(target);
    await startSession(info);
    const key = `${info.host}:${info.root}`;
    if (!opened.some((w) => w.key === key)) {
      // Next to the others on its host, so each host's folders sit together.
      const after = opened.map((w) => w.host).lastIndexOf(info.host) + 1;
      opened.splice(after || opened.length, 0, { key, host: info.host, folder: info.root });
    }
    const from = wsKey;
    if (key !== from) {
      wsKey = key;
      // Read first: switching saves the (still empty) tabs of `key`.
      const saved = loadTabs()[key] ?? null;
      if (!editors.switchTo(from, key)) reopen = saved;
      terminals.switchTo(key);
      search.reset();
      await tree.switchTo(from, key, info.root);
    }
    paintWsBar();
    void git.refreshChanges();
  } catch (err) {
    const ce = api.asError(err);
    if (connectView.hidden) {
      void tell(`Could not open ${host}:${folder || "~"}.`, [ce.message, ce.hint].filter(Boolean).join("\n\n"));
    } else {
      connectError.replaceChildren();
      const msg = document.createElement("p");
      msg.textContent = ce.message;
      connectError.append(msg);
      if (ce.hint) {
        const hint = document.createElement("p");
        hint.className = "hint";
        hint.textContent = ce.hint;
        connectError.append(hint);
      }
      connectError.hidden = false;
    }
  } finally {
    connecting = false;
    const dropped = droppedWhileConnecting;
    droppedWhileConnecting = null;
    if (!ok && dropped) connectionLost(dropped);
  }
  if (reopen) {
    restoring = true;
    await editors.reopen(reopen.files, reopen.active).finally(() => (restoring = false));
    saveTabs();
  }
  return ok;
}

// ---- each workspace's open files, kept for the next session

interface SavedTabs {
  files: string[];
  active: string | null;
}
const TABS_KEY = "yonder.tabs";
/** Set while saved tabs reopen, so the half-open list is not saved over them. */
let restoring = false;

function loadTabs(): Record<string, SavedTabs> {
  try {
    return JSON.parse(localStorage.getItem(TABS_KEY) ?? "{}");
  } catch {
    return {};
  }
}

function saveTabs() {
  if (!wsKey || restoring) return;
  try {
    localStorage.setItem(TABS_KEY, JSON.stringify({ ...loadTabs(), [wsKey]: editors.openFiles() }));
  } catch {
    /* storage unavailable */
  }
}

/** Switch Workspace (⌥⌘O): pick a recent folder. */
function pickWorkspace() {
  const label = (r: Recent) => `${r.host}:${r.folder || "~"}`;
  const others = new Map(
    loadRecent()
      .filter((r) => r.host !== target.host || r.folder !== target.folder)
      .map((r) => [label(r), r]),
  );
  void picker.open("Switch workspace", [...others.keys()], (item) => {
    const r = others.get(item)!;
    status(`Opening ${item}…`);
    void openWorkspace(r.host, r.folder);
  });
}

/**
 * Close Workspace (⇧⌘W): drop the open workspace's tabs, terminals and saved
 * tabs, forget it in the recent list, and open the next recent one.
 * Its Jupyter, if any, runs until the connection ends.
 */
async function closeWorkspace() {
  if (!wsKey || connecting) return;
  const unsaved = editors.hasUnsavedHere();
  const choice = await ask(
    `Close ${target.host}:${target.folder || "~"}?`,
    [
      { value: "cancel", label: unsaved ? "Keep editing" : "Cancel", primary: true },
      { value: "close", label: unsaved ? "Close without saving" : "Close", danger: unsaved },
    ],
    unsaved ? "Some files have unsaved changes. Terminals will be closed." : "Terminals will be closed.",
  );
  if (choice !== "close" || !wsKey) return;
  const gone = target;
  const { [wsKey]: _, ...tabs } = loadTabs();
  // Null first: closing tabs must not save an empty list over the old one.
  const at = opened.findIndex((w) => w.key === wsKey);
  if (at >= 0) opened.splice(at, 1);
  wsKey = null;
  paintWsBar();
  editors.closeAll();
  terminals.closeAll();
  try {
    localStorage.setItem(TABS_KEY, JSON.stringify(tabs));
    localStorage.setItem(
      RECENT_KEY,
      JSON.stringify(loadRecent().filter((r) => r.host !== gone.host || r.folder !== gone.folder)),
    );
  } catch {
    /* storage unavailable */
  }
  const next = loadRecent()[0];
  if (!next || !(await openWorkspace(next.host, next.folder))) {
    showConnect();
    $("connect-cancel").hidden = true;
  }
}

/** The bar on the left: one button per open workspace, the current one marked. */
function paintWsBar() {
  const bar = $("ws-bar");
  bar.replaceChildren(
    ...opened.map((w, i) => {
      const b = document.createElement("button");
      const name = w.folder.split("/").pop() || "/";
      const icon = document.createElement("span");
      icon.textContent = initials(name);
      icon.style.background = `hsl(${hue(w.folder)} 55% 36%)`;
      // The host's name heads its group of folders only.
      if (opened[i - 1]?.host !== w.host) {
        const host = document.createElement("small");
        host.textContent = w.host;
        b.append(host);
      }
      if (i < 9) icon.dataset.key = String(i + 1);
      b.append(icon);
      const dirty = w.key === wsKey ? editors.hasUnsavedHere() : editors.hasUnsavedIn(w.key);
      const offline = !hosts.has(w.host);
      b.classList.toggle("dirty", dirty);
      b.classList.toggle("offline", offline);
      b.title = [
        `${w.key}${i < 9 ? ` (⌘${i + 1})` : ""}`,
        dirty && "Unsaved edits",
        offline && "Disconnected: switching to it reconnects",
      ].filter(Boolean).join("\n");
      b.setAttribute("aria-label", b.title);
      b.setAttribute("aria-current", String(w.key === wsKey));
      b.addEventListener("click", () => switchToOpened(i));
      b.addEventListener("contextmenu", (e) => {
        e.preventDefault();
        wsMenu(i);
      });
      return b;
    }),
  );
  const add = document.createElement("button");
  add.className = "ws-new";
  add.textContent = "+";
  add.title = "New workspace (⇧⌘N)";
  add.setAttribute("aria-label", add.title);
  add.addEventListener("click", () => showConnect());
  bar.append(add);
}
$("tabs").addEventListener("dirtychange", () => paintWsBar());

function wsMenu(i: number) {
  const w = opened[i];
  const current = w.key === wsKey;
  popupMenu([
    ["ctx-ws-switch", "Switch to Workspace", current ? null : () => switchToOpened(i)],
    ["ctx-ws-new", `New Workspace on ${w.host}…`, () => showConnect(w.host)],
    [
      "ctx-ws-copy",
      "Copy Path",
      () =>
        void api.copyText(w.folder).then(
          () => status(`Copied ${w.folder}`),
          (e) => status(`Could not copy: ${api.asError(e).message}`),
        ),
    ],
    ["ctx-ws-close", "Close Workspace…", () => void closeOpened(i)],
  ]);
}

/** Close a workspace from the bar: bring it forward first, so closing asks about its own unsaved edits. */
async function closeOpened(i: number) {
  const w = opened[i];
  if (w.key === wsKey || (await openWorkspace(w.host, w.folder))) await closeWorkspace();
}

/** "maia_integrated_eval_acorn" → "MIE", "muonCollider" → "MC", "jobs" → "Jo". */
function initials(name: string): string {
  const words = name.replace(/([a-z])([A-Z])/g, "$1 $2").split(/[^A-Za-z0-9]+/).filter(Boolean);
  if (words.length < 2) return (words[0] ?? name).slice(0, 2).replace(/^./, (c) => c.toUpperCase());
  return words.slice(0, 3).map((w) => w[0].toUpperCase()).join("");
}
console.assert(initials("maia_integrated_eval_acorn") === "MIE" && initials("muonCollider") === "MC" && initials("jobs") === "Jo" && initials("/") === "/");

/** A steady colour per workspace, so the same one always looks the same. */
const hue = (s: string) => [...s].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 7) % 360;

function switchToOpened(i: number) {
  const w = opened[i];
  if (w && w.key !== wsKey) void openWorkspace(w.host, w.folder);
}

// Holding ⌘ shows each icon's digit; leaving the window must not leave them up.
const showKeys = (on: boolean) => $("ws-bar").classList.toggle("show-keys", on);
document.addEventListener("keydown", (e) => e.key === "Meta" && showKeys(true), true);
document.addEventListener("keyup", (e) => e.key === "Meta" && showKeys(false), true);
window.addEventListener("blur", () => showKeys(false));

// ⌘1…⌘9 switch to the workspaces in the bar, from anywhere in the window.
document.addEventListener(
  "keydown",
  (e) => {
    if (!e.metaKey || e.altKey || e.shiftKey || e.ctrlKey || !/^Digit[1-9]$/.test(e.code)) return;
    if (workspace.hidden || document.querySelector("dialog[open]")) return;
    e.preventDefault();
    e.stopPropagation();
    switchToOpened(Number(e.code.slice(5)) - 1);
  },
  true,
);

/** New Workspace (⇧⌘N): the connect screen, with a way back. */
function showConnect(host = conn?.host ?? "") {
  connectView.hidden = false;
  workspace.hidden = true;
  connectError.hidden = true;
  connectLog.replaceChildren();
  $("connect-cancel").hidden = !conn;
  hostInput.value = host;
  folderInput.value = "";
  paintRecent();
  void paintHosts();
  (conn ? folderInput : hostInput).focus();
}

function hideConnect() {
  if (!conn || !wsKey || connecting) return;
  connectView.hidden = true;
  workspace.hidden = false;
}

$("connect-cancel").addEventListener("click", hideConnect);
connectView.addEventListener("keydown", (e) => {
  if (e.key === "Escape") hideConnect();
});
statusConn.addEventListener("click", pickWorkspace);

form.addEventListener("submit", async (e) => {
  e.preventDefault();
  if (connecting) return;
  connectLog.replaceChildren();
  connectError.hidden = true;
  connectBtn.disabled = true;
  connectBtn.textContent = "Opening…";
  await openWorkspace(hostInput.value.trim(), folderInput.value.trim());
  connectBtn.disabled = false;
  connectBtn.textContent = "Open";
});

$("refresh-tree").addEventListener("click", refreshTree);
$("collapse-tree").addEventListener("click", () => tree.collapseAll());

// Refreshing on focus catches files written by batch jobs or other machines,
// which file-change notifications miss on network filesystems.
window.addEventListener("focus", () => {
  if (!conn || workspace.hidden) return;
  void tree.refresh();
  editors.refreshActive();
  // Also recolours the tree, so it runs whichever view is showing.
  void git.refreshChanges();
});

// ---- sidebar views: Files, Changes, History

type SideView = "files" | "changes" | "history" | "search";
let sideView: SideView = "files";
const git = new GitPanel(
  $("changes-view"),
  $("history-view"),
  () => conn?.root ?? null,
  (req) => void editors.openDiff(req),
  (repo, status) => tree.setGit(repo, status),
);

async function showSideView(view: SideView) {
  sideView = view;
  for (const b of document.querySelectorAll<HTMLButtonElement>("#side-tabs button")) {
    b.setAttribute("aria-selected", String(b.dataset.view === view));
    // Only the selected tab is in the Tab order; arrows move between tabs.
    b.tabIndex = b.dataset.view === view ? 0 : -1;
  }
  $("files-view").hidden = view !== "files";
  $("changes-view").hidden = view !== "changes";
  $("history-view").hidden = view !== "history";
  $("search-view").hidden = view !== "search";
  // Changes are re-read each time: they move with every save.
  if (view === "changes") await git.refreshChanges();
  if (view === "history") await git.showHistory();
}

const sideTabs = [...document.querySelectorAll<HTMLButtonElement>("#side-tabs button")];
for (const [i, b] of sideTabs.entries()) {
  b.addEventListener("click", () => void showSideView(b.dataset.view as SideView));
  b.addEventListener("keydown", (e) => {
    const step = e.key === "ArrowRight" ? 1 : e.key === "ArrowLeft" ? -1 : 0;
    if (!step) return;
    e.preventDefault();
    const next = sideTabs[(i + step + sideTabs.length) % sideTabs.length];
    next.focus();
    void showSideView(next.dataset.view as SideView);
  });
}

// ---- auto save

const AUTOSAVE_KEY = "yonder.autosave";
let autoSave = false;
try {
  autoSave = localStorage.getItem(AUTOSAVE_KEY) === "on";
} catch {}
function toggleAutoSave() {
  autoSave = !autoSave;
  try {
    localStorage.setItem(AUTOSAVE_KEY, autoSave ? "on" : "off");
  } catch {}
  status(autoSave ? "Auto Save on: edits are saved when the window loses focus." : "Auto Save off.");
}
// Not on tab switches: a half-typed file stays unsaved until you leave the window.
window.addEventListener("blur", () => autoSave && void editors.saveAll());

// ---- terminal panel height and sidebar width: remembered across restarts

function remember(key: string, px: number) {
  try {
    localStorage.setItem(key, String(Math.round(px)));
  } catch {}
}
function restore(key: string, cssVar: string, max: number) {
  try {
    const px = Number(localStorage.getItem(key));
    if (px >= 80 && px <= max) document.documentElement.style.setProperty(cssVar, `${px}px`);
  } catch {}
}
restore("yonder.sidebar", "--sidebar", window.innerWidth - 300);
restore("yonder.panel-height", "--panel-height", window.innerHeight - 200);

const panelSash = $("panel-sash");
const panelBounds = () => {
  const main = $("main").getBoundingClientRect();
  return { main, min: 80, max: main.height - 120 };
};
const setPanelHeight = (h: number) => {
  const { min, max } = panelBounds();
  const clamped = Math.round(Math.min(Math.max(h, min), max));
  document.documentElement.style.setProperty("--panel-height", `${clamped}px`);
  panelSash.setAttribute("aria-valuenow", String(clamped));
  remember("yonder.panel-height", clamped);
};
panelSash.tabIndex = 0;
panelSash.setAttribute("role", "separator");
panelSash.setAttribute("aria-orientation", "horizontal");
panelSash.setAttribute("aria-label", "Terminal panel height");
panelSash.addEventListener("pointerdown", (e) => {
  panelSash.setPointerCapture(e.pointerId);
  const { main } = panelBounds();
  const move = (ev: PointerEvent) => setPanelHeight(main.bottom - ev.clientY);
  panelSash.addEventListener("pointermove", move);
  panelSash.addEventListener("pointerup", () => panelSash.removeEventListener("pointermove", move), {
    once: true,
  });
});
// Arrow keys move the divider too, 20 px a press.
panelSash.addEventListener("keydown", (e) => {
  const step = e.key === "ArrowUp" ? 20 : e.key === "ArrowDown" ? -20 : 0;
  if (!step) return;
  e.preventDefault();
  setPanelHeight($("terminal-panel").getBoundingClientRect().height + step);
});

// ---- sidebar width

const sash = $("sash");
sash.addEventListener("pointerdown", (e) => {
  sash.setPointerCapture(e.pointerId);
  const move = (ev: PointerEvent) => {
    const x = ev.clientX - $("sidebar").getBoundingClientRect().left;
    const w = Math.min(Math.max(x, 140), window.innerWidth - 300);
    document.documentElement.style.setProperty("--sidebar", `${w}px`);
    remember("yonder.sidebar", w);
  };
  sash.addEventListener("pointermove", move);
  sash.addEventListener("pointerup", () => sash.removeEventListener("pointermove", move), {
    once: true,
  });
});

// ---- quitting or closing with unsaved edits

let askingToQuit = false;
async function confirmQuit() {
  // Cmd+Q pressed twice should not stack two questions.
  if (askingToQuit) return;
  askingToQuit = true;
  const unsaved = editors.hasUnsaved();
  const choice = await ask(
    unsaved ? "Some files have unsaved changes." : "Quit Yonder?",
    [
      { value: "cancel", label: unsaved ? "Keep editing" : "Cancel", primary: true },
      { value: "quit", label: unsaved ? "Quit without saving" : "Quit", danger: unsaved },
    ],
    conn ? "Terminals on the remote will be closed." : undefined,
  );
  askingToQuit = false;
  if (choice === "quit") await api.quitApp();
}

// Every quit (Cmd+Q, the Dock) is held until this answers: a stray Cmd+Q
// would otherwise drop the connection and every terminal.
void api.onQuitRequested(() => void confirmQuit());

// The window opens at the size it was left at. shortcut: size only, not position
// (a saved position can land off-screen when monitors change).
const SIZE_KEY = "yonder.window";
try {
  const [w, h] = JSON.parse(localStorage.getItem(SIZE_KEY) ?? "null") ?? [];
  if (w >= 640 && h >= 400) void getCurrentWindow().setSize(new LogicalSize(w, h));
} catch {}
let sizeTimer: number | undefined;
window.addEventListener("resize", () => {
  clearTimeout(sizeTimer);
  sizeTimer = window.setTimeout(() => {
    try {
      localStorage.setItem(SIZE_KEY, JSON.stringify([window.innerWidth, window.innerHeight]));
    } catch {}
  }, 500);
});

void getCurrentWindow().onCloseRequested(async (event) => {
  if (!editors.hasUnsaved()) return;
  event.preventDefault();
  // Closes this window only; Quit (or the last window going) ends the app.
  const choice = await ask("Some files have unsaved changes.", [
    { value: "cancel", label: "Keep editing", primary: true },
    { value: "close", label: "Close without saving", danger: true },
  ]);
  if (choice === "close") await getCurrentWindow().destroy();
});

async function installCli() {
  try {
    const at = await api.installCli();
    await tell("Installed the yonder command.", `${at} is linked. In a terminal, \`yonder .\` opens the current folder.`);
  } catch (err) {
    const msg = String(err);
    // Cancelling the password prompt is not an error worth showing.
    if (!/User canceled|-128/.test(msg)) await tell("Could not install the yonder command.", msg);
  }
}

// `yonder .` in a terminal: open that folder on this Mac. Listen first, so
// none sent while the window loads is missed.
async function openHanded() {
  for (const o of await api.takeOpened()) {
    if (o.is_dir) await openWorkspace("local", o.path);
    else await showFile("local", o.path);
  }
}

/** Open a file on `host`, switching to a workspace there if this one is elsewhere. */
async function showFile(host: string, path: string) {
  if (conn?.host !== host && !(await openWorkspace(host, path.replace(/:\d+$/, "").replace(/\/[^/]*$/, "") || "/"))) return;
  const line = Number(/:(\d+)$/.exec(path)?.[1]);
  await editors.open(path.replace(/:\d+$/, ""), line ? { line, column: 1, length: 0 } : undefined);
}
// `yonder FILE` in an OS terminal, here or over ssh.
void api.onOpenFile((e) => {
  for (const [host, c] of hosts) if (c.generation === e.generation) void showFile(host, e.path);
});
void api.onOpened(() => void openHanded()).then(openHanded);

paintRecent();
void paintHosts();
