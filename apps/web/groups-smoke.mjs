/**
 * Phase I (v0.9.0) — Groups & Network end-to-end UI smoke.
 *
 * Covers:
 *  - 7-item top navigation order / approvals-must-be-last invariant / 1280 single-row / 1100 & 390 two-row zero overflow
 *  - 群聊管理台: empty state, create modal (rules/historyLimit/mode/rounds/presets), stats strip,
 *    search / status pills / driver filter / sort / cards ↔ table, pin, archive / restore, clone, edit, delete
 *  - 沉浸式协作室: @ mention popup (keyboard + IME guard + chip linkage), live progress bar,
 *    ghost thinking rows, draft preserved while running, round focus, keyword filter, export .md,
 *    stop run, archived read-only banner + restore, failed reply copy + retry (retryOf chip)
 *  - 群管理面板: members tab (add/role/dirty guard/save), settings tab (no `members` in PATCH,
 *    safe save while running, clear messages + optional resetSessions), network tab (lazy matrix,
 *    in-group auto-mesh, deep link to 互联 page), protocol session reset (member + all)
 *  - 互联 page: pre-selected mesh accounts from deep link
 *  - Fleet Wall 拉群协作 (same-driver gate + prefilled new group modal)
 *  - Command Palette 群聊 search group + 3 quick actions
 *
 * Run: `node apps/web/groups-smoke.mjs` (Fastify) or `--vite`.
 * Requires the Phase I backend contract (groups clone/clear/retry/peers/auto-mesh, rules/pinned/archived/historyLimit).
 */
import { chromium } from 'playwright-core'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createApp } from '../server/dist/routes/app.js'
import { MemoryVault } from '../server/dist/vault/index.js'
import { discoverSystemBrowser } from '../server/dist/drivers/muse/browser.js'

const dir = mkdtempSync(join(tmpdir(), 'muse-groups-ui-'))
const { app } = await createApp({ dir, serveWeb: true, seed: true, vault: new MemoryVault() })
let browser, vite

