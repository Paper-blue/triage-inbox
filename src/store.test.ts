import { assert, describe, test } from 'orca/testing'
import type { ApprovalItem, TriageSnapshot } from './protocol'
import {
  buildArchivedList,
  capSnapshotForStorage,
  createEmptyState,
  hydrateState,
  isApprovalAnswered,
  isApprovalSnoozed,
  isReviewArchived,
  isReviewOptimisticallyRunning,
  isReviewSeen,
  markApprovalAnswered,
  markApprovalSnoozed,
  markReviewArchived,
  markReviewReplied,
  markSeen,
  MAX_RPC_BYTES,
  MAX_STORAGE_BYTES,
  OPTIMISTIC_APPROVAL_TTL_MS,
  pruneState,
  restoreItem,
  utf8ByteLength
} from './store'

function makeHeavyApproval(idx: number): ApprovalItem {
  return {
    id: `bot-item:u-${idx}`,
    kind: 'bot_item',
    title: `Promote release candidate v2.${idx}.0 to production cluster`,
    sourceName: 'Deploy Bot',
    sourceKind: 'bot',
    botId: 'b1',
    botName: 'Deploy Bot',
    workspaceKey: 'bot:local:b1',
    itemNumber: idx + 1,
    itemUid: `u-${idx}`,
    itemVersion: 3,
    eventId: `ev-${idx}`,
    lastEventId: `ev-${idx}`,
    versionKey: `v3:ev-${idx}:ev-${idx}`,
    sessionId: `sess-${idx}`,
    context: 'Detailed verification context '.repeat(20),
    hasFullContext: true,
    decisions: [
      {
        question: `Confirm deployment step ${idx}?`,
        options: Array.from({ length: 8 }, (_, optIdx) => ({
          label: `Option ${optIdx + 1}: deploy shard ${optIdx + 1}`,
          detail: `Detailed rationale for option ${optIdx + 1} `.repeat(12), // > 300 chars
          recommended: optIdx === 0
        }))
      }
    ],
    requiresManualReview: false,
    canQuickReply: true,
    links: [],
    waitingSince: 1_800_000_000_000 - idx * 1000,
    seen: false
  }
}

