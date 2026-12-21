import type {
  ConnectorAccountInfo,
  ConnectorBatchTokensRequest,
  ConnectorBatchTokensResponse,
} from '@muse/shared'
import { api } from './common'

export { api }

/** Connector management helpers (same-origin local control-plane endpoints). */

export function connectorInfo(accountId: string) {
  return api<ConnectorAccountInfo>(`accounts/${encodeURIComponent(accountId)}/connector/info`)
}

export function revokeConnectorToken(accountId: string) {
  return api<{ ok: true; accountId: string }>(
    `accounts/${encodeURIComponent(accountId)}/connector-token`,
    undefined,
    'DELETE',
  )
}

export function cancelConnectorTask(accountId: string, taskId?: string) {
  return api<{ ok: true; accountId: string; taskId: string; cancelRequested: true }>(
    `accounts/${encodeURIComponent(accountId)}/connector/cancel`,
    taskId ? { taskId } : {},
  )
}

export function batchConnectorTokens(input: ConnectorBatchTokensRequest = {}) {
  return api<ConnectorBatchTokensResponse>('connector/batch-tokens', input)
}
