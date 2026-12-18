import {
  APPROVAL_ZONE,
  BAYS,
  CORRIDOR_RECT,
  LOUNGE_ZONE,
  MEETING_ZONE,
  SERVER_ZONE,
  WORLD_H,
  WORLD_W,
  type Rect,
} from './layout'

export type CanvasTheme = 'dark' | 'light'

export function roundRectPath(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
) {
  const rr = Math.min(r, w / 2, h / 2)
  ctx.beginPath()
  ctx.moveTo(x + rr, y)
  ctx.arcTo(x + w, y, x + w, y + h, rr)
  ctx.arcTo(x + w, y + h, x, y + h, rr)
  ctx.arcTo(x, y + h, x, y, rr)
  ctx.arcTo(x, y, x + w, y, rr)
  ctx.closePath()
}

export function chamferRectPath(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  cut: number,
) {
  const c = Math.min(cut, w / 3, h / 3)
  ctx.beginPath()
  ctx.moveTo(x, y)
  ctx.lineTo(x + w - c, y)
  ctx.lineTo(x + w, y + c)
  ctx.lineTo(x + w, y + h)
  ctx.lineTo(x, y + h)
  ctx.closePath()
}

function drawArchitecturalFloor(ctx: CanvasRenderingContext2D, r: Rect, theme: CanvasTheme) {
  const dark = theme === 'dark'
  ctx.save()
  ctx.beginPath()
  ctx.rect(r.x, r.y, r.w, r.h)
  ctx.clip()

  ctx.fillStyle = dark ? '#111111' : '#F6F6F6'
  ctx.fillRect(r.x, r.y, r.w, r.h)

  // Calm architectural tile grid (36px spacing — half the noise, double the polish)
  const step = 36
  ctx.strokeStyle = dark ? 'rgba(255, 255, 255, 0.032)' : 'rgba(0, 0, 0, 0.042)'
  ctx.lineWidth = 0.85
  for (let py = r.y + step; py < r.y + r.h; py += step) {
    ctx.beginPath()
    ctx.moveTo(r.x, py)
    ctx.lineTo(r.x + r.w, py)
    ctx.stroke()
  }
  for (let px = r.x + step; px < r.x + r.w; px += step) {
    ctx.beginPath()
    ctx.moveTo(px, r.y)
    ctx.lineTo(px, r.y + r.h)
    ctx.stroke()
  }

  // Subtle ambient occlusion strip along north & west interior edges
  const aoN = ctx.createLinearGradient(0, r.y, 0, r.y + 14)
  aoN.addColorStop(0, dark ? 'rgba(0, 0, 0, 0.34)' : 'rgba(0, 0, 0, 0.045)')
  aoN.addColorStop(1, 'rgba(0, 0, 0, 0)')
  ctx.fillStyle = aoN
  ctx.fillRect(r.x, r.y, r.w, 14)

  // Precision calibration crosshairs at sparse intersections
  ctx.fillStyle = dark ? 'rgba(255, 255, 255, 0.14)' : 'rgba(0, 0, 0, 0.14)'
  for (let py = r.y + 72; py < r.y + r.h - 12; py += 72) {
    for (let px = r.x + 72; px < r.x + r.w - 12; px += 72) {
      ctx.fillRect(px - 2.5, py - 0.5, 5, 1)
      ctx.fillRect(px - 0.5, py - 2.5, 1, 5)
    }
  }

  ctx.restore()
}

function drawWallSegment(
  ctx: CanvasRenderingContext2D,
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  theme: CanvasTheme,
) {
  const dark = theme === 'dark'
  const horiz = y1 === y2
  ctx.save()
  // Directional SE shadow
  ctx.strokeStyle = dark ? 'rgba(0, 0, 0, 0.5)' : 'rgba(0, 0, 0, 0.08)'
  ctx.lineWidth = 6
  ctx.beginPath()
  ctx.moveTo(x1 + 2.5, y1 + 2.5)
  ctx.lineTo(x2 + 2.5, y2 + 2.5)
  ctx.stroke()

  // Wall solid architectural mass (5px)
  ctx.strokeStyle = dark ? '#242424' : '#D0D0D0'
  ctx.lineWidth = 5
  ctx.beginPath()
  ctx.moveTo(x1, y1)
  ctx.lineTo(x2, y2)
  ctx.stroke()

  // Crisp top highlight bevel
  ctx.strokeStyle = dark ? 'rgba(255, 255, 255, 0.14)' : 'rgba(255, 255, 255, 0.85)'
  ctx.lineWidth = 1
  ctx.beginPath()
  if (horiz) {
    ctx.moveTo(x1, y1 - 1.5)
    ctx.lineTo(x2, y2 - 1.5)
  } else {
    ctx.moveTo(x1 - 1.5, y1)
    ctx.lineTo(x2 - 1.5, y2)
  }
  ctx.stroke()
  ctx.restore()
}

