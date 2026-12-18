import type { Account } from '@muse/shared'
import { primaryGroup } from '../common'
import { hashAccountId } from '../avatar/traits'

export const WORLD_W = 1280
export const WORLD_H = 620

export type Point = { x: number; y: number }

export type Rect = { x: number; y: number; w: number; h: number }

export type Seat = {
  id: string
  bayKey: string
  bayIndex: number
  row: 'north' | 'south'
  x: number
  y: number
  monitorX: number
  monitorY: number
  aisleNodeId: string
}

export type BayDef = {
  index: number
  code: string
  key: string
  label: string
  rect: Rect
  door: Point
  desk: Rect
  accent: string
  seats: Seat[]
}

function createBay(
  index: number,
  code: string,
  key: string,
  label: string,
  x: number,
  y: number,
  w: number,
  h: number,
  doorY: number,
  accent: string,
): BayDef {
  const deskW = w - 68
  const deskH = 38
  const deskX = x + 34
  const deskY = y + Math.round(h * 0.5) - Math.round(deskH / 2)
  const cols = 6
  const startX = deskX + 22
  const stepX = (deskW - 44) / (cols - 1)
  const seats: Seat[] = []

  for (let i = 0; i < cols; i++) {
    const sx = Math.round(startX + i * stepX)
    seats.push({
      id: `${key}-n-${i}`,
      bayKey: key,
      bayIndex: index,
      row: 'north',
      x: sx,
      y: deskY - 22,
      monitorX: sx - 8,
      monitorY: deskY + 4,
      aisleNodeId: `bay${index}_n_${i < 3 ? 'l' : 'r'}`,
    })
  }
  for (let i = 0; i < cols; i++) {
    const sx = Math.round(startX + i * stepX)
    seats.push({
      id: `${key}-s-${i}`,
      bayKey: key,
      bayIndex: index,
      row: 'south',
      x: sx,
      y: deskY + deskH + 24,
      monitorX: sx - 8,
      monitorY: deskY + deskH - 12,
      aisleNodeId: `bay${index}_s_${i < 3 ? 'l' : 'r'}`,
    })
  }

  return {
    index,
    code,
    key,
    label,
    rect: { x, y, w, h },
    door: { x: x + Math.round(w / 2), y: doorY },
    desk: { x: deskX, y: deskY, w: deskW, h: deskH },
    accent,
    seats,
  }
}

export const BAYS: BayDef[] = [
  createBay(0, '01', '调研组', '调研区', 24, 26, 300, 224, 250, '#32669A'),
  createBay(1, '02', '内容组', '内容区', 340, 26, 300, 224, 250, '#A94D63'),
  createBay(2, '03', '竞品组', '竞品区', 656, 26, 300, 224, 250, '#735397'),
  createBay(3, '04', '运营组', '运营区', 24, 340, 300, 256, 340, '#23805B'),
  createBay(4, '05', '分析组', '分析区', 340, 340, 300, 256, 340, '#925A12'),
]

export const CORRIDOR_RECT: Rect = { x: 24, y: 256, w: 1232, h: 78 }

export const MEETING_ZONE = {
  label: '协作会议室',
  code: 'M1',
  rect: { x: 972, y: 26, w: 284, h: 224 } as Rect,
  door: { x: 1114, y: 250 },
  table: { x: 1036, y: 106, w: 156, h: 66 } as Rect,
  spots: [
    { id: 'm-0', x: 1062, y: 84, nodeId: 'meet_top' },
    { id: 'm-1', x: 1114, y: 80, nodeId: 'meet_top' },
    { id: 'm-2', x: 1166, y: 84, nodeId: 'meet_top' },
    { id: 'm-3', x: 1062, y: 194, nodeId: 'meet_in' },
    { id: 'm-4', x: 1114, y: 198, nodeId: 'meet_in' },
    { id: 'm-5', x: 1166, y: 194, nodeId: 'meet_in' },
  ],
}

