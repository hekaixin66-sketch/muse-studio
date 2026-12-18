import { useEffect, useMemo, useRef, useState } from 'react'
import type { Account } from '@muse/shared'
import {
  connection,
  elapsed,
  getMuseMood,
  MoodBadge,
  primaryGroup,
  UiIcon,
  useFleet,
  type MuseMood,
} from './common'
import { getMuseTraits } from './avatar/traits'
import {
  APPROVAL_ZONE,
  assignStableSeats,
  getFocusRectForGroup,
  LOUNGE_ZONE,
  MEETING_ZONE,
  SERVER_ZONE,
  WORLD_H,
  WORLD_W,
  type Point,
} from './office/layout'
import { findOfficePath } from './office/navigation'
import { renderDynamicOffice, renderStaticOffice } from './office/environment'
import {
  drawOfficeMuse,
  drawScreenNameplates,
  drawScreenTaskBubbles,
  type OfficeAgent,
  type ScreenNameplate,
  type ScreenSpeechBubble,
} from './office/characters'

function seededRand(seed: number): number {
  const x = Math.sin(seed * 12.9898 + 78.233) * 43758.5453
  return x - Math.floor(x)
}

type LabelMode = 'auto' | 'all' | 'off'

export function MuseOfficeCanvas({
  accounts,
  now,
  pendingApprovalsCount,
  filterMood,
  filterGroup,
  filterQuery,
  focusGroup,
  selectedId,
  onClearFocus,
  onSelectAccount,
}: {
  accounts: Account[]
  now: number
  pendingApprovalsCount: number
  filterMood: MuseMood | ''
  filterGroup: string
  filterQuery: string
  focusGroup: string
  selectedId?: string
  onClearFocus: () => void
  onSelectAccount: (id: string) => void
}) {
  const containerRef = useRef<HTMLDivElement>(null)
  const wrapRef = useRef<HTMLDivElement>(null)
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const staticCanvasRef = useRef<HTMLCanvasElement | null>(null)
  const agentsRef = useRef<Map<string, OfficeAgent>>(new Map())
  const reservedSpotsRef = useRef<Map<string, string>>(new Map())
  const seqRef = useRef(1)
  // Deferred pathfinding queue (max 8 new paths per effect pass / frame)
  const pendingPathsRef = useRef<Map<string, { to: Point; nodeId: string }>>(new Map())
  // Redraw trigger used while the animation is paused
  const dirtyRef = useRef(true)

  const prefersReduced =
    typeof window !== 'undefined' &&
    window.matchMedia?.('(prefers-reduced-motion: reduce)').matches

  const { theme } = useFleet()
  const themeRef = useRef(theme)
  themeRef.current = theme

  const [paused, setPaused] = useState(prefersReduced)
  const [labelMode, setLabelMode] = useState<LabelMode>('auto')
  const [fullscreen, setFullscreen] = useState(false)
  const [hoveredId, setHoveredId] = useState('')
  const [hoverPos, setHoverPos] = useState<Point>({ x: 0, y: 0 })

  const camRef = useRef({
    cx: WORLD_W / 2,
    cy: WORLD_H / 2,
    zoom: 1,
    targetCx: WORLD_W / 2,
    targetCy: WORLD_H / 2,
    targetZoom: 1,
  })
  const dragRef = useRef<{
    active: boolean
    moved: boolean
    startX: number
    startY: number
    cx: number
    cy: number
  }>({
    active: false,
    moved: false,
    startX: 0,
    startY: 0,
    cx: WORLD_W / 2,
    cy: WORLD_H / 2,
  })

  const accountsRef = useRef(accounts)
  accountsRef.current = accounts
  const pendingRef = useRef(pendingApprovalsCount)
  pendingRef.current = pendingApprovalsCount
  const filterMoodRef = useRef(filterMood)
  filterMoodRef.current = filterMood
  const filterGroupRef = useRef(filterGroup)
  filterGroupRef.current = filterGroup
  const filterQueryRef = useRef(filterQuery)
  filterQueryRef.current = filterQuery
  const pausedRef = useRef(paused)
  pausedRef.current = paused
  const labelModeRef = useRef(labelMode)
  labelModeRef.current = labelMode
  const hoveredIdRef = useRef(hoveredId)
  hoveredIdRef.current = hoveredId

  const accountsById = useMemo(() => new Map(accounts.map((a) => [a.accountId, a])), [accounts])
  const accountsByIdRef = useRef(accountsById)
  accountsByIdRef.current = accountsById

  const clampCamera = () => {
    const cam = camRef.current
    cam.targetZoom = Math.max(1, Math.min(2.2, cam.targetZoom))
    const halfW = WORLD_W / (2 * cam.targetZoom)
    const halfH = WORLD_H / (2 * cam.targetZoom)
    cam.targetCx = Math.max(halfW, Math.min(WORLD_W - halfW, cam.targetCx))
    cam.targetCy = Math.max(halfH, Math.min(WORLD_H - halfH, cam.targetCy))
    dirtyRef.current = true
  }

  // Redraw the paused frame whenever visible scene inputs change
  useEffect(() => {
    dirtyRef.current = true
  }, [
    accounts,
    selectedId,
    theme,
    focusGroup,
    hoveredId,
    filterMood,
    filterGroup,
    filterQuery,
    labelMode,
    pendingApprovalsCount,
    paused,
  ])

  // Focus camera cleanly when focusGroup changes (always clamped to world bounds)
  useEffect(() => {
    const cam = camRef.current
    if (!focusGroup) {
      cam.targetCx = WORLD_W / 2
      cam.targetCy = WORLD_H / 2
      cam.targetZoom = 1
      dirtyRef.current = true
      return
    }
    const r = getFocusRectForGroup(focusGroup)
    if (r) {
      cam.targetCx = r.x + r.w / 2
      cam.targetCy = r.y + r.h / 2
      cam.targetZoom = 1.85
      clampCamera()
    }
  }, [focusGroup])

  // Auto-locate single matched account when searching
  useEffect(() => {
    const q = filterQuery.trim().toLowerCase()
    if (!q) return
    const matches = accounts.filter((a) =>
      [a.name, a.accountId, a.step, ...a.tags].join(' ').toLowerCase().includes(q),
    )
    if (matches.length === 1) {
      const ag = agentsRef.current.get(matches[0].accountId)
      if (ag) {
        camRef.current.targetCx = ag.x
        camRef.current.targetCy = ag.y
        camRef.current.targetZoom = Math.max(camRef.current.targetZoom, 1.65)
        clampCamera()
      }
    }
  }, [filterQuery, accounts])

  useEffect(() => {
    const onFs = () => setFullscreen(Boolean(document.fullscreenElement))
    document.addEventListener('fullscreenchange', onFs)
    return () => document.removeEventListener('fullscreenchange', onFs)
  }, [])

  function releaseSpot(agent: OfficeAgent) {
    if (agent.spotKey && reservedSpotsRef.current.get(agent.spotKey) === agent.accountId) {
      reservedSpotsRef.current.delete(agent.spotKey)
    }
    agent.spotKey = null
  }

  function claimExclusiveSpot<T extends { x: number; y: number; nodeId: string }>(
    agent: OfficeAgent,
    prefix: string,
    spots: T[],
    startIdx: number,
  ): { spot: T; key: string } | null {
    const map = reservedSpotsRef.current
    // Keep existing reservation if it belongs to this same prefix
    if (agent.spotKey?.startsWith(prefix + ':')) {
      const existingIdx = Number(agent.spotKey.slice(prefix.length + 1))
      if (!Number.isNaN(existingIdx) && spots[existingIdx]) {
        return { spot: spots[existingIdx], key: agent.spotKey }
      }
    }
    for (let i = 0; i < spots.length; i++) {
      const idx = (startIdx + i) % spots.length
      const key = `${prefix}:${idx}`
      const owner = map.get(key)
      if (!owner || owner === agent.accountId) {
        releaseSpot(agent)
        map.set(key, agent.accountId)
        agent.spotKey = key
        return { spot: spots[idx], key }
      }
    }
    return null
  }

  function pickSpotForMood(
    agent: OfficeAgent,
    mood: MuseMood,
    seq: number,
    allowSpontaneousRoam: boolean,
  ): { to: Point; nodeId: string; roamKind: OfficeAgent['roamKind']; carryingDoc: boolean; wait: number } {
    const r = seededRand(agent.seed + seq * 29.3)
    const idx = Math.floor(seededRand(agent.seed + seq * 13.7) * 100)

    if (mood === 'approval') {
      const claimed = claimExclusiveSpot(agent, 'approval', APPROVAL_ZONE.spots, idx)
      if (claimed) {
        return {
          to: { x: claimed.spot.x, y: claimed.spot.y },
          nodeId: claimed.spot.nodeId,
          roamKind: 'approval',
          carryingDoc: true,
          wait: 10 + r * 6,
        }
      }
      releaseSpot(agent)
      return {
        to: { x: agent.seat.x, y: agent.seat.y },
        nodeId: agent.seat.aisleNodeId,
        roamKind: 'desk',
        carryingDoc: true,
        wait: 12 + r * 6,
      }
    }
    if (mood === 'error') {
      if (r < 0.7) {
        const claimed = claimExclusiveSpot(agent, 'server', SERVER_ZONE.spots, idx)
        if (claimed) {
          return {
            to: { x: claimed.spot.x, y: claimed.spot.y },
            nodeId: claimed.spot.nodeId,
            roamKind: 'server',
            carryingDoc: false,
            wait: 16 + r * 8,
          }
        }
      }
      releaseSpot(agent)
      return {
        to: { x: agent.seat.x, y: agent.seat.y },
        nodeId: agent.seat.aisleNodeId,
        roamKind: 'desk',
        carryingDoc: false,
        wait: 16 + r * 10,
      }
    }
    if (mood === 'offline') {
      releaseSpot(agent)
      return {
        to: { x: agent.seat.x, y: agent.seat.y },
        nodeId: agent.seat.aisleNodeId,
        roamKind: 'desk',
        carryingDoc: false,
        wait: 9999,
      }
    }
    if (mood === 'sleeping') {
      // Exclusive Lounge occupancy (max 12 cushions); remaining idle Muses rest peacefully at their own desk!
      if (!allowSpontaneousRoam || r < 0.9) {
        const claimed = claimExclusiveSpot(agent, 'nap', LOUNGE_ZONE.napSpots, agent.seed)
        if (claimed) {
          return {
            to: { x: claimed.spot.x, y: claimed.spot.y },
            nodeId: claimed.spot.nodeId,
            roamKind: 'nap',
            carryingDoc: false,
            wait: 28 + r * 24,
          }
        }
        releaseSpot(agent)
        return {
          to: { x: agent.seat.x, y: agent.seat.y },
          nodeId: agent.seat.aisleNodeId,
          roamKind: 'desk',
          carryingDoc: false,
          wait: 24 + r * 20,
        }
      }
      const coffee = claimExclusiveSpot(agent, 'coffee', LOUNGE_ZONE.coffeeSpots, idx)
      if (coffee) {
        return {
          to: { x: coffee.spot.x, y: coffee.spot.y },
          nodeId: coffee.spot.nodeId,
          roamKind: 'coffee',
          carryingDoc: false,
          wait: 6 + r * 5,
        }
      }
      releaseSpot(agent)
      return {
        to: { x: agent.seat.x, y: agent.seat.y },
        nodeId: agent.seat.aisleNodeId,
        roamKind: 'desk',
        carryingDoc: false,
        wait: 20 + r * 16,
      }
    }
    if (mood === 'busy') {
      if (!allowSpontaneousRoam || r < 0.68) {
        releaseSpot(agent)
        return {
          to: { x: agent.seat.x, y: agent.seat.y },
          nodeId: agent.seat.aisleNodeId,
          roamKind: 'desk',
          carryingDoc: false,
          wait: 10 + r * 8,
        }
      }
      const meet = claimExclusiveSpot(agent, 'meeting', MEETING_ZONE.spots, idx)
      if (meet) {
        return {
          to: { x: meet.spot.x, y: meet.spot.y },
          nodeId: meet.spot.nodeId,
          roamKind: 'meeting',
          carryingDoc: true,
          wait: 6 + r * 5,
        }
      }
      releaseSpot(agent)
      return {
        to: { x: agent.seat.x, y: agent.seat.y },
        nodeId: agent.seat.aisleNodeId,
        roamKind: 'desk',
        carryingDoc: false,
        wait: 10 + r * 8,
      }
    }
    // mood === 'working'
    if (!allowSpontaneousRoam || r < 0.88) {
      releaseSpot(agent)
      return {
        to: { x: agent.seat.x, y: agent.seat.y },
        nodeId: agent.seat.aisleNodeId,
        roamKind: 'desk',
        carryingDoc: false,
        wait: 14 + r * 12,
      }
    }
    const coffee = claimExclusiveSpot(agent, 'coffee', LOUNGE_ZONE.coffeeSpots, idx)
    if (coffee) {
      return {
        to: { x: coffee.spot.x, y: coffee.spot.y },
        nodeId: coffee.spot.nodeId,
        roamKind: 'coffee',
        carryingDoc: false,
        wait: 5 + r * 4,
      }
    }
    releaseSpot(agent)
    return {
      to: { x: agent.seat.x, y: agent.seat.y },
      nodeId: agent.seat.aisleNodeId,
      roamKind: 'desk',
      carryingDoc: false,
      wait: 14 + r * 10,
    }
  }

  // Sync live accounts + stable seat reservation + exclusive zone occupancy
  useEffect(() => {
    const seats = assignStableSeats(accounts)
    const map = agentsRef.current
    const alive = new Set<string>()
    // Cap synchronous pathfinding in each effect pass (e.g. 50 accounts crossing
    // the 35s busy threshold at once); the rest are staggered via pendingPathsRef.
    const pathBudget = { remaining: 8 }

    // Deterministic order so Lounge cushion allocation never flickers across renders
    const sorted = [...accounts].sort((a, b) => a.accountId.localeCompare(b.accountId))

    for (const acc of sorted) {
      alive.add(acc.accountId)
      const mood = getMuseMood(acc, now)
      const seat = seats.get(acc.accountId)!
      const existing = map.get(acc.accountId)

      if (!existing) {
        const seed = getMuseTraits(acc.accountId).hash % 10000
        const agent: OfficeAgent = {
          accountId: acc.accountId,
          x: seat.x,
          y: seat.y,
          path: [],
          seat,
          mood,
          walkPhase: seededRand(seed) * Math.PI * 2,
          waitTimer: 2 + seededRand(seed + 7) * 10,
          roamKind: 'desk',
          spotKey: null,
          carryingDoc: false,
          facing: 1,
          seed,
        }
        const initial = pickSpotForMood(agent, mood, seqRef.current++, false)
        agent.x = initial.to.x
        agent.y = initial.to.y
        agent.roamKind = initial.roamKind
        agent.carryingDoc = initial.carryingDoc
        agent.waitTimer = initial.wait * (0.3 + seededRand(seed + 19) * 0.7)
        map.set(acc.accountId, agent)
      } else {
        existing.seat = seat
        if (existing.mood !== mood) {
          existing.mood = mood
          pendingPathsRef.current.delete(acc.accountId)
          if (mood === 'offline') {
            releaseSpot(existing)
            existing.path = []
            existing.waitTimer = 9999
          } else {
            const next = pickSpotForMood(existing, mood, seqRef.current++, false)
            existing.roamKind = next.roamKind
            existing.carryingDoc = next.carryingDoc
            existing.waitTimer = next.wait
            if (pathBudget.remaining > 0) {
              pathBudget.remaining--
              existing.path = findOfficePath({ x: existing.x, y: existing.y }, next.to, next.nodeId)
            } else {
              // Defer expensive A* path search; agent stays put until staggered flush
              existing.path = []
              pendingPathsRef.current.set(acc.accountId, { to: next.to, nodeId: next.nodeId })
            }
          }
        }
      }
    }

    for (const [id, ag] of map.entries()) {
      if (!alive.has(id)) {
        releaseSpot(ag)
        map.delete(id)
        pendingPathsRef.current.delete(id)
      }
    }
  }, [accounts, now])

  // Unified static cache builder (runs on mount, theme switch, and font load ready)
  const rebuildStaticCache = () => {
    const dpr = Math.min(window.devicePixelRatio || 1, 2)
    const off = document.createElement('canvas')
    off.width = Math.round(WORLD_W * dpr)
    off.height = Math.round(WORLD_H * dpr)
    const octx = off.getContext('2d')
    if (octx) {
      octx.scale(dpr, dpr)
      renderStaticOffice(octx, themeRef.current)
    }
    staticCanvasRef.current = off
    dirtyRef.current = true
  }

  useEffect(() => {
    rebuildStaticCache()
    let cancelled = false
    void document.fonts?.ready?.then(() => {
      if (!cancelled) rebuildStaticCache()
    })
    return () => {
      cancelled = true
    }
  }, [theme])

  // 60fps animation loop with crisp screen-space typography pass
  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) return
    const ctx = canvas.getContext('2d')
    if (!ctx) return

    let raf = 0
    let lastTs = performance.now()
    let elapsedSec = 0
    let visible = true
    let pausedDrawn = false

    const resize = () => {
      const wrap = wrapRef.current
      if (!wrap) return
      const dpr = Math.min(window.devicePixelRatio || 1, 2)
      const rect = wrap.getBoundingClientRect()
      const cssW = Math.max(200, Math.floor(rect.width))
      const cssH = Math.round((cssW * WORLD_H) / WORLD_W)
      canvas.style.width = cssW + 'px'
      canvas.style.height = cssH + 'px'
      canvas.width = Math.round(cssW * dpr)
      canvas.height = Math.round(cssH * dpr)
      dirtyRef.current = true
      if (!staticCanvasRef.current) rebuildStaticCache()
    }

    if (!staticCanvasRef.current) rebuildStaticCache()
    resize()
    const observer = new ResizeObserver(resize)
    if (wrapRef.current) observer.observe(wrapRef.current)

    const onVis = () => {
      visible = document.visibilityState === 'visible'
      if (visible) lastTs = performance.now()
    }
    document.addEventListener('visibilitychange', onVis)

    const frame = (ts: number) => {
      raf = requestAnimationFrame(frame)
      if (!visible) return

      const dt = Math.max(0, Math.min(0.05, (ts - lastTs) / 1000))
      lastTs = ts

      const cam = camRef.current
      const lerp = 1 - Math.exp(-8 * dt)
      cam.cx += (cam.targetCx - cam.cx) * lerp
      cam.cy += (cam.targetCy - cam.cy) * lerp
      cam.zoom += (cam.targetZoom - cam.zoom) * lerp
      const cameraMoving =
        Math.abs(cam.targetCx - cam.cx) > 0.01 ||
        Math.abs(cam.targetCy - cam.cy) > 0.01 ||
        Math.abs(cam.targetZoom - cam.zoom) > 0.001

      const isPaused = pausedRef.current
      if (isPaused) {
        // Skip redundant 60fps redraws once the paused frame is on screen;
        // still redraw promptly when any visible input / canvas size / camera changes.
        if (pausedDrawn && !dirtyRef.current && !cameraMoving) {
          lastTs = ts
          return
        }
      } else {
        pausedDrawn = false
      }

      const agents = [...agentsRef.current.values()]
      const byId = accountsByIdRef.current
      // Maximum 8 findOfficePath recomputations per frame, including deferred
      // mood-transition paths and spontaneous roam destinations.
      let framePathBudget = 8

      if (!isPaused) {
        for (const [id, pending] of pendingPathsRef.current) {
          if (framePathBudget <= 0) break
          pendingPathsRef.current.delete(id)
          const ag = agentsRef.current.get(id)
          if (!ag || ag.mood === 'offline' || ag.path.length > 0) continue
          framePathBudget--
          ag.path = findOfficePath({ x: ag.x, y: ag.y }, pending.to, pending.nodeId)
        }
        elapsedSec += dt

        let movingCount = 0
        for (const ag of agents) {
          if (ag.path.length > 0) movingCount++
        }

        for (const ag of agents) {
          if (ag.mood === 'offline') continue

          if (ag.path.length > 0) {
            const wp = ag.path[0]
            const dx = wp.x - ag.x
            const dy = wp.y - ag.y
            const dist = Math.hypot(dx, dy)
            const speed =
              ag.mood === 'busy'
                ? 82
                : ag.mood === 'approval'
                  ? 66
                  : ag.mood === 'working'
                    ? 56
                    : 32

            if (dist <= speed * dt + 1.5) {
              ag.x = wp.x
              ag.y = wp.y
              ag.path.shift()
            } else {
              ag.x += (dx / dist) * speed * dt
              ag.y += (dy / dist) * speed * dt
              ag.facing = dx >= 0 ? 1 : -1
              ag.walkPhase += dt * (ag.mood === 'busy' ? 13 : ag.mood === 'sleeping' ? 6.5 : 10)
            }
          } else {
            ag.waitTimer -= dt
            if (ag.waitTimer <= 0) {
              const allowRoam = movingCount < 5
              const next = pickSpotForMood(ag, ag.mood, seqRef.current++, allowRoam)
              if (Math.hypot(next.to.x - ag.x, next.to.y - ag.y) > 8) {
                if (framePathBudget > 0) {
                  framePathBudget--
                  ag.path = findOfficePath({ x: ag.x, y: ag.y }, next.to, next.nodeId)
                  if (ag.path.length > 0) movingCount++
                } else {
                  pendingPathsRef.current.set(ag.accountId, { to: next.to, nodeId: next.nodeId })
                }
              }
              ag.roamKind = next.roamKind
              ag.carryingDoc = next.carryingDoc
              ag.waitTimer = next.wait
            }
          }
        }
      }

      const litSeats = new Map<string, 'working' | 'busy'>()
      for (const ag of agents) {
        if ((ag.mood === 'working' || ag.mood === 'busy') && ag.path.length === 0) {
          if (Math.hypot(ag.x - ag.seat.x, ag.y - ag.seat.y) < 18) {
            litSeats.set(ag.seat.id, ag.mood)
          }
        }
      }

      const curTheme = themeRef.current
      const dpr = Math.min(window.devicePixelRatio || 1, 2)
      const cssW = canvas.width / dpr
      const cssH = canvas.height / dpr
      const baseScaleX = canvas.width / WORLD_W
      const baseScaleY = canvas.height / WORLD_H

      ctx.save()
      ctx.setTransform(1, 0, 0, 1, 0, 0)
      ctx.fillStyle = curTheme === 'dark' ? '#090909' : '#E8E8E8'
      ctx.fillRect(0, 0, canvas.width, canvas.height)

      ctx.translate(canvas.width / 2, canvas.height / 2)
      ctx.scale(baseScaleX * cam.zoom, baseScaleY * cam.zoom)
      ctx.translate(-cam.cx, -cam.cy)

      // 1. Cached static architectural studio
      if (staticCanvasRef.current) {
        ctx.drawImage(staticCanvasRef.current, 0, 0, WORLD_W, WORLD_H)
      }

      // 2. Dynamic architectural props
      renderDynamicOffice(ctx, elapsedSec, litSeats, pendingRef.current, curTheme)

      // 3. Depth-sorted Muse characters
      agents.sort((a, b) => a.y - b.y)

      const q = filterQueryRef.current.trim().toLowerCase()
      const fm = filterMoodRef.current
      const fg = filterGroupRef.current
      const hId = hoveredIdRef.current
      const lm = labelModeRef.current

      const activeForBubbles: { ag: OfficeAgent; acc: Account }[] = []
      const screenPlates: ScreenNameplate[] = []

      const toScreen = (wx: number, wy: number) => ({
        sx: cssW / 2 + ((wx - cam.cx) * cssW * cam.zoom) / WORLD_W,
        sy: cssH / 2 + ((wy - cam.cy) * cssH * cam.zoom) / WORLD_H,
      })

      for (const ag of agents) {
        const acc = byId.get(ag.accountId)
        if (!acc) continue
        const matchesMood = !fm || ag.mood === fm
        const matchesGroup = !fg || primaryGroup(acc) === fg
        const matchesQuery =
          !q || [acc.name, acc.accountId, acc.step, ...acc.tags].join(' ').toLowerCase().includes(q)
        const dimmed = !(matchesMood && matchesGroup && matchesQuery)
        const isMoving = ag.path.length > 0
        const isHovered = ag.accountId === hId
        const isFocused = Boolean(q && matchesQuery && !dimmed)
        const showLabel =
          lm === 'all' ||
          (lm === 'auto' &&
            (isHovered || isFocused || ag.mood === 'approval' || ag.mood === 'error'))

        drawOfficeMuse(ctx, ag, acc, elapsedSec, isMoving, isHovered, isFocused, dimmed, curTheme)

        if (showLabel) {
          const pt = toScreen(ag.x, ag.y)
          screenPlates.push({
            sx: pt.sx,
            sy: pt.sy,
            text: acc.name.replace(/^Muse\s*/i, 'M'),
            highlighted: isHovered || isFocused,
            alpha: dimmed ? 0.25 : 1,
          })
        }

        if (!dimmed && !isMoving && (ag.mood === 'working' || ag.mood === 'busy') && acc.step) {
          activeForBubbles.push({ ag, acc })
        }
      }

      ctx.restore()

      // 4. Screen-space crisp CSS-pixel overlay pass (zero fuzzy world-scaled tiny text!)
      ctx.save()
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0)

      if (screenPlates.length > 0) {
        drawScreenNameplates(ctx, screenPlates, cssW, cssH, curTheme)
      }

      // Up to 2 rotating real-time task bubbles with step-text deduplication
      if (activeForBubbles.length > 0 && cssW >= 480) {
        const cycleDur = 5.2
        const safeTime = Math.max(0, elapsedSec)
        const slot = Math.floor(safeTime / cycleDur)
        const localT = (safeTime % cycleDur) / cycleDur
        const alpha =
          localT < 0.08
            ? localT / 0.08
            : localT > 0.88
              ? Math.max(0, (1 - localT) / 0.12)
              : 1

        const bubbles: ScreenSpeechBubble[] = []
        const usedTexts = new Set<string>()

        const pickA = activeForBubbles[slot % activeForBubbles.length]
        if (pickA) {
          const pt = toScreen(pickA.ag.x, pickA.ag.y)
          bubbles.push({
            accountId: pickA.acc.accountId,
            sx: pt.sx,
            sy: pt.sy,
            text: pickA.acc.step,
            alpha,
          })
          usedTexts.add(pickA.acc.step.trim())
        }

        // Prefer a second active agent with a DIFFERENT task step text (eliminates duplicate bubbles!)
        if (activeForBubbles.length > 1) {
          const startB = (slot + Math.ceil(activeForBubbles.length / 2)) % activeForBubbles.length
          for (let offset = 0; offset < activeForBubbles.length; offset++) {
            const cand = activeForBubbles[(startB + offset) % activeForBubbles.length]
            if (
              cand &&
              pickA &&
              cand.acc.accountId !== pickA.acc.accountId &&
              !usedTexts.has(cand.acc.step.trim())
            ) {
              const pt = toScreen(cand.ag.x, cand.ag.y)
              bubbles.push({
                accountId: cand.acc.accountId,
                sx: pt.sx,
                sy: pt.sy,
                text: cand.acc.step,
                alpha,
              })
              break
            }
          }
        }

        drawScreenTaskBubbles(ctx, bubbles, cssW, cssH, curTheme)
      }

      ctx.restore()

      if (isPaused) {
        pausedDrawn = true
        dirtyRef.current = false
      }
    }

    raf = requestAnimationFrame(frame)
    return () => {
      cancelAnimationFrame(raf)
      observer.disconnect()
      document.removeEventListener('visibilitychange', onVis)
    }
  }, [])

  function clientToWorld(clientX: number, clientY: number): Point | null {
    const canvas = canvasRef.current
    if (!canvas) return null
    const rect = canvas.getBoundingClientRect()
    const cam = camRef.current
    const sx = (clientX - rect.left - rect.width / 2) / ((rect.width / WORLD_W) * cam.zoom) + cam.cx
    const sy = (clientY - rect.top - rect.height / 2) / ((rect.height / WORLD_H) * cam.zoom) + cam.cy
    return { x: sx, y: sy }
  }

  function hitTest(clientX: number, clientY: number): OfficeAgent | null {
    const pt = clientToWorld(clientX, clientY)
    if (!pt) return null
    const agents = [...agentsRef.current.values()].sort((a, b) => b.y - a.y)
    for (const ag of agents) {
      if (Math.hypot(pt.x - ag.x, pt.y - (ag.y - 7)) <= 22) return ag
    }
    return null
  }

  const zoomBy = (delta: number) => {
    camRef.current.targetZoom += delta
    clampCamera()
  }

  const resetCamera = () => {
    camRef.current.targetCx = WORLD_W / 2
    camRef.current.targetCy = WORLD_H / 2
    camRef.current.targetZoom = 1
    dirtyRef.current = true
    onClearFocus()
  }

  const toggleFullscreen = async () => {
    const el = containerRef.current
    if (!el) return
    if (document.fullscreenElement) {
      await document.exitFullscreen().catch(() => {})
    } else {
      await el.requestFullscreen?.().catch(() => {})
    }
  }

  const cycleLabelMode = () => {
    setLabelMode((m) => (m === 'auto' ? 'all' : m === 'all' ? 'off' : 'auto'))
  }

  const hoveredAccount = hoveredId ? accountsById.get(hoveredId) : undefined

  return (
    <div className={'office-stage ' + (fullscreen ? 'is-fullscreen' : '')} ref={containerRef}>
      <div className="office-canvas-box" ref={wrapRef}>
        <canvas
          ref={canvasRef}
          className="office-canvas"
          aria-label="Muse Studio 实时办公场景"
          style={{ cursor: dragRef.current.active ? 'grabbing' : hoveredId ? 'pointer' : 'grab' }}
          onMouseDown={(e) => {
            dragRef.current = {
              active: true,
              moved: false,
              startX: e.clientX,
              startY: e.clientY,
              cx: camRef.current.targetCx,
              cy: camRef.current.targetCy,
            }
          }}
          onMouseMove={(e) => {
            if (dragRef.current.active && canvasRef.current) {
              const dx = e.clientX - dragRef.current.startX
              const dy = e.clientY - dragRef.current.startY
              if (Math.hypot(dx, dy) > 4) dragRef.current.moved = true
              const rect = canvasRef.current.getBoundingClientRect()
              const scale = (rect.width / WORLD_W) * camRef.current.zoom
              camRef.current.targetCx = dragRef.current.cx - dx / scale
              camRef.current.targetCy = dragRef.current.cy - dy / scale
              clampCamera()
              dirtyRef.current = true
              return
            }
            const hit = hitTest(e.clientX, e.clientY)
            if (hit) {
              setHoveredId(hit.accountId)
              const rect = wrapRef.current?.getBoundingClientRect()
              if (rect) setHoverPos({ x: e.clientX - rect.left, y: e.clientY - rect.top })
            } else if (hoveredId) {
              setHoveredId('')
            }
          }}
          onMouseUp={(e) => {
            const wasMoved = dragRef.current.moved
            dragRef.current.active = false
            if (!wasMoved) {
              const hit = hitTest(e.clientX, e.clientY)
              if (hit) onSelectAccount(hit.accountId)
            }
          }}
          onMouseLeave={() => {
            dragRef.current.active = false
            setHoveredId('')
          }}
        />

        {/* Crisp hover HUD tooltip */}
        {hoveredAccount && (
          <div
            className="office-tooltip"
            style={{
              left: Math.min(Math.max(12, hoverPos.x + 14), (wrapRef.current?.clientWidth ?? 640) - 260),
              top: Math.max(12, hoverPos.y - 104),
            }}
          >
            <div className="flex items-center justify-between gap-2 mb-1">
              <strong className="text-xs font-display text-[var(--ink)]">{hoveredAccount.name}</strong>
              <MoodBadge account={hoveredAccount} now={now} />
            </div>
            <div className="text-[11px] font-mono text-[var(--ink-muted)] mb-1">
              {hoveredAccount.tags.join(' / ') || '未分组'} · {connection[hoveredAccount.connection]} ·
              耗时 {elapsed(hoveredAccount, now)}
            </div>
            <div className="text-xs text-[var(--ink-secondary)] truncate">{hoveredAccount.step}</div>
            <div className="text-[11px] text-[var(--ink)] mt-1 font-medium">
              点击查看实时流与今日足迹 →
            </div>
          </div>
        )}
      </div>

      {/* Zero-Occlusion Scene Telemetry & Camera Control Bar (never covers IT Server Muses!) */}
      <div className="stage-cam-bar">
        <div className="stage-cam-meta">
          <i className={'rec-dot ' + (paused ? 'paused' : '')} />
          <span>CAM-01 // {focusGroup ? 'FOCUS LOCK' : 'PANORAMA'}</span>
          <span>·</span>
          <span>{accounts.length} NODES</span>
        </div>

        <div className="office-hud-controls">
          <button
            className="hud-btn"
            title="标签模式：自动 / 全部 / 隐藏"
            onClick={cycleLabelMode}
          >
            <UiIcon icon="lucide:tag" size={12} />
            {labelMode === 'auto' ? '标签:自动' : labelMode === 'all' ? '标签:全部' : '标签:关'}
          </button>
          <button
            className="hud-btn"
            title={paused ? '继续动画' : '暂停动画'}
            onClick={() => setPaused((v) => !v)}
          >
            <UiIcon icon={paused ? 'lucide:play' : 'lucide:pause'} size={12} />
            {paused ? '继续动画' : '暂停动画'}
          </button>
          <div className="hud-sep" />
          <button className="hud-btn icon-only" aria-label="缩小" onClick={() => zoomBy(-0.3)}>
            <UiIcon icon="lucide:minus" size={12} />
          </button>
          <button className="hud-btn icon-only" aria-label="重置全景" onClick={resetCamera}>
            <UiIcon icon="lucide:maximize-2" size={12} />
          </button>
          <button className="hud-btn icon-only" aria-label="放大" onClick={() => zoomBy(0.3)}>
            <UiIcon icon="lucide:plus" size={12} />
          </button>
          <button
            className="hud-btn icon-only"
            aria-label={fullscreen ? '退出全屏' : '全屏办公室'}
            onClick={toggleFullscreen}
          >
            <UiIcon icon={fullscreen ? 'lucide:minimize' : 'lucide:expand'} size={12} />
          </button>
        </div>
      </div>
    </div>
  )
}
