'use strict'

// Explicit experiment override. Normal startup retains the production registry.
// Existing client menus accept IDs 0..4, so keep that complete set in test files.
const fs = require('fs')
const path = require('path')
const crypto = require('crypto')
const {createRegistry, defaults} = require('./scenario-registry')

module.exports = function loadExperimentScenarios(env = process.env) {
  if (!env.CORELINK_EXPERIMENT_SCENARIOS) return {
    registry: defaults, provenance: {mode: 'production-defaults',
      sha256: crypto.createHash('sha256').update(fs.readFileSync(require.resolve('./scenarios.json'))).digest('hex')}
  }
  const file = path.resolve(env.CORELINK_EXPERIMENT_SCENARIOS)
  const raw = fs.readFileSync(file)
  if (raw.length > 256 * 1024) throw new Error('Experiment scenario file exceeds 256 KiB')
  const definitions = JSON.parse(raw.toString('utf8'))
  const registry = createRegistry(definitions)
  if (definitions.length !== 5 || ![0, 1, 2, 3, 4].every(registry.has))
    throw new Error('Experiment scenarios must define exactly the client-compatible IDs 0..4')
  return {registry, provenance: {
    mode: 'experiment', sha256: crypto.createHash('sha256').update(raw).digest('hex'),
    profiles: definitions.map(p => ({id: p.id, name: p.name, periodSeconds: p.periodSeconds}))
  }}
}
