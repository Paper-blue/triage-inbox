import type { ArchivedItem, ApprovalItem, TimeWindow, TriageSnapshot } from './protocol'

const VALID_TIME_WINDOWS: ReadonlySet<string> = new Set(['all', '24h', '3d', '7d', '30d'])

function normalizeOptionalTimeWindow(val: unknown): TimeWindow | undefined {
  return typeof val === 'string' && VALID_TIME_WINDOWS.has(val) ? (val as TimeWindow) : undefined
}

export const STORAGE_KEY = 'triage.state.v1'
export const CACHE_KEY = 'triage.cache.v1'
/** Strictly below Orca's 256 KiB per-key storage and panel post limit */
export const MAX_STORAGE_BYTES = 200 * 1024
/** Strictly below Orca's 1 MiB RPC payload limit */
export const MAX_RPC_BYTES = 760 * 1024
export const OPTIMISTIC_APPROVAL_TTL_MS = 2 * 60 * 1000

const MAX_ENTRIES_PER_BUCKET = 500
const MAX_PREVIEW_CHARS = 240
const MAX_TITLE_CHARS = 160
const MAX_OPTION_DETAIL_CHARS = 160
const MAX_OPTION_LABEL_CHARS = 120
const MAX_QUESTION_CHARS = 200
const MAX_OPTIONS_PER_GROUP = 12
const MAX_DECISION_GROUPS = 6
const MAX_LINKS_PER_APPROVAL = 8
const MAX_APPROVALS_IN_SNAPSHOT = 100
const MAX_REVIEWS_IN_SNAPSHOT = 200
const MAX_RUNNING_IN_SNAPSHOT = 100
const MAX_ARCHIVED_IN_SNAPSHOT = 120
const MAX_WORKSPACES_IN_SNAPSHOT = 80

export interface SeenRecord {
  at: number
  signature: string
}

export interface ArchivedRecord {
  at: number
  signature: string
  title: string
  sourceName: string
  botId?: string
  botName?: string
  workspaceId?: string
  workspaceKey: string
  agent?: string
  sessionId?: string
  preview?: string
}

export interface AnsweredRecord {
  at: number
  versionKey: string
  answerText: string
  title: string
  sourceName: string
  botId?: string
  botName?: string
  workspaceId?: string
  workspaceKey: string
  agent?: string
  itemNumber?: number
  sessionId?: string
}

export interface SnoozedRecord {
  until: number
  at: number
  versionKey: string
  title: string
  sourceName: string
  botId?: string
  botName?: string
  workspaceId?: string
  workspaceKey: string
  agent?: string
  itemNumber?: number
  sessionId?: string
}

export interface RepliedRecord {
  at: number
  signature: string
  text: string
  title: string
  sourceName: string
  botId?: string
  botName?: string
  workspaceId?: string
  workspaceKey: string
  agent?: string
  sessionId?: string
}

export interface TriagePersistedState {
  version: 1
  /** Written once on initial non-degraded seed; NEVER pushed forward during pruning */
  seededAt: number | null
  /** Initial seed cutoff written alongside seededAt; NEVER pushed forward during pruning */
  seedCutoffAt: number | null
  restoredIds: Record<string, number>
  seen: Record<string, SeenRecord>
  archived: Record<string, ArchivedRecord>
  answered: Record<string, AnsweredRecord>
  snoozed: Record<string, SnoozedRecord>
  replied: Record<string, RepliedRecord>
}

export function createEmptyState(): TriagePersistedState {
  return {
    version: 1,
    seededAt: null,
    seedCutoffAt: null,
    restoredIds: {},
    seen: {},
    archived: {},
    answered: {},
    snoozed: {},
    replied: {}
  }
}

function isPlainRecord(val: unknown): val is Record<string, unknown> {
  return typeof val === 'object' && val !== null && !Array.isArray(val)
}

function isFiniteNumber(val: unknown): val is number {
  return typeof val === 'number' && Number.isFinite(val)
}

function cleanStr(val: unknown, maxLen: number): string | undefined {
  if (typeof val !== 'string') return undefined
  const trimmed = val.trim()
  if (!trimmed) return undefined
  return trimmed.length <= maxLen ? trimmed : `${trimmed.slice(0, maxLen - 1).trimEnd()}…`
}

function reqStr(val: unknown, maxLen: number, fallback = ''): string {
  return cleanStr(val, maxLen) ?? fallback
}

