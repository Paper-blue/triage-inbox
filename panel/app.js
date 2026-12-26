/* Orca Triage panel UI controller — zero external dependencies, keyboard-first */
;(function () {
  'use strict'

  const MAX_DETAIL_CACHE = 50
  const TIME_WINDOWS = [
    { key: 'all', label: '全部', ms: null },
    { key: '24h', label: '24h', ms: 24 * 60 * 60 * 1000 },
    { key: '3d', label: '3天', ms: 3 * 24 * 60 * 60 * 1000 },
    { key: '7d', label: '7天', ms: 7 * 24 * 60 * 60 * 1000 },
    { key: '30d', label: '30天', ms: 30 * 24 * 60 * 60 * 1000 }
  ]
  const TIME_WINDOW_MAP = Object.create(null)
  for (const tw of TIME_WINDOWS) {
    TIME_WINDOW_MAP[tw.key] = tw
  }

  const state = {
    snapshot: null,
    loading: true,
    refreshing: false,
    error: null,
    tab: 'inbox', // 'inbox' | 'running' | 'archived'
    workspaceFilter: 'all', // 'all' | 'focused' | workspaceKey
    timeWindow: 'all', // 'all' | '24h' | '3d' | '7d' | '30d'
    timeWindowUserChanged: false,
    timeWindowFromSettings: false,
    showFilterBar: false,
    showShortcuts: false,
    runningDrawerOpen: false,
    /** All per-card UI states are bound by composite version key `${kind}:${id}:${versionKey}` */
    selectedKey: null,
    openComposerKey: null,
    composerDrafts: Object.create(null),
    composerContexts: Object.create(null), // vKey -> { hasQuestions, questionText?, multi?, fingerprint }
    decisionSelections: Object.create(null), // vKey -> { [qIdx]: { questionText, multi, choices: [{ index, label }] } }
    openSnoozeKey: null,
    expandedFullKeys: new Set(),
    detailCache: new Map(), // vKey -> { loading, text, error } (bounded to MAX_DETAIL_CACHE)
    knownVersions: new Map(), // `${kind}:${id}` -> versionKey
    busyIds: new Set(),
    toastTimer: null,
    scopeInitialized: false
  }

  const dom = {
    countInbox: document.getElementById('count-inbox'),
    countRunning: document.getElementById('count-running'),
    filterBtn: document.getElementById('btn-filter'),
    filterDot: document.getElementById('filter-dot'),
    shortcutsBtn: document.getElementById('btn-shortcuts'),
    refreshBtn: document.getElementById('btn-refresh'),
    filterBar: document.getElementById('filter-bar'),
    shortcutsPopover: document.getElementById('shortcuts-popover'),
    banner: document.getElementById('banner'),
    content: document.getElementById('content'),
    runningBar: document.getElementById('running-bar'),
    toast: document.getElementById('toast'),
    tabButtons: Array.from(document.querySelectorAll('.seg-btn'))
  }

  const cleanupFns = []

  function addTrackedListener(target, type, handler) {
    if (!target || typeof target.addEventListener !== 'function') return
    target.addEventListener(type, handler)
    cleanupFns.push(() => {
      if (typeof target.removeEventListener === 'function') {
        target.removeEventListener(type, handler)
      }
    })
  }

  function escapeHtml(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;')
  }

  function safeNonNegInt(val) {
    return typeof val === 'number' && Number.isSafeInteger(val) && val >= 0 ? val : null
  }

  function safeCount(val) {
    const n = safeNonNegInt(val)
    return n === null ? 0 : n
  }

  function isSafeExternalUrl(raw) {
    if (typeof raw !== 'string' || !raw.trim()) return false
    try {
      const parsed = new URL(raw.trim())
      return parsed.protocol === 'http:' || parsed.protocol === 'https:'
    } catch {
      return false
    }
  }

  function isSnapshotStale() {
    return Boolean(state.error || state.snapshot?.stale)
  }

  function isSendBlocked() {
    return isSnapshotStale() || state.refreshing
  }

  function itemVersionOf(kind, item) {
    if (!item) return ''
    if (kind === 'approval') return String(item.versionKey ?? '')
    if (kind === 'review') return String(item.signature ?? '')
    if (kind === 'running') return String(item.startedAt ?? '')
    return String(item.archivedAt ?? '')
  }

  function makeCompositeKey(kind, item) {
    return `${kind}:${item.id}:${itemVersionOf(kind, item)}`
  }

  function setDetailCache(key, entry) {
    if (state.detailCache.has(key)) {
      state.detailCache.delete(key)
    }
    while (state.detailCache.size >= MAX_DETAIL_CACHE) {
      const oldestKey = state.detailCache.keys().next().value
      if (oldestKey === undefined) break
      state.detailCache.delete(oldestKey)
    }
    state.detailCache.set(key, entry)
  }

  function formatRelTime(ts, prefix) {
    if (!ts || typeof ts !== 'number' || !Number.isFinite(ts)) return ''
    const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000))
    let label
    if (diffSec < 60) label = '刚刚'
    else if (diffSec < 3600) label = `${Math.floor(diffSec / 60)}m`
    else if (diffSec < 86400) label = `${Math.floor(diffSec / 3600)}h`
    else label = `${Math.floor(diffSec / 86400)}d`
    return prefix ? `${prefix} ${label}` : label
  }

  function formatUntil(ts) {
    if (!ts || typeof ts !== 'number' || !Number.isFinite(ts)) return ''
    const diffMin = Math.max(1, Math.round((ts - Date.now()) / 60000))
    if (diffMin < 60) return `${diffMin} 分钟后恢复`
    if (diffMin < 24 * 60) return `${Math.round(diffMin / 60)} 小时后恢复`
    return `${Math.round(diffMin / (24 * 60))} 天后恢复`
  }

  function getActiveWorkspaceKey() {
    if (state.workspaceFilter === 'all') return null
    if (state.workspaceFilter === 'focused') {
      return state.snapshot?.focusedWorkspaceKey ?? null
    }
    return state.workspaceFilter
  }

  function parseTimeWindow(val) {
    return typeof val === 'string' && Object.prototype.hasOwnProperty.call(TIME_WINDOW_MAP, val)
      ? val
      : null
  }

  function getTimeWindowMeta(key) {
    return TIME_WINDOW_MAP[key] || TIME_WINDOW_MAP.all
  }

  function getItemTimestampForTimeWindow(item, kind) {
    if (!item || typeof item !== 'object') return null
    if (kind === 'archived') {
      if (typeof item.archivedAt === 'number' && Number.isFinite(item.archivedAt)) {
        return item.archivedAt
      }
      if (typeof item.updatedAt === 'number' && Number.isFinite(item.updatedAt)) {
        return item.updatedAt
      }
      return null
    }
    if (typeof item.updatedAt === 'number' && Number.isFinite(item.updatedAt)) {
      return item.updatedAt
    }
    return null
  }

  function filterByTimeWindow(list, kind) {
    if (!Array.isArray(list)) return []
    // Approvals and Running are NEVER hidden by the time window filter.
    if (kind !== 'review' && kind !== 'archived') return list
    const meta = getTimeWindowMeta(state.timeWindow)
    if (!meta || meta.ms === null) return list
    const cutoff = Date.now() - meta.ms
    return list.filter((item) => {
      const ts = getItemTimestampForTimeWindow(item, kind)
      return ts !== null && ts >= cutoff
    })
  }

  function pruneHiddenActiveOverlays() {
    if (!state.openComposerKey && !state.openSnoozeKey) return
    const visibleKeys = new Set(getVisibleEntries().map((e) => e.vKey))
    if (state.openComposerKey && !visibleKeys.has(state.openComposerKey)) {
      state.openComposerKey = null
    }
    if (state.openSnoozeKey && !visibleKeys.has(state.openSnoozeKey)) {
      state.openSnoozeKey = null
    }
  }

  function setTimeWindow(nextWindow, options) {
    const valid = parseTimeWindow(nextWindow) || 'all'
    const persist = !options || options.persist !== false
    const fromUser = !options || options.fromUser !== false
    if (fromUser) state.timeWindowUserChanged = true
    if (state.timeWindow === valid) return
    state.timeWindow = valid
    pruneHiddenActiveOverlays()
    ensureValidSelection()
    render()
    if (persist && typeof window.orca !== 'undefined' && window.orca?.plugin?.request) {
      void Promise.resolve(
        window.orca.plugin.request('triage.setTimeWindow', { window: valid })
      ).catch(() => {
        // Non-fatal preference persistence failure
      })
    }
  }

  function filterByScope(list) {
    if (!Array.isArray(list)) return []
    const key = getActiveWorkspaceKey()
    if (!key) return list
    return list.filter((item) => item && item.workspaceKey === key)
  }

  function getVisibleEntries() {
    if (!state.snapshot) return []
    if (state.tab === 'inbox') {
      const approvals = filterByScope(state.snapshot.approvals).map((item) => ({
        kind: 'approval',
        item,
        vKey: makeCompositeKey('approval', item)
      }))
      const reviews = filterByTimeWindow(filterByScope(state.snapshot.reviews), 'review').map((item) => ({
        kind: 'review',
        item,
        vKey: makeCompositeKey('review', item)
      }))
      return [...approvals, ...reviews]
    }
    if (state.tab === 'running') {
      return filterByScope(state.snapshot.running).map((item) => ({
        kind: 'running',
        item,
        vKey: makeCompositeKey('running', item)
      }))
    }
    return filterByTimeWindow(filterByScope(state.snapshot.archived), 'archived').map((item) => ({
      kind: 'archived',
      item,
      vKey: makeCompositeKey('archived', item)
    }))
  }

  function findItemInSnapshot(kind, id) {
    const snap = state.snapshot
    if (!snap) return null
    if (kind === 'approval') return (snap.approvals || []).find((a) => a.id === id) || null
    if (kind === 'review') return (snap.reviews || []).find((r) => r.id === id) || null
    if (kind === 'running') return (snap.running || []).find((r) => r.id === id) || null
    if (kind === 'archived') return (snap.archived || []).find((a) => a.id === id) || null
    return null
  }

  function ensureValidSelection() {
    const entries = getVisibleEntries()
    if (entries.length === 0) {
      state.selectedKey = null
      return
    }
    const keys = entries.map((e) => e.vKey)
    if (!state.selectedKey || !keys.includes(state.selectedKey)) {
      state.selectedKey = keys[0]
    }
  }

  function buildApprovePayload(item, extra) {
    const payload = {
      id: item.id,
      versionKey: item.versionKey
    }
    if (item.itemUid !== undefined) payload.itemUid = item.itemUid
    const num = safeNonNegInt(item.itemNumber)
    if (num !== null) payload.itemNumber = num
    if (item.botName !== undefined) payload.botName = item.botName
    if (item.eventId !== undefined) payload.expectedEventId = item.eventId
    if (item.lastEventId !== undefined) payload.expectedLastEventId = item.lastEventId
    const ver = safeNonNegInt(item.itemVersion)
    if (ver !== null) payload.expectedVersion = ver
    if (item.kind === 'agent_blocked' && typeof item.waitingSince === 'number' && item.waitingSince > 0) {
      payload.expectedUpdatedAt = item.waitingSince
    }
    return Object.assign(payload, extra || {})
  }

  function isStructuredApproval(item) {
    if (!item || item.kind !== 'bot_item' || item.requiresManualReview) return false
    const decisions = Array.isArray(item.decisions) ? item.decisions : []
    return decisions.length > 1 || decisions.some((d) => Boolean(d && d.multi))
  }

  function buildApprovalDecisionContext(approval) {
    const decisions = Array.isArray(approval?.decisions) ? approval.decisions : []
    const normalized = decisions.map((d) => ({
      question: String(d?.question ?? ''),
      multi: Boolean(d?.multi)
    }))
    const first = normalized[0] || null
    return {
      hasQuestions: normalized.length > 0,
      ...(first ? { questionText: first.question, multi: first.multi } : {}),
      fingerprint: JSON.stringify(normalized)
    }
  }

  function findApprovalByVKey(vKey, snapshot) {
    const list = Array.isArray(snapshot?.approvals) ? snapshot.approvals : []
    return list.find((a) => a?.id && makeCompositeKey('approval', a) === vKey) || null
  }

  function captureComposerContextIfApproval(vKey) {
    if (!vKey || !vKey.startsWith('approval:')) return
    const approval = findApprovalByVKey(vKey, state.snapshot)
    if (!approval) return
    if (!state.composerContexts[vKey]) {
      state.composerContexts[vKey] = buildApprovalDecisionContext(approval)
    }
  }

  function clearComposerStateForKey(vKey) {
    if (state.openComposerKey === vKey) state.openComposerKey = null
    delete state.composerDrafts[vKey]
    delete state.composerContexts[vKey]
  }

  function getSelectedChoices(vKey, qIdx) {
    const map = state.decisionSelections[vKey]
    const entry = map && map[qIdx]
    if (!entry || !Array.isArray(entry.choices)) return []
    return entry.choices
  }

  function getSelectedIndices(vKey, qIdx) {
    return getSelectedChoices(vKey, qIdx).map((c) => c.index)
  }

  function doesSelectionMatchApproval(selMap, approval) {
    if (!selMap || !approval || approval.kind !== 'bot_item') return false
    const decisions = Array.isArray(approval.decisions) ? approval.decisions : []
    for (const qKey of Object.keys(selMap)) {
      const qIdx = Number(qKey)
      const rec = selMap[qKey]
      const group = decisions[qIdx]
      if (!rec || !group || !Array.isArray(rec.choices) || rec.choices.length === 0) return false
      if (group.question !== rec.questionText) return false
      if (Boolean(group.multi) !== Boolean(rec.multi)) return false
      const opts = Array.isArray(group.options) ? group.options : []
      for (const ch of rec.choices) {
        if (!ch || !Number.isSafeInteger(ch.index) || ch.index < 0 || ch.index >= opts.length) {
          return false
        }
        if (opts[ch.index]?.label !== ch.label) return false
      }
    }
    return true
  }

  function toggleDecisionOption(vKey, item, qIdx, oIdx) {
    if (state.tab !== 'inbox' || isSendBlocked() || state.busyIds.has(item.id)) return
    const decisions = Array.isArray(item.decisions) ? item.decisions : []
    const group = decisions[qIdx]
    const opt = group && Array.isArray(group.options) ? group.options[oIdx] : null
    if (!group || !opt) return

    let map = state.decisionSelections[vKey]
    if (!map) {
      map = Object.create(null)
      state.decisionSelections[vKey] = map
    }

    const qText = String(group.question ?? '')
    const isMulti = Boolean(group.multi)
    const prevEntry = map[qIdx]
    const prevChoices =
      prevEntry &&
      prevEntry.questionText === qText &&
      Boolean(prevEntry.multi) === isMulti &&
      Array.isArray(prevEntry.choices)
        ? prevEntry.choices.slice()
        : []

    if (isMulti) {
      const pos = prevChoices.findIndex((c) => c.index === oIdx)
      if (pos >= 0) prevChoices.splice(pos, 1)
      else prevChoices.push({ index: oIdx, label: opt.label })
      prevChoices.sort((a, b) => a.index - b.index)
      if (prevChoices.length === 0) delete map[qIdx]
      else map[qIdx] = { questionText: qText, multi: true, choices: prevChoices }
    } else {
      map[qIdx] = { questionText: qText, multi: false, choices: [{ index: oIdx, label: opt.label }] }
    }

    if (Object.keys(map).length === 0) {
      delete state.decisionSelections[vKey]
    }
    render()
  }

  function clearDecisionSelections(vKey) {
    if (Object.prototype.hasOwnProperty.call(state.decisionSelections, vKey)) {
      delete state.decisionSelections[vKey]
      render()
    }
  }

  async function submitStructuredApproval(vKey, id) {
    if (state.tab !== 'inbox' || isSendBlocked() || state.busyIds.has(id)) return
    const approval = filterByScope(state.snapshot?.approvals).find(
      (a) => a.id === id && makeCompositeKey('approval', a) === vKey
    )
    const selMap = state.decisionSelections[vKey]
    if (!approval || approval.requiresManualReview || (selMap && !doesSelectionMatchApproval(selMap, approval))) {
      delete state.decisionSelections[vKey]
      render()
      showToast('该事项已更新，请重新核对')
      return
    }

    const decisions = Array.isArray(approval.decisions) ? approval.decisions : []
    if (decisions.length === 0) return

    const answers = []
    for (let qIdx = 0; qIdx < decisions.length; qIdx += 1) {
      const group = decisions[qIdx]
      const opts = Array.isArray(group?.options) ? group.options : []
      const rec = selMap && selMap[qIdx]
      const choices = rec && Array.isArray(rec.choices) ? rec.choices : []
      if (choices.length === 0) {
        showToast(decisions.length > 1 ? '请先完成全部题目的选择' : '请至少勾选一个选项')
        return
      }
      if (
        rec.questionText !== group.question ||
        Boolean(rec.multi) !== Boolean(group.multi) ||
        (!group.multi && choices.length !== 1)
      ) {
        delete state.decisionSelections[vKey]
        render()
        showToast('该事项已更新，请重新核对')
        return
      }
      const sorted = choices.slice().sort((a, b) => a.index - b.index)
      for (const ch of sorted) {
        if (!Number.isSafeInteger(ch.index) || ch.index < 0 || ch.index >= opts.length || opts[ch.index].label !== ch.label) {
          delete state.decisionSelections[vKey]
          render()
          showToast('该事项已更新，请重新核对')
          return
        }
      }
      answers.push({
        questionIndex: qIdx,
        questionText: rec.questionText,
        multi: Boolean(rec.multi),
        selectedChoiceIndices: sorted.map((c) => c.index),
        selectedChoiceLabels: sorted.map((c) => c.label)
      })
    }

    const payload = buildApprovePayload(approval, { answers })
    const res = await runAction(id, () => window.orca.plugin.request('triage.approve', payload))
    if (res?.ok) {
      delete state.decisionSelections[vKey]
      render()
    }
  }

  function showToast(message, undoId) {
    if (state.toastTimer) clearTimeout(state.toastTimer)
    dom.toast.hidden = false
    dom.toast.textContent = ''

    const textSpan = document.createElement('span')
    textSpan.className = 'toast-text'
    textSpan.textContent = String(message ?? '')
    dom.toast.appendChild(textSpan)

    if (undoId) {
      const undoBtn = document.createElement('button')
      undoBtn.type = 'button'
      undoBtn.className = 'toast-undo'
      undoBtn.setAttribute('data-action', 'undo')
      undoBtn.setAttribute('data-id', String(undoId))
      undoBtn.textContent = '撤销'
      dom.toast.appendChild(undoBtn)
    }

    state.toastTimer = setTimeout(() => {
      dom.toast.hidden = true
      state.toastTimer = null
    }, 5000)
  }

  /**
   * Detect item version transitions across refreshes so stale drafts, open composers,
   * expanded details, and selections are cleanly invalidated with a clear notice.
   */
  function reconcileVersionedState(snapshot) {
    const nextVersions = new Map()
    const collect = (kind, list) => {
      for (const item of Array.isArray(list) ? list : []) {
        if (!item?.id) continue
        nextVersions.set(`${kind}:${item.id}`, itemVersionOf(kind, item))
      }
    }
    collect('approval', snapshot?.approvals)
    collect('review', snapshot?.reviews)
    collect('running', snapshot?.running)
    collect('archived', snapshot?.archived)

    let activeItemUpdated = false

    for (const [baseKey, prevVer] of state.knownVersions.entries()) {
      const nextVer = nextVersions.get(baseKey)
      if (nextVer !== undefined && nextVer !== prevVer) {
        const oldVKey = `${baseKey}:${prevVer}`
        const hadComposer = state.openComposerKey === oldVKey
        const hadDraft = typeof state.composerDrafts[oldVKey] === 'string' && state.composerDrafts[oldVKey].length > 0
        const hadSelections = Boolean(
          state.decisionSelections[oldVKey] && Object.keys(state.decisionSelections[oldVKey]).length > 0
        )
        const hadDetail = state.expandedFullKeys.has(oldVKey)
        const hadSnooze = state.openSnoozeKey === oldVKey
        const hadSelected = state.selectedKey === oldVKey

        if (hadComposer) state.openComposerKey = null
        if (hadDraft || Object.prototype.hasOwnProperty.call(state.composerDrafts, oldVKey)) {
          delete state.composerDrafts[oldVKey]
        }
        if (Object.prototype.hasOwnProperty.call(state.composerContexts, oldVKey)) {
          delete state.composerContexts[oldVKey]
        }
        if (hadSelections || Object.prototype.hasOwnProperty.call(state.decisionSelections, oldVKey)) {
          delete state.decisionSelections[oldVKey]
        }
        if (hadDetail) state.expandedFullKeys.delete(oldVKey)
        if (hadSnooze) state.openSnoozeKey = null
        if (hadSelected) state.selectedKey = null
        state.detailCache.delete(oldVKey)

        if (hadComposer || hadDraft || hadSelections || hadDetail || hadSnooze || hadSelected) {
          activeItemUpdated = true
        }
      }
    }

    // Also prune stale keys for items no longer present in snapshot, AND verify same-vKey selections
    // against incoming questionText, multi, and picked option labels so silent content mutations never leak!
    const validVKeys = new Set()
    const approvalByVKey = new Map()
    for (const [baseKey, ver] of nextVersions.entries()) {
      validVKeys.add(`${baseKey}:${ver}`)
    }
    for (const item of Array.isArray(snapshot?.approvals) ? snapshot.approvals : []) {
      if (item?.id) approvalByVKey.set(makeCompositeKey('approval', item), item)
    }
    if (state.openComposerKey && !validVKeys.has(state.openComposerKey)) {
      state.openComposerKey = null
    }
    if (state.openSnoozeKey && !validVKeys.has(state.openSnoozeKey)) {
      state.openSnoozeKey = null
    }
    const trackedComposerKeys = new Set([
      ...Object.keys(state.composerContexts),
      ...Object.keys(state.composerDrafts),
      ...(state.openComposerKey ? [state.openComposerKey] : [])
    ])
    for (const key of trackedComposerKeys) {
      if (!validVKeys.has(key)) {
        clearComposerStateForKey(key)
        continue
      }
      if (!key.startsWith('approval:')) continue
      const storedCtx = state.composerContexts[key]
      if (!storedCtx) continue
      const nextApproval = approvalByVKey.get(key)
      const nextCtx = nextApproval ? buildApprovalDecisionContext(nextApproval) : null
      if (!nextCtx || nextCtx.fingerprint !== storedCtx.fingerprint) {
        const wasActive =
          state.openComposerKey === key ||
          (typeof state.composerDrafts[key] === 'string' && state.composerDrafts[key].length > 0)
        clearComposerStateForKey(key)
        if (wasActive) activeItemUpdated = true
      }
    }
    for (const key of Object.keys(state.decisionSelections)) {
      if (!validVKeys.has(key)) {
        delete state.decisionSelections[key]
        continue
      }
      const nextApproval = approvalByVKey.get(key)
      if (!nextApproval || !doesSelectionMatchApproval(state.decisionSelections[key], nextApproval)) {
        delete state.decisionSelections[key]
        activeItemUpdated = true
      }
    }
    for (const key of Array.from(state.expandedFullKeys)) {
      if (!validVKeys.has(key)) state.expandedFullKeys.delete(key)
    }

    state.knownVersions = nextVersions
    return activeItemUpdated
  }

  function applySnapshot(snapshot) {
    const activeItemUpdated = reconcileVersionedState(snapshot)
    state.snapshot = snapshot
    state.loading = false
    state.error = null
    if (!state.scopeInitialized && snapshot?.defaultScope === 'focused' && snapshot.focusedWorkspaceKey) {
      state.workspaceFilter = 'focused'
    }
    state.scopeInitialized = true
    if (!state.timeWindowUserChanged && !state.timeWindowFromSettings) {
      const snapWindow = parseTimeWindow(snapshot?.defaultTimeWindow)
      if (snapWindow) {
        state.timeWindow = snapWindow
      }
    }
    pruneHiddenActiveOverlays()
    ensureValidSelection()
    render()
    if (activeItemUpdated) {
      showToast('该事项已更新，请重新核对')
    }
  }

  async function requestSnapshot(force) {
    if (typeof window.orca === 'undefined' || !window.orca.plugin) return
    state.refreshing = true
    dom.refreshBtn.classList.add('is-spinning')
    render()
    try {
      const snap = await window.orca.plugin.request('triage.snapshot', { force: Boolean(force) })
      applySnapshot(snap)
    } catch {
      state.loading = false
      state.error = '无法加载收件箱数据，请点击刷新重试'
      render()
    } finally {
      state.refreshing = false
      dom.refreshBtn.classList.remove('is-spinning')
      render()
    }
  }

  async function runAction(id, fn) {
    if (id && state.busyIds.has(id)) return null
    if (id) state.busyIds.add(id)
    render()
    try {
      const res = await fn()
      if (res && !res.ok && res.message) {
        showToast(res.message)
      } else if (res?.undoId) {
        const label = res.undoLabel ? `「${String(res.undoLabel).slice(0, 18)}」` : ''
        showToast(`${res.message || '已归档'}${label}`, res.undoId)
      } else if (res?.message) {
        showToast(res.message)
      }
      return res
    } catch {
      showToast('操作失败，请稍后重试')
      return null
    } finally {
      if (id) state.busyIds.delete(id)
      render()
    }
  }

  async function toggleFullReply(kind, item, reqPayload) {
    const expectedVersion = itemVersionOf(kind, item)
    const vKey = makeCompositeKey(kind, item)

    if (state.expandedFullKeys.has(vKey)) {
      state.expandedFullKeys.delete(vKey)
      render()
      return
    }
    state.expandedFullKeys.add(vKey)

    if (!state.detailCache.has(vKey)) {
      setDetailCache(vKey, { loading: true, text: '' })
      render()
      try {
        const payload = Object.assign({}, reqPayload, { versionKey: expectedVersion })
        const res = await window.orca.plugin.request('triage.readFull', payload)
        // Drop stale async response if item disappeared or its version changed while loading!
        const liveItem = findItemInSnapshot(kind, item.id)
        if (!liveItem || itemVersionOf(kind, liveItem) !== expectedVersion) {
          state.detailCache.delete(vKey)
          state.expandedFullKeys.delete(vKey)
          render()
          return
        }
        setDetailCache(vKey, {
          loading: false,
          text: res.ok ? res.text : res.error || '无法读取完整内容',
          error: !res.ok
        })
      } catch {
        const liveItem = findItemInSnapshot(kind, item.id)
        if (!liveItem || itemVersionOf(kind, liveItem) !== expectedVersion) {
          state.detailCache.delete(vKey)
          state.expandedFullKeys.delete(vKey)
          render()
          return
        }
        setDetailCache(vKey, {
          loading: false,
          text: '读取完整内容失败',
          error: true
        })
      }
    }
    render()
  }

  function openComposer(vKey) {
    if (isSendBlocked()) return
    const opening = state.openComposerKey !== vKey
    state.openComposerKey = opening ? vKey : null
    if (opening) {
      captureComposerContextIfApproval(vKey)
    }
    state.openSnoozeKey = null
    render()
    if (state.openComposerKey === vKey) {
      requestAnimationFrame(() => {
        const el = dom.content.querySelector(`textarea[data-composer-key="${CSS.escape(vKey)}"]`)
        if (el) {
          el.focus()
          el.setSelectionRange(el.value.length, el.value.length)
        }
      })
    }
  }

  async function submitComposer(vKey, cardKind, id) {
    if (isSendBlocked()) {
      showToast('当前正在刷新或处于降级状态，已暂停发送')
      return
    }
    const text = (state.composerDrafts[vKey] || '').trim()
    if (!text) return

    if (cardKind === 'approval') {
      const approval = filterByScope(state.snapshot?.approvals).find(
        (a) => a.id === id && makeCompositeKey('approval', a) === vKey
      )
      if (!approval) {
        clearComposerStateForKey(vKey)
        render()
        showToast('该事项已更新，请重新核对')
        return
      }
      if (approval.requiresManualReview || approval.canQuickReply === false) {
        showToast('复杂审批或终端阻塞会话请前往「原对话」处理')
        return
      }
      const currentCtx = buildApprovalDecisionContext(approval)
      const capturedCtx = state.composerContexts[vKey]
      if (!capturedCtx || capturedCtx.fingerprint !== currentCtx.fingerprint) {
        clearComposerStateForKey(vKey)
        render()
        showToast('该事项已更新，请重新核对')
        return
      }
      const payload = buildApprovePayload(approval, {
        questionIndex: 0,
        hasQuestions: capturedCtx.hasQuestions,
        ...(capturedCtx.hasQuestions
          ? { questionText: capturedCtx.questionText, multi: capturedCtx.multi }
          : {}),
        customText: text
      })
      const res = await runAction(id, () => window.orca.plugin.request('triage.approve', payload))
      if (res?.ok) {
        clearComposerStateForKey(vKey)
        render()
      }
      return
    }

    const review = filterByTimeWindow(filterByScope(state.snapshot?.reviews), 'review').find(
      (r) => r.id === id && makeCompositeKey('review', r) === vKey
    )
    if (!review) {
      delete state.composerDrafts[vKey]
      state.openComposerKey = null
      render()
      showToast('该事项已更新，请重新核对')
      return
    }

    const res = await runAction(id, () => window.orca.plugin.request('triage.reply', { id, text }))
    if (res?.ok) {
      delete state.composerDrafts[vKey]
      state.openComposerKey = null
      render()
    }
  }

  /* ── Render Helpers ───────────────────────────────────── */
  function renderTopbar() {
    const snap = state.snapshot
    const hasScopeFilter = state.workspaceFilter !== 'all'
    const hasTimeFilter = state.timeWindow !== 'all'
    let inboxCount = 0
    let runningCount = 0
    if (snap) {
      if (hasScopeFilter || hasTimeFilter) {
        const visibleApprovals = filterByScope(snap.approvals)
        const visibleReviews = filterByTimeWindow(filterByScope(snap.reviews), 'review')
        inboxCount = safeCount(visibleApprovals.length) + safeCount(visibleReviews.length)
      } else {
        inboxCount = safeCount(snap.counts?.approvals) + safeCount(snap.counts?.reviews)
      }
      runningCount = hasScopeFilter
        ? safeCount(filterByScope(snap.running).length)
        : safeCount(snap.counts?.running)
    }
    dom.countInbox.textContent = String(inboxCount)
    dom.countRunning.textContent = String(runningCount)

    for (const btn of dom.tabButtons) {
      const active = btn.dataset.tab === state.tab
      btn.classList.toggle('is-active', active)
      btn.setAttribute('aria-selected', String(active))
    }

    const hasFilter = hasScopeFilter || hasTimeFilter
    dom.filterDot.hidden = !hasFilter
    dom.filterBtn.classList.toggle('is-active', state.showFilterBar || hasFilter)
    dom.filterBtn.setAttribute('aria-expanded', String(state.showFilterBar))
    dom.shortcutsBtn.classList.toggle('is-active', state.showShortcuts)
    dom.shortcutsBtn.setAttribute('aria-expanded', String(state.showShortcuts))
    dom.shortcutsPopover.hidden = !state.showShortcuts
  }

  function renderFilterBar() {
    const snap = state.snapshot
    if (!state.showFilterBar || !snap) {
      dom.filterBar.hidden = true
      return
    }
    dom.filterBar.hidden = false
    const hasTimeFilter = state.timeWindow !== 'all'
    const allApprovals = Array.isArray(snap.approvals) ? snap.approvals : []
    const timeFilteredReviews = hasTimeFilter
      ? filterByTimeWindow(snap.reviews, 'review')
      : Array.isArray(snap.reviews)
        ? snap.reviews
        : []
    const totalPending = hasTimeFilter
      ? safeCount(allApprovals.length) + safeCount(timeFilteredReviews.length)
      : safeCount(snap.counts?.approvals) + safeCount(snap.counts?.reviews)
    const chips = [
      {
        key: 'all',
        label: '全部',
        count: totalPending
      }
    ]
    if (snap.focusedWorkspaceKey) {
      chips.push({ key: 'focused', label: '当前工作区', count: null })
    }
    for (const ws of Array.isArray(snap.workspaces) ? snap.workspaces : []) {
      let count
      if (hasTimeFilter) {
        const wsPending =
          allApprovals.filter((a) => a && a.workspaceKey === ws.key).length +
          timeFilteredReviews.filter((r) => r && r.workspaceKey === ws.key).length
        count = safeCount(wsPending) || safeCount(ws.runningCount) || null
      } else {
        count = safeCount(ws.pendingCount) || safeCount(ws.runningCount) || null
      }
      chips.push({
        key: ws.key,
        label: ws.label,
        count
      })
    }

    const scopeChipsHtml = chips
      .map((c) => {
        const active = state.workspaceFilter === c.key
        const countNum = safeNonNegInt(c.count)
        return (
          `<button type="button" class="filter-chip${active ? ' is-active' : ''}" ` +
          `data-action="filter" data-key="${escapeHtml(c.key)}">` +
          `<span>${escapeHtml(c.label)}</span>` +
          (countNum && countNum > 0 ? `<span class="filter-chip-num">${countNum}</span>` : '') +
          `</button>`
        )
      })
      .join('')

    const timeChipsHtml = TIME_WINDOWS.map((tw) => {
      const active = state.timeWindow === tw.key
      return (
        `<button type="button" class="filter-chip${active ? ' is-active' : ''}" ` +
        `data-action="time-filter" data-window="${escapeHtml(tw.key)}" ` +
        `aria-pressed="${String(active)}">` +
        `<span>${escapeHtml(tw.label)}</span>` +
        `</button>`
      )
    }).join('')

    dom.filterBar.innerHTML =
      `<div class="filter-row" role="group" aria-label="来源筛选">` +
      `<span class="filter-row-label">来源</span>` +
      `<div class="filter-chips">${scopeChipsHtml}</div>` +
      `</div>` +
      `<div class="filter-row is-time" role="group" aria-label="时间范围筛选">` +
      `<div class="filter-time-main">` +
      `<span class="filter-row-label">时间</span>` +
      `<div class="filter-chips">${timeChipsHtml}</div>` +
      `</div>` +
      `<span class="filter-hint">待审批不受时间筛选隐藏</span>` +
      `</div>`
  }

  function renderComposer(vKey, id, cardKind, placeholder) {
    if (state.openComposerKey !== vKey) return ''
    const draft = state.composerDrafts[vKey] || ''
    const disabled = state.busyIds.has(id) || isSendBlocked()
    return `
      <div class="composer" data-composer-wrap="${escapeHtml(vKey)}">
        <textarea
          class="composer-input"
          data-composer-key="${escapeHtml(vKey)}"
          data-composer-id="${escapeHtml(id)}"
          data-composer-kind="${escapeHtml(cardKind)}"
          placeholder="${escapeHtml(placeholder)}"
          rows="2"
          ${disabled ? 'disabled' : ''}
        >${escapeHtml(draft)}</textarea>
        <div class="composer-foot">
          <span class="composer-hint">Enter 发送 · Esc 取消</span>
          <div class="composer-btns">
            <button type="button" class="act-btn" data-action="close-composer" data-vkey="${escapeHtml(vKey)}">取消</button>
            <button type="button" class="send-btn" data-action="send-composer" data-vkey="${escapeHtml(vKey)}" data-id="${escapeHtml(id)}" data-kind="${escapeHtml(cardKind)}" ${disabled || !draft.trim() ? 'disabled' : ''}>发送</button>
          </div>
        </div>
      </div>
    `
  }

  function renderApprovalCard(item) {
    const vKey = makeCompositeKey('approval', item)
    const selected = state.selectedKey === vKey
    const busy = state.busyIds.has(item.id)
    const sendBlocked = isSendBlocked()
    const snoozeOpen = state.openSnoozeKey === vKey
    const expanded = state.expandedFullKeys.has(vKey)
    const isManualOnly = Boolean(item.requiresManualReview)
    const isStructured = isStructuredApproval(item)
    const canQuickReply = item.canQuickReply !== false && !isManualOnly
    const optionDisabled = busy || sendBlocked || isManualOnly
    const cachedFull = state.detailCache.get(vKey) || null

    let optionCounter = 0
    const decisions = Array.isArray(item.decisions) ? item.decisions : []
    const isMultiQuestion = decisions.length > 1
    const decisionsHtml = decisions
      .map((group, qIdx) => {
        const options = Array.isArray(group.options) ? group.options : []
        const selectedForQ = isStructured ? getSelectedIndices(vKey, qIdx) : []
        const isCheckbox = Boolean(group.multi)
        const optionsHtml = options
          .map((opt, oIdx) => {
            optionCounter += 1
            const keyNum = !isManualOnly && optionCounter <= 9 ? String(optionCounter) : ''
            const isChecked = isStructured && selectedForQ.includes(oIdx)
            const actionName = isStructured ? 'toggle-decision-option' : 'approve-option'
            const indicatorHtml = isStructured
              ? `<span class="choice-check ${isCheckbox ? 'is-checkbox' : 'is-radio'}${isChecked ? ' is-checked' : ''}" aria-hidden="true">${
                  isCheckbox && isChecked
                    ? '<svg viewBox="0 0 12 12" width="9" height="9" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M2.4 6.2l2.3 2.3 4.8-5"/></svg>'
                    : ''
                }</span>`
              : ''
            return `
              <button
                type="button"
                class="option-btn${opt.recommended ? ' is-recommended' : ''}${isChecked ? ' is-checked' : ''}"
                data-action="${actionName}"
                data-vkey="${escapeHtml(vKey)}"
                data-id="${escapeHtml(item.id)}"
                data-qidx="${qIdx}"
                data-oidx="${oIdx}"
                data-choice="${escapeHtml(opt.label)}"
                ${isStructured ? `aria-pressed="${String(isChecked)}"` : ''}
                ${optionDisabled ? 'disabled' : ''}
              >
                ${indicatorHtml}
                ${keyNum ? `<span class="option-key">${keyNum}</span>` : ''}
                <span class="option-body">
                  <span class="option-label">${escapeHtml(opt.label)}</span>
                  ${opt.detail ? `<span class="option-detail">${escapeHtml(opt.detail)}</span>` : ''}
                </span>
                ${opt.recommended ? '<span class="option-rec">推荐</span>' : ''}
              </button>
            `
          })
          .join('')
        const questionIndexHtml = isMultiQuestion
          ? `<span class="decision-index">${qIdx + 1}/${decisions.length}</span>`
          : ''
        return `
          <div class="decision-block">
            <p class="decision-question">${questionIndexHtml}<span>${escapeHtml(group.question)}</span>${group.multi ? ' <span class="meta-tag">(多选)</span>' : ''}</p>
            ${optionsHtml ? `<div class="option-list">${optionsHtml}</div>` : ''}
          </div>
        `
      })
      .join('')

    let structuredSubmitHtml = ''
    if (isStructured && decisions.length > 0) {
      if (isMultiQuestion) {
        const answeredCount = decisions.filter((_, qIdx) => getSelectedIndices(vKey, qIdx).length > 0).length
        const allAnswered = answeredCount === decisions.length
        const submitDisabled = !allAnswered || busy || sendBlocked
        structuredSubmitHtml = `
          <div class="decision-submit-row">
            <button
              type="button"
              class="send-btn decision-submit-btn"
              data-action="submit-structured-approval"
              data-vkey="${escapeHtml(vKey)}"
              data-id="${escapeHtml(item.id)}"
              ${submitDisabled ? 'disabled' : ''}
            >提交全部 (${answeredCount}/${decisions.length})</button>
            ${
              answeredCount > 0
                ? `<button type="button" class="act-btn is-quiet" data-action="clear-decision-selection" data-vkey="${escapeHtml(vKey)}" ${busy ? 'disabled' : ''}>清空</button>`
                : ''
            }
          </div>
        `
      } else {
        const pickedCount = getSelectedIndices(vKey, 0).length
        const submitDisabled = pickedCount < 1 || busy || sendBlocked
        structuredSubmitHtml = `
          <div class="decision-submit-row">
            <button
              type="button"
              class="send-btn decision-submit-btn"
              data-action="submit-structured-approval"
              data-vkey="${escapeHtml(vKey)}"
              data-id="${escapeHtml(item.id)}"
              ${submitDisabled ? 'disabled' : ''}
            >提交已选 (${pickedCount})</button>
            ${
              pickedCount > 0
                ? `<button type="button" class="act-btn is-quiet" data-action="clear-decision-selection" data-vkey="${escapeHtml(vKey)}" ${busy ? 'disabled' : ''}>清空</button>`
                : ''
            }
          </div>
        `
      }
    }

    const complexNoticeHtml =
      isManualOnly && item.kind === 'bot_item'
        ? '<div class="complex-notice">该审批暂无法直接提交，请点击「原对话」完整作答。</div>'
        : !canQuickReply && item.kind === 'agent_blocked'
          ? '<div class="complex-notice">终端会话需手动确认，请点击「聚焦终端」处理。</div>'
          : ''

    const linksHtml = (Array.isArray(item.links) ? item.links : [])
      .filter((l) => l && isSafeExternalUrl(l.url))
      .map(
        (l) => `
          <button
            type="button"
            class="meta-link"
            data-action="open-url"
            data-url="${escapeHtml(l.url)}"
            title="${escapeHtml(l.url)}"
          >${escapeHtml(l.label)} ↗</button>
        `
      )
      .join('')

    const itemNum = safeNonNegInt(item.itemNumber)
    const metaParts = [
      `<span>${escapeHtml(item.sourceName)}</span>`,
      itemNum !== null && itemNum > 0 ? `<span class="meta-tag">#${itemNum}</span>` : '',
      item.agent ? `<span>${escapeHtml(item.agent)}</span>` : '',
      item.chatTitle
        ? `<span class="meta-sub" title="${escapeHtml(item.chatTitle)}">${escapeHtml(item.chatTitle)}</span>`
        : ''
    ].filter(Boolean)

    const snoozeHtml = snoozeOpen
      ? `
        <div class="snooze-row">
          <span class="snooze-label">延后</span>
          <button type="button" class="act-btn is-outline" data-action="snooze-pick" data-id="${escapeHtml(item.id)}" data-ms="3600000">1 小时</button>
          <button type="button" class="act-btn is-outline" data-action="snooze-pick" data-id="${escapeHtml(item.id)}" data-ms="14400000">4 小时</button>
          <button type="button" class="act-btn is-outline" data-action="snooze-pick" data-id="${escapeHtml(item.id)}" data-ms="86400000">明天</button>
        </div>
      `
      : ''

    let fullHtml = ''
    if (expanded) {
      const bodyText = cachedFull?.loading ? '正在读取完整详情…' : cachedFull?.text || item.context
      fullHtml = `<div class="full-reply">${escapeHtml(bodyText)}</div>`
    }

    const openBtnLabel =
      item.kind === 'agent_blocked' && !canQuickReply ? '聚焦终端' : '原对话'

    return `
      <article class="card is-approval${selected ? ' is-selected' : ''}" data-card-key="${escapeHtml(vKey)}" data-card-id="${escapeHtml(item.id)}" data-card-kind="approval">
        <div class="card-head">
          <div class="card-title-wrap">
            <span class="card-title" data-action="open" data-vkey="${escapeHtml(vKey)}" data-id="${escapeHtml(item.id)}" data-kind="approval" title="${escapeHtml(item.title)}">${escapeHtml(item.title)}</span>
          </div>
          <span class="card-time is-waiting">${escapeHtml(formatRelTime(item.waitingSince, '等待'))}</span>
        </div>

        <div class="card-meta">
          ${metaParts.join('<span class="meta-sep">·</span>')}
        </div>
        ${linksHtml ? `<div class="meta-links">${linksHtml}</div>` : ''}

        ${item.context ? `<p class="card-summary">${escapeHtml(item.context)}</p>` : ''}

        ${complexNoticeHtml}
        ${decisionsHtml}
        ${structuredSubmitHtml}

        ${canQuickReply ? renderComposer(vKey, item.id, 'approval', `回复 ${item.sourceName} 的审批决策…`) : ''}
        ${snoozeHtml}
        ${fullHtml}

        <div class="card-actions">
          <div class="action-group">
            ${
              canQuickReply
                ? `<button type="button" class="act-btn is-outline${state.openComposerKey === vKey ? ' is-active' : ''}" data-action="toggle-composer" data-vkey="${escapeHtml(vKey)}" data-id="${escapeHtml(item.id)}" ${busy || sendBlocked ? 'disabled' : ''}>自定义回复</button>`
                : ''
            }
            <button type="button" class="act-btn${!canQuickReply ? ' is-outline' : ''}" data-action="open" data-vkey="${escapeHtml(vKey)}" data-id="${escapeHtml(item.id)}" data-kind="approval" ${busy ? 'disabled' : ''}>${openBtnLabel}</button>
            <button type="button" class="act-btn is-quiet${snoozeOpen ? ' is-active' : ''}" data-action="toggle-snooze" data-vkey="${escapeHtml(vKey)}" data-id="${escapeHtml(item.id)}" ${busy ? 'disabled' : ''}>延后</button>
          </div>
          ${
            item.hasFullContext && (item.itemUid || item.sessionId)
              ? `<button type="button" class="act-btn is-quiet${expanded ? ' is-active' : ''}" data-action="toggle-approval-full" data-vkey="${escapeHtml(vKey)}" data-id="${escapeHtml(item.id)}">${expanded ? '收起' : '详情'}</button>`
              : ''
          }
        </div>
      </article>
    `
  }

  function renderReviewCard(item) {
    const vKey = makeCompositeKey('review', item)
    const selected = state.selectedKey === vKey
    const busy = state.busyIds.has(item.id)
    const sendBlocked = isSendBlocked()
    const expanded = state.expandedFullKeys.has(vKey)
    const cached = state.detailCache.get(vKey) || null

    const metaParts = [
      `<span>${escapeHtml(item.sourceName)}</span>`,
      item.agent ? `<span>${escapeHtml(item.agent)}</span>` : '',
      item.seen ? '<span class="meta-sub">已看</span>' : ''
    ].filter(Boolean)

    let fullHtml = ''
    if (expanded) {
      const bodyText = cached?.loading ? '正在读取完整回复…' : cached?.text || item.summary
      fullHtml = `<div class="full-reply">${escapeHtml(bodyText)}</div>`
    }

    const openBtnLabel = item.kind === 'terminal' ? '聚焦终端' : '原对话'

    return `
      <article class="card${item.seen ? '' : ' is-unread'}${selected ? ' is-selected' : ''}" data-card-key="${escapeHtml(vKey)}" data-card-id="${escapeHtml(item.id)}" data-card-kind="review">
        <div class="card-head">
          <div class="card-title-wrap">
            <span class="status-dot ${item.seen ? 'is-seen' : 'is-blue'}" aria-hidden="true"></span>
            <span class="card-title" data-action="open" data-vkey="${escapeHtml(vKey)}" data-id="${escapeHtml(item.id)}" data-kind="review" title="${escapeHtml(item.title)}">${escapeHtml(item.title)}</span>
          </div>
          <span class="card-time">${escapeHtml(formatRelTime(item.updatedAt))}</span>
        </div>

        <div class="card-meta">
          ${metaParts.join('<span class="meta-sep">·</span>')}
        </div>

        <p class="card-summary">${escapeHtml(item.summary)}</p>

        ${item.canReply ? renderComposer(vKey, item.id, 'review', `继续回复「${String(item.title || '').slice(0, 20)}」…`) : ''}
        ${fullHtml}

        <div class="card-actions">
          <div class="action-group">
            <button type="button" class="act-btn is-done" data-action="complete" data-id="${escapeHtml(item.id)}" ${busy ? 'disabled' : ''}>✓ 完成</button>
            ${
              item.canReply
                ? `<button type="button" class="act-btn${state.openComposerKey === vKey ? ' is-active' : ''}" data-action="toggle-composer" data-vkey="${escapeHtml(vKey)}" data-id="${escapeHtml(item.id)}" ${busy || sendBlocked ? 'disabled' : ''}>回复</button>`
                : ''
            }
            <button type="button" class="act-btn is-quiet" data-action="open" data-vkey="${escapeHtml(vKey)}" data-id="${escapeHtml(item.id)}" data-kind="review" ${busy ? 'disabled' : ''}>${openBtnLabel}</button>
          </div>
          <button type="button" class="act-btn is-quiet${expanded ? ' is-active' : ''}" data-action="toggle-full" data-vkey="${escapeHtml(vKey)}" data-id="${escapeHtml(item.id)}">${expanded ? '收起' : '全文'}</button>
        </div>
      </article>
    `
  }

  function renderRunningCard(item) {
    const vKey = makeCompositeKey('running', item)
    const selected = state.selectedKey === vKey
    const metaParts = [
      `<span>${escapeHtml(item.sourceName)}</span>`,
      item.agent ? `<span>${escapeHtml(item.agent)}</span>` : ''
    ].filter(Boolean)

    return `
      <article class="card is-running${selected ? ' is-selected' : ''}" data-card-key="${escapeHtml(vKey)}" data-card-id="${escapeHtml(item.id)}" data-card-kind="running">
        <div class="card-head">
          <div class="card-title-wrap">
            <span class="status-dot is-green" aria-hidden="true"></span>
            <span class="card-title" data-action="open" data-vkey="${escapeHtml(vKey)}" data-id="${escapeHtml(item.id)}" data-kind="running" title="${escapeHtml(item.title)}">${escapeHtml(item.title)}</span>
          </div>
          <span class="card-time">${escapeHtml(formatRelTime(item.startedAt))}</span>
        </div>
        <div class="card-meta">${metaParts.join('<span class="meta-sep">·</span>')}</div>
        ${item.statusText ? `<p class="card-summary">${escapeHtml(item.statusText)}</p>` : ''}
        <div class="card-actions">
          <div class="action-group">
            <button type="button" class="act-btn is-outline" data-action="open" data-vkey="${escapeHtml(vKey)}" data-id="${escapeHtml(item.id)}" data-kind="running">直达会话</button>
          </div>
        </div>
      </article>
    `
  }

  function renderArchivedCard(item) {
    const vKey = makeCompositeKey('archived', item)
    const selected = state.selectedKey === vKey
    const busy = state.busyIds.has(item.id)
    const kindLabel =
      item.kind === 'snoozed'
        ? formatUntil(item.snoozedUntil)
        : item.kind === 'approval'
          ? '已审批'
          : '已完成'

    const metaParts = [
      `<span>${escapeHtml(item.sourceName)}</span>`,
      item.agent ? `<span>${escapeHtml(item.agent)}</span>` : '',
      `<span class="meta-sub">${escapeHtml(kindLabel)}</span>`
    ].filter(Boolean)

    return `
      <article class="card${selected ? ' is-selected' : ''}" data-card-key="${escapeHtml(vKey)}" data-card-id="${escapeHtml(item.id)}" data-card-kind="archived">
        <div class="card-head">
          <div class="card-title-wrap">
            <span class="status-dot is-seen" aria-hidden="true"></span>
            <span class="card-title" data-action="open" data-vkey="${escapeHtml(vKey)}" data-id="${escapeHtml(item.id)}" data-kind="archived" title="${escapeHtml(item.title)}">${escapeHtml(item.title)}</span>
          </div>
          <span class="card-time">${escapeHtml(formatRelTime(item.archivedAt))}</span>
        </div>
        <div class="card-meta">${metaParts.join('<span class="meta-sep">·</span>')}</div>
        ${item.answerText ? `<div class="answer-note">决策：${escapeHtml(item.answerText)}</div>` : ''}
        ${!item.answerText && item.preview ? `<p class="card-summary">${escapeHtml(item.preview)}</p>` : ''}
        <div class="card-actions">
          <div class="action-group">
            <button type="button" class="act-btn is-outline" data-action="restore" data-id="${escapeHtml(item.id)}" ${busy ? 'disabled' : ''}>${item.kind === 'snoozed' ? '取消延后' : '放回待处理'}</button>
            ${
              item.sessionId || item.workspaceId
                ? `<button type="button" class="act-btn is-quiet" data-action="open" data-vkey="${escapeHtml(vKey)}" data-id="${escapeHtml(item.id)}" data-kind="archived">原对话</button>`
                : ''
            }
          </div>
        </div>
      </article>
    `
  }

  function renderRunningBar() {
    const snap = state.snapshot
    if (!snap || state.tab !== 'inbox') {
      dom.runningBar.hidden = true
      return
    }
    const list = filterByScope(snap.running)
    if (list.length === 0) {
      dom.runningBar.hidden = true
      return
    }
    dom.runningBar.hidden = false
    const previewNames = list
      .slice(0, 2)
      .map((r) => r.sourceName)
      .join('、')

    const drawerHtml = state.runningDrawerOpen
      ? `
        <div class="running-drawer">
          ${list
            .map(
              (r) => `
                <button type="button" class="running-row" data-action="open" data-id="${escapeHtml(r.id)}" data-kind="running" title="${escapeHtml(r.statusText || r.title)}">
                  <span class="running-row-main">
                    <span class="status-dot is-green" aria-hidden="true"></span>
                    <span class="running-row-title">${escapeHtml(r.title)}</span>
                  </span>
                  <span class="running-row-meta">${escapeHtml(
                    r.activeWorkerCount && r.activeWorkerCount > 0
                      ? `${r.sourceName} · ${r.activeWorkerCount} Worker`
                      : r.sourceName
                  )}</span>
                </button>
              `
            )
            .join('')}
        </div>
      `
      : ''

    const runningCount = safeCount(list.length)
    dom.runningBar.innerHTML =
      drawerHtml +
      `
        <button type="button" class="running-bar-toggle" data-action="toggle-running-drawer" aria-expanded="${String(state.runningDrawerOpen)}">
          <span class="running-bar-left">
            <span class="status-dot is-green" aria-hidden="true"></span>
            <span class="running-bar-label">进行中 · ${runningCount}</span>
            <span class="running-bar-names">${escapeHtml(previewNames)}${runningCount > 2 ? '…' : ''}</span>
          </span>
          <span class="running-bar-chevron">${state.runningDrawerOpen ? '收起 ▾' : '展开 ▴'}</span>
        </button>
      `
  }

  function renderEmpty(title, desc, actionHtml) {
    return `
      <div class="empty">
        <div class="empty-icon" aria-hidden="true">
          <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round">
            <path d="M3.5 8.5l3 3 6-6.5" />
          </svg>
        </div>
        <p class="empty-title">${escapeHtml(title)}</p>
        <p class="empty-desc">${escapeHtml(desc)}</p>
        ${actionHtml ? `<div class="empty-action">${actionHtml}</div>` : ''}
      </div>
    `
  }

  function render() {
    renderTopbar()
    renderFilterBar()

    const truncatedCount = safeNonNegInt(state.snapshot?.truncatedCount)
    const truncatedNotice =
      truncatedCount && truncatedCount > 0
        ? `已按存储上限省略 ${truncatedCount} 条较旧记录`
        : ''
    const bannerParts = [state.error || state.snapshot?.warning || '', truncatedNotice].filter(Boolean)
    const bannerText = bannerParts.join(' · ')
    dom.banner.hidden = !bannerText
    dom.banner.textContent = bannerText

    if (state.loading) {
      dom.content.innerHTML =
        '<div class="skeleton-list"><div class="skeleton-card"></div><div class="skeleton-card"></div><div class="skeleton-card"></div></div>'
      dom.runningBar.hidden = true
      return
    }

    const snap = state.snapshot
    if (!snap) {
      dom.content.innerHTML = renderEmpty('暂未连接到 Orca', '请稍后点右上角刷新重试。')
      dom.runningBar.hidden = true
      return
    }

    const timeMeta = getTimeWindowMeta(state.timeWindow)
    const isTimeFiltered = state.timeWindow !== 'all'

    if (state.tab === 'inbox') {
      const approvals = filterByScope(snap.approvals)
      const scopedReviews = filterByScope(snap.reviews)
      const reviews = filterByTimeWindow(scopedReviews, 'review')
      const hiddenReviewCount = safeCount(scopedReviews.length - reviews.length)

      if (approvals.length === 0 && reviews.length === 0) {
        if (isTimeFiltered && hiddenReviewCount > 0) {
          dom.content.innerHTML = renderEmpty(
            `近 ${timeMeta.label} 暂无待验收`,
            `另有 ${hiddenReviewCount} 条更早的待验收记录已按时间筛选收起。`,
            '<button type="button" class="act-btn is-outline" data-action="reset-time-filter">切回全部</button>'
          )
        } else {
          dom.content.innerHTML = renderEmpty(
            '收件箱已清空',
            '所有待审批与待验收都已处理完毕；新回复或新审批会自动浮出。'
          )
        }
      } else {
        const parts = []
        if (approvals.length > 0) {
          parts.push(`
            <section class="section" aria-label="待审批">
              <div class="section-header">
                <span class="section-title"><span class="section-dot is-amber"></span>待审批</span>
                <span class="section-meta">${safeCount(approvals.length)}</span>
              </div>
              <div class="card-list">
                ${approvals.map(renderApprovalCard).join('')}
              </div>
            </section>
          `)
        }
        if (reviews.length > 0) {
          const unread = safeCount(reviews.filter((r) => !r.seen).length)
          const total = safeCount(reviews.length)
          const baseMeta =
            unread === 0
              ? `${total}`
              : unread === total
                ? `${unread} 未看`
                : `${unread} 未看 / ${total}`
          const metaLabel = isTimeFiltered
            ? `${baseMeta} · 已按 ${escapeHtml(timeMeta.label)} 筛选`
            : baseMeta
          parts.push(`
            <section class="section" aria-label="待验收">
              <div class="section-header">
                <span class="section-title"><span class="section-dot is-blue"></span>待验收</span>
                <span class="section-meta">${metaLabel}</span>
              </div>
              <div class="card-list">
                ${reviews.map(renderReviewCard).join('')}
              </div>
            </section>
          `)
        } else if (isTimeFiltered && hiddenReviewCount > 0) {
          parts.push(`
            <section class="section" aria-label="待验收">
              <div class="section-header">
                <span class="section-title"><span class="section-dot is-blue"></span>待验收</span>
                <span class="section-meta">0 · 已按 ${escapeHtml(timeMeta.label)} 筛选</span>
              </div>
              <div class="filtered-empty">
                <span class="filtered-empty-text">近 ${escapeHtml(timeMeta.label)} 暂无待验收，另有 ${hiddenReviewCount} 条更早记录</span>
                <button type="button" class="act-btn is-outline" data-action="reset-time-filter">切回全部</button>
              </div>
            </section>
          `)
        }
        dom.content.innerHTML = parts.join('')
      }
    } else if (state.tab === 'running') {
      const running = filterByScope(snap.running)
      if (running.length === 0) {
        dom.content.innerHTML = renderEmpty('暂无进行中的会话', '当前没有正在运行的 Bot 或工作区任务。')
      } else {
        dom.content.innerHTML = `
          <section class="section" aria-label="进行中">
            <div class="section-header">
              <span class="section-title"><span class="section-dot is-green"></span>正在运行</span>
              <span class="section-meta">${safeCount(running.length)}</span>
            </div>
            <div class="card-list">
              ${running.map(renderRunningCard).join('')}
            </div>
          </section>
        `
      }
    } else {
      const scopedArchived = filterByScope(snap.archived)
      const archived = filterByTimeWindow(scopedArchived, 'archived')
      const hiddenArchivedCount = safeCount(scopedArchived.length - archived.length)
      if (archived.length === 0) {
        if (isTimeFiltered && hiddenArchivedCount > 0) {
          dom.content.innerHTML = renderEmpty(
            `近 ${timeMeta.label} 暂无归档记录`,
            `另有 ${hiddenArchivedCount} 条更早的归档记录已按时间筛选收起。`,
            '<button type="button" class="act-btn is-outline" data-action="reset-time-filter">切回全部</button>'
          )
        } else {
          dom.content.innerHTML = renderEmpty('暂无归档记录', '点「✓ 完成」、提交审批或延后后的条目会保存在这里。')
        }
      } else {
        const metaLabel = isTimeFiltered
          ? `${safeCount(archived.length)} · 已按 ${escapeHtml(timeMeta.label)} 筛选`
          : `${safeCount(archived.length)}`
        dom.content.innerHTML = `
          <section class="section" aria-label="已归档">
            <div class="section-header">
              <span class="section-title">最近归档与延后</span>
              <span class="section-meta">${metaLabel}</span>
            </div>
            <div class="card-list">
              ${archived.map(renderArchivedCard).join('')}
            </div>
          </section>
        `
      }
    }

    renderRunningBar()
  }

  /* ── Event Delegation ─────────────────────────────────── */
  for (const btn of dom.tabButtons) {
    addTrackedListener(btn, 'click', () => {
      state.tab = btn.dataset.tab
      state.openComposerKey = null
      state.openSnoozeKey = null
      ensureValidSelection()
      render()
    })
  }

  addTrackedListener(dom.filterBtn, 'click', () => {
    state.showFilterBar = !state.showFilterBar
    if (state.showFilterBar) state.showShortcuts = false
    render()
  })

  addTrackedListener(dom.shortcutsBtn, 'click', () => {
    state.showShortcuts = !state.showShortcuts
    if (state.showShortcuts) state.showFilterBar = false
    render()
  })

  addTrackedListener(dom.refreshBtn, 'click', () => {
    void requestSnapshot(true)
  })

  addTrackedListener(document, 'click', (event) => {
    const target = event.target instanceof Element ? event.target : null
    if (!target) return

    const actionEl = target.closest('[data-action]')
    if (actionEl) {
      const action = actionEl.getAttribute('data-action')
      const id = actionEl.getAttribute('data-id') || ''
      const vKey = actionEl.getAttribute('data-vkey') || ''
      const kind = actionEl.getAttribute('data-kind') || ''

      if (action === 'filter') {
        state.workspaceFilter = actionEl.getAttribute('data-key') || 'all'
        pruneHiddenActiveOverlays()
        ensureValidSelection()
        render()
        return
      }
      if (action === 'time-filter') {
        const win = actionEl.getAttribute('data-window') || 'all'
        setTimeWindow(win, { persist: true, fromUser: true })
        return
      }
      if (action === 'reset-time-filter') {
        setTimeWindow('all', { persist: true, fromUser: true })
        return
      }
      if (action === 'toggle-running-drawer') {
        state.runningDrawerOpen = !state.runningDrawerOpen
        render()
        return
      }
      if (action === 'open') {
        if (vKey) state.selectedKey = vKey
        void runAction(null, () =>
          window.orca.plugin.request('triage.open', { id, kind })
        )
        return
      }
      if (action === 'complete') {
        void runAction(id, () => window.orca.plugin.request('triage.complete', { id }))
        return
      }
      if (action === 'restore' || action === 'undo') {
        dom.toast.hidden = true
        void runAction(id, () => window.orca.plugin.request('triage.restore', { id }))
        return
      }
      if (action === 'toggle-decision-option') {
        if (state.tab !== 'inbox' || isSendBlocked() || state.busyIds.has(id)) return
        const approval = filterByScope(state.snapshot?.approvals).find(
          (a) => a.id === id && makeCompositeKey('approval', a) === vKey
        )
        if (!approval || !isStructuredApproval(approval)) return
        const qIdx = Number(actionEl.getAttribute('data-qidx'))
        const oIdx = Number(actionEl.getAttribute('data-oidx'))
        if (!Number.isSafeInteger(qIdx) || qIdx < 0 || !Number.isSafeInteger(oIdx) || oIdx < 0) return
        state.selectedKey = vKey
        toggleDecisionOption(vKey, approval, qIdx, oIdx)
        return
      }
      if (action === 'submit-structured-approval') {
        if (!vKey) return
        void submitStructuredApproval(vKey, id)
        return
      }
      if (action === 'clear-decision-selection') {
        if (vKey) clearDecisionSelections(vKey)
        return
      }
      if (action === 'approve-option') {
        if (state.tab !== 'inbox' || isSendBlocked() || state.busyIds.has(id)) return
        const approval = filterByScope(state.snapshot?.approvals).find(
          (a) => a.id === id && makeCompositeKey('approval', a) === vKey
        )
        if (!approval || approval.requiresManualReview || isStructuredApproval(approval)) return
        const choiceLabel = actionEl.getAttribute('data-choice') || ''
        const qIdx = Number(actionEl.getAttribute('data-qidx'))
        const oIdx = Number(actionEl.getAttribute('data-oidx'))
        if (!Number.isSafeInteger(qIdx) || qIdx < 0 || !Number.isSafeInteger(oIdx) || oIdx < 0) return
        const group = Array.isArray(approval.decisions) ? approval.decisions[qIdx] : null
        if (!group) return
        const payload = buildApprovePayload(approval, {
          choiceLabel,
          questionIndex: qIdx,
          questionText: group.question,
          multi: Boolean(group.multi),
          choiceIndex: oIdx
        })
        void runAction(id, () => window.orca.plugin.request('triage.approve', payload))
        return
      }
      if (action === 'toggle-composer') {
        if (isSendBlocked() || !vKey) return
        state.selectedKey = vKey
        openComposer(vKey)
        return
      }
      if (action === 'close-composer') {
        state.openComposerKey = null
        render()
        return
      }
      if (action === 'send-composer') {
        if (!vKey) return
        void submitComposer(vKey, kind, id)
        return
      }
      if (action === 'toggle-snooze') {
        state.openSnoozeKey = state.openSnoozeKey === vKey ? null : vKey
        state.openComposerKey = null
        render()
        return
      }
      if (action === 'snooze-pick') {
        const durationMs = Number(actionEl.getAttribute('data-ms') || '3600000')
        state.openSnoozeKey = null
        void runAction(id, () => window.orca.plugin.request('triage.snooze', { id, durationMs }))
        return
      }
      if (action === 'toggle-full') {
        const review = findItemInSnapshot('review', id)
        if (review && review.sessionId && makeCompositeKey('review', review) === vKey) {
          void toggleFullReply('review', review, { sessionId: review.sessionId })
        }
        return
      }
      if (action === 'toggle-approval-full') {
        const approval = findItemInSnapshot('approval', id)
        if (approval && makeCompositeKey('approval', approval) === vKey) {
          if (approval.itemUid) {
            void toggleFullReply('approval', approval, { itemUid: approval.itemUid })
          } else if (approval.sessionId) {
            void toggleFullReply('approval', approval, { sessionId: approval.sessionId })
          }
        }
        return
      }
      if (action === 'open-url') {
        const url = actionEl.getAttribute('data-url') || ''
        if (!isSafeExternalUrl(url)) {
          showToast('已阻止不安全的链接协议')
          return
        }
        if (window.orca?.shell?.openExternal) {
          Promise.resolve(window.orca.shell.openExternal(url.trim())).catch(() => {
            showToast('无法打开外部链接')
          })
        }
        return
      }
      return
    }

    const cardEl = target.closest('[data-card-key]')
    if (cardEl) {
      const cardKey = cardEl.getAttribute('data-card-key')
      if (cardKey && state.selectedKey !== cardKey) {
        state.selectedKey = cardKey
        render()
      }
    }
  })

  addTrackedListener(dom.content, 'input', (event) => {
    const el = event.target
    if (!(el instanceof HTMLTextAreaElement)) return
    const vKey = el.getAttribute('data-composer-key')
    if (!vKey) return
    captureComposerContextIfApproval(vKey)
    state.composerDrafts[vKey] = el.value
    const sendBtn = dom.content.querySelector(
      `button[data-action="send-composer"][data-vkey="${CSS.escape(vKey)}"]`
    )
    if (sendBtn) sendBtn.disabled = isSendBlocked() || !el.value.trim()
  })

  addTrackedListener(dom.content, 'keydown', (event) => {
    const el = event.target
    if (!(el instanceof HTMLTextAreaElement)) return
    const vKey = el.getAttribute('data-composer-key')
    const id = el.getAttribute('data-composer-id')
    const kind = el.getAttribute('data-composer-kind')
    if (!vKey || !id) return

    if (event.key === 'Escape') {
      event.preventDefault()
      state.openComposerKey = null
      render()
      dom.content.focus()
      return
    }
    if (event.key === 'Enter' && !event.shiftKey && !event.isComposing && !event.repeat) {
      event.preventDefault()
      void submitComposer(vKey, kind, id)
    }
  })

  addTrackedListener(window, 'keydown', (event) => {
    const activeEl = document.activeElement
    const activeTag = activeEl?.tagName?.toLowerCase()
    if (
      activeTag === 'textarea' ||
      activeTag === 'input' ||
      activeTag === 'select' ||
      activeEl?.isContentEditable
    ) {
      return
    }
    if (event.metaKey || event.ctrlKey || event.altKey) return

    if (event.key === 'Escape') {
      if (state.openComposerKey || state.openSnoozeKey || state.showShortcuts || state.showFilterBar) {
        state.openComposerKey = null
        state.openSnoozeKey = null
        state.showShortcuts = false
        state.showFilterBar = false
        render()
      }
      return
    }

    // Security gate: navigation and triage shortcuts ONLY operate on the Inbox tab
    if (state.tab !== 'inbox' || !state.snapshot) return

    const entries = getVisibleEntries()
    if (entries.length === 0) return
    const keys = entries.map((e) => e.vKey)

    if (event.key === 'j' || event.key === 'ArrowDown') {
      event.preventDefault()
      const idx = keys.indexOf(state.selectedKey)
      state.selectedKey = idx < 0 ? keys[0] : keys[(idx + 1) % keys.length]
      render()
      dom.content
        .querySelector(`[data-card-key="${CSS.escape(state.selectedKey)}"]`)
        ?.scrollIntoView({ block: 'nearest' })
      return
    }

    if (event.key === 'k' || event.key === 'ArrowUp') {
      event.preventDefault()
      const idx = keys.indexOf(state.selectedKey)
      state.selectedKey = idx < 0 ? keys[keys.length - 1] : keys[(idx - 1 + keys.length) % keys.length]
      render()
      dom.content
        .querySelector(`[data-card-key="${CSS.escape(state.selectedKey)}"]`)
        ?.scrollIntoView({ block: 'nearest' })
      return
    }

    if (event.repeat) return

    const selKey = state.selectedKey
    if (!selKey) return
    const selectedEntry = entries.find((e) => e.vKey === selKey)
    if (!selectedEntry) return

    const approval = selectedEntry.kind === 'approval' ? selectedEntry.item : null
    const review = selectedEntry.kind === 'review' ? selectedEntry.item : null
    const selId = selectedEntry.item.id

    if (event.key === 'Enter') {
      event.preventDefault()
      const kind = approval ? 'approval' : 'review'
      void runAction(null, () => window.orca.plugin.request('triage.open', { id: selId, kind }))
      return
    }

    if (event.key === 'e' && review) {
      if (state.busyIds.has(selId)) return
      event.preventDefault()
      void runAction(selId, () => window.orca.plugin.request('triage.complete', { id: selId }))
      return
    }

    if (event.key === 'r') {
      if (state.busyIds.has(selId) || isSendBlocked()) return
      if (approval && approval.canQuickReply !== false && !approval.requiresManualReview) {
        event.preventDefault()
        openComposer(selKey)
        return
      }
      if (review && review.canReply) {
        event.preventDefault()
        openComposer(selKey)
        return
      }
      return
    }

    if (/^[1-9]$/.test(event.key) && approval) {
      if (state.busyIds.size > 0 || isSendBlocked() || approval.requiresManualReview) {
        return
      }
      const structured = isStructuredApproval(approval)
      if (!structured && approval.canQuickReply === false) {
        return
      }
      const targetIdx = Number(event.key) - 1
      const decisions = Array.isArray(approval.decisions) ? approval.decisions : []
      let flatIdx = 0
      let picked = null
      for (let qIdx = 0; qIdx < decisions.length; qIdx += 1) {
        const opts = Array.isArray(decisions[qIdx]?.options) ? decisions[qIdx].options : []
        for (let oIdx = 0; oIdx < opts.length; oIdx += 1) {
          if (flatIdx === targetIdx) {
            picked = { qIdx, oIdx, opt: opts[oIdx] }
            break
          }
          flatIdx += 1
        }
        if (picked) break
      }
      if (picked && picked.opt) {
        event.preventDefault()
        if (structured) {
          toggleDecisionOption(selKey, approval, picked.qIdx, picked.oIdx)
        } else {
          const pickedGroup = decisions[picked.qIdx]
          const payload = buildApprovePayload(approval, {
            choiceLabel: picked.opt.label,
            questionIndex: picked.qIdx,
            questionText: pickedGroup.question,
            multi: Boolean(pickedGroup.multi),
            choiceIndex: picked.oIdx
          })
          void runAction(selId, () => window.orca.plugin.request('triage.approve', payload))
        }
      }
    }
  })

  /* ── Orca Bridge, Theme Sync & Lifecycle Cleanup ──────── */
  let hostThemeScheme = 'dark'
  let themeModeSetting = 'auto'

  function applyThemeClasses() {
    const effective = themeModeSetting === 'auto' ? hostThemeScheme : themeModeSetting
    if (themeModeSetting === 'light' || themeModeSetting === 'dark') {
      document.documentElement.setAttribute('data-theme', effective)
    } else {
      document.documentElement.removeAttribute('data-theme')
    }
    document.documentElement.classList.toggle('light', effective === 'light')
    document.documentElement.classList.toggle('dark', effective !== 'light')
  }

  async function syncThemeSetting() {
    if (!window.orca?.settings) return
    try {
      const mode = await window.orca.settings.get('themeMode')
      themeModeSetting = mode === 'light' || mode === 'dark' ? mode : 'auto'
      applyThemeClasses()
    } catch {
      // Ignore
    }
  }

  async function syncTimeWindowSetting(forceUpdate) {
    if (!window.orca?.settings) return
    try {
      const raw = await window.orca.settings.get('defaultTimeWindow')
      const valid = parseTimeWindow(raw)
      if (!valid) return
      if (!forceUpdate && state.timeWindowUserChanged) return
      state.timeWindowFromSettings = true
      setTimeWindow(valid, { persist: false, fromUser: false })
    } catch {
      // Ignore
    }
  }

  async function hydrateFromCache() {
    if (!window.orca?.storage) return
    try {
      const cached = await window.orca.storage.get('triage.cache.v1')
      if (cached && typeof cached === 'object' && Array.isArray(cached.approvals) && !state.snapshot) {
        applySnapshot(Object.assign({}, cached, { stale: true }))
      }
    } catch {
      // Ignore cache miss
    }
  }

  function trackDisposable(maybeDisp) {
    if (!maybeDisp) return
    if (typeof maybeDisp === 'function') {
      cleanupFns.push(maybeDisp)
    } else if (typeof maybeDisp.dispose === 'function') {
      cleanupFns.push(() => maybeDisp.dispose())
    }
  }

  function cleanupPanel() {
    if (state.toastTimer) {
      clearTimeout(state.toastTimer)
      state.toastTimer = null
    }
    while (cleanupFns.length > 0) {
      const fn = cleanupFns.pop()
      try {
        fn()
      } catch {
        // Ignore cleanup errors
      }
    }
    state.detailCache.clear()
    state.expandedFullKeys.clear()
    state.knownVersions.clear()
    state.busyIds.clear()
    state.composerDrafts = Object.create(null)
    state.composerContexts = Object.create(null)
    state.decisionSelections = Object.create(null)
    state.openComposerKey = null
    state.openSnoozeKey = null
    state.selectedKey = null
  }

  addTrackedListener(window, 'beforeunload', cleanupPanel)

  function initOrcaBridge() {
    render()

    if (typeof window.orca === 'undefined') {
      state.loading = false
      render()
      return
    }

    if (document.documentElement.classList.contains('light')) {
      hostThemeScheme = 'light'
    }

    if (typeof window.orca.on === 'function') {
      trackDisposable(
        window.orca.on('theme', (theme) => {
          hostThemeScheme = theme?.colorScheme === 'light' ? 'light' : 'dark'
          applyThemeClasses()
        })
      )
    }

    if (window.orca.settings && typeof window.orca.settings.onDidChange === 'function') {
      trackDisposable(
        window.orca.settings.onDidChange((change) => {
          if (change?.key === 'themeMode') void syncThemeSetting()
          if (change?.key === 'defaultTimeWindow') void syncTimeWindowSetting(true)
        })
      )
    }

    if (window.orca.plugin && typeof window.orca.plugin.on === 'function') {
      trackDisposable(
        window.orca.plugin.on('triage.snapshot', (snap) => {
          if (snap) applySnapshot(snap)
        })
      )
    }

    void syncThemeSetting()
    void syncTimeWindowSetting(false)
    void hydrateFromCache()
    void requestSnapshot(false)
  }

  initOrcaBridge()
})()