function drawPlant(ctx: CanvasRenderingContext2D, x: number, y: number, theme: CanvasTheme, scale = 1) {
  const dark = theme === 'dark'
  ctx.save()
  ctx.translate(x, y)
  ctx.scale(scale, scale)

  ctx.fillStyle = dark ? 'rgba(0, 0, 0, 0.48)' : 'rgba(0, 0, 0, 0.08)'
  ctx.beginPath()
  ctx.ellipse(3.5, 7, 10.5, 5, 0.12, 0, Math.PI * 2)
  ctx.fill()

  // Monochrome ceramic architectural planter
  ctx.fillStyle = dark ? '#202020' : '#FFFFFF'
  ctx.strokeStyle = dark ? '#454545' : '#999999'
  ctx.lineWidth = 1.1
  roundRectPath(ctx, -6, -2, 12, 9, 2.5)
  ctx.fill()
  ctx.stroke()

  // Muted botanical olive-charcoal foliage (keeps monochrome calm!)
  const leaves: [number, number, number, number, number, string][] = dark
    ? [
        [-6.5, -5.8, 5.8, 3, -0.55, '#273832'],
        [6.5, -6.2, 5.8, 3, 0.52, '#21302B'],
        [-2.2, -10, 5.4, 2.8, -0.2, '#344A42'],
        [3.2, -9.2, 5.2, 2.7, 0.25, '#2E423B'],
        [0, -4.8, 4.5, 2.6, 0, '#445F55'],
      ]
    : [
        [-6.5, -5.8, 5.8, 3, -0.55, '#4A635A'],
        [6.5, -6.2, 5.8, 3, 0.52, '#3E544C'],
        [-2.2, -10, 5.4, 2.8, -0.2, '#5E786E'],
        [3.2, -9.2, 5.2, 2.7, 0.25, '#526B62'],
        [0, -4.8, 4.5, 2.6, 0, '#728D83'],
      ]
  for (const [lx, ly, rx, ry, rot, col] of leaves) {
    ctx.save()
    ctx.translate(lx, ly)
    ctx.rotate(rot)
    ctx.fillStyle = col
    ctx.beginPath()
    ctx.ellipse(0, 0, rx, ry, 0, 0, Math.PI * 2)
    ctx.fill()
    ctx.restore()
  }
  ctx.restore()
}

function drawGlassPartitionWithDoor(
  ctx: CanvasRenderingContext2D,
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  doorCenter: number,
  doorHalfWidth: number,
  theme: CanvasTheme,
) {
  const dark = theme === 'dark'
  const horiz = y1 === y2
  ctx.save()
  ctx.lineCap = 'butt'

  const drawSeg = (a1: number, b1: number, a2: number, b2: number) => {
    if (Math.hypot(a2 - a1, b2 - b1) < 2) return
    ctx.strokeStyle = dark ? 'rgba(0, 0, 0, 0.45)' : 'rgba(0, 0, 0, 0.07)'
    ctx.lineWidth = 4.5
    ctx.beginPath()
    ctx.moveTo(a1 + 2, b1 + 2)
    ctx.lineTo(a2 + 2, b2 + 2)
    ctx.stroke()

    // Clear architectural glass (specular edge highlight, clean center)
    ctx.strokeStyle = dark ? 'rgba(255, 255, 255, 0.14)' : 'rgba(0, 0, 0, 0.08)'
    ctx.lineWidth = 4
    ctx.beginPath()
    ctx.moveTo(a1, b1)
    ctx.lineTo(a2, b2)
    ctx.stroke()

    // Fine steel mullion hairline
    ctx.strokeStyle = dark ? 'rgba(255, 255, 255, 0.36)' : '#444444'
    ctx.lineWidth = 1.1
    ctx.beginPath()
    ctx.moveTo(a1, b1)
    ctx.lineTo(a2, b2)
    ctx.stroke()
  }

  const postCol = dark ? '#E5E5E5' : '#171717'
  if (horiz) {
    drawSeg(x1, y1, doorCenter - doorHalfWidth, y1)
    drawSeg(doorCenter + doorHalfWidth, y1, x2, y1)
    ctx.fillStyle = postCol
    ctx.fillRect(doorCenter - doorHalfWidth - 2, y1 - 3, 4, 6)
    ctx.fillRect(doorCenter + doorHalfWidth - 2, y1 - 3, 4, 6)
  } else {
    drawSeg(x1, y1, x1, doorCenter - doorHalfWidth)
    drawSeg(x1, doorCenter + doorHalfWidth, x1, y2)
    ctx.fillStyle = postCol
    ctx.fillRect(x1 - 3, doorCenter - doorHalfWidth - 2, 6, 4)
    ctx.fillRect(x1 - 3, doorCenter + doorHalfWidth - 2, 6, 4)
  }
  ctx.restore()
}