function safeOptionalInt(val: unknown): number | undefined {
  return typeof val === 'number' && Number.isSafeInteger(val) && val >= 0 ? val : undefined
}

export function hydrateState(raw: unknown): TriagePersistedState {
  if (!isPlainRecord(raw)) return createEmptyState()
  const base = createEmptyState()

  base.seededAt = isFiniteNumber(raw.seededAt) ? raw.seededAt : null
  base.seedCutoffAt = isFiniteNumber(raw.seedCutoffAt) ? raw.seedCutoffAt : null

  if (isPlainRecord(raw.restoredIds)) {
    for (const [k, v] of Object.entries(raw.restoredIds)) {
      if (k && isFiniteNumber(v)) {
        base.restoredIds[k] = v
      }
    }
  }

  if (isPlainRecord(raw.seen)) {
    for (const [k, v] of Object.entries(raw.seen)) {
      if (!k || !isPlainRecord(v)) continue
      if (!isFiniteNumber(v.at) || typeof v.signature !== 'string' || !v.signature) continue
      base.seen[k] = {
        at: v.at,
        signature: reqStr(v.signature, 128)
      }
    }
  }

  if (isPlainRecord(raw.archived)) {
    for (const [k, v] of Object.entries(raw.archived)) {
      if (!k || !isPlainRecord(v)) continue
      if (!isFiniteNumber(v.at) || typeof v.signature !== 'string') continue
      const title = cleanStr(v.title, MAX_TITLE_CHARS)
      const sourceName = cleanStr(v.sourceName, 120)
      const workspaceKey = cleanStr(v.workspaceKey, 200)
      if (!title || !sourceName || !workspaceKey) continue
      base.archived[k] = {
        at: v.at,
        signature: reqStr(v.signature, 128),
        title,
        sourceName,
        botId: cleanStr(v.botId, 128),
        botName: cleanStr(v.botName, 120),
        workspaceId: cleanStr(v.workspaceId, 200),
        workspaceKey,
        agent: cleanStr(v.agent, 64),
        sessionId: cleanStr(v.sessionId, 200),
        preview: cleanStr(v.preview, MAX_PREVIEW_CHARS)
      }
    }
  }

  if (isPlainRecord(raw.answered)) {
    for (const [k, v] of Object.entries(raw.answered)) {
      if (!k || !isPlainRecord(v)) continue
      if (!isFiniteNumber(v.at) || typeof v.versionKey !== 'string' || !v.versionKey) continue
      const title = cleanStr(v.title, MAX_TITLE_CHARS)
      const sourceName = cleanStr(v.sourceName, 120)
      const workspaceKey = cleanStr(v.workspaceKey, 200)
      if (!title || !sourceName || !workspaceKey) continue
      base.answered[k] = {
        at: v.at,
        versionKey: reqStr(v.versionKey, 160),
        answerText: reqStr(v.answerText, MAX_PREVIEW_CHARS),
        title,
        sourceName,
        botId: cleanStr(v.botId, 128),
        botName: cleanStr(v.botName, 120),
        workspaceId: cleanStr(v.workspaceId, 200),
        workspaceKey,
        agent: cleanStr(v.agent, 64),
        itemNumber: safeOptionalInt(v.itemNumber),
        sessionId: cleanStr(v.sessionId, 200)
      }
    }
  }

  if (isPlainRecord(raw.snoozed)) {
    for (const [k, v] of Object.entries(raw.snoozed)) {
      if (!k || !isPlainRecord(v)) continue
      if (!isFiniteNumber(v.at) || !isFiniteNumber(v.until)) continue
      if (typeof v.versionKey !== 'string' || !v.versionKey) continue
      const title = cleanStr(v.title, MAX_TITLE_CHARS)
      const sourceName = cleanStr(v.sourceName, 120)
      const workspaceKey = cleanStr(v.workspaceKey, 200)
      if (!title || !sourceName || !workspaceKey) continue
      base.snoozed[k] = {
        at: v.at,
        until: v.until,
        versionKey: reqStr(v.versionKey, 160),
        title,
        sourceName,
        botId: cleanStr(v.botId, 128),
        botName: cleanStr(v.botName, 120),
        workspaceId: cleanStr(v.workspaceId, 200),
        workspaceKey,
        agent: cleanStr(v.agent, 64),
        itemNumber: safeOptionalInt(v.itemNumber),
        sessionId: cleanStr(v.sessionId, 200)
      }
    }
  }

  if (isPlainRecord(raw.replied)) {
    for (const [k, v] of Object.entries(raw.replied)) {
      if (!k || !isPlainRecord(v)) continue
      if (!isFiniteNumber(v.at) || typeof v.signature !== 'string') continue
      const title = cleanStr(v.title, MAX_TITLE_CHARS)
      const sourceName = cleanStr(v.sourceName, 120)
      const workspaceKey = cleanStr(v.workspaceKey, 200)
      if (!title || !sourceName || !workspaceKey) continue
      base.replied[k] = {
        at: v.at,
        signature: reqStr(v.signature, 128),
        text: reqStr(v.text, MAX_PREVIEW_CHARS),
        title,
        sourceName,
        botId: cleanStr(v.botId, 128),
        botName: cleanStr(v.botName, 120),
        workspaceId: cleanStr(v.workspaceId, 200),
        workspaceKey,
        agent: cleanStr(v.agent, 64),
        sessionId: cleanStr(v.sessionId, 200)
      }
    }
  }

  return base
}

