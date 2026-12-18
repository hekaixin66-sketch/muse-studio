import { fileURLToPath } from 'node:url'
import { createApp } from './routes/app.js'
import { acquireDirLock } from './core/lock.js'

if (process.platform !== 'win32' && typeof process.umask === 'function') {
  // Restrict default permissions on newly created DB, settings, vault, and profile files to user-only
  process.umask(0o077)
}

const port = Number(process.env.MUSE_PORT ?? 4317)
const dir = process.env.MUSE_DATA_DIR ?? fileURLToPath(new URL('../../../data/', import.meta.url))
const seedEnv = (process.env.MUSE_SEED ?? '').trim().toLowerCase()
// Default to clean production/real-account startup (0 mock accounts).
// Pass MUSE_SEED=mock (or 1/true) only when you explicitly want the 50-account demo.
const seed = ['mock', '1', 'true', 'demo'].includes(seedEnv)

let lock: ReturnType<typeof acquireDirLock>
try {
  lock = acquireDirLock(dir)
} catch (err) {
  console.error(err instanceof Error ? err.message : '数据目录锁定失败')
  process.exit(1)
}

process.once('exit', () => lock.release())

let app: Awaited<ReturnType<typeof createApp>>['app']
try {
  ;({ app } = await createApp({ dir, seed, serveWeb: true }))
} catch (err) {
  lock.release()
  console.error(err instanceof Error ? err.message : '初始化服务失败')
  process.exit(1)
}

let shutdownPromise: Promise<void> | null = null
const gracefulShutdown = () => {
  if (shutdownPromise) return shutdownPromise
  shutdownPromise = (async () => {
    const forceTimer = setTimeout(() => {
      lock.release()
      process.exit(0)
    }, 15_000)
    forceTimer.unref()
    try {
      await app.close()
    } finally {
      clearTimeout(forceTimer)
      lock.release()
    }
  })()
  return shutdownPromise
}

try {
  await app.listen({ host: '127.0.0.1', port })
  console.log('Muse Fleet Manager http://127.0.0.1:' + port + (seed ? '' : ' (seed=none)'))
  const signals: NodeJS.Signals[] =
    process.platform === 'win32'
      ? ['SIGINT', 'SIGTERM', 'SIGBREAK']
      : ['SIGINT', 'SIGTERM', 'SIGHUP']
  for (const signal of signals) {
    process.once(signal, () => {
      void gracefulShutdown()
    })
  }
} catch {
  await app.close()
  lock.release()
  console.error('无法启动服务，请检查本机端口 ' + port)
  process.exitCode = 1
}
