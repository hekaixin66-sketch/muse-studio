import { z } from 'zod'

const id = z.string().min(1).max(128)
const stamp = z.string().datetime()
const count = z.number().int().nonnegative()
export const day = z.string().date()
export const ConnectionState = z.enum(['online', 'reconnecting', 'auth_required', 'unavailable'])
export type ConnectionState = z.infer<typeof ConnectionState>
export const ExecutionState = z.enum([
  'idle',
  'queued',
  'dispatching',
  'running',
  'waiting_approval',
  'completed',
  'failed',
  'delivery_uncertain',
])
export type ExecutionState = z.infer<typeof ExecutionState>
export const FreshnessState = z.enum(['live', 'reconciled', 'stale', 'unknown'])
export type FreshnessState = z.infer<typeof FreshnessState>
export const DriverCapabilities = z.object({
  liveEvents: z.boolean(),
  threadedEvents: z.boolean(),
  historyReconciliation: z.boolean(),
  dedicatedConversations: z.boolean(),
  remoteTaskIds: z.boolean(),
  idempotentDispatch: z.boolean(),
  approvalVisibility: z.boolean(),
  cancellation: z.boolean(),
})
export type DriverCapabilities = z.infer<typeof DriverCapabilities>
export const DriverKind = z.enum(['mock', 'protocol', 'connector'])
export type DriverKind = z.infer<typeof DriverKind>
export const Tags = z.object({ tags: z.array(z.string().trim().min(1).max(32)).max(20) })
export const CreateAccount = Tags.extend({ name: z.string().trim().min(1).max(60), driver: DriverKind })
export const State = z.object({
  accountId: id,
  connection: ConnectionState,
  execution: ExecutionState,
  freshness: FreshnessState,
  taskId: id.nullable(),
  step: z.string(),
  observedAt: stamp.nullable(),
  syncedAt: stamp.nullable(),
  startedAt: stamp.nullable(),
})
export type State = z.infer<typeof State>
export const Account = CreateAccount.merge(State).extend({ capabilities: DriverCapabilities })
export type Account = z.infer<typeof Account>
export const AttachmentKind = z.enum(['image', 'video', 'audio', 'file'])
export type AttachmentKind = z.infer<typeof AttachmentKind>
export const UploadedAttachment = z.object({
  id,
  filename: z.string().trim().min(1).max(200),
  mimeType: z.string().trim().min(1).max(160),
  size: count,
  kind: AttachmentKind,
  createdAt: stamp,
})
export type UploadedAttachment = z.infer<typeof UploadedAttachment>
export const UploadJsonRequest = z.object({
  filename: z.string().trim().min(1).max(200),
  mimeType: z.string().trim().max(160).optional(),
  dataBase64: z.string().min(1),
})
export type UploadJsonRequest = z.infer<typeof UploadJsonRequest>
export const DispatchRequest = z.object({
  accountId: id,
  taskId: id,
  instruction: z.string(),
  idempotencyKey: id,
  attachments: z.array(UploadedAttachment).max(6).optional(),
})
export type DispatchRequest = z.infer<typeof DispatchRequest>
export const DispatchReceipt = z.object({
  remoteTaskId: id.nullable(),
  conversationId: id,
  acceptedAt: stamp,
})
export type DispatchReceipt = z.infer<typeof DispatchReceipt>
export const Approval = z.object({
  id,
  accountId: id,
  taskId: id,
  action: z.string(),
  url: z.string().url().startsWith('https://'),
  status: z.enum(['pending', 'approved', 'rejected']),
  createdAt: stamp,
})
export type Approval = z.infer<typeof Approval>
export const Artifact = z.object({
  id,
  taskId: id,
  name: z.string(),
  path: z.string(),
  checksum: z.string(),
})
export type Artifact = z.infer<typeof Artifact>
const base = z.object({ id, accountId: id, at: stamp })
const taskEvent = base.extend({ taskId: id })
export const DurableEvent = z.discriminatedUnion('kind', [
  base.extend({ kind: z.literal('connection'), connection: ConnectionState, freshness: FreshnessState }),
  taskEvent.extend({ kind: z.literal('step'), step: z.string() }),
  taskEvent.extend({
    kind: z.literal('execution'),
    execution: ExecutionState,
    step: z.string(),
    result: z.string().optional(),
  }),
  taskEvent.extend({ kind: z.literal('approval'), approval: Approval }),
  taskEvent.extend({ kind: z.literal('artifact'), artifact: Artifact }),
])
export type DurableEvent = z.infer<typeof DurableEvent>
export const MuseEvent = z.union([
  DurableEvent,
  base.extend({ kind: z.literal('heartbeat') }),
  taskEvent.extend({ kind: z.literal('delta'), text: z.string() }),
])
export type MuseEvent = z.infer<typeof MuseEvent>
export const SyncCursor = z.object({ conversationId: id, position: count })
export type SyncCursor = z.infer<typeof SyncCursor>
export const SyncResult = z.object({
  events: z.array(DurableEvent),
  cursor: SyncCursor,
  receipts: z.record(DispatchReceipt),
  confirmedAbsent: z.array(id),
})
export type SyncResult = z.infer<typeof SyncResult>
export interface MuseDriver {
  capabilities(): DriverCapabilities
  connect(accountId: string): Promise<void>
  disconnect(accountId: string): Promise<void>
  getIdentity(accountId: string): Promise<{ accountId: string; name: string }>
  dispatch(request: DispatchRequest): Promise<DispatchReceipt>
  subscribe(accountId: string, signal: AbortSignal): AsyncIterable<MuseEvent>
  reconcile(accountId: string, cursor?: SyncCursor): Promise<SyncResult>
  getPendingApprovals(accountId: string): Promise<Approval[]>
}