export function hydrateCachedSnapshot(raw: unknown): TriageSnapshot | null {
  if (!isPlainRecord(raw)) return null
  if (!isFiniteNumber(raw.generatedAt)) return null
  if (
    !Array.isArray(raw.approvals) ||
    !Array.isArray(raw.reviews) ||
    !Array.isArray(raw.running) ||
    !Array.isArray(raw.archived) ||
    !Array.isArray(raw.workspaces)
  ) {
    return null
  }
  const counts = isPlainRecord(raw.counts) ? raw.counts : {}
  const defaultTimeWindow = normalizeOptionalTimeWindow(raw.defaultTimeWindow)
  const snap: TriageSnapshot = {
    generatedAt: raw.generatedAt,
    focusedWorkspaceKey: typeof raw.focusedWorkspaceKey === 'string' ? raw.focusedWorkspaceKey : null,
    defaultScope: raw.defaultScope === 'focused' ? 'focused' : 'all',
    ...(defaultTimeWindow ? { defaultTimeWindow } : {}),
    counts: {
      approvals: safeOptionalInt(counts.approvals) ?? raw.approvals.length,
      reviews: safeOptionalInt(counts.reviews) ?? raw.reviews.length,
      unreadReviews: safeOptionalInt(counts.unreadReviews) ?? 0,
      running: safeOptionalInt(counts.running) ?? raw.running.length,
      archived: safeOptionalInt(counts.archived) ?? raw.archived.length
    },
    workspaces: raw.workspaces as TriageSnapshot['workspaces'],
    approvals: raw.approvals as TriageSnapshot['approvals'],
    reviews: raw.reviews as TriageSnapshot['reviews'],
    running: raw.running as TriageSnapshot['running'],
    archived: raw.archived as TriageSnapshot['archived'],
    ...(typeof raw.warning === 'string' ? { warning: raw.warning } : {}),
    ...(typeof raw.truncatedCount === 'number' && raw.truncatedCount > 0
      ? { truncatedCount: raw.truncatedCount }
      : {})
  }
  return capSnapshotForStorage(snap)
}

function pruneBucketByCount<T extends { at: number }>(
  bucket: Record<string, T>,
  maxEntries: number
): Record<string, T> {
  const keys = Object.keys(bucket)
  if (keys.length <= maxEntries) return { ...bucket }
  const sorted = keys.sort((a, b) => (bucket[b]?.at ?? 0) - (bucket[a]?.at ?? 0))
  const kept: Record<string, T> = {}
  for (const key of sorted.slice(0, maxEntries)) {
    kept[key] = bucket[key]
  }
  return kept
}

export function utf8ByteLength(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), 'utf8')
}

