import { spawn } from 'node:child_process'
import { existsSync, promises as fs } from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'

export const name = 'kaimon-julia'

/** Prompt guidance is the reason this plugin needs the system-prompt registry. */
export const inject = ['systemPrompt']

const DEFAULT_STARTUP_TIMEOUT_MS = 30_000

const GUIDANCE = `## Julia development with Kaimon

Kaimon MCP tools are the preferred way to run Julia in this environment. Prefer the Kaimon tools named \`mcp__kaimon__*\` unless it is absolutely critical to run a fresh \`julia\` process from bash. Using Kaimon is typically about 7x faster than calling \`julia\` from bash, because packages and compiled methods stay warm.

1. Reuse an existing session. Do not be afraid to "disturb" a shared session; the exception is the final verification phase, where you may want to prove that the work also runs standalone with a fresh \`julia --project\` process.
2. If no session is connected, or the existing session's state would conflict, start a fresh session for this turn: call \`mcp__kaimon__start_session\` with the project root (the directory containing \`Project.toml\`) and \`private=true\`, and remember the returned \`ses\` key. The private session belongs to this turn/agent and is safe to use without disturbing others.
3. Run expressions with \`mcp__kaimon__ex\`, passing the code in \`e\` and the session key in \`ses\`. Packages already loaded and methods already compiled in that session stay warm for later calls.
4. Pass \`mt=true\` to \`mcp__kaimon__ex\` for GLMakie, rendering, or other main-thread-only code.
5. Use \`mcp__kaimon__run_tests\` for test runs and \`mcp__kaimon__check_tests\` to collect background results. Avoid starting a fresh Julia process for each iterative check; use a clean \`julia --project\` process only for final validation when a clean environment matters.
6. If a session is stale, use \`mcp__kaimon__manage_repl\` with \`command="restart"\`.
7. Running a fresh \`julia\` from bash is still allowed when there is a good reason (final standalone verification, crash isolation, or Kaimon being genuinely unable to run the code); treat it as the exception, not the default.

If the \`mcp__kaimon__*\` tools are not in your tool list, fall back to the normal tools and tell the user the Kaimon connection needs attention.`

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function warn(logger, message, error) {
  if (error !== undefined) logger?.warn?.(`Kaimon Julia: ${message}`, error)
  else logger?.warn?.(`Kaimon Julia: ${message}`)
}

function info(logger, message) {
  logger?.info?.(`Kaimon Julia: ${message}`)
}

/**
 * Resolve Kaimon's user-level directories using the same environment rules as
 * Kaimon itself. Exported so the package can be tested without touching the
 * user's real Kaimon installation.
 */
export function resolveKaimonPaths(env = process.env, platform = process.platform) {
  const home = env.HOME || env.USERPROFILE || os.homedir()
  const configBase = env.KAIMON_CONFIG_DIR || (
    platform === 'win32'
      ? path.join(env.APPDATA || path.join(home, 'AppData', 'Roaming'), 'Kaimon')
      : path.join(env.XDG_CONFIG_HOME || path.join(home, '.config'), 'kaimon')
  )
  const cacheBase = env.KAIMON_CACHE_DIR || (
    platform === 'win32'
      ? path.join(env.LOCALAPPDATA || path.join(home, 'AppData', 'Local'), 'Kaimon')
      : path.join(env.XDG_CACHE_HOME || path.join(home, '.cache'), 'kaimon')
  )
  return {
    home,
    platform,
    configDir: configBase,
    cacheDir: cacheBase,
    configPath: path.join(configBase, 'config.json'),
    projectsPath: path.join(configBase, 'projects.json'),
    autostartLog: path.join(cacheBase, 'dsh-autostart.log'),
  }
}

function resolveOptions(config = {}) {
  return {
    autoStart: config.autoStart !== false,
    manageProjects: config.manageProjects !== false,
    injectGuidance: config.injectGuidance !== false,
    startupTimeoutMs: Number.isFinite(config.startupTimeoutMs) && config.startupTimeoutMs > 0
      ? config.startupTimeoutMs
      : DEFAULT_STARTUP_TIMEOUT_MS,
    kaimonCommand: typeof config.kaimonCommand === 'string' ? config.kaimonCommand.trim() : '',
    projectPaths: Array.isArray(config.projectPaths)
      ? config.projectPaths.filter((value) => typeof value === 'string' && value.trim() !== '')
      : [],
  }
}

