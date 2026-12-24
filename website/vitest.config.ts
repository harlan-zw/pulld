import { defineConfig } from 'vitest/config'

export default defineConfig({
  // The parser names source maps that it does not ship, once for each of its files.
  logLevel: 'error',
  test: {
    // It imports a JSON file without saying so, which Node does not accept.
    server: { deps: { inline: [/@actions\//] } },
  },
})
