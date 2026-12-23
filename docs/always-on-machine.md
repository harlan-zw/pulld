# Run Pulldemon on a machine that stays on

Put Pulldemon on a small server or a spare computer, and get reviews while your laptop sleeps.

You need about 15 minutes, a machine with Ubuntu 24.04 or later, and your own Claude plan.

**The machine will hold your GitHub login and your Claude login.** Use one that only you can open. Do not share the user account.

## 1. Make a normal user

Pulldemon does not use your Claude login as root. If you already have a normal user, sign in with it and go to step 2.

```bash
adduser reviews
usermod --append --groups sudo reviews
```

Now sign out. Sign in again as that user, with `ssh reviews@your-server`. Do not use `su`, because background services need a full sign-in.

## 2. Install the tools

```bash
sudo apt update
sudo apt install --yes bubblewrap git gh curl
curl -fsSL https://deb.nodesource.com/setup_24.x | sudo bash -
sudo apt install --yes nodejs
curl -fsSL https://claude.ai/install.sh | bash
```

On Ubuntu 24.04, let Bubblewrap run. Newer versions do not need this step.

```bash
sudo apt install --yes apparmor-profiles
sudo ln -s /usr/share/apparmor/extra-profiles/bwrap-userns-restrict /etc/apparmor.d/bwrap
sudo systemctl reload apparmor
```

Open a new session, so that your terminal finds `claude`. Then install Pulldemon.

```bash
sudo npm install --global pulldemon
```

## 3. Sign in

Both commands print an address. Open it on your own computer.

```bash
gh auth login
claude auth login
```

## 4. Test one review

Use the address of an open pull request of your own. Nothing is posted.

```bash
pulldemon review https://github.com/owner/repo/pull/123
```

If this fails, run `pulldemon doctor`. Fix that before you go on.

## 5. Turn it on

```bash
pulldemon watch owner/repo --install
sudo loginctl enable-linger "$USER"
```

The second command keeps Pulldemon running after you sign out, and after a restart.

## 6. Check it

Sign out. Push a commit to a pull request, and wait a few minutes for the comment.
Then sign in again and ask what happened.

```bash
pulldemon status
```

## Keep it healthy

- **Update it:** run `sudo npm install --global pulldemon@latest`, then `pulldemon watch --install`.
- **If a login ends:** `status` says so. Sign in again with the command that it names.
- **Stop it:** run `pulldemon watch --uninstall`. Then [remove the rest](remove.md).
