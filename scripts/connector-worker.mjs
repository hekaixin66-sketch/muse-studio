#!/usr/bin/env node
/**
 * Muse Connector Worker CLI (zero third-party dependencies, Node >= 22 ESM).
 *
 * Long-polls /api/connector/:account/pull-task, renews leases and streams stdout
 * through /heartbeat, downloads task attachments, and reports completion back to
 * the local Muse control plane.
 */
import { spawn } from 'node:child_process'
import { mkdir, writeFile } from 'node:fs/promises'
import { hostname } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

const USAGE = `Muse Connector Worker

Usage:
  node scripts/connector-worker.mjs --account <id> --token <token> [options]

Options:
  --url <url>            Muse server URL (env MUSE_URL, default http://127.0.0.1:47821)
  --account <id>         Connector account id (env MUSE_ACCOUNT_ID)
  --token <token>        Connector bearer token (env MUSE_CONNECTOR_TOKEN)
  --wait <sec>           Long-poll wait seconds, 0..25 (default 20)
  --heartbeat <sec>      Heartbeat interval seconds while executing (default 10)
  --echo                 Built-in echo executor (heartbeat delta + completed result)
  --exec <cmd>           Execute a shell command per task (PowerShell/cmd on Windows, sh on POSIX)
  --download-dir <dir>   Download task.attachments into <dir>/<taskId>/
  --once                 Process one task, then exit 0
  -h, --help             Show this help
`

function parseArgs(argv) {
  const opts = {
    url: process.env.MUSE_URL || 'http://127.0.0.1:47821',
    account: process.env.MUSE_ACCOUNT_ID || '',
    token: process.env.MUSE_CONNECTOR_TOKEN || '',
    wait: 20,
    heartbeat: 10,
    echo: false,
    exec: '',
    downloadDir: '',
    once: false,
    help: false,
  }
  const takeValue = (i, name) => {
    const value = argv[i + 1]
    if (value === undefined) {
      console.error(`Missing value for ${name}`)
      process.exit(1)
    }
    return value
  }
  for (let i = 0; i < argv.length; i++) {
    const raw = argv[i]
    const eq = raw.startsWith('--') ? raw.indexOf('=') : -1
    const flag = eq > 0 ? raw.slice(0, eq) : raw
    const inline = eq > 0 ? raw.slice(eq + 1) : undefined
    const value = () => {
      if (inline !== undefined) return inline
      const next = takeValue(i, flag)
      i += 1
      return next
    }
    switch (flag) {
      case '--url':
        opts.url = value()
        break
      case '--account':
      case '--account-id':
        opts.account = value()
        break
      case '--token':
        opts.token = value()
        break
      case '--wait': {
        const n = Number(value())
        opts.wait = Number.isFinite(n) ? Math.max(0, Math.min(25, n)) : 20
        break
      }
      case '--heartbeat': {
        const n = Number(value())
        opts.heartbeat = Number.isFinite(n) && n > 0 ? n : 10
        break
      }
      case '--echo':
        opts.echo = true
        break
      case '--exec':
        opts.exec = value()
        opts.echo = false
        break
      case '--download-dir':
        opts.downloadDir = value()
        break
      case '--once':
        opts.once = true
        break
      case '-h':
      case '--help':
        opts.help = true
        break
      default:
        console.error(`Unknown argument: ${raw}`)
        console.error(USAGE)
        process.exit(1)
    }
  }
  return opts
}

const options = parseArgs(process.argv.slice(2))
if (options.help) {
  console.log(USAGE)
  process.exit(0)
}
if (!options.account || !options.token) {
  console.error('Both --account (MUSE_ACCOUNT_ID) and --token (MUSE_CONNECTOR_TOKEN) are required.')
  console.error(USAGE)
  process.exit(1)
}
options.url = options.url.replace(/\/+$/, '')
const accountPath = encodeURIComponent(options.account)
const baseUrl = options.url
const workerMeta = {
  hostname: hostname(),
  platform: process.platform,
  version: process.version,
  pid: process.pid,
}

class ApiError extends Error {
  constructor(status, message) {
    super(message)
    this.name = 'ApiError'
    this.status = status
  }
}

async function readError(res) {
  try {
    const data = await res.json()
    if (data && typeof data.error === 'string') return data.error
    return JSON.stringify(data)
  } catch {
    return res.statusText || `HTTP ${res.status}`
  }
}