function isPortOpen(port) {
  return new Promise((resolve) => {
    const socket = net.connect({ host: '127.0.0.1', port })
    let settled = false
    const finish = (value) => {
      if (settled) return
      settled = true
      socket.destroy()
      resolve(value)
    }
    socket.setTimeout(500)
    socket.once('connect', () => finish(true))
    socket.once('timeout', () => finish(false))
    socket.once('error', () => finish(false))
  })
}

async function probeKaimon(port, apiKey) {
  const headers = {
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
  }
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`

  let response
  try {
    response = await fetch(`http://127.0.0.1:${port}/mcp`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-06-18',
          capabilities: {},
          clientInfo: { name: 'dsh-julia-mcp', version: '0.1.0' },
        },
      }),
      signal: AbortSignal.timeout(2500),
    })
  } catch (error) {
    return { ready: false, error }
  }

  if (response.status === 401 || response.status === 403) {
    return { ready: false, authError: true, status: response.status }
  }
  if (!response.ok) return { ready: false, status: response.status }

  const text = await response.text()
  let payload
  try {
    payload = JSON.parse(text)
  } catch {
    const dataLine = text.split(/\r?\n/).find((line) => line.startsWith('data:'))
    if (dataLine) {
      try { payload = JSON.parse(dataLine.slice(5).trim()) } catch { /* handled below */ }
    }
  }
  if (payload?.result?.serverInfo) return { ready: true, serverInfo: payload.result.serverInfo }
  return { ready: false, detail: 'initialize response did not identify Kaimon' }
}

async function readKaimonConfig(paths) {
  try {
    return JSON.parse(await fs.readFile(paths.configPath, 'utf8'))
  } catch (error) {
    if (error?.code === 'ENOENT') return undefined
    throw error
  }
}

function resolveKaimonCommand(explicit, paths, env = process.env) {
  if (explicit) return explicit
  const names = paths.platform === 'win32'
    ? ['kaimon.exe', 'kaimon.cmd', 'kaimon.bat']
    : ['kaimon']
  const depots = (env.JULIA_DEPOT_PATH || '')
    .split(path.delimiter)
    .filter((entry) => entry.trim() !== '')
  const directories = [
    ...depots.map((depot) => path.join(depot, 'bin')),
    path.join(paths.home, '.julia', 'bin'),
  ]
  for (const directory of directories) {
    for (const executable of names) {
      const candidate = path.join(directory, executable)
      if (existsSync(candidate)) return candidate
    }
  }
  return 'kaimon'
}

async function appendAutostartLog(paths, line) {
  try {
    await fs.mkdir(path.dirname(paths.autostartLog), { recursive: true })
    await fs.appendFile(paths.autostartLog, `[${new Date().toISOString()}] ${line}\n`)
  } catch {
    // The autostart log is diagnostic only; failing to write it must not stop startup.
  }
}

async function waitForPort(port, timeoutMs, state) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await isPortOpen(port)) return true
    if (state.exited) return false
    await delay(250)
  }
  return false
}

/** Kaimon can accept TCP before its MCP initialize endpoint is ready. */
async function waitForProbe(port, apiKey, attempts = 6, intervalMs = 800) {
  let last = { ready: false }
  for (let attempt = 0; attempt < attempts; attempt++) {
    last = await probeKaimon(port, apiKey)
    if (last.ready || last.authError) return last
    if (attempt + 1 < attempts) await delay(intervalMs)
  }
  return last
}

/**
 * Ensure a Kaimon server is listening for the configured port, starting a
 * headless one when it is not. Never starts a second copy on a port that is
 * already occupied.
 */
