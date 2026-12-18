import type { Account } from '@muse/shared'
import type { MuseMood } from '../common'
import { getMuseTraits } from '../avatar/traits'
import { chamferRectPath, roundRectPath, type CanvasTheme } from './environment'
import { CORRIDOR_RECT, type Point, type Seat } from './layout'

export type OfficeAgent = {
  accountId: string
  x: number
  y: number
  path: Point[]
  seat: Seat
  mood: MuseMood
  walkPhase: number
  waitTimer: number
  roamKind: 'desk' | 'meeting' | 'coffee' | 'nap' | 'approval' | 'server'
  spotKey: string | null
  carryingDoc: boolean
  facing: number
  seed: number
}

export type ScreenNameplate = {
  sx: number
  sy: number
  text: string
  highlighted: boolean
  alpha: number
}

export type ScreenSpeechBubble = {
  accountId: string
  sx: number
  sy: number
  text: string
  alpha: number
}

export function drawOfficeMuse(
  ctx: CanvasRenderingContext2D,
  agent: OfficeAgent,
  account: Account,
  t: number,
  isMoving: boolean,
  isHovered: boolean,
  isFocused: boolean,
  isDimmed: boolean,
  theme: CanvasTheme = 'dark',
) {
  const dark = theme === 'dark'
  const { palette, earType, detailType, blinkOffset, breathOffset } = getMuseTraits(account.accountId)
  const mood = agent.mood
  const baseAlpha = isDimmed ? 0.16 : mood === 'offline' ? 0.56 : 1
  const outlineCol = dark ? palette.stroke : '#2B2B2B'

  ctx.save()
  ctx.translate(agent.x, agent.y)
  ctx.globalAlpha = baseAlpha

  // Subtle floor reflection only on polished central corridor
  if (
    !isDimmed &&
    agent.y >= CORRIDOR_RECT.y &&
    agent.y <= CORRIDOR_RECT.y + CORRIDOR_RECT.h
  ) {
    ctx.fillStyle = dark ? 'rgba(255, 255, 255, 0.045)' : 'rgba(0, 0, 0, 0.04)'
    ctx.beginPath()
    ctx.ellipse(0, 12.5, 11, 4.2, 0, 0, Math.PI * 2)
    ctx.fill()
  }

  // Restrained monochrome / status ground indicator ring
  if (!isDimmed && (mood === 'working' || mood === 'busy' || mood === 'approval' || mood === 'error')) {
    const aura =
      mood === 'approval'
        ? '#FBBF24'
        : mood === 'error'
          ? '#FB7185'
          : dark
            ? '#FAFAFA'
            : '#121212'
    const pulse = 0.2 + (Math.sin(t * 3 + agent.seed) * 0.5 + 0.5) * 0.25
    ctx.strokeStyle = aura
    ctx.globalAlpha = baseAlpha * pulse
    ctx.lineWidth = 1.2
    ctx.beginPath()
    ctx.ellipse(0, 8.2, 16.5, 7.2, 0, 0, Math.PI * 2)
    ctx.stroke()
    ctx.globalAlpha = baseAlpha
  }

  // Hover or search-focus tactical reticle ring
  if (isHovered || isFocused) {
    ctx.strokeStyle = dark ? '#FFFFFF' : '#0D0D0D'
    ctx.lineWidth = 1.9
    ctx.fillStyle = dark ? 'rgba(255, 255, 255, 0.12)' : 'rgba(0, 0, 0, 0.08)'
    ctx.beginPath()
    ctx.ellipse(0, 7.5, 20.5, 9.8, 0, 0, Math.PI * 2)
    ctx.fill()
    ctx.stroke()
  }

  // Hop / typing / breathing rhythm
  const hop = isMoving
    ? Math.abs(Math.sin(agent.walkPhase)) * (mood === 'busy' ? 3.8 : 2.7)
    : mood === 'approval'
      ? Math.abs(Math.sin(t * 4.2 + agent.seed)) * 2.2
      : mood === 'working' || mood === 'busy'
        ? Math.abs(Math.sin(t * (mood === 'busy' ? 6.5 : 3.6) + agent.seed)) * 0.85
        : 0

  // Theme-accurate directional contact shadow
  ctx.fillStyle = dark ? 'rgba(0, 0, 0, 0.52)' : 'rgba(0, 0, 0, 0.14)'
  ctx.beginPath()
  ctx.ellipse(2.5, 9, Math.max(8.5, 13.5 - hop * 0.4), 4.8, 0.08, 0, Math.PI * 2)
  ctx.fill()

  ctx.save()
  ctx.translate(0, -hop)
  // +12% figurine scale so chibi characters read crisply even in panoramic view
  ctx.scale(1.12, 1.12)

  if (isMoving) {
    ctx.rotate(Math.sin(agent.walkPhase) * 0.065)
  } else if (mood === 'sleeping') {
    const breath = 1 + Math.sin(t * 1.5 + breathOffset * Math.PI * 2) * 0.028
    ctx.scale(1 / Math.sqrt(breath), breath)
  } else if (mood === 'busy') {
    ctx.rotate(0.04 * agent.facing)
  }

  // Stepping plush feet when moving
  if (isMoving) {
    const step = Math.sin(agent.walkPhase) * 2.4
    ctx.fillStyle = outlineCol
    ctx.beginPath()
    ctx.ellipse(-4.5, 7 + step * 0.5, 3, 2, 0, 0, Math.PI * 2)
    ctx.ellipse(4.5, 7 - step * 0.5, 3, 2, 0, 0, Math.PI * 2)
    ctx.fill()
  }

  // Procedural headgear matching SVG MuseAvatar 1:1
  if (earType === 1) {
    ctx.fillStyle = palette.hood
    ctx.strokeStyle = outlineCol
    ctx.lineWidth = 1.25
    ctx.beginPath()
    ctx.moveTo(-11, -11)
    ctx.lineTo(-12.5, -21)
    ctx.lineTo(-4, -16)
    ctx.closePath()
    ctx.fill()
    ctx.stroke()
    ctx.beginPath()
    ctx.moveTo(11, -11)
    ctx.lineTo(12.5, -21)
    ctx.lineTo(4, -16)
    ctx.closePath()
    ctx.fill()
    ctx.stroke()
  } else if (earType === 2) {
    ctx.fillStyle = palette.hood
    ctx.strokeStyle = outlineCol
    ctx.lineWidth = 1.25
    ctx.beginPath()
    ctx.ellipse(-6.5, -21, 3.1, 6.8, -0.14, 0, Math.PI * 2)
    ctx.fill()
    ctx.stroke()
    ctx.beginPath()
    ctx.ellipse(6.5, -21, 3.1, 6.8, 0.14, 0, Math.PI * 2)
    ctx.fill()
    ctx.stroke()
  } else if (earType === 3) {
    ctx.fillStyle = palette.hood
    ctx.strokeStyle = outlineCol
    ctx.lineWidth = 1.25
    ctx.beginPath()
    ctx.arc(-9.5, -16, 4.1, 0, Math.PI * 2)
    ctx.fill()
    ctx.stroke()
    ctx.beginPath()
    ctx.arc(9.5, -16, 4.1, 0, Math.PI * 2)
    ctx.fill()
    ctx.stroke()
  } else if (earType === 4) {
    ctx.strokeStyle = '#4A635A'
    ctx.lineWidth = 1.4
    ctx.beginPath()
    ctx.moveTo(0, -17.5)
    ctx.quadraticCurveTo(0, -22, 1.5, -24)
    ctx.stroke()
    ctx.fillStyle = '#5E786E'
    ctx.beginPath()
    ctx.ellipse(-3, -22, 3.3, 1.7, -0.4, 0, Math.PI * 2)
    ctx.fill()
    ctx.fillStyle = '#728D83'
    ctx.beginPath()
    ctx.ellipse(3.5, -22.2, 3.3, 1.7, 0.35, 0, Math.PI * 2)
    ctx.fill()
  } else if (earType === 6) {
    ctx.strokeStyle = outlineCol
    ctx.lineWidth = 1.3
    ctx.beginPath()
    ctx.moveTo(0, -17.5)
    ctx.lineTo(0, -23)
    ctx.stroke()
    ctx.fillStyle = palette.accent
    ctx.beginPath()
    ctx.arc(0, -23.5, 2.2, 0, Math.PI * 2)
    ctx.fill()
  }

  // Collectible plush hood silhouette
  ctx.fillStyle = palette.hood
  ctx.strokeStyle = outlineCol
  ctx.lineWidth = 1.3
  ctx.beginPath()
  ctx.moveTo(-13.8, 7.2)
  ctx.bezierCurveTo(-13.2, -3, -12.2, -17.5, 0, -18)
  ctx.bezierCurveTo(12.2, -17.5, 13.2, -3, 13.8, 7.2)
  ctx.quadraticCurveTo(0, 9.6, -13.8, 7.2)
  ctx.closePath()
  ctx.fill()
  ctx.stroke()

  // Upper-left soft rim highlight (gives figurine 3D volume in dark mode)
  ctx.strokeStyle = dark ? 'rgba(255, 255, 255, 0.42)' : 'rgba(255, 255, 255, 0.72)'
  ctx.lineWidth = 1.15
  ctx.beginPath()
  ctx.arc(0, -6.5, 11.2, Math.PI * 1.12, Math.PI * 1.58)
  ctx.stroke()

  // Hard-edge SE cel-shading on lower-right shoulder
  ctx.fillStyle = palette.hoodShade
  ctx.globalAlpha = baseAlpha * 0.62
  ctx.beginPath()
  ctx.moveTo(-12.5, 7)
  ctx.quadraticCurveTo(0, 2.5, 12.5, 7)
  ctx.quadraticCurveTo(0, 9.2, -12.5, 7)
  ctx.closePath()
  ctx.fill()
  ctx.globalAlpha = baseAlpha

  // Optional cozy scarf
  if (detailType === 2) {
    ctx.fillStyle = palette.accent
    ctx.globalAlpha = baseAlpha * 0.84
    ctx.beginPath()
    ctx.moveTo(-11.2, 1.8)
    ctx.quadraticCurveTo(0, 4.6, 11.2, 1.8)
    ctx.lineTo(11.8, 5)
    ctx.quadraticCurveTo(0, 7.6, -11.8, 5)
    ctx.closePath()
    ctx.fill()
    ctx.globalAlpha = baseAlpha
  }

  // Optional star brooch (unified across SVG & Canvas)
  if (detailType === 3) {
    ctx.fillStyle = palette.accent
    ctx.beginPath()
    ctx.moveTo(0, 3.3)
    ctx.lineTo(1.2, 5.2)
    ctx.lineTo(3.2, 5.6)
    ctx.lineTo(1.2, 6.4)
    ctx.lineTo(0, 8.2)
    ctx.lineTo(-1.2, 6.4)
    ctx.lineTo(-3.2, 5.6)
    ctx.lineTo(-1.2, 5.2)
    ctx.closePath()
    ctx.fill()
  }

  // Optional ribbon bow
  if (earType === 5) {
    ctx.fillStyle = palette.accent
    ctx.beginPath()
    ctx.moveTo(-9, -15)
    ctx.lineTo(-13, -17.5)
    ctx.lineTo(-13, -12.5)
    ctx.closePath()
    ctx.moveTo(-9, -15)
    ctx.lineTo(-5, -17.5)
    ctx.lineTo(-5, -12.5)
    ctx.closePath()
    ctx.fill()
  }

  // Expanded rounded face window + inner-hood rim shadow
  ctx.fillStyle = palette.face
  ctx.strokeStyle = palette.hoodDeep
  ctx.lineWidth = 1.15
  roundRectPath(ctx, -10, -12.8, 20, 15.2, 7.2)
  ctx.fill()
  ctx.stroke()

  // Subtle hood overhang shadow at top of face
  ctx.fillStyle = palette.hoodShade
  ctx.globalAlpha = baseAlpha * 0.32
  ctx.beginPath()
  ctx.moveTo(-8.8, -8.8)
  ctx.quadraticCurveTo(0, -12.2, 8.8, -8.8)
  ctx.quadraticCurveTo(0, -10.5, -8.8, -8.8)
  ctx.closePath()
  ctx.fill()
  ctx.globalAlpha = baseAlpha

  // Unified anime bang tuft (detailType === 1)
  if (detailType === 1) {
    ctx.fillStyle = palette.hoodDeep
    ctx.beginPath()
    ctx.moveTo(-3.2, -12.6)
    ctx.quadraticCurveTo(-1, -9.6, 0, -11.4)
    ctx.quadraticCurveTo(1.4, -9.8, 3.2, -12.6)
    ctx.closePath()
    ctx.fill()
  }

  // Soft outer-cheek blush
  ctx.fillStyle = palette.blush
  ctx.globalAlpha = baseAlpha * (mood === 'busy' ? 0.62 : 0.45)
  ctx.beginPath()
  ctx.ellipse(-6.5, -2.8, 2.3, 1.3, 0, 0, Math.PI * 2)
  ctx.ellipse(6.5, -2.8, 2.3, 1.3, 0, 0, Math.PI * 2)
  ctx.fill()
  ctx.globalAlpha = baseAlpha

  // Natural blink timing
  const blinkPhase = (t * 0.24 + blinkOffset) % 1
  const isBlinking = blinkPhase > 0.965

  // Expressions
  if (mood === 'sleeping') {
    ctx.strokeStyle = '#222222'
    ctx.lineWidth = 1.4
    ctx.lineCap = 'round'
    ctx.beginPath()
    ctx.moveTo(-6.2, -5.6)
    ctx.quadraticCurveTo(-4.2, -3.6, -2.2, -5.6)
    ctx.moveTo(2.2, -5.6)
    ctx.quadraticCurveTo(4.2, -3.6, 6.2, -5.6)
    ctx.stroke()
    ctx.beginPath()
    ctx.moveTo(-1.2, -2)
    ctx.quadraticCurveTo(0, -1, 1.2, -2)
    ctx.stroke()
  } else if (mood === 'working') {
    if (isBlinking) {
      ctx.strokeStyle = '#1A1A1A'
      ctx.lineWidth = 1.4
      ctx.beginPath()
      ctx.moveTo(-6, -5.5)
      ctx.lineTo(-2.4, -5.5)
      ctx.moveTo(2.4, -5.5)
      ctx.lineTo(6, -5.5)
      ctx.stroke()
    } else {
      ctx.fillStyle = '#1A1A1A'
      ctx.beginPath()
      ctx.arc(-4.2, -5.6, 1.95, 0, Math.PI * 2)
      ctx.arc(4.2, -5.6, 1.95, 0, Math.PI * 2)
      ctx.fill()
      ctx.fillStyle = '#FFFFFF'
      ctx.beginPath()
      ctx.arc(-4.8, -6.3, 0.78, 0, Math.PI * 2)
      ctx.arc(3.6, -6.3, 0.78, 0, Math.PI * 2)
      ctx.fill()
    }
    ctx.strokeStyle = '#1A1A1A'
    ctx.lineWidth = 1.25
    ctx.lineCap = 'round'
    ctx.beginPath()
    ctx.moveTo(-1.8, -2)
    ctx.quadraticCurveTo(0, -0.4, 1.8, -2)
    ctx.stroke()
  } else if (mood === 'busy') {
    // Focused determined anime eyes (open, not permanently squeezed shut)
    ctx.fillStyle = '#1A1A1A'
    ctx.beginPath()
    ctx.arc(-4.2, -5.4, 2.0, 0, Math.PI * 2)
    ctx.arc(4.2, -5.4, 2.0, 0, Math.PI * 2)
    ctx.fill()
    ctx.fillStyle = '#FFFFFF'
    ctx.beginPath()
    ctx.arc(-4.8, -6.1, 0.85, 0, Math.PI * 2)
    ctx.arc(3.6, -6.1, 0.85, 0, Math.PI * 2)
    ctx.fill()
    // Focused angled brows
    ctx.strokeStyle = '#1A1A1A'
    ctx.lineWidth = 1.25
    ctx.lineCap = 'round'
    ctx.beginPath()
    ctx.moveTo(-6.2, -8.2)
    ctx.lineTo(-2.8, -7.2)
    ctx.moveTo(6.2, -8.2)
    ctx.lineTo(2.8, -7.2)
    ctx.stroke()
    ctx.fillStyle = '#1A1A1A'
    ctx.beginPath()
    ctx.ellipse(0, -1.7, 1.3, 1.0, 0, 0, Math.PI * 2)
    ctx.fill()
    // Sweat drop
    ctx.fillStyle = '#7DD3FC'
    ctx.beginPath()
    ctx.moveTo(9, -10.8)
    ctx.lineTo(10.8, -7.4)
    ctx.arc(9, -7.4, 1.7, 0, Math.PI)
    ctx.closePath()
    ctx.fill()
  } else if (mood === 'approval') {
    ctx.fillStyle = '#1A1A1A'
    ctx.beginPath()
    ctx.arc(-4.2, -5.8, 2.1, 0, Math.PI * 2)
    ctx.arc(4.2, -5.8, 2.1, 0, Math.PI * 2)
    ctx.fill()
    ctx.fillStyle = '#FFFFFF'
    ctx.beginPath()
    ctx.arc(-4.8, -6.5, 0.85, 0, Math.PI * 2)
    ctx.arc(3.6, -6.5, 0.85, 0, Math.PI * 2)
    ctx.fill()
    ctx.fillStyle = '#1A1A1A'
    ctx.beginPath()
    ctx.arc(0, -1.7, 1.2, 0, Math.PI * 2)
    ctx.fill()
  } else if (mood === 'error') {
    ctx.strokeStyle = '#BE123C'
    ctx.lineWidth = 1.5
    ctx.lineCap = 'round'
    ctx.beginPath()
    ctx.moveTo(-5.8, -7)
    ctx.lineTo(-2.6, -4)
    ctx.moveTo(-2.6, -7)
    ctx.lineTo(-5.8, -4)
    ctx.moveTo(2.6, -7)
    ctx.lineTo(5.8, -4)
    ctx.moveTo(5.8, -7)
    ctx.lineTo(2.6, -4)
    ctx.stroke()
  } else {
    ctx.strokeStyle = '#525252'
    ctx.lineWidth = 1.5
    ctx.beginPath()
    ctx.moveTo(-5.8, -5.6)
    ctx.lineTo(-2.6, -5.6)
    ctx.moveTo(2.6, -5.6)
    ctx.lineTo(5.8, -5.6)
    ctx.stroke()
  }

  // Carried mini document when moving on an errand
  if (agent.carryingDoc && isMoving) {
    ctx.fillStyle = '#FFFFFF'
    ctx.strokeStyle = '#404040'
    ctx.lineWidth = 0.95
    ctx.save()
    ctx.translate(12.5 * agent.facing, 1)
    ctx.rotate(0.16 * agent.facing)
    roundRectPath(ctx, -4, -5, 8, 10, 1.2)
    ctx.fill()
    ctx.stroke()
    ctx.fillStyle = '#171717'
    ctx.fillRect(-2.5, -2.5, 5, 1.3)
    ctx.fillStyle = '#888888'
    ctx.fillRect(-2.5, 0, 4, 1.1)
    ctx.restore()
  }

  ctx.restore() // end bounce/scale transform

  // Crisp mood callouts (Zzz / ? / !)
  if (mood === 'sleeping' && !isMoving) {
    const z1 = (t * 0.52 + agent.seed * 0.3) % 1
    ctx.fillStyle = dark ? '#A3A3A3' : '#525252'
    ctx.font = '700 9px "Oxanium", sans-serif'
    ctx.globalAlpha = baseAlpha * (1 - z1 * 0.85)
    ctx.fillText('Z', 11 + z1 * 5.5, -18 - z1 * 10)
    const z2 = (z1 + 0.5) % 1
    ctx.font = '700 7.5px "Oxanium", sans-serif'
    ctx.globalAlpha = baseAlpha * (1 - z2 * 0.85)
    ctx.fillText('z', 15 + z2 * 4.5, -16 - z2 * 8)
    ctx.globalAlpha = baseAlpha
  } else if (mood === 'approval') {
    const pulse = Math.sin(t * 4.2 + agent.seed) * 1.4
    ctx.fillStyle = '#FBBF24'
    ctx.strokeStyle = dark ? '#101010' : '#FFFFFF'
    ctx.lineWidth = 1.6
    ctx.beginPath()
    ctx.arc(13.5, -21 + pulse, 6.4, 0, Math.PI * 2)
    ctx.fill()
    ctx.stroke()
    ctx.fillStyle = '#080808'
    ctx.font = '700 9px "Oxanium", sans-serif'
    ctx.textAlign = 'center'
    ctx.fillText('?', 13.5, -17.8 + pulse)
    ctx.textAlign = 'start'
  } else if (mood === 'error') {
    ctx.fillStyle = '#FB7185'
    ctx.strokeStyle = dark ? '#101010' : '#FFFFFF'
    ctx.lineWidth = 1.6
    ctx.beginPath()
    ctx.arc(13.5, -21, 6.4, 0, Math.PI * 2)
    ctx.fill()
    ctx.stroke()
    ctx.fillStyle = '#080808'
    ctx.font = '700 9px "Oxanium", sans-serif'
    ctx.textAlign = 'center'
    ctx.fillText('!', 13.5, -17.8)
    ctx.textAlign = 'start'
  }

  // Theme-matched connection dot
  ctx.fillStyle = dark ? '#101010' : '#FFFFFF'
  ctx.beginPath()
  ctx.arc(12.2, 6.2, 3.8, 0, Math.PI * 2)
  ctx.fill()
  ctx.fillStyle =
    account.connection === 'online'
      ? dark
        ? '#5EEAD4'
        : '#0F766E'
      : account.connection === 'reconnecting'
        ? '#FBBF24'
        : account.connection === 'auth_required'
          ? '#FB7185'
          : '#737373'
  ctx.beginPath()
  ctx.arc(12.2, 6.2, 2.5, 0, Math.PI * 2)
  ctx.fill()

  ctx.restore()
}

