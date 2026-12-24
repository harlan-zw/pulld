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

Install `bubblewrap`, and initialize your daemon profile:

```bash
sudo apt-get update && sudo apt-get install -y bubblewrap
pulld init --relay https://pulld-relay.<your-subdomain>.workers.dev
```

### Sign in for the daemon

The daemon has its own login, in folders of its own. Your `~/.claude` and `~/.codex` stay out of the sandbox.
Sign in once with each program that the daemon may use:

```bash
pulldemon service login claude
pulldemon service login codex
```

This opens the normal sign-in of the program, and saves the login in `~/.local/share/pulld/agents`.
If you use neither program, make the two empty folders. The unit needs them:

```bash
install -d -m 700 ~/.local/share/pulld ~/.local/share/pulld/agents/claude ~/.local/share/pulld/agents/codex
```

The daemon keeps this login fresh. It is separate from your own login, so the two never overwrite each other.
Your own settings, such as a model in `~/.codex/config.toml`, do not reach the daemon.

**Use these folders only for the sign-in. Do not start Claude Code or Codex with them.**

You do not need a login for a model with a key or for a local model. Put its settings into `daemon.env`, below. OpenCode works only this way here.
This unit has no folder for a login of Antigravity.

### Add the relay and the token

Only you may read this file. Open it in your editor:

```bash
touch ~/.config/pulld/daemon.env && chmod 600 ~/.config/pulld/daemon.env
${EDITOR:-nano} ~/.config/pulld/daemon.env
```

It needs these two lines, with your own values:

```dotenv
PULLD_RELAY_URL=https://pulld-relay.<your-subdomain>.workers.dev
PULLD_DAEMON_TOKEN=<your-daemon-token>
```

### How the `bwrap` boundary works

- **Namespace isolation:** `--unshare-pid`, `--unshare-ipc`, `--unshare-uts`, `--die-with-parent`, and `--new-session` isolate processes, IPC, hostname, and controlling terminals.
- **Masked home directory:** `--tmpfs %h` replaces your real home directory with an empty memory filesystem.
- **Read-only system paths:** `/usr`, `/etc`, `/run/systemd/resolve`, and standard library directories mount read-only.
- **Read-only binaries and profile:** `%h/.local/bin`, `%h/.local/lib/node_modules`, `%h/.local/share/pnpm`, `%h/.local/share/claude`, and `%h/.config/pulld/profile.yaml` mount read-only.
- **A login of its own:** `~/.local/share/pulld/agents/claude` and `~/.local/share/pulld/agents/codex` are the only folders of your machine that a job can change. Inside the sandbox they are `~/.claude` and `~/.codex`.
- **Hidden secrets and repos:** `~/.ssh`, `~/.config/gh`, `~/.config/pulld/daemon.env`, and local code repositories do not exist inside the sandbox.
- **Token of the daemon:** The unit opens `daemon.env` as file 3, and `pulld start --secrets-file /dev/fd/3` reads and closes it. No process in the sandbox has the token in its environment.
  Do not add `EnvironmentFile=` to this unit, because Bubblewrap would keep the token in its own environment.
  The daemon prints a warning at start when another process in the sandbox holds the token. If your copy of the unit is older, copy it again. This unit needs Pulldemon 0.29.0 or later. An older version does not know `--secrets-file` and restarts again and again.

### Sign in again

If a login has ended, sign in again. For Claude Code:

```bash
pulldemon service login claude
```

For Codex, use `pulldemon service login codex`. The next job uses the new login. If the daemon had no login for that program before, restart it with `systemctl --user restart pulld-daemon.service`.

### If you copied this unit before

The new example keeps your own Claude and Codex folders out of the sandbox, and each repair gets a home folder of its own. If you copied an older one, replace it:

