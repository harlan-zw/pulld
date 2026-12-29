import { spawnSync } from 'node:child_process'

export const security = (...args: string[]): string => spawnSync('security', args, { encoding: 'utf8' }).stdout

/** macOS shows this program when it asks for a password. */
export const hasPasswordWindow = (): boolean => spawnSync('pgrep', ['-x', 'SecurityAgent']).status === 0

/** Makes an empty Keychain the default one, because a test cannot know the password of the real one. */
export function useOwnKeychain() {
  const name = 'pulldemon-test.keychain-db'
  const password = 'test only'
  const quoted = (text: string) => [...text.matchAll(/"([^"]+)"/g)].map(match => match[1]!)
  const [before] = quoted(security('default-keychain'))
  const listed = quoted(security('list-keychains'))
  security('create-keychain', '-p', password, name)
  security('set-keychain-settings', name)
  security('list-keychains', '-s', name, ...listed)
  security('default-keychain', '-s', name)
  return {
    lock: () => security('lock-keychain', name),
    unlock: () => security('unlock-keychain', '-p', password, name),
    remove: () => {
      security('default-keychain', '-s', before!)
      security('list-keychains', '-s', ...listed)
      security('delete-keychain', name)
    },
  }
}