async function callJson(path, { method = 'POST', body, signal } = {}) {
  const headers = { Authorization: 'Bearer ' + options.token }
  if (body !== undefined) headers['Content-Type'] = 'application/json'
  const res = await fetch(baseUrl + path, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal,
  })
  if (!res.ok) throw new ApiError(res.status, await readError(res))
  return res.json()
}

function clip(text, max) {
  const value = String(text ?? '')
  const suffix = '\n...[truncated]'
  return value.length <= max ? value : value.slice(0, Math.max(0, max - suffix.length)) + suffix
}

async function sendHeartbeat(payload, signal) {
  return callJson(`/api/connector/${accountPath}/heartbeat`, {
    body: { ...payload, worker: workerMeta },
    signal,
  })
}

async function sendReport(payload) {
  return callJson(`/api/connector/${accountPath}/report`, {
    body: {
      ...payload,
      step: clip(payload.step || '已完成', 500),
      ...(payload.result !== undefined ? { result: clip(payload.result, 50000) } : {}),
    },
  })
}

async function safeReport(payload) {
  try {
    return await sendReport(payload)
  } catch (err) {
    if (err instanceof ApiError && (err.status === 401 || err.status === 409)) {
      console.error(`[connector-worker] report rejected (${err.status}): ${err.message}`)
      return null
    }
    console.error('[connector-worker] report failed:', err?.message ?? err)
    return null
  }
}

async function pullTask(signal) {
  const waitSec = Math.max(0, Math.min(25, Math.round(options.wait)))
  const timeout = AbortSignal.timeout(Math.max(5, waitSec) * 1000 + 20000)
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout
  try {
    const data = await callJson(
      `/api/connector/${accountPath}/pull-task?waitSec=${waitSec}`,
      { signal: combined },
    )
    return data?.task ?? null
  } catch (err) {
    if (err instanceof ApiError) throw err
    if (timeout.aborted && !(signal && signal.aborted)) {
      // Client-side HTTP timeout; just re-poll.
      return null
    }
    throw err
  }
}

function safeLeaf(name, fallback = 'attachment.bin') {
  const leaf = String(name ?? '').split(/[\\/]/).pop() ?? ''
  const cleaned = leaf
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/[<>:"|?*]/g, '_')
    .trim()
  if (!cleaned || /^\.+$/.test(cleaned)) return fallback
  return cleaned.slice(0, 180)
}

function safeDirName(id) {
  return String(id ?? '').replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 120) || 'task'
}

async function downloadAttachments(task) {
  const list = Array.isArray(task.attachments) ? task.attachments : []
  const saved = new Map()
  if (!options.downloadDir) return { dir: '', saved }
  const taskDir = resolve(options.downloadDir, safeDirName(task.taskId))
  await mkdir(taskDir, { recursive: true })
  const used = new Map()
  for (const att of list) {
    const original = safeLeaf(att.filename || att.id)
    const count = used.get(original) ?? 0
    used.set(original, count + 1)
    let name = original
    if (count > 0) {
      const dot = original.lastIndexOf('.')
      name =
        dot > 0
          ? original.slice(0, dot) + '-' + count + original.slice(dot)
          : original + '-' + count
    }
    const downloadPath =
      typeof att.downloadPath === 'string' && att.downloadPath
        ? att.downloadPath
        : `/api/connector/${accountPath}/attachments/${encodeURIComponent(att.id)}`
    const res = await fetch(baseUrl + (downloadPath.startsWith('/') ? downloadPath : '/' + downloadPath), {
      headers: { Authorization: 'Bearer ' + options.token },
    })
    if (!res.ok) throw new ApiError(res.status, '下载附件失败：' + (await readError(res)))
    const filePath = join(taskDir, name)
    await writeFile(filePath, Buffer.from(await res.arrayBuffer()))
    saved.set(att.id, filePath)
  }
  return { dir: taskDir, saved }
}

async function executeEcho(task, download) {
  const instruction = String(task.instruction ?? '')
  await sendHeartbeat({
    taskId: task.taskId,
    leaseId: task.leaseId,
    step: 'echo 执行中',
    delta: clip('Echo: ' + instruction + '\n', 200000),
  })
  const attachments = Array.isArray(task.attachments) ? task.attachments : []
  const lines = [`Echo: ${instruction}`, `taskId: ${task.taskId}`, `accountId: ${options.account}`]
  if (attachments.length) {
    lines.push(`attachments (${attachments.length}):`)
    for (const att of attachments) {
      const local = download.saved.get(att.id)
      lines.push(
        `- ${att.id} | ${att.filename} | ${att.mimeType} | ${att.size} bytes` +
          (local ? ` | saved: ${local}` : ''),
      )
    }
  } else {
    lines.push('attachments: none')
  }
  await sendReport({
    taskId: task.taskId,
    leaseId: task.leaseId,
    status: 'completed',
    step: 'echo 完成',
    result: lines.join('\n'),
  })
}