/**
 * Screen-space crisp character nameplates (always razor-sharp 10.5 CSS px regardless of canvas scale).
 */
export function drawScreenNameplates(
  ctx: CanvasRenderingContext2D,
  plates: ScreenNameplate[],
  cssW: number,
  cssH: number,
  theme: CanvasTheme = 'dark',
) {
  const dark = theme === 'dark'
  ctx.save()
  ctx.font = '600 10.5px "Oxanium", "Space Grotesk", "Noto Sans SC", sans-serif'
  ctx.textBaseline = 'middle'

  for (const p of plates) {
    if (p.sx < -40 || p.sx > cssW + 40 || p.sy < -20 || p.sy > cssH + 20) continue
    const tw = ctx.measureText(p.text).width
    const bw = Math.ceil(tw + 10)
    const bh = 16
    const bx = Math.round(p.sx - bw / 2)
    const by = Math.round(p.sy + 11)

    ctx.globalAlpha = p.alpha
    ctx.fillStyle = p.highlighted
      ? dark
        ? '#FAFAFA'
        : '#0D0D0D'
      : dark
        ? 'rgba(16, 16, 16, 0.94)'
        : 'rgba(255, 255, 255, 0.96)'
    ctx.strokeStyle = p.highlighted
      ? dark
        ? '#FAFAFA'
        : '#0D0D0D'
      : dark
        ? '#3A3A3A'
        : '#B8B8B8'
    ctx.lineWidth = 1
    roundRectPath(ctx, bx, by, bw, bh, 2.5)
    ctx.fill()
    ctx.stroke()

    ctx.fillStyle = p.highlighted ? (dark ? '#080808' : '#FFFFFF') : dark ? '#F5F5F5' : '#121212'
    ctx.textAlign = 'center'
    ctx.fillText(p.text, bx + bw / 2, by + bh / 2 + 0.5)
  }

  ctx.textAlign = 'start'
  ctx.textBaseline = 'alphabetic'
  ctx.restore()
}