describe('store', () => {
  test('decouples seen from archived', () => {
    let st = createEmptyState()
    st = markSeen(st, 'session:abc', '1000:h1', 1500)
    assert.equal(isReviewSeen(st, 'session:abc', '1000:h1'), true)
    assert.equal(isReviewArchived(st, 'session:abc', '1000:h1', 1000), false)
    assert.equal(isReviewSeen(st, 'session:abc', '2000:h2'), false)
  })

  test('archived review stays archived for same reply and resurfaces on newer reply', () => {
    let st = createEmptyState()
    st = markReviewArchived(st, 'session:abc', {
      at: 2000,
      signature: '1000:h1',
      title: 'Fix auth token refresh',
      sourceName: 'Release Bot',
      workspaceKey: 'bot:local:b1',
      sessionId: 'abc'
    })
    assert.equal(isReviewArchived(st, 'session:abc', '1000:h1', 1000), true)
    assert.equal(isReviewArchived(st, 'session:abc', '3000:h2', 3000), false)
    st = restoreItem(st, 'session:abc', 4000)
    assert.equal(isReviewArchived(st, 'session:abc', '1000:h1', 1000), false)
  })

  test('approval answered hides during optimistic window and resurfaces if still needs-you after window or on new eventId', () => {
    let st = createEmptyState()
    st = markApprovalAnswered(st, 'bot-item:u1', {
      at: 5000,
      versionKey: 'v1:e4547:e4547',
      answerText: 'Approve staging deploy',
      title: 'Deploy v2.4.0 to staging',
      sourceName: 'Deploy Bot',
      workspaceKey: 'bot:local:b2',
      itemNumber: 124
    })
    assert.equal(isApprovalAnswered(st, 'bot-item:u1', 'v1:e4547:e4547', 6000), true)
    assert.equal(isApprovalAnswered(st, 'bot-item:u1', 'v2:e4999:e4999', 6000), false)
    assert.equal(
      isApprovalAnswered(st, 'bot-item:u1', 'v1:e4547:e4547', 5000 + OPTIMISTIC_APPROVAL_TTL_MS + 1),
      false
    )
  })

  test('snooze expires automatically when until passes or question changes', () => {
    let st = createEmptyState()
    st = markApprovalSnoozed(st, 'bot-item:u2', {
      at: 1000,
      until: 5000,
      versionKey: 'v1:e7110:e7110',
      title: 'Rotate staging API keys',
      sourceName: 'Release Bot',
      workspaceKey: 'bot:local:b1'
    })
    assert.equal(isApprovalSnoozed(st, 'bot-item:u2', 'v1:e7110:e7110', 3000), true)
    assert.equal(isApprovalSnoozed(st, 'bot-item:u2', 'v1:e7110:e7110', 5001), false)
    assert.equal(isApprovalSnoozed(st, 'bot-item:u2', 'v2:e7200:e7200', 3000), false)
  })

  test('inline reply puts review in optimistic running state until newer reply arrives', () => {
    let st = createEmptyState()
    st = markReviewReplied(st, 'session:r1', {
      at: 10_000,
      signature: '9000:old',
      text: 'Proceed with option A',
      title: 'Refactor webhook retry queue',
      sourceName: 'Dev Bot',
      workspaceKey: 'bot:local:b3'
    })
    assert.equal(isReviewOptimisticallyRunning(st, 'session:r1', '9000:old', 9000, 20_000), true)
    assert.equal(isReviewOptimisticallyRunning(st, 'session:r1', '25000:new', 25_000, 26_000), false)
    assert.equal(isReviewOptimisticallyRunning(st, 'session:r1', '9000:old', 9000, 200_000), false)
  })

  test('Item 7: pruning >500 archived entries drops oldest archives WITHOUT advancing seededAt or swallowing unrelated unarchived old sessions', () => {
    const st = createEmptyState()
    st.seededAt = 50_000
    st.seedCutoffAt = 10_000
    for (let i = 0; i < 560; i += 1) {
      st.archived[`session:${i}`] = {
        at: 20_000 + i * 1000,
        signature: `${i}:h`,
        title: `Task ${i}`,
        sourceName: 'Release Bot',
        workspaceKey: 'bot:local:b1',
        preview: 'Summary text'
      }
    }
    const pruned = pruneState(st, 1_000_000, MAX_STORAGE_BYTES)
    assert.equal(Object.keys(pruned.archived).length, 500)
    assert.ok(utf8ByteLength(pruned) < 220 * 1024)
    // seededAt and seedCutoffAt MUST NEVER advance
    assert.equal(pruned.seededAt, 50_000)
    assert.equal(pruned.seedCutoffAt, 10_000)
    // Unrelated unarchived session from t=25_000 (newer than seedCutoffAt=10_000, older than evicted archives at 79_000)
    // MUST remain visible (not swallowed!)
    assert.equal(isReviewArchived(pruned, 'session:unrelated-open', '25000:open', 25_000), false)
    // Pre-seed ancient thread older than seedCutoffAt still stays seeded-out
    assert.equal(isReviewArchived(pruned, 'session:pre-seed', '5000:old', 5_000), true)

    const list = buildArchivedList(pruned, 1_000_000)
    assert.equal(list[0]?.title, 'Task 559')
  })

  test('hydrateState recovers safely from null, primitive, and nested malformed records', () => {
    assert.deepEqual(hydrateState(null), createEmptyState())
    assert.deepEqual(hydrateState('corrupt'), createEmptyState())

    const hydrated = hydrateState({
      seededAt: 12345,
      seedCutoffAt: 'bad-type',
      seen: {
        badNull: null,
        badShape: { at: 'nope', signature: 123 },
        good: { at: 100, signature: '100:abc' }
      },
      archived: {
        badArr: [1, 2, 3],
        missingTitle: { at: 100, signature: '1:a', sourceName: 'Bot', workspaceKey: 'bot:local:1' },
        valid: {
          at: 200,
          signature: '2:b',
          title: 'Valid item',
          sourceName: 'Release Bot',
          workspaceKey: 'bot:local:1'
        }
      },
      answered: { bad: null },
      snoozed: { bad: { at: 10, until: NaN, versionKey: 'v1' } },
      replied: { bad: {} }
    })

    assert.equal(hydrated.seededAt, 12345)
    assert.equal(hydrated.seedCutoffAt, null)
    assert.deepEqual(Object.keys(hydrated.seen), ['good'])
    assert.deepEqual(Object.keys(hydrated.archived), ['valid'])
    assert.deepEqual(Object.keys(hydrated.answered), [])
    assert.deepEqual(Object.keys(hydrated.snoozed), [])
    assert.deepEqual(Object.keys(hydrated.replied), [])
  })

  test('Item 7: 50 and 150 heavy approvals (8 options x 300+ chars each) stay strictly under 220 KiB storage/push and 800 KiB RPC budgets with detail <= 160 chars', () => {
    for (const count of [50, 150]) {
      const approvals = Array.from({ length: count }, (_, i) => makeHeavyApproval(i))
      const rawSnapshot: TriageSnapshot = {
        generatedAt: 1_800_000_000_000,
        focusedWorkspaceKey: null,
        defaultScope: 'all',
        counts: { approvals: count, reviews: 0, unreadReviews: 0, running: 0, archived: 0 },
        workspaces: [],
        approvals,
        reviews: [],
        running: [],
        archived: []
      }

      const storageCapped = capSnapshotForStorage(rawSnapshot, MAX_STORAGE_BYTES)
      const storageBytes = utf8ByteLength(storageCapped)
      assert.ok(
        storageBytes < 220 * 1024,
        `expected storage/push bytes < 220 KiB for ${count} heavy approvals, got ${storageBytes}`
      )
      for (const a of storageCapped.approvals) {
        for (const d of a.decisions) {
          for (const opt of d.options) {
            if (opt.detail) {
              assert.ok(opt.detail.length <= 160, `detail length ${opt.detail.length} > 160`)
            }
          }
        }
      }
      if (count === 150) {
        assert.ok((storageCapped.truncatedCount ?? 0) > 0, '150 heavy approvals should record truncatedCount')
      }

      const rpcCapped = capSnapshotForStorage(rawSnapshot, MAX_RPC_BYTES)
      const rpcBytes = utf8ByteLength(rpcCapped)
      assert.ok(
        rpcBytes < 800 * 1024,
        `expected RPC bytes < 800 KiB for ${count} heavy approvals, got ${rpcBytes}`
      )
    }
  })

  test('Third-pass Finding 3: extreme mixed payload (150 5-question x 8-option approvals + 4400 reviews + 100 workspaces + 120 archived) stays strictly < 220 KiB storage/push and < 800 KiB RPC', () => {
    const approvals: ApprovalItem[] = Array.from({ length: 150 }, (_, idx) => ({
      ...makeHeavyApproval(idx),
      decisions: Array.from({ length: 5 }, (_, qIdx) => ({
        question: `Question ${qIdx + 1} for deployment batch ${idx}?`,
        options: Array.from({ length: 8 }, (_, optIdx) => ({
          label: `Choice ${qIdx + 1}.${optIdx + 1}: execute shard ${optIdx + 1}`,
          detail: `Verbose rationale payload for batch ${idx} q${qIdx} opt${optIdx} `.repeat(8),
          recommended: optIdx === 0
        }))
      }))
    }))

    const reviews = Array.from({ length: 4400 }, (_, i) => ({
      id: `session:rev-${i}`,
      sessionId: `rev-${i}`,
      kind: 'chat' as const,
      title: `Review conversation thread #${i} - auth token and billing refactor`,
      sourceName: 'Release Bot',
      sourceKind: 'bot' as const,
      botId: 'b1',
      botName: 'Release Bot',
      workspaceKey: `bot:local:b${i % 10}`,
      summary: `Completed automated verification pass #${i} with full regression coverage. `.repeat(4),
      signature: `${1_800_000_000_000 - i}:sig${i}`,
      updatedAt: 1_800_000_000_000 - i * 1000,
      seen: i % 2 === 0,
      canReply: true
    }))

    const workspaces = Array.from({ length: 100 }, (_, i) => ({
      key: `ws:workspace-${i}`,
      label: `acme-service-${i}`,
      kind: 'workspace' as const,
      pendingCount: i % 7,
      runningCount: i % 3
    }))

    const archived = Array.from({ length: 120 }, (_, i) => ({
      id: `session:arch-${i}`,
      kind: 'review' as const,
      title: `Archived rollout task #${i}`,
      sourceName: 'Deploy Bot',
      workspaceKey: 'bot:local:b2',
      preview: `Archived completion notes for rollout #${i}. `.repeat(6),
      archivedAt: 1_799_000_000_000 - i * 1000
    }))

    const extremeSnapshot: TriageSnapshot = {
      generatedAt: 1_800_000_000_000,
      focusedWorkspaceKey: 'ws:workspace-0',
      defaultScope: 'all',
      counts: {
        approvals: approvals.length,
        reviews: reviews.length,
        unreadReviews: 2200,
        running: 0,
        archived: archived.length
      },
      workspaces,
      approvals,
      reviews,
      running: [],
      archived
    }

    // Confirm raw payload really exceeds 1.15 MB before capping
    const rawBytes = utf8ByteLength(extremeSnapshot)
    assert.ok(rawBytes > 1_200_000, `expected raw extreme payload > 1.2 MB, got ${rawBytes}`)

    const storageAndPush = capSnapshotForStorage(extremeSnapshot, MAX_STORAGE_BYTES)
    const storageBytes = utf8ByteLength(storageAndPush)
    assert.ok(
      storageBytes < 220 * 1024,
      `storage/push payload must be < 220 KiB, got ${storageBytes} bytes`
    )
    assert.ok((storageAndPush.truncatedCount ?? 0) > 0, 'truncatedCount must be > 0')

    const rpcPayload = capSnapshotForStorage(extremeSnapshot, MAX_RPC_BYTES)
    const rpcBytes = utf8ByteLength(rpcPayload)
    assert.ok(
      rpcBytes < 800 * 1024,
      `RPC payload must be < 800 KiB, got ${rpcBytes} bytes`
    )
    assert.ok((rpcPayload.truncatedCount ?? 0) > 0, 'RPC truncatedCount must be > 0')
  })
})