export function pruneState(
  state: TriagePersistedState,
  now = Date.now(),
  maxBytes = MAX_STORAGE_BYTES
): TriagePersistedState {
  const nextReplied: Record<string, RepliedRecord> = {}
  for (const [k, v] of Object.entries(state.replied)) {
    if (v && isFiniteNumber(v.at) && now - v.at < 10 * 60 * 1000) {
      nextReplied[k] = {
        ...v,
        title: reqStr(v.title, MAX_TITLE_CHARS),
        text: reqStr(v.text, MAX_PREVIEW_CHARS)
      }
    }
  }

  const nextSnoozed: Record<string, SnoozedRecord> = {}
  for (const [k, v] of Object.entries(state.snoozed)) {
    if (v && isFiniteNumber(v.until) && (v.until > now || now - v.until < 7 * 24 * 60 * 60 * 1000)) {
      nextSnoozed[k] = {
        ...v,
        title: reqStr(v.title, MAX_TITLE_CHARS)
      }
    }
  }

  const restoredEntries = Object.entries(state.restoredIds || {})
    .filter(([, at]) => isFiniteNumber(at) && now - at < 30 * 24 * 60 * 60 * 1000)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 100)
  const nextRestoredIds: Record<string, number> = {}
  for (const [k, at] of restoredEntries) {
    nextRestoredIds[k] = at
  }

  const archivedKept = pruneBucketByCount(state.archived, MAX_ENTRIES_PER_BUCKET)
  for (const [k, rec] of Object.entries(archivedKept)) {
    archivedKept[k] = {
      ...rec,
      title: reqStr(rec.title, MAX_TITLE_CHARS),
      preview: cleanStr(rec.preview, MAX_PREVIEW_CHARS)
    }
  }

  const answeredKept = pruneBucketByCount(state.answered, MAX_ENTRIES_PER_BUCKET)
  for (const [k, rec] of Object.entries(answeredKept)) {
    answeredKept[k] = {
      ...rec,
      title: reqStr(rec.title, MAX_TITLE_CHARS),
      answerText: reqStr(rec.answerText, MAX_PREVIEW_CHARS)
    }
  }

  // IMPORTANT: seededAt and seedCutoffAt are immutable once initialized;
  // pruning old archived entries ONLY drops oldest archive records and NEVER pushes seededAt forward.
  const next: TriagePersistedState = {
    version: 1,
    seededAt: state.seededAt,
    seedCutoffAt: state.seedCutoffAt,
    restoredIds: nextRestoredIds,
    seen: pruneBucketByCount(state.seen, MAX_ENTRIES_PER_BUCKET),
    archived: archivedKept,
    answered: answeredKept,
    snoozed: pruneBucketByCount(nextSnoozed, MAX_ENTRIES_PER_BUCKET),
    replied: pruneBucketByCount(nextReplied, 100)
  }

  const dropOldestHalf = <T extends { at: number }>(bucket: Record<string, T>): boolean => {
    const keys = Object.keys(bucket)
    if (keys.length === 0) return false
    const dropCount = Math.max(1, Math.ceil(keys.length / 2))
    const oldest = keys
      .sort((a, b) => (bucket[a]?.at ?? 0) - (bucket[b]?.at ?? 0))
      .slice(0, dropCount)
    for (const k of oldest) {
      delete bucket[k]
    }
    return true
  }

  // O(log N) halving guarantees convergence strictly <= maxBytes for any input size
  while (utf8ByteLength(next) > maxBytes) {
    const reduced =
      dropOldestHalf(next.archived) ||
      dropOldestHalf(next.answered) ||
      dropOldestHalf(next.seen) ||
      dropOldestHalf(next.snoozed) ||
      dropOldestHalf(next.replied)
    if (!reduced) {
      if (Object.keys(next.restoredIds).length > 0) {
        next.restoredIds = {}
        continue
      }
      break
    }
  }

  return next
}

function sanitizeApprovalForBudget(a: ApprovalItem, stripOptionDetails = false): ApprovalItem {
  return {
    ...a,
    title: reqStr(a.title, MAX_TITLE_CHARS, a.title),
    chatTitle: cleanStr(a.chatTitle, MAX_TITLE_CHARS),
    sourceName: reqStr(a.sourceName, 120, a.sourceName),
    context: reqStr(a.context, MAX_PREVIEW_CHARS),
    decisions: (Array.isArray(a.decisions) ? a.decisions : [])
      .slice(0, MAX_DECISION_GROUPS)
      .map((group) => ({
        question: reqStr(group.question, MAX_QUESTION_CHARS, group.question),
        ...(group.multi ? { multi: true } : {}),
        options: (Array.isArray(group.options) ? group.options : [])
          .slice(0, MAX_OPTIONS_PER_GROUP)
          .map((opt) => ({
            label: reqStr(opt.label, MAX_OPTION_LABEL_CHARS, opt.label),
            ...(stripOptionDetails
              ? {}
              : opt.detail
                ? { detail: cleanStr(opt.detail, MAX_OPTION_DETAIL_CHARS) }
                : {}),
            recommended: Boolean(opt.recommended)
          }))
      })),
    links: (Array.isArray(a.links) ? a.links : []).slice(0, MAX_LINKS_PER_APPROVAL)
  }
}

