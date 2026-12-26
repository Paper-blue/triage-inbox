import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, describe, mockHost, mountWorker, test } from 'orca/testing'
import type { OrcaWorkerApi } from 'orca/worker'
import {
  createOrcaCliClient,
  type OrcaCliClient,
  type RawAgent,
  type RawBotItem,
  type SendReplyResult
} from './collector'
import { CACHE_KEY } from './store'
import { createWorkerRuntime, formatStatusBar } from './worker'

const NOW = 1_800_000_000_000

interface FakeCliOptions {
  itemStatus?: string
  itemEventId?: string
  itemLastEventId?: string
  itemVersion?: number
  multiDecision?: boolean
  sendResult?: SendReplyResult
  sendDelayMs?: number
  listDelayMs?: number
  failAll?: boolean
  extraAgents?: RawAgent[]
}

function makeFakeCli(opts: FakeCliOptions = {}) {
  const sentReplies: { sessionId: string; text: string; botName?: string }[] = []
  const openedChats: { botName: string; sessionId: string; focus: boolean }[] = []
  let disposed = false

  const liveItemState: RawBotItem = {
    uid: 'u-124',
    number: 124,
    owner: { botId: 'b2', name: 'Deploy Bot' },
    title: 'Promote v2.4.0-rc2 to staging',
    status: opts.itemStatus ?? 'needs_you',
    version: opts.itemVersion ?? 3,
    lastEventId: opts.itemLastEventId ?? 'e4548',
    chat: { id: 'c-deploy', kind: 'chat', title: 'Release v2.4 staging rollout' },
    question: {
      eventId: opts.itemEventId ?? 'e4547',
      gist: 'Canary checks passed. Ready to promote.',
      text: 'Full deployment report:\n- Unit tests: pass\n- Canary latency: p99 42ms',
      decisions: opts.multiDecision
        ? [
            {
              question: 'Select target regions',
              multi: true,
              replies: [
                { label: 'us-east-1', recommended: true },
                { label: 'eu-west-1', recommended: false }
              ]
            }
          ]
        : [
            {
              question: 'Proceed with staging rollout?',
              replies: [
                { label: 'Approve staging deploy', recommended: true },
                { label: 'Hold for manual QA', recommended: false }
              ]
            }
          ]
    },
    lastActivityAt: NOW - 3600_000
  }

  let failAllFlag = Boolean(opts.failAll)
  let listDelayMs = opts.listDelayMs ?? 0
  let listBotsCallCount = 0

  const cli: OrcaCliClient = {
    async listBots() {
      listBotsCallCount += 1
      if (listDelayMs > 0) await new Promise((r) => setTimeout(r, listDelayMs))
      if (failAllFlag) return { ok: false, data: [], degraded: true, code: 'OUTCOME_UNKNOWN', error: 'timeout' }
      return {
        ok: true,
        data: [
          { id: 'b1', name: 'Release Bot', agent: 'opencode', paused: false },
          { id: 'b2', name: 'Deploy Bot', agent: 'opencode', paused: false }
        ]
      }
    },
    async listBotItems(botName) {
      if (failAllFlag) return { ok: false, data: [], degraded: true, code: 'OUTCOME_UNKNOWN', error: 'timeout' }
      if (botName === 'Deploy Bot') {
        return { ok: true, data: [{ ...liveItemState }] }
      }
      return { ok: true, data: [] }
    },
    async showBotItem(itemUid) {
      if (failAllFlag) return { ok: false, code: 'OUTCOME_UNKNOWN', error: 'timeout' }
      if (itemUid === 'u-124') {
        return { ok: true, item: { ...liveItemState } }
      }
      return { ok: false, code: 'ITEM_NOT_FOUND', error: 'not found' }
    },
    async listBotChats(botName) {
      if (failAllFlag) return { ok: false, data: [], degraded: true, code: 'OUTCOME_UNKNOWN', error: 'timeout' }
      if (botName === 'Release Bot') {
        return {
          ok: true,
          data: [
            {
              id: 'c-auth',
              title: 'Fix auth token refresh race condition',
              lastActivityAt: NOW - 1800_000,
              lastSaid: 'Added lock around refresh calls and verified regression tests.'
            }
          ]
        }
      }
      return { ok: true, data: [] }
    },
    async listAgents() {
      if (failAllFlag) return { ok: false, data: [], degraded: true, code: 'OUTCOME_UNKNOWN', error: 'timeout' }
      return {
        ok: true,
        data: [
          {
            orcaSessionId: 'c-auth',
            kind: 'chat',
            agent: 'opencode',
            state: 'done',
            workspace: 'Release Bot',
            title: 'Release Bot',
            lastAssistantMessage: 'Added lock around refresh calls and verified regression tests.',
            updatedAt: NOW - 1800_000
          },
          {
            orcaSessionId: 'c-run',
            kind: 'chat',
            agent: 'antigravity',
            state: 'working',
            workspace: 'acme-api',
            title: 'Run CI verification',
            lastAssistantMessage: 'Running test suite',
            updatedAt: NOW - 60_000
          },
          ...(opts.extraAgents ?? [])
        ]
      }
    },
    async openBotChat(botName, sessionId, focus) {
      openedChats.push({ botName, sessionId, focus })
      return { ok: true }
    },
    async sendChatReply(sessionId, text, botName) {
      if (opts.sendDelayMs) {
        await new Promise((r) => setTimeout(r, opts.sendDelayMs))
      }
      sentReplies.push({ sessionId, text, botName })
      return opts.sendResult ?? { ok: true, status: 'accepted' }
    },
    async readLatestReply() {
      return { ok: true, text: 'Full assistant reply with multi-paragraph verification notes.' }
    },
    async switchTerminalByPaneKey() {
      return { ok: true }
    },
    dispose() {
      disposed = true
    }
  }

  return {
    cli,
    sentReplies,
    openedChats,
    liveItemState,
    setFailAll(v: boolean) {
      failAllFlag = v
    },
    setListDelayMs(ms: number) {
      listDelayMs = ms
    },
    getListBotsCalls: () => listBotsCallCount,
    isDisposed: () => disposed
  }
}

