import { chromium } from 'playwright-core'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createApp } from '../server/dist/routes/app.js'
import { MemoryVault } from '../server/dist/vault/index.js'
import { discoverSystemBrowser } from '../server/dist/drivers/muse/browser.js'

const dir = mkdtempSync(join(tmpdir(), 'muse-ui-'))
const { app } = await createApp({ dir, serveWeb: true, seed: true, vault: new MemoryVault() })
let browser, vite

async function launchSmokeBrowser() {
  if (process.env.BROWSER_CHANNEL) {
    return chromium.launch({ channel: process.env.BROWSER_CHANNEL, headless: true })
  }
  if (process.env.MUSE_SMOKE_BROWSER === 'chromium') {
    return chromium.launch({ headless: true })
  }
  // Prefer Playwright-managed Chromium if installed, otherwise fall back cleanly to system browser
  try {
    return await chromium.launch({ headless: true })
  } catch {
    const sys = discoverSystemBrowser('auto')
    if (sys?.executablePath) {
      return chromium.launch({ executablePath: sys.executablePath, headless: true })
    }
    if (sys?.channel) {
      return chromium.launch({ channel: sys.channel, headless: true })
    }
    return chromium.launch({
      channel: process.platform === 'win32' ? 'msedge' : 'chrome',
      headless: true,
    })
  }
}

try {
  let url = await app.listen({ host: '127.0.0.1', port: 0 })
  if (process.argv.includes('--vite')) {
    process.env.MUSE_PORT = new URL(url).port
    const { createServer } = await import('vite')
    vite = await createServer({
      root: fileURLToPath(new URL('.', import.meta.url)),
      server: { port: 0 },
    })
    await vite.listen()
    url = vite.resolvedUrls.local[0]
  }
  browser = await launchSmokeBrowser()
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } })
  page.setDefaultTimeout(12000)
  const errors = []
  page.on('pageerror', (err) => errors.push(err.message))
  page.on('response', (res) => {
    if (res.status() >= 400) errors.push(res.status() + ' ' + res.url())
  })
  await page.goto(url)
  const button = (name) => page.getByRole('button', { name, exact: true })
  const click = async (name) => button(name).first().click()
  const visible = async (text) => page.getByText(text, { exact: true }).first().waitFor()

  // 1. Muse Studio Overview: Hero Office Canvas visible above the fold + KPI Ribbon + Theme Switch + Group Focus
  await visible('实时连接')
  await visible('运行总览')
  assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), 'dark')
  await click('切换黑白主题')
  assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), 'light')
  await click('切换黑白主题')
  assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), 'dark')
  await page.locator('.office-canvas').waitFor()
  const canvasBox = await page.locator('.office-canvas').boundingBox()
  assert.ok(canvasBox && canvasBox.width > 700 && canvasBox.y < 300, 'Office canvas should be hero centerpiece above the fold')
  await click('暂停动画')
  await click('继续动画')

  // Focus a group bay via group dock, then restore panoramic
  await page.locator('.group-tab').first().click()
  await visible('恢复全景')
  await click('恢复全景')

  // Toggle Avatar Matrix & open 3-Tab Account Drawer
  await click('头像矩阵')
  await visible('Muse 50')
  assert.equal(await page.locator('.matrix-tile').count(), 50)
  assert.ok((await page.locator('.muse-avatar-svg').count()) >= 50)
  await page.locator('.matrix-tile').first().click()
  await visible('实时输出流')
  await click('今日足迹')
  await visible('今日足迹时间线')
  await click('账号信息')
  await visible('标记需要重新登录')
  await click('关闭')
  await click('实时办公室')

  // 2. Command Palette (Cmd+K on macOS, Ctrl+K on Win/Linux)
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+k' : 'Control+k')
  await page.getByRole('dialog', { name: '全局命令面板' }).waitFor()
  await page.keyboard.press('Escape')

  // 3. Fleet Wall roster & table view
  await click('舰队墙')
  assert.equal(await page.locator('.muse').count(), 50)
  await click('表格')
  assert.equal(await page.locator('tbody tr').count(), 50)

  // 4. Bottom Master Agent Dock expands & summarizes progress
  await click('总结进度')
  await visible('查看批次')
  await click('收起智能体')

  // 5. New Batch flow + Batches Kanban/Table switch + Export
  await click('新建批次')
  await page.getByPlaceholder('输入希望 Muse 完成的任务…').fill('自动验收测试')
  await page.getByLabel('目标分组').selectOption({ label: '调研组' })
  await click('预览目标账号')
  await click('确认派发')
  await visible('自动验收测试')
  await click('生成批次总结')
  await page.locator('summary').first().waitFor()
  await click('后续跟进建议')
  await visible('后续跟进建议（人工审核后才会进入派单）')
  const [download] = await Promise.all([page.waitForEvent('download'), click('CSV')])
  assert.match(download.suggestedFilename(), /\.csv$/)

  // 6. Today view, rebuild, daily Markdown export & scheduled automation trigger
  await click('今日复盘')
  await click('重建日报')
  await visible('已从事件与任务重建日报')
  const [dailyMd] = await Promise.all([page.waitForEvent('download'), click('导出日报')])
  assert.match(dailyMd.suggestedFilename(), /^Muse-Daily-.*\.md$/)
  await visible('定时巡检与自动日报 (2)')
  await click('立即执行')

  // 7. Split-pane Approvals inbox
  await page.locator('nav button').last().click()
  await click('拒绝')
  await visible('已拒绝')

  // 8. Settings
  await click('设置')
  await click('保存设置')
  await visible('设置已保存')

  // 9. 1280x800 desktop check + 390x844 mobile zero-overflow check
  await click('运行总览')
  await page.setViewportSize({ width: 1280, height: 800 })
  const box1280 = await page.locator('.office-canvas').boundingBox()
  assert.ok(box1280 && box1280.width > 650 && box1280.y < 320)

  await page.setViewportSize({ width: 390, height: 844 })
  await visible('运行总览')
  assert.ok(await page.evaluate(() => document.body.scrollWidth <= innerWidth))
  assert.deepEqual(errors, [])
  console.log('Muse Studio smoke passed', vite ? 'Vite' : 'Fastify')
} finally {
  await browser?.close()
  await vite?.close()
  await app.close()
  rmSync(dir, { recursive: true, force: true })
}
