/**
 * dsh-taskbar-dot — host half.
 *
 * On running -> idle it spawns a ~10 KB helper that (optionally) plays a short
 * synthesized tone and paints a small blue dot on the Windows taskbar button.
 * Explorer draws the dot via ITaskbarList3. The helper runs only while
 * handling a notification.
 *
 * Settings live in %LOCALAPPDATA%\DSH\taskbar-dot\settings.json and are edited
 * from the in-app panel (client half). Defaults keep the original behaviour.
 */
import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

export const name = 'dsh-taskbar-dot'

const here = (relative) => fileURLToPath(new URL(relative, import.meta.url))
const { version } = JSON.parse(readFileSync(here('./package.json'), 'utf8'))

const SOUNDS = ['off', 'tick', 'blip', 'chime', 'pop', 'soft']
const DEFAULTS = { enabled: true, size: 3, sound: 'chime', windowTitle: 'DeepSeek Harness' }

function dataDir() {
  const local = process.env.LOCALAPPDATA
  if (!local) throw new Error('LOCALAPPDATA not set')
  return join(local, 'DSH', 'taskbar-dot')
}

function settingsPath() {
  return join(dataDir(), 'settings.json')
}

function normalize(raw, defaults = DEFAULTS) {
  const input = raw ?? {}
  const size = typeof input.size === 'number' || (typeof input.size === 'string' && input.size.trim())
    ? Number(input.size)
    : NaN
  return {
    enabled: typeof input.enabled === 'boolean' ? input.enabled : defaults.enabled,
    size: Number.isFinite(size) ? Math.max(1, Math.min(5, Math.round(size))) : defaults.size,
    sound: SOUNDS.includes(input.sound) ? input.sound : defaults.sound,
    windowTitle: typeof input.windowTitle === 'string' && input.windowTitle.trim() ? input.windowTitle.trim() : defaults.windowTitle,
  }
}

function readOverrides() {
  try {
    const parsed = JSON.parse(readFileSync(settingsPath(), 'utf8'))
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
  } catch (error) {
    if (error.code === 'ENOENT' || error instanceof SyntaxError) return {}
    throw error
  }
}

function writeAtomic(path, content) {
  const tmp = `${path}.${randomUUID()}.tmp`
  try {
    writeFileSync(tmp, content)
    renameSync(tmp, path)
  } finally {
    rmSync(tmp, { force: true })
  }
}

// A versioned filename also lets an existing helper finish while a new one is deployed.
function deployHelper() {
  const content = readFileSync(here('./TaskbarDot.exe'))
  const digest = createHash('sha256').update(content).digest('hex')
  const dir = join(dataDir(), 'bin')
  mkdirSync(dir, { recursive: true })
  const dst = join(dir, `TaskbarDot-${digest}.exe`)
  const current = existsSync(dst) && readFileSync(dst).equals(content)
  if (!current) writeAtomic(dst, content)
  return dst
}

function readBody(req) {
  return new Promise((resolve) => {
    let data = ''
    req.on('data', (chunk) => {
      data += chunk
      if (data.length > 1e6) {
        resolve(undefined)
        req.destroy()
      }
    })
    req.on('end', () => {
      try {
        resolve(data ? JSON.parse(data) : undefined)
      } catch {
        resolve(undefined)
      }
    })
    req.on('aborted', () => resolve(undefined))
    req.on('error', () => resolve(undefined))
  })
}

function isLoopback(req) {
  const addr = req.socket?.remoteAddress ?? ''
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1'
}

function sendJson(res, code, body) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(body))
}

