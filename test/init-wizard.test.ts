import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { parse as parseYaml } from 'yaml'
import {
  buildGuidedProfileYaml,
  discoverLocalSkills,
  HOST_ONLY_SKILL_NAMES,
} from '../src/init-wizard.ts'
import { parseDaemonProfile } from '../src/profile.ts'

const tempDirs: string[] = []

afterEach(async () => {
  while (tempDirs.length > 0)
    await rm(tempDirs.pop()!, { recursive: true, force: true })
})

async function createSkill(baseDir: string, relDir: string, content: string): Promise<string> {
  const dir = join(baseDir, relDir)
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'SKILL.md'), content, 'utf8')
  return dir
}

describe('init-wizard local skill discovery and guided profile generation', () => {
  it('discovers skills across claude/agents/codex roots, flags host-only skills, deduplicates symlinks, and blocks symlinks escaping $HOME', async () => {
    const home = await mkdtemp(join(tmpdir(), 'pulld-init-home-'))
    const outside = await mkdtemp(join(tmpdir(), 'pulld-init-outside-'))
    tempDirs.push(home, outside)

    // Craft skills across depth 1 and depth 2
    const tsPatternsDir = await createSkill(
      home,
      join('.claude', 'skills', 'ts-design-patterns'),
      '---\nname: ts-design-patterns\ndescription: TypeScript design principles.\n---\n# TS Patterns\n',
    )
    await createSkill(
      home,
      join('.agents', 'skills', 'nested-group', 'vue-best-practices'),
      '---\nname: vue-best-practices\ndescription: Vue 3 typing rules.\n---\n',
    )
    await createSkill(
      home,
      join('.codex', 'skills', 'unit-tests'),
      '# Unit Tests\nWrite behavior-focused unit tests.\n',
    )

    // Symlink inside $HOME pointing to an already-discovered skill should deduplicate cleanly
    await mkdir(join(home, '.agents', 'skills'), { recursive: true })
    await symlink(tsPatternsDir, join(home, '.agents', 'skills', 'ts-design-patterns-link'))

    // Symlink pointing OUTSIDE $HOME must be ignored
    const escapedSkillDir = await createSkill(
      outside,
      'escaped-skill',
      '---\nname: escaped-skill\ndescription: Should never be discovered.\n---\n',
    )
    await symlink(escapedSkillDir, join(home, '.claude', 'skills', 'escaped-link'))

    // Host-orchestration skills (by dir name and by frontmatter name)
    for (const hostName of ['pr', 'hogwild', 'take-ownership', 'email-triage', 'browser', 'harlan-github-agent']) {
      await createSkill(
        home,
        join('.claude', 'skills', hostName),
        `---\nname: ${hostName}\ndescription: Host-only orchestration skill.\n---\n`,
      )
    }
    await createSkill(
      home,
      join('.codex', 'skills', 'custom-alias'),
      '---\nname: email-triage\ndescription: Alias to host-only skill.\n---\n',
    )

    const result = await discoverLocalSkills(home)

    const craftNames = result.craftSuggestions.map(s => s.name)
    expect(craftNames).toEqual(['ts-design-patterns', 'unit-tests', 'vue-best-practices'])
    expect(craftNames).not.toContain('escaped-skill')
    for (const hostName of HOST_ONLY_SKILL_NAMES)
      expect(craftNames).not.toContain(hostName)

    const excludedNames = result.excludedHostOnly.map(s => s.name)
    expect(excludedNames).toContain('pr')
    expect(excludedNames).toContain('hogwild')
    expect(excludedNames).toContain('take-ownership')
    expect(excludedNames).toContain('email-triage')
    expect(excludedNames).toContain('browser')
    expect(excludedNames).toContain('harlan-github-agent')
    expect(result.excludedHostOnly.every(s => s.hostOnly)).toBe(true)
    expect(result.craftSuggestions.every(s => !s.hostOnly)).toBe(true)
  })

  it('generates laptop and server profile YAML with skills: [] by default and strict opt-in for craft skills only', () => {
    const laptopYaml = buildGuidedProfileYaml({
      mode: 'laptop',
      relayUrl: 'https://pulld-relay.alice.workers.dev/',
      statuses: [
        { kind: 'claude', id: 'claude', ready: true },
        { kind: 'codex', id: 'codex', ready: true },
        { kind: 'opencode', id: 'opencode', ready: false },
      ],
    })

    const parsedLaptop = parseYaml(laptopYaml) as {
      mode: string
      relayUrl: string
      driverOrder: string[]
      skills: string[]
      lanes: {
        review: { maxConcurrency: number, allowMcps: boolean, skills: string[] }
        patch: { maxConcurrency: number, maxJobsPerDay: number, minPriorityWhenDegraded: number, skills: string[] }
      }
    }

    expect(parsedLaptop.mode).toBe('laptop')
    expect(parsedLaptop.relayUrl).toBe('https://pulld-relay.alice.workers.dev')
    expect(parsedLaptop.driverOrder).toEqual(['claude', 'codex'])
    expect(parsedLaptop.skills).toEqual([])
    expect(parsedLaptop.lanes.review).toEqual({
      maxConcurrency: 2,
      allowMcps: false,
      skills: [],
    })
    expect(parsedLaptop.lanes.patch).toEqual({
      maxConcurrency: 1,
      maxJobsPerDay: 4,
      minPriorityWhenDegraded: 50,
      skills: [],
    })
    // Must parse cleanly with DaemonProfile parser and preserve mode, relayUrl, and lanes
    const laptopProfileRes = parseDaemonProfile(parsedLaptop)
    expect(laptopProfileRes._tag).toBe('Ok')
    if (laptopProfileRes._tag === 'Ok') {
      expect(laptopProfileRes.value.mode).toBe('laptop')
      expect(laptopProfileRes.value.relayUrl).toBe('https://pulld-relay.alice.workers.dev')
      expect(laptopProfileRes.value.lanes?.review).toEqual({
        maxConcurrency: 2,
        allowMcps: false,
        skills: [],
      })
      expect(laptopProfileRes.value.lanes?.patch).toEqual({
        maxConcurrency: 1,
        maxJobsPerDay: 4,
        minPriorityWhenDegraded: 50,
        skills: [],
      })
    }

    const serverYaml = buildGuidedProfileYaml({
      mode: 'server',
      includeSkills: [
        '/home/alice/.claude/skills/ts-design-patterns',
        '/home/alice/.claude/skills/pr',
        '/home/alice/.claude/skills/hogwild',
      ],
    })

    const parsedServer = parseYaml(serverYaml) as {
      mode: string
      relayUrl?: string
      skills: string[]
      lanes: {
        review: { maxConcurrency: number, allowMcps: boolean, skills: string[] }
        patch: { maxConcurrency: number, maxJobsPerDay: number, minPriorityWhenDegraded: number, skills: string[] }
      }
    }

    expect(parsedServer.mode).toBe('server')
    expect(parsedServer.relayUrl).toBeUndefined()
    expect(parsedServer.skills).toEqual([])
    expect(parsedServer.lanes.review).toEqual({
      maxConcurrency: 3,
      allowMcps: false,
      skills: [],
    })
    expect(parsedServer.lanes.patch).toEqual({
      maxConcurrency: 2,
      maxJobsPerDay: 10,
      minPriorityWhenDegraded: 50,
      skills: ['/home/alice/.claude/skills/ts-design-patterns'],
    })
    const serverProfileRes = parseDaemonProfile(parsedServer)
    expect(serverProfileRes._tag).toBe('Ok')
    if (serverProfileRes._tag === 'Ok') {
      expect(serverProfileRes.value.mode).toBe('server')
      expect(serverProfileRes.value.lanes?.review).toEqual({
        maxConcurrency: 3,
        allowMcps: false,
        skills: [],
      })
      expect(serverProfileRes.value.lanes?.patch?.skills).toEqual(['/home/alice/.claude/skills/ts-design-patterns'])
      expect(serverProfileRes.value.lanes?.patch?.maxJobsPerDay).toBe(10)
    }

    // review-only mode uses laptop machine mode, restricts allowedLanes to review, pauses patch lane, and caps patch jobs at 0
    const reviewOnlyYaml = buildGuidedProfileYaml({
      mode: 'review-only',
      relayUrl: 'https://pulld-relay.alice.workers.dev',
    })
    const parsedReviewOnly = parseYaml(reviewOnlyYaml) as {
      mode: string
      allowedLanes: string[]
      skills: string[]
      lanes: {
        review: { maxConcurrency: number, allowMcps: boolean, skills: string[] }
        patch: { paused?: boolean, maxConcurrency: number, maxJobsPerDay: number, minPriorityWhenDegraded: number, skills: string[] }
      }
    }
    expect(parsedReviewOnly.mode).toBe('laptop')
    expect(parsedReviewOnly.allowedLanes).toEqual(['review'])
    expect(parsedReviewOnly.skills).toEqual([])
    expect(parsedReviewOnly.lanes.review).toEqual({
      maxConcurrency: 2,
      allowMcps: false,
      skills: [],
    })
    expect(parsedReviewOnly.lanes.patch).toEqual({
      paused: true,
      maxConcurrency: 1,
      maxJobsPerDay: 0,
      minPriorityWhenDegraded: 50,
      skills: [],
    })
    const reviewOnlyProfileRes = parseDaemonProfile(parsedReviewOnly)
    expect(reviewOnlyProfileRes._tag).toBe('Ok')
    if (reviewOnlyProfileRes._tag === 'Ok') {
      expect(reviewOnlyProfileRes.value.mode).toBe('laptop')
      expect(reviewOnlyProfileRes.value.allowedLanes).toEqual(['review'])
      expect(reviewOnlyProfileRes.value.lanes?.review).toEqual({
        maxConcurrency: 2,
        allowMcps: false,
        skills: [],
      })
      expect(reviewOnlyProfileRes.value.lanes?.patch).toEqual({
        paused: true,
        maxConcurrency: 1,
        maxJobsPerDay: 0,
        minPriorityWhenDegraded: 50,
        skills: [],
      })
    }
  })
})