/**
 * Cap a TriageSnapshot strictly under `maxBytes` (UTF-8 serialized JSON bytes).
 * Applies hard per-array caps first, then halves lowest-priority lists (`Math.floor(len / 2)`)
 * until strictly within budget, with an unconditional minimal-summary fallback so no input
 * can ever exceed `maxBytes`.
 */
export function capSnapshotForStorage(
  snapshot: TriageSnapshot,
  maxBytes = MAX_STORAGE_BYTES
): TriageSnapshot {
  let truncatedCount = typeof snapshot.truncatedCount === 'number' ? snapshot.truncatedCount : 0

  const sliceCapped = <T>(arr: readonly T[], cap: number): T[] => {
    if (arr.length <= cap) return arr.slice()
    truncatedCount += arr.length - cap
    return arr.slice(0, cap)
  }

  const boundedApprovals = sliceCapped(snapshot.approvals, MAX_APPROVALS_IN_SNAPSHOT)
  const boundedReviews = sliceCapped(snapshot.reviews, MAX_REVIEWS_IN_SNAPSHOT)
  const boundedRunning = sliceCapped(snapshot.running, MAX_RUNNING_IN_SNAPSHOT)
  const boundedArchived = sliceCapped(snapshot.archived, MAX_ARCHIVED_IN_SNAPSHOT)
  const boundedWorkspaces = snapshot.workspaces.slice(0, MAX_WORKSPACES_IN_SNAPSHOT)

  const trimmed: TriageSnapshot = {
    ...snapshot,
    warning: cleanStr(snapshot.warning, 240),
    approvals: boundedApprovals.map((a) => sanitizeApprovalForBudget(a, false)),
    reviews: boundedReviews.map((r) => ({
      ...r,
      title: reqStr(r.title, MAX_TITLE_CHARS, r.title),
      sourceName: reqStr(r.sourceName, 120, r.sourceName),
      summary: reqStr(r.summary, MAX_PREVIEW_CHARS)
    })),
    running: boundedRunning.map((r) => ({
      ...r,
      title: reqStr(r.title, MAX_TITLE_CHARS, r.title),
      sourceName: reqStr(r.sourceName, 120, r.sourceName),
      statusText: cleanStr(r.statusText, 120)
    })),
    archived: boundedArchived.map((a) => ({
      ...a,
      title: reqStr(a.title, MAX_TITLE_CHARS, a.title),
      sourceName: reqStr(a.sourceName, 120, a.sourceName),
      preview: cleanStr(a.preview, MAX_PREVIEW_CHARS),
      answerText: cleanStr(a.answerText, MAX_PREVIEW_CHARS)
    })),
    workspaces: boundedWorkspaces
  }

  const applyTruncatedField = () => {
    if (truncatedCount > 0) {
      trimmed.truncatedCount = truncatedCount
    }
  }
  applyTruncatedField()

  let detailsStripped = false
  let optionsStripped = false

  // O(log N) halving with no early escape: mathematically converges <= maxBytes
  while (utf8ByteLength(trimmed) > maxBytes) {
    if (trimmed.archived.length > 0) {
      const nextLen = Math.floor(trimmed.archived.length / 2)
      truncatedCount += trimmed.archived.length - nextLen
      trimmed.archived = trimmed.archived.slice(0, nextLen)
      applyTruncatedField()
      continue
    }
    if (trimmed.running.length > 0) {
      const nextLen = Math.floor(trimmed.running.length / 2)
      truncatedCount += trimmed.running.length - nextLen
      trimmed.running = trimmed.running.slice(0, nextLen)
      applyTruncatedField()
      continue
    }
    if (trimmed.reviews.length > 0) {
      const nextLen = Math.floor(trimmed.reviews.length / 2)
      truncatedCount += trimmed.reviews.length - nextLen
      trimmed.reviews = trimmed.reviews.slice(0, nextLen)
      applyTruncatedField()
      continue
    }
    if (trimmed.workspaces.length > 0) {
      trimmed.workspaces = trimmed.workspaces.slice(0, Math.floor(trimmed.workspaces.length / 2))
      continue
    }
    if (!detailsStripped && trimmed.approvals.length > 0) {
      detailsStripped = true
      trimmed.approvals = trimmed.approvals.map((a) => sanitizeApprovalForBudget(a, true))
      continue
    }
    if (trimmed.approvals.length > 0) {
      const nextLen = Math.floor(trimmed.approvals.length / 2)
      truncatedCount += trimmed.approvals.length - nextLen
      trimmed.approvals = trimmed.approvals.slice(0, nextLen)
      applyTruncatedField()
      continue
    }
    if (!optionsStripped) {
      optionsStripped = true
      trimmed.warning = cleanStr(trimmed.warning, 120)
      trimmed.focusedWorkspaceKey = null
      continue
    }
    break
  }

  // Final hard mathematical safeguard: if even the empty shell exceeded a tiny budget, return minimal summary
  if (utf8ByteLength(trimmed) > maxBytes) {
    return {
      generatedAt: snapshot.generatedAt,
      focusedWorkspaceKey: null,
      defaultScope: snapshot.defaultScope,
      ...(snapshot.defaultTimeWindow ? { defaultTimeWindow: snapshot.defaultTimeWindow } : {}),
      counts: snapshot.counts,
      workspaces: [],
      approvals: [],
      reviews: [],
      running: [],
      archived: [],
      stale: true,
      truncatedCount: Math.max(
        1,
        truncatedCount +
          trimmed.approvals.length +
          trimmed.reviews.length +
          trimmed.running.length +
          trimmed.archived.length
      ),
      warning: '快照超出容量上限，已降级为空摘要'
    }
  }

  return trimmed
}