function drawRoomLabel(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  code: string,
  label: string,
  theme: CanvasTheme,
) {
  const dark = theme === 'dark'
  ctx.save()
  ctx.font = '700 10.5px "Oxanium", "JetBrains Mono", ui-monospace, monospace'
  const cw = ctx.measureText(code).width
  // Chamfered high-contrast monochrome station code badge
  ctx.fillStyle = dark ? '#FAFAFA' : '#101010'
  chamferRectPath(ctx, x, y, cw + 12, 18, 4)
  ctx.fill()

  ctx.fillStyle = dark ? '#080808' : '#FFFFFF'
  ctx.fillText(code, x + 5.5, y + 12.6)

  ctx.fillStyle = dark ? '#EAEAEA' : '#121212'
  ctx.font = '600 12.5px "Space Grotesk", "Noto Sans SC", "Microsoft YaHei", sans-serif'
  ctx.fillText(label, x + cw + 18, y + 13)
  ctx.restore()
}

/** Unique architectural prop per bay so all 5 workstation zones feel alive & distinct */
function drawBayUniqueProp(
  ctx: CanvasRenderingContext2D,
  bayIndex: number,
  rect: Rect,
  theme: CanvasTheme,
) {
  const dark = theme === 'dark'
  const px = rect.x + rect.w - 86
  const py = bayIndex < 3 ? rect.y + 32 : rect.y + rect.h - 24

  ctx.save()
  ctx.fillStyle = dark ? '#181818' : '#FFFFFF'
  ctx.strokeStyle = dark ? '#363636' : '#B8B8B8'
  ctx.lineWidth = 1

  if (bayIndex === 0) {
    // 01 Research: Dual-screen dossier archive rack
    roundRectPath(ctx, px, py, 72, 14, 2)
    ctx.fill()
    ctx.stroke()
    ctx.fillStyle = dark ? '#D4D4D4' : '#262626'
    ctx.fillRect(px + 6, py + 3, 24, 8)
    ctx.fillStyle = dark ? '#525252' : '#CCCCCC'
    ctx.fillRect(px + 34, py + 3, 14, 8)
    ctx.fillRect(px + 52, py + 3, 14, 8)
  } else if (bayIndex === 1) {
    // 02 Content: Storyboard frame & script stack
    roundRectPath(ctx, px + 8, py, 64, 14, 2)
    ctx.fill()
    ctx.stroke()
    for (let i = 0; i < 4; i++) {
      ctx.strokeStyle = dark ? '#525252' : '#999999'
      ctx.strokeRect(px + 13 + i * 14, py + 3, 10, 8)
    }
  } else if (bayIndex === 2) {
    // 03 Compete: 3-column comparison telemetry board
    roundRectPath(ctx, px + 6, py, 66, 14, 2)
    ctx.fill()
    ctx.stroke()
    ctx.fillStyle = dark ? '#FAFAFA' : '#171717'
    ctx.fillRect(px + 12, py + 4, 14, 6)
    ctx.fillStyle = dark ? '#737373' : '#888888'
    ctx.fillRect(px + 30, py + 4, 14, 6)
    ctx.fillRect(px + 48, py + 4, 18, 6)
  } else if (bayIndex === 3) {
    // 04 Ops: Dispatch tray + magnetic schedule bar
    roundRectPath(ctx, px + 10, py, 62, 14, 2)
    ctx.fill()
    ctx.stroke()
    ctx.fillStyle = dark ? '#E5E5E5' : '#222222'
    ctx.fillRect(px + 16, py + 5, 34, 3)
    ctx.fillStyle = dark ? '#5EEAD4' : '#0F766E'
    ctx.beginPath()
    ctx.arc(px + 61, py + 7, 2.5, 0, Math.PI * 2)
    ctx.fill()
  } else {
    // 05 Analysis: Mini telemetry rack with waveform lines
    roundRectPath(ctx, px + 8, py, 64, 14, 2)
    ctx.fill()
    ctx.stroke()
    ctx.strokeStyle = dark ? '#E5E5E5' : '#171717'
    ctx.lineWidth = 1.1
    ctx.beginPath()
    ctx.moveTo(px + 14, py + 10)
    ctx.lineTo(px + 24, py + 5)
    ctx.lineTo(px + 34, py + 9)
    ctx.lineTo(px + 44, py + 4)
    ctx.lineTo(px + 58, py + 8)
    ctx.stroke()
  }
  ctx.restore()
}

/**
 * Renders the static architectural studio floorplan onto an offscreen cache canvas.
 * Pure neutral Obsidian Dark & Ceramic Alabaster Light with 2.5D architectural depth.
 */
