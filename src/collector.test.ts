import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, describe, test } from 'orca/testing'
import {
  buildTriageSnapshot,
  classifyStructuredCliError,
  createOrcaCliClient,
  fetchLiveData,
  isActiveWorkerState,
  isLocalBot,
  isSafeExternalUrl,
  makeBotKey,
  parseLinks,
  resolveOrcaBinary,
  validateMessageText,
  validateSafeId,
  type OrcaCliClient,
  type RawAgent,
  type RawBot,
  type RawBotChat,
  type RawBotItem,
  type RawBotWorkItem
} from './collector'
import { createEmptyState, markSeen } from './store'

const NOW = 1_800_000_000_000
const HOUR = 3_600_000

describe('collector.buildTriageSnapshot', () => {
  test('separates Needs you approvals, resolves real bot chat titles, isolates terminals, and collapses Running', () => {
    const bots: RawBot[] = [
      { id: 'b1', name: 'Release Bot', agent: 'opencode', paused: false },
      { id: 'b2', name: 'Deploy Bot', agent: 'opencode', paused: false }
    ]

    const botItemsByBot = new Map<string, RawBotItem[]>([
      [
        makeBotKey(bots[0]),
        [
          {
            uid: 'item-201',
            number: 201,
            owner: { botId: 'b1', name: 'Release Bot' },
            title: 'Promote v2.4.0-rc2 to staging',
            status: 'needs_you',
            version: 4,
            lastEventId: 'e7112',
            chat: {
              id: 'chat-release',
              kind: 'chat',
              title: 'Release v2.4 staging checklist'
            },
            question: {
              eventId: 'e7110',
              gist: 'Integration tests and canary smoke checks are green.',
              decisions: [
                {
                  question: 'Proceed with staging rollout?',
                  replies: [
                    { label: 'Approve staging deploy', recommended: true },
                    { label: 'Hold for manual QA', recommended: false }
                  ]
                }
              ]
            },
            lastActivityAt: NOW - 72 * HOUR
          }
        ]
      ],
      [
        makeBotKey(bots[1]),
        [
          {
            uid: 'item-124',
            number: 124,
            owner: { botId: 'b2', name: 'Deploy Bot' },
            title: 'Rotate webhook signing secret',
            status: 'needs_you',
            version: 2,
            lastEventId: 'e4547',
            chat: {
              id: 'chat-deploy',
              kind: 'chat',
              title: 'Webhook key rotation plan'
            },
            question: {
              eventId: 'e4547',
              gist: 'Dual-key grace window is ready to enable.',
              decisions: [
                {
                  question: 'Select rotation strategy',
                  multi: true,
                  replies: [
                    { label: 'Enable dual-key mode', recommended: true },
                    { label: 'Notify downstream consumers', recommended: false }
                  ]
                }
              ]
            },
            links: [
              {
                kind: 'pr',
                pr: {
                  number: 42,
                  url: 'https://github.com/acme/api/pull/42',
                  state: 'open',
                  title: 'Add dual-key webhook verification'
                }
              },
              {
                kind: 'url',
                url: 'javascript:alert(1)',
                title: 'Unsafe link'
              }
            ],
            lastActivityAt: NOW - 5 * HOUR
          }
        ]
      ]
    ])

    const botChatsByBot = new Map<string, RawBotChat[]>([
      [
        makeBotKey(bots[0]),
        [
          {
            id: 'chat-release',
            title: 'Release v2.4 staging checklist',
            lastActivityAt: NOW - 2 * HOUR,
            lastSaid: 'Canary checks passed.'
          },
          {
            id: 'chat-auth',
            title: 'Fix auth token refresh race condition',
            lastActivityAt: NOW - 3 * HOUR,
            lastSaid: 'Added mutex around refresh calls and verified unit tests.'
          },
          {
            id: 'chat-cache',
            title: 'Audit Redis cache invalidation',
            lastActivityAt: NOW - 4 * HOUR,
            lastSaid: 'Documented three stale-read edge cases and proposed fixes.'
          }
        ]
      ]
    ])

    const agents: RawAgent[] = [
      {
        orcaSessionId: 'chat-release',
        kind: 'chat',
        agent: 'opencode',
        state: 'done',
        workspace: 'Release Bot',
        title: 'Release Bot',
        lastAssistantMessage: 'Canary checks passed.',
        updatedAt: NOW - 2 * HOUR
      },
      {
        orcaSessionId: 'chat-auth',
        kind: 'chat',
        agent: 'opencode',
        state: 'done',
        workspace: 'Release Bot',
        title: 'Release Bot',
        lastAssistantMessage: 'Added mutex around refresh calls and verified unit tests.',
        updatedAt: NOW - 3 * HOUR
      },
      {
        orcaSessionId: 'chat-cache',
        kind: 'chat',
        agent: 'opencode',
        state: 'done',
        workspace: 'Release Bot',
        title: 'Release Bot',
        lastAssistantMessage: 'Documented three stale-read edge cases and proposed fixes.',
        updatedAt: NOW - 4 * HOUR
      },
      {
        orcaSessionId: 'chat-ancient',
        kind: 'chat',
        agent: 'pi',
        state: 'done',
        workspace: 'legacy-api',
        title: 'Archived migration notes',
        lastAssistantMessage: 'Migration completed.',
        updatedAt: NOW - 10 * 24 * HOUR
      },
      {
        orcaSessionId: 'chat-running',
        kind: 'chat',
        agent: 'antigravity',
        state: 'working',
        workspace: 'acme-api',
        title: 'Run benchmark suite',
        lastAssistantMessage: 'Running container benchmarks...',
        updatedAt: NOW - 10 * 60_000
      },
      {
        orcaSessionId: 'term-blocked',
        kind: 'terminal',
        agent: 'claude',
        state: 'blocked',
        workspace: 'acme-api',
        worktreeId: 'wt-1',
        terminalId: 'term-9',
        title: 'Deploy script awaiting confirmation',
        lastAssistantMessage: 'Allow running git push?',
        updatedAt: NOW - 15 * 60_000
      },
      {
        orcaSessionId: 'term-done',
        kind: 'terminal',
        agent: 'claude',
        state: 'done',
        workspace: 'acme-api',
        worktreeId: 'wt-1',
        terminalId: 'term-10',
        title: 'Build artifacts complete',
        lastAssistantMessage: 'Built release bundle in 12s.',
        updatedAt: NOW - 20 * 60_000
      }
    ]

    const { snapshot, nextState, stateChanged } = buildTriageSnapshot({
      bots,
      botItemsByBot,
      botChatsByBot,
      agents,
      workspaces: [{ id: 'wt-1', kind: 'worktree', name: 'acme-api' }],
      state: createEmptyState(),
      defaultScope: 'all',
      seedRecentHours: 48,
      now: NOW
    })

    assert.equal(stateChanged, true)
    assert.equal(nextState.seededAt, NOW)
    assert.equal(nextState.seedCutoffAt, NOW - 48 * HOUR)

    assert.equal(snapshot.counts.approvals, 3)
    const termApproval = snapshot.approvals.find((a) => a.id === 'agent-blocked:term-blocked')
    assert.equal(termApproval?.canQuickReply, false)
    assert.equal(termApproval?.requiresManualReview, true)

    const releaseApproval = snapshot.approvals.find((a) => a.itemNumber === 201)
    assert.ok(releaseApproval)
    assert.equal(releaseApproval.eventId, 'e7110')
    assert.equal(releaseApproval.lastEventId, 'e7112')
    assert.equal(releaseApproval.itemVersion, 4)
    assert.equal(releaseApproval.requiresManualReview, false)
    assert.equal(releaseApproval.canQuickReply, true)

    const deployApproval = snapshot.approvals.find((a) => a.itemNumber === 124)
    assert.ok(deployApproval)
    assert.equal(deployApproval.requiresManualReview, false)
    assert.equal(deployApproval.canQuickReply, true)
    assert.equal(deployApproval.decisions[0]?.multi, true)
    assert.equal(deployApproval.links.length, 1)
    assert.equal(deployApproval.links[0]?.label, 'PR #42')
    assert.equal(deployApproval.links[0]?.url, 'https://github.com/acme/api/pull/42')

    assert.equal(snapshot.counts.reviews, 3)
    const termReview = snapshot.reviews.find((r) => r.sessionId === 'term-done')
    assert.equal(termReview?.canReply, false)
    const chatReview = snapshot.reviews.find((r) => r.sessionId === 'chat-auth')
    assert.equal(chatReview?.canReply, true)
    assert.equal(chatReview?.title, 'Fix auth token refresh race condition')

    assert.equal(snapshot.counts.running, 1)
    assert.equal(snapshot.counts.archived, 1)
  })

  test('Item 6: filters out remote/paired bots and remote agents so local bot names never collide', () => {
    const localBot: RawBot = { id: 'bot-local', name: 'Deploy Bot', agent: 'codex' }
    const remoteServerBot: RawBot = {
      id: 'bot-remote-1',
      name: 'Deploy Bot',
      server: { on: 'staging-box' },
      agent: 'codex'
    }
    const remoteHostBot: RawBot = {
      id: 'bot-remote-2',
      name: 'Deploy Bot',
      hostId: 'eu-west',
      agent: 'codex'
    }

    assert.equal(isLocalBot(localBot), true)
    assert.equal(isLocalBot(remoteServerBot), false)
    assert.equal(isLocalBot(remoteHostBot), false)

    const { snapshot } = buildTriageSnapshot({
      bots: [localBot, remoteServerBot, remoteHostBot],
      botItemsByBot: new Map([
        [
          makeBotKey(localBot),
          [
            {
              uid: 'u-local',
              number: 10,
              title: 'Local deploy',
              status: 'needs_you',
              version: 1,
              lastEventId: 'e1',
              chat: { id: 'c-local' },
              question: { eventId: 'e1', gist: 'Local only' },
              lastActivityAt: NOW - 1000
            }
          ]
        ],
        [
          makeBotKey(remoteServerBot),
          [
            {
              uid: 'u-remote',
              number: 20,
              title: 'Remote deploy',
              status: 'needs_you',
              version: 1,
              lastEventId: 'e2',
              chat: { id: 'c-remote' },
              question: { eventId: 'e2', gist: 'Should be filtered out' },
              lastActivityAt: NOW - 2000
            }
          ]
        ]
      ]),
      botChatsByBot: new Map(),
      agents: [
        {
          orcaSessionId: 's-remote',
          kind: 'chat',
          state: 'done',
          hostId: 'staging-box',
          workspace: 'remote-repo',
          title: 'Remote session',
          lastAssistantMessage: 'Should not appear',
          updatedAt: NOW - 500
        }
      ],
      workspaces: [],
      state: { ...createEmptyState(), seededAt: NOW - HOUR },
      defaultScope: 'all',
      seedRecentHours: 48,
      now: NOW
    })

    assert.equal(snapshot.counts.approvals, 1)
    assert.equal(snapshot.approvals[0]?.itemUid, 'u-local')
    assert.equal(snapshot.approvals[0]?.workspaceKey, 'bot:local:bot-local')
    assert.equal(snapshot.counts.reviews, 0)
  })

  test('Item 5: degraded triggered by chats failure, agents.truncated, or bots.unreachable', async () => {
    const bot: RawBot = { id: 'b1', name: 'Deploy Bot' }

    const makeCli = (overrides: Partial<OrcaCliClient>): OrcaCliClient => ({
      async listBots() {
        return { ok: true, data: [bot] }
      },
      async listBotItems() {
        return { ok: true, data: [] }
      },
      async showBotItem() {
        return { ok: false, code: 'ITEM_NOT_FOUND', error: 'nf' }
      },
      async listBotChats() {
        return { ok: true, data: [] }
      },
      async listAgents() {
        return { ok: true, data: [] }
      },
      async openBotChat() {
        return { ok: true }
      },
      async sendChatReply() {
        return { ok: true, status: 'accepted' }
      },
      async readLatestReply() {
        return { ok: true, text: '' }
      },
      async switchTerminalByPaneKey() {
        return { ok: true }
      },
      ...overrides
    })

    // 1. chats failure alone triggers degraded
    const chatsFail = await fetchLiveData(
      makeCli({
        async listBotChats() {
          return { ok: false, data: [], degraded: true, code: 'REQUEST_FAILED', error: 'chats fail' }
        }
      })
    )
    assert.equal(chatsFail.degraded, true)

    // 2. agents truncated triggers degraded
    const agentsTrunc = await fetchLiveData(
      makeCli({
        async listAgents() {
          return { ok: true, data: [], degraded: true, error: 'truncated' }
        }
      })
    )
    assert.equal(agentsTrunc.degraded, true)

    // 3. bots unreachable triggers degraded
    const botsUnreach = await fetchLiveData(
      makeCli({
        async listBots() {
          return { ok: true, data: [bot], degraded: true, error: 'unreachable' }
        }
      })
    )
    assert.equal(botsUnreach.degraded, true)
  })

  test('orders unread reviews before seen reviews', () => {
    const baseState = {
      ...createEmptyState(),
      seededAt: NOW - HOUR
    }
    const agents: RawAgent[] = [
      {
        orcaSessionId: 's-seen-newer',
        kind: 'chat',
        agent: 'codex',
        state: 'done',
        workspace: 'acme-api',
        title: 'Seen but newer',
        lastAssistantMessage: 'reply A',
        updatedAt: NOW - 10_000
      },
      {
        orcaSessionId: 's-unread-older',
        kind: 'chat',
        agent: 'codex',
        state: 'done',
        workspace: 'acme-api',
        title: 'Unread but older',
        lastAssistantMessage: 'reply B',
        updatedAt: NOW - 60_000
      }
    ]

    const first = buildTriageSnapshot({
      bots: [],
      botItemsByBot: new Map(),
      botChatsByBot: new Map(),
      agents,
      workspaces: [],
      state: baseState,
      defaultScope: 'all',
      seedRecentHours: 48,
      now: NOW
    })

    const newerSig = first.snapshot.reviews.find((r) => r.sessionId === 's-seen-newer')!.signature
    const seenState = markSeen(baseState, 'session:s-seen-newer', newerSig, NOW)

    const second = buildTriageSnapshot({
      bots: [],
      botItemsByBot: new Map(),
      botChatsByBot: new Map(),
      agents,
      workspaces: [],
      state: seenState,
      defaultScope: 'all',
      seedRecentHours: 48,
      now: NOW
    })

    assert.equal(second.snapshot.reviews[0]?.sessionId, 's-unread-older')
    assert.equal(second.snapshot.reviews[0]?.seen, false)
    assert.equal(second.snapshot.reviews[1]?.sessionId, 's-seen-newer')
    assert.equal(second.snapshot.reviews[1]?.seen, true)
  })

  test('Item 3 & 8: structured CLI error classification, cross-platform binary resolution (no Linux /usr/bin/orca, no Windows .cmd)', () => {
    assert.equal(classifyStructuredCliError('runtime_unavailable').outcomeUnknown, true)
    assert.equal(classifyStructuredCliError('operation_unknown').outcomeUnknown, true)
    assert.equal(classifyStructuredCliError('runtime_timeout').outcomeUnknown, true)
    assert.equal(classifyStructuredCliError('chat_closed').outcomeUnknown, false)

    assert.equal(validateSafeId('bot-123'), 'bot-123')
    assert.equal(validateSafeId('bad\0id'), null)
    assert.equal(validateMessageText('line1\nline2'), 'line1\nline2')
    assert.equal(validateMessageText('bad\0msg'), null)
    assert.equal(isSafeExternalUrl('https://github.com/acme/api/pull/1'), true)
    assert.equal(isSafeExternalUrl('javascript:alert(1)'), false)

    const links = parseLinks({
      uid: 'u1',
      number: 1,
      title: 'Test',
      status: 'needs_you',
      links: [
        { kind: 'pr', pr: { number: 88, url: 'https://github.com/acme/api/pull/88', state: 'open' } },
        { kind: 'pr', pr: { number: 89, url: 'file:///tmp/bad' } }
      ]
    })
    assert.equal(links[0]?.label, 'PR #88')
    assert.equal(links[1]?.url, undefined)

    // Linux MUST ignore /usr/bin/orca (GNOME Orca screen reader!) and ONLY match orca-ide
    assert.equal(
      resolveOrcaBinary({
        platform: 'linux',
        env: { PATH: '/usr/bin' },
        homeDir: '/home/dev',
        exists: (p) => p === '/usr/bin/orca'
      }),
      null
    )
    assert.equal(
      resolveOrcaBinary({
        platform: 'linux',
        env: { PATH: '/usr/bin' },
        homeDir: '/home/dev',
        exists: (p) => p === '/usr/bin/orca-ide'
      }),
      '/usr/bin/orca-ide'
    )

    // Windows MUST ignore orca.cmd and ONLY match .exe
    assert.equal(
      resolveOrcaBinary({
        platform: 'win32',
        env: { PATH: 'C:\\bin' },
        homeDir: 'C:\\Users\\dev',
        exists: (p) => p.endsWith('orca.cmd')
      }),
      null
    )
    assert.equal(
      resolveOrcaBinary({
        platform: 'win32',
        env: { LOCALAPPDATA: 'C:\\Users\\dev\\AppData\\Local', PATH: '' },
        homeDir: 'C:\\Users\\dev',
        exists: (p) => p.endsWith('orca.exe')
      })?.endsWith('orca.exe'),
      true
    )
  })

  test('Item 3 & 5: sendChatReply never auto-retries on runtime_unavailable ("closed" prose) and pagination flags degraded on 5-page cap or cursor loop', async () => {
    const missingCli = createOrcaCliClient(null)
    const missingBots = await missingCli.listBots()
    assert.equal(missingBots.ok, false)
    assert.equal(missingBots.code, 'CLI_NOT_FOUND')

    if (process.platform !== 'win32') {
      const dir = mkdtempSync(join(tmpdir(), 'triage-cli-test-'))
      const binPath = join(dir, 'fake-orca')
      const logPath = join(dir, 'calls.log')
      const script = `#!/usr/bin/env node
const fs = require('fs');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(logPath)}, args.join(' ') + '\\n');
if (args[0] === 'agent' && args[1] === 'send') {
  console.log(JSON.stringify({
    ok: false,
    error: { code: 'runtime_unavailable', message: 'Orca closed the connection before responding' }
  }));
  process.exit(0);
}
if (args[0] === 'bot' && args[1] === 'item' && args[2] === 'list') {
  const botArg = args.find((a) => a.startsWith('--bot='));
  const cursorArg = args.find((a) => a.startsWith('--cursor='));
  if (botArg === '--bot=loop-bot') {
    console.log(JSON.stringify({
      ok: true,
      result: { items: [{ uid: 'u-loop', number: 1, title: 'Loop', status: 'needs_you' }], nextCursor: 'same-cursor' }
    }));
    process.exit(0);
  }
  const page = cursorArg ? Number(cursorArg.split('=')[1].replace('p', '')) : 1;
  console.log(JSON.stringify({
    ok: true,
    result: {
      items: [{ uid: 'u-' + page, number: page, title: 'Item ' + page, status: 'needs_you' }],
      nextCursor: 'p' + (page + 1)
    }
  }));
  process.exit(0);
}
`
      try {
        writeFileSync(binPath, script, 'utf8')
        chmodSync(binPath, 0o755)
        const cli = createOrcaCliClient(binPath)

        // 1. runtime_unavailable with "closed" prose MUST return outcome_unknown and NEVER call bot chats open or retry send!
        const sendRes = await cli.sendChatReply('sess-1', 'Approve deploy', 'Deploy Bot')
        assert.equal(sendRes.ok, false)
        assert.equal(sendRes.status, 'outcome_unknown')
        assert.equal(sendRes.code, 'OUTCOME_UNKNOWN')

        // 2. 5-page cap with remaining nextCursor sets degraded: true
        const cappedRes = await cli.listBotItems('big-bot')
        assert.equal(cappedRes.ok, true)
        assert.equal(cappedRes.data.length, 5)
        assert.equal(cappedRes.degraded, true)

        // 3. Cursor loop sets degraded: true
        const loopRes = await cli.listBotItems('loop-bot')
        assert.equal(loopRes.ok, true)
        assert.equal(loopRes.degraded, true)

        cli.dispose?.()

        const calls = (await import('node:fs')).readFileSync(logPath, 'utf8').trim().split('\n')
        const sendCalls = calls.filter((c) => c.startsWith('agent send'))
        const openCalls = calls.filter((c) => c.startsWith('bot chats open'))
        assert.equal(sendCalls.length, 1, 'sendChatReply must never auto-retry')
        assert.equal(openCalls.length, 0, 'sendChatReply must never call bot chats open on runtime_unavailable')
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    }
  })

  test('active worker classification: idle chat with running worker moves to Running (never To Review), preserves Needs-you, avoids duplicate child clutter, and surfaces to To Review once all workers finish', async () => {
    assert.equal(isActiveWorkerState('working'), true)
    assert.equal(isActiveWorkerState('running'), true)
    assert.equal(isActiveWorkerState('starting'), true)
    assert.equal(isActiveWorkerState('queued'), true)
    assert.equal(isActiveWorkerState('pending'), true)
    assert.equal(isActiveWorkerState('completed'), false)
    assert.equal(isActiveWorkerState('failed'), false)
    assert.equal(isActiveWorkerState('stopped'), false)
    assert.equal(isActiveWorkerState('canceled'), false)
    assert.equal(isActiveWorkerState(null), false)

    const bot: RawBot = { id: 'b-coord', name: 'Ops Bot', agent: 'opencode', paused: false }
    const botKey = makeBotKey(bot)
    const baseState = { ...createEmptyState(), seededAt: NOW - 2 * HOUR }

    const botChatsByBot = new Map<string, RawBotChat[]>([
      [
        botKey,
        [
          {
            id: 'chat-item-worker',
            title: 'Migrate billing schema to v3',
            lastActivityAt: NOW - 60_000,
            lastSaid: 'Dispatched worker to execute migration and run tests.'
          },
          {
            id: 'chat-adhoc-worker',
            title: 'Investigate queue spike',
            lastActivityAt: NOW - 90_000,
            lastSaid: 'Started background worker to profile consumer lag.'
          },
          {
            id: 'chat-needs-and-worker',
            title: 'Production cutover plan',
            lastActivityAt: NOW - 120_000,
            lastSaid: 'Worker is staging artifacts; please approve cutover window.'
          }
        ]
      ]
    ])

    const botItemsByBot = new Map<string, RawBotItem[]>([
      [
        botKey,
        [
          {
            uid: 'item-in-prog',
            number: 301,
            owner: { botId: 'b-coord', name: 'Ops Bot' },
            title: 'Execute billing schema v3 migration',
            status: 'in_progress',
            version: 2,
            lastEventId: 'e10',
            chat: { id: 'chat-item-worker', kind: 'chat', title: 'Migrate billing schema to v3' },
            links: [
              {
                kind: 'dispatch',
                ref: 'ctx_worker_1',
                title: 'Run schema migration tests',
                state: 'working',
                agent: 'codex',
                startedAt: NOW - 30_000,
                settledAt: null
              }
            ],
            lastActivityAt: NOW - 30_000
          },
          {
            uid: 'item-needs-with-worker',
            number: 302,
            owner: { botId: 'b-coord', name: 'Ops Bot' },
            title: 'Approve production cutover window',
            status: 'needs_you',
            version: 3,
            lastEventId: 'e20',
            chat: { id: 'chat-needs-and-worker', kind: 'chat', title: 'Production cutover plan' },
            question: {
              eventId: 'e20',
              gist: 'Select maintenance window while staging worker finishes.',
              decisions: [
                {
                  question: 'Approve cutover?',
                  replies: [{ label: 'Approve window', recommended: true }]
                }
              ]
            },
            links: [
              {
                kind: 'dispatch',
                ref: 'ctx_worker_3',
                title: 'Stage production artifacts',
                state: 'working',
                agent: 'antigravity',
                startedAt: NOW - 45_000
              }
            ],
            lastActivityAt: NOW - 45_000
          }
        ]
      ]
    ])

    const botWorkByBot = new Map<string, RawBotWorkItem[]>([
      [
        botKey,
        [
          // Same worker as item-in-prog (deduplicated by dispatchId)
          {
            id: 'w-1',
            dispatchId: 'ctx_worker_1',
            title: 'Run schema migration tests',
            agent: 'codex',
            state: 'working',
            workspace: 'billing-service',
            startedAt: NOW - 30_000,
            source: { source: 'app', title: 'Migrate billing schema to v3' }
          },
          // Ad-hoc worker with NO bot item -> matched by source.title
          {
            id: 'w-2',
            dispatchId: 'ctx_worker_2',
            title: 'Profile consumer lag',
            agent: 'antigravity',
            state: 'starting',
            workspace: 'queue-worker',
            startedAt: NOW - 20_000,
            source: { source: 'app', title: 'Investigate queue spike' }
          }
        ]
      ]
    ])

    const agents: RawAgent[] = [
      // Idle parent chat #1 (has active item dispatch)
      {
        orcaSessionId: 'chat-item-worker',
        kind: 'chat',
        agent: 'opencode',
        state: 'done',
        workspace: 'Ops Bot',
        title: 'Ops Bot',
        lastAssistantMessage: 'Dispatched worker to execute migration and run tests.',
        updatedAt: NOW - 60_000
      },
      // Idle parent chat #2 (has active ad-hoc bot work)
      {
        orcaSessionId: 'chat-adhoc-worker',
        kind: 'chat',
        agent: 'opencode',
        state: 'done',
        workspace: 'Ops Bot',
        title: 'Ops Bot',
        lastAssistantMessage: 'Started background worker to profile consumer lag.',
        updatedAt: NOW - 90_000
      },
      // Idle parent chat #3 (has BOTH needs_you AND active worker)
      {
        orcaSessionId: 'chat-needs-and-worker',
        kind: 'chat',
        agent: 'opencode',
        state: 'done',
        workspace: 'Ops Bot',
        title: 'Ops Bot',
        lastAssistantMessage: 'Worker is staging artifacts; please approve cutover window.',
        updatedAt: NOW - 120_000
      },
      // Child worker session itself appearing in agent list -> collapsed into parent chat #1
      {
        orcaSessionId: 'child-worker-1',
        kind: 'chat',
        agent: 'codex',
        state: 'working',
        workspace: 'billing-service',
        title: 'Run schema migration tests',
        lastAssistantMessage: 'Executing SQL migrations...',
        updatedAt: NOW - 10_000
      },
      // Unrelated standalone workspace agent -> MUST remain visible in Running
      {
        orcaSessionId: 'standalone-ws-1',
        kind: 'chat',
        agent: 'claude',
        state: 'working',
        workspace: 'docs-site',
        title: 'Generate API reference docs',
        lastAssistantMessage: 'Building markdown pages...',
        updatedAt: NOW - 15_000
      }
    ]

    const activeSnap = buildTriageSnapshot({
      bots: [bot],
      botItemsByBot,
      botChatsByBot,
      botWorkByBot,
      agents,
      workspaces: [],
      state: baseState,
      defaultScope: 'all',
      seedRecentHours: 48,
      now: NOW
    }).snapshot

    // 1. Neither active-worker chat may appear in To Review!
    assert.equal(activeSnap.counts.reviews, 0)
    assert.equal(activeSnap.reviews.length, 0)

    // 2. Needs-you approval is NOT hidden even though chat also has an active worker!
    assert.equal(activeSnap.counts.approvals, 1)
    assert.equal(activeSnap.approvals[0]?.itemUid, 'item-needs-with-worker')

    // 3. Running contains: parent chat #1 (deduped to 1 worker), parent chat #2, and unrelated standalone workspace agent.
    // Child worker #1 is collapsed into parent chat #1 (no duplicate clutter).
    const runningIds = activeSnap.running.map((r) => r.id)
    assert.ok(runningIds.includes('session:chat-item-worker'))
    assert.ok(runningIds.includes('session:chat-adhoc-worker'))
    assert.ok(runningIds.includes('session:standalone-ws-1'))
    assert.equal(runningIds.includes('session:child-worker-1'), false)

    const parent1 = activeSnap.running.find((r) => r.id === 'session:chat-item-worker')
    assert.equal(parent1?.title, 'Migrate billing schema to v3')
    assert.equal(parent1?.activeWorkerCount, 1)
    assert.match(parent1?.statusText ?? '', /1 个 Worker 运行中：Run schema migration tests/)

    const parent2 = activeSnap.running.find((r) => r.id === 'session:chat-adhoc-worker')
    assert.equal(parent2?.title, 'Investigate queue spike')
    assert.equal(parent2?.activeWorkerCount, 1)
    assert.match(parent2?.statusText ?? '', /1 个 Worker 运行中：Profile consumer lag/)

    // 4. Once all workers finish (`completed`) and coordinator produces final reply -> naturally enters To Review!
    const finishedItems = new Map<string, RawBotItem[]>([
      [
        botKey,
        [
          {
            ...botItemsByBot.get(botKey)![0],
            links: [
              {
                kind: 'dispatch',
                ref: 'ctx_worker_1',
                title: 'Run schema migration tests',
                state: 'completed',
                agent: 'codex',
                startedAt: NOW - 30_000,
                settledAt: NOW + 10_000
              }
            ]
          }
        ]
      ]
    ])
    const finishedWork = new Map<string, RawBotWorkItem[]>([
      [
        botKey,
        [
          { ...botWorkByBot.get(botKey)![0], state: 'completed' },
          { ...botWorkByBot.get(botKey)![1], state: 'stopped' }
        ]
      ]
    ])
    const finishedAgents: RawAgent[] = [
      {
        ...agents[0],
        lastAssistantMessage: 'All migration tests passed and PR #102 is ready for review.',
        updatedAt: NOW + 15_000
      },
      {
        ...agents[1],
        lastAssistantMessage: 'Queue spike root cause identified and mitigated.',
        updatedAt: NOW + 20_000
      }
    ]

    const settledSnap = buildTriageSnapshot({
      bots: [bot],
      botItemsByBot: finishedItems,
      botChatsByBot,
      botWorkByBot: finishedWork,
      agents: finishedAgents,
      workspaces: [],
      state: baseState,
      defaultScope: 'all',
      seedRecentHours: 48,
      now: NOW + 25_000
    }).snapshot

    assert.equal(settledSnap.counts.running, 0)
    assert.equal(settledSnap.counts.reviews, 2)
    assert.ok(settledSnap.reviews.some((r) => r.sessionId === 'chat-item-worker'))
    assert.ok(settledSnap.reviews.some((r) => r.sessionId === 'chat-adhoc-worker'))

    // 5. Verify fetchLiveData marks degraded when listBotWork fails
    const workFailLive = await fetchLiveData({
      async listBots() {
        return { ok: true, data: [bot] }
      },
      async listBotItems() {
        return { ok: true, data: [] }
      },
      async showBotItem() {
        return { ok: false, code: 'ITEM_NOT_FOUND', error: 'nf' }
      },
      async listBotChats() {
        return { ok: true, data: [] }
      },
      async listBotWork() {
        return { ok: false, data: [], degraded: true, code: 'REQUEST_FAILED', error: 'work fail' }
      },
      async listAgents() {
        return { ok: true, data: [] }
      },
      async openBotChat() {
        return { ok: true }
      },
      async sendChatReply() {
        return { ok: true, status: 'accepted' }
      },
      async readLatestReply() {
        return { ok: true, text: '' }
      },
      async switchTerminalByPaneKey() {
        return { ok: true }
      }
    })
    assert.equal(workFailLive.degraded, true)
  })

  test('P1 #3 regressions: no title-only workspace collapse, unique dispatchId ownership, ambiguous duplicate title guard, and settled-state precedence over lagging working rows', () => {
    const bot: RawBot = { id: 'b-ops', name: 'Ops Bot', agent: 'opencode', paused: false }
    const botKey = makeBotKey(bot)
    const baseState = { ...createEmptyState(), seededAt: NOW - 2 * HOUR }

    const botChatsByBot = new Map<string, RawBotChat[]>([
      [
        botKey,
        [
          {
            id: 'chat-owner-a',
            title: 'Rollout pipeline A',
            lastActivityAt: NOW - 30_000,
            lastSaid: 'Worker running on pipeline A.'
          },
          {
            id: 'chat-other-b',
            title: 'Rollout pipeline B',
            lastActivityAt: NOW - 40_000,
            lastSaid: 'Pipeline B is ready for review.'
          },
          {
            id: 'chat-dup-1',
            title: 'Weekly sync',
            lastActivityAt: NOW - 20_000,
            lastSaid: 'First weekly sync summary.'
          },
          {
            id: 'chat-dup-2',
            title: 'Weekly sync',
            lastActivityAt: NOW - 10_000,
            lastSaid: 'Second weekly sync summary.'
          },
          {
            id: 'chat-settled-item',
            title: 'DB index rebuild',
            lastActivityAt: NOW - 15_000,
            lastSaid: 'Index rebuild finished cleanly.'
          },
          {
            id: 'chat-settled-work',
            title: 'Cache warm-up job',
            lastActivityAt: NOW - 12_000,
            lastSaid: 'Cache warm-up completed.'
          }
        ]
      ]
    ])

    const botItemsByBot = new Map<string, RawBotItem[]>([
      [
        botKey,
        [
          // 1. Authoritatively owns ctx_owned_a (no workspace on link itself)
          {
            uid: 'item-owner-a',
            number: 401,
            owner: { botId: 'b-ops', name: 'Ops Bot' },
            title: 'Run pipeline A',
            status: 'in_progress',
            version: 1,
            lastEventId: 'e1',
            chat: { id: 'chat-owner-a', kind: 'chat', title: 'Rollout pipeline A' },
            links: [
              {
                kind: 'dispatch',
                ref: 'ctx_owned_a',
                title: 'Run shared test title',
                state: 'working',
                agent: 'codex',
                startedAt: NOW - 30_000
              },
              // A second link that has NO matching botWork workspace -> MUST NOT swallow standalone agents!
              {
                kind: 'dispatch',
                ref: 'ctx_no_ws',
                title: 'Title without workspace',
                state: 'working',
                agent: 'codex',
                startedAt: NOW - 25_000
              }
            ],
            lastActivityAt: NOW - 30_000
          },
          // 2. Settled in item.links (settledAt + completed) while botWork still lags as 'working'
          {
            uid: 'item-settled-1',
            number: 402,
            owner: { botId: 'b-ops', name: 'Ops Bot' },
            title: 'Rebuild DB indexes',
            status: 'in_progress',
            version: 2,
            lastEventId: 'e2',
            chat: { id: 'chat-settled-item', kind: 'chat', title: 'DB index rebuild' },
            links: [
              {
                kind: 'dispatch',
                ref: 'ctx_settled_in_item',
                title: 'Rebuild index worker',
                state: 'completed',
                startedAt: NOW - 60_000,
                settledAt: NOW - 20_000
              }
            ],
            lastActivityAt: NOW - 15_000
          },
          // 3. Lagging 'working' in item.links while botWork already shows terminal 'abandoned'
          {
            uid: 'item-settled-2',
            number: 403,
            owner: { botId: 'b-ops', name: 'Ops Bot' },
            title: 'Warm up cache',
            status: 'in_progress',
            version: 2,
            lastEventId: 'e3',
            chat: { id: 'chat-settled-work', kind: 'chat', title: 'Cache warm-up job' },
            links: [
              {
                kind: 'dispatch',
                ref: 'ctx_settled_in_work',
                title: 'Warm cache worker',
                state: 'working',
                startedAt: NOW - 50_000
              }
            ],
            lastActivityAt: NOW - 12_000
          }
        ]
      ]
    ])

    const botWorkByBot = new Map<string, RawBotWorkItem[]>([
      [
        botKey,
        [
          // Same dispatchId ctx_owned_a, but source.title points to chat-other-b -> MUST stay uniquely on chat-owner-a!
          {
            id: 'w-owned-a',
            dispatchId: 'ctx_owned_a',
            title: 'Run shared test title',
            agent: 'codex',
            state: 'working',
            workspace: 'service-a',
            startedAt: NOW - 30_000,
            source: { source: 'app', title: 'Rollout pipeline B' }
          },
          // Ambiguous title 'Weekly sync' (2 open chats share this title) -> MUST NOT misbind either chat!
          {
            id: 'w-ambig',
            dispatchId: 'ctx_ambig',
            title: 'Draft weekly notes',
            agent: 'antigravity',
            state: 'working',
            workspace: 'docs-repo',
            startedAt: NOW - 20_000,
            source: { source: 'app', title: 'Weekly sync' }
          },
          // Lagging 'working' row for ctx_settled_in_item -> MUST NOT resurrect settled dispatch!
          {
            id: 'w-stale-1',
            dispatchId: 'ctx_settled_in_item',
            title: 'Rebuild index worker',
            agent: 'codex',
            state: 'working',
            workspace: 'db-tools',
            startedAt: NOW - 60_000,
            source: { source: 'app', title: 'DB index rebuild' }
          },
          // Terminal 'abandoned' row for ctx_settled_in_work -> MUST suppress lagging 'working' link!
          {
            id: 'w-term-2',
            dispatchId: 'ctx_settled_in_work',
            title: 'Warm cache worker',
            agent: 'codex',
            state: 'abandoned',
            workspace: 'cache-tools',
            startedAt: NOW - 50_000,
            source: { source: 'app', title: 'Cache warm-up job' }
          }
        ]
      ]
    ])

    const agents: RawAgent[] = [
      // Bot chats (all idle/done)
      {
        orcaSessionId: 'chat-owner-a',
        kind: 'chat',
        agent: 'opencode',
        state: 'done',
        workspace: 'Ops Bot',
        title: 'Ops Bot',
        lastAssistantMessage: 'Worker running on pipeline A.',
        updatedAt: NOW - 30_000
      },
      {
        orcaSessionId: 'chat-other-b',
        kind: 'chat',
        agent: 'opencode',
        state: 'done',
        workspace: 'Ops Bot',
        title: 'Ops Bot',
        lastAssistantMessage: 'Pipeline B is ready for review.',
        updatedAt: NOW - 40_000
      },
      {
        orcaSessionId: 'chat-dup-1',
        kind: 'chat',
        agent: 'opencode',
        state: 'done',
        workspace: 'Ops Bot',
        title: 'Ops Bot',
        lastAssistantMessage: 'First weekly sync summary.',
        updatedAt: NOW - 20_000
      },
      {
        orcaSessionId: 'chat-dup-2',
        kind: 'chat',
        agent: 'opencode',
        state: 'done',
        workspace: 'Ops Bot',
        title: 'Ops Bot',
        lastAssistantMessage: 'Second weekly sync summary.',
        updatedAt: NOW - 10_000
      },
      {
        orcaSessionId: 'chat-settled-item',
        kind: 'chat',
        agent: 'opencode',
        state: 'done',
        workspace: 'Ops Bot',
        title: 'Ops Bot',
        lastAssistantMessage: 'Index rebuild finished cleanly.',
        updatedAt: NOW - 15_000
      },
      {
        orcaSessionId: 'chat-settled-work',
        kind: 'chat',
        agent: 'opencode',
        state: 'done',
        workspace: 'Ops Bot',
        title: 'Ops Bot',
        lastAssistantMessage: 'Cache warm-up completed.',
        updatedAt: NOW - 12_000
      },
      // Standalone workspace chat matching title of ctx_no_ws (which has NO workspace) -> MUST NOT be swallowed!
      {
        orcaSessionId: 'standalone-chat-same-title',
        kind: 'chat',
        agent: 'claude',
        state: 'working',
        workspace: 'independent-repo',
        title: 'Title without workspace',
        lastAssistantMessage: 'Running independent task...',
        updatedAt: NOW - 5_000
      },
      // Standalone terminal sharing BOTH title AND workspace of ctx_owned_a -> MUST NOT be swallowed!
      {
        orcaSessionId: 'standalone-term-same-title',
        kind: 'terminal',
        agent: 'codex',
        state: 'working',
        workspace: 'service-a',
        worktreeId: 'wt-service-a',
        terminalId: 'term-42',
        title: 'Run shared test title',
        lastAssistantMessage: 'Manual terminal run...',
        updatedAt: NOW - 4_000
      },
      // Actual child worker chat matching BOTH title AND workspace of ctx_owned_a -> cleanly collapsed!
      {
        orcaSessionId: 'child-chat-owned-a',
        kind: 'chat',
        agent: 'codex',
        state: 'working',
        workspace: 'service-a',
        title: 'Run shared test title',
        lastAssistantMessage: 'Executing pipeline A...',
        updatedAt: NOW - 3_000
      }
    ]

    const snap = buildTriageSnapshot({
      bots: [bot],
      botItemsByBot,
      botChatsByBot,
      botWorkByBot,
      agents,
      workspaces: [],
      state: baseState,
      defaultScope: 'all',
      seedRecentHours: 48,
      now: NOW
    }).snapshot

    const reviewIds = snap.reviews.map((r) => r.sessionId)
    const runningIds = snap.running.map((r) => r.sessionId)

    // 1. Unique dispatchId ownership: chat-owner-a is Running; chat-other-b is NOT claimed and stays in To Review!
    assert.ok(runningIds.includes('chat-owner-a'))
    assert.equal(reviewIds.includes('chat-owner-a'), false)
    assert.ok(reviewIds.includes('chat-other-b'))
    assert.equal(runningIds.includes('chat-other-b'), false)

    // 2. Ambiguous duplicate titles: neither 'Weekly sync' chat is misbound to ctx_ambig!
    assert.ok(reviewIds.includes('chat-dup-1'))
    assert.ok(reviewIds.includes('chat-dup-2'))
    assert.equal(runningIds.includes('chat-dup-1'), false)
    assert.equal(runningIds.includes('chat-dup-2'), false)

    // 3. Settled-state precedence in BOTH directions: neither settled dispatch is resurrected!
    assert.ok(reviewIds.includes('chat-settled-item'))
    assert.equal(runningIds.includes('chat-settled-item'), false)
    assert.ok(reviewIds.includes('chat-settled-work'))
    assert.equal(runningIds.includes('chat-settled-work'), false)

    // 4. Child collapse discipline:
    //    - standalone chat whose title matches a worker without workspace -> PRESERVED
    //    - standalone terminal even with same title+workspace -> PRESERVED
    //    - child chat worker with exact title + exact workspace -> COLLAPSED
    assert.ok(runningIds.includes('standalone-chat-same-title'))
    assert.ok(runningIds.includes('standalone-term-same-title'))
    assert.equal(runningIds.includes('child-chat-owned-a'), false)
  })
})