/**
 * Returns true if a review session is currently archived for its latest reply signature.
 * Respects initial seedCutoffAt (written once) without ever swallowing unrelated unarchived items.
 */
export function isReviewArchived(
  state: TriagePersistedState,
  id: string,
  signature: string,
  updatedAt: number
): boolean {
  const rec = state.archived[id]
  if (rec) {
    if (rec.signature === signature) return true
    return updatedAt <= rec.at
  }
  if (state.restoredIds[id]) {
    return false
  }
  if (state.seedCutoffAt !== null && updatedAt < state.seedCutoffAt) {
    return true
  }
  return false
}

export function isReviewOptimisticallyRunning(
  state: TriagePersistedState,
  id: string,
  signature: string,
  updatedAt: number,
  now: number
): boolean {
  const rec = state.replied[id]
  if (!rec) return false
  if (now - rec.at > 2 * 60 * 1000) return false
  if (updatedAt > rec.at && signature !== rec.signature) return false
  return true
}

export function isReviewSeen(state: TriagePersistedState, id: string, signature: string): boolean {
  const rec = state.seen[id]
  if (!rec) return false
  return rec.signature === signature
}

/**
 * Returns true during the optimistic confirmation window after submitting an answer.
 */
export function isApprovalAnswered(
  state: TriagePersistedState,
  id: string,
  versionKey: string,
  now?: number
): boolean {
  const rec = state.answered[id]
  if (!rec) return false
  if (rec.versionKey !== versionKey) return false
  if (typeof now === 'number' && now - rec.at >= OPTIMISTIC_APPROVAL_TTL_MS) {
    return false
  }
  return true
}

export function isApprovalSnoozed(
  state: TriagePersistedState,
  id: string,
  versionKey: string,
  now: number
): boolean {
  const rec = state.snoozed[id]
  if (!rec) return false
  if (rec.versionKey !== versionKey) return false
  return rec.until > now
}

export function markSeen(
  state: TriagePersistedState,
  id: string,
  signature: string,
  now = Date.now()
): TriagePersistedState {
  return {
    ...state,
    seen: {
      ...state.seen,
      [id]: { at: now, signature }
    }
  }
}

export function markReviewArchived(
  state: TriagePersistedState,
  id: string,
  record: ArchivedRecord
): TriagePersistedState {
  const nextReplied = { ...state.replied }
  const nextRestored = { ...state.restoredIds }
  delete nextReplied[id]
  delete nextRestored[id]
  return pruneState(
    {
      ...state,
      restoredIds: nextRestored,
      archived: {
        ...state.archived,
        [id]: {
          ...record,
          title: reqStr(record.title, MAX_TITLE_CHARS),
          preview: cleanStr(record.preview, MAX_PREVIEW_CHARS)
        }
      },
      replied: nextReplied
    },
    record.at
  )
}