export async function ensureKaimonRunning({ options, paths, logger, env = process.env }) {
  let kaimonConfig
  try {
    kaimonConfig = await readKaimonConfig(paths)
  } catch (error) {
    warn(logger, `cannot read ${paths.configPath}; run \`kaimon\` once in a terminal to finish setup`, error)
    return { state: 'unconfigured' }
  }
  if (!kaimonConfig) {
    warn(logger, `Kaimon is not configured (${paths.configPath} is missing); run \`kaimon\` once in a terminal to finish setup`)
    return { state: 'unconfigured' }
  }

  const port = Number.isInteger(kaimonConfig.port) && kaimonConfig.port > 0
    ? kaimonConfig.port
    : 2828
  const apiKey = Array.isArray(kaimonConfig.api_keys) && typeof kaimonConfig.api_keys[0] === 'string'
    ? kaimonConfig.api_keys[0]
    : env.KAIMON_API_KEY

  if (await isPortOpen(port)) {
    const probe = await waitForProbe(port, apiKey)
    if (probe.ready) {
      info(logger, `using Kaimon already listening on 127.0.0.1:${port}`)
      return { state: 'already-running', port }
    }
    if (probe.authError) {
      warn(logger, `Kaimon is listening on 127.0.0.1:${port} but rejected the API key from ${paths.configPath}`)
      return { state: 'auth-failed', port }
    }
    warn(logger, `port ${port} is already in use but did not answer as Kaimon; not starting a second server`)
    return { state: 'port-in-use', port }
  }

  if (!options.autoStart) {
    warn(logger, `Kaimon is not running on 127.0.0.1:${port}, and autoStart is disabled`)
    return { state: 'not-running', port }
  }

  const command = resolveKaimonCommand(options.kaimonCommand, paths, env)
  const args = ['--headless', '--port', String(port)]
  await appendAutostartLog(paths, `starting ${command} ${args.join(' ')}`)
  await fs.mkdir(path.dirname(paths.autostartLog), { recursive: true })

  let logFd
  let child
  try {
    logFd = await fs.open(paths.autostartLog, 'a')
    child = spawn(command, args, {
      cwd: paths.home,
      detached: true,
      stdio: ['ignore', logFd.fd, logFd.fd],
      env: { ...env, KAIMON_EMBEDDED: '1' },
      windowsHide: true,
    })
  } catch (error) {
    if (logFd !== undefined) await logFd.close().catch(() => {})
    await appendAutostartLog(paths, `failed to launch Kaimon: ${error?.message ?? error}`)
    warn(logger, `failed to launch Kaimon with ${command}`, error)
    return { state: 'failed', port }
  }

  // Attach listeners before the first await so a spawn failure cannot escape
  // as an unhandled 'error' event while the log descriptor is being closed.
  const state = {}
  child.once('error', (error) => {
    state.exited = `spawn error: ${error.message}`
  })
  child.once('exit', (code, signal) => {
    state.exited = signal ? `signal ${signal}` : `exit code ${code}`
  })
  child.unref()
  if (logFd !== undefined) await logFd.close().catch(() => {})

  const listening = await waitForPort(port, options.startupTimeoutMs, state)
  if (!listening) {
    if (state.exited) {
      await appendAutostartLog(paths, `Kaimon exited before listening (${state.exited})`)
      warn(logger, `Kaimon exited before listening (${state.exited}); see ${paths.autostartLog}`)
      return { state: 'failed', port }
    }
    await appendAutostartLog(paths, `Kaimon did not listen on port ${port} within ${options.startupTimeoutMs}ms`)
    warn(logger, `Kaimon did not listen on port ${port} within ${options.startupTimeoutMs}ms; the MCP client will keep retrying`)
    return { state: 'timeout', port, pid: child.pid }
  }

  const probe = await waitForProbe(port, apiKey, 8)
  if (probe.ready) {
    await appendAutostartLog(paths, `Kaimon ready on port ${port} (pid ${child.pid})`)
    info(logger, `started Kaimon headless on 127.0.0.1:${port} (pid ${child.pid})`)
    return { state: 'started', port, pid: child.pid }
  }
  if (probe.authError) {
    warn(logger, `started Kaimon on 127.0.0.1:${port}, but its API key was rejected`)
    return { state: 'auth-failed', port, pid: child.pid }
  }
  await appendAutostartLog(paths, `Kaimon listening on port ${port} but initialize did not succeed`)
  warn(logger, `Kaimon is listening on 127.0.0.1:${port}, but its MCP initialize probe did not succeed yet`)
  return { state: 'started-unverified', port, pid: child.pid }
}

/** Find the nearest ancestor containing a Julia Project.toml. */
export function findJuliaProjectRoot(start) {
  let directory
  try {
    directory = path.resolve(start)
  } catch {
    return undefined
  }
  while (true) {
    if (existsSync(path.join(directory, 'Project.toml'))) return directory
    const parent = path.dirname(directory)
    if (parent === directory) return undefined
    directory = parent
  }
}

function expandHome(value, home) {
  if (value === '~') return home
  if (value.startsWith('~/') || value.startsWith('~\\')) return path.join(home, value.slice(2))
  return value
}

function comparablePath(value, home) {
  return path.resolve(expandHome(String(value), home))
}

let projectWriteQueue = Promise.resolve()