export const DispatchStrategy = z.enum(['broadcast', 'shard', 'least_busy'])
export type DispatchStrategy = z.infer<typeof DispatchStrategy>
export const PreviewRequest = z.object({
  instruction: z.string().trim().min(1).max(4000),
  tag: z.string().max(32).optional(),
  accountIds: z.array(id).min(1).max(500).optional(),
  driver: DriverKind.optional(),
  strategy: DispatchStrategy.optional(),
  items: z.array(z.string().trim().min(1).max(500)).min(1).max(500).optional(),
  limit: z.number().int().min(1).max(500).optional(),
  attachmentIds: z.array(id).max(6).optional(),
})
export type PreviewRequest = z.infer<typeof PreviewRequest>
export const BatchAssignment = z.object({ accountId: id, instruction: z.string() })
export type BatchAssignment = z.infer<typeof BatchAssignment>
export const BatchPreview = z.object({
  id,
  instruction: z.string(),
  targets: z.array(id),
  assignments: z.array(BatchAssignment).optional(),
  attachments: z.array(UploadedAttachment).optional(),
  strategy: DispatchStrategy.optional(),
  driver: DriverKind.optional(),
  confirmToken: z.string().optional(),
  createdAt: stamp,
  status: z.enum(['preview', 'dispatched']),
  route: z.string(),
})
export type BatchPreview = z.infer<typeof BatchPreview>
export const ConfirmBatch = z.object({
  batchId: id,
  confirmed: z.literal(true),
  confirmToken: z.string().min(1).max(128).optional(),
})
export const Task = z.object({
  id,
  batchId: id,
  accountId: id,
  execution: ExecutionState,
  instruction: z.string(),
  result: z.string(),
  startedAt: stamp.nullable(),
  endedAt: stamp.nullable(),
  version: count,
  remoteTaskId: id.nullable(),
  conversationId: id.nullable(),
})
export type Task = z.infer<typeof Task>
export const TaskResult = Task.extend({ artifacts: z.array(Artifact) })
export type TaskResult = z.infer<typeof TaskResult>
export const Progress = z.object({
  total: count,
  completed: count,
  failed: count,
  waiting: count,
  uncertain: count,
  running: count,
  queued: count,
  percent: z.number(),
})
export type Progress = z.infer<typeof Progress>
export const TaskDigest = z.object({
  taskId: id,
  hash: z.string(),
  model: z.string(),
  summary: z.string(),
})
export type TaskDigest = z.infer<typeof TaskDigest>
export const DailyDigest = z.object({
  date: day,
  accountId: id,
  completed: count,
  failed: count,
  approvals: count,
  seconds: count,
  highlights: z.array(z.string()),
  anomalies: z.array(z.string()),
})
export type DailyDigest = z.infer<typeof DailyDigest>
export const BatchSummary = z.object({
  batchId: id,
  progress: Progress,
  groups: z.array(z.string()),
  summary: z.string(),
  evidence: z.array(id),
  createdAt: stamp,
})
export type BatchSummary = z.infer<typeof BatchSummary>
export const BatchStatus = z.object({
  batch: BatchPreview,
  progress: Progress,
  tasks: z.array(Task),
  report: BatchSummary.nullable(),
})
export type BatchStatus = z.infer<typeof BatchStatus>
export const FollowUpItem = z.object({
  title: z.string(),
  kind: z.enum(['retry_failed', 'reconcile_uncertain', 'deep_dive']),
  summary: z.string(),
  draft: PreviewRequest.optional(),
})
export type FollowUpItem = z.infer<typeof FollowUpItem>
export const FollowUpPlan = z.object({
  batchId: id,
  generatedAt: stamp,
  progress: Progress,
  recommendations: z.array(FollowUpItem),
})
export type FollowUpPlan = z.infer<typeof FollowUpPlan>
export const Settings = z.object({
  timezone: z.string().refine((v) => {
    try {
      new Intl.DateTimeFormat('zh', { timeZone: v })
      return true
    } catch {
      return false
    }
  }),
  enabled: z.boolean(),
  baseUrl: z
    .string()
    .url()
    .refine((v) => {
      const u = new URL(v)
      return (
        !u.username &&
        !u.password &&
        !u.search &&
        !u.hash &&
        (u.protocol === 'https:' ||
          (u.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname)))
      )
    }),
  model: z.string().trim().min(1).max(120),
  hasKey: z.boolean(),
  useProxy: z.boolean().default(true),
})
export type Settings = z.infer<typeof Settings>
export const UpdateSettings = Settings.omit({ hasKey: true }).extend({
  apiKey: z.string().trim().max(4096).optional(),
  useProxy: z.boolean().optional(),
})
export const Decision = z.object({ decision: z.enum(['approved', 'rejected']) })
export const ChatHistoryItem = z.object({
  role: z.enum(['user', 'assistant']),
  content: z.string().min(1).max(2000),
})
export type ChatHistoryItem = z.infer<typeof ChatHistoryItem>
export const ToolTraceEntry = z.object({
  name: z.string(),
  ok: z.boolean(),
  summary: z.string(),
})
export type ToolTraceEntry = z.infer<typeof ToolTraceEntry>
export const PromptTemplate = z.object({
  id,
  slug: z
    .string()
    .trim()
    .regex(/^[a-z0-9][a-z0-9_-]{0,47}$/),
  name: z.string().trim().min(1).max(80),
  description: z.string().trim().max(240).default(''),
  category: z.enum(['system', 'persona', 'workflow', 'community', 'custom']).default('custom'),
  content: z.string().trim().min(1).max(24000),
  variables: z.array(z.string().trim().min(1).max(40)).max(20).default([]),
  sourceUrl: z.string().trim().max(512).optional(),
  pinned: z.boolean().default(false),
  builtin: z.boolean().default(false),
  updatedAt: stamp,
})
export type PromptTemplate = z.infer<typeof PromptTemplate>
export const CreatePromptTemplate = z.object({
  slug: z
    .string()
    .trim()
    .regex(/^[a-z0-9][a-z0-9_-]{0,47}$/)
    .optional(),
  name: z.string().trim().min(1).max(80),
  description: z.string().trim().max(240).optional(),
  category: z.enum(['system', 'persona', 'workflow', 'community', 'custom']).optional(),
  content: z.string().trim().min(1).max(24000),
  sourceUrl: z.string().trim().max(512).optional(),
  pinned: z.boolean().optional(),
})
export type CreatePromptTemplate = z.infer<typeof CreatePromptTemplate>
export const UpdatePromptTemplate = CreatePromptTemplate.partial()
export type UpdatePromptTemplate = z.infer<typeof UpdatePromptTemplate>

export const InjectPromptRequest = z.object({
  templateId: id.optional(),
  slug: z.string().trim().min(1).max(64).optional(),
  variables: z.record(z.string().max(1000)).optional(),
  customInstruction: z.string().trim().max(24000).optional(),
  tag: z.string().max(32).optional(),
  accountIds: z.array(id).min(1).max(500).optional(),
  driver: DriverKind.optional(),
  limit: z.number().int().min(1).max(500).optional(),
  sessionId: z.string().trim().max(128).optional(),
})
export type InjectPromptRequest = z.infer<typeof InjectPromptRequest>