function spawnCommand(command, env) {
  const spawnOptions = {
    env,
    cwd: process.cwd(),
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  }
  if (process.platform === 'win32') {
    const pref = (process.env.MUSE_WORKER_SHELL || '').trim().toLowerCase()
    if (pref === 'cmd' || pref === 'cmd.exe') {
      return spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', command], spawnOptions)
    }
    const encoded = Buffer.from(command, 'utf16le').toString('base64')
    return spawn(
      'powershell.exe',
      ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', encoded],
      spawnOptions,
    )
  }
  const shell = process.env.MUSE_WORKER_SHELL || '/bin/sh'
  return spawn(shell, ['-c', command], spawnOptions)
}

let activeChild = null

function killChild(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return
  try {
    if (process.platform === 'win32' && child.pid) {
      try {
        const killer = spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
          stdio: 'ignore',
          windowsHide: true,
        })
        killer.on('error', () => {
          try {
            child.kill()
          } catch {}
        })
      } catch {
        try {
          child.kill()
        } catch {}
      }
      const fallback = setTimeout(() => {
        try {
          if (child.exitCode === null && child.signalCode === null) child.kill()
        } catch {}
      }, 1200)
      fallback.unref?.()
    } else {
      try {
        child.kill('SIGTERM')
      } catch {}
      const fallback = setTimeout(() => {
        try {
          if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
        } catch {}
      }, 1500)
      fallback.unref?.()
    }
  } catch {
    try {
      child.kill()
    } catch {}
  }
}

async function executeExec(task, download) {
  const instruction = String(task.instruction ?? '')
  const env = {
    ...process.env,
    MUSE_TASK_ID: String(task.taskId),
    MUSE_ACCOUNT_ID: String(options.account),
    MUSE_INSTRUCTION: instruction,
    MUSE_ATTACHMENTS_DIR: download.dir || '',
  }
  const child = spawnCommand(options.exec, env)
  activeChild = child
  const stdoutChunks = []
  const stderrChunks = []
  let pendingDelta = ''
  let cancelled = false
  let stopHeartbeat = false
  let leaseError = null
  let currentHeartbeat = null

  child.stdin.on('error', () => {})
  try {
    child.stdin.end(instruction)
  } catch {}

  const runHeartbeat = async () => {
    const delta = pendingDelta
    pendingDelta = ''
    try {
      const res = await sendHeartbeat({
        taskId: task.taskId,
        leaseId: task.leaseId,
        step: 'exec 执行中',
        ...(delta ? { delta: clip(delta, 200000) } : {}),
      })
      if (res?.cancelRequested && !cancelled) {
        cancelled = true
        stopHeartbeat = true
        killChild(child)
      }
    } catch (err) {
      if (err instanceof ApiError && (err.status === 401 || err.status === 409)) {
        leaseError = err
        cancelled = true
        stopHeartbeat = true
        killChild(child)
      } else {
        pendingDelta = delta + pendingDelta
        console.error('[connector-worker] heartbeat failed:', err?.message ?? err)
      }
    }
  }

  const scheduleHeartbeat = () => {
    if (stopHeartbeat) return
    if (currentHeartbeat) return
    currentHeartbeat = runHeartbeat().finally(() => {
      currentHeartbeat = null
    })
  }

  const intervalMs = Math.max(100, options.heartbeat * 1000)
  const timer = setInterval(scheduleHeartbeat, intervalMs)

  child.stdout.on('data', (chunk) => {
    const text = chunk.toString('utf8')
    stdoutChunks.push(text)
    pendingDelta += text
  })
  child.stderr.on('data', (chunk) => {
    stderrChunks.push(chunk.toString('utf8'))
  })

  const exit = await new Promise((resolveExit) => {
    let settled = false
    const done = (result) => {
      if (settled) return
      settled = true
      resolveExit(result)
    }
    child.on('error', (error) => done({ code: null, signal: null, error }))
    child.on('close', (code, signal) => done({ code, signal, error: null }))
  })
  activeChild = null
  stopHeartbeat = true
  clearInterval(timer)
  if (currentHeartbeat) await currentHeartbeat.catch(() => {})

  const stdout = stdoutChunks.join('')
  const stderr = stderrChunks.join('')
  const combined = [stdout, stderr ? '\n[stderr]\n' + stderr : ''].join('').trim()

  if (leaseError) {
    console.error('[connector-worker] lease rejected:', leaseError.message)
    return
  }
  if (cancelled) {
    await safeReport({
      taskId: task.taskId,
      leaseId: task.leaseId,
      status: 'failed',
      step: '任务已取消',
      result: `Cancelled\n${combined}`.trim(),
    })
    return
  }
  if (exit.error) {
    await safeReport({
      taskId: task.taskId,
      leaseId: task.leaseId,
      status: 'failed',
      step: '命令启动失败',
      result: exit.error.message,
    })
    return
  }
  if (exit.code === 0) {
    await safeReport({
      taskId: task.taskId,
      leaseId: task.leaseId,
      status: 'completed',
      step: 'exec 完成',
      result: combined || '(no output)',
    })
  } else {
    await safeReport({
      taskId: task.taskId,
      leaseId: task.leaseId,
      status: 'failed',
      step: `exec 失败（exit ${exit.code ?? exit.signal}）`,
      result: combined || `进程异常退出（${exit.signal ?? exit.code}）`,
    })
  }
}