/**
 * Add one Julia project to Kaimon's allowed-projects list when it is not
 * already present. Existing entries (including disabled ones) are left alone,
 * and an unreadable projects.json is never overwritten.
 */
export function ensureProjectAllowed(projectRoot, { paths, logger }) {
  const run = projectWriteQueue.then(async () => {
    const root = path.resolve(projectRoot)
    let data
    try {
      const text = await fs.readFile(paths.projectsPath, 'utf8')
      data = JSON.parse(text)
    } catch (error) {
      if (error?.code === 'ENOENT') {
        data = { projects: [] }
      } else {
        warn(logger, `cannot read ${paths.projectsPath}; leaving it untouched`, error)
        return false
      }
    }
    if (data === null || typeof data !== 'object' || Array.isArray(data)) {
      warn(logger, `${paths.projectsPath} is not a JSON object; leaving it untouched`)
      return false
    }
    if (data.projects !== undefined && !Array.isArray(data.projects)) {
      warn(logger, `${paths.projectsPath} has a non-array "projects" field; leaving it untouched`)
      return false
    }
    const projects = data.projects ?? []
    const existing = projects.find((entry) => (
      entry !== null
      && typeof entry === 'object'
      && typeof entry.project_path === 'string'
      && comparablePath(entry.project_path, paths.home) === root
    ))
    if (existing) {
      if (existing.enabled === false) {
        warn(logger, `${root} is disabled in ${paths.projectsPath}; respecting that until you enable it`)
      }
      return false
    }

    const next = { ...data, projects: [...projects, { project_path: root, enabled: true }] }
    const temporary = `${paths.projectsPath}.tmp-${process.pid}-${Date.now()}`
    try {
      await fs.mkdir(path.dirname(paths.projectsPath), { recursive: true })
      await fs.writeFile(temporary, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 })
      await fs.rename(temporary, paths.projectsPath)
    } catch (error) {
      await fs.rm(temporary, { force: true }).catch(() => {})
      warn(logger, `could not add ${root} to ${paths.projectsPath}`, error)
      return false
    }
    info(logger, `allowed Julia project ${root} for Kaimon managed sessions`)
    return true
  })
  projectWriteQueue = run.then(() => undefined, () => undefined)
  return run
}

function agentProjectRoot(agent, ctx) {
  const workingDirectory = ctx.get?.('workingDirectory')
  if (!workingDirectory || typeof workingDirectory.get !== 'function') return undefined
  const session = agent?.session
  if (!session) return undefined
  const cwd = workingDirectory.get(session)
  return cwd ? findJuliaProjectRoot(cwd) : undefined
}

async function addAgentProject(agent, ctx, options, paths, logger) {
  if (!options.manageProjects) return
  const root = agentProjectRoot(agent, ctx)
  if (!root) return
  await ensureProjectAllowed(root, { paths, logger })
}

export async function apply(ctx, config = {}) {
  const options = resolveOptions(config)
  const paths = resolveKaimonPaths()
  const logger = ctx.logger

  if (options.injectGuidance) {
    ctx.systemPrompt.section({
      name: 'tool:kaimon-julia',
      order: ctx.systemPrompt.getSectionOrder('MCP_SERVERS') + 1,
      text: GUIDANCE,
    })
  }

  if (options.manageProjects) {
    ctx.on('agent/created', async ({ agent }) => {
      try {
        await addAgentProject(agent, ctx, options, paths, logger)
      } catch (error) {
        warn(logger, 'could not sync the session project to Kaimon', error)
      }
    })

    const roots = new Set()
    const workingDirectory = ctx.get?.('workingDirectory')
    if (workingDirectory?.defaultDirectory) {
      const root = findJuliaProjectRoot(workingDirectory.defaultDirectory)
      if (root) roots.add(root)
    }
    for (const configuredPath of options.projectPaths) {
      const root = findJuliaProjectRoot(configuredPath)
      if (root) roots.add(root)
    }
    const agents = ctx.get?.('agents')
    for (const agent of agents?.list?.() ?? []) {
      const root = agentProjectRoot(agent, ctx)
      if (root) roots.add(root)
    }
    for (const root of roots) {
      try {
        await ensureProjectAllowed(root, { paths, logger })
      } catch (error) {
        warn(logger, `could not sync project ${root} to Kaimon`, error)
      }
    }
  }

  if (options.autoStart) {
    try {
      await ensureKaimonRunning({ options, paths, logger })
    } catch (error) {
      warn(logger, 'Kaimon startup failed; the MCP client will keep retrying', error)
    }
  }
}
