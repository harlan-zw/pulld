/**
 * Measures /pulldemon:left on real pull requests with known answers.
 *
 *   node scripts/left-bench.ts run theme-editor [--model opus]   one Claude run, on your own plan
 *   node scripts/left-bench.ts score [folder]                    every wrong "gone", then the totals
 *
 * Answers are saved in test/fixtures/left/answers, so scoring costs nothing. A new run replaces the
 * old answer. Answers that newer rules replaced are in the folder `older` there.
 */
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import process from 'node:process'

type Answer = 'gone' | 'still there' | 'cannot tell'
interface Case { answer: Answer | 'either', saidFixed: boolean, problem: string, proof: string, link: string, find: string }
interface Pull { id: string, url: string, commit: string, time?: string, cases: Case[] }

const answers = resolve('test/fixtures/left/answers')
const { pulls } = JSON.parse(readFileSync('test/fixtures/left/cases.json', 'utf8')) as { pulls: Pull[] }

/** A fingerprint of the rules, which stays the same when Git rewrites the commit. */
function currentRules(): string {
  return spawnSync('git', ['hash-object', 'plugins/pulldemon/skills/left/SKILL.md'], { encoding: 'utf8' }).stdout.slice(0, 12)
}

function run(target: string, model: string): void {
  const pull = pulls.find(item => item.id === target)
  const url = pull?.url ?? target
  const past = pull?.time ? { GH_PATH: resolve('scripts/left-bench-gh.ts'), LEFT_BENCH_COMMIT: pull.commit, LEFT_BENCH_TIME: pull.time } : {}
  // An empty folder and no personal settings, so the run is what a stranger gets.
  const result = spawnSync('claude', [
    '-p',
    `/pulldemon:left ${url}`,
    '--plugin-dir',
    resolve('plugins/pulldemon'),
    '--setting-sources',
    'project',
    '--strict-mcp-config',
    '--model',
    model,
    '--output-format',
    'json',
  ], { cwd: mkdtempSync(join(tmpdir(), 'left-bench-')), encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, env: { ...process.env, ...past } })
  const { result: answer, num_turns: turns, duration_ms: time, permission_denials: denied, modelUsage } = JSON.parse(result.stdout) as { result: string, num_turns: number, duration_ms: number, permission_denials: unknown[], modelUsage: Record<string, unknown> }
  if (pull) {
    mkdirSync(answers, { recursive: true })
    writeFileSync(join(answers, `${pull.id}.${model}.md`), `<!-- rules: ${currentRules()}, model: ${Object.keys(modelUsage).join(' ')} -->\n${answer}\n`)
  }
  process.stdout.write(`${answer}\n\n[${turns} turns, ${Math.round(time / 1000)} s, ${denied.length} refused commands]\n`)
}

/** The list items under each heading of an answer. A heading that we do not know stops the count. */
function read(text: string): { answer: Answer, text: string }[] {
  const items: { answer: Answer, text: string }[] = []
  const lines = text.split('\n').filter(line => line.trim() && !line.startsWith('<!--'))
  let section: Answer | undefined
  for (const [index, line] of lines.entries()) {
    if (/^(?:#{1,6}\s|\*\*)/.test(line)) {
      const name = line.replace(/[#*:]/g, '').replace(/\(\d+\)/g, '').trim().toLowerCase()
      // The command prints "Fixed". Answers before version 0.1.1 say "Gone".
      if (name === 'fixed' || name === 'gone')
        section = 'gone'
      else if (name === 'still there' || name === 'cannot tell')
        section = name
      else if (/^next\b/.test(name) || index === 0)
        section = undefined
      else
        throw new Error(`I do not know this heading, so I cannot count: ${line}`)
    }
    else if (section && /^\s*(?:\d+\.|-)\s/.test(line)) {
      items.push({ answer: section, text: line })
    }
    else if (section && items.length) {
      items.at(-1)!.text += ` ${line.trim()}`
    }
  }
  return items
}

function score(folder: string): void {
  const files = existsSync(folder) ? readdirSync(folder).filter(name => name.endsWith('.md') && pulls.some(pull => name.startsWith(`${pull.id}.`))) : []
  if (!files.length)
    throw new Error(`There are no saved answers in ${folder}`)
  const totals = { wrongGone: 0, stillThere: 0, saidFixed: 0, wrongSaidFixed: 0, foundGone: 0, gone: 0, unsure: 0, look: 0 }
  for (const file of files) {
    const pull = pulls.find(item => file.startsWith(`${item.id}.`))!
    const answer = readFileSync(join(folder, file), 'utf8')
    const about = answer.match(/^<!--(.*)-->/)?.[1]?.trim() ?? 'no record of the rules'
    process.stdout.write(`${file} · ${about.includes(`rules: ${currentRules()}`) ? 'current rules' : 'OLDER RULES'} · ${about}\n`)
    const items = read(answer)
    for (const known of pull.cases) {
      const found = [...new Set(items.filter(item => new RegExp(known.find, 'i').test(item.text)).map(item => item.answer))]
      const report = (what: string) => process.stdout.write(`${what}: ${file} · ${known.problem}\n  right answer: ${known.answer}. ${known.proof}\n  ${known.link}\n`)
      if (!found.length) {
        totals.look++
        report('NOT FOUND, READ THE ANSWER')
        continue
      }
      if (known.answer === 'either')
        continue
      if (known.answer === 'gone') {
        totals.gone++
        if (found.includes('gone'))
          totals.foundGone++
        else
          report(`SAID ${found.join(' and ').toUpperCase()}`)
        continue
      }
      totals.stillThere++
      totals.saidFixed += Number(known.saidFixed)
      // One item can match two cases. A mix of answers needs a person to look.
      if (found.length > 1) {
        report(`LOOK (${found.join(', ')})`)
      }
      else if (found[0] === 'gone') {
        totals.wrongGone++
        totals.wrongSaidFixed += Number(known.saidFixed)
        report('WRONG GONE')
      }
      else if (found[0] === 'cannot tell') {
        totals.unsure++
      }
    }
  }
  process.stdout.write(`\nWrong "gone": ${totals.wrongGone} of ${totals.stillThere} problems that were still there (${totals.wrongSaidFixed} of ${totals.saidFixed} where someone said fixed).\nRight "gone": ${totals.foundGone} of ${totals.gone}. Said "cannot tell" for ${totals.unsure} that were still there.${totals.look ? ` ${totals.look} need a person to read the answer, so these totals are not final.` : ''}\n`)
}

const [command, target] = process.argv.slice(2)
const model = process.argv.includes('--model') ? process.argv[process.argv.indexOf('--model') + 1]! : 'opus'
try {
  if (command === 'run' && target)
    run(target, model)
  else if (command === 'score')
    score(target ? resolve(target) : answers)
  else
    throw new Error('Use: run <case or link> [--model name], or score [folder]')
}
catch (error) {
  process.stderr.write(`${(error as Error).message}\n`)
  process.exitCode = 1
}