export const AgentSkill = z.object({
  id,
  slug: z
    .string()
    .trim()
    .regex(/^[a-z0-9][a-z0-9_-]{0,47}$/),
  name: z.string().trim().min(1).max(80),
  description: z.string().trim().min(1).max(300),
  triggers: z.array(z.string().trim().min(1).max(40)).max(20).default([]),
  instructions: z.string().trim().min(1).max(16000),
  enabled: z.boolean().default(true),
  builtin: z.boolean().default(false),
  updatedAt: stamp,
})
export type AgentSkill = z.infer<typeof AgentSkill>
export const CreateAgentSkill = z.object({
  slug: z
    .string()
    .trim()
    .regex(/^[a-z0-9][a-z0-9_-]{0,47}$/)
    .optional(),
  name: z.string().trim().min(1).max(80),
  description: z.string().trim().min(1).max(300),
  triggers: z.array(z.string().trim().min(1).max(40)).max(20).optional(),
  instructions: z.string().trim().min(1).max(16000),
  enabled: z.boolean().optional(),
})
export type CreateAgentSkill = z.infer<typeof CreateAgentSkill>
export const UpdateAgentSkill = CreateAgentSkill.partial()
export type UpdateAgentSkill = z.infer<typeof UpdateAgentSkill>

export const AgentNode = z.object({
  id,
  sessionId: id,
  parentId: id.nullable(),
  role: z.enum(['user', 'assistant', 'compact']),
  content: z.string(),
  toolTrace: z.array(ToolTraceEntry).optional(),
  preview: BatchPreview.optional(),
  progress: Progress.optional(),
  batchId: id.optional(),
  loadedSkills: z.array(z.string()).optional(),
  appliedSteering: z.array(z.string()).optional(),
  slashCommand: z.string().optional(),
  label: z.string().max(80).optional(),
  createdAt: stamp,
})
export type AgentNode = z.infer<typeof AgentNode>

export const AgentSession = z.object({
  id,
  title: z.string().trim().min(1).max(100),
  activeNodeId: id.nullable(),
  nodeCount: count,
  branchCount: count,
  updatedAt: stamp,
  createdAt: stamp,
})
export type AgentSession = z.infer<typeof AgentSession>

export const CreateAgentSession = z.object({
  title: z.string().trim().min(1).max(100).optional(),
})
export type CreateAgentSession = z.infer<typeof CreateAgentSession>

export const UpdateAgentSession = z.object({
  title: z.string().trim().min(1).max(100).optional(),
  activeNodeId: id.nullable().optional(),
})
export type UpdateAgentSession = z.infer<typeof UpdateAgentSession>

export const AgentTreeResponse = z.object({
  session: AgentSession,
  nodes: z.array(AgentNode),
  activePath: z.array(AgentNode),
  pendingSteering: z.array(z.string()),
})
export type AgentTreeResponse = z.infer<typeof AgentTreeResponse>

export const SteerRequest = z.object({
  note: z.string().trim().min(1).max(1000),
})
export type SteerRequest = z.infer<typeof SteerRequest>

export const CompactSessionResponse = z.object({
  session: AgentSession,
  compactNode: AgentNode,
  compactedCount: count,
})
export type CompactSessionResponse = z.infer<typeof CompactSessionResponse>

export const ChatRequest = z.object({
  message: z.string().trim().min(1).max(4000),
  batchId: id.optional(),
  history: z.array(ChatHistoryItem).max(20).optional(),
  sessionId: id.optional(),
  parentNodeId: id.nullable().optional(),
  activeSkills: z.array(z.string().trim().min(1).max(64)).max(8).optional(),
  steeringNote: z.string().trim().min(1).max(1000).optional(),
})
export const ChatResponse = z.object({
  message: z.string(),
  preview: BatchPreview.optional(),
  progress: Progress.optional(),
  report: BatchSummary.optional(),
  batchId: id.optional(),
  toolTrace: z.array(ToolTraceEntry).optional(),
  sessionId: id.optional(),
  nodeId: id.optional(),
  parentNodeId: id.nullable().optional(),
  loadedSkills: z.array(z.string()).optional(),
  appliedSteering: z.array(z.string()).optional(),
  slashCommand: z.string().optional(),
})
export type ChatResponse = z.infer<typeof ChatResponse>
const validTimeOfDay = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/)
const allowedApprovalHosts = ['muse.ai', 'meta.ai']
const safeApprovalUrl = z
  .string()
  .url()
  .startsWith('https://')
  .refine((v) => {
    try {
      const host = new URL(v).hostname.toLowerCase()
      return allowedApprovalHosts.some((d) => host === d || host.endsWith('.' + d))
    } catch {
      return false
    }
  }, '审批链接必须指向受信任的 Muse/Meta 域名')

export const ScheduleKind = z.enum(['daily_digest', 'health_check'])
export type ScheduleKind = z.infer<typeof ScheduleKind>
export const Schedule = z.object({
  id,
  name: z.string().trim().min(1).max(80),
  kind: ScheduleKind,
  timeOfDay: validTimeOfDay,
  intervalMinutes: z.number().int().min(1).max(1440),
  enabled: z.boolean(),
  lastRunAt: stamp.nullable(),
  lastSummary: z.string(),
})
export type Schedule = z.infer<typeof Schedule>
export const CreateSchedule = z.object({
  name: z.string().trim().min(1).max(80),
  kind: ScheduleKind,
  timeOfDay: validTimeOfDay.default('23:00'),
  intervalMinutes: z.number().int().min(1).max(1440).default(30),
  enabled: z.boolean().default(true),
})
export type CreateSchedule = z.infer<typeof CreateSchedule>
export const UpdateSchedule = z.object({
  name: z.string().trim().min(1).max(80).optional(),
  timeOfDay: validTimeOfDay.optional(),
  intervalMinutes: z.number().int().min(1).max(1440).optional(),
  enabled: z.boolean().optional(),
})
export type UpdateSchedule = z.infer<typeof UpdateSchedule>
export const ConnectorArtifact = z.object({
  label: z.string().min(1).max(200),
  kind: z.enum(['text', 'file', 'url']),
  value: z.string().max(4000),
})
export type ConnectorArtifact = z.infer<typeof ConnectorArtifact>
export const ConnectorReport = z.object({
  eventId: z.string().trim().min(1).max(128).optional(),
  leaseId: z.string().trim().min(1).max(128).optional(),
  taskId: id,
  status: z.enum(['running', 'waiting_approval', 'completed', 'failed']),
  step: z.string().trim().min(1).max(500),
  result: z.string().max(50000).optional(),
  approval: z
    .object({
      id: z.string().trim().min(1).max(128).optional(),
      action: z.string().trim().min(1).max(300),
      url: safeApprovalUrl,
      status: z.enum(['pending', 'approved', 'rejected']).default('pending'),
    })
    .optional(),
  artifacts: z.array(ConnectorArtifact).max(20).optional(),
})
export type ConnectorReport = z.infer<typeof ConnectorReport>
export const ConnectorTokenResponse = z.object({
  accountId: id,
  token: z.string(),
  pullUrl: z.string(),
  reportUrl: z.string(),
})
export type ConnectorTokenResponse = z.infer<typeof ConnectorTokenResponse>