export function renderStaticOffice(ctx: CanvasRenderingContext2D, theme: CanvasTheme = 'dark') {
  const dark = theme === 'dark'

  // Outer deck backdrop
  ctx.fillStyle = dark ? '#090909' : '#E8E8E8'
  ctx.fillRect(0, 0, WORLD_W, WORLD_H)

  // Inner architectural slab
  ctx.fillStyle = dark ? '#0F0F0F' : '#FAFAFA'
  ctx.strokeStyle = dark ? '#2A2A2A' : '#BDBDBD'
  ctx.lineWidth = 2
  roundRectPath(ctx, 18, 18, WORLD_W - 36, WORLD_H - 36, 8)
  ctx.fill()
  ctx.stroke()

  // Refined architectural floors
  for (const bay of BAYS) drawArchitecturalFloor(ctx, bay.rect, theme)
  drawArchitecturalFloor(ctx, MEETING_ZONE.rect, theme)
  drawArchitecturalFloor(ctx, LOUNGE_ZONE.rect, theme)

  // Matte stone floor for Sentinel Approval & IT Server zones
  ctx.fillStyle = dark ? '#141414' : '#F1F1F1'
  ctx.fillRect(APPROVAL_ZONE.rect.x, APPROVAL_ZONE.rect.y, APPROVAL_ZONE.rect.w, APPROVAL_ZONE.rect.h)
  ctx.fillStyle = dark ? '#0D0D0D' : '#ECECEC'
  ctx.fillRect(SERVER_ZONE.rect.x, SERVER_ZONE.rect.y, SERVER_ZONE.rect.w, SERVER_ZONE.rect.h)

  // Smooth polished central corridor
  ctx.fillStyle = dark ? '#0B0B0B' : '#FFFFFF'
  ctx.fillRect(CORRIDOR_RECT.x, CORRIDOR_RECT.y, CORRIDOR_RECT.w, CORRIDOR_RECT.h)
  ctx.strokeStyle = dark ? 'rgba(255, 255, 255, 0.05)' : '#E6E6E6'
  ctx.lineWidth = 1
  for (let gx = 100; gx < WORLD_W - 40; gx += 120) {
    ctx.beginPath()
    ctx.moveTo(gx, CORRIDOR_RECT.y + 4)
    ctx.lineTo(gx, CORRIDOR_RECT.y + CORRIDOR_RECT.h - 4)
    ctx.stroke()
  }
  // Minimal monochrome corridor guide rail
  ctx.strokeStyle = dark ? 'rgba(255, 255, 255, 0.14)' : 'rgba(0, 0, 0, 0.12)'
  ctx.setLineDash([14, 10])
  ctx.beginPath()
  ctx.moveTo(40, CORRIDOR_RECT.y + CORRIDOR_RECT.h / 2)
  ctx.lineTo(WORLD_W - 40, CORRIDOR_RECT.y + CORRIDOR_RECT.h / 2)
  ctx.stroke()
  ctx.setLineDash([])

  // Crisp concise architectural stencil (replaces unreadable long string)
  ctx.fillStyle = dark ? 'rgba(255, 255, 255, 0.36)' : 'rgba(0, 0, 0, 0.38)'
  ctx.font = '700 11px "Oxanium", "JetBrains Mono", ui-monospace, monospace'
  ctx.fillText('MUSE / 01', 36, CORRIDOR_RECT.y + 46)

  // North panoramic skylights + soft seeded directional gradient light beams
  let wIdx = 0
  for (let wx = 44; wx < WORLD_W - 80; wx += 156, wIdx++) {
    ctx.fillStyle = dark ? 'rgba(255, 255, 255, 0.24)' : '#FFFFFF'
    ctx.fillRect(wx, 18, 112, 8)
    ctx.strokeStyle = dark ? '#555555' : '#888888'
    ctx.lineWidth = 1.2
    ctx.strokeRect(wx, 18, 112, 8)

    const reach = 132 + (wIdx % 3) * 18
    const beam = ctx.createLinearGradient(wx, 26, wx + 46, 26 + reach)
    beam.addColorStop(0, dark ? 'rgba(255, 255, 255, 0.085)' : 'rgba(255, 255, 255, 0.72)')
    beam.addColorStop(0.55, dark ? 'rgba(255, 255, 255, 0.028)' : 'rgba(255, 255, 255, 0.24)')
    beam.addColorStop(1, 'rgba(255, 255, 255, 0)')

    ctx.fillStyle = beam
    ctx.beginPath()
    ctx.moveTo(wx, 26)
    ctx.lineTo(wx + 112, 26)
    ctx.lineTo(wx + 144, 26 + reach)
    ctx.lineTo(wx + 32, 26 + reach)
    ctx.closePath()
    ctx.fill()
  }

  // Interior 2.5D thick architectural walls
  for (const vx of [332, 648, 964]) drawWallSegment(ctx, vx, 22, vx, 250, theme)
  for (const vx of [332, 648]) drawWallSegment(ctx, vx, 340, vx, 598, theme)
  drawWallSegment(ctx, 996, 340, 996, 512, theme)
  drawWallSegment(ctx, 996, 560, 996, 598, theme)
  drawWallSegment(ctx, 996, 468, 1258, 468, theme)

  // Glass corridor partitions with doorways
  for (const bay of BAYS) {
    const wallY = bay.index < 3 ? 252 : 338
    drawGlassPartitionWithDoor(ctx, bay.rect.x, wallY, bay.rect.x + bay.rect.w, wallY, bay.door.x, 26, theme)
  }
  drawGlassPartitionWithDoor(
    ctx,
    MEETING_ZONE.rect.x,
    252,
    MEETING_ZONE.rect.x + MEETING_ZONE.rect.w,
    252,
    MEETING_ZONE.door.x,
    26,
    theme,
  )
  drawGlassPartitionWithDoor(
    ctx,
    LOUNGE_ZONE.rect.x,
    338,
    LOUNGE_ZONE.rect.x + LOUNGE_ZONE.rect.w,
    338,
    LOUNGE_ZONE.door.x,
    30,
    theme,
  )
  drawGlassPartitionWithDoor(
    ctx,
    APPROVAL_ZONE.rect.x,
    338,
    APPROVAL_ZONE.rect.x + APPROVAL_ZONE.rect.w,
    338,
    APPROVAL_ZONE.door.x,
    26,
    theme,
  )

  const shadowLong = dark ? 'rgba(0, 0, 0, 0.52)' : 'rgba(0, 0, 0, 0.065)'
  const shadowContact = dark ? 'rgba(0, 0, 0, 0.65)' : 'rgba(0, 0, 0, 0.11)'
  const deskLip = dark ? '#0A0A0A' : '#D4D4D4'
  const deskTop = dark ? '#1C1C1C' : '#FFFFFF'
  const deskBorder = dark ? '#343434' : '#B5B5B5'
  const chairFill = dark ? '#171717' : '#EBEBEB'
  const chairStroke = dark ? '#2F2F2F' : '#BDBDBD'

  // === 1. FIVE TEAM WORKSTATION BAYS ===
  for (const bay of BAYS) {
    drawRoomLabel(ctx, bay.rect.x + 12, bay.rect.y + 10, bay.code, bay.label, theme)
    drawBayUniqueProp(ctx, bay.index, bay.rect, theme)

    // Ergonomic chairs
    for (const seat of bay.seats) {
      ctx.fillStyle = shadowContact
      ctx.beginPath()
      ctx.ellipse(seat.x + 2, seat.y + 3, 10, 6, 0, 0, Math.PI * 2)
      ctx.fill()

      ctx.fillStyle = chairFill
      ctx.strokeStyle = chairStroke
      ctx.lineWidth = 1
      roundRectPath(ctx, seat.x - 9, seat.y - 6, 18, 11, 4)
      ctx.fill()
      ctx.stroke()
    }

    // Two-stage architectural desk shadow (long SE ambient + tight contact edge)
    ctx.fillStyle = shadowLong
    roundRectPath(ctx, bay.desk.x + 6, bay.desk.y + 8, bay.desk.w, bay.desk.h, 5)
    ctx.fill()
    ctx.fillStyle = shadowContact
    roundRectPath(ctx, bay.desk.x + 2, bay.desk.y + 5, bay.desk.w, bay.desk.h, 5)
    ctx.fill()

    // Desk 2.5D edge lip + crisp top slab
    ctx.fillStyle = deskLip
    roundRectPath(ctx, bay.desk.x, bay.desk.y + 4, bay.desk.w, bay.desk.h, 5)
    ctx.fill()

    ctx.fillStyle = deskTop
    ctx.strokeStyle = deskBorder
    ctx.lineWidth = 1
    roundRectPath(ctx, bay.desk.x, bay.desk.y, bay.desk.w, bay.desk.h - 3, 5)
    ctx.fill()
    ctx.stroke()

    // Center cable channel
    ctx.fillStyle = dark ? '#292929' : '#E5E5E5'
    ctx.fillRect(bay.desk.x + 12, bay.desk.y + bay.desk.h / 2 - 2.5, bay.desk.w - 24, 2.5)

    // Minimalist keyboards
    for (let i = 0; i < 6; i++) {
      const seatN = bay.seats[i]
      ctx.fillStyle = dark ? '#383838' : '#303030'
      ctx.fillRect(seatN.x - 5, bay.desk.y + 1, 10, 2)
      ctx.fillRect(seatN.x - 5, bay.desk.y + bay.desk.h - 6, 10, 2)
    }
  }

  // === 2. CONFERENCE STUDIO ===
  drawRoomLabel(ctx, MEETING_ZONE.rect.x + 12, MEETING_ZONE.rect.y + 10, MEETING_ZONE.code, MEETING_ZONE.label, theme)

  // Monochrome projection board on north wall
  ctx.fillStyle = dark ? '#0A0A0A' : '#FFFFFF'
  ctx.strokeStyle = dark ? '#444444' : '#A3A3A3'
  ctx.lineWidth = 1.1
  roundRectPath(ctx, MEETING_ZONE.rect.x + 54, MEETING_ZONE.rect.y + 34, 176, 13, 2)
  ctx.fill()
  ctx.stroke()
  ctx.fillStyle = dark ? '#EAEAEA' : '#171717'
  ctx.fillRect(MEETING_ZONE.rect.x + 66, MEETING_ZONE.rect.y + 38, 48, 3.5)
  ctx.fillStyle = dark ? '#737373' : '#737373'
  ctx.fillRect(MEETING_ZONE.rect.x + 122, MEETING_ZONE.rect.y + 38, 52, 3.5)
  ctx.fillStyle = dark ? '#444444' : '#BDBDBD'
  ctx.fillRect(MEETING_ZONE.rect.x + 182, MEETING_ZONE.rect.y + 38, 36, 3.5)

  for (const sp of MEETING_ZONE.spots) {
    ctx.fillStyle = chairFill
    ctx.strokeStyle = chairStroke
    roundRectPath(ctx, sp.x - 9, sp.y - 5, 18, 10, 4)
    ctx.fill()
    ctx.stroke()
  }

  const mt = MEETING_ZONE.table
  ctx.fillStyle = shadowLong
  roundRectPath(ctx, mt.x + 6, mt.y + 8, mt.w, mt.h, 28)
  ctx.fill()
  ctx.fillStyle = deskLip
  roundRectPath(ctx, mt.x, mt.y + 4, mt.w, mt.h, 28)
  ctx.fill()
  ctx.fillStyle = deskTop
  ctx.strokeStyle = deskBorder
  roundRectPath(ctx, mt.x, mt.y, mt.w, mt.h - 3, 28)
  ctx.fill()
  ctx.stroke()

  // Center table tablets
  ctx.fillStyle = dark ? '#111111' : '#F4F4F4'
  ctx.strokeStyle = dark ? '#484848' : '#888888'
  ctx.fillRect(mt.x + 34, mt.y + 19, 22, 16)
  ctx.strokeRect(mt.x + 34, mt.y + 19, 22, 16)
  ctx.fillRect(mt.x + 96, mt.y + 24, 24, 16)
  ctx.strokeRect(mt.x + 96, mt.y + 24, 24, 16)

  // === 3. NAP & COFFEE LOUNGE ===
  drawRoomLabel(ctx, LOUNGE_ZONE.rect.x + 12, LOUNGE_ZONE.rect.y + 10, LOUNGE_ZONE.code, LOUNGE_ZONE.label, theme)

  const rug = LOUNGE_ZONE.rug
  ctx.fillStyle = dark ? '#161616' : '#EDEDED'
  ctx.strokeStyle = dark ? '#2C2C2C' : '#D0D0D0'
  ctx.lineWidth = 1.2
  roundRectPath(ctx, rug.x, rug.y, rug.w, rug.h, 10)
  ctx.fill()
  ctx.stroke()
  ctx.strokeStyle = dark ? 'rgba(255, 255, 255, 0.12)' : 'rgba(0, 0, 0, 0.1)'
  ctx.setLineDash([4, 4])
  roundRectPath(ctx, rug.x + 7, rug.y + 7, rug.w - 14, rug.h - 14, 7)
  ctx.stroke()
  ctx.setLineDash([])

  // Plush monochrome woven cushions (2.5D thickness)
  const cushionTones = dark
    ? ['#202020', '#262626', '#1D1D1D', '#242424']
    : ['#FFFFFF', '#F7F7F7', '#FDFDFD', '#F2F2F2']
  for (let i = 0; i < LOUNGE_ZONE.napSpots.length; i++) {
    const sp = LOUNGE_ZONE.napSpots[i]
    ctx.fillStyle = shadowContact
    ctx.beginPath()
    ctx.ellipse(sp.x + 2, sp.y + 7, 17, 11, 0, 0, Math.PI * 2)
    ctx.fill()

    ctx.fillStyle = cushionTones[i % cushionTones.length]
    ctx.strokeStyle = dark ? '#3D3D3D' : '#BEBEBE'
    ctx.lineWidth = 1
    ctx.beginPath()
    ctx.ellipse(sp.x, sp.y + 4, 16.5, 10.5, 0, 0, Math.PI * 2)
    ctx.fill()
    ctx.stroke()
  }

  const bar = LOUNGE_ZONE.bar
  ctx.fillStyle = shadowLong
  roundRectPath(ctx, bar.x + 4, bar.y + 6, bar.w, bar.h, 5)
  ctx.fill()
  ctx.fillStyle = deskLip
  roundRectPath(ctx, bar.x, bar.y + 3, bar.w, bar.h, 5)
  ctx.fill()
  ctx.fillStyle = deskTop
  ctx.strokeStyle = deskBorder
  roundRectPath(ctx, bar.x, bar.y, bar.w, bar.h - 3, 5)
  ctx.fill()
  ctx.stroke()

  // Espresso unit & ceramic mugs
  ctx.fillStyle = dark ? '#0A0A0A' : '#1A1A1A'
  roundRectPath(ctx, bar.x + 8, bar.y + 18, 22, 28, 3)
  ctx.fill()
  ctx.fillStyle = dark ? '#D4D4D4' : '#E5E5E5'
  ctx.fillRect(bar.x + 12, bar.y + 23, 14, 4.5)
  for (let m = 0; m < 3; m++) {
    ctx.fillStyle = dark ? '#EAEAEA' : '#FFFFFF'
    ctx.strokeStyle = dark ? '#555555' : '#888888'
    ctx.beginPath()
    ctx.arc(bar.x + 19, bar.y + 70 + m * 22, 5.5, 0, Math.PI * 2)
    ctx.fill()
    ctx.stroke()
  }

  // === 4. SENTINEL APPROVAL DESK ===
  drawRoomLabel(ctx, APPROVAL_ZONE.rect.x + 12, APPROVAL_ZONE.rect.y + 10, APPROVAL_ZONE.code, APPROVAL_ZONE.label, theme)

  const ct = APPROVAL_ZONE.counter
  ctx.fillStyle = shadowLong
  roundRectPath(ctx, ct.x + 4, ct.y + 6, ct.w, ct.h, 5)
  ctx.fill()
  ctx.fillStyle = deskLip
  roundRectPath(ctx, ct.x, ct.y + 3, ct.w, ct.h, 5)
  ctx.fill()
  ctx.fillStyle = deskTop
  ctx.strokeStyle = dark ? '#D97706' : '#B45309'
  ctx.lineWidth = 1.2
  roundRectPath(ctx, ct.x, ct.y, ct.w, ct.h - 3, 5)
  ctx.fill()
  ctx.stroke()

  // Sentinel approval stamp & beacon
  ctx.fillStyle = dark ? '#FBBF24' : '#B45309'
  ctx.beginPath()
  ctx.arc(ct.x + 22, ct.y + 10, 6, 0, Math.PI * 2)
  ctx.fill()
  ctx.fillStyle = '#FFFFFF'
  ctx.beginPath()
  ctx.arc(ct.x + 22, ct.y + 10, 2.8, 0, Math.PI * 2)
  ctx.fill()

  ctx.fillStyle = dark ? '#111111' : '#F4F4F4'
  ctx.strokeStyle = dark ? '#555555' : '#888888'
  roundRectPath(ctx, ct.x + 150, ct.y + 4, 32, 13, 2)
  ctx.fill()
  ctx.stroke()

  // === 5. IT SERVER CORNER ===
  drawRoomLabel(ctx, SERVER_ZONE.rect.x + 12, SERVER_ZONE.rect.y + 10, SERVER_ZONE.code, SERVER_ZONE.label, theme)

  for (let s = 0; s < 2; s++) {
    const sx = SERVER_ZONE.rect.x + 22 + s * 108
    const sy = SERVER_ZONE.rect.y + 36
    ctx.fillStyle = shadowLong
    roundRectPath(ctx, sx + 3, sy + 5, 92, 26, 3)
    ctx.fill()
    ctx.fillStyle = dark ? '#181818' : '#1E1E1E'
    roundRectPath(ctx, sx, sy, 92, 26, 3)
    ctx.fill()
    // Ventilation louvers
    ctx.strokeStyle = dark ? '#383838' : '#4A4A4A'
    ctx.lineWidth = 1
    for (let v = 0; v < 3; v++) {
      ctx.beginPath()
      ctx.moveTo(sx + 8, sy + 8 + v * 5)
      ctx.lineTo(sx + 54, sy + 8 + v * 5)
      ctx.stroke()
    }
  }

  // Calm architectural plants
  drawPlant(ctx, 332, 295, theme, 1.02)
  drawPlant(ctx, 648, 295, theme, 1.02)
  drawPlant(ctx, 964, 295, theme, 1.02)
  drawPlant(ctx, 1236, 52, theme, 0.88)
  drawPlant(ctx, 672, 576, theme, 0.88)
  drawPlant(ctx, 44, 576, theme, 0.84)
}