1. Update Pulldemon to 0.29.1 or later.
2. [Sign in for the daemon](#sign-in-for-the-daemon).
3. [Copy the unit again](#install-and-enable-the-unit), and repeat your own changes to it.
4. Restart it with `systemctl --user daemon-reload` and `systemctl --user restart pulld-daemon.service`.

### What each job may do

Each job with Claude Code, Codex or OpenCode gets a home folder and a settings folder of its own. The next job never sees them.
So a repair cannot leave a setting, a hook, a plugin, a skill or an instruction file for a later job.
The line `Environment=PULLD_OWN_LOGINS=1` in the unit turns this on. Use it only when the two login folders belong to the daemon alone, as in this guide.

A repair has a shell, so some limits stay:

- **It can read the login of its own program.** This is the login of the daemon, not your own. A repair with Codex can also change that login, because Codex saves a renewed login there.
- **The other files of the sandbox need util-linux 2.40 or later,** such as in Ubuntu 26.04 or Debian 13, and a Linux kernel with Landlock. On an older system, a repair can still open the login of the other program and the files of a job that runs at the same time.
- **Antigravity uses one folder for all jobs.** Do not add it to this unit.
- **Node.js through mise:** a repair may not find it, because the mise shims read your home folder. Put the folder of the real Node.js on `PATH`.

**Use repairs only for repositories that you trust.**

- **A review only reads.** The agent can only read the project files. It has no shell, no network tool and no MCP server. This is so for every review, also of your own pull requests.
- **An answer to a comment only reads too.** So does each job for a change from outside the repository, also a repair that you ask for.
- **Other trusted jobs keep a shell** when they may change files, run on a schedule, or use a brokered tool. A repair is one.

Codex reads files with shell commands, so the daemon does not use it for reviews. The daemon still uses Codex for repairs, and `pulldemon review` can still use it.
For reviews in the daemon, enable Claude Code, OpenCode or a local model. OpenCode needs a model for reviews: set `PULLD_OPENCODE_MODEL` to a `provider/model` name.
With `PULLD_OUTER_SANDBOX=1`, the daemon does not use Antigravity for reviews.
With `pulldemon service install`, `pulldemon status` shows which programs are not for reviews.

In a sandbox for each job, a review with Claude Code gets your Claude login file to read, and nothing else from your home folder. It cannot change the file. Claude Code outside the sandbox renews it before each review. A repair gets no login, because it has a shell.

With `PULLD_OUTER_SANDBOX=1`, all jobs run in one sandbox. A review then starts with all other files closed.
The agent program can open the project, the system folders and its own login. It cannot open the login of another program, the profile, or the files of another job.
Claude Code also cannot open your earlier sessions. OpenCode and Antigravity can, because they keep them beside the login.
The program can still see the command lines of other processes.
This also needs util-linux 2.40 and Landlock. The log of the daemon says if it works on your machine.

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

Three commands do not know this unit:

- `pulldemon status` cannot see into this sandbox. It says "No local Pulld daemon is running", also while the daemon runs. Use the two commands above instead.
- `pulldemon doctor` checks your own login, not the one of the daemon.
- `pulld init` can say that the background service cannot use a login. It means the service from `pulldemon service install`.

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
  --bind "$HOME/.local/share/pulld/agents/claude" "$HOME/.claude" \
  --bind "$HOME/.local/share/pulld/agents/codex" "$HOME/.codex" \
  -- /bin/sh -c 'ls -la "$HOME"; test ! -e "$HOME/.ssh" && test ! -e "$HOME/.config/gh" && test ! -e "$HOME/.config/pulld/daemon.env" && echo "SANDBOX_OK"'
```

Expected output ends with `SANDBOX_OK` and lists only `.claude`, `.codex` and `.config` inside `$HOME`.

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
  -e CLAUDE_CONFIG_DIR=/home/pulld/.claude \
  -v "$HOME/.local/share/pulld/agents/claude:/home/pulld/.claude" \
  -v "$HOME/.local/share/pulld/agents/codex:/home/pulld/.codex" \
  -e PULLD_OWN_LOGINS=1 \
  pulld-daemon:latest \
  start --profile /home/pulld/.config/pulld/profile.yaml
```

If your container runtime blocks nested `bwrap` user namespaces, `pulld start` exits with an error.
If you rely on the container itself for isolation, pass `-e PULLD_OUTER_SANDBOX=1`, and do not pass `--init`. The first process that `--init` adds would keep the values of `--env-file`.
To run per-job Docker isolation from a host daemon, pass `--sandbox docker --docker-image <image>`.
The image must include your chosen agent provider CLI.
For Claude, the image must also include `node` on its `PATH`. Pulldemon uses it to keep Claude inside the workspace, and stops the review without it.

Before you start Docker, make the two folders and [sign in for the daemon](#sign-in-for-the-daemon). Docker makes a missing folder as root, and then the daemon cannot use it.
Never mount host `~/.claude`, `~/.codex`, `~/.ssh`, `~/.config/gh`, repositories, or `daemon.env` into the container.

## Troubleshooting

- **`bwrap: setting up uid map: Permission denied`:** Confirm `NoNewPrivileges=yes` is omitted in the systemd unit. On Ubuntu 24.04, also [turn on the rule for Bubblewrap](../limits-and-failures.md#ubuntu-2404-blocks-the-sandbox).
- **`bwrap: Can't find source path …/agents/claude`:** One of the two login folders is missing. `pulldemon service login` makes both. Without a login, [make only the folders](#sign-in-for-the-daemon).
- **A job waits and never starts, and the log says nothing:** The daemon may have no login. Look for the login files:

  ```bash
  ls -l ~/.local/share/pulld/agents/claude/.credentials.json ~/.local/share/pulld/agents/codex/auth.json
  ```

  If the file of your program is missing, [sign in again](#sign-in-again).
- **`Claude authentication failed. Run claude auth login, then retry.`** or **`Codex authentication failed. Run codex login, then retry.`:** The login of the daemon has ended. These commands sign in you, not the daemon. [Sign in again](#sign-in-again) for the daemon instead.
- **`bwrap: execvp pulld: No such file or directory`:** Add `--ro-bind` for the directory containing your `node` and `pulld` binaries and include it in `Environment=PATH=...`.
- **Auth permission errors in Docker:** Match container UID and GID to your host user (`id -u` and `id -g`) so the container can refresh CLI auth files.
- **DNS resolution failures inside `bwrap`:** Keep `--ro-bind-try /run/systemd/resolve /run/systemd/resolve` and `--ro-bind /etc /etc` so `/etc/resolv.conf` remains readable.