describe('worker integration', () => {
  test('full happy path: strict approval binding, slim RPC receipts + panel broadcast, open/readFull/complete/restore/reply, and clean dispose', async () => {
    const { cli, sentReplies, openedChats, isDisposed } = makeFakeCli()
    const host = mockHost({
      results: {
        'workspace.list': { workspaces: [], truncated: false },
        'workspace.readContext': null,
        'statusBar.update': { ok: true }
      }
    })

    let runtimeRef: ReturnType<typeof createWorkerRuntime> | null = null
    const worker = await mountWorker(
      {
        default(orca: OrcaWorkerApi) {
          runtimeRef = createWorkerRuntime(orca, {
            cli,
            now: () => NOW,
            enablePolling: false
          })
        },
        deactivate() {
          runtimeRef?.dispose()
        }
      },
      { host }
    )

    const snap = await worker.request('triage.snapshot', { force: true })
    assert.equal(snap.counts.approvals, 1)
    assert.equal(snap.counts.reviews, 1)
    assert.equal(snap.counts.running, 1)
    assert.equal(snap.reviews[0]?.title, 'Fix auth token refresh race condition')

    const bar = formatStatusBar(snap)
    assert.equal(bar.text, '审批 1 · 验收 1')
    assert.equal(bar.tone, 'warning')

    // Open review marks seen without archiving
    const openRes = await worker.request('triage.open', {
      id: 'session:c-auth',
      kind: 'review'
    })
    assert.equal(openRes.ok, true)
    assert.equal('snapshot' in openRes, false, 'Action RPC should return slim receipt')
    assert.equal(openedChats.length, 1)
    const afterOpen = await worker.request('triage.snapshot', { force: true })
    assert.equal(afterOpen.reviews[0]?.seen, true)

    // Read full allowed session & itemUid, reject unknown
    const full = await worker.request('triage.readFull', { sessionId: 'c-auth' })
    assert.equal(full.ok, true)
    const fullApproval = await worker.request('triage.readFull', { itemUid: 'u-124' })
    assert.equal(fullApproval.ok, true)
    const disallowed = await worker.request('triage.readFull', { sessionId: 'secret-other-session' })
    assert.equal(disallowed.ok, false)

    // Complete & restore
    const doneRes = await worker.request('triage.complete', { id: 'session:c-auth' })
    assert.equal(doneRes.ok, true)
    assert.equal(doneRes.undoId, 'session:c-auth')
    assert.equal((await worker.request('triage.snapshot', { force: true })).counts.reviews, 0)

    const restoreRes = await worker.request('triage.restore', { id: 'session:c-auth' })
    assert.equal(restoreRes.ok, true)
    assert.equal((await worker.request('triage.snapshot', { force: true })).counts.reviews, 1)

    // Inline reply
    const replyRes = await worker.request('triage.reply', {
      id: 'session:c-auth',
      text: 'Looks good, please open the PR'
    })
    assert.equal(replyRes.ok, true)
    assert.equal(sentReplies.length, 1)
    assert.equal((await worker.request('triage.snapshot', { force: true })).counts.running, 2)

    // Strict-bound one-click approval
    const approveRes = await worker.request('triage.approve', {
      id: 'bot-item:u-124',
      itemUid: 'u-124',
      itemNumber: 124,
      botName: 'Deploy Bot',
      expectedEventId: 'e4547',
      expectedLastEventId: 'e4548',
      expectedVersion: 3,
      versionKey: 'v3:e4547:e4548',
      questionIndex: 0,
      questionText: 'Proceed with staging rollout?',
      multi: false,
      choiceIndex: 0,
      choiceLabel: 'Approve staging deploy'
    })
    assert.equal(approveRes.ok, true)
    assert.equal(sentReplies.length, 2)
    assert.equal((await worker.request('triage.snapshot', { force: true })).counts.approvals, 0)

    const cmdOut = await worker.command('refresh')
    assert.match(String(cmdOut), /Triage 已刷新/)

    assert.deepEqual(worker.refusals, [])
    await worker.deactivate()
    assert.equal(isDisposed(), true)
  })

  test('Item 2: enforces mandatory complete binding, rejects choiceIndex omission, live owner/chat/lastEventId mismatch, complex customText, and agent-blocked missing updatedAt', async () => {
    const { cli, sentReplies, liveItemState } = makeFakeCli({
      extraAgents: [
        {
          orcaSessionId: 'chat-blocked-no-ts',
          kind: 'chat',
          agent: 'codex',
          state: 'blocked',
          workspace: 'acme-api',
          title: 'Blocked chat without timestamp',
          lastAssistantMessage: 'Confirm?',
          updatedAt: null
        },
        {
          orcaSessionId: 'chat-blocked-with-ts',
          kind: 'chat',
          agent: 'codex',
          state: 'blocked',
          workspace: 'acme-api',
          title: 'Blocked chat with timestamp',
          lastAssistantMessage: 'Confirm?',
          updatedAt: NOW - 5000
        }
      ]
    })
    const host = mockHost({
      results: {
        'workspace.list': { workspaces: [], truncated: false },
        'workspace.readContext': null,
        'statusBar.update': { ok: true }
      }
    })
    const worker = await mountWorker(
      {
        default(orca: OrcaWorkerApi) {
          createWorkerRuntime(orca, { cli, now: () => NOW, enablePolling: false })
        }
      },
      { host }
    )

    await worker.request('triage.snapshot', { force: true })

    // 1. Missing choiceIndex MUST NOT fall back to label-only match
    const missingChoiceIdx = await worker.request('triage.approve', {
      id: 'bot-item:u-124',
      itemUid: 'u-124',
      itemNumber: 124,
      botName: 'Deploy Bot',
      expectedEventId: 'e4547',
      expectedVersion: 3,
      questionIndex: 0,
      choiceLabel: 'Approve staging deploy'
    })
    assert.equal(missingChoiceIdx.ok, false)
    assert.equal(missingChoiceIdx.code, 'INVALID_BINDING')

    // 2. Missing expectedEventId / expectedVersion rejected
    const missingMeta = await worker.request('triage.approve', {
      id: 'bot-item:u-124',
      itemUid: 'u-124',
      botName: 'Deploy Bot',
      questionIndex: 0,
      choiceIndex: 0,
      choiceLabel: 'Approve staging deploy'
    })
    assert.equal(missingMeta.ok, false)
    assert.equal(missingMeta.code, 'INVALID_BINDING')

    // 3. Live showBotItem owner mismatch rejected
    liveItemState.owner = { botId: 'b99', name: 'Other Bot' }
    const badOwner = await worker.request('triage.approve', {
      id: 'bot-item:u-124',
      itemUid: 'u-124',
      itemNumber: 124,
      botName: 'Deploy Bot',
      expectedEventId: 'e4547',
      expectedLastEventId: 'e4548',
      expectedVersion: 3,
      questionIndex: 0,
      questionText: 'Proceed with staging rollout?',
      multi: false,
      choiceIndex: 0,
      choiceLabel: 'Approve staging deploy'
    })
    assert.equal(badOwner.ok, false)
    assert.equal(badOwner.code, 'ITEM_CHANGED')
    liveItemState.owner = { botId: 'b2', name: 'Deploy Bot' }

    // 4. Live showBotItem lastEventId changed rejected
    liveItemState.lastEventId = 'e4599'
    const badLastEv = await worker.request('triage.approve', {
      id: 'bot-item:u-124',
      itemUid: 'u-124',
      itemNumber: 124,
      botName: 'Deploy Bot',
      expectedEventId: 'e4547',
      expectedLastEventId: 'e4548',
      expectedVersion: 3,
      questionIndex: 0,
      questionText: 'Proceed with staging rollout?',
      multi: false,
      choiceIndex: 0,
      choiceLabel: 'Approve staging deploy'
    })
    assert.equal(badLastEv.ok, false)
    assert.equal(badLastEv.code, 'ITEM_CHANGED')
    liveItemState.lastEventId = 'e4548'

    // 4b. P1 #1: Missing questionText / multi rejected (INVALID_BINDING), and live questionText change with same option label rejected (OPTION_MISMATCH)!
    const missingQuestionText = await worker.request('triage.approve', {
      id: 'bot-item:u-124',
      itemUid: 'u-124',
      itemNumber: 124,
      botName: 'Deploy Bot',
      expectedEventId: 'e4547',
      expectedLastEventId: 'e4548',
      expectedVersion: 3,
      questionIndex: 0,
      choiceIndex: 0,
      choiceLabel: 'Approve staging deploy'
    })
    assert.equal(missingQuestionText.ok, false)
    assert.equal(missingQuestionText.code, 'INVALID_BINDING')

    const origQuestion = liveItemState.question!.decisions![0].question
    liveItemState.question!.decisions![0].question = 'Proceed with production wipe?'
    const changedQuestionSameLabel = await worker.request('triage.approve', {
      id: 'bot-item:u-124',
      itemUid: 'u-124',
      itemNumber: 124,
      botName: 'Deploy Bot',
      expectedEventId: 'e4547',
      expectedLastEventId: 'e4548',
      expectedVersion: 3,
      questionIndex: 0,
      questionText: origQuestion,
      multi: false,
      choiceIndex: 0,
      choiceLabel: 'Approve staging deploy'
    })
    assert.equal(changedQuestionSameLabel.ok, false)
    assert.equal(changedQuestionSameLabel.code, 'OPTION_MISMATCH')
    liveItemState.question!.decisions![0].question = origQuestion

    // 5. Blocked agent missing updatedAt rejected
    const noTsBlocked = await worker.request('triage.approve', {
      id: 'agent-blocked:chat-blocked-no-ts',
      customText: 'Yes proceed'
    })
    assert.equal(noTsBlocked.ok, false)

    assert.equal(sentReplies.length, 0)
    await worker.deactivate()

    // 6. Single-question multi-select supports customText AND structured answers,
    //    while rejecting legacy single-select choiceIndex without answers!
    const multi = makeFakeCli({ multiDecision: true })
    const worker2 = await mountWorker(
      {
        default(orca: OrcaWorkerApi) {
          createWorkerRuntime(orca, { cli: multi.cli, now: () => NOW, enablePolling: false })
        }
      },
      { host }
    )
    await worker2.request('triage.snapshot', { force: true })

    // Legacy single-select payload on a multi:true item MUST be rejected
    const singleOnMulti = await worker2.request('triage.approve', {
      id: 'bot-item:u-124',
      itemUid: 'u-124',
      itemNumber: 124,
      botName: 'Deploy Bot',
      expectedEventId: 'e4547',
      expectedLastEventId: 'e4548',
      expectedVersion: 3,
      versionKey: 'v3:e4547:e4548',
      questionIndex: 0,
      questionText: 'Select target regions',
      multi: false,
      choiceIndex: 0,
      choiceLabel: 'us-east-1'
    })
    assert.equal(singleOnMulti.ok, false)
    assert.equal(singleOnMulti.code, 'OPTION_MISMATCH')
    assert.equal(multi.sentReplies.length, 0)

    // Structured multi-select with tampered label or mismatched questionText MUST be rejected
    const tamperedMulti = await worker2.request('triage.approve', {
      id: 'bot-item:u-124',
      itemUid: 'u-124',
      itemNumber: 124,
      botName: 'Deploy Bot',
      expectedEventId: 'e4547',
      expectedLastEventId: 'e4548',
      expectedVersion: 3,
      versionKey: 'v3:e4547:e4548',
      answers: [
        {
          questionIndex: 0,
          questionText: 'Select target regions',
          multi: true,
          selectedChoiceIndices: [0, 1],
          selectedChoiceLabels: ['us-east-1', 'ap-south-1']
        }
      ]
    })
    assert.equal(tamperedMulti.ok, false)
    assert.equal(tamperedMulti.code, 'OPTION_MISMATCH')
    assert.equal(multi.sentReplies.length, 0)

    const wrongQTextMulti = await worker2.request('triage.approve', {
      id: 'bot-item:u-124',
      itemUid: 'u-124',
      itemNumber: 124,
      botName: 'Deploy Bot',
      expectedEventId: 'e4547',
      expectedLastEventId: 'e4548',
      expectedVersion: 3,
      versionKey: 'v3:e4547:e4548',
      answers: [
        {
          questionIndex: 0,
          questionText: 'Delete target regions?',
          multi: true,
          selectedChoiceIndices: [0, 1],
          selectedChoiceLabels: ['us-east-1', 'eu-west-1']
        }
      ]
    })
    assert.equal(wrongQTextMulti.ok, false)
    assert.equal(wrongQTextMulti.code, 'OPTION_MISMATCH')
    assert.equal(multi.sentReplies.length, 0)

    // Valid structured multi-select submission succeeds and formats in Orca native `question → label1, label2` syntax
    const validMulti = await worker2.request('triage.approve', {
      id: 'bot-item:u-124',
      itemUid: 'u-124',
      itemNumber: 124,
      botName: 'Deploy Bot',
      expectedEventId: 'e4547',
      expectedLastEventId: 'e4548',
      expectedVersion: 3,
      versionKey: 'v3:e4547:e4548',
      answers: [
        {
          questionIndex: 0,
          questionText: 'Select target regions',
          multi: true,
          selectedChoiceIndices: [1, 0],
          selectedChoiceLabels: ['eu-west-1', 'us-east-1']
        }
      ]
    })
    assert.equal(validMulti.ok, true)
    assert.equal(multi.sentReplies.length, 1)
    assert.equal(
      multi.sentReplies[0]?.text,
      '[审批决策 · 事项 #124「Promote v2.4.0-rc2 to staging」]\nSelect target regions → us-east-1, eu-west-1'
    )
    await worker2.deactivate()

    // 7. Single-question multi-select also allows inline customText when user types custom reply
    const multiCustom = makeFakeCli({ multiDecision: true })
    const host3 = mockHost({
      results: {
        'workspace.list': { workspaces: [], truncated: false },
        'workspace.readContext': null,
        'statusBar.update': { ok: true }
      }
    })
    const worker3 = await mountWorker(
      {
        default(orca: OrcaWorkerApi) {
          createWorkerRuntime(orca, { cli: multiCustom.cli, now: () => NOW, enablePolling: false })
        }
      },
      { host: host3 }
    )
    await worker3.request('triage.snapshot', { force: true })
    const customOnMulti = await worker3.request('triage.approve', {
      id: 'bot-item:u-124',
      itemUid: 'u-124',
      itemNumber: 124,
      botName: 'Deploy Bot',
      expectedEventId: 'e4547',
      expectedLastEventId: 'e4548',
      expectedVersion: 3,
      versionKey: 'v3:e4547:e4548',
      questionIndex: 0,
      questionText: 'Select target regions',
      multi: true,
      customText: 'Deploy us-east-1 first, then eu-west-1 tomorrow'
    })
    assert.equal(customOnMulti.ok, true)
    assert.equal(multiCustom.sentReplies.length, 1)
    await worker3.deactivate()
  })

  test('Multi-question approvals: validates every question index, multi flag, and label against live showBotItem and formats all lines cleanly', async () => {
    const multiQ = makeFakeCli()
    multiQ.liveItemState.question = {
      eventId: 'e7777',
      gist: 'Configure release settings before promoting.',
      decisions: [
        {
          question: 'Select rollout ring',
          multi: false,
          replies: [
            { label: 'Canary 10%', detail: 'Low blast radius', recommended: true },
            { label: 'Full 100%', detail: 'Immediate rollout', recommended: false }
          ]
        },
        {
          question: 'Enable safeguards',
          multi: true,
          replies: [
            { label: 'Auto-rollback', recommended: true },
            { label: 'Strict CSP', recommended: false },
            { label: 'Audit logging', recommended: false }
          ]
        }
      ]
    }
    multiQ.liveItemState.lastEventId = 'e7778'
    multiQ.liveItemState.version = 5

    const host = mockHost({
      results: {
        'workspace.list': { workspaces: [], truncated: false },
        'workspace.readContext': null,
        'statusBar.update': { ok: true }
      }
    })
    const worker = await mountWorker(
      {
        default(orca: OrcaWorkerApi) {
          createWorkerRuntime(orca, { cli: multiQ.cli, now: () => NOW, enablePolling: false })
        }
      },
      { host }
    )
    const snap = await worker.request('triage.snapshot', { force: true })
    assert.equal(snap.approvals[0]?.requiresManualReview, false)
    assert.equal(snap.approvals[0]?.canQuickReply, false)

    const basePayload = {
      id: 'bot-item:u-124',
      itemUid: 'u-124',
      itemNumber: 124,
      botName: 'Deploy Bot',
      expectedEventId: 'e7777',
      expectedLastEventId: 'e7778',
      expectedVersion: 5,
      versionKey: 'v5:e7777:e7778'
    }

    // 1. Bare customText without structured answers on multi-question MUST be rejected
    const bareCustom = await worker.request('triage.approve', {
      ...basePayload,
      questionIndex: 0,
      customText: 'Go ahead'
    })
    assert.equal(bareCustom.ok, false)
    assert.equal(bareCustom.code, 'INVALID_BINDING')

    // 2. Partial answers (missing Q2) MUST be rejected
    const partialAns = await worker.request('triage.approve', {
      ...basePayload,
      answers: [
        {
          questionIndex: 0,
          questionText: 'Select rollout ring',
          multi: false,
          selectedChoiceIndices: [0],
          selectedChoiceLabels: ['Canary 10%']
        }
      ]
    })
    assert.equal(partialAns.ok, false)
    assert.equal(partialAns.code, 'INVALID_BINDING')

    // 3. Multiple indices on single-select Q1 MUST be rejected
    const multiOnSingle = await worker.request('triage.approve', {
      ...basePayload,
      answers: [
        {
          questionIndex: 0,
          questionText: 'Select rollout ring',
          multi: false,
          selectedChoiceIndices: [0, 1],
          selectedChoiceLabels: ['Canary 10%', 'Full 100%']
        },
        {
          questionIndex: 1,
          questionText: 'Enable safeguards',
          multi: true,
          selectedChoiceIndices: [0],
          selectedChoiceLabels: ['Auto-rollback']
        }
      ]
    })
    assert.equal(multiOnSingle.ok, false)
    assert.equal(multiOnSingle.code, 'OPTION_MISMATCH')

    // 4. Live showBotItem mutates Q2 from multi:true to multi:false before send -> rejected!
    const origShow = multiQ.cli.showBotItem.bind(multiQ.cli)
    let flipQ2ToSingle = true
    multiQ.cli.showBotItem = async (uid) => {
      const res = await origShow(uid)
      if (flipQ2ToSingle && res.ok && res.item?.question?.decisions) {
        return {
          ...res,
          item: {
            ...res.item,
            question: {
              ...res.item.question,
              decisions: res.item.question.decisions.map((d, idx) =>
                idx === 1 ? { ...d, multi: false } : d
              )
            }
          }
        }
      }
      return res
    }
    const flippedLive = await worker.request('triage.approve', {
      ...basePayload,
      answers: [
        {
          questionIndex: 0,
          questionText: 'Select rollout ring',
          multi: false,
          selectedChoiceIndices: [0],
          selectedChoiceLabels: ['Canary 10%']
        },
        {
          questionIndex: 1,
          questionText: 'Enable safeguards',
          multi: true,
          selectedChoiceIndices: [0, 2],
          selectedChoiceLabels: ['Auto-rollback', 'Audit logging']
        }
      ]
    })
    assert.equal(flippedLive.ok, false)
    assert.equal(flippedLive.code, 'OPTION_MISMATCH')
    assert.equal(multiQ.sentReplies.length, 0)

    // 5. Valid live check & full structured multi-question submission succeeds!
    flipQ2ToSingle = false
    const okRes = await worker.request('triage.approve', {
      ...basePayload,
      answers: [
        {
          questionIndex: 0,
          questionText: 'Select rollout ring',
          multi: false,
          selectedChoiceIndices: [0],
          selectedChoiceLabels: ['Canary 10%']
        },
        {
          questionIndex: 1,
          questionText: 'Enable safeguards',
          multi: true,
          selectedChoiceIndices: [2, 0],
          selectedChoiceLabels: ['Audit logging', 'Auto-rollback']
        }
      ]
    })
    assert.equal(okRes.ok, true)
    assert.equal(multiQ.sentReplies.length, 1)
    assert.equal(
      multiQ.sentReplies[0]?.text,
      '[审批决策 · 事项 #124「Promote v2.4.0-rc2 to staging」]\nSelect rollout ring → Canary 10%\nEnable safeguards → Auto-rollback, Audit logging'
    )

    await worker.deactivate()
  })

  test('Item 4: instant removal + broadcast on approve, and stale in-flight refresh cannot resurrect answered item', async () => {
    const fake = makeFakeCli()
    const host = mockHost({
      results: {
        'workspace.list': { workspaces: [], truncated: false },
        'workspace.readContext': null,
        'statusBar.update': { ok: true }
      }
    })
    const worker = await mountWorker(
      {
        default(orca: OrcaWorkerApi) {
          createWorkerRuntime(orca, { cli: fake.cli, now: () => NOW, enablePolling: false })
        }
      },
      { host }
    )

    await worker.request('triage.snapshot', { force: true })

    // Start a slow refresh BEFORE approving
    fake.setListDelayMs(80)
    const slowRefreshPromise = worker.request('triage.snapshot', { force: true })

    // While slow refresh is in-flight, approve the item!
    const approveRes = await worker.request('triage.approve', {
      id: 'bot-item:u-124',
      itemUid: 'u-124',
      itemNumber: 124,
      botName: 'Deploy Bot',
      expectedEventId: 'e4547',
      expectedLastEventId: 'e4548',
      expectedVersion: 3,
      versionKey: 'v3:e4547:e4548',
      questionIndex: 0,
      questionText: 'Proceed with staging rollout?',
      multi: false,
      choiceIndex: 0,
      choiceLabel: 'Approve staging deploy'
    })
    assert.equal(approveRes.ok, true)

    // Immediate post after approve must have 0 approvals!
    const latestPost = worker.posts[worker.posts.length - 1]?.payload as { counts?: { approvals?: number } }
    assert.equal(latestPost?.counts?.approvals, 0)

    await slowRefreshPromise
    // Wait briefly for follow-up refresh to settle
    await new Promise((r) => setTimeout(r, 120))
    const finalSnap = await worker.request('triage.snapshot')
    assert.equal(finalSnap.counts.approvals, 0, 'In-flight old refresh must never resurrect approved item')

    // Second click on same versionKey is rejected (either ITEM_NOT_FOUND or ALREADY_ANSWERED)
    const secondClick = await worker.request('triage.approve', {
      id: 'bot-item:u-124',
      itemUid: 'u-124',
      itemNumber: 124,
      botName: 'Deploy Bot',
      expectedEventId: 'e4547',
      expectedLastEventId: 'e4548',
      expectedVersion: 3,
      versionKey: 'v3:e4547:e4548',
      questionIndex: 0,
      questionText: 'Proceed with staging rollout?',
      multi: false,
      choiceIndex: 0,
      choiceLabel: 'Approve staging deploy'
    })
    assert.equal(secondClick.ok, false)
    assert.equal(fake.sentReplies.length, 1)

    await worker.deactivate()
  })

  test('Item 5 & 7: startup total CLI failure preserves persisted disk cache snapshot without overwriting it and blocks approval', async () => {
    const persistedCache = {
      generatedAt: NOW - 60_000,
      focusedWorkspaceKey: null,
      defaultScope: 'all',
      counts: { approvals: 1, reviews: 0, unreadReviews: 0, running: 0, archived: 0 },
      workspaces: [],
      approvals: [
        {
          id: 'bot-item:u-cached',
          kind: 'bot_item',
          title: 'Persisted cached approval',
          sourceName: 'Deploy Bot',
          sourceKind: 'bot',
          botId: 'b2',
          botName: 'Deploy Bot',
          workspaceKey: 'bot:local:b2',
          itemNumber: 99,
          itemUid: 'u-cached',
          itemVersion: 1,
          eventId: 'e1',
          lastEventId: 'e1',
          versionKey: 'v1:e1:e1',
          sessionId: 'c-cached',
          context: 'Cached summary',
          decisions: [],
          links: [],
          waitingSince: NOW - 120_000,
          seen: false
        }
      ],
      reviews: [],
      running: [],
      archived: []
    }

    const fake = makeFakeCli({ failAll: true })
    const host = mockHost({
      storage: { [CACHE_KEY]: persistedCache },
      results: {
        'workspace.list': { workspaces: [], truncated: false },
        'workspace.readContext': null,
        'statusBar.update': { ok: true }
      }
    })

    const worker = await mountWorker(
      {
        default(orca: OrcaWorkerApi) {
          createWorkerRuntime(orca, { cli: fake.cli, now: () => NOW, enablePolling: false })
        }
      },
      { host }
    )

    const snap = await worker.request('triage.snapshot', { force: true })
    assert.equal(snap.stale, true)
    assert.equal(snap.counts.approvals, 1)
    assert.equal(snap.approvals[0]?.itemUid, 'u-cached')
    assert.ok(snap.warning)

    // Disk cache must still hold the preserved snapshot, NOT overwritten with empty!
    const diskCache = host.data().storage[CACHE_KEY] as { approvals?: unknown[] }
    assert.equal(diskCache?.approvals?.length, 1)

    // Approval strictly blocked while stale
    const blocked = await worker.request('triage.approve', {
      id: 'bot-item:u-cached',
      itemUid: 'u-cached',
      itemNumber: 99,
      botName: 'Deploy Bot',
      expectedEventId: 'e1',
      expectedVersion: 1,
      questionIndex: 0,
      customText: 'Approve'
    })
    assert.equal(blocked.ok, false)
    assert.equal(blocked.code, 'SNAPSHOT_STALE')

    await worker.deactivate()
  })

  test('outcome_unknown timeout never retries and notifications stay count-only', async () => {
    const slow = makeFakeCli({
      sendDelayMs: 40,
      sendResult: {
        ok: false,
        status: 'outcome_unknown',
        code: 'OUTCOME_UNKNOWN',
        error: 'outcome unknown'
      }
    })
    const notifications: Array<{ title: string; body?: string }> = []
    const host = mockHost({
      settings: { notifyOnNeedsYou: true },
      results: {
        'workspace.list': { workspaces: [], truncated: false },
        'workspace.readContext': null,
        'statusBar.update': { ok: true },
        'notifications.show': (params: unknown) => {
          notifications.push(params as { title: string; body?: string })
          return { delivered: true }
        }
      }
    })
    const worker = await mountWorker(
      {
        default(orca: OrcaWorkerApi) {
          createWorkerRuntime(orca, { cli: slow.cli, now: () => NOW, enablePolling: false })
        }
      },
      { host }
    )

    await worker.request('triage.snapshot', { force: true })

    // Trigger new approval version -> count-only notification
    slow.liveItemState.question = { ...slow.liveItemState.question, eventId: 'e9999' }
    slow.liveItemState.lastEventId = 'e9999'
    slow.liveItemState.version = 4
    await worker.request('triage.snapshot', { force: true })
    assert.equal(notifications.length, 1)
    assert.equal(notifications[0]?.body, '1 item needs your approval')

    // Concurrent double-click with outcome_unknown
    const [r1, r2] = await Promise.all([
      worker.request('triage.approve', {
        id: 'bot-item:u-124',
        itemUid: 'u-124',
        itemNumber: 124,
        botName: 'Deploy Bot',
        expectedEventId: 'e9999',
        expectedLastEventId: 'e9999',
        expectedVersion: 4,
        versionKey: 'v4:e9999:e9999',
        questionIndex: 0,
        questionText: 'Proceed with staging rollout?',
        multi: false,
        choiceIndex: 0,
        choiceLabel: 'Approve staging deploy'
      }),
      worker.request('triage.approve', {
        id: 'bot-item:u-124',
        itemUid: 'u-124',
        itemNumber: 124,
        botName: 'Deploy Bot',
        expectedEventId: 'e9999',
        expectedLastEventId: 'e9999',
        expectedVersion: 4,
        versionKey: 'v4:e9999:e9999',
        questionIndex: 0,
        questionText: 'Proceed with staging rollout?',
        multi: false,
        choiceIndex: 0,
        choiceLabel: 'Approve staging deploy'
      })
    ])
    assert.deepEqual([r1.code, r2.code].sort(), ['IN_FLIGHT', 'OUTCOME_UNKNOWN'])
    assert.equal(slow.sentReplies.length, 1)

    await worker.deactivate()
  })

  test('Third-pass Findings 1 & 2: aborts send if lastSnapshot changes to v2 during showBotItem await, preserves v2 on optimistic eviction, rejects degraded/truncated live listAgents and missing agent-blocked bindings, and rejects readFull version mismatch', async () => {
    const host = mockHost({
      results: {
        'workspace.list': { workspaces: [], truncated: false },
        'workspace.readContext': null,
        'statusBar.update': { ok: true }
      }
    })

    // 1. Background refresh pushes v2 while showBotItem is awaiting -> MUST abort send!
    const race = makeFakeCli()
    let releaseShowItem: (() => void) | null = null
    const baseShow = race.cli.showBotItem.bind(race.cli)
    const v1SnapshotOfItem = { ...race.liveItemState }
    race.cli.showBotItem = async (uid) => {
      await new Promise<void>((resolve) => {
        releaseShowItem = resolve
      })
      // Return v1 from showBotItem while lastSnapshot has already advanced to v2!
      if (uid === 'u-124') return { ok: true, item: v1SnapshotOfItem }
      return baseShow(uid)
    }

    const wRace = await mountWorker(
      {
        default(orca: OrcaWorkerApi) {
          createWorkerRuntime(orca, { cli: race.cli, now: () => NOW, enablePolling: false })
        }
      },
      { host }
    )
    await wRace.request('triage.snapshot', { force: true })

    // Start v1 approval (pauses inside showBotItem)
    const approveV1Promise = wRace.request('triage.approve', {
      id: 'bot-item:u-124',
      itemUid: 'u-124',
      itemNumber: 124,
      botName: 'Deploy Bot',
      expectedEventId: 'e4547',
      expectedLastEventId: 'e4548',
      expectedVersion: 3,
      versionKey: 'v3:e4547:e4548',
      questionIndex: 0,
      questionText: 'Proceed with staging rollout?',
      multi: false,
      choiceIndex: 0,
      choiceLabel: 'Approve staging deploy'
    })

    // Advance server state to v2 and force snapshot refresh so lastSnapshot now holds v2
    race.liveItemState.version = 4
    race.liveItemState.lastEventId = 'e5000'
    race.liveItemState.question = { ...race.liveItemState.question, eventId: 'e5000' }
    await wRace.request('triage.snapshot', { force: true })

    // Now let showBotItem resolve -> pre-dispatch re-check against lastSnapshot MUST abort send!
    releaseShowItem?.()
    const raceRes = await approveV1Promise
    assert.equal(raceRes.ok, false)
    assert.equal(raceRes.code, 'ITEM_CHANGED')
    assert.equal(race.sentReplies.length, 0)

    // 2. readFull MUST reject stale versionKey for both itemUid and sessionId!
    const staleItemRead = await wRace.request('triage.readFull', {
      itemUid: 'u-124',
      versionKey: 'v3:e4547:e4548'
    })
    assert.equal(staleItemRead.ok, false)
    assert.match(staleItemRead.error ?? '', /已更新/)

    const staleSessionRead = await wRace.request('triage.readFull', {
      sessionId: 'c-auth',
      versionKey: 'stale-signature'
    })
    assert.equal(staleSessionRead.ok, false)
    assert.match(staleSessionRead.error ?? '', /已更新/)

    await wRace.deactivate()

    // 3. agent-blocked: missing expectedUpdatedAt/versionKey rejected, and truncated/degraded live listAgents rejected!
    const blockedUpdatedAt = NOW - 5000
    const blocked = makeFakeCli({
      extraAgents: [
        {
          orcaSessionId: 'chat-blocked-1',
          kind: 'chat',
          agent: 'codex',
          state: 'blocked',
          workspace: 'acme-api',
          title: 'Blocked chat',
          lastAssistantMessage: 'Confirm migration?',
          updatedAt: blockedUpdatedAt
        }
      ]
    })
    let returnTruncatedLiveAgents = false
    const origListAgents = blocked.cli.listAgents.bind(blocked.cli)
    blocked.cli.listAgents = async () => {
      const res = await origListAgents()
      if (returnTruncatedLiveAgents) {
        return { ...res, truncated: true, degraded: true, error: 'truncated' }
      }
      return res
    }

    const wBlocked = await mountWorker(
      {
        default(orca: OrcaWorkerApi) {
          createWorkerRuntime(orca, { cli: blocked.cli, now: () => NOW, enablePolling: false })
        }
      },
      { host }
    )
    const blockedSnap = await wBlocked.request('triage.snapshot', { force: true })
    const blockedItem = blockedSnap.approvals.find((a) => a.id === 'agent-blocked:chat-blocked-1')
    assert.ok(blockedItem)

    // Missing expectedUpdatedAt / versionKey -> INVALID_BINDING
    const missingBinding = await wBlocked.request('triage.approve', {
      id: 'agent-blocked:chat-blocked-1',
      customText: 'Yes'
    })
    assert.equal(missingBinding.ok, false)
    assert.equal(missingBinding.code, 'INVALID_BINDING')

    // Complete binding, but live listAgents returns truncated/degraded -> VERIFY_FAILED (MUST NOT SEND)
    returnTruncatedLiveAgents = true
    const truncatedRes = await wBlocked.request('triage.approve', {
      id: 'agent-blocked:chat-blocked-1',
      expectedUpdatedAt: blockedUpdatedAt,
      versionKey: blockedItem.versionKey,
      customText: 'Yes'
    })
    assert.equal(truncatedRes.ok, false)
    assert.equal(truncatedRes.code, 'VERIFY_FAILED')
    assert.equal(blocked.sentReplies.length, 0)

    await wBlocked.deactivate()

    // 4. Version-exact optimistic eviction: if v2 arrives while sendChatReply is in-flight for v1,
    // optimistic eviction MUST NOT delete v2 from lastSnapshot!
    const evict = makeFakeCli()
    let releaseSend: (() => void) | null = null
    evict.cli.sendChatReply = async (sid, text, botName) => {
      await new Promise<void>((resolve) => {
        releaseSend = resolve
      })
      evict.sentReplies.push({ sessionId: sid, text, botName })
      return { ok: true, status: 'accepted' }
    }
    const wEvict = await mountWorker(
      {
        default(orca: OrcaWorkerApi) {
          createWorkerRuntime(orca, { cli: evict.cli, now: () => NOW, enablePolling: false })
        }
      },
      { host }
    )
    await wEvict.request('triage.snapshot', { force: true })

    const sendV1Promise = wEvict.request('triage.approve', {
      id: 'bot-item:u-124',
      itemUid: 'u-124',
      itemNumber: 124,
      botName: 'Deploy Bot',
      expectedEventId: 'e4547',
      expectedLastEventId: 'e4548',
      expectedVersion: 3,
      versionKey: 'v3:e4547:e4548',
      questionIndex: 0,
      questionText: 'Proceed with staging rollout?',
      multi: false,
      choiceIndex: 0,
      choiceLabel: 'Approve staging deploy'
    })
    // Wait until sendChatReply is entered
    await new Promise((r) => setTimeout(r, 15))
    // Now v2 arrives in lastSnapshot BEFORE sendChatReply returns!
    evict.liveItemState.version = 4
    evict.liveItemState.lastEventId = 'e5001'
    evict.liveItemState.question = { ...evict.liveItemState.question, eventId: 'e5001' }
    await wEvict.request('triage.snapshot', { force: true })
    releaseSend?.()
    const evictRes = await sendV1Promise
    assert.equal(evictRes.ok, true)
    // v2 must STILL be present in snapshot (never evicted by v1's optimistic removal!)
    const afterEvict = await wEvict.request('triage.snapshot')
    assert.equal(afterEvict.approvals.length, 1)
    assert.equal(afterEvict.approvals[0]?.versionKey, 'v4:e5001:e5001')

    await wEvict.deactivate()
  })

  test('TOCTOU semaphore queue guard: changing item to v2 multi-select while sendChatReply waits for CLI semaphore spawns ZERO agent send processes', async () => {
    if (process.platform === 'win32') return

    const dir = mkdtempSync(join(tmpdir(), 'triage-toctou-'))
    const binPath = join(dir, 'fake-orca')
    const logPath = join(dir, 'spawn.log')
    const holdFlagPath = join(dir, 'hold.flag')
    const versionFilePath = join(dir, 'version.txt')

    writeFileSync(versionFilePath, 'v1', 'utf8')
    writeFileSync(logPath, '', 'utf8')

    // Stub CLI executable:
    // - `agent read`: holds the CLI semaphore slot while `hold.flag` exists (simulating saturated read slots)
    // - `bot item show`: returns v1 when version.txt=v1
    // - `bot item list`: returns v1 or v2 multi-select according to version.txt
    // - `agent send`: appends `AGENT_SEND_SPAWNED` to spawn.log (must stay 0!)
    const script = `#!/usr/bin/env node
const fs = require('fs');
const args = process.argv.slice(2);
const logPath = ${JSON.stringify(logPath)};
const holdFlagPath = ${JSON.stringify(holdFlagPath)};
const versionFilePath = ${JSON.stringify(versionFilePath)};
fs.appendFileSync(logPath, args.slice(0, 3).join(' ') + '\\n');

const v1Item = {
  uid: 'u-124',
  number: 124,
  owner: { botId: 'b2', name: 'Deploy Bot' },
  title: 'Promote v2.4.0-rc2 to staging',
  status: 'needs_you',
  version: 3,
  lastEventId: 'e4548',
  chat: { id: 'c-deploy', kind: 'chat', title: 'Staging rollout' },
  question: {
    eventId: 'e4547',
    gist: 'Ready to promote.',
    decisions: [{
      question: 'Proceed?',
      replies: [{ label: 'Approve staging deploy', recommended: true }]
    }]
  },
  lastActivityAt: ${NOW - 60_000}
};

const v2MultiItem = {
  ...v1Item,
  version: 4,
  lastEventId: 'e9000',
  question: {
    eventId: 'e9000',
    gist: 'Updated to multi-select.',
    decisions: [{
      question: 'Pick target clusters',
      multi: true,
      replies: [
        { label: 'us-east-1', recommended: true },
        { label: 'eu-west-1', recommended: false }
      ]
    }]
  }
};

function currentItem() {
  return fs.readFileSync(versionFilePath, 'utf8').trim() === 'v2' ? v2MultiItem : v1Item;
}

if (args[0] === 'agent' && args[1] === 'read') {
  const waitLoop = () => {
    if (fs.existsSync(holdFlagPath)) {
      setTimeout(waitLoop, 15);
      return;
    }
    console.log(JSON.stringify({ ok: true, result: { entries: [{ kind: 'message', role: 'assistant', text: 'ok' }] } }));
  };
  waitLoop();
} else if (args[0] === 'agent' && args[1] === 'send') {
  fs.appendFileSync(logPath, 'AGENT_SEND_SPAWNED\\n');
  console.log(JSON.stringify({ ok: true, result: { accepted: true } }));
} else if (args[0] === 'bot' && args[1] === 'list') {
  console.log(JSON.stringify({ ok: true, result: { bots: [{ id: 'b2', name: 'Deploy Bot', agent: 'opencode' }] } }));
} else if (args[0] === 'bot' && args[1] === 'item' && args[2] === 'list') {
  console.log(JSON.stringify({ ok: true, result: { items: [currentItem()] } }));
} else if (args[0] === 'bot' && args[1] === 'item' && args[2] === 'show') {
  console.log(JSON.stringify({ ok: true, result: { item: currentItem() } }));
} else if (args[0] === 'bot' && args[1] === 'chats') {
  console.log(JSON.stringify({ ok: true, result: { chats: [] } }));
} else if (args[0] === 'agent' && args[1] === 'list') {
  console.log(JSON.stringify({ ok: true, result: { agents: [] } }));
} else {
  console.log(JSON.stringify({ ok: true, result: {} }));
}
`
    try {
      writeFileSync(binPath, script, 'utf8')
      chmodSync(binPath, 0o755)

      // Concurrency = 2:
      // - 1 slot for holding read, 1 slot for background refresh OR saturate both slots then let refresh update lastSnapshot
      // Use a thin wrapper around real createOrcaCliClient(binPath, { maxConcurrency: 1 }) so we can saturate
      // the single semaphore slot right after `showBotItem` resolves, before `sendChatReply` acquires it,
      // while letting a separate snapshot refresh update `lastSnapshot` to v2 multi-select!
      const realCli = createOrcaCliClient(binPath, { maxConcurrency: 1 })
      let holdPromise: Promise<unknown> | null = null
      let refreshAfterShow: (() => Promise<void>) | null = null

      const wrappedCli: OrcaCliClient = {
        ...realCli,
        // Exercise the sendChatReply({ beforeSpawn }) queue-wait guard specifically in this test
        verifyAndSendBotItemApproval: undefined,
        async listBots() {
          // Allow background refresh to complete while realCli's semaphore is held by readLatestReply
          return { ok: true, data: [{ id: 'b2', name: 'Deploy Bot', agent: 'opencode' }] }
        },
        async listBotItems() {
          const isV2 = readFileSync(versionFilePath, 'utf8').trim() === 'v2'
          return {
            ok: true,
            data: [
              isV2
                ? {
                    uid: 'u-124',
                    number: 124,
                    owner: { botId: 'b2', name: 'Deploy Bot' },
                    title: 'Promote v2.4.0-rc2 to staging',
                    status: 'needs_you',
                    version: 4,
                    lastEventId: 'e9000',
                    chat: { id: 'c-deploy', kind: 'chat', title: 'Staging rollout' },
                    question: {
                      eventId: 'e9000',
                      gist: 'Updated to multi-select.',
                      decisions: [
                        {
                          question: 'Pick target clusters',
                          multi: true,
                          replies: [
                            { label: 'us-east-1', recommended: true },
                            { label: 'eu-west-1', recommended: false }
                          ]
                        }
                      ]
                    },
                    lastActivityAt: NOW - 60_000
                  }
                : {
                    uid: 'u-124',
                    number: 124,
                    owner: { botId: 'b2', name: 'Deploy Bot' },
                    title: 'Promote v2.4.0-rc2 to staging',
                    status: 'needs_you',
                    version: 3,
                    lastEventId: 'e4548',
                    chat: { id: 'c-deploy', kind: 'chat', title: 'Staging rollout' },
                    question: {
                      eventId: 'e4547',
                      gist: 'Ready to promote.',
                      decisions: [
                        {
                          question: 'Proceed?',
                          replies: [{ label: 'Approve staging deploy', recommended: true }]
                        }
                      ]
                    },
                    lastActivityAt: NOW - 60_000
                  }
            ]
          }
        },
        async listBotChats() {
          return { ok: true, data: [] }
        },
        async listBotWork() {
          return { ok: true, data: [] }
        },
        async listAgents() {
          return { ok: true, data: [] }
        },
        async showBotItem(uid) {
          const res = await realCli.showBotItem(uid)
          // Immediately occupy the single realCli semaphore slot before `sendChatReply` is called!
          writeFileSync(holdFlagPath, '1', 'utf8')
          holdPromise = realCli.readLatestReply('c-deploy')
          return res
        },
        async sendChatReply(sid, text, botName, sendOpts) {
          // Enqueue onto realCli's saturated semaphore (waits behind holdPromise)
          const sendPromise = realCli.sendChatReply(sid, text, botName, sendOpts)
          // While sendChatReply is queued waiting for the semaphore slot, switch server to v2 multi-select
          // and run a background refresh so worker's `lastSnapshot` now holds v2 multi-select!
          writeFileSync(versionFilePath, 'v2', 'utf8')
          await refreshAfterShow?.()
          // Now release the semaphore slot so sendChatReply wakes up and runs `beforeSpawn`!
          rmSync(holdFlagPath, { force: true })
          await holdPromise
          return sendPromise
        }
      }

      const host = mockHost({
        results: {
          'workspace.list': { workspaces: [], truncated: false },
          'workspace.readContext': null,
          'statusBar.update': { ok: true }
        }
      })

      const worker = await mountWorker(
        {
          default(orca: OrcaWorkerApi) {
            createWorkerRuntime(orca, { cli: wrappedCli, now: () => NOW, enablePolling: false })
          }
        },
        { host }
      )

      refreshAfterShow = async () => {
        await worker.request('triage.snapshot', { force: true })
      }

      const initialSnap = await worker.request('triage.snapshot', { force: true })
      assert.equal(initialSnap.approvals[0]?.versionKey, 'v3:e4547:e4548')

      const approveRes = await worker.request('triage.approve', {
        id: 'bot-item:u-124',
        itemUid: 'u-124',
        itemNumber: 124,
        botName: 'Deploy Bot',
        expectedEventId: 'e4547',
        expectedLastEventId: 'e4548',
        expectedVersion: 3,
        versionKey: 'v3:e4547:e4548',
        questionIndex: 0,
        questionText: 'Proceed?',
        multi: false,
        choiceIndex: 0,
        choiceLabel: 'Approve staging deploy'
      })

      assert.equal(approveRes.ok, false)
      assert.equal(approveRes.code, 'ITEM_CHANGED')

      const spawnLog = readFileSync(logPath, 'utf8')
      assert.equal(
        spawnLog.includes('AGENT_SEND_SPAWNED'),
        false,
        'agent send process MUST NOT spawn when item changed to v2 multi-select during semaphore wait'
      )

      await worker.deactivate()
      realCli.dispose?.()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('TOCTOU semaphore queue guard (multi-select): mutating options while multi-select submission waits for CLI semaphore spawns ZERO agent send processes', async () => {
    if (process.platform === 'win32') return

    const dir = mkdtempSync(join(tmpdir(), 'triage-toctou-multi-'))
    const binPath = join(dir, 'fake-orca')
    const logPath = join(dir, 'spawn.log')
    const holdFlagPath = join(dir, 'hold.flag')
    const versionFilePath = join(dir, 'version.txt')

    writeFileSync(versionFilePath, 'v1', 'utf8')
    writeFileSync(logPath, '', 'utf8')

    const script = `#!/usr/bin/env node
const fs = require('fs');
const args = process.argv.slice(2);
const logPath = ${JSON.stringify(logPath)};
const holdFlagPath = ${JSON.stringify(holdFlagPath)};
const versionFilePath = ${JSON.stringify(versionFilePath)};
fs.appendFileSync(logPath, args.slice(0, 3).join(' ') + '\\n');

const v1Multi = {
  uid: 'u-multi',
  number: 205,
  owner: { botId: 'b2', name: 'Deploy Bot' },
  title: 'Select rollout regions',
  status: 'needs_you',
  version: 2,
  lastEventId: 'em1',
  chat: { id: 'c-deploy', kind: 'chat', title: 'Rollout regions' },
  question: {
    eventId: 'em1',
    gist: 'Choose regions.',
    decisions: [{
      question: 'Pick clusters',
      multi: true,
      replies: [
        { label: 'us-east-1', recommended: true },
        { label: 'eu-west-1', recommended: false }
      ]
    }]
  },
  lastActivityAt: ${NOW - 60_000}
};

const v2Multi = {
  ...v1Multi,
  version: 3,
  lastEventId: 'em2',
  question: {
    eventId: 'em2',
    gist: 'Options changed.',
    decisions: [{
      question: 'Pick clusters',
      multi: true,
      replies: [
        { label: 'us-west-2', recommended: true },
        { label: 'ap-northeast-1', recommended: false }
      ]
    }]
  }
};

function currentItem() {
  return fs.readFileSync(versionFilePath, 'utf8').trim() === 'v2' ? v2Multi : v1Multi;
}

if (args[0] === 'agent' && args[1] === 'read') {
  const waitLoop = () => {
    if (fs.existsSync(holdFlagPath)) {
      setTimeout(waitLoop, 15);
      return;
    }
    console.log(JSON.stringify({ ok: true, result: { entries: [{ kind: 'message', role: 'assistant', text: 'ok' }] } }));
  };
  waitLoop();
} else if (args[0] === 'agent' && args[1] === 'send') {
  fs.appendFileSync(logPath, 'AGENT_SEND_SPAWNED\\n');
  console.log(JSON.stringify({ ok: true, result: { accepted: true } }));
} else if (args[0] === 'bot' && args[1] === 'item' && args[2] === 'show') {
  console.log(JSON.stringify({ ok: true, result: { item: currentItem() } }));
} else {
  console.log(JSON.stringify({ ok: true, result: {} }));
}
`
    try {
      writeFileSync(binPath, script, 'utf8')
      chmodSync(binPath, 0o755)

      const realCli = createOrcaCliClient(binPath, { maxConcurrency: 1 })
      let holdPromise: Promise<unknown> | null = null
      let refreshAfterShow: (() => Promise<void>) | null = null

      const wrappedCli: OrcaCliClient = {
        ...realCli,
        // Exercise the sendChatReply({ beforeSpawn }) queue-wait guard specifically in this test
        verifyAndSendBotItemApproval: undefined,
        async listBots() {
          return { ok: true, data: [{ id: 'b2', name: 'Deploy Bot', agent: 'opencode' }] }
        },
        async listBotItems() {
          const isV2 = readFileSync(versionFilePath, 'utf8').trim() === 'v2'
          return {
            ok: true,
            data: [
              isV2
                ? {
                    uid: 'u-multi',
                    number: 205,
                    owner: { botId: 'b2', name: 'Deploy Bot' },
                    title: 'Select rollout regions',
                    status: 'needs_you',
                    version: 3,
                    lastEventId: 'em2',
                    chat: { id: 'c-deploy', kind: 'chat', title: 'Rollout regions' },
                    question: {
                      eventId: 'em2',
                      gist: 'Options changed.',
                      decisions: [
                        {
                          question: 'Pick clusters',
                          multi: true,
                          replies: [
                            { label: 'us-west-2', recommended: true },
                            { label: 'ap-northeast-1', recommended: false }
                          ]
                        }
                      ]
                    },
                    lastActivityAt: NOW - 60_000
                  }
                : {
                    uid: 'u-multi',
                    number: 205,
                    owner: { botId: 'b2', name: 'Deploy Bot' },
                    title: 'Select rollout regions',
                    status: 'needs_you',
                    version: 2,
                    lastEventId: 'em1',
                    chat: { id: 'c-deploy', kind: 'chat', title: 'Rollout regions' },
                    question: {
                      eventId: 'em1',
                      gist: 'Choose regions.',
                      decisions: [
                        {
                          question: 'Pick clusters',
                          multi: true,
                          replies: [
                            { label: 'us-east-1', recommended: true },
                            { label: 'eu-west-1', recommended: false }
                          ]
                        }
                      ]
                    },
                    lastActivityAt: NOW - 60_000
                  }
            ]
          }
        },
        async listBotChats() {
          return { ok: true, data: [] }
        },
        async listBotWork() {
          return { ok: true, data: [] }
        },
        async listAgents() {
          return { ok: true, data: [] }
        },
        async showBotItem(uid) {
          const res = await realCli.showBotItem(uid)
          writeFileSync(holdFlagPath, '1', 'utf8')
          holdPromise = realCli.readLatestReply('c-deploy')
          return res
        },
        async sendChatReply(sid, text, botName, sendOpts) {
          const sendPromise = realCli.sendChatReply(sid, text, botName, sendOpts)
          writeFileSync(versionFilePath, 'v2', 'utf8')
          await refreshAfterShow?.()
          rmSync(holdFlagPath, { force: true })
          await holdPromise
          return sendPromise
        }
      }

      const host = mockHost({
        results: {
          'workspace.list': { workspaces: [], truncated: false },
          'workspace.readContext': null,
          'statusBar.update': { ok: true }
        }
      })

      const worker = await mountWorker(
        {
          default(orca: OrcaWorkerApi) {
            createWorkerRuntime(orca, { cli: wrappedCli, now: () => NOW, enablePolling: false })
          }
        },
        { host }
      )

      refreshAfterShow = async () => {
        await worker.request('triage.snapshot', { force: true })
      }

      await worker.request('triage.snapshot', { force: true })
      const res = await worker.request('triage.approve', {
        id: 'bot-item:u-multi',
        itemUid: 'u-multi',
        itemNumber: 205,
        botName: 'Deploy Bot',
        expectedEventId: 'em1',
        expectedLastEventId: 'em1',
        expectedVersion: 2,
        versionKey: 'v2:em1:em1',
        answers: [
          {
            questionIndex: 0,
            questionText: 'Pick clusters',
            multi: true,
            selectedChoiceIndices: [0, 1],
            selectedChoiceLabels: ['us-east-1', 'eu-west-1']
          }
        ]
      })

      assert.equal(res.ok, false)
      assert.equal(res.code, 'ITEM_CHANGED')

      const spawnLog = readFileSync(logPath, 'utf8')
      assert.equal(
        spawnLog.includes('AGENT_SEND_SPAWNED'),
        false,
        'agent send process MUST NOT spawn when multi-select options mutated during semaphore wait'
      )

      await worker.deactivate()
      realCli.dispose?.()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('P1 #2 regression: atomic in-slot showBotItem + beforeSpawn + send catches v2 mutation while queued behind saturated semaphore WITHOUT any background refresh (zero agent send spawned)', async () => {
    if (process.platform === 'win32') return

    const dir = mkdtempSync(join(tmpdir(), 'triage-atomic-slot-'))
    const binPath = join(dir, 'fake-orca')
    const logPath = join(dir, 'spawn.log')
    const holdFlagPath = join(dir, 'hold.flag')
    const versionFilePath = join(dir, 'version.txt')

    writeFileSync(versionFilePath, 'v1', 'utf8')
    writeFileSync(logPath, '', 'utf8')

    const script = `#!/usr/bin/env node
const fs = require('fs');
const args = process.argv.slice(2);
const logPath = ${JSON.stringify(logPath)};
const holdFlagPath = ${JSON.stringify(holdFlagPath)};
const versionFilePath = ${JSON.stringify(versionFilePath)};
fs.appendFileSync(logPath, args.slice(0, 3).join(' ') + '\\n');

const v1Item = {
  uid: 'u-atomic',
  number: 301,
  owner: { botId: 'b2', name: 'Deploy Bot' },
  title: 'Rollout atomic check',
  status: 'needs_you',
  version: 2,
  lastEventId: 'ea1',
  chat: { id: 'c-deploy', kind: 'chat', title: 'Atomic rollout' },
  question: {
    eventId: 'ea1',
    gist: 'Select target clusters.',
    decisions: [{
      question: 'Deploy to staging clusters?',
      multi: true,
      replies: [
        { label: 'us-east-1', recommended: true },
        { label: 'eu-west-1', recommended: false }
      ]
    }]
  },
  lastActivityAt: ${NOW - 60_000}
};

// Mutated v2 on server (NO background refresh will run; lastSnapshot stays on v1!)
const v2Item = {
  ...v1Item,
  version: 3,
  lastEventId: 'ea2',
  question: {
    eventId: 'ea2',
    gist: 'Question changed while queued.',
    decisions: [{
      question: 'Wipe production clusters?',
      multi: true,
      replies: [
        { label: 'us-east-1', recommended: false },
        { label: 'eu-west-1', recommended: false }
      ]
    }]
  }
};

function currentItem() {
  return fs.readFileSync(versionFilePath, 'utf8').trim() === 'v2' ? v2Item : v1Item;
}

if (args[0] === 'agent' && args[1] === 'read') {
  const waitLoop = () => {
    if (fs.existsSync(holdFlagPath)) {
      setTimeout(waitLoop, 15);
      return;
    }
    console.log(JSON.stringify({ ok: true, result: { entries: [{ kind: 'message', role: 'assistant', text: 'ok' }] } }));
  };
  waitLoop();
} else if (args[0] === 'agent' && args[1] === 'send') {
  fs.appendFileSync(logPath, 'AGENT_SEND_SPAWNED\\n');
  console.log(JSON.stringify({ ok: true, result: { accepted: true } }));
} else if (args[0] === 'bot' && args[1] === 'list') {
  console.log(JSON.stringify({ ok: true, result: { bots: [{ id: 'b2', name: 'Deploy Bot', agent: 'opencode' }] } }));
} else if (args[0] === 'bot' && args[1] === 'item' && args[2] === 'list') {
  console.log(JSON.stringify({ ok: true, result: { items: [currentItem()] } }));
} else if (args[0] === 'bot' && args[1] === 'item' && args[2] === 'show') {
  console.log(JSON.stringify({ ok: true, result: { item: currentItem() } }));
} else if (args[0] === 'bot' && args[1] === 'chats') {
  console.log(JSON.stringify({ ok: true, result: { chats: [] } }));
} else if (args[0] === 'bot' && args[1] === 'work' && args[2] === 'list') {
  console.log(JSON.stringify({ ok: true, result: { items: [] } }));
} else if (args[0] === 'agent' && args[1] === 'list') {
  console.log(JSON.stringify({ ok: true, result: { agents: [] } }));
} else {
  console.log(JSON.stringify({ ok: true, result: {} }));
}
`
    try {
      writeFileSync(binPath, script, 'utf8')
      chmodSync(binPath, 0o755)

      // Pure real OrcaCliClient with maxConcurrency: 1 (no mocking of verifyAndSendBotItemApproval!)
      const realCli = createOrcaCliClient(binPath, { maxConcurrency: 1 })
      const host = mockHost({
        results: {
          'workspace.list': { workspaces: [], truncated: false },
          'workspace.readContext': null,
          'statusBar.update': { ok: true }
        }
      })

      const worker = await mountWorker(
        {
          default(orca: OrcaWorkerApi) {
            createWorkerRuntime(orca, { cli: realCli, now: () => NOW, enablePolling: false })
          }
        },
        { host }
      )

      // Load initial v1 snapshot into worker
      const snap = await worker.request('triage.snapshot', { force: true })
      assert.equal(snap.approvals[0]?.versionKey, 'v2:ea1:ea1')

      // 1. Saturate the single CLI semaphore slot with an in-flight read
      writeFileSync(holdFlagPath, '1', 'utf8')
      const holderPromise = realCli.readLatestReply('c-deploy')
      await new Promise((r) => setTimeout(r, 30))

      // 2. Start triage.approve while slot is saturated -> queues inside verifyAndSendBotItemApproval
      const approvePromise = worker.request('triage.approve', {
        id: 'bot-item:u-atomic',
        itemUid: 'u-atomic',
        itemNumber: 301,
        botName: 'Deploy Bot',
        expectedEventId: 'ea1',
        expectedLastEventId: 'ea1',
        expectedVersion: 2,
        versionKey: 'v2:ea1:ea1',
        answers: [
          {
            questionIndex: 0,
            questionText: 'Deploy to staging clusters?',
            multi: true,
            selectedChoiceIndices: [0, 1],
            selectedChoiceLabels: ['us-east-1', 'eu-west-1']
          }
        ]
      })
      await new Promise((r) => setTimeout(r, 30))

      // 3. Server mutates to v2 while approve is queued — with ZERO background refresh!
      writeFileSync(versionFilePath, 'v2', 'utf8')

      // 4. Release the saturated semaphore slot -> approve acquires slot, runs live showBotItem IN-SLOT, detects v2!
      rmSync(holdFlagPath, { force: true })
      await holderPromise
      const res = await approvePromise

      assert.equal(res.ok, false)
      assert.equal(res.code, 'ITEM_CHANGED')

      const spawnLog = readFileSync(logPath, 'utf8')
      assert.equal(
        spawnLog.includes('AGENT_SEND_SPAWNED'),
        false,
        'Atomic in-slot live verification MUST prevent agent send spawn even with zero background refresh'
      )

      await worker.deactivate()
      realCli.dispose?.()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('Custom-reply live transition guard: rejects question->questionless, questionless->question, and questionText/multi drift on customText submissions', async () => {
    const host1 = mockHost({
      results: {
        'workspace.list': { workspaces: [], truncated: false },
        'workspace.readContext': null,
        'statusBar.update': { ok: true }
      }
    })

    // 1. Snapshot has 1 question, but live showBotItem mutates to decisions: [] (question -> questionless) -> MUST reject!
    const qToEmpty = makeFakeCli()
    const origShow1 = qToEmpty.cli.showBotItem.bind(qToEmpty.cli)
    qToEmpty.cli.showBotItem = async (uid) => {
      const res = await origShow1(uid)
      if (res.ok && res.item) {
        return {
          ...res,
          item: {
            ...res.item,
            question: { ...res.item.question, decisions: [] }
          }
        }
      }
      return res
    }
    const w1 = await mountWorker(
      {
        default(orca: OrcaWorkerApi) {
          createWorkerRuntime(orca, { cli: qToEmpty.cli, now: () => NOW, enablePolling: false })
        }
      },
      { host: host1 }
    )
    await w1.request('triage.snapshot', { force: true })
    const res1 = await w1.request('triage.approve', {
      id: 'bot-item:u-124',
      itemUid: 'u-124',
      itemNumber: 124,
      botName: 'Deploy Bot',
      expectedEventId: 'e4547',
      expectedLastEventId: 'e4548',
      expectedVersion: 3,
      versionKey: 'v3:e4547:e4548',
      questionIndex: 0,
      hasQuestions: true,
      questionText: 'Proceed with staging rollout?',
      multi: false,
      customText: 'Go ahead with staging'
    })
    assert.equal(res1.ok, false)
    assert.equal(res1.code, 'OPTION_MISMATCH')
    assert.equal(qToEmpty.sentReplies.length, 0)
    await w1.deactivate()

    // 2. Snapshot has 0 decisions, but live showBotItem adds a decision (questionless -> question) -> MUST reject!
    const host2 = mockHost({
      results: {
        'workspace.list': { workspaces: [], truncated: false },
        'workspace.readContext': null,
        'statusBar.update': { ok: true }
      }
    })
    const emptyToQ = makeFakeCli()
    emptyToQ.liveItemState.question = {
      eventId: 'e4547',
      gist: 'Free-form confirmation needed.',
      decisions: []
    }
    const origShow2 = emptyToQ.cli.showBotItem.bind(emptyToQ.cli)
    emptyToQ.cli.showBotItem = async (uid) => {
      const res = await origShow2(uid)
      if (res.ok && res.item) {
        return {
          ...res,
          item: {
            ...res.item,
            question: {
              ...res.item.question,
              decisions: [
                {
                  question: 'Delete production backups?',
                  multi: false,
                  replies: [{ label: 'Confirm', recommended: false }]
                }
              ]
            }
          }
        }
      }
      return res
    }
    const w2 = await mountWorker(
      {
        default(orca: OrcaWorkerApi) {
          createWorkerRuntime(orca, { cli: emptyToQ.cli, now: () => NOW, enablePolling: false })
        }
      },
      { host: host2 }
    )
    await w2.request('triage.snapshot', { force: true })
    const res2 = await w2.request('triage.approve', {
      id: 'bot-item:u-124',
      itemUid: 'u-124',
      itemNumber: 124,
      botName: 'Deploy Bot',
      expectedEventId: 'e4547',
      expectedLastEventId: 'e4548',
      expectedVersion: 3,
      versionKey: 'v3:e4547:e4548',
      questionIndex: 0,
      hasQuestions: false,
      customText: 'Yes, proceed'
    })
    assert.equal(res2.ok, false)
    assert.equal(res2.code, 'OPTION_MISMATCH')
    assert.equal(emptyToQ.sentReplies.length, 0)
    await w2.deactivate()
  })

  test('v1.2.0: triage.setTimeWindow persists valid windows to settings, coerces invalid values to all, and propagates to snapshots', async () => {
    const host = mockHost({
      settings: { defaultTimeWindow: '3d' },
      results: {
        'workspace.list': { workspaces: [], truncated: false },
        'workspace.readContext': null,
        'statusBar.update': { ok: true }
      }
    })
    const fake = makeFakeCli()
    const w = await mountWorker(
      {
        default(orca: OrcaWorkerApi) {
          createWorkerRuntime(orca, { cli: fake.cli, now: () => NOW, enablePolling: false })
        }
      },
      { host }
    )

    const initialSnap = await w.request('triage.snapshot', { force: true })
    assert.equal(initialSnap.defaultTimeWindow, '3d')

    const saved7d = await w.request('triage.setTimeWindow', { window: '7d' })
    assert.deepEqual(saved7d, { ok: true, window: '7d' })
    const cachedSnap = await w.request('triage.snapshot', {})
    assert.equal(cachedSnap.defaultTimeWindow, '7d')

    const forcedSnap = await w.request('triage.snapshot', { force: true })
    assert.equal(forcedSnap.defaultTimeWindow, '7d')

    // Invalid window value MUST coerce safely to 'all'
    const invalidRes = await w.request('triage.setTimeWindow', {
      window: '999d' as unknown as 'all'
    })
    assert.deepEqual(invalidRes, { ok: true, window: 'all' })
    const afterInvalid = await w.request('triage.snapshot', { force: true })
    assert.equal(afterInvalid.defaultTimeWindow, 'all')

    await w.deactivate()
  })
})
