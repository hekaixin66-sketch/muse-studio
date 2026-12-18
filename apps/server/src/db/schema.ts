export const schema = `
CREATE TABLE IF NOT EXISTS accounts(
 accountId TEXT PRIMARY KEY, name TEXT NOT NULL, tags TEXT NOT NULL, driver TEXT NOT NULL, metadata TEXT DEFAULT '{}'
);
CREATE TABLE IF NOT EXISTS account_state(
 accountId TEXT PRIMARY KEY REFERENCES accounts, connection TEXT NOT NULL, execution TEXT NOT NULL,
 freshness TEXT NOT NULL, taskId TEXT REFERENCES tasks, step TEXT NOT NULL, observedAt TEXT, syncedAt TEXT, startedAt TEXT
);
CREATE TABLE IF NOT EXISTS batches(
 id TEXT PRIMARY KEY, instruction TEXT NOT NULL, targets TEXT NOT NULL, route TEXT NOT NULL,
 createdAt TEXT NOT NULL, status TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS tasks(
 id TEXT PRIMARY KEY, batchId TEXT NOT NULL REFERENCES batches, accountId TEXT NOT NULL REFERENCES accounts,
 execution TEXT NOT NULL, instruction TEXT NOT NULL, result TEXT NOT NULL DEFAULT '', startedAt TEXT, endedAt TEXT,
 version INTEGER NOT NULL DEFAULT 0, remoteTaskId TEXT, conversationId TEXT, UNIQUE(batchId,accountId)
);
CREATE UNIQUE INDEX IF NOT EXISTS active_task ON tasks(accountId) WHERE execution NOT IN ('completed','failed','idle');
CREATE INDEX IF NOT EXISTS task_end ON tasks(endedAt);
CREATE TABLE IF NOT EXISTS dispatch_attempts(
 idempotencyKey TEXT PRIMARY KEY, taskId TEXT NOT NULL UNIQUE REFERENCES tasks, createdAt TEXT NOT NULL,
 status TEXT NOT NULL, receipt TEXT, attempts INTEGER NOT NULL DEFAULT 1
);
CREATE TABLE IF NOT EXISTS events(
 id TEXT PRIMARY KEY, accountId TEXT NOT NULL REFERENCES accounts, taskId TEXT REFERENCES tasks, at TEXT NOT NULL, kind TEXT NOT NULL, payload TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS account_time ON events(accountId,at);
CREATE INDEX IF NOT EXISTS event_time ON events(at);
CREATE TABLE IF NOT EXISTS sync_cursors(
 accountId TEXT REFERENCES accounts, conversationId TEXT, position INTEGER NOT NULL, PRIMARY KEY(accountId,conversationId)
);
CREATE TABLE IF NOT EXISTS approvals(
 id TEXT PRIMARY KEY, accountId TEXT NOT NULL REFERENCES accounts, taskId TEXT NOT NULL REFERENCES tasks,
 action TEXT NOT NULL, url TEXT NOT NULL, status TEXT NOT NULL, createdAt TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS artifacts(
 id TEXT PRIMARY KEY, taskId TEXT NOT NULL REFERENCES tasks, name TEXT NOT NULL, path TEXT NOT NULL, checksum TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS task_digests(
 taskId TEXT REFERENCES tasks, hash TEXT, model TEXT, summary TEXT NOT NULL, PRIMARY KEY(taskId,hash,model)
);
CREATE TABLE IF NOT EXISTS daily_digests(
 date TEXT, accountId TEXT REFERENCES accounts, timezone TEXT, payload TEXT NOT NULL, PRIMARY KEY(date,accountId,timezone)
);
CREATE TABLE IF NOT EXISTS batch_summaries(
 batchId TEXT PRIMARY KEY REFERENCES batches, createdAt TEXT NOT NULL, payload TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS batch_assignments(
 batchId TEXT NOT NULL REFERENCES batches, accountId TEXT NOT NULL REFERENCES accounts,
 instruction TEXT NOT NULL, PRIMARY KEY(batchId,accountId)
);
CREATE TABLE IF NOT EXISTS batch_confirmations(
 batchId TEXT PRIMARY KEY REFERENCES batches, token TEXT NOT NULL, strategy TEXT NOT NULL,
 driver TEXT NOT NULL, expiresAt TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS schedules(
 id TEXT PRIMARY KEY, name TEXT NOT NULL, kind TEXT NOT NULL, timeOfDay TEXT NOT NULL,
 intervalMinutes INTEGER NOT NULL DEFAULT 30, enabled INTEGER NOT NULL DEFAULT 1,
 lastRunAt TEXT, lastSummary TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS connector_outbox(
 taskId TEXT PRIMARY KEY REFERENCES tasks, accountId TEXT NOT NULL REFERENCES accounts,
 idempotencyKey TEXT NOT NULL UNIQUE, instruction TEXT NOT NULL, state TEXT NOT NULL,
 leaseId TEXT, leaseExpiresAt TEXT, attempts INTEGER NOT NULL DEFAULT 0,
 createdAt TEXT NOT NULL, updatedAt TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS connector_outbox_acct ON connector_outbox(accountId,state);
CREATE TABLE IF NOT EXISTS connector_events(
 seq INTEGER PRIMARY KEY AUTOINCREMENT, accountId TEXT NOT NULL REFERENCES accounts,
 payload TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS connector_events_acct ON connector_events(accountId,seq);
CREATE INDEX IF NOT EXISTS approvals_task_status ON approvals(taskId,status);
CREATE INDEX IF NOT EXISTS tasks_batch_exec ON tasks(batchId,execution);
CREATE TABLE IF NOT EXISTS protocol_accounts(
 accountId TEXT PRIMARY KEY REFERENCES accounts,
 nodeId TEXT NOT NULL,
 cookieSource TEXT NOT NULL DEFAULT 'none',
 vmId TEXT,
 remoteIdentity TEXT,
 capturedAt TEXT,
 verifiedAt TEXT,
 cookieExpiresAt TEXT,
 autoRefresh INTEGER NOT NULL DEFAULT 0,
 proxyMode TEXT NOT NULL DEFAULT 'inherit',
 proxyDisplay TEXT NOT NULL DEFAULT '',
 credentialVersion INTEGER NOT NULL DEFAULT 0,
 updatedAt TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS protocol_attempts(
 idempotencyKey TEXT PRIMARY KEY,
 taskId TEXT NOT NULL REFERENCES tasks,
 accountId TEXT NOT NULL REFERENCES accounts,
 generation INTEGER NOT NULL DEFAULT 1,
 sessionId TEXT,
 baselineSeq INTEGER,
 instructionDigest TEXT NOT NULL,
 state TEXT NOT NULL,
 remoteMessageId TEXT,
 credentialVersion INTEGER NOT NULL DEFAULT 0,
 createdAt TEXT NOT NULL,
 updatedAt TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS protocol_attempts_task ON protocol_attempts(taskId,generation);
CREATE INDEX IF NOT EXISTS protocol_attempts_acct_state ON protocol_attempts(accountId,state);
PRAGMA user_version=4;
`

// Installed by UploadStore when the optional attachment service is initialized.
export const uploadSchema = `
CREATE TABLE IF NOT EXISTS uploads(
 id TEXT PRIMARY KEY, filename TEXT NOT NULL, mimeType TEXT NOT NULL, size INTEGER NOT NULL,
 kind TEXT NOT NULL, storageName TEXT NOT NULL, createdAt TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS batch_attachments(
 batchId TEXT NOT NULL, uploadId TEXT NOT NULL, ord INTEGER NOT NULL, PRIMARY KEY(batchId,uploadId)
);
`
