# Sandbox the Pulldemon Daemon

Run `pulld start` inside an OS-level sandbox on your machine.
This guide pairs with [Run Pulldemon in GitHub Actions](github-ci-bridge.md) and [pulld-daemon-bwrap.service](../../examples/sandbox/pulld-daemon-bwrap.service).

## Four-layer threat model

Pulldemon isolates untrusted pull request data through four independent layers.
An OS sandbox adds Layer 4 so a vendor CLI bug or prompt injection cannot reach host files.

```mermaid
flowchart TB
  L1["Layer 1: GitHub Actions VM<br/>Stripped snapshots for trusted PRs; zero checkout for forks"]
  L2["Layer 2: Outbound WebSocket + OIDC<br/>Daemon dials relay over WSS; GitHub Actions uses OIDC"]
  L3["Layer 3: Daemon profile and stripped env<br/>Two-tier MCP allowlists, protectedPaths, scrubbed logs"]
  L4["Layer 4: OS sandbox<br/>bwrap or Docker hides ~/.ssh, ~/.config/gh, repos, daemon.env"]
  L1 --> L2 --> L3 --> L4
```

| Layer | Boundary | What it prevents |
| --- | --- | --- |
| 1. Isolated repository input | Trusted jobs upload stripped tarballs without git hooks; fork reviews skip snapshots completely. | Malicious build scripts and git hooks never run on your machine. |
| 2. Outbound WebSocket and OIDC | `pulld start` connects outbound over WSS with `PULLD_DAEMON_TOKEN`; GitHub Actions uses OIDC with `PULLD_RELAY_URL`. | Your machine opens zero listening ports and GitHub holds no static relay secret. |
| 3. Daemon profile and env scrub | `~/.config/pulld/profile.yaml` restricts MCP projection to matching `trusted` jobs that change files, and enforces `protectedPaths`. | Reviews never receive MCP servers. Untrusted jobs never receive `propose_patch` or daemon credentials. |
| 4. OS filesystem and namespace sandbox | `bwrap` or Docker masks your home directory and isolates PID, IPC, and UTS namespaces. | Even if a vendor CLI escapes its flags, it cannot read `~/.ssh`, `~/.config/gh`, repositories, or `daemon.env`. |

## Option 1: Linux Bubblewrap (`bwrap`) systemd user service

Use this setup on Linux hosts running systemd (Ubuntu 24.04+, Debian 12+, Fedora, or Arch).
Start from [examples/sandbox/pulld-daemon-bwrap.service](../../examples/sandbox/pulld-daemon-bwrap.service).

### Prerequisites

Install `bubblewrap`, authenticate your local CLIs, and initialize your daemon profile:

```bash
sudo apt-get update && sudo apt-get install -y bubblewrap
pulld auth
pulld init --relay https://pulld-relay.<your-subdomain>.workers.dev
```

Create `~/.config/pulld/daemon.env` with mode `600`:

```bash
install -m 600 /dev/null ~/.config/pulld/daemon.env
cat <<'EOF' > ~/.config/pulld/daemon.env
PULLD_RELAY_URL=https://pulld-relay.<your-subdomain>.workers.dev
PULLD_DAEMON_TOKEN=<your-daemon-token>
EOF
```

### How the `bwrap` boundary works