export function markApprovalAnswered(
  state: TriagePersistedState,
  id: string,
  record: AnsweredRecord
): TriagePersistedState {
  const nextSnoozed = { ...state.snoozed }
  delete nextSnoozed[id]
  return pruneState(
    {
      ...state,
      answered: {
        ...state.answered,
        [id]: {
          ...record,
          title: reqStr(record.title, MAX_TITLE_CHARS),
          answerText: reqStr(record.answerText, MAX_PREVIEW_CHARS)
        }
      },
      snoozed: nextSnoozed
    },
    record.at
  )
}

export function markApprovalSnoozed(
  state: TriagePersistedState,
  id: string,
  record: SnoozedRecord
): TriagePersistedState {
  return pruneState(
    {
      ...state,
      snoozed: {
        ...state.snoozed,
        [id]: {
          ...record,
          title: reqStr(record.title, MAX_TITLE_CHARS)
        }
      }
    },
    record.at
  )
}

export function markReviewReplied(
  state: TriagePersistedState,
  id: string,
  record: RepliedRecord
): TriagePersistedState {
  const nextArchived = { ...state.archived }
  const nextRestored = { ...state.restoredIds }
  delete nextArchived[id]
  delete nextRestored[id]
  return pruneState(
    {
      ...state,
      restoredIds: nextRestored,
      archived: nextArchived,
      replied: {
        ...state.replied,
        [id]: {
          ...record,
          title: reqStr(record.title, MAX_TITLE_CHARS),
          text: reqStr(record.text, MAX_PREVIEW_CHARS)
        }
      }
    },
    record.at
  )
}

export function restoreItem(
  state: TriagePersistedState,
  id: string,
  now = Date.now()
): TriagePersistedState {
  const nextArchived = { ...state.archived }
  const nextSnoozed = { ...state.snoozed }
  const nextAnswered = { ...state.answered }
  const wasArchived = Boolean(nextArchived[id])
  delete nextArchived[id]
  delete nextSnoozed[id]
  delete nextAnswered[id]
  return {
    ...state,
    restoredIds: wasArchived ? { ...state.restoredIds, [id]: now } : state.restoredIds,
    archived: nextArchived,
    snoozed: nextSnoozed,
    answered: nextAnswered
  }
}

export function buildArchivedList(state: TriagePersistedState, now: number): ArchivedItem[] {
  const list: ArchivedItem[] = []

  for (const [id, rec] of Object.entries(state.snoozed)) {
    if (rec.until > now) {
      list.push({
        id,
        kind: 'snoozed',
        title: rec.title,
        sourceName: rec.sourceName,
        botId: rec.botId,
        botName: rec.botName,
        workspaceId: rec.workspaceId,
        workspaceKey: rec.workspaceKey,
        agent: rec.agent,
        itemNumber: rec.itemNumber,
        sessionId: rec.sessionId,
        archivedAt: rec.at,
        snoozedUntil: rec.until
      })
    }
  }

  for (const [id, rec] of Object.entries(state.answered)) {
    list.push({
      id,
      kind: 'approval',
      title: rec.title,
      sourceName: rec.sourceName,
      botId: rec.botId,
      botName: rec.botName,
      workspaceId: rec.workspaceId,
      workspaceKey: rec.workspaceKey,
      agent: rec.agent,
      itemNumber: rec.itemNumber,
      sessionId: rec.sessionId,
      archivedAt: rec.at,
      answerText: rec.answerText
    })
  }

  for (const [id, rec] of Object.entries(state.archived)) {
    list.push({
      id,
      kind: 'review',
      title: rec.title,
      sourceName: rec.sourceName,
      botId: rec.botId,
      botName: rec.botName,
      workspaceId: rec.workspaceId,
      workspaceKey: rec.workspaceKey,
      agent: rec.agent,
      sessionId: rec.sessionId,
      preview: rec.preview,
      archivedAt: rec.at
    })
  }

  list.sort((a, b) => b.archivedAt - a.archivedAt)
  return list.slice(0, 120)
}