async function launchSmokeBrowser() {
  if (process.env.BROWSER_CHANNEL) {
    return chromium.launch({ channel: process.env.BROWSER_CHANNEL, headless: true })
  }
  if (process.env.MUSE_SMOKE_BROWSER === 'chromium') {
    return chromium.launch({ headless: true })
  }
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

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

try {
  let url = await app.listen({ host: '127.0.0.1', port: 0 })
  const apiBase = url

  // Seed two unauthenticated Protocol accounts so Protocol-only UI (network tab,
  // session reset, failed reply + retry, clear-with-resetSessions) is exercised.
  const createAccount = async (name, driver) => {
    const res = await fetch(apiBase + '/api/accounts', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name, driver, tags: [] }),
    })
    assert.ok(res.ok, `create ${driver} account failed: ${res.status}`)
    return res.json()
  }
  const protoA = await createAccount('Proto A', 'protocol')
  const protoB = await createAccount('Proto B', 'protocol')
  assert.equal(protoA.driver, 'protocol')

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
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } })
  await context.grantPermissions(['clipboard-read', 'clipboard-write']).catch(() => {})
  const page = await context.newPage()
  page.setDefaultTimeout(15000)
  const errors = []
  const writes = []
  page.on('pageerror', (err) => errors.push(err.message))
  page.on('response', (res) => {
    if (res.status() < 400) return
    // This smoke intentionally seeds unauthenticated Protocol accounts; the 互联
    // page's single-account console legitimately receives 401 from their peer overview.
    if (res.status() === 401 && /\/api\/accounts\/[^/]+\/protocol\/peers$/.test(res.url())) return
    errors.push(res.status() + ' ' + res.url())
  })
  page.on('request', (req) => {
    let data = null
    if (req.method() !== 'GET') {
      try {
        data = req.postDataJSON()
      } catch {
        data = req.postData()
      }
    }
    writes.push({ method: req.method(), url: req.url(), data })
  })

  const button = (name, exact = true) => page.getByRole('button', { name, exact })
  const click = async (name) => button(name).first().click()
  const visible = async (text) => page.getByText(text, { exact: true }).first().waitFor()
  const toast = async (text) => {
    await page.locator('.notice', { hasText: text }).first().waitFor({ timeout: 8000 })
  }
  const card = (name) => page.locator('.grp-card', { hasText: name }).first()
  const panel = () => page.locator('#group-admin-panel')
  const api = async (path, init) => {
    const res = await fetch(apiBase + '/api/' + path, init)
    assert.ok(res.ok, `API ${path} failed: ${res.status}`)
    return res.json()
  }
  const waitRunGone = async (timeout = 45000) => {
    await page.locator('[role=progressbar]').waitFor({ state: 'detached', timeout })
    await page
      .locator('.grp-msg.ghost')
      .first()
      .waitFor({ state: 'detached', timeout: 5000 })
      .catch(() => {})
    await sleep(350)
  }

  await page.goto(url)
  await visible('实时连接')
  await visible('运行总览')

  /* ---------------------------------------------------------------------- *
   * 1. 7-item top navigation, approvals last, responsive single-row / two-row
   * ---------------------------------------------------------------------- */
  const navButtons = page.locator('nav button')
  assert.equal(await navButtons.count(), 7, 'top nav must have exactly 7 buttons')
  const navTexts = (await navButtons.allInnerTexts()).map((t) => t.replace(/\s+/g, ' ').trim())
  const expectedNav = ['运行总览', '舰队墙', '批次任务', '今日复盘', '群聊', '互联', '审批箱']
  expectedNav.forEach((label, index) => {
    assert.ok(
      navTexts[index].includes(label),
      `nav #${index + 1} should be ${label}, got ${navTexts[index]}`,
    )
  })
  assert.match(navTexts[6], /^审批箱/, 'approvals must be the last nav button')
  assert.ok(
    (await navButtons.last().locator('em').count()) > 0,
    'approvals badge must bind to p.id === approvals',
  )
  assert.equal(
    await navButtons.nth(4).locator('em').count(),
    0,
    '群聊 nav button must not carry a numeric badge',
  )
  assert.equal(
    await page.locator('main nav').count(),
    0,
    'pages must not add nested <nav> (use role=tablist)',
  )
  assert.ok((await page.locator('nav button.current').innerText()).includes('运行总览'))

  // 1280×800: compact single-row header, nothing wrapped or clipped.
  await page.setViewportSize({ width: 1280, height: 800 })
  await sleep(200)
  const compact = await page.evaluate(() => {
    const header = document.querySelector('header').getBoundingClientRect()
    const buttons = [...document.querySelectorAll('nav button')].map((b) => b.getBoundingClientRect())
    const actions = document.querySelector('.actions').getBoundingClientRect()
    return {
      headerH: Math.round(header.height),
      ys: [...new Set(buttons.map((r) => Math.round(r.y)))],
      maxRight: Math.max(...buttons.map((r) => r.right), actions.right),
      brandMeta: getComputedStyle(document.querySelector('.brand-meta')).display,
      navIdx: getComputedStyle(document.querySelector('.nav-idx')).display,
      overflow: document.documentElement.scrollWidth > innerWidth,
    }
  })
  assert.equal(compact.ys.length, 1, '1280×800: all 7 nav items must stay on a single row')
  assert.ok(compact.headerH <= 62, `1280×800 header must stay single-row (height=${compact.headerH})`)
  assert.ok(
    compact.maxRight <= 1280,
    `1280×800 nav/actions must not overflow (right=${compact.maxRight})`,
  )
  assert.equal(compact.brandMeta, 'none')
  assert.equal(compact.navIdx, 'none')
  assert.equal(compact.overflow, false)

  // 1100×800: two-row layout with horizontally scrollable nav strip.
  await page.setViewportSize({ width: 1100, height: 800 })
  await sleep(200)
  const mid = await page.evaluate(() => {
    const header = document.querySelector('header').getBoundingClientRect()
    const brand = document.querySelector('.brand').getBoundingClientRect()
    const nav = document.querySelector('nav')
    const navRect = nav.getBoundingClientRect()
    return {
      navTop: navRect.top,
      brandBottom: brand.bottom,
      overflowX: getComputedStyle(nav).overflowX,
      headerBottom: Math.round(header.bottom),
      navBottom: Math.round(navRect.bottom),
      overflow: document.documentElement.scrollWidth > innerWidth,
    }
  })
  assert.ok(mid.navTop >= mid.brandBottom - 2, '≤1100px: nav must wrap to the second row')
  assert.equal(mid.overflowX, 'auto', '≤1100px: nav strip must scroll horizontally')
  assert.ok(mid.navBottom <= mid.headerBottom + 1)
  assert.equal(mid.overflow, false)

  // 390×844: two rows, scrollable nav, zero horizontal page overflow.
  await page.setViewportSize({ width: 390, height: 844 })
  await sleep(250)
  const mobile = await page.evaluate(() => {
    const nav = document.querySelector('nav')
    return {
      navClient: nav.clientWidth,
      navScroll: nav.scrollWidth,
      navTop: Math.round(nav.getBoundingClientRect().top),
      brandBottom: Math.round(document.querySelector('.brand').getBoundingClientRect().bottom),
      overflow: document.documentElement.scrollWidth > innerWidth,
      sw: document.documentElement.scrollWidth,
    }
  })
  assert.ok(mobile.navTop >= mobile.brandBottom - 2, '390: nav must sit on the second row')
  assert.ok(mobile.navScroll > mobile.navClient, '390: nav strip must scroll horizontally')
  assert.equal(mobile.overflow, false, `390: overview must not overflow (${mobile.sw})`)

  await page.setViewportSize({ width: 1440, height: 900 })
  await sleep(200)

  /* ---------------------------------------------------------------------- *
   * 2. Command palette quick actions
   * ---------------------------------------------------------------------- */
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+k' : 'Control+k')
  await page.getByRole('dialog', { name: '全局命令面板' }).waitFor()
  await button('打开 群聊管理台').waitFor()
  await button('新建群聊').waitFor()
  await button('打开 Muse Network 互联').waitFor()
  await page.keyboard.press('Escape')

  /* ---------------------------------------------------------------------- *
   * 3. 群聊管理台 — empty state + create modal (rules / historyLimit / relay)
   * ---------------------------------------------------------------------- */
  await page.locator('nav button', { hasText: '群聊' }).click()
  await page.getByRole('heading', { name: '群聊', exact: true }).waitFor()
  await visible('SQUAD OPS // GROUP COMMAND')
  await visible('还没有群聊')
  const statText = async () => (await page.locator('.grp-stat-strip').innerText()).replace(/\s+/g, ' ')
  assert.match(await statText(), /活跃群 0/)

  await click('新建群聊')
  const newDialog = page.getByRole('dialog', { name: '新建群聊' })
  await newDialog.waitFor()
  await page.getByLabel('群聊名称').fill('验收攻坚组')
  await page.getByLabel('群目标 / 简介').fill('端到端验证群聊管理台与协作室')
  await page.getByLabel('群规').fill('只给结论，标注风险。')
  await page.getByLabel('上下文历史窗口').fill('12')
  const createMode = page.getByRole('group', { name: '默认协同模式' })
  await createMode.getByRole('button', { name: '接力圆桌' }).click()
  const createRounds = page.getByRole('group', { name: '默认接力轮次' })
  await createRounds.getByRole('button', { name: '2 轮', exact: true }).click()
  for (const name of ['Muse 01', 'Muse 02', 'Muse 03', 'Muse 04']) {
    await newDialog.locator('.grp-pick', { hasText: name }).first().click()
  }
  await newDialog.getByRole('button', { name: '产品交付组' }).click()
  await newDialog.getByRole('button', { name: '创建群聊 (4)' }).click()

  // Lands in the room; panel is open by default (≥1200px pushing sidebar).
  await page.locator('.grp-room-title h2', { hasText: '验收攻坚组' }).waitFor()
  await panel().waitFor()
  assert.equal(await button('群管理').getAttribute('aria-expanded'), 'true')
  const createWrite = writes.find((w) => w.method === 'POST' && /\/api\/groups$/.test(w.url))
  assert.ok(createWrite, 'POST /api/groups was not sent')
  assert.equal(createWrite.data.mode, 'relay')
  assert.equal(createWrite.data.maxRounds, 2)
  assert.equal(createWrite.data.historyLimit, 12)
  assert.equal(createWrite.data.rules, '只给结论，标注风险。')
  assert.equal(createWrite.data.members.length, 4)
  assert.deepEqual(
    createWrite.data.members.map((m) => m.role),
    ['产品经理', '设计师', '全栈开发', '质量审查'],
  )
  const groupAId = (await api('groups')).find((g) => g.name === '验收攻坚组').id

  // Pushing sidebar geometry at 1440: room left column + 340px panel side-by-side.
  const sidebar = await page.evaluate(() => {
    const room = document.querySelector('.grp-room').getBoundingClientRect()
    const p = document.querySelector('#group-admin-panel').getBoundingClientRect()
    return { roomRight: room.right, panelLeft: p.left, panelWidth: Math.round(p.width) }
  })
  assert.ok(
    sidebar.panelLeft >= sidebar.roomRight - 1,
    '≥1200px: admin panel must push (not overlap) the room',
  )
  assert.ok(
    Math.abs(sidebar.panelWidth - 340) <= 2,
    `panel should be 340px wide, got ${sidebar.panelWidth}`,
  )

  /* ---------------------------------------------------------------------- *
   * 4. 协作室 — @ mention popup (keyboard / IME guard / chips), live run
   * ---------------------------------------------------------------------- */
  const composer = page.getByLabel('群聊消息输入框')
  await composer.click()
  await composer.type('@')
  await page.getByRole('listbox', { name: '提及成员' }).waitFor()
  assert.equal(await page.locator('.grp-mention-opt').count(), 4)
  await page.keyboard.press('ArrowDown')
  await page.keyboard.press('Enter')
  assert.equal(await composer.inputValue(), '@Muse 02 ')
  const chip02 = page.locator('.grp-member', { hasText: 'Muse 02' }).first()
  assert.equal(
    await chip02.getAttribute('aria-pressed'),
    'true',
    'mention completion must sync with member chip',
  )

  // IME composing Enter must NEVER accept the popup or send.
  await composer.type('@')
  await page.getByRole('listbox', { name: '提及成员' }).waitFor()
  await composer.evaluate((el) => {
    el.dispatchEvent(
      new KeyboardEvent('keydown', {
        key: 'Enter',
        code: 'Enter',
        isComposing: true,
        bubbles: true,
        cancelable: true,
      }),
    )
  })
  await sleep(120)
  assert.equal(
    await page.getByRole('listbox', { name: '提及成员' }).count(),
    1,
    'IME composing Enter must not pick a mention',
  )
  assert.ok((await composer.inputValue()).endsWith('@'), 'IME Enter must leave composing text intact')
  await page.keyboard.press('Escape')
  await page.getByRole('listbox', { name: '提及成员' }).waitFor({ state: 'detached' })
  await page.keyboard.press('Backspace')
  assert.equal(await composer.inputValue(), '@Muse 02 ')

  // Clicking the chip off strips the @token from the text (bidirectional link).
  await chip02.click()
  assert.equal(await chip02.getAttribute('aria-pressed'), 'false')
  assert.equal(await composer.inputValue(), '', 'toggling chip off should remove the @name token')
  await composer.fill('请给出新品发布方案并分工')
  await button('发送').click()

  // Live run: progress bar, ghost thinking rows, stop button, send disabled but draft editable.
  await page.locator('[role=progressbar]').waitFor({ timeout: 8000 })
  const progressText = await page.locator('.grp-progress').innerText()
  assert.match(progressText, /RELAY/)
  assert.match(progressText, /第 \d+ \/ 2 轮/)
  assert.match(progressText, /回合/)
  const barValue = Number(await page.locator('[role=progressbar]').getAttribute('aria-valuenow'))
  assert.ok(barValue >= 0 && barValue <= 100)
  await page.locator('.grp-msg.ghost').first().waitFor({ timeout: 6000 })
  await button('停止协作').waitFor()
  assert.equal(await button('发送').isDisabled(), true, 'send must be disabled while a run is active')
  await composer.fill('运行中的草稿不应丢失')

  // Saving settings (rules) while running must NEVER prompt to abort and NEVER send members.
  await panel().getByRole('tab', { name: '设置' }).click()
  await panel().getByLabel('群规').fill('只给结论，标注风险。运行中可安全保存。')
  await panel().getByRole('button', { name: '保存设置' }).click()
  await toast('群设置已保存')
  const runningPatch = writes
    .filter((w) => w.method === 'PATCH' && w.url.includes('/groups/' + groupAId))
    .at(-1)
  assert.ok(runningPatch, 'settings PATCH not sent')
  assert.equal('members' in runningPatch.data, false, 'settings PATCH must never include members')
  assert.equal(runningPatch.data.rules, '只给结论，标注风险。运行中可安全保存。')

  await waitRunGone()
  assert.equal(await composer.inputValue(), '运行中的草稿不应丢失', 'unsent draft must survive the run')
  assert.equal(await button('发送').isDisabled(), false)

  // Round focus bar (relay with ≥2 rounds).
  const roundBar = page.getByRole('group', { name: '轮次聚焦' })
  await roundBar.waitFor()
  assert.deepEqual(
    (await roundBar.getByRole('button').allInnerTexts()).map((t) => t.trim()),
    ['全部', '第 1 轮', '第 2 轮'],
  )
  assert.equal(await page.locator('.grp-msg.muse').count(), 8, '4 members × 2 rounds = 8 muse replies')
  await roundBar.getByRole('button', { name: '第 2 轮', exact: true }).click()
  await sleep(200)
  assert.equal(await page.locator('.grp-msg.muse').count(), 4, 'round 2 focus shows 4 muse replies')
  assert.equal(
    await page.locator('.grp-msg.user').count(),
    1,
    'round focus keeps the user prompt anchor',
  )
  const round2Bodies = await page.locator('.grp-msg.muse .grp-msg-meta').allInnerTexts()
  assert.ok(round2Bodies.every((t) => t.includes('第 2 轮')))
  await roundBar.getByRole('button', { name: '全部', exact: true }).click()
  await sleep(150)
  assert.equal(await page.locator('.grp-msg.muse').count(), 8)

  // Keyword filter + clear.
  const keyword = page.getByLabel('过滤消息关键词')
  await keyword.fill('Muse 01')
  await sleep(200)
  const keywordCount = await page.locator('.grp-msg.muse').count()
  assert.ok(
    keywordCount > 0 && keywordCount < 8,
    `keyword filter should narrow the stream (got ${keywordCount})`,
  )
  const keywordBodies = await page.locator('.grp-msg.muse').allInnerTexts()
  assert.ok(
    keywordBodies.every((t) => t.includes('Muse 01')),
    'every filtered message must match the keyword',
  )
  await keyword.fill('zzz-no-match-keyword')
  await page.getByText('没有匹配的消息', { exact: false }).first().waitFor()
  await button('清除过滤条件').click()
  await sleep(200)
  assert.equal(await keyword.inputValue(), '')
  assert.equal(await page.locator('.grp-msg.muse').count(), 8)
  // Clear button inside the keyword input also works.
  await keyword.fill('Muse 01')
  await sleep(150)
  await page.getByRole('button', { name: '清除关键词' }).click()
  await sleep(200)
  assert.equal(await page.locator('.grp-msg.muse').count(), 8)

  // Export .md download contains group name + prompt.
  const [md] = await Promise.all([page.waitForEvent('download'), button('导出 .md').click()])
  assert.match(md.suggestedFilename(), /^Muse-Group-.*\.md$/)
  const mdPath = await md.path()
  const mdText = readFileSync(mdPath, 'utf8')
  assert.ok(mdText.includes('验收攻坚组'), 'export markdown should include group name')
  assert.ok(mdText.includes('请给出新品发布方案并分工'), 'export markdown should include user prompt')

  /* ---------------------------------------------------------------------- *
   * 5. 群管理面板 — members (independent save domain, dirty guard), settings
   * ---------------------------------------------------------------------- */
  await panel().getByRole('tab', { name: '成员' }).click()
  await panel().locator('.ga-add-item', { hasText: 'Muse 05' }).click()
  assert.equal(await panel().locator('.ga-member').count(), 5)
  await panel().locator('.ga-dirty-dot').waitFor()
  // Dirty guard: switching tabs asks for confirmation; cancel keeps edits.
  await panel().getByRole('tab', { name: '设置' }).click()
  const discardDialog = page.getByRole('alertdialog', { name: '有未保存的更改' })
  await discardDialog.waitFor()
  await discardDialog.getByRole('button', { name: '取消' }).click()
  await discardDialog.waitFor({ state: 'detached' })
  assert.equal(await panel().getByRole('tab', { name: '成员' }).getAttribute('aria-selected'), 'true')
  assert.equal(await panel().locator('.ga-member').count(), 5)
  // Undo resets dirty state, then re-add with a custom role and save.
  await panel().getByRole('button', { name: '撤销更改' }).click()
  assert.equal(await panel().locator('.ga-member').count(), 4)
  assert.equal(await panel().locator('.ga-dirty-dot').count(), 0)
  await panel().locator('.ga-add-item', { hasText: 'Muse 05' }).click()
  await panel().getByLabel('Muse 05 的角色').selectOption('质量审查')
  await panel().getByRole('button', { name: '保存成员变更' }).click()
  await toast('成员配置已保存')
  await sleep(250)
  const memberPatch = writes
    .filter((w) => w.method === 'PATCH' && w.url.includes('/groups/' + groupAId))
    .at(-1)
  assert.equal(memberPatch.data.members.length, 5)
  assert.deepEqual(
    Object.keys(memberPatch.data),
    ['members'],
    'members save must only send the members field',
  )
  assert.equal(memberPatch.data.members[4].role, '质量审查')
  assert.equal(await panel().locator('.ga-member').count(), 5)
  assert.equal(await panel().locator('.ga-dirty-dot').count(), 0)
  // Member chip strip reflects the 5th member.
  assert.equal(await page.locator('.grp-member:not(.grp-all)').count(), 5)

  // Settings tab: description explicitly cleared to '', rules/history/name saved, never members.
  await panel().getByRole('tab', { name: '设置' }).click()
  assert.equal(await panel().getByLabel('群聊名称').inputValue(), '验收攻坚组')
  assert.equal(await panel().getByLabel('上下文历史窗口').inputValue(), '12')
  assert.ok((await panel().getByLabel('群规').inputValue()).includes('运行中可安全保存'))
  await panel().getByLabel('群聊名称').fill('验收攻坚组·改')
  await panel().getByLabel('群目标 / 简介').fill('')
  await panel().getByLabel('上下文历史窗口').fill('6')
  // Unsaved change → switching tab asks; confirm discard reverts local edits.
  await panel().getByRole('tab', { name: '成员' }).click()
  await discardDialog.waitFor()
  await discardDialog.getByRole('button', { name: '放弃更改' }).click()
  await panel().locator('.ga-tab.active', { hasText: '成员' }).waitFor()
  await panel().getByRole('tab', { name: '设置' }).click()
  await panel().getByLabel('群聊名称').waitFor()
  assert.equal(await panel().getByLabel('群聊名称').inputValue(), '验收攻坚组')
  // Now save for real.
  await panel().getByLabel('群聊名称').fill('验收攻坚组·改')
  await panel().getByLabel('群目标 / 简介').fill('')
  await panel().getByLabel('上下文历史窗口').fill('6')
  await panel().getByRole('button', { name: '保存设置' }).click()
  await toast('群设置已保存')
  await sleep(300)
  const settingsPatch = writes
    .filter((w) => w.method === 'PATCH' && w.url.includes('/groups/' + groupAId))
    .at(-1)
  assert.equal('members' in settingsPatch.data, false, 'settings PATCH must never carry members')
  assert.equal(settingsPatch.data.name, '验收攻坚组·改')
  assert.equal(
    settingsPatch.data.description,
    '',
    'cleared description must be sent explicitly as empty string',
  )
  assert.equal(settingsPatch.data.historyLimit, 6)
  assert.ok((await page.locator('.grp-room-title h2').innerText()).includes('验收攻坚组·改'))
  assert.equal(
    await panel().getByRole('tab', { name: '网络' }).count(),
    0,
    'mock groups must not expose the network tab',
  )

  // Panel collapse / re-open (aria-expanded + localStorage memory).
  await button('收起群管理面板').click()
  await panel().waitFor({ state: 'detached' })
  assert.equal(await button('群管理').getAttribute('aria-expanded'), 'false')
  assert.equal(await page.evaluate(() => localStorage.getItem('muse-group-panel-open')), '0')
  await button('群管理').click()
  await panel().waitFor()
  assert.equal(await button('群管理').getAttribute('aria-expanded'), 'true')

  /* ---------------------------------------------------------------------- *
   * 6. Back to console: cards, pin, clone, edit, search/filters, archive, delete
   * ---------------------------------------------------------------------- */
  await page.locator('.grp-back').click()
  await page.getByRole('heading', { name: '群聊', exact: true }).waitFor()
  await card('验收攻坚组·改').waitFor()
  assert.match(await statText(), /活跃群 1/)
  const cardText = await card('验收攻坚组·改').innerText()
  assert.ok(cardText.includes('5 位成员'))
  assert.ok(cardText.includes('接力 · 2 轮'))
  assert.ok(cardText.includes('→'), 'relay role flow should use →')

  // Pin / unpin.
  const pinButton = card('验收攻坚组·改').getByRole('button', { name: /置顶 验收攻坚组·改/ })
  assert.equal(await pinButton.getAttribute('aria-pressed'), 'false')
  await pinButton.click()
  await toast('已置顶')
  await card('验收攻坚组·改').locator('.grp-pin.active', { hasText: 'PIN' }).waitFor()
  assert.equal(await card('验收攻坚组·改').locator('.grp-pin').getAttribute('aria-pressed'), 'true')
  assert.equal((await api('groups/' + groupAId)).pinned, true)

  // Clone via prefilled modal → POST /groups/:id/clone.
  await card('验收攻坚组·改').getByRole('button', { name: '克隆', exact: true }).click()
  const cloneDialog = page.getByRole('dialog', { name: '克隆群聊' })
  await cloneDialog.waitFor()
  assert.equal(await page.getByLabel('新群聊名称').inputValue(), '验收攻坚组·改 副本')
  await page.getByLabel('新群聊名称').fill('验收攻坚组·副本')
  await cloneDialog.getByRole('button', { name: '确认克隆' }).click()
  await toast('已克隆群聊')
  await card('验收攻坚组·副本').waitFor()
  assert.equal(await page.locator('.grp-card').count(), 2)
  assert.match(await statText(), /活跃群 2/)
  const cloneReq = writes.find((w) => w.method === 'POST' && w.url.endsWith('/clone'))
  assert.ok(cloneReq, 'clone endpoint not called')
  assert.deepEqual(cloneReq.data, { name: '验收攻坚组·副本' })

  // Edit → enters room with settings tab active + panel open.
  await card('验收攻坚组·副本').getByRole('button', { name: '编辑', exact: true }).click()
  await page.locator('.grp-room-title h2', { hasText: '验收攻坚组·副本' }).waitFor()
  await panel().waitFor()
  assert.equal(await panel().getByRole('tab', { name: '设置' }).getAttribute('aria-selected'), 'true')
  assert.equal(await panel().getByLabel('群聊名称').inputValue(), '验收攻坚组·副本')
  assert.equal(await panel().getByLabel('上下文历史窗口').inputValue(), '6')
  assert.ok((await panel().getByLabel('群规').inputValue()).includes('运行中可安全保存'))
  await page.locator('.grp-back').click()
  await card('验收攻坚组·副本').waitFor()

  // Search by role, no-match empty state, clear.
  const search = page.getByLabel('搜索群聊')
  await search.fill('质量审查')
  await sleep(200)
  assert.equal(await page.locator('.grp-card').count(), 2, 'role search matches members of both groups')
  await search.fill('zzz-no-such-group')
  await visible('没有符合条件的群聊')
  await button('清除筛选').click()
  assert.equal(await page.locator('.grp-card').count(), 2)
  await search.fill('副本')
  await sleep(200)
  assert.equal(await page.locator('.grp-card').count(), 1)
  await page.getByRole('button', { name: '清除搜索' }).click()
  assert.equal(await page.locator('.grp-card').count(), 2)

  // Status pills / driver filter / sort.
  const statusPills = page.getByRole('group', { name: '状态筛选' })
  await statusPills.getByRole('button', { name: /^已归档/ }).click()
  await visible('没有符合条件的群聊')
  await statusPills.getByRole('button', { name: /^全部/ }).click()
  assert.equal(await page.locator('.grp-card').count(), 2)
  await page.getByLabel('驱动筛选').selectOption('protocol')
  await visible('没有符合条件的群聊')
  await page.getByLabel('驱动筛选').selectOption('all')
  await page.getByLabel('排序方式').selectOption('name')
  await page.getByLabel('排序方式').selectOption('recent')
  await page.getByLabel('排序方式').selectOption('messages')
  await page.getByLabel('排序方式').selectOption('pinned')
  assert.equal(await page.locator('.grp-card').count(), 2)

  // Table view.
  await page.getByRole('button', { name: '列表视图' }).click()
  await page.locator('.grp-table tbody tr').first().waitFor()
  assert.equal(await page.locator('.grp-table tbody tr').count(), 2)
  assert.ok(
    (await page.locator('.grp-table tbody tr', { hasText: '验收攻坚组·副本' }).innerText()).includes(
      '0',
    ),
  )
  await page.getByRole('button', { name: '卡片视图' }).click()
  await card('验收攻坚组·副本').waitFor()

  // Archive from console card → stats exclude archived, pill count, read-only room + restore banner.
  const beforeStats = await statText()
  assert.match(beforeStats, /活跃群 2/)
  assert.match(beforeStats, /成员席位 10/)
  await card('验收攻坚组·副本').getByRole('button', { name: '归档', exact: true }).click()
  await toast('已归档')
  await sleep(300)
  assert.equal(await card('验收攻坚组·副本').evaluate((el) => el.classList.contains('archived')), true)
  const afterArchive = await statText()
  assert.match(afterArchive, /活跃群 1/, 'archived groups must be excluded from active stat')
  assert.match(afterArchive, /成员席位 5/)
  assert.match(await statusPills.innerText(), /已归档\s*1/)
  await card('验收攻坚组·副本').getByRole('button', { name: '进入协作室' }).click()
  await page.locator('.grp-archived-banner').waitFor()
  await visible('该群聊已归档（只读）')
  assert.equal(await page.getByLabel('群聊消息输入框').count(), 0, 'archived room must be read-only')
  await button('恢复群聊').last().click()
  await toast('群聊已恢复')
  await page.getByLabel('群聊消息输入框').waitFor()
  await sleep(250)
  assert.equal(await page.locator('.grp-archived-banner').count(), 0)

  // Archive via settings danger zone (confirm dialog) → restore via console card.
  await panel().getByRole('tab', { name: '设置' }).click()
  await panel().getByRole('button', { name: '归档', exact: true }).click()
  const archiveDialog = page.getByRole('alertdialog', { name: '归档群聊？' })
  await archiveDialog.waitFor()
  await archiveDialog.getByRole('button', { name: '归档群聊' }).click()
  await toast('群聊已归档')
  await page.locator('.grp-archived-banner').waitFor()
  await page.locator('.grp-back').click()
  await statusPills.getByRole('button', { name: /^已归档/ }).click()
  await sleep(200)
  assert.equal(await page.locator('.grp-card').count(), 1)
  assert.equal(await card('验收攻坚组·副本').locator('.grp-pin').count(), 1)
  await card('验收攻坚组·副本').getByRole('button', { name: '恢复', exact: true }).click()
  await toast('已恢复')
  await statusPills.getByRole('button', { name: /^全部/ }).click()
  await sleep(250)

  // Delete clone: cancel first, then confirm (dialog shows group name + message count).
  await card('验收攻坚组·副本').getByRole('button', { name: '删除', exact: true }).click()
  const deleteDialog = page.getByRole('alertdialog', { name: '删除群聊' })
  await deleteDialog.waitFor()
  const deleteText = await deleteDialog.innerText()
  assert.ok(
    deleteText.includes('验收攻坚组·副本') && deleteText.includes('0') && deleteText.includes('条消息'),
  )
  await deleteDialog.getByRole('button', { name: '取消' }).click()
  await deleteDialog.waitFor({ state: 'detached' })
  assert.equal(await page.locator('.grp-card').count(), 2)
  await card('验收攻坚组·副本').getByRole('button', { name: '删除', exact: true }).click()
  await deleteDialog.getByRole('button', { name: '确认删除' }).click()
  await toast('已删除')
  await card('验收攻坚组·副本').waitFor({ state: 'detached' })
  assert.equal(await page.locator('.grp-card').count(), 1)

  /* ---------------------------------------------------------------------- *
   * 7. Protocol group: failed reply, retry, sessions reset, network tab, clear
   * ---------------------------------------------------------------------- */
  await click('新建群聊')
  await newDialog.waitFor()
  await page.getByLabel('群聊名称').fill('Proto 攻坚组')
  await newDialog.locator('.grp-driver-tabs button', { hasText: '直连 Protocol' }).click()
  for (const name of ['Proto A', 'Proto B']) {
    await newDialog.locator('.grp-pick', { hasText: name }).first().click()
  }
  await newDialog.getByRole('button', { name: '创建群聊 (2)' }).click()
  await page.locator('.grp-room-title h2', { hasText: 'Proto 攻坚组' }).waitFor()
  await panel().waitFor()
  const groupCId = (await api('groups')).find((g) => g.name === 'Proto 攻坚组').id

  // Members tab: Protocol session disclosure, copy, reset member + reset all.
  await panel().getByRole('tab', { name: '成员' }).click()
  const firstMember = panel().locator('.ga-member', { hasText: 'Proto A' }).first()
  await firstMember.locator('.ga-session-toggle').click()
  await firstMember.getByText('remoteSessionId', { exact: true }).waitFor()
  await firstMember.getByText('museId', { exact: true }).waitFor()
  await firstMember.getByRole('button', { name: '重置会话' }).click()
  const resetMemberDialog = page.getByRole('alertdialog', { name: '重置成员会话' })
  await resetMemberDialog.waitFor()
  await resetMemberDialog.getByRole('button', { name: '重置会话' }).click()
  await toast('已重置')
  const resetMemberReq = writes.find((w) => w.method === 'POST' && w.url.endsWith('/sessions/reset'))
  assert.deepEqual(resetMemberReq.data, { scope: 'member', accountId: protoA.accountId })
  await panel().getByRole('button', { name: '重置全群会话' }).click()
  const resetAllDialog = page.getByRole('alertdialog', { name: '重置全群会话' })
  await resetAllDialog.waitFor()
  await resetAllDialog.getByRole('button', { name: '重置会话' }).click()
  await toast('已重置全群 Protocol 会话')
  const resetAllReq = writes
    .filter((w) => w.method === 'POST' && w.url.endsWith('/sessions/reset'))
    .at(-1)
  assert.deepEqual(resetAllReq.data, { scope: 'all' })

  // Send → both Protocol accounts are unauthenticated, so replies fail quickly.
  await composer.fill('请 Proto 成员协作')
  await button('发送').click()
  await page.waitForFunction(() => document.querySelectorAll('.grp-msg.failed').length >= 2, null, {
    timeout: 20000,
  })
  await sleep(500)
  assert.equal(await page.locator('.grp-msg.failed').count(), 2)
  const failedCard = page.locator('.grp-msg.failed').first()
  assert.ok((await failedCard.innerText()).includes('失败'))
  // Copy error.
  await failedCard.getByRole('button', { name: '复制错误' }).click()
  await toast('已复制错误信息')
  // Retry the first failed reply → new retry reply carries the 「重试」 chip.
  const beforeMuse = await page.locator('.grp-msg.muse').count()
  await failedCard.getByRole('button', { name: '重试', exact: true }).click()
  await page.waitForFunction((n) => document.querySelectorAll('.grp-msg.muse').length > n, beforeMuse, {
    timeout: 20000,
  })
  await page
    .locator('.grp-retried, .grp-msg.muse .net-chip.live', { hasText: '重试' })
    .first()
    .waitFor({ timeout: 15000 })
  assert.ok(
    writes.some((w) => w.method === 'POST' && /\/messages\/[^/]+\/retry$/.test(w.url)),
    'retry endpoint not called',
  )
  await sleep(600)
  await page
    .locator('[role=progressbar]')
    .waitFor({ state: 'detached', timeout: 20000 })
    .catch(() => {})

  // Network tab (lazy): matrix + in-group auto-mesh + "open in 互联 page" deep link.
  assert.ok(
    writes.every((w) => !w.url.endsWith('/groups/' + groupCId + '/peers')),
    'group peers matrix must be lazily fetched only when the network tab opens',
  )
  await panel().getByRole('tab', { name: '网络' }).click()
  await visible('原生互联非群聊前置条件')
  await panel().locator('.ga-ms-row').first().waitFor()
  assert.equal(await panel().locator('.ga-ms-row').count(), 2)
  assert.ok(
    writes.some((w) => w.method === 'GET' && w.url.endsWith('/groups/' + groupCId + '/peers')),
    'opening network tab must fetch the peers matrix',
  )
  // Unauthenticated Protocol accounts are offline → Auto-Mesh button is guarded off.
  const meshBtn = panel().getByRole('button', { name: /一键群内 Auto-Mesh/ })
  assert.equal(await meshBtn.isDisabled(), true, 'auto-mesh disabled when < 2 members are online')

  // Simulate 2 online Protocol members + Auto-Mesh response to verify full UI result rendering.
  await page.route('**/api/groups/' + groupCId + '/peers', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        groupId: groupCId,
        driver: 'protocol',
        members: [
          {
            accountId: protoA.accountId,
            accountName: 'Proto A',
            connection: 'online',
            museId: 'muse-a',
            supported: true,
            availability: 'available',
            peerCount: 0,
            pendingCount: 0,
          },
          {
            accountId: protoB.accountId,
            accountName: 'Proto B',
            connection: 'online',
            museId: 'muse-b',
            supported: true,
            availability: 'available',
            peerCount: 0,
            pendingCount: 0,
          },
        ],
        edges: [
          {
            accountAId: protoA.accountId,
            accountAName: 'Proto A',
            museAId: 'muse-a',
            accountBId: protoB.accountId,
            accountBName: 'Proto B',
            museBId: 'muse-b',
            status: 'disconnected',
          },
        ],
        connectedPairs: 0,
        totalPairs: 1,
        syncedAt: new Date().toISOString(),
      }),
    }),
  )
  await page.route('**/api/groups/' + groupCId + '/auto-mesh', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        ok: true,
        totalPairs: 1,
        connected: 1,
        pending: 0,
        failed: 0,
        pairs: [
          {
            accountAId: protoA.accountId,
            accountAName: 'Proto A',
            museAId: 'muse-a',
            accountBId: protoB.accountId,
            accountBName: 'Proto B',
            museBId: 'muse-b',
            status: 'connected',
            message: '已自动完成邀请、接受与关系确认，互联已生效',
          },
        ],
        generatedAt: new Date().toISOString(),
      }),
    }),
  )
  await panel().getByRole('button', { name: '刷新', exact: true }).click()
  await page.waitForFunction(() => {
    const btn = document.querySelector('#group-admin-panel .ga-note-actions button')
    return btn && !btn.hasAttribute('disabled')
  })
  await meshBtn.click()
  await panel().locator('.net-mesh-result').waitFor({ timeout: 20000 })
  const meshText = await panel().locator('.net-mesh-result').innerText()
  assert.ok(meshText.includes('配对总数') && meshText.includes('已连通'))
  assert.ok(
    writes.some((w) => w.method === 'POST' && w.url.endsWith('/groups/' + groupCId + '/auto-mesh')),
    'in-group auto-mesh endpoint not called',
  )
  await page.unroute('**/api/groups/' + groupCId + '/peers')
  await page.unroute('**/api/groups/' + groupCId + '/auto-mesh')
  await panel().getByRole('button', { name: '在互联页打开' }).click()
  await page.getByRole('heading', { name: 'Muse Network 互联', exact: true }).waitFor()
  await visible('NATIVE PEER MESH // AUTO-MESH')
  const preselected = await page.locator('.net-mesh-item[aria-pressed="true"]').count()
  assert.equal(preselected, 2, 'openNetwork({ meshAccountIds }) must preselect the group members')
  await button('前往群聊').click()
  await page.getByRole('heading', { name: '群聊', exact: true }).waitFor()

  // Back into Proto group → clear messages with resetSessions checkbox.
  await card('Proto 攻坚组').getByRole('button', { name: '进入协作室' }).click()
  await panel().waitFor()
  await panel().getByRole('tab', { name: '设置' }).click()
  await panel().getByRole('button', { name: '清空', exact: true }).click()
  const clearDialog = page.getByRole('alertdialog', { name: '清空消息记录' })
  await clearDialog.waitFor()
  const clearCheck = clearDialog.locator('.confirm-check input[type=checkbox]')
  assert.equal(await clearCheck.count(), 1, 'protocol groups offer resetSessions checkbox')
  await clearCheck.check()
  await clearDialog.getByRole('button', { name: '确认清空' }).click()
  await toast('已清空群聊消息记录')
  await page.locator('.grp-stream-empty', { hasText: '还没有消息' }).waitFor()
  const clearReq = writes.find(
    (w) => w.method === 'DELETE' && w.url.includes('/groups/' + groupCId + '/messages'),
  )
  assert.ok(
    clearReq && clearReq.url.includes('resetSessions=true'),
    'clear must pass resetSessions=true',
  )

  // Delete Proto group from the settings danger zone (no stray 404s allowed).
  await panel().getByRole('button', { name: '删除', exact: true }).click()
  const adminDelete = page.getByRole('alertdialog', { name: '删除群聊' })
  await adminDelete.waitFor()
  assert.ok((await adminDelete.innerText()).includes('Proto 攻坚组'))
  await adminDelete.getByRole('button', { name: '确认删除' }).click()
  await toast('已删除')
  await page.getByRole('heading', { name: '群聊', exact: true }).waitFor()
  await card('Proto 攻坚组').waitFor({ state: 'detached' })

  /* ---------------------------------------------------------------------- *
   * 8. Run controls: stop, running card scan + disabled archive/delete, clear (mock)
   * ---------------------------------------------------------------------- */
  await card('验收攻坚组·改').getByRole('button', { name: '进入协作室' }).click()
  await composer.waitFor()
  await composer.fill('停止协作演练')
  await button('发送').click()
  await page.locator('[role=progressbar]').waitFor({ timeout: 8000 })
  await button('停止协作').click()
  await toast('已停止本次协作')
  await page.locator('[role=progressbar]').waitFor({ state: 'detached', timeout: 15000 })
  await sleep(300)

  // Start another run, jump back to console: card shows scanline + running chip and blocks archive/delete.
  await composer.fill('运行中卡片状态演练')
  await button('发送').click()
  await page.locator('[role=progressbar]').waitFor({ timeout: 8000 })
  await page.locator('.grp-back').click()
  await card('验收攻坚组·改').waitFor()
  assert.equal(await card('验收攻坚组·改').evaluate((el) => el.classList.contains('running')), true)
  assert.equal(
    await card('验收攻坚组·改').locator('.grp-card-scan').count(),
    1,
    'running card needs top scanline',
  )
  assert.equal(
    await card('验收攻坚组·改').getByRole('button', { name: '归档', exact: true }).isDisabled(),
    true,
  )
  assert.equal(
    await card('验收攻坚组·改').getByRole('button', { name: '删除', exact: true }).isDisabled(),
    true,
  )
  assert.equal(
    await card('验收攻坚组·改').getByRole('button', { name: '克隆', exact: true }).isEnabled(),
    true,
  )
  await card('验收攻坚组·改').getByRole('button', { name: '进入协作室' }).click()
  await button('停止协作').waitFor({ timeout: 5000 })
  await button('停止协作').click()
  await toast('已停止本次协作')
  await waitRunGone(20000)

  // Clear mock group messages (no resetSessions checkbox for mock driver).
  await panel().getByRole('tab', { name: '设置' }).click()
  await panel().getByRole('button', { name: '清空', exact: true }).click()
  const mockClear = page.getByRole('alertdialog', { name: '清空消息记录' })
  await mockClear.waitFor()
  assert.equal(
    await mockClear.locator('.confirm-check').count(),
    0,
    'mock groups must not show Protocol reset checkbox',
  )
  await mockClear.getByRole('button', { name: '确认清空' }).click()
  await toast('已清空群聊消息记录')
  await page.locator('.grp-stream-empty', { hasText: '还没有消息' }).waitFor()
  await page.locator('.grp-back').click()
  await card('验收攻坚组·改').waitFor()

  /* ---------------------------------------------------------------------- *
   * 9. Fleet Wall 拉群协作 (same-driver gate + prefilled modal)
   * ---------------------------------------------------------------------- */
  await page.locator('nav button', { hasText: '舰队墙' }).click()
  await page.locator('.muse').first().waitFor()
  await button('多选派单').click()
  const wallCard = (name) => page.locator('.muse', { hasText: name }).first()
  await wallCard('Muse 06').locator('input[type=checkbox]').first().check()
  await wallCard('Muse 07').locator('input[type=checkbox]').first().check()
  assert.equal(await button('拉群协作').isEnabled(), true)
  await button('拉群协作').click()
  await newDialog.waitFor()
  assert.equal(
    await newDialog.locator('.grp-roster-row').count(),
    2,
    '拉群协作 must prefill the selected members',
  )
  assert.equal(
    await newDialog
      .locator('.grp-driver-tabs button.active')
      .innerText()
      .then((t) => t.includes('模拟 Mock')),
    true,
  )
  await page.getByLabel('群聊名称').fill('舰队拉群组')
  await newDialog.getByRole('button', { name: '创建群聊 (2)' }).click()
  await page.locator('.grp-room-title h2', { hasText: '舰队拉群组' }).waitFor()
  assert.equal(await page.locator('.grp-member:not(.grp-all)').count(), 2)
  assert.equal(await page.locator('.grp-member', { hasText: 'Muse 06' }).count(), 1)
  assert.equal(await page.locator('.grp-member', { hasText: 'Muse 07' }).count(), 1)
  await page.locator('.grp-back').click()
  await card('舰队拉群组').waitFor()

  // Mixed drivers disabled with a visible reason.
  await page.locator('nav button', { hasText: '舰队墙' }).click()
  await page.locator('.muse').first().waitFor()
  await button('多选派单').click()
  await wallCard('Muse 08').locator('input[type=checkbox]').first().check()
  await wallCard('Proto A').locator('input[type=checkbox]').first().check()
  assert.equal(
    await button('拉群协作').isDisabled(),
    true,
    'mixed-driver selection must disable 拉群协作',
  )
  await page.getByText('群聊仅支持同驱动账号', { exact: false }).first().waitFor()
  await button('退出多选').click()

  /* ---------------------------------------------------------------------- *
   * 10. Command palette: 群聊 search group → room, quick actions
   * ---------------------------------------------------------------------- */
  const openPalette = async () => {
    await page.keyboard.press(process.platform === 'darwin' ? 'Meta+k' : 'Control+k')
    await page.getByRole('dialog', { name: '全局命令面板' }).waitFor()
  }
  await openPalette()
  await page.getByPlaceholder('搜索 Muse 账号、分组、批次或操作…').fill('验收攻坚组')
  const cmdGroups = page.locator('.cmd-group', { hasText: '群聊' })
  await cmdGroups.locator('.cmd-item', { hasText: '验收攻坚组·改' }).first().waitFor()
  await cmdGroups.locator('.cmd-item', { hasText: '验收攻坚组·改' }).first().click()
  await page.locator('.grp-room-title h2', { hasText: '验收攻坚组·改' }).waitFor()

  // Quick action from inside the room → returns to the console (view switch).
  await openPalette()
  await button('打开 群聊管理台').click()
  await page.getByRole('heading', { name: '群聊', exact: true }).waitFor()
  // Quick action → network page; then 前往群聊 back.
  await openPalette()
  await button('打开 Muse Network 互联').click()
  await page.getByRole('heading', { name: 'Muse Network 互联', exact: true }).waitFor()
  await button('前往群聊').click()
  await page.getByRole('heading', { name: '群聊', exact: true }).waitFor()
  // Quick action → new group modal.
  await openPalette()
  await page
    .getByRole('dialog', { name: '全局命令面板' })
    .getByRole('button', { name: '新建群聊', exact: true })
    .click()
  await newDialog.waitFor()
  await newDialog.getByRole('button', { name: '取消' }).click()
  await newDialog.waitFor({ state: 'detached' })

  /* ---------------------------------------------------------------------- *
   * 11. 390×844 mobile: zero overflow on 群聊 / 协作室 / 互联 + full-screen sheet
   * ---------------------------------------------------------------------- */
  await page.setViewportSize({ width: 390, height: 844 })
  await page.reload()
  await page.locator('nav button').first().waitFor()
  await page.locator('nav button', { hasText: '群聊' }).click()
  await page.getByRole('heading', { name: '群聊', exact: true }).waitFor()
  await sleep(300)
  const overflow = () => page.evaluate(() => document.documentElement.scrollWidth > innerWidth)
  assert.equal(await overflow(), false, '390: groups console must not overflow')
  await card('验收攻坚组·改').getByRole('button', { name: '进入协作室' }).click()
  await page.locator('.grp-room').waitFor()
  await sleep(350)
  assert.equal(await panel().count(), 0, '<1200px: admin panel starts closed (overlay drawer)')
  assert.equal(await overflow(), false, '390: group room must not overflow')
  await button('群管理').click()
  await panel().waitFor()
  const sheet = await page.evaluate(() => {
    const r = document.querySelector('#group-admin-panel').getBoundingClientRect()
    return {
      x: Math.round(r.x),
      w: Math.round(r.width),
      h: Math.round(r.height),
      pos: getComputedStyle(document.querySelector('#group-admin-panel')).position,
    }
  })
  assert.equal(sheet.pos, 'fixed')
  assert.equal(sheet.w, 390, '<768px: admin panel must be a full-screen sheet')
  assert.equal(sheet.x, 0)
  await page.locator('.ga-backdrop').waitFor()
  await button('收起群管理面板').click()
  await panel().waitFor({ state: 'detached' })
  assert.equal(await overflow(), false, '390: group room with panel closed must not overflow')
  await page.locator('nav button', { hasText: '互联' }).click()
  await page.getByRole('heading', { name: 'Muse Network 互联', exact: true }).waitFor()
  await sleep(250)
  assert.equal(await overflow(), false, '390: peers page must not overflow')

  await page.setViewportSize({ width: 1440, height: 900 })
  await sleep(200)
  assert.deepEqual(errors, [], 'no page errors or HTTP ≥400 responses expected')
  console.log('Muse Groups smoke passed', vite ? 'Vite' : 'Fastify')
} finally {
  await browser?.close()
  await vite?.close()
  await app.close()
  rmSync(dir, { recursive: true, force: true })
}
