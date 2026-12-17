// The sidebar's Changes and History views: what git knows, diffs, and the
// everyday actions on Changes (stage, unstage, revert, commit, push).

import * as api from "./api";
import { ask, tell } from "./modal";
import { joinPath } from "./tree";

export interface DiffRequest {
  repo: string;
  path: string;
  oldPath: string | null;
  /** null: uncommitted changes. Otherwise the commit to show. */
  rev: string | null;
  /** Short hash, for the tab title. */
  short: string | null;
}

const PAGE = 100;

const STATUS_NAMES: Record<string, string> = {
  M: "modified",
  A: "added",
  D: "deleted",
  R: "renamed",
  C: "copied",
  U: "conflict",
  "?": "untracked",
};

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  cls?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

export function relativeTime(seconds: number, now = Date.now() / 1000): string {
  const d = Math.max(0, now - seconds);
  const units: [number, string][] = [
    [365 * 86400, "year"],
    [30 * 86400, "month"],
    [7 * 86400, "week"],
    [86400, "day"],
    [3600, "hour"],
    [60, "minute"],
  ];
  for (const [size, name] of units) {
    const n = Math.floor(d / size);
    if (n >= 1) return `${n} ${name}${n === 1 ? "" : "s"} ago`;
  }
  return "just now";
}

/** Git repositories in the folders under `dir`, up to `depth` levels down,
 * not looking inside a repository once found. Hidden folders are skipped. */
export async function nestedRepos(dir: string, depth = 3): Promise<string[]> {
  const found: string[] = [];
  let level = [dir];
  for (let d = 0; d <= depth && level.length; d++) {
    const next: string[] = [];
    await Promise.all(
      level.map(async (p) => {
        const entries = await api.listDir(p).catch(() => [] as api.Entry[]);
        if (p !== dir && entries.some((e) => e.name === ".git")) return void found.push(p);
        for (const e of entries) {
          if (e.kind === "dir" && !e.symlink && !e.name.startsWith(".") && e.name !== "node_modules") {
            next.push(joinPath(p, e.name));
          }
        }
      }),
    );
    // shortcut: very wide folders are only partly searched; walk in batches if that misses repos
    level = next.slice(0, 300);
  }
  return found.sort();
}

/** A row for one changed file: status letter, name, and folder. */
function changeRow(
  c: api.GitChange,
  onOpen: () => void,
  actions?: [label: string, title: string, run: () => void][],
): HTMLElement {
  const row = el("div", c.staged ? "git-file staged" : "git-file");
  row.tabIndex = 0;
  row.setAttribute("role", "button");
  const name = c.path.split("/").pop()!;
  const dir = c.path.slice(0, c.path.length - name.length).replace(/\/$/, "");
  const letter = el("span", `git-status s-${c.status === "?" ? "q" : c.status}`, c.status);
  letter.title = STATUS_NAMES[c.status] ?? c.status;
  row.title = c.old_path ? `${c.old_path} → ${c.path}` : c.path;
  row.append(letter, el("span", "git-name", name), el("span", "git-dir", dir));
  if (actions) {
    const box = el("span", "git-actions");
    for (const [label, title, run] of actions) {
      const b = el("button", undefined, label);
      b.title = title;
      b.setAttribute("aria-label", title);
      b.addEventListener("click", (e) => {
        e.stopPropagation();
        run();
      });
      box.append(b);
    }
    row.append(box);
  }
  row.addEventListener("click", onOpen);
  row.addEventListener("keydown", (e) => {
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      onOpen();
    }
  });
  return row;
}

export class GitPanel {
  private repo: string | null = null;
  /** Repositories below an open folder that is not in one; null until looked for. */
  private repos: string[] | null = null;
  /** Which of `repos` the views show. */
  private chosen: string | null = null;
  private loadedSkip = 0;
  private historyDone = false;
  private changesBusy: Promise<void> | null = null;
  /** The commit message being typed; survives refreshes. */
  private message = "";
  /** Bumped by reset(); results from older requests are dropped. */
  private session = 0;
  /** Bumped by each history reload; older pages are dropped. */
  private historyRun = 0;