export function apply(ctx, rawConfig) {
  if (process.platform !== 'win32') return
  const logEnabled = process.env.DSH_TASKBAR_DOT_LOG === '1'
  const defaults = normalize(rawConfig)
  const settings = () => normalize(readOverrides(), defaults)

  let exe = null
  let active = null
  let pending = Promise.resolve()
  let disposed = false
  const runningSince = new Map()
  // 子代理 / 后台运行的 id 是裸 UUID，不是侧栏里的会话；它们的 running->idle
  // 只是主回合中间的一步，绝不能因此点亮。主会话是 session-<uuid>。
  const BARE_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
  const isChildRun = (id) => BARE_UUID.test(String(id))

  function logLine(message) {
    if (!logEnabled) return
    try {
      appendFileSync(join(dataDir(), 'host.log'), `${new Date().toISOString()} ${message}\n`)
    } catch {
      /* logging is optional */
    }
  }

  try {
    exe = deployHelper()
    logLine(`apply v${version} pid=${process.pid} helper=${exe}`)
  } catch (error) {
    logLine(`helper deployment failed: ${error.message}`)
  }

  function startHelper(args, managed = false) {
    if (!exe || !existsSync(exe)) exe = deployHelper()
    const proc = spawn(exe, args, {
      windowsHide: true,
      stdio: managed ? ['pipe', 'ignore', 'ignore'] : 'ignore',
    })
    const run = { proc, done: null }
    run.done = new Promise((resolve) => {
      proc.once('error', (error) => resolve(error))
      proc.once('close', (code, signal) => {
        resolve(code === 0 ? null : new Error(`TaskbarDot exited with ${signal || code}`))
      })
    })
    // A focus-triggered exit can close the pipe before the host closes its end.
    proc.stdin?.on('error', (error) => {
      if (error.code !== 'EPIPE') logLine(`helper input failed: ${error.message}`)
    })
    proc.unref()
    void run.done.then((error) => {
      if (active === run) active = null
      if (error) logLine(`helper failed: ${error.message}`)
    })
    return run
  }

  function serialize(task) {
    const result = pending.then(task)
    pending = result.catch((error) => logLine(error.message))
    return result
  }

  async function clear() {
    const run = active
    if (!run) return
    run.proc.stdin.end()
    await run.done
  }

  function show(sid, elapsed) {
    return serialize(async () => {
      if (disposed) return
      const current = settings()
      if (!current.enabled) return
      await clear()
      if (disposed) return
      logLine(`idle ${sid} main session (${elapsed}ms) -> show`)
      active = startHelper([
        'managed',
        `title=${current.windowTitle}`,
        `size=${current.size}`,
        `sound=${current.sound}`,
        `owner=${process.execPath}`,
        `preferredpid=${process.ppid}`,
      ], true)
    })
  }

  ctx.on('agent/status', (payload) => {
    const id = payload?.agent?.id
    const next = payload?.status
    if (!id || !next) return
    const sid = String(id)
    const since = runningSince.get(sid)
    if (next === 'running') {
      if (since === undefined) runningSince.set(sid, Date.now())
      return
    }
    runningSince.delete(sid)
    if (next !== 'idle' || since === undefined) return
    if (isChildRun(sid)) {
      logLine(`idle ${sid} child run -> skipped`)
      return
    }
    const agent = payload?.agent || {}
    if (agent.parentId || agent.origin === 'subagent' || agent.kind === 'subagent') {
      logLine(`idle ${sid} subagent metadata -> skipped`)
      return
    }
    // 一闪而过的 running（加载/重连留下的瞬时状态）不算一回合
    const elapsed = Date.now() - since
    if (elapsed < 600) {
      logLine(`idle ${sid} ran ${elapsed}ms -> skipped (too short)`)
      return
    }
    void show(sid, elapsed)
  })

  // Settings + preview API for the in-app panel.
  ctx.inject(['webServer'], (sub) => {
    const server = sub.webServer
    if (!server || typeof server.register !== 'function') return
    sub.effect(
      () =>
        server.register({
          kind: 'prefix',
          path: '/api/dsh-taskbar-dot',
          handler: (req, res) => {
            const run = async () => {
              if (!isLoopback(req)) return sendJson(res, 403, { ok: false, error: 'loopback only' })
              const url = new URL(req.url || '/', 'http://placeholder')
              const path = url.pathname.replace(/^\/api\/dsh-taskbar-dot/, '') || '/'
              if (path === '/settings' && req.method === 'GET') {
                return sendJson(res, 200, { ok: true, settings: settings(), sounds: SOUNDS })
              }
              if (path === '/settings' && req.method === 'POST') {
                const body = await readBody(req)
                if (!body || typeof body !== 'object' || Array.isArray(body)) {
                  return sendJson(res, 400, { ok: false, error: 'Invalid settings' })
                }
                const saved = await serialize(async () => {
                  const patch = { ...readOverrides(), ...body }
                  const next = normalize(patch, defaults)
                  const overrides = Object.fromEntries(
                    Object.entries(next).filter(([key]) => Object.hasOwn(patch, key))
                  )
                  mkdirSync(dataDir(), { recursive: true })
                  writeAtomic(settingsPath(), JSON.stringify(overrides, null, 2))
                  if (!next.enabled) await clear()
                  return next
                })
                return sendJson(res, 200, { ok: true, settings: saved })
              }
              if (path === '/preview' && req.method === 'POST') {
                const body = await readBody(req)
                const preset = body?.preset
                if (!SOUNDS.includes(preset)) {
                  return sendJson(res, 400, { ok: false, error: 'Invalid sound preset' })
                }
                if (preset !== 'off') {
                  const error = await startHelper([`soundonly=${preset}`]).done
                  if (error) throw error
                }
                return sendJson(res, 200, { ok: true, preset })
              }
              return sendJson(res, 404, { ok: false, error: 'not found' })
            }
            Promise.resolve(run()).catch((error) => {
              try {
                sendJson(res, 500, { ok: false, error: error?.message || String(error) })
              } catch { /* already sent */ }
            })
          },
        }),
      'dsh-taskbar-dot: settings route',
    )
  })

  ctx.effect(
    () => () => {
      disposed = true
      void serialize(clear)
    },
    'dsh-taskbar-dot: helper',
  )
}