export const LOUNGE_ZONE = {
  label: '午睡与咖啡区',
  code: 'L1',
  rect: { x: 656, y: 340, w: 332, h: 256 } as Rect,
  door: { x: 822, y: 340 },
  rug: { x: 674, y: 386, w: 236, h: 192 } as Rect,
  bar: { x: 934, y: 392, w: 38, h: 176 } as Rect,
  napSpots: [
    { id: 'nap-0', x: 706, y: 416, nodeId: 'lounge_in' },
    { id: 'nap-1', x: 762, y: 416, nodeId: 'lounge_in' },
    { id: 'nap-2', x: 818, y: 416, nodeId: 'lounge_in' },
    { id: 'nap-3', x: 874, y: 416, nodeId: 'lounge_in' },
    { id: 'nap-4', x: 706, y: 478, nodeId: 'lounge_mid' },
    { id: 'nap-5', x: 762, y: 478, nodeId: 'lounge_mid' },
    { id: 'nap-6', x: 818, y: 478, nodeId: 'lounge_mid' },
    { id: 'nap-7', x: 874, y: 478, nodeId: 'lounge_mid' },
    { id: 'nap-8', x: 716, y: 540, nodeId: 'lounge_bot' },
    { id: 'nap-9', x: 774, y: 540, nodeId: 'lounge_bot' },
    { id: 'nap-10', x: 832, y: 540, nodeId: 'lounge_bot' },
    { id: 'nap-11', x: 884, y: 540, nodeId: 'lounge_bot' },
  ],
  coffeeSpots: [
    { id: 'cof-0', x: 912, y: 422, nodeId: 'lounge_bar' },
    { id: 'cof-1', x: 912, y: 476, nodeId: 'lounge_bar' },
    { id: 'cof-2', x: 912, y: 530, nodeId: 'lounge_bar' },
  ],
}

export const APPROVAL_ZONE = {
  label: 'Sentinel 审批台',
  code: 'S1',
  rect: { x: 1004, y: 340, w: 252, h: 120 } as Rect,
  door: { x: 1130, y: 340 },
  counter: { x: 1030, y: 420, w: 200, h: 24 } as Rect,
  spots: [
    { id: 'app-0', x: 1054, y: 394, nodeId: 'app_in' },
    { id: 'app-1', x: 1104, y: 394, nodeId: 'app_in' },
    { id: 'app-2', x: 1154, y: 394, nodeId: 'app_in' },
    { id: 'app-3', x: 1204, y: 394, nodeId: 'app_in' },
  ],
}

export const SERVER_ZONE = {
  label: '机房检修角',
  code: 'IT',
  rect: { x: 1004, y: 476, w: 252, h: 120 } as Rect,
  door: { x: 1004, y: 536 },
  spots: [
    { id: 'srv-0', x: 1046, y: 558, nodeId: 'srv_in' },
    { id: 'srv-1', x: 1098, y: 558, nodeId: 'srv_in' },
    { id: 'srv-2', x: 1150, y: 558, nodeId: 'srv_in' },
    { id: 'srv-3', x: 1202, y: 558, nodeId: 'srv_in' },
  ],
}

export const ALL_SEATS: Seat[] = BAYS.flatMap((b) => b.seats)

/**
 * Deterministic, collision-free seat assignment:
 * - Accounts in known groups take seats inside their home bay first.
 * - Overflow (>12 in a group) or unknown/ungrouped accounts spill cleanly into unused seats.
 */
export function assignStableSeats(accounts: Account[]): Map<string, Seat> {
  const result = new Map<string, Seat>()
  const used = new Set<string>()
  const sorted = [...accounts].sort((a, b) => a.accountId.localeCompare(b.accountId))

  // Pass 1: home bay preferred seats
  const unassigned: Account[] = []
  for (const acc of sorted) {
    const g = primaryGroup(acc)
    const bay = BAYS.find((b) => b.key === g)
    if (bay) {
      const free = bay.seats.find((s) => !used.has(s.id))
      if (free) {
        used.add(free.id)
        result.set(acc.accountId, free)
        continue
      }
    }
    unassigned.push(acc)
  }

  // Pass 2: spill overflow or custom-tag accounts into remaining open seats
  for (const acc of unassigned) {
    const free = ALL_SEATS.find((s) => !used.has(s.id))
    if (free) {
      used.add(free.id)
      result.set(acc.accountId, free)
    } else {
      // Extreme >60 account fallback: spread across seats deterministically
      const fallback = ALL_SEATS[hashAccountId(acc.accountId) % ALL_SEATS.length]
      result.set(acc.accountId, fallback)
    }
  }

  return result
}

export function getFocusRectForGroup(groupKey: string): Rect | null {
  const bay = BAYS.find((b) => b.key === groupKey)
  if (bay) return bay.rect
  if (groupKey === 'meeting') return MEETING_ZONE.rect
  if (groupKey === 'lounge') return LOUNGE_ZONE.rect
  if (groupKey === 'approval') return APPROVAL_ZONE.rect
  if (groupKey === 'server') return SERVER_ZONE.rect
  return null
}