  constructor(
    private changesEl: HTMLElement,
    private historyEl: HTMLElement,
    /** The open folder. */
    private dir: () => string | null,
    private openDiff: (req: DiffRequest) => void,
    /** Each fresh `git status`, for the file tree's colours. */
    private onStatus: (repo: string | null, status: api.GitStatus | null) => void,
  ) {}

  /** Forget everything; called when the folder or connection changes. */
  reset() {
    this.session++;
    this.historyRun++;
    this.changesBusy = null;
    this.repo = null;
    this.repos = null;
    this.chosen = null;
    this.message = "";
    this.loadedSkip = 0;
    this.historyDone = false;
    this.changesEl.replaceChildren();
    this.historyEl.replaceChildren();
  }

  /** Re-run `git status`. Overlapping calls share one run. */
  refreshChanges(): Promise<void> {
    if (!this.changesBusy) {
      const run: Promise<void> = this.loadChanges().finally(() => {
        if (this.changesBusy === run) this.changesBusy = null;
      });
      this.changesBusy = run;
    }
    return this.changesBusy;
  }

  private header(view: HTMLElement, title: string, onRefresh: () => void): HTMLElement {
    const h = el("header");
    h.append(el("span", "git-title", title));
    const dir = this.dir();
    if (this.repos?.length && dir) {
      const pick = el("select", "git-repo");
      pick.title = "Repository";
      pick.setAttribute("aria-label", "Repository");
      for (const r of this.repos) {
        const o = el("option", undefined, r.slice(dir.length).replace(/^\//, ""));
        o.value = r;
        pick.append(o);
      }
      pick.value = this.chosen ?? "";
      pick.addEventListener("change", () => this.choose(pick.value));
      h.append(pick);
    }
    const b = el("button", undefined, "↻");
    b.title = "Refresh";
    b.setAttribute("aria-label", "Refresh");
    b.addEventListener("click", onRefresh);
    h.append(b);
    view.replaceChildren(h);
    return h;
  }

  /** Show another of the nested repositories. */
  private choose(repo: string) {
    this.chosen = repo;
    this.repo = null;
    // Drop the answer of a run still asking about the previous repository.
    this.session++;
    this.changesBusy = null;
    this.message = "";
    const hadHistory = this.loadedSkip > 0 || this.historyDone;
    this.historyRun++;
    this.loadedSkip = 0;
    this.historyDone = false;
    this.historyEl.replaceChildren();
    void this.refreshChanges();
    if (hadHistory) void this.reloadHistory();
  }

  /** `git status` of the open folder, or else of the chosen repository below it. */
  private async statusOf(dir: string) {
    const result = await api.gitStatus(dir);
    if (result.repo) return result;
    if (!this.repos) {
      const session = this.session;
      const found = await nestedRepos(dir);
      if (session !== this.session) return result;
      this.repos = found;
    }
    if (!this.repos.length) return result;
    if (!this.chosen || !this.repos.includes(this.chosen)) this.chosen = this.repos[0];
    return api.gitStatus(this.chosen);
  }

  private async loadChanges() {
    const dir = this.dir();
    if (!dir) return;
    const session = this.session;
    const body = el("div", "git-body");
    if (!this.changesEl.firstChild) {
      this.header(this.changesEl, "Changes", () => void this.refreshChanges());
      this.changesEl.append(el("p", "git-note", "Running git status…"));
    }
    let result;
    try {
      result = await this.statusOf(dir);
    } catch (e) {
      if (session !== this.session) return;
      this.header(this.changesEl, "Changes", () => void this.refreshChanges());
      this.changesEl.append(el("p", "git-note error", api.asError(e).message));
      return;
    }
    // A reconnect or another folder made this answer stale.
    if (session !== this.session) return;
    const { repo, status } = result;
    this.repo = repo;
    this.onStatus(repo, status);
    const branch = !status
      ? "Changes"
      : status.branch
        ? status.branch +
          (status.ahead ? ` ↑${status.ahead}` : "") +
          (status.behind ? ` ↓${status.behind}` : "")
        : "detached HEAD";
    const h = this.header(this.changesEl, branch, () => void this.refreshChanges());
    if (status?.upstream) h.title = `Tracking ${status.upstream}`;
    if (!repo || !status) {
      body.append(el("p", "git-note", "This folder is not in a git repository."));
    } else {
      this.changesEl.append(this.commitBox(repo, status));
      if (status.files.length === 0) {
        body.append(el("p", "git-note", "No changes since the last commit."));
      }
      for (const c of status.files) {
        const actions: [string, string, () => void][] = [];
        if (c.unstaged) actions.push(["+", "Stage", () => this.stage(repo, c)]);
        if (c.staged) actions.push(["−", "Unstage", () => this.unstage(repo, c)]);
        actions.push(["↩", "Revert", () => void this.revert(repo, c)]);
        body.append(
          changeRow(
            c,
            () => this.openDiff({ repo, path: c.path, oldPath: c.old_path, rev: null, short: null }),
            actions,
          ),
        );
      }
    }
    this.changesEl.append(body);
  }

  /** Run git commands one after another, then refresh; failures are shown. */
  private async act(repo: string, ...commands: string[][]) {
    try {
      for (const args of commands) await api.gitRun(repo, args);
    } catch (e) {
      await tell("git failed", api.asError(e).message);
    }
    await this.refreshChanges();
  }

  private stage(repo: string, c: api.GitChange) {
    void this.act(repo, ["add", "-A", "--", ...(c.old_path ? [c.old_path] : []), c.path]);
  }

  // `reset` rather than `restore --staged`: it also works before the first commit.
  private unstage(repo: string, c: api.GitChange) {
    void this.act(repo, ["reset", "-q", "--", ...(c.old_path ? [c.old_path] : []), c.path]);
  }

  /** Throw away every change to the file, back to HEAD. */
  private async revert(repo: string, c: api.GitChange) {
    const answer = await ask(
      `Revert ${c.path}?`,
      [
        { value: "cancel", label: "Cancel" },
        { value: "revert", label: c.status === "?" ? "Delete file" : "Revert", danger: true },
      ],
      "This discards its changes and cannot be undone.",
    );
    if (answer !== "revert") return;
    if (c.status === "?") return this.act(repo, ["clean", "-fq", "--", c.path]);
    const inHead = await api.gitRun(repo, ["cat-file", "-e", `HEAD:${c.path}`]).then(
      () => true,
      () => false,
    );
    const back = inHead ? [["checkout", "HEAD", "--", c.path]] : [["rm", "-fq", "--", c.path]];
    if (c.old_path) back.push(["checkout", "HEAD", "--", c.old_path]);
    await this.act(repo, ...back);
  }

  private commitBox(repo: string, status: api.GitStatus): HTMLElement {
    const box = el("div", "git-commit-box");
    const input = el("textarea");
    input.rows = 2;
    input.placeholder = "Commit message";
    input.value = this.message;
    input.addEventListener("input", () => (this.message = input.value));
    const commit = el("button", "primary", "Commit");
    commit.title = "Commit the staged changes";
    commit.addEventListener("click", async () => {
      const message = this.message.trim();
      if (!status.files.some((f) => f.staged)) return void tell("Nothing is staged.", "Stage files with + first.");
      if (!message) return void tell("Write a commit message first.");
      commit.disabled = true;
      try {
        await api.gitRun(repo, ["commit", "-m", message]);
        this.message = "";
      } catch (e) {
        await tell("git failed", api.asError(e).message);
      }
      await this.refreshChanges();
    });
    const push = el("button", undefined, "Push");
    push.title = status.upstream ? `Push to ${status.upstream}` : "Push and track origin";
    push.addEventListener("click", async () => {
      push.disabled = true;
      // The first push of a branch has no upstream yet.
      await this.act(repo, status.upstream ? ["push"] : ["push", "-u", "origin", "HEAD"]);
    });
    const row = el("div", "git-commit-actions");
    row.append(commit, push);
    box.append(input, row);
    return box;
  }

  /** Show the history, loading the first page if nothing is loaded yet. */
  async showHistory() {
    if (this.loadedSkip > 0 || this.historyDone) return;
    await this.reloadHistory();
  }

  private async reloadHistory() {
    const run = ++this.historyRun;
    this.loadedSkip = 0;
    this.historyDone = false;
    this.header(this.historyEl, "History", () => void this.reloadHistory());
    const list = el("div", "git-body");
    this.historyEl.append(list);
    if (!this.repo) {
      const dir = this.dir();
      if (!dir) return;
      let repo;
      try {
        repo = (await this.statusOf(dir)).repo;
      } catch (e) {
        if (run === this.historyRun) list.append(el("p", "git-note error", api.asError(e).message));
        return;
      }
      if (run !== this.historyRun) return;
      this.repo = repo;
      // Now the repository picker, if any, can be drawn.
      this.header(this.historyEl, "History", () => void this.reloadHistory());
      this.historyEl.append(list);
    }
    if (!this.repo) {
      list.append(el("p", "git-note", "This folder is not in a git repository."));
      return;
    }
    await this.loadMore(list, this.repo, run);
  }

  private async loadMore(list: HTMLElement, repo: string, run: number) {
    list.querySelector(".git-more")?.remove();
    let commits: api.GitCommit[];
    try {
      commits = await api.gitLog(repo, this.loadedSkip, PAGE);
    } catch (e) {
      if (run === this.historyRun) list.append(el("p", "git-note error", api.asError(e).message));
      return;
    }
    // A newer reload owns the list and the page count now.
    if (run !== this.historyRun) return;
    if (this.loadedSkip === 0 && commits.length === 0) {
      list.append(el("p", "git-note", "No commits yet."));
    }
    for (const c of commits) list.append(this.commitRow(c, repo));
    this.loadedSkip += commits.length;
    if (commits.length < PAGE) {
      this.historyDone = true;
    } else {
      const more = el("button", "git-more", "Load older commits");
      more.addEventListener("click", () => void this.loadMore(list, repo, run));
      list.append(more);
    }
  }

  private commitRow(c: api.GitCommit, repo: string): HTMLElement {
    const wrap = el("div", "git-commit");
    const row = el("div", "git-commit-row");
    row.tabIndex = 0;
    row.setAttribute("role", "button");
    row.setAttribute("aria-expanded", "false");
    row.title = `${c.hash}\n${c.author}, ${new Date(c.time * 1000).toLocaleString()}`;
    row.append(
      el("div", "git-subject", c.subject),
      el("div", "git-meta", `${c.short} · ${c.author} · ${relativeTime(c.time)}`),
    );
    const files = el("div", "git-commit-files");
    files.hidden = true;
    let loaded = false;
    const toggle = async () => {
      files.hidden = !files.hidden;
      row.setAttribute("aria-expanded", String(!files.hidden));
      if (files.hidden || loaded) return;
      loaded = true;
      files.append(el("p", "git-note", "Loading…"));
      try {
        const changes = await api.gitCommitFiles(repo, c.hash);
        files.replaceChildren(
          ...changes.map((f) =>
            changeRow(f, () =>
              this.openDiff({ repo, path: f.path, oldPath: f.old_path, rev: c.hash, short: c.short }),
            ),
          ),
        );
        if (changes.length === 0) files.append(el("p", "git-note", "No file changes."));
      } catch (e) {
        loaded = false;
        files.replaceChildren(el("p", "git-note error", api.asError(e).message));
      }
    };
    row.addEventListener("click", () => void toggle());
    row.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        void toggle();
      }
    });
    wrap.append(row, files);
    return wrap;
  }
}