/**
 * Lightweight dynamic pass drawn every frame on top of the cached architectural studio.
 */
export function renderDynamicOffice(
  ctx: CanvasRenderingContext2D,
  t: number,
  litSeatIds: Map<string, 'working' | 'busy'>,
  pendingApprovalsCount: number,
  theme: CanvasTheme = 'dark',
) {
  const dark = theme === 'dark'

  // 1. Monochrome luminous monitors across all 5 bays
  for (const bay of BAYS) {
    for (const seat of bay.seats) {
      const mode = litSeatIds.get(seat.id)
      const mx = seat.monitorX
      const my = seat.monitorY

      if (mode) {
        ctx.fillStyle = dark ? 'rgba(255, 255, 255, 0.14)' : 'rgba(0, 0, 0, 0.06)'
        ctx.beginPath()
        ctx.ellipse(mx + 8, my + 4, 14, 8.5, 0, 0, Math.PI * 2)
        ctx.fill()
      }

      ctx.fillStyle = dark ? '#080808' : '#181818'
      roundRectPath(ctx, mx, my, 16, 8, 1.5)
      ctx.fill()

      if (mode) {
        ctx.fillStyle = mode === 'busy' ? '#FAFAFA' : '#D4D4D4'
        ctx.fillRect(mx + 1.5, my + 1.5, 13, 5)
        const speed = mode === 'busy' ? 7 : 3.5
        const lineW = 3 + ((Math.floor(t * speed + seat.x) % 4) + 1) * 2
        ctx.fillStyle = '#0A0A0A'
        ctx.fillRect(mx + 2.5, my + 3.2, Math.min(10.5, lineW), 1.4)
      } else {
        ctx.fillStyle = dark ? '#1E1E1E' : '#3A3A3A'
        ctx.fillRect(mx + 1.5, my + 1.5, 13, 5)
      }
    }
  }

  // 2. Coffee machine steam wisps
  ctx.strokeStyle = dark ? 'rgba(255, 255, 255, 0.28)' : 'rgba(0, 0, 0, 0.25)'
  ctx.lineWidth = 1.2
  ctx.lineCap = 'round'
  for (let s = 0; s < 2; s++) {
    const sy = LOUNGE_ZONE.bar.y + 15 - ((t * 9 + s * 7) % 14)
    const sx = LOUNGE_ZONE.bar.x + 16 + s * 6 + Math.sin(t * 2.2 + s) * 2
    ctx.beginPath()
    ctx.moveTo(sx, sy + 5)
    ctx.quadraticCurveTo(sx + 2, sy + 2, sx - 1, sy - 2)
    ctx.stroke()
  }

  // 3. Sentinel approval tray amber pulse when pending approvals exist
  if (pendingApprovalsCount > 0) {
    const pulse = 0.2 + (Math.sin(t * 3.5) * 0.5 + 0.5) * 0.34
    ctx.fillStyle = `rgba(251, 191, 36, ${pulse.toFixed(2)})`
    roundRectPath(
      ctx,
      APPROVAL_ZONE.counter.x + 148,
      APPROVAL_ZONE.counter.y + 2,
      36,
      17,
      3,
    )
    ctx.fill()
  }

  // 4. Server rack telemetry LEDs (subtle real hardware feel)
  for (let s = 0; s < 2; s++) {
    const sx = SERVER_ZONE.rect.x + 22 + s * 108
    const sy = SERVER_ZONE.rect.y + 36
    for (let led = 0; led < 3; led++) {
      const on = Math.sin(t * 3.2 + s * 2.1 + led * 1.6) > -0.25
      ctx.fillStyle = !on ? '#3A3A3A' : led === 2 ? '#FBBF24' : '#5EEAD4'
      ctx.beginPath()
      ctx.arc(sx + 66 + led * 8, sy + 13, 2, 0, Math.PI * 2)
      ctx.fill()
    }
  }

  // 5. Minimal architectural wall clock in Conference Studio
  const cx = MEETING_ZONE.rect.x + 24
  const cy = MEETING_ZONE.rect.y + 42
  ctx.fillStyle = dark ? '#101010' : '#FFFFFF'
  ctx.strokeStyle = dark ? '#555555' : '#444444'
  ctx.lineWidth = 1.2
  ctx.beginPath()
  ctx.arc(cx, cy, 8, 0, Math.PI * 2)
  ctx.fill()
  ctx.stroke()
  const nowDate = new Date()
  const minAngle = ((nowDate.getMinutes() + nowDate.getSeconds() / 60) / 60) * Math.PI * 2 - Math.PI / 2
  const hrAngle = (((nowDate.getHours() % 12) + nowDate.getMinutes() / 60) / 12) * Math.PI * 2 - Math.PI / 2
  ctx.strokeStyle = dark ? '#FAFAFA' : '#101010'
  ctx.lineWidth = 1.2
  ctx.beginPath()
  ctx.moveTo(cx, cy)
  ctx.lineTo(cx + Math.cos(hrAngle) * 4, cy + Math.sin(hrAngle) * 4)
  ctx.moveTo(cx, cy)
  ctx.lineTo(cx + Math.cos(minAngle) * 5.8, cy + Math.sin(minAngle) * 5.8)
  ctx.stroke()
}
