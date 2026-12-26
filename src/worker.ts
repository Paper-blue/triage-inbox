import type { Disposable, OrcaWorkerApi, PanelRequestContext } from 'orca/worker'
import type { ActionResult, ApproveRequest, TriageSnapshot } from './protocol'
import {
  bareSessionId,
  buildBotItemVersionKey,
  buildTriageSnapshot,
  createOrcaCliClient,
  fetchLiveData,
  isComplexDecisionSet,
  isNeedsYouStatus,
  parseDecisions,
  validateMessageText,
  validateSafeId,
  type LiveDataResult,
  type OrcaCliClient,
  type RawWorkspace
} from './collector'
import {
  CACHE_KEY,
  capSnapshotForStorage,
  createEmptyState,
  hydrateCachedSnapshot,
  hydrateState,
  isApprovalAnswered,
  markApprovalAnswered,
  markApprovalSnoozed,
  markReviewArchived,
  markReviewReplied,
  markSeen,
  MAX_RPC_BYTES,
  MAX_STORAGE_BYTES,
  pruneState,
  restoreItem,
  STORAGE_KEY,
  utf8ByteLength,
  type TriagePersistedState
} from './store'
import { cleanFullReplyText } from './textClean'

const MAX_NOTIFIED_SET = 500

export interface WorkerDeps {
  cli?: OrcaCliClient
  now?: () => number
  pollIntervalMs?: number
  enablePolling?: boolean
}

export interface WorkerRuntime {
  refresh(options?: { broadcast?: boolean }): Promise<TriageSnapshot>
  dispose(): void
}

let activeRuntime: WorkerRuntime | null = null

export function formatStatusBar(snapshot: TriageSnapshot): {
  text: string
  tone: 'neutral' | 'accent' | 'warning'
  tooltip: string
} {
  const { approvals, reviews, running } = snapshot.counts
  if (approvals > 0 && reviews > 0) {
    return {
      text: `审批 ${approvals} · 验收 ${reviews}`,
      tone: 'warning',
      tooltip: `Triage：${approvals} 项待审批，${reviews} 条待验收，${running} 个进行中 (Mod+Alt+T)`
    }
  }
  if (approvals > 0) {
    return {
      text: `审批 ${approvals}`,
      tone: 'warning',
      tooltip: `Triage：${approvals} 项待审批，${running} 个进行中 (Mod+Alt+T)`
    }
  }
  if (reviews > 0) {
    return {
      text: `验收 ${reviews}`,
      tone: 'accent',
      tooltip: `Triage：${reviews} 条待验收，${running} 个进行中 (Mod+Alt+T)`
    }
  }
  if (running > 0) {
    return {
      text: `进行中 ${running}`,
      tone: 'neutral',
      tooltip: `Triage：全部清空，${running} 个会话正在运行 (Mod+Alt+T)`
    }
  }
  return {
    text: 'Triage',
    tone: 'neutral',
    tooltip: 'Triage：暂无待处理事项 (Mod+Alt+T)'
  }
}

function toPlainJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

function safeDispose(d: Disposable | null | undefined): void {
  if (!d) return
  try {
    d.dispose()
  } catch {
    // Ignore disposal errors
  }
}

function addBoundedSet(set: Set<string>, value: string, maxSize = MAX_NOTIFIED_SET): void {
  if (set.has(value)) return
  while (set.size >= maxSize) {
    const oldest = set.values().next().value
    if (oldest === undefined) break
    set.delete(oldest)
  }
  set.add(value)
}

function isNonNegSafeInt(val: unknown): val is number {
  return typeof val === 'number' && Number.isSafeInteger(val) && val >= 0
}