async function handleTask(task) {
  let download = { dir: '', saved: new Map() }
  try {
    download = await downloadAttachments(task)
  } catch (err) {
    console.error('[connector-worker] attachment download failed:', err?.message ?? err)
    await safeReport({
      taskId: task.taskId,
      leaseId: task.leaseId,
      status: 'failed',
      step: '附件下载失败',
      result: err?.message ?? String(err),
    })
    return
  }
  if (options.exec && !options.echo) await executeExec(task, download)
  else await executeEcho(task, download)
}

let stopping = false
const shutdownController = new AbortController()
function requestShutdown(signal) {
  if (stopping) return
  stopping = true
  shutdownController.abort()
  if (activeChild) killChild(activeChild)
  console.error(`[connector-worker] received ${signal}, shutting down`)
}
process.on('SIGINT', () => requestShutdown('SIGINT'))
process.on('SIGTERM', () => requestShutdown('SIGTERM'))
if (process.platform === 'win32') process.on('SIGBREAK', () => requestShutdown('SIGBREAK'))

async function backoffSleep(ms) {
  try {
    await sleep(ms, undefined, { signal: shutdownController.signal })
  } catch {
    // Aborted by shutdown signal.
  }
}

const heartbeatIntervalMs = Math.max(100, options.heartbeat * 1000)
let lastHeartbeatAt = 0
let processed = 0

while (!stopping) {
  if (Date.now() - lastHeartbeatAt >= heartbeatIntervalMs) {
    try {
      await sendHeartbeat({}, shutdownController.signal)
      lastHeartbeatAt = Date.now()
    } catch (err) {
      if (stopping) break
      if (err instanceof ApiError && (err.status === 401 || err.status === 403)) {
        console.error(`[connector-worker] authentication failed (${err.status}): ${err.message}`)
        process.exitCode = 1
        break
      }
      if (err instanceof ApiError && err.status >= 400 && err.status < 500) {
        console.error(`[connector-worker] heartbeat rejected (${err.status}): ${err.message}`)
        process.exitCode = 1
        break
      }
      console.error('[connector-worker] heartbeat failed:', err?.message ?? err)
      await backoffSleep(1500)
      continue
    }
  }

  let task = null
  try {
    task = await pullTask(shutdownController.signal)
  } catch (err) {
    if (stopping) break
    if (err instanceof ApiError && (err.status === 401 || err.status === 403)) {
      console.error(`[connector-worker] pull unauthorized (${err.status}): ${err.message}`)
      process.exitCode = 1
      break
    }
    if (err instanceof ApiError) {
      console.error(`[connector-worker] pull rejected (${err.status}): ${err.message}`)
    } else {
      console.error('[connector-worker] pull failed:', err?.message ?? err)
    }
    await backoffSleep(1500)
    continue
  }

  if (stopping) break
  if (!task) {
    if (Math.round(options.wait) <= 0) await backoffSleep(250)
    continue
  }
  try {
    await handleTask(task)
  } catch (err) {
    console.error('[connector-worker] task failed:', err?.message ?? err)
    if (err instanceof ApiError && (err.status === 401 || err.status === 403)) {
      process.exitCode = 1
      break
    }
  }
  processed += 1
  if (options.once) break
}

process.exitCode = process.exitCode ?? 0