export const ConnectorWorkerMeta = z.object({
  hostname: z.string().max(255).optional(),
  platform: z.string().max(64).optional(),
  version: z.string().max(64).optional(),
  pid: z.number().int().nonnegative().optional(),
})
export type ConnectorWorkerMeta = z.infer<typeof ConnectorWorkerMeta>

export const ConnectorHeartbeatRequest = z.object({
  taskId: id.optional(),
  leaseId: z.string().trim().min(1).max(128).optional(),
  step: z.string().max(500).optional(),
  delta: z.string().max(200000).optional(),
  worker: ConnectorWorkerMeta.optional(),
})
export type ConnectorHeartbeatRequest = z.infer<typeof ConnectorHeartbeatRequest>

export const ConnectorHeartbeatResponse = z.object({
  ok: z.literal(true),
  accountId: id,
  serverTime: stamp,
  leaseExpiresAt: stamp.optional(),
  cancelRequested: z.boolean(),
  taskId: id.optional(),
})
export type ConnectorHeartbeatResponse = z.infer<typeof ConnectorHeartbeatResponse>

export const ConnectorPullQuery = z.object({
  waitSec: z.preprocess((value) => {
    if (value === undefined || value === null || value === '') return 0
    if (typeof value === 'string') return Number(value)
    return value
  }, z.number().int().min(0).max(25)),
})
export type ConnectorPullQuery = z.infer<typeof ConnectorPullQuery>

export const ConnectorQueueInfo = z.object({
  available: count,
  leased: count,
  acknowledged: count,
  completed: count,
  failed: count,
})
export type ConnectorQueueInfo = z.infer<typeof ConnectorQueueInfo>

export const ConnectorActiveLease = z.object({
  taskId: id,
  leaseId: z.string(),
  leaseExpiresAt: stamp,
  attempts: count,
  cancelRequested: z.boolean(),
  instruction: z.string(),
  updatedAt: stamp,
})
export type ConnectorActiveLease = z.infer<typeof ConnectorActiveLease>

export const ConnectorAccountInfo = z.object({
  accountId: id,
  hasToken: z.boolean(),
  worker: ConnectorWorkerMeta.extend({ lastSeenAt: stamp, online: z.boolean() }).optional(),
  queue: ConnectorQueueInfo,
  activeLease: ConnectorActiveLease.optional(),
})
export type ConnectorAccountInfo = z.infer<typeof ConnectorAccountInfo>

export const ConnectorBatchTokensRequest = z.object({
  accountIds: z.array(id).max(500).optional(),
  rotateExisting: z.boolean().optional(),
})
export type ConnectorBatchTokensRequest = z.infer<typeof ConnectorBatchTokensRequest>

export const ConnectorBatchTokensResponse = z.object({
  issued: z.array(z.object({ accountId: id, name: z.string(), token: z.string() })),
  skipped: z.array(id),
})
export type ConnectorBatchTokensResponse = z.infer<typeof ConnectorBatchTokensResponse>

export const ProxyMode = z.enum(['direct', 'clash', 'static'])
export type ProxyMode = z.infer<typeof ProxyMode>
export const AccountProxyMode = z.enum(['inherit', 'direct', 'clash', 'static'])
export type AccountProxyMode = z.infer<typeof AccountProxyMode>

export const ProxySettings = z.object({
  mode: ProxyMode,
  clashProxyUrl: z.string(),
  clashApiUrl: z.string(),
  clashGroup: z.string(),
  clashNode: z.string(),
  hasClashSecret: z.boolean(),
  hasClashSubscription: z.boolean(),
  clashSubscriptionPreview: z.string(),
  staticProxyDisplay: z.string(),
  hasStaticProxy: z.boolean(),
})
export type ProxySettings = z.infer<typeof ProxySettings>

export const UpdateProxySettings = z.object({
  mode: ProxyMode,
  clashProxyUrl: z.string().trim().max(512).optional(),
  clashSubscriptionUrl: z.string().trim().max(2048).optional(),
  clashApiUrl: z.string().trim().max(512).optional(),
  clashSecret: z.string().trim().max(512).optional(),
  clashGroup: z.string().trim().max(128).optional(),
  clashNode: z.string().trim().max(128).optional(),
  staticProxyUrl: z.string().trim().max(1024).optional(),
  staticProxyUsername: z.string().trim().max(256).optional(),
  staticProxyPassword: z.string().trim().max(512).optional(),
  clearStaticProxy: z.boolean().optional(),
  clearClashSecret: z.boolean().optional(),
  clearClashSubscription: z.boolean().optional(),
})
export type UpdateProxySettings = z.infer<typeof UpdateProxySettings>

export const AccountProxyUpdate = z.object({
  mode: AccountProxyMode,
  proxyUrl: z.string().trim().max(1024).optional(),
  username: z.string().trim().max(256).optional(),
  password: z.string().trim().max(512).optional(),
})
export type AccountProxyUpdate = z.infer<typeof AccountProxyUpdate>

export const ProxyTestRequest = z.object({
  mode: ProxyMode.optional(),
  proxyUrl: z.string().trim().max(1024).optional(),
  username: z.string().trim().max(256).optional(),
  password: z.string().trim().max(512).optional(),
  accountId: id.optional(),
})
export type ProxyTestRequest = z.infer<typeof ProxyTestRequest>

export const ProxyTestResult = z.object({
  ok: z.boolean(),
  mode: ProxyMode,
  proxyDisplay: z.string(),
  latencyMs: z.number().int().nonnegative(),
  museReachable: z.boolean(),
  exitIp: z.string().optional(),
  error: z.string().optional(),
})
export type ProxyTestResult = z.infer<typeof ProxyTestResult>

export const ClashSubscriptionParseRequest = z.object({
  subscriptionUrl: z.string().trim().url().max(2048).optional(),
})
export type ClashSubscriptionParseRequest = z.infer<typeof ClashSubscriptionParseRequest>

export const ClashNodeInfo = z.object({
  name: z.string(),
  type: z.string(),
  server: z.string().optional(),
  port: z.number().int().optional(),
})
export type ClashNodeInfo = z.infer<typeof ClashNodeInfo>

export const ClashSubscriptionParseResult = z.object({
  ok: z.boolean(),
  total: z.number().int().nonnegative(),
  nodes: z.array(ClashNodeInfo),
  groups: z.array(z.string()),
  clashApiReachable: z.boolean(),
  hint: z.string(),
})
export type ClashSubscriptionParseResult = z.infer<typeof ClashSubscriptionParseResult>

