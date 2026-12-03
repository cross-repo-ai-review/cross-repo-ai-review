/** Collection names from the architecture's data model; change the doc first. */
export const COLLECTIONS = {
  repos: 'repos',
  brains: 'brains',
  brainVersions: 'brain_versions',
  brainEntries: 'brain_entries',
  nameIndex: 'name_index',
  reverseIndex: 'reverse_index',
  indexState: 'index_state',
  scanJobs: 'scan_jobs',
  reviewRuns: 'review_runs',
  analyticsDaily: 'analytics_daily',
  findings: 'findings',
  providers: 'providers',
  providerRoles: 'provider_roles',
  secrets: 'secrets',
  auditLog: 'audit_log',
  sessions: 'sessions',
  users: 'users',
  authAttempts: 'auth_attempts',
  mailSettings: 'mail_settings',
  platformSettings: 'platform_settings',
  repoConfigs: 'repo_configs',
  noticeChannels: 'notice_channels',
  noticeLog: 'notice_log',
} as const;

/**
 * `schemaVersion` written on every stored document. Within a major version changes only add
 * fields, and readers accept the previous version for one release (architecture: Backward
 * compatibility of our own data).
 */
export const DOCUMENT_SCHEMA_VERSION = 1;

/** MongoDB's document limit. Large brains stay under it as a header plus `brain_entries`. */
export const MAX_DOCUMENT_BYTES = 16 * 1024 * 1024;
