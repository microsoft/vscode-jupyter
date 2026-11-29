# Verify raw-kernel shutdown on native macOS

[Issue #17533](https://github.com/microsoft/vscode-jupyter/issues/17533) reports that a local Python kernel stays alive after rendering with Gymnasium/pygame. Compare [draft PR #17603](https://github.com/microsoft/vscode-jupyter/pull/17603) with its unmodified base on the **same Mac**. There are two independent questions:

1. Does disposal or restart leave a deliberately SIGTERM-resistant ipykernel alive? Use the [real-kernel integration tests](./kernelShutdown.vscode.test.ts).
2. Does the reporter's actual render leave Python alive after closing the notebook, reloading the window, or quitting VS Code? Observe the original processes from outside VS Code.

The fix keeps SIGTERM, then sends SIGKILL to the **old kernel process** if it is still alive two seconds later. Restart need not wait for it. On normal extension-host exit, cleanup can happen sooner. The 15 seconds below is an **observation window**, not the intended shutdown delay.

## 1. Prepare stock and fixed builds

Use a local macOS desktop session, a clean Jupyter repo worktree, Git, Node 22.15.1, npm 11.10.0, and Python 3.11 with `venv`. The reporter used Apple Silicon, macOS 27.0, VS Code 1.139.1, Python 3.11.16, and pygame 2.6.1 / SDL 2.28.4. Record differences; a Linux container on a Mac is not a Mac result.

Run the shell blocks in the **same Bash session**, starting at the repo root. Use an external terminal for the GUI steps so it survives a window reload or quit.

```bash
set -eu
test "$(uname -s)" = Darwin
test -z "$(git status --porcelain)"
git fetch https://github.com/microsoft/vscode-jupyter.git refs/pull/17603/head
git switch --detach FETCH_HEAD
FIXED="$(git rev-parse --show-toplevel)"
FIXED_SHA="$(git rev-parse HEAD)"
BASE=0a68e24f4305c3248a47f7c7abb87c13f1e5c3c7
CODE=084001652a0b38eb472fc55f669d61cc5bbede00
T=src/test/datascience/notebook/kernelShutdown.vscode.test.ts
git merge-base --is-ancestor "$CODE" "$FIXED_SHA"
git diff --exit-code "$CODE" "$FIXED_SHA" -- . ':(exclude)src/test/datascience/notebook/kernelShutdown.macos.md'

LAB="$(mktemp -d "${TMPDIR:-/tmp}/jupyter-17533.XXXXXXXX")"
STOCK="$LAB/stock"
git worktree add --detach "$STOCK" "$BASE"
git show "$FIXED_SHA:$T" > "$STOCK/$T"
cmp "$FIXED/$T" "$STOCK/$T"
test "$(git -C "$STOCK" status --porcelain --untracked-files=all)" = "?? $T"
printf 'stock=%s\nfixed=%s\nartifacts=%s\n' "$BASE" "$FIXED_SHA" "$LAB"
sw_vers; uname -m; node --version; npm --version
```

Only the regression test goes onto stock. If the PR has acquired other code since the reviewed commit, record the new SHA and diff rather than silently testing a different fix.

```bash
python3.11 -m venv "$LAB/venv"
PY="$LAB/venv/bin/python"
"$PY" -m pip install ipykernel gymnasium 'pygame==2.6.1'
"$PY" -m pip freeze > "$LAB/python-packages.txt"
for tree in "$STOCK" "$FIXED"; do
    (cd "$tree" && npm ci --ignore-scripts && npm run postinstall && npm run compile)
done
```

## 2. Run the same controlled experiment twice: once per build

Choose **Insiders** (default) or set `VSC_JUPYTER_CI_TEST_VSC_CHANNEL=stable` and `export` it before either run. The runner downloads desktop VS Code and installs extensions into test-only directories; it does not use a personal profile or require a VS Code account for a local kernel. Record the **actual** desktop version/commit for each run. A download, extension install, compile, or interpreter failure is a setup blocker, not a reproduction.

```bash
for build in stock fixed; do
    tree="$STOCK"; [ "$build" = stock ] || tree="$FIXED"
    mkdir "$LAB/tmp-$build"
    rc=0
    (cd "$tree" && TMPDIR="$LAB/tmp-$build" CI_PYTHON_PATH="$PY" JPY_PARENT_PID=0 \
        npm run test:integration -- --grep 'Kernel Process Shutdown @kernelCore') \
        > "$LAB/$build.log" 2>&1 || rc=$?
    printf '%s exit=%s log=%s\n' "$build" "$rc" "$LAB/$build.log"
    grep -E 'passing|pending|failing|still exists after 15s' "$LAB/$build.log" || tail -n 25 "$LAB/$build.log"
done
```

**Stock reproduction:** both named cases fail with `Kernel process <pid> still exists after 15s`, one after disposal and one after restart. **Fixed:** both pass without skips or retries; the replacement executes a new cell after the old PID exits. Inspect both logs, including teardown. Keep the first results even if they differ; zero tests, skips, and unrelated failures do not count. `JPY_PARENT_PID=0` is scoped to these commands to exclude ipykernel's parent monitor. This suite installs a signal handler; it does **not** exercise pygame or a real UI close.

## 3. Run the actual render and observe Close, Reload, and Quit

Use a fresh disposable window and kernel for **each** combination of `stock`/`fixed` and `close`/`reload`/`quit` (six observations). Use the same installed channel on both sides. Work in a local folder, not SSH, a container, or a Jupyter server. Leave the kernel environment unmodified. Keep the everyday VS Code instance and its sign-in out of the experiment.

Create the notebook once. Its only cell renders an RGB frame and prints the identity of the kernel; it installs no signal handler.

```bash
"$PY" - "$LAB/cartpole.ipynb" <<'PY'
import json, sys
from pathlib import Path

source = r'''import os, platform, re, sys
from pathlib import Path
import gymnasium as gym
from ipykernel.connect import get_connection_file

assert sys.platform == "darwin"
env = gym.make("CartPole-v1", render_mode="rgb_array")
env.reset(seed=1)
frame = env.render()
assert frame.ndim == 3 and frame.shape[-1] == 3
import pygame
connection = Path(get_connection_file()).name
assert re.fullmatch(r"kernel-v3[0-9a-f]{40}\.json", connection), "Expected a VS Code local raw kernel"
print(sys.executable, platform.python_version(), platform.machine())
print("Gymnasium", gym.__version__, "pygame", pygame.version.ver, "SDL", pygame.get_sdl_version(), "frame", frame.shape)
print(f"K={os.getpid()} H={os.getppid()} C={connection}")
'''
cell = dict(cell_type="code", execution_count=None, metadata={}, outputs=[], source=source.splitlines(True))
Path(sys.argv[1]).write_text(json.dumps(dict(cells=[cell], metadata={}, nbformat=4, nbformat_minor=4)))
PY
CLI=code-insiders                  # use code for Stable, or its absolute CLI path
"$CLI" --version
"$CLI" --user-data-dir "$LAB/install-profile" --extensions-dir "$LAB/ui-extensions" \
    --install-extension ms-python.python
```

For each trial, set `BUILD` and `ACTION` first. The separate user-data directories keep normal Quit confined to the test instance.

```bash
BUILD=stock; ACTION=close          # change for each of the six trials
tree="$STOCK"; [ "$BUILD" = stock ] || tree="$FIXED"
RUN="$LAB/ui-$BUILD-$ACTION"
mkdir "$RUN"
mkdir -p "$RUN/workspace" "$RUN/profile/User"
cp "$LAB/cartpole.ipynb" "$RUN/workspace/"
printf '%s\n' '{"jupyter.logging.level":"debug"}' > "$RUN/profile/User/settings.json"
env -u JPY_PARENT_PID -u VSCODE_IPC_HOOK_CLI "$CLI" --new-window \
    --user-data-dir "$RUN/profile" --extensions-dir "$LAB/ui-extensions" \
    --extensionDevelopmentPath="$tree" --enable-proposed-api ms-toolsai.jupyter "$RUN/workspace"
```

In that window, open `cartpole.ipynb` from Explorer. Trust only the test workspace. Select **Python Environments** and the exact `$LAB/venv/bin/python`; confirm Jupyter is the extension under development, not the Marketplace build. Run the cell and save. Record its output. Copy the printed `K=... H=... C=...` line into the external Bash session; it sets the kernel PID, original extension-host PID, and unique connection basename.

```bash
snapshot() {
    local pid rc
    for pid in "$K" "$H"; do
        printf 'PID %s: ' "$pid"
        rc=0
        LC_ALL=C /bin/ps -ww -p "$pid" -o uid= -o pid= -o ppid= -o lstart= -o stat= -o command= || rc=$?
        printf 'ps status=%s\n' "$rc"
    done
}
snapshot 2>&1 | tee "$RUN/before.txt"
```

**Before acting:** both processes must exist. Check the kernel belongs to your UID (`id -u`), its parent is `$H`, and its command includes the exact `$C`. Record both start times. Confirm `$H` is the local extension host via **Developer: Open Process Explorer**. Use only these two PIDs; rerender in a fresh kernel if the identity doesn't match.

| Action in the disposable window | Evidence required in addition to the kernel snapshot |
| --- | --- |
| **Close** the notebook's last tab; leave the window open. | The same host stays alive. Jupyter's debug output for `cartpole.ipynb` says `isClosed=true, reason = notebookClosed`. A tab disappearing alone is insufficient. |
| With the notebook open, **Developer: Reload Window**. | The window reloads and the **original** host exits normally. |
| With the notebook open, **Quit** the foreground disposable VS Code application normally. | The disposable instance closes and its **original** host exits normally. Do not send a signal, force-quit, or quit an everyday window. |

After the action finishes, run the following in the observing terminal:

```bash
sleep 15
snapshot 2>&1 | tee "$RUN/after.txt"
grep -riE "notebookClosed|extension host with pid ${H} exited with code" "$RUN/profile/logs" || :
```

- **STOPPED:** the original kernel has no `ps` row (status 1, no diagnostic). For reload/quit, also require a VS Code log for the original `$H` with actual exit code **0**, not just an intent to exit. For close, require the original live host and document-close evidence above.
- **SURVIVED:** the same non-zombie kernel (PID, start time, UID and connection basename) is still present after 15 seconds and the requested action is confirmed. Its parent can change on host exit. Only **after recording** the failure, recheck those identity fields immediately before using `kill -KILL "$K"` on that test kernel alone, then verify its disappearance.
- **INCONCLUSIVE:** report missing ownership, failed render, missing action/host evidence, PID reuse, zombie, or a `ps` error separately. Leave any process of uncertain identity alone. Close the disposable instance before proceeding; never reuse an old `K`, `H`, or `C`.

## Report

Return the stock and PR SHAs, macOS/architecture, actual VS Code channels/versions, Python/ipykernel/Gymnasium/pygame/SDL versions, and frame shape. Give the first controlled test counts and failure text for **each** build. Then give six GUI verdicts with original kernel/host outcomes and normal-exit evidence where applicable. If GUI access, downloads, or an exact version are unavailable, say what ran and what was blocked. A stock pygame run that stops normally is **not reproduced**, even if the controlled stock tests fail. Keep logs under `$LAB` for follow-up; report only relevant, redacted excerpts. No source changes, commits, merge, or issue closure are needed.