export const ImportMuseCookie = z.object({
  cookie: z.string().trim().min(1).max(32768),
  proxy: AccountProxyUpdate.optional(),
  autoRefresh: z.boolean().optional(),
})
export type ImportMuseCookie = z.infer<typeof ImportMuseCookie>

export const BrowserChoice = z.enum(['auto', 'chrome', 'edge', 'chromium', 'brave'])
export type BrowserChoice = z.infer<typeof BrowserChoice>

export const StartBrowserLogin = z.object({
  browser: BrowserChoice.default('auto'),
})
export type StartBrowserLogin = z.infer<typeof StartBrowserLogin>

export const ProtocolAccountInfo = z.object({
  accountId: id,
  hasCookie: z.boolean(),
  cookieSource: z.enum(['none', 'manual', 'browser']),
  hasProfile: z.boolean(),
  autoRefresh: z.boolean(),
  nodeId: z.string(),
  vmId: z.string().nullable(),
  remoteIdentity: z.string().nullable(),
  capturedAt: stamp.nullable(),
  verifiedAt: stamp.nullable(),
  cookieExpiresAt: stamp.nullable(),
  proxyMode: AccountProxyMode,
  proxyDisplay: z.string(),
  effectiveProxyMode: ProxyMode,
  effectiveProxyDisplay: z.string(),
  loginStatus: z.enum(['idle', 'launching', 'waiting_login', 'verifying', 'succeeded', 'failed']),
  loginMessage: z.string(),
  browserLoginAvailable: z.boolean().optional(),
  browserLoginReason: z.enum(['ok', 'headless', 'no_browser', 'custom_browser_invalid']).nullable().optional(),
  availableBrowsers: z.array(z.enum(['chrome', 'edge', 'chromium', 'brave', 'custom'])).optional(),
})
export type ProtocolAccountInfo = z.infer<typeof ProtocolAccountInfo>

export const SystemCapabilities = z.object({
  platform: z.enum(['win32', 'darwin', 'linux', 'other']),
  arch: z.string(),
  nodeVersion: z.string(),
  vault: z.object({
    backend: z.enum(['dpapi', 'macos-keychain', 'secret-service', 'env', 'passphrase', 'keyfile', 'memory']),
    label: z.string(),
    securityLevel: z.enum(['user-bound', 'os-keychain', 'passphrase', 'env', 'file-0600', 'memory']),
    available: z.boolean(),
    detail: z.string().optional(),
  }),
  browser: z.object({
    guiAvailable: z.boolean(),
    installed: z.boolean(),
    interactiveLogin: z.boolean(),
    headlessRefresh: z.boolean(),
    reason: z.enum(['ok', 'headless', 'no_browser', 'custom_browser_invalid']),
    candidates: z.array(
      z.object({
        kind: z.enum(['chrome', 'edge', 'chromium', 'brave', 'custom']),
        label: z.string(),
      }),
    ),
  }),
  python: z.object({
    available: z.boolean(),
    source: z.enum(['env', 'venv', 'system', 'missing']),
  }),
  startup: z.object({
    backend: z.enum(['windows-startup', 'macos-launchd', 'linux-systemd-user', 'unsupported']),
    supported: z.boolean(),
  }),
})
export type SystemCapabilities = z.infer<typeof SystemCapabilities>

export const ProtocolSession = z.object({
  sessionId: z.string(),
  title: z.string(),
  isPrimary: z.boolean(),
  updatedAtMs: z.number(),
})
export type ProtocolSession = z.infer<typeof ProtocolSession>

export const ProtocolMediaFile = z.object({
  name: z.string(),
  path: z.string(),
  kind: z.enum(['image', 'video', 'audio', 'html', 'markdown', 'file']).default('file'),
  mime: z.string().nullable().optional(),
  byteLen: z.number().int().nonnegative().nullable().optional(),
})
export type ProtocolMediaFile = z.infer<typeof ProtocolMediaFile>

export const ProtocolCard = z.object({
  id: z.string().nullable().optional(),
  kind: z.string(),
  title: z.string(),
  subtitle: z.string().nullable().optional(),
  url: z.string().nullable().optional(),
  status: z.string().nullable().optional(),
})
export type ProtocolCard = z.infer<typeof ProtocolCard>

export const ProtocolChatMessage = z.object({
  seq: z.number().int(),
  eventName: z.string(),
  role: z.string(),
  messageId: z.string().nullable(),
  replyToMessageId: z.string().nullable(),
  status: z.string().nullable(),
  text: z.string(),
  isCommentary: z.boolean(),
  isProactivePush: z.boolean(),
  isFinalReply: z.boolean(),
  files: z.array(ProtocolMediaFile),
  html: z.string().nullable().optional(),
  card: ProtocolCard.nullable().optional(),
})
export type ProtocolChatMessage = z.infer<typeof ProtocolChatMessage>

export const ProtocolChatEvent = ProtocolChatMessage
export type ProtocolChatEvent = ProtocolChatMessage

export const ProtocolChatHistory = z.object({
  sessionId: z.string(),
  events: z.array(ProtocolChatMessage),
  maxSeq: z.number().int(),
  cached: z.boolean().optional(),
  stale: z.boolean().optional(),
  syncedAt: z.string().nullable().optional(),
  hasMore: z.boolean().optional(),
  oldestSeq: z.number().int().nullable().optional(),
})
export type ProtocolChatHistory = z.infer<typeof ProtocolChatHistory>

export const ProtocolChatBootstrap = ProtocolChatHistory.required().extend({
  sessions: z.array(ProtocolSession),
  activeSessionId: z.string().nullable(),
})
export type ProtocolChatBootstrap = z.infer<typeof ProtocolChatBootstrap>

export const ProtocolBrowserTask = z.object({
  browserTaskId: z.string(),
  domain: z.string(),
  url: z.string(),
  pageTitle: z.string(),
  previewSha256: z.string(),
  stepCount: z.number().int().nonnegative(),
  displayStatus: z.string(),
})
export type ProtocolBrowserTask = z.infer<typeof ProtocolBrowserTask>

export const ProtocolSendChat = z
  .object({
    text: z.string().trim().max(8000).default(''),
    sessionId: z.string().trim().max(128).optional(),
    attachmentIds: z.array(id).max(6).optional(),
  })
  .refine((v) => v.text.length > 0 || (v.attachmentIds?.length ?? 0) > 0, {
    message: '请输入消息内容或至少添加一个附件',
  })
export type ProtocolSendChat = z.infer<typeof ProtocolSendChat>

