import type { EventListenChild, EventStreamProblem, PullRequestEvent, WatchEventTarget } from '../src/watch/events.ts'
import { EventEmitter } from 'node:events'
import { describe, expect, it } from 'vitest'
import {
  classifyEventListenFailure,
  createPullRequestEventStream,
  isGitHubPullRequestUrl,
  parsePullRequestEvent,
  WATCH_EVENT_TYPES,
} from '../src/watch/events.ts'

class FakeChild extends EventEmitter {
  stdout = new EventEmitter()
  stderr = new EventEmitter()
  killed: string[] = []

  kill(signal?: NodeJS.Signals | number): boolean {
    this.killed.push(String(signal ?? 'SIGTERM'))
    this.emit('close', null, signal ?? 'SIGTERM')
    return true
  }
}

function target(number: number, url = `https://github.com/acme/app/pull/${number}`): WatchEventTarget {
  return { repository: 'acme/app', number, url }
}

describe('gh event listen helpers', () => {
  it.each([
    ['https://github.com/acme/app/pull/12', true],
    ['https://github.com/my-org/my.repo_1/pull/999', true],
    ['https://ghe.example.com/acme/app/pull/12', false],
    ['http://github.com/acme/app/pull/12', false],
    ['https://github.com/acme/app/issues/12', false],
    ['https://github.com/acme/app/pull/12/files', false],
  ])('validates github.com pull request URL %s -> %s', (url, expected) => {
    expect(isGitHubPullRequestUrl(url)).toBe(expected)
  })

  it('parses supported CloudEvent lines and ignores unrelated or malformed lines', () => {
    const pr = target(42)
    expect(parsePullRequestEvent(JSON.stringify({
      id: 'evt-1',
      type: 'com.github.pull_request.head.changed.v1',
      data: { api_url: 'https://api.github.com/repos/acme/app/pulls/42' },
    }), pr)).toEqual({
      id: 'evt-1',
      type: 'com.github.pull_request.head.changed.v1',
      repository: 'acme/app',
      number: 42,
      url: pr.url,
      apiUrl: 'https://api.github.com/repos/acme/app/pulls/42',
    })

    expect(parsePullRequestEvent(JSON.stringify({
      type: 'com.github.pull_request.comment.created.v1',
      data: {},
    }), pr)).toBeUndefined()
    expect(parsePullRequestEvent('not json', pr)).toBeUndefined()
    expect(parsePullRequestEvent('   ', pr)).toBeUndefined()
  })

  it.each([
    ['missing gh binary', '', 'ENOENT', 'Unsupported'],
    ['older gh without event command', 'unknown command "event" for "gh"', undefined, 'Unsupported'],
    ['account without preview access', 'HTTP 403: Event subscriptions are not enabled for this account (EventSubscription.not_enabled)', undefined, 'Unsupported'],
    ['subscription cap', 'HTTP 429: too many subscriptions for this account', undefined, 'RateLimited'],
    ['transient disconnect', 'EOF reading event stream', undefined, 'Transient'],
  ])('classifies %s as %s', (_label, stderr, code, tag) => {
    expect(classifyEventListenFailure(stderr, code)._tag).toBe(tag)
  })
})

describe('createPullRequestEventStream', () => {
  it('spawns gh event listen for open github.com PRs, parses chunked events, and stops closed PRs', () => {
    const spawned: { command: string, args: readonly string[], child: FakeChild }[] = []
    const events: PullRequestEvent[] = []
    const stream = createPullRequestEventStream({
      onEvent: event => events.push(event),
      spawn: (command, args) => {
        const child = new FakeChild()
        spawned.push({ command, args, child })
        return child as unknown as EventListenChild
      },
    })

    stream.sync([target(1), target(2, 'https://ghe.example.com/acme/app/pull/2')])
    expect(spawned).toHaveLength(1)
    expect(spawned[0]!.command).toBe('gh')
    expect(spawned[0]!.args).toEqual([
      'event',
      'listen',
      '--follow',
      '--resource',
      'https://github.com/acme/app/pull/1',
      '--event',
      WATCH_EVENT_TYPES.join(','),
    ])

    const line = JSON.stringify({
      id: 'evt-9',
      type: 'com.github.pull_request.head.changed.v1',
      data: { api_url: 'https://api.github.com/repos/acme/app/pulls/1' },
    })
    spawned[0]!.child.stdout.emit('data', line.slice(0, 20))
    expect(events).toEqual([])
    spawned[0]!.child.stdout.emit('data', `${line.slice(20)}\n`)
    expect(events).toEqual([{
      id: 'evt-9',
      type: 'com.github.pull_request.head.changed.v1',
      repository: 'acme/app',
      number: 1,
      url: 'https://github.com/acme/app/pull/1',
      apiUrl: 'https://api.github.com/repos/acme/app/pulls/1',
    }])

    // Closing PR #1 stops its subprocess.
    stream.sync([])
    expect(spawned[0]!.child.killed).toEqual(['SIGTERM'])
  })

  it('caps concurrent listeners and frees slots when a PR closes', () => {
    const children: FakeChild[] = []
    const stream = createPullRequestEventStream({
      onEvent: () => {},
      maxListeners: 2,
      spawn: () => {
        const child = new FakeChild()
        children.push(child)
        return child as unknown as EventListenChild
      },
    })

    stream.sync([target(1), target(2), target(3)])
    expect(children).toHaveLength(2)

    stream.sync([target(2), target(3)])
    expect(children[0]!.killed).toEqual(['SIGTERM'])
    expect(children).toHaveLength(3)

    stream.close()
    expect(children[1]!.killed).toEqual(['SIGTERM'])
    expect(children[2]!.killed).toEqual(['SIGTERM'])
  })

  it('disables itself cleanly when the account lacks Event Streams access', () => {
    const children: FakeChild[] = []
    const problems: EventStreamProblem[] = []
    const stream = createPullRequestEventStream({
      onEvent: () => {},
      onProblem: problem => problems.push(problem),
      spawn: () => {
        const child = new FakeChild()
        children.push(child)
        return child as unknown as EventListenChild
      },
    })

    stream.sync([target(1), target(2)])
    expect(children).toHaveLength(2)

    children[0]!.stderr.emit('data', 'Event subscriptions are not enabled for this account\n')
    children[0]!.emit('close', 1, null)

    expect(problems).toEqual([{ _tag: 'Unsupported', reason: 'GitHub Event Streams is not enabled for this account.' }])
    expect(children[1]!.killed).toEqual(['SIGTERM'])

    // Later sync calls spawn nothing once unsupported.
    stream.sync([target(3)])
    expect(children).toHaveLength(2)
  })

  it('backs off after a transient disconnect instead of respawning immediately', () => {
    let clock = 1_000
    const children: FakeChild[] = []
    const stream = createPullRequestEventStream({
      onEvent: () => {},
      reconnectBackoffMs: 60_000,
      now: () => clock,
      spawn: () => {
        const child = new FakeChild()
        children.push(child)
        return child as unknown as EventListenChild
      },
    })

    stream.sync([target(1)])
    expect(children).toHaveLength(1)
    children[0]!.stderr.emit('data', 'connection reset\n')
    children[0]!.emit('close', 1, null)

    clock += 10_000
    stream.sync([target(1)])
    expect(children).toHaveLength(1)

    clock += 50_000
    stream.sync([target(1)])
    expect(children).toHaveLength(2)
    stream.close()
  })
})
