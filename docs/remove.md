# Remove Pulldemon completely

`npx pulldemon review` adds no settings and no background service. npm keeps a copy in its cache, and that is all.

<<<<<<< HEAD
Follow these steps only if you watched repositories, connected GitHub or installed a background service.
=======
Follow these steps only if you connected GitHub, or installed the background service or the Claude Code plugin.
>>>>>>> docs/claude-login

## On your machine

First stop the services. This works on Linux and macOS.

```bash
npx pulldemon watch --uninstall
npx pulldemon service uninstall
```

Then delete the settings, the keys and the local history.

```bash
rm -r ~/.config/pulld ~/.local/state/pulld
```

On macOS, also delete the logs.

```bash
rm -r ~/Library/Logs/pulld
```

If you installed the command globally, remove it.

```bash
npm uninstall --global pulldemon
```

If you added the review skill to a project, delete its `pulld-review` folder from that project.

If you installed the Claude Code plugin, remove it.

```bash
claude plugin uninstall pulldemon@pulldemon
claude plugin marketplace remove pulldemon
```

## On GitHub

1. Delete the workflow files that start with `pulld` in `.github/workflows/`, and `.pulld.yaml`.
2. In the repository, open **Settings**, then **Secrets and variables**, then **Actions**. Delete each name that starts with `PULLD_`.
3. If you made your own GitHub App, uninstall it from the repository. Then delete the App.
4. If you ran `pulldemon login`, open your [authorized apps](https://github.com/settings/applications). Revoke Pulldemon.
5. Delete the labels that start with `pulld:` if you do not want them.

Old review comments stay on your pull requests. Delete them there if you want to.

## On our relay

We delete the details of a finished review after 24 hours. You do not need to ask.
We do not delete the name of your computer and your GitHub account number yet.
See [where your code goes](where-your-code-goes.md).
