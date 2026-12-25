import { useEffect, useMemo, useRef, useState } from 'react'
import { useMutation, useQuery } from '@tanstack/react-query'
import type { Account, PeerAccountOverview, PeerAutoMeshResponse, PeerInvite } from '@muse/shared'
import type { NetworkIntent } from './api'
import {
  autoMeshPeers,
  protocolAcceptPeerInbox,
  protocolAcceptPeerInvite,
  protocolConfirmPeerRequest,
  protocolCreatePeerInvite,
  protocolDeclinePeerInbox,
  protocolDisconnectPeer,
  protocolPeersOverview,
} from './api'
import { client, clock, connection, copyToClipboard, UiIcon, useFleet } from './common'
import { PAIR_STATUS_META } from './groupModel'

/* ---------------------------------------------------------------------------- *
 * 互联 — Independent top-level page (Native Muse Network peers + Auto-Mesh)
 * ---------------------------------------------------------------------------- */

export function Peers({
  intent,
  onIntentHandled,
}: {
  intent: NetworkIntent | null
  onIntentHandled: (nonce: number) => void
}) {
  const { openGroups } = useFleet()
  return (
    <div className="net-page">
      <div className="tools net-tools">
        <div className="net-page-title">
          <span className="net-kicker">NATIVE PEER MESH // AUTO-MESH</span>
          <h1>Muse Network 互联</h1>
          <small>原生 Muse Network 互联与舰队一键 Auto-Mesh · 独立于群聊协作，随时可单独使用</small>
        </div>
        <div className="net-tools-actions">
          <button type="button" className="tiny-btn" onClick={() => openGroups()}>
            <UiIcon icon="lucide:users" size={13} /> 前往群聊
          </button>
        </div>
      </div>
      <PeerNetwork intent={intent} onIntentHandled={onIntentHandled} />
    </div>
  )
}

