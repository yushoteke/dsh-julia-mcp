import assert from 'node:assert/strict'
import { readFile, mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import {
  apply,
  ensureKaimonRunning,
  ensureProjectAllowed,
  findJuliaProjectRoot,
  resolveKaimonPaths,
} from '../index.js'

function captureLogger() {
  const entries = { info: [], warn: [] }
  return {
    entries,
    logger: {
      info: (message) => entries.info.push(message),
      warn: (message, error) => entries.warn.push({ message, error }),
    },
  }
}

async function tempDir(t, prefix = 'dsh-julia-mcp-') {
  const directory = await mkdtemp(path.join(os.tmpdir(), prefix))
  t.after(() => rm(directory, { recursive: true, force: true }))
  return directory
}

test('resolves Kaimon paths from environment overrides', () => {
  const paths = resolveKaimonPaths({
    HOME: '/home/ada',
    KAIMON_CONFIG_DIR: '/kaimon/config',
    KAIMON_CACHE_DIR: '/kaimon/cache',
  }, 'linux')

  assert.deepEqual(paths, {
    home: '/home/ada',
    platform: 'linux',
    configDir: '/kaimon/config',
    cacheDir: '/kaimon/cache',
    configPath: '/kaimon/config/config.json',
    projectsPath: '/kaimon/config/projects.json',
    autostartLog: '/kaimon/cache/dsh-autostart.log',
  })
})

test('resolves XDG defaults when Kaimon-specific overrides are absent', () => {
  const paths = resolveKaimonPaths({
    HOME: '/home/ada',
    XDG_CONFIG_HOME: '/home/ada/.config-custom',
    XDG_CACHE_HOME: '/home/ada/.cache-custom',
  }, 'linux')

  assert.equal(paths.configDir, '/home/ada/.config-custom/kaimon')
  assert.equal(paths.cacheDir, '/home/ada/.cache-custom/kaimon')
})

test('finds the nearest ancestor with a Julia Project.toml', async (t) => {
  const root = await tempDir(t)
  const project = path.join(root, 'project')
  const nested = path.join(project, 'src', 'nested')
  await mkdir(nested, { recursive: true })
  await writeFile(path.join(project, 'Project.toml'), 'name = "Example"\n')

  assert.equal(findJuliaProjectRoot(nested), project)
  assert.equal(findJuliaProjectRoot(root), undefined)
})

test('adds a missing Julia project once and preserves existing entries', async (t) => {
  const root = await tempDir(t)
  const project = path.join(root, 'project')
  const paths = {
    home: root,
    projectsPath: path.join(root, 'kaimon', 'projects.json'),
  }
  await mkdir(project)
  await mkdir(path.dirname(paths.projectsPath), { recursive: true })
  await writeFile(paths.projectsPath, JSON.stringify({
    projects: [{ project_path: '/elsewhere/julia', enabled: true }],
    revision: 7,
  }))
  const { logger, entries } = captureLogger()

  assert.equal(await ensureProjectAllowed(project, { paths, logger }), true)
  assert.equal(await ensureProjectAllowed(project, { paths, logger }), false)

  const saved = JSON.parse(await readFile(paths.projectsPath, 'utf8'))
  assert.equal(saved.revision, 7)
  assert.deepEqual(saved.projects, [
    { project_path: '/elsewhere/julia', enabled: true },
    { project_path: project, enabled: true },
  ])
  assert.equal(entries.warn.length, 0)
  assert.match(entries.info[0], /allowed Julia project/)
})

test('respects an existing disabled project', async (t) => {
  const root = await tempDir(t)
  const project = path.join(root, 'project')
  const paths = {
    home: root,
    projectsPath: path.join(root, 'projects.json'),
  }
  await mkdir(project)
  const original = `${JSON.stringify({
    projects: [{ project_path: project, enabled: false }],
  }, null, 2)}\n`
  await writeFile(paths.projectsPath, original)
  const { logger, entries } = captureLogger()

  assert.equal(await ensureProjectAllowed(project, { paths, logger }), false)
  assert.equal(await readFile(paths.projectsPath, 'utf8'), original)
  assert.match(entries.warn[0].message, /disabled/)
})

test('leaves an unreadable projects.json untouched', async (t) => {
  const root = await tempDir(t)
  const paths = {
    home: root,
    projectsPath: path.join(root, 'projects.json'),
  }
  const original = '{ not valid json\n'
  await writeFile(paths.projectsPath, original)
  const { logger, entries } = captureLogger()

  assert.equal(await ensureProjectAllowed(root, { paths, logger }), false)
  assert.equal(await readFile(paths.projectsPath, 'utf8'), original)
  assert.equal(entries.warn.length, 1)
})

test('reuses a Kaimon server that is already listening', async (t) => {
  const root = await tempDir(t)
  let seenAuthorization
  const server = createServer((request, response) => {
    let body = ''
    request.on('data', (chunk) => { body += chunk })
    request.on('end', () => {
      seenAuthorization = request.headers.authorization
      const message = JSON.parse(body)
      response.setHeader('content-type', 'application/json')
      response.end(JSON.stringify({
        jsonrpc: '2.0',
        id: message.id,
        result: {
          protocolVersion: '2025-06-18',
          capabilities: {},
          serverInfo: { name: 'Kaimon', version: 'test' },
        },
      }))
    })
  })
  t.after(() => new Promise((resolve) => server.close(resolve)))
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port

  const paths = resolveKaimonPaths({
    HOME: root,
    KAIMON_CONFIG_DIR: path.join(root, 'config'),
    KAIMON_CACHE_DIR: path.join(root, 'cache'),
  }, 'linux')
  await mkdir(paths.configDir, { recursive: true })
  await writeFile(paths.configPath, JSON.stringify({ port, api_keys: ['test-key'] }))
  const { logger, entries } = captureLogger()

  const result = await ensureKaimonRunning({
    options: { autoStart: true, kaimonCommand: '', startupTimeoutMs: 1000 },
    paths,
    logger,
  })

  assert.equal(result.state, 'already-running')
  assert.equal(result.port, port)
  assert.equal(seenAuthorization, 'Bearer test-key')
  assert.match(entries.info[0], /using Kaimon already listening/)
})

test('reports an unconfigured Kaimon without starting anything', async (t) => {
  const root = await tempDir(t)
  const paths = resolveKaimonPaths({
    HOME: root,
    KAIMON_CONFIG_DIR: path.join(root, 'missing-config'),
    KAIMON_CACHE_DIR: path.join(root, 'cache'),
  }, 'linux')
  const { logger, entries } = captureLogger()

  const result = await ensureKaimonRunning({
    options: { autoStart: true, kaimonCommand: '', startupTimeoutMs: 1000 },
    paths,
    logger,
  })

  assert.equal(result.state, 'unconfigured')
  assert.match(entries.warn[0].message, /not configured/)
})

function guardContext(t) {
  const handlers = new Map()
  const ctx = {
    logger: { info() {}, warn() {} },
    get: () => undefined,
    on: (event, listener) => handlers.set(event, listener),
  }
  return {
    ctx,
    handlers,
    async applyGuard() {
      await apply(ctx, { autoStart: false, manageProjects: false })
      return handlers.get('tools/pre-execute')
    },
  }
}

function toolSetWith(names) {
  return { view: () => new Map(names.map((name) => [name, {}])) }
}

test('apply registers a pre-execute guard that denies direct Julia calls', async (t) => {
  const { applyGuard } = guardContext(t)
  const handler = await applyGuard()
  assert.equal(typeof handler, 'function')

  let nextCalled = false
  const decision = await handler({
    name: 'bash',
    arguments: { command: 'julia --project=. test.jl' },
    agent: { id: 'agent-1' },
    toolSet: toolSetWith(['bash', 'mcp__kaimon__ex']),
  }, async () => {
    nextCalled = true
    return { kind: 'allow' }
  })

  assert.equal(decision.kind, 'deny')
  assert.equal(nextCalled, false)
  assert.match(decision.reason, /All Julia calls will be intercepted/)
  assert.match(decision.reason, /manage_repl\(command="restart"/)
  assert.match(decision.reason, /start_session/)
})

test('the guard allows non-Julia commands', async (t) => {
  const { applyGuard } = guardContext(t)
  const handler = await applyGuard()

  const decision = await handler({
    name: 'bash',
    arguments: { command: 'grep -rn "julia" src' },
    agent: { id: 'agent-1' },
    toolSet: toolSetWith(['bash', 'mcp__kaimon__ex']),
  }, async () => ({ kind: 'allow' }))

  assert.equal(decision.kind, 'allow')
})

test('the guard allows Julia calls when Kaimon tools are not admitted', async (t) => {
  const { applyGuard } = guardContext(t)
  const handler = await applyGuard()

  const decision = await handler({
    name: 'bash',
    arguments: { command: 'julia --project=. test.jl' },
    agent: { id: 'agent-1' },
    toolSet: toolSetWith(['bash', 'read']),
  }, async () => ({ kind: 'allow' }))

  assert.equal(decision.kind, 'allow')
})

test('the guard ignores non-shell tools', async (t) => {
  const { applyGuard } = guardContext(t)
  const handler = await applyGuard()

  const decision = await handler({
    name: 'read',
    arguments: { command: 'julia --project=. test.jl' },
    agent: { id: 'agent-1' },
    toolSet: toolSetWith(['bash', 'mcp__kaimon__ex', 'read']),
  }, async () => ({ kind: 'allow' }))

  assert.equal(decision.kind, 'allow')
})

test('the package is a publishable DSH bundle', async () => {
  const root = path.resolve(import.meta.dirname, '..')
  const manifest = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'))

  assert.equal(manifest.name, 'dsh-julia-mcp')
  assert.equal(manifest.private, undefined)
  assert.equal(manifest.dsh.bundle.patch, './cordis.patch.yml')
  assert.match(manifest.engines.dsh, />=/)
  assert.ok(manifest.files.includes('guard.js'))
  await readFile(path.join(root, manifest.dsh.bundle.patch), 'utf8')
  await readFile(path.join(root, 'index.js'), 'utf8')
  await readFile(path.join(root, 'guard.js'), 'utf8')
})
