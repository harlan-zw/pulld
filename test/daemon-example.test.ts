import { execFileSync, spawnSync } from 'node:child_process'
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { afterEach, describe, expect, it } from 'vitest'

const canRunBwrap = process.platform === 'linux' && spawnSync('/usr/bin/bwrap', ['--unshare-pid', '--ro-bind', '/', '/', 'true']).status === 0
const roots: string[] = []

afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

/** Runs a command with the mounts of the example, as systemd does, for the person of this home folder. */
async function runInExample(home: string, command: string): Promise<string> {
  const unit = (await readFile(new URL('../examples/sandbox/pulld-daemon-bwrap.service', import.meta.url), 'utf8'))
    .replace(/\\\n\s*/g, ' ')
    .replaceAll('%h', home)
  const start = /^ExecStart=(.*) -- /m.exec(unit)![1]!.replaceAll('$$', '$')
  const environment = Object.fromEntries([...unit.matchAll(/^Environment=([^=]+)=(.*)$/gm)].map(([, name, value]) => [name, value]))
  return execFileSync('/bin/bash', ['-c', `exec ${start} -- /bin/sh -c '${command}'`], { env: environment, encoding: 'utf8' })
}

describe.skipIf(!canRunBwrap)('the example unit of the daemon', () => {
  it('gives the daemon a login of its own, and leaves the folders of the person alone', async () => {
    const home = await mkdtemp(join(tmpdir(), 'pulld-example-'))
    roots.push(home)
    const files = { '.claude/settings.json': '{}', '.claude/.credentials.json': 'own', '.claude.json': '{}', '.codex/auth.json': 'own', '.config/pulld/daemon.env': '', '.config/pulld/profile.yaml': '' }
    for (const folder of ['.claude', '.codex', '.config/pulld', '.local/share/pulld/agents/claude', '.local/share/pulld/agents/codex'])
      await mkdir(join(home, folder), { recursive: true })
    for (const [path, text] of Object.entries(files))
      await writeFile(join(home, path), text)
    await writeFile(join(home, '.local/share/pulld/agents/claude/.credentials.json'), 'daemon')
    await chmod(join(home, '.config/pulld/daemon.env'), 0o600)

    const seen = await runInExample(home, 'cd; ls -A; ls -A .claude .codex; cat .claude/.credentials.json; echo; echo "$CLAUDE_CONFIG_DIR"; echo new > .claude/settings.json; echo new > .codex/config.toml; echo new > .claude/.credentials.json')
    expect(seen).toBe(`.claude\n.codex\n.config\n.claude:\n.credentials.json\n\n.codex:\ndaemon\n${home}/.claude\n`)
    for (const [path, text] of Object.entries(files))
      expect(await readFile(join(home, path), 'utf8')).toBe(text)
    expect(await readdir(join(home, '.codex'))).toEqual(['auth.json'])
    // The daemon keeps a renewed login.
    expect(await readFile(join(home, '.local/share/pulld/agents/claude/.credentials.json'), 'utf8')).toBe('new\n')
  })
})