function PeerNetwork({
  intent,
  onIntentHandled,
}: {
  intent: NetworkIntent | null
  onIntentHandled: (nonce: number) => void
}) {
  const { accounts, notify } = useFleet()
  const protocolAccounts = useMemo(
    () => accounts.filter((account) => account.driver === 'protocol'),
    [accounts],
  )
  const [selectedId, setSelectedId] = useState('')
  const [meshSelected, setMeshSelected] = useState<string[]>([])
  const [meshResult, setMeshResult] = useState<PeerAutoMeshResponse | null>(null)
  const consoleRef = useRef<HTMLElement>(null)
  const activeAccount =
    protocolAccounts.find((account) => account.accountId === selectedId) ?? protocolAccounts[0]
  const validMeshIds = meshSelected.filter((id) =>
    protocolAccounts.some((account) => account.accountId === id),
  )

  // One-shot deep link from the group admin network tab:
  // pre-select mesh members and/or focus a specific account console.
  useEffect(() => {
    if (!intent) return
    if (intent.meshAccountIds?.length) {
      const valid = intent.meshAccountIds.filter((id) =>
        protocolAccounts.some((account) => account.accountId === id),
      )
      if (valid.length) setMeshSelected(valid)
    }
    if (intent.accountId) {
      setSelectedId(intent.accountId)
      window.requestAnimationFrame(() => {
        consoleRef.current?.scrollIntoView({ block: 'start', behavior: 'smooth' })
      })
    }
    onIntentHandled(intent.nonce)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [intent?.nonce])

  const meshMutation = useMutation({
    mutationFn: (ids: string[]) => autoMeshPeers(ids),
    onSuccess: async (result) => {
      setMeshResult(result)
      await client.invalidateQueries({ queryKey: ['peers-overview'] })
      notify(
        result.failed
          ? `一键互联完成：${result.connected} 对已连通，${result.pending} 对待确认，${result.failed} 对失败`
          : `一键互联完成：${result.connected}/${result.totalPairs} 对已连通`,
      )
    },
    onError: (err) => notify(err instanceof Error ? err.message : '一键互联失败'),
  })

  const toggleMesh = (accountId: string) => {
    setMeshSelected((prev) =>
      prev.includes(accountId) ? prev.filter((item) => item !== accountId) : [...prev, accountId],
    )
  }

  const selectOnline = () => {
    setMeshSelected(
      protocolAccounts
        .filter((account) => account.connection === 'online')
        .map((account) => account.accountId),
    )
  }

  return (
    <div className="net-peers">
      <section className="net-card net-mesh">
        <div className="net-card-head">
          <div className="min-w-0">
            <span className="net-kicker">FLEET AUTO-MESH</span>
            <h2>
              舰队一键互联 <small>{protocolAccounts.length} 个 Protocol 账号</small>
            </h2>
            <small>
              多选至少 2 个真实账号，自动检测已互联关系，并为尚未互联的每一对编排：生成邀请 → 接受邀请 →
              收件箱接受 → 关系代际确认。
            </small>
          </div>
          <div className="net-mesh-actions">
            <button
              type="button"
              className="tiny-btn"
              disabled={!protocolAccounts.some((account) => account.connection === 'online')}
              onClick={selectOnline}
            >
              <UiIcon icon="lucide:check" size={12} /> 全选在线
            </button>
            <button
              type="button"
              className="tiny-btn primary-mini"
              disabled={validMeshIds.length < 2 || meshMutation.isPending}
              onClick={() => meshMutation.mutate(validMeshIds)}
            >
              <UiIcon icon="lucide:zap" size={12} />{' '}
              {meshMutation.isPending ? '正在编排互联…' : `一键互联 (${validMeshIds.length})`}
            </button>
          </div>
        </div>

        {protocolAccounts.length === 0 ? (
          <div className="net-empty">
            暂无 Protocol 直连账号。请先在「舰队墙」新增并登录真实的 Protocol Muse 账号，再到此使用 Muse
            Network 原生互联。
          </div>
        ) : (
          <div className="net-mesh-grid">
            {protocolAccounts.map((account) => {
              const checked = validMeshIds.includes(account.accountId)
              return (
                <button
                  type="button"
                  key={account.accountId}
                  className={'net-mesh-item' + (checked ? ' selected' : '')}
                  aria-pressed={checked}
                  onClick={() => toggleMesh(account.accountId)}
                >
                  <span className="net-check">
                    {checked && <UiIcon icon="lucide:check" size={11} />}
                  </span>
                  <div className="min-w-0">
                    <strong>{account.name}</strong>
                    <small>
                      {account.connection === 'online'
                        ? '在线 · 可编排互联'
                        : account.connection === 'auth_required'
                          ? '需登录 · 互联会失败'
                          : `${connection[account.connection]} · 互联会失败`}
                    </small>
                  </div>
                  <span
                    className={
                      'net-status-dot ' + (account.connection === 'online' ? 'online' : 'offline')
                    }
                  />
                </button>
              )
            })}
          </div>
        )}

        {meshMutation.isPending && (
          <div className="net-busy">
            <UiIcon icon="lucide:loader-2" size={13} className="spin" />
            正在并发读取 Muse Network 状态并逐对建立互联，请稍候…
          </div>
        )}
        {meshResult && <AutoMeshResult result={meshResult} notify={notify} />}
      </section>

      <section className="net-card net-account-panel" ref={consoleRef}>
        <div className="net-card-head">
          <div className="min-w-0">
            <span className="net-kicker">ACCOUNT PEER CONSOLE</span>
            <h2>单账号互联控制台</h2>
            <small>
              查看单个 Muse 的 muse_id、已连 Peer、收件箱与待确认请求，并手动生成 / 接受邀请链接。
            </small>
          </div>
        </div>
        {protocolAccounts.length === 0 ? (
          <div className="net-empty">暂无可用的 Protocol 账号。</div>
        ) : (
          <>
            <div className="net-accounts" role="tablist" aria-label="选择 Protocol 账号">
              {protocolAccounts.map((account) => (
                <button
                  type="button"
                  role="tab"
                  aria-selected={activeAccount?.accountId === account.accountId}
                  key={account.accountId}
                  className={
                    'net-account-pill' +
                    (activeAccount?.accountId === account.accountId ? ' active' : '')
                  }
                  onClick={() => setSelectedId(account.accountId)}
                >
                  <span
                    className={
                      'net-status-dot ' + (account.connection === 'online' ? 'online' : 'offline')
                    }
                  />
                  <span className="truncate">{account.name}</span>
                  <small>
                    {account.connection === 'online' ? '在线' : connection[account.connection]}
                  </small>
                </button>
              ))}
            </div>
            {activeAccount && (
              <PeerAccountConsole
                key={activeAccount.accountId}
                account={activeAccount}
                notify={notify}
              />
            )}
          </>
        )}
      </section>
    </div>
  )
}

/** Auto-Mesh result panel — exported for reuse inside the group admin network tab. */
export function AutoMeshResult({
  result,
  notify,
}: {
  result: PeerAutoMeshResponse
  notify: (message: string) => void
}) {
  return (
    <div className="net-mesh-result">
      <div className="net-summary">
        <div className="net-summary-stat">
          <span>配对总数</span>
          <strong>{result.totalPairs}</strong>
        </div>
        <div className="net-summary-stat ok">
          <span>已连通</span>
          <strong>{result.connected}</strong>
        </div>
        <div className="net-summary-stat warn">
          <span>待确认</span>
          <strong>{result.pending}</strong>
        </div>
        <div className="net-summary-stat danger">
          <span>失败</span>
          <strong>{result.failed}</strong>
        </div>
        <small className="net-summary-time">生成于 {clock(result.generatedAt)}</small>
      </div>
      <div className="net-pair-list">
        {result.pairs.map((pair) => {
          const meta = PAIR_STATUS_META[pair.status] ?? PAIR_STATUS_META.failed
          return (
            <div key={pair.accountAId + ':' + pair.accountBId} className={'net-pair ' + meta.tone}>
              <div className="net-pair-top">
                <strong>
                  {pair.accountAName} ↔ {pair.accountBName}
                </strong>
                <span className={'net-badge ' + meta.tone}>{meta.label}</span>
              </div>
              <div className="net-pair-ids">
                <code>{pair.museAId ?? 'muse_id 未知'}</code>
                <span>↔</span>
                <code>{pair.museBId ?? 'muse_id 未知'}</code>
              </div>
              <p>{pair.message}</p>
              {pair.sasCode && (
                <small>
                  SAS 确认码 · <code>{pair.sasCode}</code>
                </small>
              )}
              {pair.inviteLink && (
                <div className="net-copy-row">
                  <code className="net-link">{pair.inviteLink}</code>
                  <button
                    type="button"
                    className="tiny-btn"
                    onClick={() =>
                      void copyToClipboard(pair.inviteLink ?? '', notify, '已复制配对邀请链接')
                    }
                  >
                    <UiIcon icon="lucide:copy" size={11} /> 复制邀请
                  </button>
                </div>
              )}
            </div>
          )
        })}
      </div>
    </div>
  )
}

function PeerAccountConsole({
  account,
  notify,
}: {
  account: Account
  notify: (message: string) => void
}) {
  const { settings } = useFleet()
  const accountId = account.accountId
  const overviewQuery = useQuery<PeerAccountOverview>({
    queryKey: ['peers-overview', accountId],
    queryFn: () => protocolPeersOverview(accountId),
    staleTime: 4000,
    retry: false,
  })
  const overview = overviewQuery.data
  const [note, setNote] = useState('')
  const [createdInvite, setCreatedInvite] = useState<PeerInvite | null>(null)
  const [inviteInput, setInviteInput] = useState('')
  const [busy, setBusy] = useState('')

  const refresh = async () => {
    await client.invalidateQueries({ queryKey: ['peers-overview', accountId] })
  }

  const exec = async (key: string, run: () => Promise<string | void>) => {
    if (busy) return
    setBusy(key)
    try {
      const message = await run()
      if (message) notify(message)
      await refresh()
    } catch (error) {
      notify(error instanceof Error ? error.message : '操作失败')
    } finally {
      setBusy('')
    }
  }

  const createInvite = () =>
    exec('invite', async () => {
      const invite = await protocolCreatePeerInvite(accountId, note.trim() ? { note: note.trim() } : {})
      setCreatedInvite(invite)
      setNote('')
      return invite.link
        ? '邀请链接已生成，可复制发给对方 Muse'
        : '邀请已生成（未返回链接，可复制邀请 ID）'
    })

  const acceptInvite = () =>
    exec('accept', async () => {
      const raw = inviteInput.trim()
      if (!raw) throw new Error('请粘贴邀请链接或邀请码')
      const payload = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? { inviteLink: raw } : { inviteId: raw }
      await protocolAcceptPeerInvite(accountId, payload)
      setInviteInput('')
      return '已提交接受邀请，可在收件箱或待确认请求中继续完成握手'
    })

  const acceptInbox = (deliveryId: string) =>
    exec('inbox:' + deliveryId, async () => {
      await protocolAcceptPeerInbox(accountId, deliveryId)
      return '已接受收件箱邀请，等待关系代际确认'
    })

  const declineInbox = (deliveryId: string) =>
    exec('inbox:' + deliveryId, async () => {
      await protocolDeclinePeerInbox(accountId, deliveryId)
      return '已拒绝该收件箱邀请'
    })

  const confirmRequest = (relationshipGenerationId: string) =>
    exec('confirm:' + relationshipGenerationId, async () => {
      const res = await protocolConfirmPeerRequest(accountId, relationshipGenerationId)
      return res.sasCode ? `已完成关系确认（SAS ${res.sasCode}）` : '已完成关系确认'
    })

  const disconnect = (museId: string, connectionId?: string) =>
    exec('disconnect:' + museId, async () => {
      await protocolDisconnectPeer(accountId, {
        museId,
        ...(connectionId ? { connectionId } : {}),
      })
      return `已断开与 ${museId} 的互联`
    })

  if (overviewQuery.isLoading) {
    return (
      <div className="net-empty">
        <UiIcon icon="lucide:loader-2" size={14} className="spin" /> 正在读取 Muse Network 状态…
      </div>
    )
  }
  if (overviewQuery.isError || !overview) {
    return (
      <div className="net-error" role="alert">
        <UiIcon icon="lucide:alert-triangle" size={14} />
        <div className="min-w-0">
          <strong>读取 Muse Network 状态失败</strong>
          <p>
            {overviewQuery.error instanceof Error ? overviewQuery.error.message : '无法连接本机服务'}
          </p>
        </div>
        <button type="button" className="tiny-btn" onClick={() => void overviewQuery.refetch()}>
          <UiIcon icon="lucide:refresh-cw" size={12} /> 重试
        </button>
      </div>
    )
  }

  const { status, peers, invites, inbox, requests, activity } = overview
  const available = status.supported && status.availability !== 'unavailable'

  return (
    <div className="net-console">
      <div className="net-status-card">
        <div className="net-status-main">
          <span className="net-kicker">MUSE_ID</span>
          <div className="net-muse-id">
            <code>{status.museId ?? '未返回 muse_id'}</code>
            {status.museId && (
              <button
                type="button"
                className="tiny-btn"
                onClick={() => void copyToClipboard(status.museId ?? '', notify, '已复制 muse_id')}
              >
                <UiIcon icon="lucide:copy" size={11} /> 复制
              </button>
            )}
          </div>
          <div className="net-status-tags">
            <span className={'net-badge ' + (available ? 'ok' : 'danger')}>
              {status.supported ? status.availability : 'unsupported'}
            </span>
            <span className="net-chip">{account.name}</span>
            <span className="net-chip">
              {account.connection === 'online' ? '在线' : connection[account.connection]}
            </span>
            {status.syncedAt && (
              <span className="net-chip">同步 {clock(status.syncedAt, settings?.timezone)}</span>
            )}
            {status.features.map((feature) => (
              <span key={feature} className="net-chip mono">
                {feature}
              </span>
            ))}
          </div>
        </div>
        <div className="net-status-stats">
          <div>
            <span>PEERS</span>
            <strong>{peers.length}</strong>
          </div>
          <div>
            <span>收件箱</span>
            <strong>{inbox.length}</strong>
          </div>
          <div>
            <span>待确认</span>
            <strong>{requests.length}</strong>
          </div>
          <button
            type="button"
            className="tiny-btn"
            disabled={overviewQuery.isFetching}
            onClick={() => void overviewQuery.refetch()}
          >
            <UiIcon icon="lucide:refresh-cw" size={12} /> 刷新
          </button>
        </div>
      </div>

      <div className="net-action-grid">
        <div className="net-subcard">
          <span className="net-kicker">CREATE INVITE · 生成复制邀请链接</span>
          <div className="net-inline-form">
            <input
              value={note}
              onChange={(event) => setNote(event.target.value)}
              placeholder="邀请备注（可选）"
              maxLength={500}
            />
            <button
              type="button"
              className="tiny-btn primary-mini"
              disabled={busy === 'invite'}
              onClick={createInvite}
            >
              <UiIcon icon="lucide:user-plus" size={12} />{' '}
              {busy === 'invite' ? '生成中…' : '生成邀请链接'}
            </button>
          </div>
          {createdInvite && (
            <div className="net-invite-created">
              <div className="net-copy-row">
                <code className="net-link">
                  {createdInvite.link ?? `invite_id: ${createdInvite.inviteId}`}
                </code>
                <button
                  type="button"
                  className="tiny-btn"
                  onClick={() =>
                    void copyToClipboard(
                      createdInvite.link ?? createdInvite.inviteId,
                      notify,
                      '已复制邀请链接',
                    )
                  }
                >
                  <UiIcon icon="lucide:copy" size={11} /> 复制
                </button>
              </div>
              <small>
                邀请 ID · {createdInvite.inviteId}
                {createdInvite.expiresAt
                  ? ` · 过期 ${clock(createdInvite.expiresAt, settings?.timezone, true)}`
                  : ''}
              </small>
            </div>
          )}
          {invites.length > 0 && (
            <div className="net-mini-list">
              {invites.map((invite) => (
                <div className="net-mini-row" key={invite.inviteId}>
                  <div className="min-w-0">
                    <code className="net-link">{invite.link ?? invite.inviteId}</code>
                    <small>
                      {invite.status ?? 'pending'}
                      {invite.targetName ? ` · ${invite.targetName}` : ''}
                    </small>
                  </div>
                  <button
                    type="button"
                    className="tiny-btn"
                    onClick={() =>
                      void copyToClipboard(invite.link ?? invite.inviteId, notify, '已复制邀请链接')
                    }
                  >
                    <UiIcon icon="lucide:copy" size={11} /> 复制
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>

        <div className="net-subcard">
          <span className="net-kicker">ACCEPT INVITE · 粘贴接受邀请链接</span>
          <div className="net-inline-form">
            <input
              value={inviteInput}
              onChange={(event) => setInviteInput(event.target.value)}
              placeholder="粘贴对方发来的邀请链接或邀请 ID"
            />
            <button
              type="button"
              className="tiny-btn primary-mini"
              disabled={busy === 'accept' || !inviteInput.trim()}
              onClick={acceptInvite}
            >
              <UiIcon icon="lucide:link" size={12} /> {busy === 'accept' ? '接受中…' : '接受邀请'}
            </button>
          </div>
          <small>
            接受后可在此账号的收件箱或待确认请求中继续完成握手；舰队 Auto-Mesh 会自动串起整套流程。
          </small>
        </div>
      </div>

      <div className="net-lists">
        <div className="net-subcard">
          <div className="net-sub-head">
            <span className="net-kicker">CONNECTED PEERS · 已连 Peer</span>
            <span className="net-count">{peers.length}</span>
          </div>
          {peers.length === 0 ? (
            <div className="net-list-empty">尚未连接任何 Peer。</div>
          ) : (
            peers.map((peer) => (
              <div className="net-row" key={peer.museId + ':' + (peer.connectionId ?? '')}>
                <div className="min-w-0">
                  <strong>{peer.displayName}</strong>
                  <code className="net-link">{peer.museId}</code>
                  <small>
                    {peer.state ?? 'connected'}
                    {peer.connectionId ? ` · conn ${peer.connectionId}` : ''}
                  </small>
                </div>
                <button
                  type="button"
                  className="tiny-btn danger-mini"
                  disabled={busy === 'disconnect:' + peer.museId}
                  onClick={() => disconnect(peer.museId, peer.connectionId)}
                >
                  <UiIcon icon="lucide:x" size={11} />{' '}
                  {busy === 'disconnect:' + peer.museId ? '断开中…' : '断开'}
                </button>
              </div>
            ))
          )}
        </div>

        <div className="net-subcard">
          <div className="net-sub-head">
            <span className="net-kicker">INBOX · 收件箱</span>
            <span className="net-count">{inbox.length}</span>
          </div>
          {inbox.length === 0 ? (
            <div className="net-list-empty">收件箱为空。</div>
          ) : (
            inbox.map((item) => (
              <div className="net-row" key={item.deliveryId}>
                <div className="min-w-0">
                  <strong>{item.fromName ?? item.fromMuseId ?? '未知邀请方'}</strong>
                  {item.fromMuseId && <code className="net-link">{item.fromMuseId}</code>}
                  <small>
                    {item.message ?? `邀请 ${item.inviteId ?? item.deliveryId}`}
                    {item.createdAt ? ` · ${clock(item.createdAt, settings?.timezone)}` : ''}
                  </small>
                </div>
                <div className="net-row-actions">
                  <button
                    type="button"
                    className="tiny-btn primary-mini"
                    disabled={busy === 'inbox:' + item.deliveryId}
                    onClick={() => acceptInbox(item.deliveryId)}
                  >
                    <UiIcon icon="lucide:check" size={11} /> 接受
                  </button>
                  <button
                    type="button"
                    className="tiny-btn"
                    disabled={busy === 'inbox:' + item.deliveryId}
                    onClick={() => declineInbox(item.deliveryId)}
                  >
                    拒绝
                  </button>
                </div>
              </div>
            ))
          )}
        </div>

        <div className="net-subcard">
          <div className="net-sub-head">
            <span className="net-kicker">PENDING REQUESTS · 待确认请求</span>
            <span className="net-count">{requests.length}</span>
          </div>
          {requests.length === 0 ? (
            <div className="net-list-empty">暂无待确认的关系请求。</div>
          ) : (
            requests.map((request) => (
              <div className="net-row" key={request.relationshipGenerationId}>
                <div className="min-w-0">
                  <strong>{request.peerName ?? request.peerMuseId ?? '待确认 Peer'}</strong>
                  {request.peerMuseId && <code className="net-link">{request.peerMuseId}</code>}
                  <small>
                    关系代际 · <code>{request.relationshipGenerationId}</code>
                    {request.sasCode ? ` · SAS ${request.sasCode}` : ''}
                  </small>
                </div>
                <button
                  type="button"
                  className="tiny-btn primary-mini"
                  disabled={busy === 'confirm:' + request.relationshipGenerationId}
                  onClick={() => confirmRequest(request.relationshipGenerationId)}
                >
                  <UiIcon icon="lucide:shield-check" size={11} />{' '}
                  {busy === 'confirm:' + request.relationshipGenerationId ? '确认中…' : '确认互联'}
                </button>
              </div>
            ))
          )}
        </div>

        <div className="net-subcard">
          <div className="net-sub-head">
            <span className="net-kicker">ACTIVITY · 活动流</span>
            <span className="net-count">{activity.length}</span>
          </div>
          {activity.length === 0 ? (
            <div className="net-list-empty">暂无 Peer 动态。</div>
          ) : (
            activity.map((item) => (
              <div className="net-activity-row" key={item.activityId}>
                <span className="net-activity-dot" />
                <div className="min-w-0">
                  <strong>{item.summary ?? item.kind ?? 'Peer 动态'}</strong>
                  <small>
                    {item.peerName ?? item.peerMuseId ?? ''}
                    {item.createdAt ? ` · ${clock(item.createdAt, settings?.timezone)}` : ''}
                  </small>
                </div>
              </div>
            ))
          )}
        </div>
      </div>
    </div>
  )
}
