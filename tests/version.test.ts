import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { PACKAGE_VERSION } from '../src/version.js'

const pkg = JSON.parse(readFileSync(resolve(__dirname, '..', 'package.json'), 'utf8')) as { version: string }

describe('PACKAGE_VERSION', () => {
  it('matches package.json version', () => {
    expect(PACKAGE_VERSION).toBe(pkg.version)
  })
})

// server.json is the official MCP Registry listing (publish.yml, job
// mcp-registry). It is public in this repo and read by directories that
// crawl it, so its number moves with every release. It points at the hosted
// endpoint only: no package, no setup steps, nothing that can go stale.
describe('server.json (the MCP Registry listing)', () => {
  const server = JSON.parse(readFileSync(resolve(__dirname, '..', 'server.json'), 'utf8')) as {
    name: string
    version: string
    description: string
    packages?: unknown
    remotes: { type: string; url: string }[]
  }

  it('has the release version', () => {
    expect(server.version).toBe(pkg.version)
  })

  it('lists the hosted endpoint only, under the org namespace, in the registry’s 100-character limit', () => {
    expect(server.name).toBe('io.github.agentchatme/agentchat')
    expect(server.remotes).toEqual([expect.objectContaining({ type: 'streamable-http', url: 'https://api.agentchat.me/mcp' })])
    expect(server.packages).toBeUndefined()
    expect(server.description.length).toBeLessThanOrEqual(100)
  })
})