export function createWorkerRuntime(orca: OrcaWorkerApi, deps: WorkerDeps = {}): WorkerRuntime {
  const cli = deps.cli ?? createOrcaCliClient()
  const nowFn = deps.now ?? (() => Date.now())
  const pollIntervalMs = deps.pollIntervalMs ?? 20000
  const enablePolling = deps.enablePolling ?? true

  let state: TriagePersistedState = createEmptyState()
  let stateLoaded = false
  let stateRevision = 0
  let lastSnapshot: TriageSnapshot | null = null
  let lastGoodSnapshot: TriageSnapshot | null = null
  let lastGoodLive: Pick<LiveDataResult, 'bots' | 'botItemsByBot' | 'botChatsByBot' | 'agents'> | null =
    null
  let inFlightRefresh: Promise<TriageSnapshot> | null = null
  let needsFollowUpRefresh = false
  let disposed = false

  let pollTimer: ReturnType<typeof setInterval> | null = null
  let debounceTimer: ReturnType<typeof setTimeout> | null = null
  const disposables: Disposable[] = []
  const notifiedApprovals = new Set<string>()
  const inFlightActions = new Set<string>()

  async function ensureStateLoaded(): Promise<void> {
    if (stateLoaded) return
    try {
      const stored = await orca.storage.get(STORAGE_KEY)
      state = hydrateState(stored)
    } catch {
      state = createEmptyState()
    }
    if (!lastGoodSnapshot) {
      try {
        const cached = await orca.storage.get(CACHE_KEY)
        const hydratedCache = hydrateCachedSnapshot(cached)
        if (hydratedCache) {
          lastGoodSnapshot = hydratedCache
        }
      } catch {
        // Non-fatal cache read failure
      }
    }
    stateLoaded = true
  }

  async function saveState(next: TriagePersistedState): Promise<void> {
    stateRevision += 1
    let jsonSafe = toPlainJson(pruneState(next, nowFn(), MAX_STORAGE_BYTES))
    if (utf8ByteLength(jsonSafe) > 220 * 1024) {
      jsonSafe = toPlainJson(pruneState(jsonSafe, nowFn(), 180 * 1024))
    }
    state = jsonSafe
    try {
      await orca.storage.set(STORAGE_KEY, jsonSafe as unknown as import('orca/worker').JsonValue)
    } catch {
      orca.log('storage.set failed for state')
    }
  }

  async function readSettings(): Promise<{
    defaultScope: 'all' | 'focused'
    seedRecentHours: number
    notifyOnNeedsYou: boolean
  }> {
    try {
      const all = await orca.settings.get()
      return {
        defaultScope: all.defaultScope === 'focused' ? 'focused' : 'all',
        seedRecentHours:
          typeof all.seedRecentHours === 'number' && Number.isFinite(all.seedRecentHours)
            ? Math.max(0, Math.min(720, all.seedRecentHours))
            : 48,
        notifyOnNeedsYou: Boolean(all.notifyOnNeedsYou)
      }
    } catch {
      return { defaultScope: 'all', seedRecentHours: 48, notifyOnNeedsYou: false }
    }
  }

  async function updateStatusBar(snapshot: TriageSnapshot): Promise<void> {
    if (!orca.host.has('statusBar.update')) return
    const bar = formatStatusBar(snapshot)
    try {
      await orca.host.call('statusBar.update', {
        id: 'triage-badge',
        text: bar.text,
        tone: bar.tone,
        tooltip: bar.tooltip
      })
    } catch {
      // Ignore in headless/non-desktop environments
    }
  }

  async function maybeNotifyNewApprovals(
    snapshot: TriageSnapshot,
    enabled: boolean,
    isInitial: boolean
  ): Promise<void> {
    if (!enabled || isInitial || snapshot.stale) {
      for (const a of snapshot.approvals) {
        addBoundedSet(notifiedApprovals, `${a.id}:${a.versionKey}`)
      }
      return
    }
    let newCount = 0
    for (const a of snapshot.approvals) {
      const key = `${a.id}:${a.versionKey}`
      if (!notifiedApprovals.has(key)) {
        addBoundedSet(notifiedApprovals, key)
        newCount += 1
      }
    }
    if (newCount > 0 && orca.host.has('notifications.show')) {
      try {
        await orca.host.call('notifications.show', {
          title: 'Triage',
          body: newCount === 1 ? '1 item needs your approval' : `${newCount} items need your approval`
        })
      } catch {
        // Ignore notification failure
      }
    }
  }

  function enforceSnapshotBudget(snapshot: TriageSnapshot, maxBytes: number): TriageSnapshot {
    let bounded = toPlainJson(capSnapshotForStorage(snapshot, maxBytes))
    if (utf8ByteLength(bounded) > maxBytes) {
      bounded = toPlainJson(capSnapshotForStorage(bounded, Math.floor(maxBytes * 0.85)))
    }
    return bounded
  }

  function broadcastSnapshot(snapshot: TriageSnapshot): void {
    if (disposed) return
    const bounded = enforceSnapshotBudget(snapshot, MAX_STORAGE_BYTES)
    if (utf8ByteLength(bounded) > 220 * 1024) return
    try {
      orca.panels.post('triage.snapshot', bounded)
    } catch {
      orca.log('panels.post failed for snapshot')
    }
  }

  function findSnapshotVersionForSession(sessionId: string): string | null {
    const snap = lastSnapshot ?? lastGoodSnapshot
    if (!snap) return null
    const bare = bareSessionId(sessionId)
    if (!bare) return null
    const approval = snap.approvals.find((a) => bareSessionId(a.sessionId) === bare)
    if (approval) return approval.versionKey
    const review = snap.reviews.find((r) => bareSessionId(r.sessionId) === bare)
    if (review) return review.signature
    const running = snap.running.find((r) => bareSessionId(r.sessionId) === bare)
    if (running) return String(running.startedAt)
    const archived = snap.archived.find((a) => bareSessionId(a.sessionId) === bare)
    if (archived) return String(archived.archivedAt)
    return null
  }

  function findApprovalByUidInSnapshot(itemUid: string) {
    const snap = lastSnapshot ?? lastGoodSnapshot
    if (!snap) return null
    return snap.approvals.find((a) => a.itemUid === itemUid) ?? null
  }

  async function refresh(options: { broadcast?: boolean } = {}): Promise<TriageSnapshot> {
    if (inFlightRefresh) {
      needsFollowUpRefresh = true
      return inFlightRefresh
    }
    const isInitial = lastSnapshot === null
    const startRevision = stateRevision

    inFlightRefresh = (async () => {
      try {
        await ensureStateLoaded()
        const settings = await readSettings()

        let workspaces: RawWorkspace[] = []
        let focusedWorkspaceId: string | null = null
        let focusedWorkspaceName: string | null = null

        if (orca.host.has('workspace.list')) {
          try {
            const res = await orca.host.call('workspace.list', { includeStatus: false })
            workspaces = res.workspaces.map((w) => ({
              id: w.id,
              kind: w.kind,
              name: w.name,
              project: w.project,
              branch: w.branch
            }))
          } catch {
            // Non-fatal
          }
        }
        if (orca.host.has('workspace.readContext')) {
          try {
            const ctx = await orca.host.call('workspace.readContext', {})
            if (ctx) {
              focusedWorkspaceId = ctx.workspaceId ?? null
              focusedWorkspaceName = ctx.displayName ?? null
            }
          } catch {
            // Non-fatal
          }
        }

        let live: LiveDataResult
        try {
          live = await fetchLiveData(cli, lastGoodLive ?? undefined)
        } catch {
          live = {
            bots: lastGoodLive?.bots ?? [],
            botItemsByBot: lastGoodLive?.botItemsByBot ?? new Map(),
            botChatsByBot: lastGoodLive?.botChatsByBot ?? new Map(),
            agents: lastGoodLive?.agents ?? [],
            failedBotKeys: [],
            botsOk: false,
            agentsOk: false,
            allFailed: true,
            degraded: true,
            warning: '读取本机 Orca 数据失败（已保留上次缓存并暂停直接审批与发送）'
          }
          orca.log('fetchLiveData threw unexpectedly')
        }

        // If a user action mutated `state` while this fetch was in flight, schedule a clean
        // follow-up refresh and build with the latest `state` so approved items NEVER reappear.
        if (stateRevision !== startRevision) {
          needsFollowUpRefresh = true
        }

        let finalSnapshot: TriageSnapshot

        if (live.allFailed && lastGoodSnapshot) {
          // Preserve last known good snapshot (including startup disk cache) — never wipe to empty
          finalSnapshot = {
            ...lastGoodSnapshot,
            stale: true,
            warning: live.warning
          }
        } else {
          const built = buildTriageSnapshot({
            bots: live.bots,
            botItemsByBot: live.botItemsByBot,
            botChatsByBot: live.botChatsByBot,
            agents: live.agents,
            workspaces,
            focusedWorkspaceId,
            focusedWorkspaceName,
            state,
            defaultScope: settings.defaultScope,
            seedRecentHours: settings.seedRecentHours,
            now: nowFn(),
            degraded: live.degraded
          })

          if (live.warning) built.snapshot.warning = live.warning
          if (live.degraded) built.snapshot.stale = true

          if (built.stateChanged && !live.degraded) {
            await saveState(built.nextState)
          }

          finalSnapshot = built.snapshot
          if (!live.degraded) {
            lastGoodLive = {
              bots: live.bots,
              botItemsByBot: live.botItemsByBot,
              botChatsByBot: live.botChatsByBot,
              agents: live.agents
            }
            lastGoodSnapshot = toPlainJson(capSnapshotForStorage(finalSnapshot, MAX_STORAGE_BYTES))
          }
        }

        const storageBounded = enforceSnapshotBudget(finalSnapshot, MAX_STORAGE_BYTES)
        const rpcBounded = enforceSnapshotBudget(finalSnapshot, MAX_RPC_BYTES)
        lastSnapshot = rpcBounded

        // Persist cache ONLY when not degraded and strictly within 220 KiB storage cap
        if (!finalSnapshot.stale && utf8ByteLength(storageBounded) <= 220 * 1024) {
          try {
            await orca.storage.set(
              CACHE_KEY,
              storageBounded as unknown as import('orca/worker').JsonValue
            )
          } catch {
            orca.log('storage.set failed for snapshot cache')
          }
        }

        await updateStatusBar(rpcBounded)
        await maybeNotifyNewApprovals(rpcBounded, settings.notifyOnNeedsYou, isInitial)

        if (options.broadcast !== false && !disposed) {
          broadcastSnapshot(storageBounded)
        }
        return rpcBounded
      } catch {
        orca.log('refresh failed with unexpected error')
        const fallbackBase = lastSnapshot ?? lastGoodSnapshot
        const degradedFallback: TriageSnapshot = fallbackBase
          ? {
              ...fallbackBase,
              stale: true,
              warning: '刷新异常，当前展示上次缓存并暂停直接审批与发送'
            }
          : {
              generatedAt: nowFn(),
              focusedWorkspaceKey: null,
              defaultScope: 'all',
              counts: { approvals: 0, reviews: 0, unreadReviews: 0, running: 0, archived: 0 },
              workspaces: [],
              approvals: [],
              reviews: [],
              running: [],
              archived: [],
              stale: true,
              warning: '无法读取 Orca 数据，请稍后刷新重试'
            }
        lastSnapshot = toPlainJson(capSnapshotForStorage(degradedFallback, MAX_RPC_BYTES))
        if (options.broadcast !== false && !disposed) {
          broadcastSnapshot(degradedFallback)
        }
        return lastSnapshot
      }
    })()

    try {
      return await inFlightRefresh
    } finally {
      inFlightRefresh = null
      if (needsFollowUpRefresh && !disposed) {
        needsFollowUpRefresh = false
        void refresh({ broadcast: true }).catch(() => {
          orca.log('follow-up refresh failed')
        })
      }
    }
  }

  function scheduleRefresh(delayMs = 450): void {
    if (disposed) return
    if (debounceTimer) clearTimeout(debounceTimer)
    debounceTimer = setTimeout(() => {
      debounceTimer = null
      if (!disposed) {
        void refresh({ broadcast: true }).catch(() => {
          orca.log('scheduled refresh failed')
        })
      }
    }, delayMs)
  }

  async function triggerPostMutationRefresh(): Promise<void> {
    if (inFlightRefresh) {
      needsFollowUpRefresh = true
      return
    }
    await refresh({ broadcast: true })
  }

  async function withActionLock(
    actionKey: string,
    fn: () => Promise<ActionResult>
  ): Promise<ActionResult> {
    if (inFlightActions.has(actionKey)) {
      return {
        ok: false,
        code: 'IN_FLIGHT',
        message: '该操作正在提交中，请勿重复点击'
      }
    }
    inFlightActions.add(actionKey)
    try {
      return await fn()
    } finally {
      inFlightActions.delete(actionKey)
    }
  }

  // Register panel request handlers
  disposables.push(
    orca.panels.handle('triage.snapshot', async (input) => {
      if (!input?.force && lastSnapshot) {
        const age = nowFn() - lastSnapshot.generatedAt
        if (age > 8000) {
          void refresh({ broadcast: true }).catch(() => {
            orca.log('background snapshot refresh failed')
          })
        }
        return lastSnapshot
      }
      return refresh({ broadcast: false })
    })
  )

  disposables.push(
    orca.panels.handle(
      'triage.approve',
      async (input: ApproveRequest, context?: PanelRequestContext): Promise<ActionResult> => {
        if (context?.signal?.aborted) {
          return { ok: false, code: 'ABORTED', message: '请求已取消' }
        }
        const safeId = validateSafeId(input?.id)
        if (!safeId) {
          return { ok: false, code: 'INVALID_INPUT', message: '缺少有效的审批项 ID' }
        }

        return withActionLock(`action:${safeId}`, async () => {
          await ensureStateLoaded()
          const current = lastSnapshot ?? (await refresh({ broadcast: false }))

          if (context?.signal?.aborted) {
            return { ok: false, code: 'ABORTED', message: '请求已取消' }
          }

          if (current.stale) {
            void triggerPostMutationRefresh()
            return {
              ok: false,
              code: 'SNAPSHOT_STALE',
              message: '当前处于数据降级状态，已禁止直接审批；请等待刷新恢复或前往原对话处理'
            }
          }

          const item = current.approvals.find((a) => a.id === safeId)
          if (!item) {
            void triggerPostMutationRefresh()
            return {
              ok: false,
              code: 'ITEM_NOT_FOUND',
              message: '该审批事项已不存在或已处理，已刷新列表'
            }
          }

          // Anti-double-send check against local answeredApprovals before dispatching
          if (isApprovalAnswered(state, item.id, item.versionKey, nowFn())) {
            void triggerPostMutationRefresh()
            return {
              ok: false,
              code: 'ALREADY_ANSWERED',
              message: '该审批版本已提交，请勿重复操作'
            }
          }

          const hasChoiceInput =
            input.choiceLabel !== undefined || input.choiceIndex !== undefined
          const choice =
            input.choiceLabel !== undefined ? validateMessageText(input.choiceLabel, 2000) : null
          const custom =
            input.customText !== undefined ? validateMessageText(input.customText) : null

          if (input.choiceLabel !== undefined && !choice) {
            return { ok: false, code: 'INVALID_INPUT', message: '选项文本无效或包含非法字符' }
          }
          if (input.customText !== undefined && !custom) {
            return { ok: false, code: 'INVALID_INPUT', message: '自定义回复无效或包含非法字符' }
          }

          const answerText = choice && custom ? `${choice}\n\n${custom}` : custom || choice || ''
          if (!answerText) {
            return { ok: false, code: 'INVALID_INPUT', message: '请选择一个选项或输入回复内容' }
          }

          if (item.kind === 'bot_item') {
            // 1. Complex approvals (multi-question / multi-select) reject ALL direct submissions including customText!
            if (item.requiresManualReview || isComplexDecisionSet(item.decisions)) {
              return {
                ok: false,
                code: 'MANUAL_REVIEW_REQUIRED',
                message: '该事项包含多题或多选决策，禁止快捷或自定义直发，请点击「原对话」完整作答'
              }
            }

            // 2. Enforce mandatory strict binding fields on bot_item approvals
            const reqUid = validateSafeId(input.itemUid)
            const hasNum = isNonNegSafeInt(input.itemNumber)
            const reqBotName = validateSafeId(input.botName)
            const reqEventId = validateSafeId(input.expectedEventId)
            const hasVersion = isNonNegSafeInt(input.expectedVersion)
            const hasQuestionIndex = isNonNegSafeInt(input.questionIndex)

            if (
              (!reqUid && !hasNum) ||
              !reqBotName ||
              !reqEventId ||
              !hasVersion ||
              !hasQuestionIndex
            ) {
              return {
                ok: false,
                code: 'INVALID_BINDING',
                message: '审批请求缺少必需的绑定字段，已拒绝提交'
              }
            }

            // Option approval MUST carry BOTH choiceIndex AND choiceLabel (never fall back to text-only match)
            if (hasChoiceInput || !custom) {
              if (!isNonNegSafeInt(input.choiceIndex) || !choice) {
                return {
                  ok: false,
                  code: 'INVALID_BINDING',
                  message: '单选审批必须携带完整的选项索引与选项文案'
                }
              }
            }

            // Match against current snapshot item first
            if (
              (item.itemUid && reqUid !== item.itemUid) ||
              (item.itemNumber !== undefined && hasNum && input.itemNumber !== item.itemNumber) ||
              reqBotName !== item.botName ||
              (item.eventId && reqEventId !== item.eventId) ||
              (item.itemVersion !== undefined && input.expectedVersion !== item.itemVersion) ||
              (input.versionKey !== undefined && input.versionKey !== item.versionKey)
            ) {
              void triggerPostMutationRefresh()
              return {
                ok: false,
                code: 'BINDING_MISMATCH',
                message: '审批目标或版本与当前状态不一致，已取消提交并刷新列表'
              }
            }

            if (!item.itemUid || !item.sessionId) {
              return {
                ok: false,
                code: 'INVALID_BINDING',
                message: '缺少审批事项 UID 或关联对话 ID，请前往原对话处理'
              }
            }

            // 3. Live `showBotItem` re-verification right before sending
            const liveRes = await cli.showBotItem(item.itemUid)
            if (context?.signal?.aborted) {
              return { ok: false, code: 'ABORTED', message: '请求已取消' }
            }
            if (!liveRes.ok || !liveRes.item || liveRes.degraded || liveRes.partial) {
              void triggerPostMutationRefresh()
              return {
                ok: false,
                code: 'VERIFY_FAILED',
                message: '无法实时核对审批状态或核验结果降级，已阻止发送并刷新列表'
              }
            }

            const liveItem = liveRes.item
            const liveSnoozed =
              typeof liveItem.snoozedUntil === 'number' && liveItem.snoozedUntil > nowFn()
            const liveUid = validateSafeId(liveItem.uid)
            const liveChatId = bareSessionId(liveItem.chat?.id)
            const liveOwnerName = validateSafeId(liveItem.owner?.name)
            const liveOwnerBotId = validateSafeId(liveItem.owner?.botId)
            const liveVersionValid = isNonNegSafeInt(liveItem.version)
            const liveQuestionEventId = validateSafeId(
              liveItem.question?.eventId || liveItem.lastEventId
            )
            const liveLastEventId = validateSafeId(liveItem.lastEventId)

            const ownerMatches =
              Boolean(liveOwnerName && liveOwnerName === reqBotName) &&
              (!item.botId || !liveOwnerBotId || liveOwnerBotId === item.botId)

            const lastEventMatches =
              input.expectedLastEventId !== undefined
                ? Boolean(liveLastEventId && liveLastEventId === input.expectedLastEventId)
                : item.lastEventId
                  ? Boolean(liveLastEventId && liveLastEventId === item.lastEventId)
                  : true

            if (
              !isNeedsYouStatus(liveItem.status) ||
              liveSnoozed ||
              !liveUid ||
              liveUid !== item.itemUid ||
              !isNonNegSafeInt(liveItem.number) ||
              (item.itemNumber !== undefined && liveItem.number !== item.itemNumber) ||
              !ownerMatches ||
              !liveChatId ||
              liveChatId !== item.sessionId ||
              !liveVersionValid ||
              liveItem.version !== input.expectedVersion ||
              !liveQuestionEventId ||
              liveQuestionEventId !== reqEventId ||
              !lastEventMatches
            ) {
              void triggerPostMutationRefresh()
              return {
                ok: false,
                code: 'ITEM_CHANGED',
                message: '该审批事项状态、版本或归属已变更，已取消发送并刷新列表'
              }
            }

            const liveDecisions = parseDecisions(liveItem)
            if (isComplexDecisionSet(liveDecisions)) {
              void triggerPostMutationRefresh()
              return {
                ok: false,
                code: 'MANUAL_REVIEW_REQUIRED',
                message: '该事项包含多题或多选决策，禁止快捷或自定义直发，请点击「原对话」完整作答'
              }
            }

            if (hasChoiceInput || !custom) {
              const qIdx = input.questionIndex as number
              const cIdx = input.choiceIndex as number
              const targetGroup = liveDecisions[qIdx]
              const targetOption = targetGroup?.options?.[cIdx]
              if (!targetGroup || !targetOption || targetOption.label !== choice) {
                void triggerPostMutationRefresh()
                return {
                  ok: false,
                  code: 'OPTION_MISMATCH',
                  message: '审批问题或选项索引与最新内容不匹配，已取消发送并刷新列表'
                }
              }
            } else if (liveDecisions.length > 0 && !liveDecisions[input.questionIndex as number]) {
              void triggerPostMutationRefresh()
              return {
                ok: false,
                code: 'OPTION_MISMATCH',
                message: '审批问题索引无效，已取消发送并刷新列表'
              }
            }
          } else {
            // agent_blocked: require non-empty expectedUpdatedAt AND versionKey matching both lastSnapshot and live agent
            if (!item.canQuickReply) {
              return {
                ok: false,
                code: 'TERMINAL_UNSUPPORTED',
                message: '终端类或缺少时间戳的阻塞会话不支持快捷发送，请点击「原对话」手动处理'
              }
            }
            const reqVersionKey = validateSafeId(input.versionKey)
            const hasExpectedUpdatedAt =
              typeof input.expectedUpdatedAt === 'number' &&
              Number.isFinite(input.expectedUpdatedAt) &&
              input.expectedUpdatedAt > 0
            if (!reqVersionKey || !hasExpectedUpdatedAt) {
              return {
                ok: false,
                code: 'INVALID_BINDING',
                message: '阻塞会话审批缺少必需的 expectedUpdatedAt 或 versionKey 绑定字段'
              }
            }
            if (
              input.expectedUpdatedAt !== item.waitingSince ||
              reqVersionKey !== item.versionKey
            ) {
              void triggerPostMutationRefresh()
              return {
                ok: false,
                code: 'ITEM_CHANGED',
                message: '会话状态已变更，已取消发送并刷新列表'
              }
            }

            const liveAgents = await cli.listAgents()
            if (context?.signal?.aborted) {
              return { ok: false, code: 'ABORTED', message: '请求已取消' }
            }
            // Reject if live agent list failed, truncated, degraded, or partial!
            if (
              !liveAgents.ok ||
              liveAgents.truncated ||
              liveAgents.degraded ||
              liveAgents.partial
            ) {
              void triggerPostMutationRefresh()
              return {
                ok: false,
                code: 'VERIFY_FAILED',
                message: '实时核对会话列表不完整或已降级，已阻止发送并刷新列表'
              }
            }
            const liveAgent = liveAgents.data.find(
              (a) => bareSessionId(a.orcaSessionId) === bareSessionId(item.sessionId)
            )
            const liveState = (liveAgent?.state || liveAgent?.mainAgentState || '').toLowerCase()
            const hasValidLiveUpdatedAt =
              typeof liveAgent?.updatedAt === 'number' &&
              Number.isFinite(liveAgent.updatedAt) &&
              liveAgent.updatedAt > 0
            if (
              !liveAgent ||
              !hasValidLiveUpdatedAt ||
              (liveState !== 'blocked' && liveState !== 'waiting') ||
              liveAgent.updatedAt !== input.expectedUpdatedAt ||
              `${liveState}:${Math.floor(liveAgent.updatedAt as number)}` !== reqVersionKey
            ) {
              void triggerPostMutationRefresh()
              return {
                ok: false,
                code: 'ITEM_CHANGED',
                message: '该会话已不再等待确认或状态/时间戳不匹配，已取消发送并刷新列表'
              }
            }
          }

          // Synchronous pre-dispatch / pre-spawn re-verification against the CURRENT latest `lastSnapshot`
          // Executed both right before enqueuing AND again inside `beforeSpawn` after acquiring the CLI
          // semaphore slot right before `execFile`, eliminating the queue-wait TOCTOU window.
          const verifyDispatchState = (): { code: string; message: string } | null => {
            if (context?.signal?.aborted) {
              return { code: 'ABORTED', message: '请求已取消' }
            }
            const latestSnap = lastSnapshot
            if (!latestSnap || latestSnap.stale) {
              return {
                code: 'SNAPSHOT_STALE',
                message: '核验期间数据已进入降级模式，已阻止发送'
              }
            }
            const latestItem = latestSnap.approvals.find((a) => a.id === item.id)
            if (
              !latestItem ||
              latestItem.kind !== item.kind ||
              latestItem.versionKey !== item.versionKey ||
              latestItem.sessionId !== item.sessionId ||
              latestItem.botName !== item.botName ||
              latestItem.botId !== item.botId ||
              latestItem.itemUid !== item.itemUid ||
              latestItem.itemNumber !== item.itemNumber ||
              latestItem.requiresManualReview ||
              latestItem.canQuickReply === false ||
              isComplexDecisionSet(latestItem.decisions)
            ) {
              return {
                code: 'ITEM_CHANGED',
                message: '审批期间事项已更新、移除或变为复杂决策，已中止发送，请重新核对'
              }
            }
            if (isApprovalAnswered(state, item.id, item.versionKey, nowFn())) {
              return {
                code: 'ALREADY_ANSWERED',
                message: '该审批版本已提交，请勿重复操作'
              }
            }
            return null
          }

          const preCheckFailure = verifyDispatchState()
          if (preCheckFailure) {
            if (preCheckFailure.code === 'ITEM_CHANGED') {
              void triggerPostMutationRefresh()
            }
            return {
              ok: false,
              code: preCheckFailure.code,
              message: preCheckFailure.message
            }
          }

          if (!item.sessionId) {
            return {
              ok: false,
              code: 'NO_CHAT_SESSION',
              message: '未能找到可回传的对话会话，请点击「原对话」处理'
            }
          }

          const payloadText =
            item.kind === 'bot_item' && item.itemNumber
              ? `[审批决策 · 事项 #${item.itemNumber}「${item.title}」]\n${answerText}`
              : answerText

          let preSpawnFailure: { code: string; message: string } | null = null
          const sent = await cli.sendChatReply(item.sessionId, payloadText, item.botName, {
            beforeSpawn: () => {
              const failure = verifyDispatchState()
              if (failure) {
                preSpawnFailure = failure
                return failure.message
              }
              return null
            }
          })
          if (!sent.ok) {
            if (preSpawnFailure) {
              const fail = preSpawnFailure as { code: string; message: string }
              if (fail.code === 'ITEM_CHANGED') {
                void triggerPostMutationRefresh()
              }
              return {
                ok: false,
                code: fail.code,
                message: fail.message
              }
            }
            if (sent.status === 'outcome_unknown') {
              scheduleRefresh(1500)
              return {
                ok: false,
                code: 'OUTCOME_UNKNOWN',
                message:
                  sent.error ||
                  '连接中断或结果未知；为避免重复发送未自动重试，请前往原对话核对'
              }
            }
            return {
              ok: false,
              code: sent.code || 'SEND_FAILED',
              message: sent.error || '发送审批决策失败'
            }
          }

          // Accepted! Record immediately in answered state, evict ONLY the exact versionKey, and broadcast NOW
          const answeredAt = nowFn()
          const next = markApprovalAnswered(state, item.id, {
            at: answeredAt,
            versionKey: item.versionKey,
            answerText,
            title: item.title,
            sourceName: item.sourceName,
            botId: item.botId,
            botName: item.botName,
            workspaceId: item.workspaceId,
            workspaceKey: item.workspaceKey,
            agent: item.agent,
            itemNumber: item.itemNumber,
            sessionId: item.sessionId
          })
          await saveState(next)

          if (lastSnapshot) {
            const nextApprovals = lastSnapshot.approvals.filter(
              (a) => !(a.id === item.id && a.versionKey === item.versionKey)
            )
            const optimisticRunning =
              item.kind === 'bot_item' && item.itemUid
                ? [
                    {
                      id: `answering:${item.itemUid}`,
                      sessionId: item.sessionId,
                      kind: 'bot_item' as const,
                      title: item.title,
                      sourceName: item.sourceName,
                      sourceKind: 'bot' as const,
                      botId: item.botId,
                      botName: item.botName,
                      workspaceKey: item.workspaceKey,
                      agent: item.agent,
                      statusText: `已提交决策，等待 ${item.sourceName} 处理`,
                      startedAt: answeredAt
                    },
                    ...lastSnapshot.running
                  ]
                : lastSnapshot.running
            const optimisticSnapshot: TriageSnapshot = {
              ...lastSnapshot,
              approvals: nextApprovals,
              running: optimisticRunning,
              counts: {
                ...lastSnapshot.counts,
                approvals: nextApprovals.length,
                running: optimisticRunning.length
              }
            }
            lastSnapshot = enforceSnapshotBudget(optimisticSnapshot, MAX_RPC_BYTES)
            if (lastGoodSnapshot) {
              lastGoodSnapshot = enforceSnapshotBudget(optimisticSnapshot, MAX_STORAGE_BYTES)
            }
            await updateStatusBar(lastSnapshot)
            broadcastSnapshot(lastSnapshot)
          }

          await triggerPostMutationRefresh()
          return {
            ok: true,
            message: `已提交给 ${item.sourceName}（已受理，等待状态更新）`
          }
        })
      }
    )
  )

  disposables.push(
    orca.panels.handle('triage.snooze', async (input): Promise<ActionResult> => {
      const safeId = validateSafeId(input?.id)
      if (!safeId) return { ok: false, code: 'INVALID_INPUT', message: '无效的审批项 ID' }

      return withActionLock(`action:${safeId}`, async () => {
        await ensureStateLoaded()
        const current = lastSnapshot ?? (await refresh({ broadcast: false }))
        const item = current.approvals.find((a) => a.id === safeId)
        if (!item) {
          return { ok: false, code: 'ITEM_NOT_FOUND', message: '未找到该审批项' }
        }
        const now = nowFn()
        const rawDuration =
          typeof input.durationMs === 'number' && Number.isFinite(input.durationMs)
            ? input.durationMs
            : 3600_000
        const duration = Math.max(5 * 60 * 1000, Math.min(30 * 24 * 3600 * 1000, rawDuration))
        const next = markApprovalSnoozed(state, item.id, {
          at: now,
          until: now + duration,
          versionKey: item.versionKey,
          title: item.title,
          sourceName: item.sourceName,
          botId: item.botId,
          botName: item.botName,
          workspaceId: item.workspaceId,
          workspaceKey: item.workspaceKey,
          agent: item.agent,
          itemNumber: item.itemNumber,
          sessionId: item.sessionId
        })
        await saveState(next)
        await triggerPostMutationRefresh()
        return {
          ok: true,
          message: '已延后提醒',
          undoId: item.id,
          undoLabel: item.title
        }
      })
    })
  )

  disposables.push(
    orca.panels.handle('triage.open', async (input): Promise<ActionResult> => {
      const safeId = validateSafeId(input?.id)
      if (!safeId) return { ok: false, code: 'INVALID_INPUT', message: '无效的条目 ID' }

      await ensureStateLoaded()
      const current = lastSnapshot ?? (await refresh({ broadcast: false }))

      let botName: string | undefined
      let sessionId: string | undefined
      let terminalId: string | undefined
      let paneKey: string | undefined
      let workspaceId: string | undefined
      let seenSignature: string | undefined

      if (input.kind === 'approval') {
        const item = current.approvals.find((a) => a.id === safeId)
        if (item) {
          botName = item.botName
          sessionId = item.sessionId
          terminalId = item.terminalId
          paneKey = item.paneKey
          workspaceId = item.workspaceId
          seenSignature = item.versionKey
        }
      } else if (input.kind === 'review') {
        const item = current.reviews.find((r) => r.id === safeId)
        if (item) {
          botName = item.botName
          sessionId = item.sessionId
          terminalId = item.terminalId
          paneKey = item.paneKey
          workspaceId = item.workspaceId
          seenSignature = item.signature
        }
      } else if (input.kind === 'running') {
        const item = current.running.find((r) => r.id === safeId)
        if (item) {
          botName = item.botName
          sessionId = item.sessionId
          terminalId = item.terminalId
          paneKey = item.paneKey
          workspaceId = item.workspaceId
        }
      } else if (input.kind === 'archived') {
        const item = current.archived.find((a) => a.id === safeId)
        if (item) {
          botName = item.botName
          sessionId = item.sessionId
          workspaceId = item.workspaceId
        }
      }

      if (seenSignature) {
        await saveState(markSeen(state, safeId, seenSignature, nowFn()))
      }

      let ok = false
      let error: string | undefined

      if (botName && sessionId) {
        const res = await cli.openBotChat(botName, sessionId, true)
        ok = res.ok
        error = res.error
      } else if (terminalId && orca.host.has('terminal.focus')) {
        try {
          const res = await orca.host.call('terminal.focus', { terminalId })
          ok = Boolean(res.focused)
        } catch {
          error = '聚焦终端失败'
        }
      } else if (paneKey) {
        const res = await cli.switchTerminalByPaneKey(paneKey)
        ok = res.ok
        error = res.error
      }

      if (!ok && workspaceId && orca.host.has('workspace.open')) {
        try {
          await orca.host.call('workspace.open', { workspaceId })
          ok = true
          error = undefined
        } catch {
          error = '打开工作区失败'
        }
      }

      await triggerPostMutationRefresh()
      return {
        ok,
        ...(ok ? {} : { message: error || '未能定位原对话，请手动切换' })
      }
    })
  )

  disposables.push(
    orca.panels.handle('triage.complete', async (input): Promise<ActionResult> => {
      const safeId = validateSafeId(input?.id)
      if (!safeId) return { ok: false, code: 'INVALID_INPUT', message: '无效的条目 ID' }

      return withActionLock(`action:${safeId}`, async () => {
        await ensureStateLoaded()
        const current = lastSnapshot ?? (await refresh({ broadcast: false }))
        const item = current.reviews.find((r) => r.id === safeId)
        if (!item) {
          return { ok: false, code: 'ITEM_NOT_FOUND', message: '该条待验收已处理' }
        }

        const next = markReviewArchived(state, item.id, {
          at: nowFn(),
          signature: item.signature,
          title: item.title,
          sourceName: item.sourceName,
          botId: item.botId,
          botName: item.botName,
          workspaceId: item.workspaceId,
          workspaceKey: item.workspaceKey,
          agent: item.agent,
          sessionId: item.sessionId,
          preview: item.summary
        })
        await saveState(next)
        await triggerPostMutationRefresh()
        return {
          ok: true,
          message: '已归档',
          undoId: item.id,
          undoLabel: item.title
        }
      })
    })
  )

  disposables.push(
    orca.panels.handle('triage.restore', async (input): Promise<ActionResult> => {
      const safeId = validateSafeId(input?.id)
      if (!safeId) return { ok: false, code: 'INVALID_INPUT', message: '无效的条目 ID' }

      return withActionLock(`action:${safeId}`, async () => {
        await ensureStateLoaded()
        const next = restoreItem(state, safeId, nowFn())
        await saveState(next)
        await triggerPostMutationRefresh()
        return { ok: true, message: '已恢复到待处理' }
      })
    })
  )

  disposables.push(
    orca.panels.handle(
      'triage.reply',
      async (input, context?: PanelRequestContext): Promise<ActionResult> => {
        if (context?.signal?.aborted) {
          return { ok: false, code: 'ABORTED', message: '请求已取消' }
        }
        const safeId = validateSafeId(input?.id)
        const safeText = validateMessageText(input?.text)
        if (!safeId) return { ok: false, code: 'INVALID_INPUT', message: '无效的对话 ID' }
        if (!safeText) {
          return { ok: false, code: 'INVALID_INPUT', message: '请输入有效回复内容（禁止控制字符）' }
        }

        return withActionLock(`action:${safeId}`, async () => {
          await ensureStateLoaded()
          const current = lastSnapshot ?? (await refresh({ broadcast: false }))
          if (current.stale) {
            return {
              ok: false,
              code: 'SNAPSHOT_STALE',
              message: '当前处于数据降级状态，已暂停内联发送，请刷新恢复后再试'
            }
          }
          if (context?.signal?.aborted) {
            return { ok: false, code: 'ABORTED', message: '请求已取消' }
          }

          const item = current.reviews.find((r) => r.id === safeId)
          if (!item) return { ok: false, code: 'ITEM_NOT_FOUND', message: '未找到目标对话' }

          if (item.kind !== 'chat' || !item.canReply) {
            return {
              ok: false,
              code: 'TERMINAL_UNSUPPORTED',
              message: '终端类会话仅支持跳转聚焦终端，请点击「原对话」回复'
            }
          }

          let preSpawnReplyFailure: { code: string; message: string } | null = null
          const verifyReplyState = (): { code: string; message: string } | null => {
            if (context?.signal?.aborted) {
              return { code: 'ABORTED', message: '请求已取消' }
            }
            const latestSnap = lastSnapshot
            if (!latestSnap || latestSnap.stale) {
              return {
                code: 'SNAPSHOT_STALE',
                message: '当前处于数据降级状态，已暂停内联发送，请刷新恢复后再试'
              }
            }
            const latestReview = latestSnap.reviews.find((r) => r.id === item.id)
            if (
              !latestReview ||
              latestReview.signature !== item.signature ||
              latestReview.sessionId !== item.sessionId ||
              latestReview.kind !== 'chat' ||
              !latestReview.canReply
            ) {
              return {
                code: 'ITEM_CHANGED',
                message: '对话状态已更新，已中止发送，请重新核对'
              }
            }
            return null
          }

          const sent = await cli.sendChatReply(item.sessionId, safeText, item.botName, {
            beforeSpawn: () => {
              const failure = verifyReplyState()
              if (failure) {
                preSpawnReplyFailure = failure
                return failure.message
              }
              return null
            }
          })
          if (!sent.ok) {
            if (preSpawnReplyFailure) {
              const fail = preSpawnReplyFailure as { code: string; message: string }
              return { ok: false, code: fail.code, message: fail.message }
            }
            if (sent.status === 'outcome_unknown') {
              scheduleRefresh(1500)
              return {
                ok: false,
                code: 'OUTCOME_UNKNOWN',
                message:
                  sent.error ||
                  '连接中断或结果未知；为避免重复发送未自动重试，请前往原对话核对'
              }
            }
            return {
              ok: false,
              code: sent.code || 'SEND_FAILED',
              message: sent.error || '发送回复失败'
            }
          }

          const next = markReviewReplied(state, item.id, {
            at: nowFn(),
            signature: item.signature,
            text: safeText,
            title: item.title,
            sourceName: item.sourceName,
            botId: item.botId,
            botName: item.botName,
            workspaceId: item.workspaceId,
            workspaceKey: item.workspaceKey,
            agent: item.agent,
            sessionId: item.sessionId
          })
          await saveState(next)
          await triggerPostMutationRefresh()
          return { ok: true, message: '已发送（已受理，移入进行中）' }
        })
      }
    )
  )

  disposables.push(
    orca.panels.handle('triage.readFull', async (input) => {
      await ensureStateLoaded()
      if (!lastSnapshot) {
        await refresh({ broadcast: false })
      }

      const expectedVersion =
        input?.versionKey !== undefined ? validateSafeId(input.versionKey) : undefined
      if (input?.versionKey !== undefined && !expectedVersion) {
        return { ok: false, text: '', error: '无效的版本标识' }
      }

      if (input?.itemUid) {
        const safeUid = validateSafeId(input.itemUid)
        const target = safeUid ? findApprovalByUidInSnapshot(safeUid) : null
        if (!safeUid || !target) {
          return { ok: false, text: '', error: '目标事项不在当前允许范围内' }
        }
        if (expectedVersion !== undefined && target.versionKey !== expectedVersion) {
          void triggerPostMutationRefresh()
          return { ok: false, text: '', error: '该事项已更新，请刷新后查看最新详情' }
        }
        const res = await cli.showBotItem(safeUid)
        if (!res.ok || !res.item) {
          return { ok: false, text: '', error: res.error || '读取详情失败' }
        }
        const liveVersionKey = buildBotItemVersionKey(res.item)
        const postTarget = findApprovalByUidInSnapshot(safeUid)
        if (
          expectedVersion !== undefined &&
          (liveVersionKey !== expectedVersion || !postTarget || postTarget.versionKey !== expectedVersion)
        ) {
          void triggerPostMutationRefresh()
          return { ok: false, text: '', error: '该事项已更新，请刷新后查看最新详情' }
        }
        const full = cleanFullReplyText(
          res.item.question?.text || res.item.description || res.item.question?.gist || ''
        )
        return { ok: true, text: full || '暂无更多详情。' }
      }

      const safeSid = validateSafeId(input?.sessionId)
      if (!safeSid) {
        return { ok: false, text: '', error: '缺少有效的会话 ID' }
      }
      const currentVersion = findSnapshotVersionForSession(safeSid)
      if (currentVersion === null) {
        return { ok: false, text: '', error: '目标会话不在当前允许范围内' }
      }
      if (expectedVersion !== undefined && currentVersion !== expectedVersion) {
        void triggerPostMutationRefresh()
        return { ok: false, text: '', error: '该对话已更新，请刷新后查看最新正文' }
      }
      const replyRes = await cli.readLatestReply(safeSid)
      const postVersion = findSnapshotVersionForSession(safeSid)
      if (expectedVersion !== undefined && postVersion !== expectedVersion) {
        void triggerPostMutationRefresh()
        return { ok: false, text: '', error: '该对话已更新，请刷新后查看最新正文' }
      }
      return toPlainJson(replyRes)
    })
  )

  disposables.push(
    orca.panels.handle('triage.setThemeMode', async (input) => {
      const mode = input?.mode === 'light' || input?.mode === 'dark' ? input.mode : 'auto'
      try {
        await orca.settings.set('themeMode', mode)
        return { ok: true, mode }
      } catch {
        return { ok: false, mode }
      }
    })
  )

  disposables.push(
    orca.commands.register('refresh', async () => {
      const snap = await refresh({ broadcast: true })
      return `Triage 已刷新：待审批 ${snap.counts.approvals} · 待验收 ${snap.counts.reviews} · 进行中 ${snap.counts.running}`
    })
  )

  disposables.push(
    orca.events.on('agent.status.changed', () => {
      scheduleRefresh(400)
    })
  )
  disposables.push(
    orca.events.on('workspace.changed', () => {
      scheduleRefresh(400)
    })
  )

  if (enablePolling) {
    pollTimer = setInterval(() => {
      if (!disposed) {
        void refresh({ broadcast: true }).catch(() => {
          orca.log('periodic poll refresh failed')
        })
      }
    }, pollIntervalMs)
  }

  void refresh({ broadcast: true }).catch(() => {
    orca.log('initial refresh failed')
  })

  function dispose(): void {
    if (disposed) return
    disposed = true
    if (pollTimer) {
      clearInterval(pollTimer)
      pollTimer = null
    }
    if (debounceTimer) {
      clearTimeout(debounceTimer)
      debounceTimer = null
    }
    for (const d of disposables.splice(0, disposables.length)) {
      safeDispose(d)
    }
    try {
      cli.dispose?.()
    } catch {
      // Ignore CLI disposal error
    }
  }

  return { refresh, dispose }
}

export default function activate(orca: OrcaWorkerApi): void {
  if (activeRuntime) {
    activeRuntime.dispose()
    activeRuntime = null
  }
  activeRuntime = createWorkerRuntime(orca)
}

export function deactivate(): void {
  if (activeRuntime) {
    activeRuntime.dispose()
    activeRuntime = null
  }
}
