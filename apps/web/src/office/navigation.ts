import {
  APPROVAL_ZONE,
  BAYS,
  LOUNGE_ZONE,
  MEETING_ZONE,
  SERVER_ZONE,
  type Point,
} from './layout'

type NavNode = {
  id: string
  x: number
  y: number
  neighbors: string[]
}

const nodes = new Map<string, NavNode>()

function addNode(id: string, x: number, y: number) {
  nodes.set(id, { id, x, y, neighbors: [] })
}

function link(a: string, b: string) {
  const na = nodes.get(a)
  const nb = nodes.get(b)
  if (!na || !nb) return
  if (!na.neighbors.includes(b)) na.neighbors.push(b)
  if (!nb.neighbors.includes(a)) nb.neighbors.push(a)
}

function buildNavGraph() {
  // Central terrazzo corridor spine (y = 295)
  const corridorStops: [string, number][] = [
    ['c_bay0', BAYS[0].door.x],
    ['c_bay1', BAYS[1].door.x],
    ['c_bay2', BAYS[2].door.x],
    ['c_lounge', LOUNGE_ZONE.door.x],
    ['c_meet', MEETING_ZONE.door.x],
    ['c_app', APPROVAL_ZONE.door.x],
  ]
  corridorStops.sort((a, b) => a[1] - b[1])
  for (const [id, x] of corridorStops) addNode(id, x, 295)
  for (let i = 0; i < corridorStops.length - 1; i++) {
    link(corridorStops[i][0], corridorStops[i + 1][0])
  }

  // Workstation bays (explicit aisles around desk ends — zero walking through desks!)
  for (const bay of BAYS) {
    const { x, y, w } = bay.rect
    const { y: dy, h: dh } = bay.desk
    const isNorthWing = bay.index < 3
    const doorId = `bay${bay.index}_door`
    const corridorId =
      bay.index === 0 || bay.index === 3
        ? 'c_bay0'
        : bay.index === 1 || bay.index === 4
          ? 'c_bay1'
          : 'c_bay2'

    addNode(doorId, bay.door.x, isNorthWing ? bay.door.y - 10 : bay.door.y + 10)
    link(doorId, corridorId)

    const leftX = x + 18
    const rightX = x + w - 18
    const northAisleY = Math.max(y + 42, dy - 22)
    const southAisleY = dy + dh + 24

    const nl = `bay${bay.index}_n_l`
    const nr = `bay${bay.index}_n_r`
    const sl = `bay${bay.index}_s_l`
    const sr = `bay${bay.index}_s_r`
    const midL = `bay${bay.index}_m_l`
    const midR = `bay${bay.index}_m_r`

    addNode(nl, leftX, northAisleY)
    addNode(nr, rightX, northAisleY)
    addNode(sl, leftX, southAisleY)
    addNode(sr, rightX, southAisleY)
    addNode(midL, leftX, dy + dh / 2)
    addNode(midR, rightX, dy + dh / 2)

    // Loop around the desk via left and right ends
    link(nl, nr)
    link(sl, sr)
    link(nl, midL)
    link(midL, sl)
    link(nr, midR)
    link(midR, sr)

    // Connect doorway to closest side of desk aisle
    if (isNorthWing) {
      link(doorId, sl)
      link(doorId, sr)
    } else {
      link(doorId, nl)
      link(doorId, nr)
    }
  }

  // Meeting room
  addNode('meet_door', MEETING_ZONE.door.x, MEETING_ZONE.door.y - 12)
  addNode('meet_in', MEETING_ZONE.door.x, 198)
  addNode('meet_l', MEETING_ZONE.rect.x + 30, 140)
  addNode('meet_r', MEETING_ZONE.rect.x + MEETING_ZONE.rect.w - 30, 140)
  addNode('meet_top', MEETING_ZONE.door.x, 82)
  link('meet_door', 'c_meet')
  link('meet_door', 'meet_in')
  link('meet_in', 'meet_l')
  link('meet_in', 'meet_r')
  link('meet_l', 'meet_top')
  link('meet_r', 'meet_top')

  // Lounge & Coffee Bar
  addNode('lounge_door', LOUNGE_ZONE.door.x, LOUNGE_ZONE.door.y + 16)
  addNode('lounge_in', 790, 404)
  addNode('lounge_mid', 790, 476)
  addNode('lounge_bot', 790, 540)
  addNode('lounge_bar', 912, 476)
  addNode('lounge_srv_pass', 974, 536)
  link('lounge_door', 'c_lounge')
  link('lounge_door', 'lounge_in')
  link('lounge_in', 'lounge_mid')
  link('lounge_mid', 'lounge_bot')
  link('lounge_in', 'lounge_bar')
  link('lounge_mid', 'lounge_bar')
  link('lounge_bar', 'lounge_srv_pass')

  // Sentinel Approval Counter
  addNode('app_door', APPROVAL_ZONE.door.x, APPROVAL_ZONE.door.y + 18)
  addNode('app_in', APPROVAL_ZONE.door.x, 392)
  link('app_door', 'c_app')
  link('app_door', 'app_in')

  // IT Server Corner (entered cleanly via east lounge passage)
  addNode('srv_door', SERVER_ZONE.door.x + 14, SERVER_ZONE.door.y)
  addNode('srv_in', 1110, 554)
  link('srv_door', 'lounge_srv_pass')
  link('srv_door', 'srv_in')
}