function clipTextByWidth(ctx: CanvasRenderingContext2D, text: string, maxW: number): string {
  if (ctx.measureText(text).width <= maxW) return text
  let lo = 1
  let hi = text.length
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2)
    if (ctx.measureText(text.slice(0, mid) + '…').width <= maxW) lo = mid
    else hi = mid - 1
  }
  return text.slice(0, lo) + '…'
}

/**
 * Screen-space crisp chamfered task speech bubbles (12 CSS px, seamless single-path pointer, non-overlapping).
 */
export function drawScreenTaskBubbles(
  ctx: CanvasRenderingContext2D,
  bubbles: ScreenSpeechBubble[],
  cssW: number,
  cssH: number,
  theme: CanvasTheme = 'dark',
) {
  const dark = theme === 'dark'
  const placed: { x: number; y: number; w: number; h: number }[] = []

  ctx.save()
  ctx.font = '500 11.5px "Space Grotesk", "Noto Sans SC", "Microsoft YaHei", sans-serif'
  ctx.textBaseline = 'middle'

  for (const b of bubbles) {
    if (b.alpha <= 0.02) continue
    const clipped = clipTextByWidth(ctx, b.text, 152)
    const tw = ctx.measureText(clipped).width
    const bw = Math.ceil(tw + 20)
    const bh = 25
    const bx = Math.round(Math.max(12, Math.min(cssW - bw - 12, b.sx - bw / 2)))
    const by = Math.round(Math.max(12, Math.min(cssH - bh - 18, b.sy - 46)))

    const collides = placed.some(
      (p) => bx < p.x + p.w + 10 && bx + bw + 10 > p.x && by < p.y + p.h + 8 && by + bh + 8 > p.y,
    )
    if (collides) continue
    placed.push({ x: bx, y: by, w: bw, h: bh })

    ctx.globalAlpha = b.alpha

    // Hard monochrome offset shadow
    ctx.fillStyle = dark ? 'rgba(0, 0, 0, 0.55)' : 'rgba(0, 0, 0, 0.14)'
    chamferRectPath(ctx, bx + 2.5, by + 2.5, bw, bh, 5)
    ctx.fill()

    // Single seamless path: chamfered top-right bubble + integrated bottom pointer
    const tipX = Math.round(Math.max(bx + 12, Math.min(bx + bw - 12, b.sx)))
    const cut = 5
    ctx.beginPath()
    ctx.moveTo(bx, by)
    ctx.lineTo(bx + bw - cut, by)
    ctx.lineTo(bx + bw, by + cut)
    ctx.lineTo(bx + bw, by + bh)
    ctx.lineTo(tipX + 4.5, by + bh)
    ctx.lineTo(tipX, by + bh + 5)
    ctx.lineTo(tipX - 4.5, by + bh)
    ctx.lineTo(bx, by + bh)
    ctx.closePath()

    ctx.fillStyle = dark ? 'rgba(16, 16, 16, 0.96)' : '#FFFFFF'
    ctx.fill()
    ctx.strokeStyle = dark ? '#525252' : '#181818'
    ctx.lineWidth = 1
    ctx.stroke()

    // Left 2.5px monochrome tactical accent strip
    ctx.fillStyle = dark ? '#FAFAFA' : '#0D0D0D'
    ctx.fillRect(bx + 1, by + 1, 2.5, bh - 2)

    ctx.fillStyle = dark ? '#FAFAFA' : '#0D0D0D'
    ctx.fillText(clipped, bx + 10, by + bh / 2 + 0.5)
  }

  ctx.textBaseline = 'alphabetic'
  ctx.restore()
}
