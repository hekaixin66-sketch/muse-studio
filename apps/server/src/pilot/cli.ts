import { setTimeout as wait } from 'node:timers/promises'
import { Fleet } from '../core/fleet.js'
import { DatabaseSync } from 'node:sqlite'
import { mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LocalVault, MemoryVault } from '../vault/index.js'
import { detectPythonRuntime } from '../drivers/muse/bridge.js'
import { getBrowserCapabilities } from '../drivers/muse/browser.js'
import { ProtocolDriver, ConnectorDriver } from '../drivers/adapters.js'
import { MockDriver } from '../drivers/mock.js'

const command = process.argv[2] ?? 'pilot-checklist'
switch (command) {
  case 'check-env': {
    const dir = await mkdtemp(join(tmpdir(), 'muse-pilot-'))
    try {
      const db = new DatabaseSync(join(dir, 'pilot.db'))
      const mode = db.prepare('PRAGMA journal_mode=WAL').get()
      db.close()
      const vaultA = new LocalVault(join(dir, 'vault'))
      const driver = new ProtocolDriver(vaultA)
      await driver.saveAuthorizedSession('test', '授权试点')
      const vaultB = new LocalVault(join(dir, 'vault'))
      const ok = (await vaultB.get('pilot-test')) === '授权试点'
      const vaultStatus = await vaultB.status()
      vaultA.close()
      vaultB.close()
      console.log({
        node: process.version,
        platform: process.platform,
        arch: process.arch,
        sqlite: mode,
        vault: { ...vaultStatus, roundtrip: ok },
        python: detectPythonRuntime(),
        browser: {
          guiAvailable: getBrowserCapabilities().guiAvailable,
          installed: getBrowserCapabilities().installed,
          reason: getBrowserCapabilities().reason,
        },
      })
      if (!ok || mode?.journal_mode !== 'wal') process.exitCode = 1
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
    break
  }
  case 'verify-capabilities': {
    const vault = new MemoryVault()
    console.table({
      protocol: new ProtocolDriver(vault).capabilities(),
      connector: new ConnectorDriver(vault).capabilities(),
    })
    console.log('仅检查能力声明。协议未连接，连接器仅预留拉取接口。')
    break
  }
  case 'simulate-sleep-recovery': {
    const dir = await mkdtemp(join(tmpdir(), 'muse-resume-'))
    const fleet = new Fleet({ dir, vault: new MemoryVault(), background: false, seed: false })
    try {
      await fleet.start()
      for (let i = 1; i <= 3; i++) await fleet.create({ driver: 'mock', name: 'Pilot ' + i, tags: [] })
      const start = Date.now()
      const stale = new Set<string>()
      const restored = new Map<string, number>()
      const off = fleet.hub.subscribe((e) => {
        if (e.type !== 'snapshot') return
        for (const a of e.accounts) {
          if (a.freshness === 'stale') stale.add(a.accountId)
          if (a.freshness === 'reconciled' && !restored.has(a.name))
            restored.set(a.name, Date.now() - start)
        }
      })
      fleet.tick(start + 3600000)
      while (restored.size < 3 && Date.now() - start < 5000) await wait(50)
      off()
      console.log({
        simulatedSleepMinutes: 60,
        stale: stale.size,
        reconciledMs: Object.fromEntries(restored),
      })
      if (stale.size !== 3 || restored.size !== 3) process.exitCode = 1
    } finally {
      await fleet.close()
      await rm(dir, { recursive: true, force: true })
    }
    break
  }
  case 'stress': {
    const countArg = Number(process.argv[3] ?? 50)
    const count = Number.isFinite(countArg) && countArg >= 3 ? Math.min(100, countArg) : 50
    const dir = await mkdtemp(join(tmpdir(), 'muse-stress-'))
    const mock = new MockDriver(dir, 40)
    const fleet = new Fleet({ dir, vault: new MemoryVault(), mock, background: false, seed: false, jitter: 8 })
    try {
      const t0 = Date.now()
      await fleet.start()
      const groups = ['调研组', '内容组', '竞品组', '运营组', '分析组']
      for (let i = 1; i <= count; i++) {
        await fleet.create({
          driver: 'mock',
          name: `Stress ${String(i).padStart(2, '0')}`,
          tags: [groups[(i - 1) % groups.length]],
        })
      }

      // 1. Sharded Map-Reduce batch (25 shards across available accounts)
      const shardCount = Math.min(25, count)
      const items = Array.from({ length: shardCount }, (_, i) => `目标主题-${i + 1}`)
      const shardPreview = await fleet.dispatch.previewBatch({
        instruction: '快速调研 {{item}}',
        strategy: 'shard',
        items,
      })
      await fleet.dispatch.dispatchBatch(shardPreview.id)

      // 2. Least-busy limited batch on remaining idle accounts
      const remain = Math.min(10, Math.max(1, count - shardCount))
      const lbPreview = await fleet.dispatch.previewBatch({
        instruction: '执行均衡巡检任务',
        strategy: 'least_busy',
        limit: remain,
      })
      await fleet.dispatch.dispatchBatch(lbPreview.id)

      // 3. Reauth expiry & recovery + simulated Windows sleep clock jump
      const firstId = fleet.accounts()[0].accountId
      await fleet.reauth(firstId)
      const afterReauth = fleet.registry.get(firstId).connection
      await fleet.restoreAuth(firstId)
      const afterRestore = fleet.registry.get(firstId).connection

      fleet.tick(Date.now() + 3600_000)
      await fleet.dispatch.idle()
      await wait(450)

      // 4. Run scheduled routines (health check + daily digest)
      const scheds = fleet.scheduler.list()
      for (const s of scheds) await fleet.scheduler.runNow(s.id)

      // Verify zero duplicate dispatches & zero cross-account attribution mismatches
      const dupes =
        fleet.db.one<{ n: number }>(
          'SELECT COUNT(*) n FROM (SELECT batchId, accountId, COUNT(*) c FROM tasks GROUP BY batchId, accountId HAVING c > 1)',
        )?.n ?? 0
      const mismatches =
        fleet.db.one<{ n: number }>(
          'SELECT COUNT(*) n FROM events e JOIN tasks t ON t.id=e.taskId WHERE e.accountId != t.accountId',
        )?.n ?? 0
      const rssMb = Math.round((process.memoryUsage().rss / 1024 / 1024) * 10) / 10
      const dbBytes = (await stat(join(dir, 'fleet.db'))).size

      const report = {
        accounts: count,
        shardedTasks: shardPreview.targets.length,
        leastBusyTasks: lbPreview.targets.length,
        reauthFlow: `${afterReauth} -> ${afterRestore}`,
        duplicateDispatches: dupes,
        crossAccountMismatches: mismatches,
        rssMb,
        dbKb: Math.round(dbBytes / 1024),
        durationMs: Date.now() - t0,
        passed: dupes === 0 && mismatches === 0 && afterReauth === 'auth_required' && afterRestore === 'online' && rssMb <= 250,
      }
      console.log(report)
      if (!report.passed) process.exitCode = 1
    } finally {
      await fleet.close()
      await rm(dir, { recursive: true, force: true })
    }
    break
  }
  case 'pilot-checklist':
    console.log(`仅使用 1–3 个本人已授权测试账号，逐项记录证据。当前为离线脚手架。
 □ 原生登录，人工完成验证和 CAPTCHA，核对身份、断开与续期
 □ 确认专用会话、任务 ID、事件归属与幂等回执
 □ 订阅实时事件，断线后按游标对账，验证重复事件与延迟产物
 □ 检查 Sentinel 可见性，仅在原生 Muse 人工审批
 □ Windows 休眠恢复，核对抖动重连与未确认投递，无重复派单
命令 check-env / verify-capabilities / simulate-sleep-recovery / stress [数量] / pilot-checklist`)
    break
  default:
    console.error('未知命令，请运行 pnpm pilot pilot-checklist')
    process.exitCode = 1
}