buildNavGraph()

function nearestNode(p: Point): string {
  let best = 'c_bay1'
  let bestD = Infinity
  for (const n of nodes.values()) {
    const d = Math.hypot(n.x - p.x, n.y - p.y)
    if (d < bestD) {
      bestD = d
      best = n.id
    }
  }
  return best
}

/**
 * A* waypoint pathfinder through doors, aisles, and central corridor.
 * Guarantees Muses walk around desks and through glass doorways instead of clipping walls.
 */
export function findOfficePath(from: Point, to: Point, targetNodeId?: string): Point[] {
  // Short same-aisle move: go straight if very close
  if (Math.hypot(to.x - from.x, to.y - from.y) < 34) {
    return [to]
  }

  const startId = nearestNode(from)
  const goalId = targetNodeId && nodes.has(targetNodeId) ? targetNodeId : nearestNode(to)

  if (startId === goalId) {
    return [to]
  }

  const open = new Set<string>([startId])
  const cameFrom = new Map<string, string>()
  const gScore = new Map<string, number>([[startId, 0]])
  const fScore = new Map<string, number>()
  const goalNode = nodes.get(goalId)!

  const h = (id: string) => {
    const n = nodes.get(id)!
    return Math.hypot(n.x - goalNode.x, n.y - goalNode.y)
  }
  fScore.set(startId, h(startId))

  while (open.size > 0) {
    let current = ''
    let bestF = Infinity
    for (const id of open) {
      const f = fScore.get(id) ?? Infinity
      if (f < bestF) {
        bestF = f
        current = id
      }
    }
    if (current === goalId) {
      const chain: Point[] = []
      let cur: string | undefined = current
      while (cur) {
        const n = nodes.get(cur)!
        chain.push({ x: n.x, y: n.y })
        cur = cameFrom.get(cur)
      }
      chain.reverse()
      // Drop start node if we are already very close to it
      if (chain.length > 1 && Math.hypot(chain[0].x - from.x, chain[0].y - from.y) < 22) {
        chain.shift()
      }
      chain.push(to)
      return chain
    }

    open.delete(current)
    const cn = nodes.get(current)!
    for (const nbId of cn.neighbors) {
      const nb = nodes.get(nbId)!
      const tentativeG = (gScore.get(current) ?? Infinity) + Math.hypot(nb.x - cn.x, nb.y - cn.y)
      if (tentativeG < (gScore.get(nbId) ?? Infinity)) {
        cameFrom.set(nbId, current)
        gScore.set(nbId, tentativeG)
        fScore.set(nbId, tentativeG + h(nbId))
        open.add(nbId)
      }
    }
  }

  return [to]
}