export const ProtocolCancelChat = z.object({
  sessionId: z.string().trim().max(128).optional(),
})
export type ProtocolCancelChat = z.infer<typeof ProtocolCancelChat>

export const ProtocolConnectorSummary = z.object({
  id: z.string().min(1),
  name: z.string(),
  state: z.string(),
  needsReauth: z.boolean().default(false),
  supportsMultipleAccounts: z.boolean().default(false),
  isCustom: z.boolean().default(false),
  description: z.string().default(''),
  category: z.string().optional(),
  iconUrl: z.string().optional(),
  managementKind: z.string().optional(),
  connectedAccountCount: z.number().int().nonnegative().optional(),
})
export type ProtocolConnectorSummary = z.infer<typeof ProtocolConnectorSummary>

export const ProtocolConnectorListResponse = z.object({
  connectors: z.array(ProtocolConnectorSummary),
  cached: z.boolean().optional(),
  stale: z.boolean().optional(),
  syncedAt: z.string().nullable().optional(),
})
export type ProtocolConnectorListResponse = z.infer<typeof ProtocolConnectorListResponse>

export const ProtocolConnectorAccount = z.object({
  accountId: z.string(),
  label: z.string(),
  email: z.string().optional(),
  state: z.string().optional(),
  needsReauth: z.boolean().optional(),
})
export type ProtocolConnectorAccount = z.infer<typeof ProtocolConnectorAccount>

export const ProtocolConnectorWebhook = z.object({
  id: z.string(),
  sourceId: z.string().optional(),
  name: z.string().optional(),
  status: z.string().optional(),
  bindingId: z.string().optional(),
})
export type ProtocolConnectorWebhook = z.infer<typeof ProtocolConnectorWebhook>

export const ProtocolConnectorDetail = ProtocolConnectorSummary.extend({
  accounts: z.array(ProtocolConnectorAccount).default([]),
  webhooks: z.array(ProtocolConnectorWebhook).default([]),
  permissions: z.unknown().optional(),
  connectInfo: z.unknown().optional(),
})
export type ProtocolConnectorDetail = z.infer<typeof ProtocolConnectorDetail>

export const ProtocolConnectorConnectRequest = z.object({
  capabilities: z.string().trim().max(500).optional(),
  apiKey: z.string().trim().max(4096).optional(),
  multiAccount: z.boolean().optional(),
  sessionId: z.string().trim().max(128).optional(),
  body: z.record(z.unknown()).optional(),
})
export type ProtocolConnectorConnectRequest = z.infer<typeof ProtocolConnectorConnectRequest>

export const ProtocolConnectorReconnectRequest = z.object({
  connectorAccountId: z.string().trim().max(256).optional(),
  sessionId: z.string().trim().max(128).optional(),
})
export type ProtocolConnectorReconnectRequest = z.infer<typeof ProtocolConnectorReconnectRequest>

export const ProtocolConnectorDisconnectRequest = z.object({
  connectorAccountId: z.string().trim().max(256).optional(),
})
export type ProtocolConnectorDisconnectRequest = z.infer<typeof ProtocolConnectorDisconnectRequest>

export const ProtocolConnectorActionResponse = z.object({
  ok: z.boolean(),
  connectorId: z.string(),
  url: z.string().nullable().optional(),
  status: z.string().nullable().optional(),
  raw: z.unknown().optional(),
})
export type ProtocolConnectorActionResponse = z.infer<typeof ProtocolConnectorActionResponse>

export const ProtocolCustomConnectorRegisterRequest = z.object({
  name: z.string().trim().min(1).max(120),
  url: z.string().trim().max(1000).optional(),
  description: z.string().trim().max(500).optional(),
  authType: z.enum(['oauth', 'api_key', 'none']).optional(),
  apiKey: z.string().trim().max(4096).optional(),
  oauthClientId: z.string().trim().max(512).optional(),
  oauthClientSecret: z.string().trim().max(4096).optional(),
  authorizationUrl: z.string().trim().max(1000).optional(),
  tokenUrl: z.string().trim().max(1000).optional(),
  scopes: z.array(z.string().trim().min(1).max(120)).max(50).optional(),
  headers: z.record(z.string().max(1000)).optional(),
  payload: z.record(z.unknown()).optional(),
})
export type ProtocolCustomConnectorRegisterRequest = z.infer<
  typeof ProtocolCustomConnectorRegisterRequest
>

export const LlmTestRequest = z.object({
  baseUrl: z.string().url().optional(),
  model: z.string().trim().min(1).max(120).optional(),
  apiKey: z.string().trim().max(4096).optional(),
  useProxy: z.boolean().optional(),
})
export type LlmTestRequest = z.infer<typeof LlmTestRequest>

export const LlmTestResult = z.object({
  ok: z.boolean(),
  latencyMs: z.number().int().nonnegative(),
  model: z.string(),
  reply: z.string().optional(),
  viaProxy: z.string(),
  error: z.string().optional(),
})
export type LlmTestResult = z.infer<typeof LlmTestResult>

export const LlmModelsRequest = z.object({
  baseUrl: z.string().url().optional(),
  apiKey: z.string().trim().max(4096).optional(),
  useProxy: z.boolean().optional(),
})
export type LlmModelsRequest = z.infer<typeof LlmModelsRequest>

export const LlmModelsResult = z.object({
  ok: z.boolean(),
  models: z.array(z.string()),
  error: z.string().optional(),
})
export type LlmModelsResult = z.infer<typeof LlmModelsResult>

export const PlanBatchRequest = z.object({
  goal: z.string().trim().min(1).max(4000),
  maxShards: z.number().int().min(1).max(50).optional(),
})
export type PlanBatchRequest = z.infer<typeof PlanBatchRequest>

export const PlanBatchResult = z.object({
  strategy: DispatchStrategy,
  instruction: z.string(),
  items: z.array(z.string()),
  reasoning: z.string(),
  usedLlm: z.boolean(),
})
export type PlanBatchResult = z.infer<typeof PlanBatchResult>

export const DispatchApiStatus = z.object({
  enabled: z.boolean(),
  createdAt: stamp.nullable(),
  endpoint: z.string(),
  previewEndpoint: z.string(),
  dispatchEndpoint: z.string(),
  statusEndpointTemplate: z.string(),
})
export type DispatchApiStatus = z.infer<typeof DispatchApiStatus>

export const DispatchApiTokenResponse = z.object({
  token: z.string(),
  createdAt: stamp,
  endpoint: z.string(),
})
export type DispatchApiTokenResponse = z.infer<typeof DispatchApiTokenResponse>

export const DispatchSubmitRequest = PreviewRequest.extend({
  dryRun: z.boolean().default(false),
})
export type DispatchSubmitRequest = z.infer<typeof DispatchSubmitRequest>

