import { useId } from 'react'
import type { Account } from '@muse/shared'
import { getMuseTraits, MUSE_PALETTES, type MusePalette, type MuseTraits } from './avatar/traits'

export { getMuseTraits, MUSE_PALETTES }
export type { MusePalette, MuseTraits }

export type MuseMood = 'sleeping' | 'working' | 'busy' | 'approval' | 'error' | 'offline'

export const moodMeta: Record<
  MuseMood,
  { label: string; short: string; color: string; bg: string; border: string; icon: string }
> = {
  sleeping: {
    label: '休眠中',
    short: '休眠',
    color: 'var(--idle)',
    bg: 'var(--idle-bg)',
    border: 'var(--idle-border)',
    icon: 'lucide:moon',
  },
  working: {
    label: '工作中',
    short: '工作',
    color: 'var(--info)',
    bg: 'var(--info-bg)',
    border: 'var(--info-border)',
    icon: 'lucide:laptop',
  },
  busy: {
    label: '忙碌中',
    short: '忙碌',
    color: 'var(--busy)',
    bg: 'var(--busy-bg)',
    border: 'var(--busy-border)',
    icon: 'lucide:zap',
  },
  approval: {
    label: '待审批',
    short: '待批',
    color: 'var(--warn)',
    bg: 'var(--warn-bg)',
    border: 'var(--warn-border)',
    icon: 'lucide:shield-alert',
  },
  error: {
    label: '异常核查',
    short: '异常',
    color: 'var(--danger)',
    bg: 'var(--danger-bg)',
    border: 'var(--danger-border)',
    icon: 'lucide:alert-octagon',
  },
  offline: {
    label: '离线',
    short: '离线',
    color: 'var(--offline)',
    bg: 'var(--offline-bg)',
    border: 'var(--offline-border)',
    icon: 'lucide:wifi-off',
  },
}

/**
 * Deterministic mood derived purely from real connection + execution state + duration.
 * Never uses accountId hashing to fake busy intensity.
 */
export function getMuseMood(a: Account, now: number): MuseMood {
  if (a.connection !== 'online') return 'offline'
  if (a.execution === 'failed' || a.execution === 'delivery_uncertain') return 'error'
  if (a.execution === 'waiting_approval') return 'approval'
  if (a.execution === 'dispatching' || a.execution === 'queued') return 'busy'
  if (a.execution === 'running') {
    const runningSec = a.startedAt ? (now - Date.parse(a.startedAt)) / 1000 : 0
    if (runningSec >= 35 || /汇总|对比|核验|重试|紧急/.test(a.step)) return 'busy'
    return 'working'
  }
  return 'sleeping'
}

