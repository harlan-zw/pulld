/**
 * Measures /pulldemon:left on real pull requests with known answers.
 *
 *   node scripts/left-bench.ts run theme-editor [--model opus]   one Claude run, on your own plan
 *   node scripts/left-bench.ts score                             every wrong "gone", then the totals
 *
 * Answers are saved in .data/left-bench, so scoring costs nothing.
 */
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import process from 'node:process'

type Answer = 'gone' | 'still there' | 'cannot tell'
interface Case { answer: Answer | 'either', saidFixed: boolean, problem: string, proof: string, link: string, find: string }
interface Pull { id: string, url: string, commit: string, time?: string, cases: Case[] }

const folder = resolve('.data/left-bench')
const { pulls } = JSON.parse(readFileSync('test/fixtures/left/cases.json', 'utf8')) as { pulls: Pull[] }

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
  mkdirSync(folder, { recursive: true })
  const name = `${pull?.id ?? url.replace(/\W+/g, '-')}.${model}`
  writeFileSync(join(folder, `${name}.json`), result.stdout)
  const { result: answer, num_turns: turns, duration_ms: time, permission_denials: denied } = JSON.parse(result.stdout) as { result: string, num_turns: number, duration_ms: number, permission_denials: unknown[] }
  writeFileSync(join(folder, `${name}.md`), `${answer}\n`)
  process.stdout.write(`${answer}\n\n[${turns} turns, ${Math.round(time / 1000)} s, ${denied.length} refused commands]\n`)
}

/** The list items under each heading of an answer. */
function read(text: string): { answer: Answer, text: string }[] {
  const items: { answer: Answer, text: string }[] = []
  let section: Answer | undefined
  for (const line of text.split('\n')) {
    const heading = line.match(/^\*\*(Still there|Cannot tell|Gone)\*\*/)
    if (heading)
      section = heading[1]!.toLowerCase() as Answer
    else if (/^\*\*Next/.test(line))
      section = undefined
    else if (section && /^\s*(?:\d+\.|-)\s/.test(line))
      items.push({ answer: section, text: line })
    else if (section && line.trim() && items.length)
      items.at(-1)!.text += ` ${line.trim()}`
  }
  return items
}

function score(): void {
  const totals = { wrongGone: 0, stillThere: 0, saidFixed: 0, wrongSaidFixed: 0, foundGone: 0, gone: 0, unsure: 0, look: 0 }
  for (const file of readdirSync(folder).filter(name => name.endsWith('.md'))) {
    const pull = pulls.find(item => file.startsWith(`${item.id}.`))
    if (!pull)
      continue
    const items = read(readFileSync(join(folder, file), 'utf8'))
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
if (command === 'run' && target)
  run(target, model)
else if (command === 'score' && existsSync(folder))
  score()
else
  process.stdout.write('Use: run <case or link> [--model name], or score after a run\n')