export const DispatchSubmitResponse = z.object({
  dryRun: z.boolean(),
  batch: BatchPreview,
  statusUrl: z.string(),
})
export type DispatchSubmitResponse = z.infer<typeof DispatchSubmitResponse>
/* ---------------------------------------------------------------------------- *
 * Phase H — Multi-Muse Squad Group Chat ("拉群干活") & Native Muse Network peers
 * ---------------------------------------------------------------------------- */

export const GroupMode = z.enum(['broadcast', 'relay'])
export type GroupMode = z.infer<typeof GroupMode>

export const GroupMemberStatus = z.enum(['idle', 'thinking', 'done', 'error'])
export type GroupMemberStatus = z.infer<typeof GroupMemberStatus>

export const GroupMember = z.object({
  accountId: id,
  accountName: z.string(),
  driver: DriverKind,
  role: z.string(),
  orderIndex: z.number().int().nonnegative(),
  remoteSessionId: z.string().nullable().optional(),
  museId: z.string().nullable().optional(),
  status: GroupMemberStatus.optional(),
})
export type GroupMember = z.infer<typeof GroupMember>

export const GroupRunProgress = z.object({
  runId: id,
  mode: GroupMode,
  rounds: z.number().int().min(1).max(3),
  currentRound: z.number().int().min(1).max(3),
  targetAccountIds: z.array(id),
  completed: count,
  failed: count,
  totalTurns: count,
  startedAt: stamp,
})
export type GroupRunProgress = z.infer<typeof GroupRunProgress>

export const MuseGroup = z.object({
  id,
  name: z.string(),
  description: z.string(),
  rules: z.string().default(''),
  pinned: z.boolean().default(false),
  archivedAt: stamp.nullable().default(null),
  historyLimit: z.number().int().min(0).max(30).default(8),
  runProgress: GroupRunProgress.nullable().optional(),
  driver: DriverKind,
  mode: GroupMode,
  maxRounds: z.number().int().min(1).max(3),
  activeRunId: z.string().nullable(),
  members: z.array(GroupMember),
  messageCount: count,
  lastMessageAt: stamp.nullable(),
  createdAt: stamp,
  updatedAt: stamp,
})
export type MuseGroup = z.infer<typeof MuseGroup>

export const GroupMessage = z.object({
  id,
  groupId: id,
  seq: z.number().int().nonnegative(),
  senderType: z.enum(['user', 'muse', 'system']),
  senderAccountId: z.string().nullable(),
  senderName: z.string(),
  senderRole: z.string().nullable(),
  content: z.string(),
  mentions: z.array(z.string()),
  round: z.number().int().nonnegative(),
  runId: z.string().nullable(),
  retryOf: z.string().nullable().optional(),
  attachments: z.array(UploadedAttachment).optional(),
  status: z.enum(['completed', 'pending', 'failed']),
  latencyMs: z.number().nullable().optional(),
  createdAt: stamp,
})
export type GroupMessage = z.infer<typeof GroupMessage>

export const GroupMemberInput = z.object({
  accountId: id,
  role: z.string().trim().max(40).optional(),
})
export type GroupMemberInput = z.infer<typeof GroupMemberInput>

export const CreateMuseGroupRequest = z.object({
  rules: z.string().trim().max(2000).optional(),
  historyLimit: z.number().int().min(0).max(30).optional(),
  name: z.string().trim().min(1).max(60),
  description: z.string().trim().max(240).optional(),
  mode: GroupMode.optional(),
  maxRounds: z.number().int().min(1).max(3).optional(),
  members: z.array(GroupMemberInput).min(2).max(12),
})
export type CreateMuseGroupRequest = z.infer<typeof CreateMuseGroupRequest>

export const UpdateMuseGroupRequest = z.object({
  rules: z.string().trim().max(2000).optional(),
  pinned: z.boolean().optional(),
  archived: z.boolean().optional(),
  historyLimit: z.number().int().min(0).max(30).optional(),
  name: z.string().trim().min(1).max(60).optional(),
  description: z.string().trim().max(240).optional(),
  mode: GroupMode.optional(),
  maxRounds: z.number().int().min(1).max(3).optional(),
  members: z.array(GroupMemberInput).min(2).max(12).optional(),
})
export type UpdateMuseGroupRequest = z.infer<typeof UpdateMuseGroupRequest>

export const CloneMuseGroupRequest = z.object({
  name: z.string().trim().min(1).max(60).optional(),
})
export type CloneMuseGroupRequest = z.infer<typeof CloneMuseGroupRequest>

export const ResetGroupSessionsRequest = z.object({
  scope: z.enum(['all', 'member']).default('all'),
  accountId: id.optional(),
})
export type ResetGroupSessionsRequest = z.infer<typeof ResetGroupSessionsRequest>

export const GroupPeerEdgeStatus = z.enum([
  'connected',
  'disconnected',
  'pending',
  'offline',
  'unsupported',
  'error',
])
export type GroupPeerEdgeStatus = z.infer<typeof GroupPeerEdgeStatus>

export const GroupPeerMemberStatus = z.object({
  accountId: id,
  accountName: z.string(),
  connection: ConnectionState,
  museId: z.string().nullable(),
  supported: z.boolean(),
  availability: z.string(),
  peerCount: count,
  pendingCount: count,
  error: z.string().nullable().optional(),
})
export type GroupPeerMemberStatus = z.infer<typeof GroupPeerMemberStatus>

export const GroupPeerEdge = z.object({
  accountAId: id,
  accountAName: z.string(),
  museAId: z.string().nullable(),
  accountBId: id,
  accountBName: z.string(),
  museBId: z.string().nullable(),
  status: GroupPeerEdgeStatus,
  detail: z.string().optional(),
})
export type GroupPeerEdge = z.infer<typeof GroupPeerEdge>

export const GroupPeersMatrix = z.object({
  groupId: id,
  driver: DriverKind,
  members: z.array(GroupPeerMemberStatus),
  edges: z.array(GroupPeerEdge),
  connectedPairs: count,
  totalPairs: count,
  syncedAt: stamp,
})
export type GroupPeersMatrix = z.infer<typeof GroupPeersMatrix>

export const SendGroupMessageRequest = z
  .object({
    content: z.string().trim().max(8000).default(''),
    mentions: z.array(z.string().trim().min(1).max(128)).max(12).optional(),
    mode: z.enum(['auto', 'broadcast', 'relay']).optional(),
    rounds: z.number().int().min(1).max(3).optional(),
    attachmentIds: z.array(id).max(6).optional(),
  })
  .refine((v) => v.content.length > 0 || (v.attachmentIds?.length ?? 0) > 0, {
    message: '请输入群聊消息内容或至少添加一个附件',
  })