export function MuseAvatar({
  account,
  now,
  size = 40,
}: {
  account: Account
  now: number
  size?: number
}) {
  const mood = getMuseMood(account, now)
  const { palette, earType, detailType } = getMuseTraits(account.accountId)
  const isOffline = mood === 'offline'
  const lod: 'mini' | 'compact' | 'full' = size <= 24 ? 'mini' : size <= 34 ? 'compact' : 'full'
  const reactId = useId().replace(/[^a-zA-Z0-9_-]/g, '')
  const clipId = `ma-${reactId}`

  const connColor =
    account.connection === 'online'
      ? 'var(--ok)'
      : account.connection === 'reconnecting'
        ? 'var(--warn)'
        : account.connection === 'auth_required'
          ? 'var(--danger)'
          : 'var(--offline)'

  const holoRing =
    mood === 'working'
      ? 'var(--info)'
      : mood === 'busy'
        ? 'var(--busy)'
        : mood === 'approval'
          ? 'var(--warn)'
          : mood === 'error'
            ? 'var(--danger)'
            : ''

  return (
    <span
      className="muse-avatar-wrap"
      style={{ width: size, height: size }}
      title={`${account.name} · ${moodMeta[mood].label}`}
    >
      <svg
        viewBox="0 0 64 64"
        width={size}
        height={size}
        className={'muse-avatar-svg mood-' + mood}
        aria-hidden="true"
      >
        <defs>
          <clipPath id={clipId}>
            <circle cx="32" cy="32" r="29" />
          </clipPath>
        </defs>

        {/* Warm obsidian circular frame (brand silhouette) */}
        <circle cx="32" cy="32" r="29" fill={isOffline ? '#34383B' : palette.bg} />

        <g clipPath={`url(#${clipId})`} opacity={isOffline ? 0.66 : 1}>
          {/* Procedural ears & headgear (hidden in mini LOD for clarity) */}
          {lod !== 'mini' && earType === 1 && (
            <g>
              <path
                d="M15 27 L13.5 11.5 L26 17.5 Z"
                fill={palette.hood}
                stroke={palette.stroke}
                strokeWidth="1.4"
                strokeLinejoin="round"
              />
              <path d="M16.8 22.8 L16.2 15 L22.5 18.6 Z" fill={palette.blush} opacity="0.52" />
              <path
                d="M49 27 L50.5 11.5 L38 17.5 Z"
                fill={palette.hood}
                stroke={palette.stroke}
                strokeWidth="1.4"
                strokeLinejoin="round"
              />
              <path d="M47.2 22.8 L47.8 15 L41.5 18.6 Z" fill={palette.blush} opacity="0.52" />
            </g>
          )}
          {lod !== 'mini' && earType === 2 && (
            <g>
              <ellipse
                cx="22"
                cy="12.5"
                rx="4.2"
                ry="9.5"
                transform="rotate(-9 22 12.5)"
                fill={palette.hood}
                stroke={palette.stroke}
                strokeWidth="1.4"
              />
              <ellipse
                cx="22.3"
                cy="13"
                rx="1.8"
                ry="5.4"
                transform="rotate(-9 22.3 13)"
                fill={palette.blush}
                opacity="0.52"
              />
              <ellipse
                cx="42"
                cy="12.5"
                rx="4.2"
                ry="9.5"
                transform="rotate(9 42 12.5)"
                fill={palette.hood}
                stroke={palette.stroke}
                strokeWidth="1.4"
              />
              <ellipse
                cx="41.7"
                cy="13"
                rx="1.8"
                ry="5.4"
                transform="rotate(9 41.7 13)"
                fill={palette.blush}
                opacity="0.52"
              />
            </g>
          )}
          {lod !== 'mini' && earType === 3 && (
            <g>
              <circle cx="17" cy="18.5" r="5.6" fill={palette.hood} stroke={palette.stroke} strokeWidth="1.4" />
              <circle cx="17" cy="18.5" r="2.7" fill={palette.hoodShade} />
              <circle cx="47" cy="18.5" r="5.6" fill={palette.hood} stroke={palette.stroke} strokeWidth="1.4" />
              <circle cx="47" cy="18.5" r="2.7" fill={palette.hoodShade} />
            </g>
          )}
          {lod === 'full' && earType === 4 && (
            <g>
              <path d="M32 14.5 Q32 9 34 7" fill="none" stroke="#4D7C5B" strokeWidth="1.6" strokeLinecap="round" />
              <ellipse cx="28.6" cy="9.2" rx="4" ry="2" transform="rotate(-24 28.6 9.2)" fill="#5E8F6A" />
              <ellipse cx="35.8" cy="8.9" rx="4" ry="2" transform="rotate(20 35.8 8.9)" fill="#7EA885" />
            </g>
          )}
          {lod === 'full' && earType === 6 && (
            <g>
              <line x1="32" y1="14.5" x2="32" y2="8.5" stroke={palette.stroke} strokeWidth="1.6" strokeLinecap="round" />
              <circle cx="32" cy="7.6" r="2.5" fill={palette.accent} />
            </g>
          )}

          {/* Soft plush hooded body silhouette (wider, rounder collectible proportions) */}
          <path
            d="M10.5 64 C11 48 13.5 38 14.5 28.5 C15.8 18.2 21.8 12.2 32 12.2 C42.2 12.2 48.2 18.2 49.5 28.5 C50.5 38 53 48 53.5 64 Z"
            fill={palette.hood}
            stroke={palette.stroke}
            strokeWidth="1.4"
          />

          {/* Three-layer flat cel-shading for plush shoulder depth */}
          {lod !== 'mini' && (
            <path
              d="M12.5 64 C13.5 52.5 16.8 48.5 22 48.5 L42 48.5 C47.2 48.5 50.5 52.5 51.5 64 Z"
              fill={palette.hoodShade}
              opacity="0.6"
            />
          )}
          {lod === 'full' && (
            <path
              d="M17.5 18.5 C21.5 14.2 26.5 13 32 13 C37.5 13 42.5 14.2 46.5 18.5 C42 15.8 37 15 32 15 C27 15 22 15.8 17.5 18.5 Z"
              fill="#FFFFFF"
              opacity="0.48"
            />
          )}

          {/* Optional cozy scarf band */}
          {lod === 'full' && detailType === 2 && (
            <path
              d="M15.5 50.5 Q32 55 48.5 50.5 L49.5 55.2 Q32 59.5 14.5 55.2 Z"
              fill={palette.accent}
              opacity="0.78"
            />
          )}

          {/* Optional star brooch (unified with Canvas figurine) */}
          {lod === 'full' && detailType === 3 && (
            <path
              d="M32 49.5 L33.6 52.3 L36.6 53 L33.6 54.1 L32 56.8 L30.4 54.1 L27.4 53 L30.4 52.3 Z"
              fill={palette.accent}
            />
          )}

          {/* Optional hair ribbon on upper-left hood */}
          {lod === 'full' && earType === 5 && (
            <g transform="translate(17.5 15.8) rotate(-18)">
              <path d="M0 0 L-4.8 -2.8 L-4.8 2.8 Z M0 0 L4.8 -2.8 L4.8 2.8 Z" fill={palette.accent} />
              <circle cx="0" cy="0" r="1.6" fill="#FFFFFF" />
            </g>
          )}

          {/* Expanded rounded face cutout (29x24) + inner hood rim shadow */}
          <rect
            x="17.5"
            y="21.5"
            width="29"
            height="24"
            rx="11.5"
            fill={palette.face}
            stroke={palette.hoodDeep}
            strokeWidth="1.6"
          />
          {lod === 'full' && (
            <path
              d="M19.5 29 C19.5 24 23.5 22.3 32 22.3 C40.5 22.3 44.5 24 44.5 29 C41.5 25.5 37.5 24.5 32 24.5 C26.5 24.5 22.5 25.5 19.5 29 Z"
              fill={palette.hoodShade}
              opacity="0.34"
            />
          )}

          {/* Cute anime bang tuft */}
          {lod === 'full' && detailType === 1 && (
            <path d="M27.2 21.8 Q30 25.6 32 22.8 Q34.4 25.4 36.8 21.8 Z" fill={palette.hoodDeep} />
          )}

          {/* Soft outer-cheek blush */}
          <ellipse cx="22.4" cy="37" rx="3.2" ry="1.8" fill={palette.blush} opacity={mood === 'busy' ? 0.68 : 0.48} />
          <ellipse cx="41.6" cy="37" rx="3.2" ry="1.8" fill={palette.blush} opacity={mood === 'busy' ? 0.68 : 0.48} />

          {/* === EXPRESSIONS === */}
          {mood === 'sleeping' && (
            <g>
              <path d="M22.8 33.4 Q25.8 36 28.8 33.4" fill="none" stroke="#222522" strokeWidth="1.9" strokeLinecap="round" />
              <path d="M35.2 33.4 Q38.2 36 41.2 33.4" fill="none" stroke="#222522" strokeWidth="1.9" strokeLinecap="round" />
              <path d="M30.4 38.6 Q32 39.8 33.6 38.6" fill="none" stroke="#3A3F3A" strokeWidth="1.45" strokeLinecap="round" />
              {lod === 'full' && (
                <circle cx="35.8" cy="39.2" r="2.1" fill="#EAF1F8" stroke="#A6C1DC" strokeWidth="0.9" opacity="0.92" />
              )}
            </g>
          )}

          {mood === 'working' && (
            <g>
              <circle cx="25.5" cy="33.2" r="2.75" fill="#1F2320" />
              <circle cx="24.6" cy="32.2" r="1.05" fill="#FFFFFF" />
              {lod !== 'mini' && <circle cx="26.5" cy="34.2" r="0.5" fill="#FFFFFF" />}

              <circle cx="38.5" cy="33.2" r="2.75" fill="#1F2320" />
              <circle cx="37.6" cy="32.2" r="1.05" fill="#FFFFFF" />
              {lod !== 'mini' && <circle cx="39.5" cy="34.2" r="0.5" fill="#FFFFFF" />}

              <path d="M29.5 38.4 Q32 40.6 34.5 38.4" fill="none" stroke="#1F2320" strokeWidth="1.55" strokeLinecap="round" />
            </g>
          )}

          {mood === 'busy' && (
            <g>
              <circle cx="25.5" cy="33.4" r="2.75" fill="#1A1A1A" />
              <circle cx="24.6" cy="32.4" r="1.05" fill="#FFFFFF" />
              {lod !== 'mini' && <circle cx="26.5" cy="34.4" r="0.5" fill="#FFFFFF" />}

              <circle cx="38.5" cy="33.4" r="2.75" fill="#1A1A1A" />
              <circle cx="37.6" cy="32.4" r="1.05" fill="#FFFFFF" />
              {lod !== 'mini' && <circle cx="39.5" cy="34.4" r="0.5" fill="#FFFFFF" />}

              <path d="M22.5 29.2 L28.2 30.6 M41.5 29.2 L35.8 30.6" stroke="#1A1A1A" strokeWidth="1.5" strokeLinecap="round" />
              <ellipse cx="32" cy="38.8" rx="1.6" ry="1.2" fill="#1A1A1A" />
              {lod !== 'mini' && (
                <path
                  d="M43.2 26.2 C43.2 26.2 45.4 29 45.4 30.4 A2.2 2.2 0 0 1 41 30.4 C41 29 43.2 26.2 43.2 26.2 Z"
                  fill="#7DD3FC"
                  stroke="#0284C7"
                  strokeWidth="0.7"
                />
              )}
            </g>
          )}

          {mood === 'approval' && (
            <g>
              <circle cx="25.5" cy="32.8" r="2.9" fill="#1F2320" />
              <circle cx="24.5" cy="31.7" r="1.15" fill="#FFFFFF" />
              {lod !== 'mini' && <circle cx="26.6" cy="34" r="0.55" fill="#F6D48A" />}

              <circle cx="38.5" cy="32.8" r="2.9" fill="#1F2320" />
              <circle cx="37.5" cy="31.7" r="1.15" fill="#FFFFFF" />
              {lod !== 'mini' && <circle cx="39.6" cy="34" r="0.55" fill="#F6D48A" />}

              <path
                d="M29.4 38.6 Q30.7 40 32 38.6 Q33.3 40 34.6 38.6"
                fill="none"
                stroke="#1F2320"
                strokeWidth="1.5"
                strokeLinecap="round"
              />
            </g>
          )}

          {mood === 'error' && (
            <g>
              <path d="M23.5 31.2 L27.8 35.4 M27.8 31.2 L23.5 35.4" stroke="#B33D37" strokeWidth="1.9" strokeLinecap="round" />
              <path d="M36.2 31.2 L40.5 35.4 M40.5 31.2 L36.2 35.4" stroke="#B33D37" strokeWidth="1.9" strokeLinecap="round" />
              <path d="M28.5 39 Q30.2 37.5 32 39 Q33.8 40.5 35.5 39" fill="none" stroke="#3A3F3A" strokeWidth="1.5" strokeLinecap="round" />
            </g>
          )}

          {mood === 'offline' && (
            <g>
              <line x1="23.2" y1="33.4" x2="28.2" y2="33.4" stroke="#505650" strokeWidth="1.9" strokeLinecap="round" />
              <line x1="35.8" y1="33.4" x2="40.8" y2="33.4" stroke="#505650" strokeWidth="1.9" strokeLinecap="round" />
              <line x1="30" y1="38.6" x2="34" y2="38.6" stroke="#666D65" strokeWidth="1.5" strokeLinecap="round" />
            </g>
          )}
        </g>

        {/* Crisp theme-matched ring + subtle holographic status aura */}
        <circle cx="32" cy="32" r="29" fill="none" stroke="var(--avatar-ring)" strokeWidth="1.25" />
        {holoRing && (
          <circle
            className="muse-holo-ring"
            cx="32"
            cy="32"
            r="30.2"
            fill="none"
            stroke={holoRing}
            strokeWidth="1.4"
            strokeDasharray="16 6 4 6"
          />
        )}

        {/* Inset safe-zone top-right mood indicator (theme-matched, zero clipping) */}
        {lod === 'full' && mood === 'sleeping' && (
          <g className="muse-zzz">
            <rect
              x="41.5"
              y="4"
              width="18"
              height="12.5"
              rx="6.25"
              fill="var(--surface-raised)"
              stroke="var(--border)"
              strokeWidth="1"
            />
            <text x="50.5" y="12.6" textAnchor="middle" fontSize="7.6" fontWeight="700" fill="var(--ink-secondary)">
              Zzz
            </text>
          </g>
        )}
        {lod === 'full' && mood === 'approval' && (
          <g>
            <circle cx="51.5" cy="11.5" r="7.5" fill="var(--warn)" stroke="var(--avatar-cutout)" strokeWidth="2" />
            <text x="51.5" y="14.7" textAnchor="middle" fontSize="10" fontWeight="700" fill="#07080B">
              ?
            </text>
          </g>
        )}
        {lod === 'full' && mood === 'error' && (
          <g>
            <circle cx="51.5" cy="11.5" r="7.5" fill="var(--danger)" stroke="var(--avatar-cutout)" strokeWidth="2" />
            <text x="51.5" y="14.7" textAnchor="middle" fontSize="10" fontWeight="700" fill="#07080B">
              !
            </text>
          </g>
        )}
        {lod === 'full' && mood === 'busy' && (
          <g>
            <circle cx="51.5" cy="11.5" r="7" fill="var(--busy)" stroke="var(--avatar-cutout)" strokeWidth="2" />
            <path d="M52 7.5 L49.4 11.7 L51.6 11.7 L51 15.4 L54 11 L51.8 11 Z" fill="#07080B" />
          </g>
        )}

        {/* Clean bottom-right connection dot (theme-matched cutout) */}
        {lod !== 'mini' && (
          <>
            <circle cx="51.5" cy="51.5" r="6.2" fill="var(--avatar-cutout)" />
            <circle cx="51.5" cy="51.5" r="4.4" fill={connColor} />
          </>
        )}
      </svg>
    </span>
  )
}
