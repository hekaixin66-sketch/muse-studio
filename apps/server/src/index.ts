import { fileURLToPath } from 'node:url'
import { createApp } from './routes/app.js'
import { acquireDirLock } from './core/lock.js'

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

try {
  await app.listen({ host: '127.0.0.1', port })
  console.log('Muse Fleet Manager http://127.0.0.1:' + port + (seed ? '' : ' (seed=none)'))
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.once(signal, () => {
      void app.close().finally(() => lock.release())
    })
  }
} catch {
  await app.close()
  lock.release()
  console.error('无法启动服务，请检查本机端口 ' + port)
  process.exitCode = 1
}
