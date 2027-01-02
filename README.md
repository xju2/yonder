# yonder

A small, fast editor for code on remote machines over SSH.

Typing never waits on the network: files are edited locally and only saving
goes to the remote. Nothing is left running, locked, or half-installed on the
remote, and when a connection fails Yonder tells you which step failed and why.

**Status:** connect, browse, edit and save; view images and PDFs; terminals;
git changes and history. See the
[roadmap](#roadmap).

## Using it

Connect with anything `ssh` accepts as a destination, usually a `Host` alias
from `~/.ssh/config`. Yonder runs your own `ssh` binary, so ProxyJump,
ssh-agent, ControlMaster and short-lived keys or certificates work as they do
in a terminal.

The Host field lists `local` and the `Host` aliases in `~/.ssh/config`
(and the files it `Include`s); you can also type any other destination.
**`local`** opens a folder on this Mac: no ssh, but everything else works
the same. The agent starts through your login shell, so language servers,
`git` and Jupyter are found on the `PATH` a terminal has. From a terminal,
`yonder .` opens the current folder as a `local` workspace; install the
command once with **Yonder › Install 'yonder' Command…**.
`yonder FILE` opens a file in the existing window, from a Yonder terminal or
from any other terminal, here or over ssh to a host Yonder is connected to.
On a remote, put `~/.cache/yonder/bin` on the `PATH` of your login shell.

When ssh asks something (a password, a password plus one-time code, or
whether to trust an unknown host key), Yonder shows the question in a
dialog. Cancel ends that login attempt.

- **Save:** <kbd>Cmd</kbd>+<kbd>S</kbd>. If the file changed on the remote
  since you opened it (a batch job or another editor rewrote it, say), Yonder
  merges its changes with yours line by line, as `git merge` does. Changes
  that overlap are left between `<<<<<<<` and `>>>>>>>` markers for you to
  sort out before saving again; Undo takes the merge back.
  `.json` files are formatted as they are saved.
- **Close all tabs:** <kbd>Cmd</kbd>+<kbd>Alt</kbd>+<kbd>W</kbd>; it asks about unsaved edits.
- **Close other tabs:** <kbd>Cmd</kbd>+<kbd>Alt</kbd>+<kbd>T</kbd> keeps only the current tab.
- **Go to open tab:** <kbd>Cmd</kbd>+<kbd>Alt</kbd>+<kbd>P</kbd> searches the open files by name.
- **Selection size:** the status bar shows how many characters are selected.
- **Window size**, the sidebar's width and the terminal panel's height are
  remembered across restarts.
- **Switch tabs:** <kbd>Cmd</kbd>+<kbd>Alt</kbd>+<kbd>←</kbd> and <kbd>→</kbd>, or
  <kbd>Cmd</kbd>+<kbd>Shift</kbd>+<kbd>[</kbd> and <kbd>]</kbd> (View menu).
  With the keyboard in the terminal, they switch terminal tabs instead.
- **Go to File:** <kbd>Cmd</kbd>+<kbd>P</kbd>; add `:LINE` (as in `main.rs:120`) to open the file there.
- **Auto save:** File > Toggle Auto Save on Focus Loss saves every edited file when you
  leave the window; a changed-on-remote file still asks first.
- **Save all:** <kbd>Cmd</kbd>+<kbd>Alt</kbd>+<kbd>S</kbd> saves every tab with unsaved edits.
- **Files changed elsewhere:** when you come back to the window or switch
  tabs, an open file that a job or `git pull` rewrote is reloaded. If it has
  no unsaved edits, the new text replaces it and <kbd>Cmd</kbd>+<kbd>Z</kbd>
  brings yours back. If it has unsaved edits, the status bar tells you, and
  saving asks first.
- **Workspaces:** each is one folder on one host. <kbd>Cmd</kbd>+<kbd>Alt</kbd>+<kbd>O</kbd>
  (or clicking the host:folder in the status bar) switches to a recent one;
  <kbd>Cmd</kbd>+<kbd>Shift</kbd>+<kbd>N</kbd> opens a new one. The workspace you
  leave keeps its tabs, unsaved edits, terminals and expanded folders for
  when you come back, and each host's connection stays open, so switching
  needs no new login. A workspace's open files are remembered across
  restarts and reopen the first time you switch to it.
  <kbd>Cmd</kbd>+<kbd>Shift</kbd>+<kbd>W</kbd> closes the current one: its tabs
  (unsaved edits too, after asking) and terminals go, it leaves the recent
  list, and the next recent workspace opens. Its Jupyter keeps running until
  the connection ends. The bar on the far left shows the workspaces opened
  in this window, grouped by host; click one, or press
  <kbd>Cmd</kbd>+<kbd>1</kbd>…<kbd>9</kbd>, to switch to it (holding
  <kbd>Cmd</kbd> shows the numbers). A dot marks unsaved edits; a host whose
  connection dropped goes grey. Right-click a workspace to close it, copy its
  path or open another folder on its host.
- **Search:** <kbd>Cmd</kbd>+<kbd>Shift</kbd>+<kbd>F</kbd> or the sidebar's
  **Search** tab finds text in every file of the folder (with match case,
  whole word and regular expression toggles; ⋯ adds files to include and
  exclude, such as `*.py, ./src` or `build`). It runs `git grep` on the
  remote, so binary and git-ignored files are skipped, inside a repository
  or not. Click a line to open it there.
- **Code intelligence:** in Python and C/C++ files, <kbd>F12</kbd> or
  <kbd>Cmd</kbd>+click goes to a definition (opening its file), hovering shows
  types and docs, problems are underlined, and <kbd>Cmd</kbd>+<kbd>Shift</kbd>+<kbd>O</kbd>
  lists the file's symbols; <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>Space</kbd> shows the
  signature of the call being typed. Yonder uses the language server already on the
  remote: basedpyright, pyright or pylsp from the folder's `.venv`, `venv` or
  `env` first, then `PATH`; clangd from `PATH` (it reads
  `compile_commands.json`). With none, the status bar says what to install.
- **LaTeX:** `.tex`, `.sty` and `.cls` files are highlighted (commands,
  environments, math, comments), and <kbd>%</kbd> toggles comments. Typing
  `\cite{` (or `\citep`, `\autocite`, …) completes keys from the `.bib` files
  named by `\bibliography` or `\addbibresource`, or else those beside the file,
  showing author, year and title; filter by any of them. `\ref{`, `\eqref{` and
  `\cref{` complete labels from the file and the files it `\input`s. Compile
  where you like, in the terminal, and open the PDF in the viewer.
- **Polish with Claude:** select a paragraph (or nothing, for the whole file)
  and press <kbd>Cmd</kbd>+<kbd>Alt</kbd>+<kbd>L</kbd> (Edit menu), then pick a prompt
  such as Fix grammar or More concise. Yonder saves the file and runs Claude Code
  (`claude`, which must be installed and logged in on the remote) in a terminal
  named claude, reused by later runs. The file is read-only until Claude finishes;
  then a tab shows what it changed.
- **Notebooks:** a `.ipynb` file opens in JupyterLab in a tab, running on
  the remote in the workspace folder. As in VS Code, the kernel is the Python
  of the nearest `.venv`, `venv` or `env` (uv's included), looked for from the
  notebook's folder up to the workspace folder; the venv needs only
  `ipykernel`. JupyterLab is the venv's if it has one, else the one on `PATH`,
  else `uv tool run` fetches it into uv's cache, leaving the project alone.
  The page comes through the existing connection: no second login and no
  port opened to the network. One Jupyter runs per workspace while
  connected, so a kernel survives closing its tab; it stops when the
  connection ends. Jupyter saves notebooks itself, so Yonder's quit check
  does not cover them.
- **Split editor:** <kbd>Cmd</kbd>+<kbd>\\</kbd> shows the current file
  again beside itself; switch tabs to put another file on the left, or press
  it again to close the right side.
- **Compare two files:** right-click one in the tree (or its tab) and choose
  **Select for Comparison**, then right-click another and choose **Compare
  with Selected**. The difference opens in a read-only tab.
- **New file:** right-click a folder (or a file, for its folder) and choose
  **New File…**; it is created empty and opened.
- **Text size:** <kbd>Cmd</kbd>+<kbd>=</kbd> and <kbd>Cmd</kbd>+<kbd>-</kbd> enlarge and shrink the
  editor's text, <kbd>Cmd</kbd>+<kbd>0</kbd> resets it; the size is remembered.
- **Word wrap:** <kbd>Alt</kbd>+<kbd>Z</kbd> (View menu) wraps long lines; the
  choice is remembered.
- **Reopen Closed Tab:** <kbd>Cmd</kbd>+<kbd>Shift</kbd>+<kbd>T</kbd> brings back the
  most recently closed file, and again for the one before.
- **Open in Terminal:** right-click a folder (or a file, for its folder) to start a
  shell there.
- **New folder:** right-click and choose **New Folder…** (missing parents are made too).
- **Duplicate:** right-click a file and choose **Duplicate…**; leave the name empty for
  `name copy.ext`. It never replaces a file.
- **Rename:** right-click a file or folder and choose **Rename…**. Its open tabs
  close first (asking about unsaved edits); an existing name is never replaced.
- **Delete:** right-click and choose **Delete…**; it asks first. Folders go with
  everything in them, and there is no trash to recover from.
- **Reveal in File Tree:** <kbd>Cmd</kbd>+<kbd>Alt</kbd>+<kbd>R</kbd> (View menu), the same as
  double-clicking a tab.
- **Double-click a tab** to show its file in the tree.
- **Collapse all:** the ⊟ button above the tree folds every folder.
- **New files from elsewhere:** the tree re-lists its open folders when the
  window regains focus, or when you press ↻. This works on Lustre and NFS,
  where file-change notifications miss writes from other machines.
- **Images and PDFs** (PNG, JPEG, GIF, WebP, SVG, PDF, …) open in a viewer.
  When you come back to the window, or press ↻, a file that changed on the
  remote (a regenerated plot, say) is reloaded, keeping zoom and position.
- **Audio** (MP3, WAV, M4A) plays in a tab. Playback stops when you switch to
  another tab; press play to carry on from there.
- **Git:** the sidebar's **Changes** tab lists uncommitted files (staged and
  not) against the last commit; **History** lists commits, and expanding one
  shows its files. Clicking a file opens a side-by-side diff. It is read-only:
  commit from the terminal. Git runs without taking locks, so browsing never
  gets in the way of your own git commands.
- **Terminal:** <kbd>Ctrl</kbd>+<kbd>`</kbd> or the Terminal button opens your
  login shell on the remote, in the open folder; + adds more. A program that
  prints endlessly is paused rather than flooding the window, so
  <kbd>Ctrl</kbd>+<kbd>C</kbd> always answers at once. Terminals end with the
  connection; use `tmux` inside one if a session must survive.
- **Terminal text size:** <kbd>Cmd</kbd>+<kbd>=</kbd>, <kbd>Cmd</kbd>+<kbd>-</kbd> and <kbd>Cmd</kbd>+<kbd>0</kbd>
  while a terminal has focus; remembered.
- **Clear terminal:** <kbd>Cmd</kbd>+<kbd>K</kbd> clears the scrollback.
- **`yonder FILE`** in a Yonder terminal opens the file in this window
  (`yonder FILE:120` at line 120). If
  your login files reset `PATH`, add `~/.cache/yonder/bin` back to it; inside
  `tmux`, it needs `set -g allow-passthrough on`.
- **Lost connection:** open files and unsaved edits stay, and Yonder
  reconnects on its own: after 1, 2, 5, 10, 20, then every 30 seconds, and at
  once when the Mac comes back online. It stops when a person is needed (a
  cancelled password, a rejected host key); press Try again then.
- **Quitting** with unsaved edits, by <kbd>Cmd</kbd>+<kbd>Q</kbd>, the Dock or
  closing the window, asks first.

## How it works

```
 your Mac                                       remote (Linux)
┌──────────────────────────────────┐   ssh    ┌──────────────────────────────┐
│ Yonder.app (Tauri)               │  stdio   │ yonder-agent (static binary) │
│  ├ UI: TypeScript + Monaco       │◄────────►│  files, terminals, git       │
│  └ Rust: runs ssh, routes msgs   │ msgpack  │  exits when ssh closes       │
└──────────────────────────────────┘  frames  └──────────────────────────────┘
```

Connecting runs `ssh <host>` once. A one-line `sh` script on the remote
reports the CPU type, then either starts the agent cached in
`~/.cache/yonder/agent-<hash>` or receives it over the same session (about
1 MB, once per Yonder version) and installs it with an atomic rename. There
is no daemon and no lock file.

Saving writes a temporary file next to the original and renames it into
place, keeping permissions. Hard-linked files and files owned by someone else
(group-shared project directories) are written in place instead, so links and
ownership survive.

| Path | What |
|---|---|
| `crates/proto` | Messages and framing shared by both sides |
| `crates/agent` | `yonder-agent`, the remote side: files, and shells on pseudo-terminals (also built for macOS, for `local`) |
| `crates/client` | Starts the agent over ssh; request routing; git parsing |
| `app/src-tauri` | Desktop process: Tauri commands over the client |
| `app/src` | UI: file tree, tabs, Monaco editor, image, PDF and audio viewers ([pdf.js](https://mozilla.github.io/pdf.js/)), terminals ([xterm.js](https://xtermjs.org/)) |

## Building

You need Rust (via [rustup](https://rustup.rs)) and Node.js 20.19+ or 22.12+.

```sh
scripts/build-agents.sh        # static Linux agents for x86_64 and aarch64
cd app
npm ci
npx tauri dev                  # run from source
npx tauri build                # Yonder.app and a .dmg in target/release/bundle
```

The agents cross-compile from macOS with nothing beyond `rustup`: Rust ships
the musl C library and its own linker (see `.cargo/config.toml`).

Every pull request also builds a macOS disk image; download it from the
**Yonder-macos-arm64** artifact on the workflow run. The app is signed ad hoc
but not notarized by Apple, so macOS blocks it on first launch. After copying
it to Applications, run once:

```sh
xattr -dr com.apple.quarantine /Applications/Yonder.app
```

### Debugging a connection without the app

```sh
cargo run -p yonder-client --example probe -- <host> [folder]
```

prints every connection step and lists the folder.

### Tests

```sh
cargo test --workspace
```

The end-to-end tests in `crates/agent/tests` run the real bootstrap script and
agent through a stand-in for `ssh`.

## Roadmap

1. **Connect and edit** — done.
2. **Watching and terminal** — done: terminal tabs; the tree and open files
   are re-read when the window regains focus.
3. **Git and viewers** — done: changed files and history with diffs; image
   and PDF viewers.
4. **Hardening:** automatic reconnect, password and MFA prompts, and asking
   before quitting with unsaved edits are done; signing and notarization next.
5. **AI suggestions (optional):** propose small edits, shown as a diff to
   accept or reject.

## License

Apache 2.0