- **Namespace isolation:** `--unshare-pid`, `--unshare-ipc`, `--unshare-uts`, `--die-with-parent`, and `--new-session` isolate processes, IPC, hostname, and controlling terminals.
- **Masked home directory:** `--tmpfs %h` replaces your real home directory with an empty memory filesystem.
- **Read-only system paths:** `/usr`, `/etc`, `/run/systemd/resolve`, and standard library directories mount read-only.
- **Read-only binaries and profile:** `%h/.local/bin`, `%h/.local/share/pnpm`, `%h/.local/share/claude`, and `%h/.config/pulld/profile.yaml` mount read-only.
- **Scoped auth mounts only:** Only `%h/.claude`, `%h/.claude.json`, and `%h/.codex` bind-mount read-write so vendor CLIs can refresh OAuth tokens.
- **Hidden secrets and repos:** `~/.ssh`, `~/.config/gh`, `~/.config/pulld/daemon.env`, and local code repositories do not exist inside the sandbox.
- **Token of the daemon:** The unit opens `daemon.env` as file 3, and `pulld start --secrets-file /dev/fd/3` reads and closes it. No process in the sandbox has the token in its environment.
  Do not add `EnvironmentFile=` to this unit, because Bubblewrap would keep the token in its own environment.
  The daemon prints a warning at start when another process in the sandbox holds the token. If your copy of the unit is older, copy it again. This unit needs Pulldemon 0.29.0 or later. An older version does not know `--secrets-file` and restarts again and again.

### What each job may do

- **A review only reads.** The agent can only read the project files. It has no shell, no network tool and no MCP server. This is so for every review, also of your own pull requests.
- **An answer to a comment only reads too.** So does each job for a change from outside the repository, also a repair that you ask for.
- **Other trusted jobs keep a shell** when they may change files, run on a schedule, or use a brokered tool. A repair is one.

Codex reads files with shell commands, so the daemon does not use it for reviews. The daemon still uses Codex for repairs, and `pulldemon review` can still use it.
For reviews in the daemon, enable Claude Code, OpenCode or a local model. OpenCode needs a model for reviews: set `PULLD_OPENCODE_MODEL` to a `provider/model` name.
With `PULLD_OUTER_SANDBOX=1`, the daemon does not use Antigravity for reviews, because all jobs share one home folder there.
`pulldemon status` shows which programs are not for reviews.

In a sandbox for each job, a review with Claude Code gets your Claude login file to read, and nothing else from your home folder. It cannot change the file. Claude Code outside the sandbox renews it before each review. A repair gets no login, because it has a shell.

With `PULLD_OUTER_SANDBOX=1`, all jobs share one home folder and one temporary folder. A review then starts with all other files closed.
The agent program can open the project, the system folders and its own login. It cannot open the login of another program, the profile, or the files of another job.
Claude Code also cannot open your earlier sessions. OpenCode and Antigravity can, because they keep them beside the login.
The program can still see the command lines of other processes.
This needs util-linux 2.40 or later, such as in Ubuntu 26.04 or Debian 13, and a Linux kernel with Landlock. `pulldemon status` says if it works on your machine.

### Why the unit omits `NoNewPrivileges=yes` on Ubuntu 24.04+

Ubuntu 24.04 and newer enable AppArmor unprivileged user namespace restrictions by default (`kernel.apparmor_restrict_unprivileged_userns=1`).
Bubblewrap relies on its AppArmor profile transition to create user namespaces.
Setting `NoNewPrivileges=yes` in the systemd unit blocks that AppArmor transition and causes `bwrap` to exit with `Permission denied`.
Omit `NoNewPrivileges=yes` in the user unit because `bwrap` drops capabilities and sets `PR_SET_NO_NEW_PRIVS` itself before executing `pulld`.

### Install and enable the unit

1. Copy the template to your systemd user directory:

```bash
mkdir -p ~/.config/systemd/user
cp examples/sandbox/pulld-daemon-bwrap.service ~/.config/systemd/user/pulld-daemon.service
```

2. If Node.js, pnpm, or `pulld` lives in a custom path (such as `~/.nvm` or `~/.volta`), edit `~/.config/systemd/user/pulld-daemon.service` and mount that directory with `--ro-bind`.
3. Reload systemd and start the unit:

```bash
systemctl --user daemon-reload
systemctl --user enable --now pulld-daemon.service
systemctl --user status pulld-daemon.service
```

4. Check live logs:

```bash
journalctl --user -u pulld-daemon.service -f
```

### Verify the sandbox boundary

Run a shell check with the same `bwrap` mounts to confirm sensitive files are absent:

```bash
bwrap \
  --unshare-pid --unshare-ipc --unshare-uts --die-with-parent --new-session \
  --ro-bind /usr /usr \
  --ro-bind-try /bin /bin \
  --ro-bind-try /lib /lib \
  --ro-bind-try /lib64 /lib64 \
  --ro-bind-try /sbin /sbin \
  --ro-bind /etc /etc \
  --ro-bind-try /run/systemd/resolve /run/systemd/resolve \
  --proc /proc --dev /dev --tmpfs /tmp \
  --tmpfs "$HOME" \
  --ro-bind-try "$HOME/.config/pulld/profile.yaml" "$HOME/.config/pulld/profile.yaml" \
  --bind-try "$HOME/.claude" "$HOME/.claude" \
  --bind-try "$HOME/.codex" "$HOME/.codex" \
  -- /bin/sh -c 'ls -la "$HOME"; test ! -e "$HOME/.ssh" && test ! -e "$HOME/.config/gh" && test ! -e "$HOME/.config/pulld/daemon.env" && echo "SANDBOX_OK"'
```

Expected output ends with `SANDBOX_OK` and lists only `.claude`, `.codex`, and `.config/pulld/profile.yaml` inside `$HOME`.

## Option 2: Hardened container (`docker run`)

Use Docker on Linux hosts without `bwrap`. We have no automatic test of this setup on any system.
Build the repository `Dockerfile`. It includes Node.js 24, `pulld`, `git`, and `bubblewrap` for per-job isolation.
Run the container with a read-only root filesystem, dropped capabilities, and scoped mounts:

```bash
docker run --rm -it \
  --read-only \
  --cap-drop=ALL \
  --security-opt=no-new-privileges \
  --tmpfs /tmp:rw,noexec,nosuid \
  --tmpfs "/home/pulld/.local/state:rw,nosuid,uid=${PULLD_UID:-10001},gid=${PULLD_GID:-10001},mode=0700" \
  --env-file "$HOME/.config/pulld/daemon.env" \
  -v "$HOME/.config/pulld/profile.yaml:/home/pulld/.config/pulld/profile.yaml:ro" \
  -v "$HOME/.claude:/home/pulld/.claude" \
  -v "$HOME/.codex:/home/pulld/.codex" \
  pulld-daemon:latest \
  start --profile /home/pulld/.config/pulld/profile.yaml
```

If your container runtime blocks nested `bwrap` user namespaces, `pulld start` exits with an error.
If you rely on the container itself for isolation, pass `-e PULLD_OUTER_SANDBOX=1`, and do not pass `--init`. The first process that `--init` adds would keep the values of `--env-file`.
To run per-job Docker isolation from a host daemon, pass `--sandbox docker --docker-image <image>`.
The image must include your chosen agent provider CLI.
For Claude, the image must also include `node` on its `PATH`. Pulldemon uses it to keep Claude inside the workspace, and stops the review without it.

Create `~/.claude` and `~/.codex` on the host before starting Docker so those mounts stay owned by your user.
Never mount host `~/.ssh`, `~/.config/gh`, repositories, or `daemon.env` into the container.

## Troubleshooting

- **`bwrap: setting up uid map: Permission denied`:** Confirm `NoNewPrivileges=yes` is omitted in the systemd unit. On Ubuntu 24.04, also [turn on the rule for Bubblewrap](../limits-and-failures.md#ubuntu-2404-blocks-the-sandbox).
- **`pulld: not found` inside `bwrap`:** Add `--ro-bind` for the directory containing your `node` and `pulld` binaries and include it in `Environment=PATH=...`.
- **Auth permission errors in Docker:** Match container UID and GID to your host user (`id -u` and `id -g`) so the container can refresh CLI auth files.
- **DNS resolution failures inside `bwrap`:** Keep `--ro-bind-try /run/systemd/resolve /run/systemd/resolve` and `--ro-bind /etc /etc` so `/etc/resolv.conf` remains readable.
