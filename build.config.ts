import { execFileSync } from 'node:child_process'
import { defineBuildConfig } from 'obuild/config'

let buildingActionBundle = false

/** The day of the commit, so that the same commit always gives the same build. */
const releasedAt = new Date(Number(execFileSync('git', ['show', '-s', '--format=%ct', 'HEAD'], { encoding: 'utf8' })) * 1000).toISOString().slice(0, 10)

export default defineBuildConfig({
  entries: [
    {
      type: 'bundle',
      input: [
        './src/index.ts',
        './src/cli.ts',
        './src/protocol.ts',
        './src/profile.ts',
        './src/daemon.ts',
        './src/drivers/index.ts',
        './src/publisher.ts',
        './src/github.ts',
        './src/presets/index.ts',
        './src/tools.ts',
        './src/automation.ts',
        './src/automations/index.ts',
      ],
      dts: false,
    },
    {
      type: 'bundle',
      input: './src/action-entry.ts',
      dts: false,
      minify: true,
      license: false,
    },
  ],
  hooks: {
    rolldownConfig(config) {
      const inputs = Array.isArray(config.input)
        ? config.input
        : typeof config.input === 'string'
          ? [config.input]
          : Object.values(config.input ?? {})
      buildingActionBundle = inputs.length === 1 && inputs[0]?.endsWith('action-entry.ts') === true
      if (buildingActionBundle) {
        // Inline `yaml` so GitHub Actions boots dist/action.mjs with zero npm install.
        config.external = [/^node:/]
      }
      else {
        config.transform = { ...config.transform, define: { ...config.transform?.define, PULLDEMON_RELEASED_AT: JSON.stringify(releasedAt) } }
      }
    },
    rolldownOutput(output) {
      if (buildingActionBundle) {
        output.entryFileNames = 'action.mjs'
        output.codeSplitting = false
      }
      else {
        // Preparation can run below node_modules. Automatic chunks keep CLI startup out of library imports.
        output.codeSplitting = { groups: [] }
      }
    },
  },
})