export type SendGroupMessageRequest = z.infer<typeof SendGroupMessageRequest>

/* Native Muse Network (Trusted Network `peers.*`) */

export const PeerNetworkStatus = z.object({
  accountId: id,
  museId: z.string().nullable(),
  supported: z.boolean(),
  availability: z.string(),
  features: z.array(z.string()),
  peerCount: count,
  inboxCount: count,
  requestCount: count,
  syncedAt: stamp.nullable().optional(),
})
export type PeerNetworkStatus = z.infer<typeof PeerNetworkStatus>

export const PeerSummary = z.object({
  museId: z.string().min(1),
  displayName: z.string(),
  connectionId: z.string().optional(),
  state: z.string().optional(),
  updatedAt: z.string().optional(),
  raw: z.unknown().optional(),
})
export type PeerSummary = z.infer<typeof PeerSummary>

export const PeerInvite = z.object({
  inviteId: z.string().min(1),
  link: z.string().nullable().optional(),
  status: z.string().optional(),
  targetName: z.string().optional(),
  createdAt: z.string().optional(),
  expiresAt: z.string().optional(),
  raw: z.unknown().optional(),
})
export type PeerInvite = z.infer<typeof PeerInvite>

export const PeerInboxItem = z.object({
  deliveryId: z.string().min(1),
  fromMuseId: z.string().optional(),
  fromName: z.string().optional(),
  inviteId: z.string().optional(),
  message: z.string().optional(),
  createdAt: z.string().optional(),
  raw: z.unknown().optional(),
})
export type PeerInboxItem = z.infer<typeof PeerInboxItem>

export const PeerRequestItem = z.object({
  relationshipGenerationId: z.string().min(1),
  peerMuseId: z.string().optional(),
  peerName: z.string().optional(),
  status: z.string().optional(),
  sasCode: z.string().nullable().optional(),
  createdAt: z.string().optional(),
  raw: z.unknown().optional(),
})
export type PeerRequestItem = z.infer<typeof PeerRequestItem>

export const PeerActivityItem = z.object({
  activityId: z.string().min(1),
  peerMuseId: z.string().optional(),
  peerName: z.string().optional(),
  summary: z.string().optional(),
  kind: z.string().optional(),
  createdAt: z.string().optional(),
  raw: z.unknown().optional(),
})
export type PeerActivityItem = z.infer<typeof PeerActivityItem>

export const PeerAccountOverview = z.object({
  status: PeerNetworkStatus,
  peers: z.array(PeerSummary),
  invites: z.array(PeerInvite),
  inbox: z.array(PeerInboxItem),
  requests: z.array(PeerRequestItem),
  activity: z.array(PeerActivityItem),
})
export type PeerAccountOverview = z.infer<typeof PeerAccountOverview>

export const PeerCreateInviteRequest = z.object({
  note: z.string().trim().max(500).optional(),
})
export type PeerCreateInviteRequest = z.infer<typeof PeerCreateInviteRequest>

export const PeerAcceptInviteRequest = z.object({
  inviteLink: z.string().trim().max(2048).optional(),
  inviteId: z.string().trim().max(256).optional(),
  token: z.string().trim().max(2048).optional(),
})
export type PeerAcceptInviteRequest = z.infer<typeof PeerAcceptInviteRequest>

export const PeerDisconnectRequest = z.object({
  museId: z.string().trim().max(256).optional(),
  connectionId: z.string().trim().max(256).optional(),
  relationshipGenerationId: z.string().trim().max(256).optional(),
  relationshipRevision: z.union([z.string(), z.number()]).optional(),
  relationshipStartedAtMs: z.number().optional(),
  requestExpiresAtMs: z.number().optional(),
})
export type PeerDisconnectRequest = z.infer<typeof PeerDisconnectRequest>

export const PeerAutoMeshRequest = z.object({
  accountIds: z.array(id).min(2).max(20),
})
export type PeerAutoMeshRequest = z.infer<typeof PeerAutoMeshRequest>

export const PeerAutoMeshPairStatus = z.enum([
  'already_connected',
  'connected',
  'pending_confirmation',
  'pending_accept',
  'failed',
])
export type PeerAutoMeshPairStatus = z.infer<typeof PeerAutoMeshPairStatus>

export const PeerAutoMeshPairResult = z.object({
  accountAId: id,
  accountAName: z.string(),
  museAId: z.string().nullable(),
  accountBId: id,
  accountBName: z.string(),
  museBId: z.string().nullable(),
  status: PeerAutoMeshPairStatus,
  inviteId: z.string().nullable().optional(),
  inviteLink: z.string().nullable().optional(),
  inviteToken: z.string().nullable().optional(),
  sasCode: z.string().nullable().optional(),
  message: z.string(),
})
export type PeerAutoMeshPairResult = z.infer<typeof PeerAutoMeshPairResult>

export const PeerAutoMeshResponse = z.object({
  ok: z.boolean(),
  totalPairs: z.number().int().nonnegative(),
  connected: z.number().int().nonnegative(),
  pending: z.number().int().nonnegative(),
  failed: z.number().int().nonnegative(),
  pairs: z.array(PeerAutoMeshPairResult),
  generatedAt: stamp,
})
export type PeerAutoMeshResponse = z.infer<typeof PeerAutoMeshResponse>

export const SSEEvent = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('protocol_chat'),
    accountId: z.string(),
    sessionId: z.string(),
    maxSeq: z.number().int(),
    updatedAt: stamp,
  }),
  z.object({
    type: z.literal('group_update'),
    groupId: id,
    kind: z.enum(['message', 'status', 'deleted']),
    updatedAt: stamp,
  }),
  z.object({ type: z.literal('snapshot'), accounts: z.array(Account) }),
  z.object({ type: z.literal('stream'), accountId: id, taskId: id, text: z.string() }),
  z.object({ type: z.literal('heartbeat'), at: stamp }),
  z.object({
    type: z.literal('refresh'),
    resource: z.enum(['batches', 'daily', 'settings', 'approvals', 'schedules', 'prompts', 'skills']),
  }),
])
export type SSEEvent = z.infer<typeof SSEEvent>
export const Activity = z.object({ date: day, items: z.array(DailyDigest) })
export type Activity = z.infer<typeof Activity>
export const Responses = {
  accounts: z.array(Account),
  batches: z.array(BatchPreview),
  approvals: z.array(Approval),
  timeline: z.array(DurableEvent),
  settings: Settings,
  batch: BatchStatus,
  task: TaskResult,
  activity: Activity,
  chat: ChatResponse,
}
