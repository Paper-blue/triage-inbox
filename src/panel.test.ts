import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { Script, createContext } from 'node:vm'
import { assert, describe, test } from 'orca/testing'
import type { TriageSnapshot } from './protocol'

type Listener = (event: Record<string, unknown>) => void

function makeMockElement(id = '', dataset: Record<string, string> = {}) {
  const listeners = new Map<string, Listener[]>()
  const classes = new Set<string>()
  const attrs = new Map<string, string>()
  const el = {
    id,
    dataset,
    hidden: false,
    textContent: '',
    innerHTML: '',
    tagName: 'DIV',
    isContentEditable: false,
    children: [] as Array<{ textContent?: string }>,
    classList: {
      add: (c: string) => classes.add(c),
      remove: (c: string) => classes.delete(c),
      toggle: (c: string, force?: boolean) => {
        if (force === undefined) {
          if (classes.has(c)) classes.delete(c)
          else classes.add(c)
        } else if (force) {
          classes.add(c)
        } else {
          classes.delete(c)
        }
      },
      contains: (c: string) => classes.has(c)
    },
    setAttribute: (k: string, v: string) => attrs.set(k, String(v)),
    getAttribute: (k: string) => attrs.get(k) ?? null,
    removeAttribute: (k: string) => attrs.delete(k),
    appendChild: (child: { textContent?: string }) => {
      el.children.push(child)
      return child
    },
    querySelector: () => null,
    closest: () => null,
    focus: () => {},
    addEventListener: (type: string, fn: Listener) => {
      const list = listeners.get(type) ?? []
      list.push(fn)
      listeners.set(type, list)
    },
    removeEventListener: (type: string, fn: Listener) => {
      const list = listeners.get(type) ?? []
      listeners.set(
        type,
        list.filter((f) => f !== fn)
      )
    },
    listenerCount: (type: string) => (listeners.get(type) ?? []).length,
    dispatch: (type: string, event: Record<string, unknown> = {}) => {
      for (const fn of [...(listeners.get(type) ?? [])]) {
        fn(event)
      }
    }
  }
  return el
}

interface BootOptions {
  readFullHandler?: (payload: unknown) => Promise<{ ok: boolean; text: string }>
  snapshotHandler?: () => Promise<TriageSnapshot>
  settingsValues?: Record<string, unknown>
}

function bootPanel(initialSnapshot: TriageSnapshot, opts: BootOptions = {}) {
  const code = readFileSync(resolve(process.cwd(), 'panel/app.js'), 'utf8')
  const requests: Array<{ name: string; payload: unknown }> = []
  const openedExternal: string[] = []
  let onSnapshotPush: ((snap: TriageSnapshot) => void) | null = null
  let onSettingsChange: ((change: { key: string; value?: unknown }) => void) | null = null
  const settingsMap: Record<string, unknown> = {
    themeMode: 'auto',
    ...(opts.settingsValues ?? {})
  }
  let bridgeDisposedCount = 0

  const tabButtons = [
    makeMockElement('tab-inbox', { tab: 'inbox' }),
    makeMockElement('tab-running', { tab: 'running' }),
    makeMockElement('tab-archived', { tab: 'archived' })
  ]
  const byId: Record<string, ReturnType<typeof makeMockElement>> = {
    'count-inbox': makeMockElement('count-inbox'),
    'count-running': makeMockElement('count-running'),
    'btn-filter': makeMockElement('btn-filter'),
    'filter-dot': makeMockElement('filter-dot'),
    'btn-shortcuts': makeMockElement('btn-shortcuts'),
    'btn-refresh': makeMockElement('btn-refresh'),
    'filter-bar': makeMockElement('filter-bar'),
    'shortcuts-popover': makeMockElement('shortcuts-popover'),
    banner: makeMockElement('banner'),
    content: makeMockElement('content'),
    'running-bar': makeMockElement('running-bar'),
    toast: makeMockElement('toast')
  }

  const windowListeners = new Map<string, Listener[]>()
  const docListeners = new Map<string, Listener[]>()
  const documentElement = makeMockElement('html')

  class MockElement {}
  class MockTextArea extends MockElement {
    value = ''
    attrs = new Map<string, string>()
    getAttribute(k: string) {
      return this.attrs.get(k) ?? null
    }
  }

  const documentObj = {
    documentElement,
    activeElement: makeMockElement('body'),
    getElementById: (id: string) => byId[id] ?? makeMockElement(id),
    querySelectorAll: (sel: string) => (sel === '.seg-btn' ? tabButtons : []),
    createElement: (tag: string) => {
      const el = makeMockElement()
      el.tagName = tag.toUpperCase()
      return el
    },
    addEventListener: (type: string, fn: Listener) => {
      const list = docListeners.get(type) ?? []
      list.push(fn)
      docListeners.set(type, list)
    },
    removeEventListener: (type: string, fn: Listener) => {
      const list = docListeners.get(type) ?? []
      docListeners.set(
        type,
        list.filter((f) => f !== fn)
      )
    }
  }

  const windowObj: Record<string, unknown> = {
    addEventListener: (type: string, fn: Listener) => {
      const list = windowListeners.get(type) ?? []
      list.push(fn)
      windowListeners.set(type, list)
    },
    removeEventListener: (type: string, fn: Listener) => {
      const list = windowListeners.get(type) ?? []
      windowListeners.set(
        type,
        list.filter((f) => f !== fn)
      )
    },
    orca: {
      on: () => ({
        dispose: () => {
          bridgeDisposedCount += 1
        }
      }),
      settings: {
        get: async (key?: string) => (key ? settingsMap[key] : { ...settingsMap }),
        onDidChange: (fn: (change: { key: string; value?: unknown }) => void) => {
          onSettingsChange = fn
          return {
            dispose: () => {
              bridgeDisposedCount += 1
            }
          }
        }
      },
      storage: {
        get: async () => null
      },
      shell: {
        openExternal: async (url: string) => {
          openedExternal.push(url)
        }
      },
      plugin: {
        on: (event: string, fn: (snap: TriageSnapshot) => void) => {
          if (event === 'triage.snapshot') onSnapshotPush = fn
          return {
            dispose: () => {
              bridgeDisposedCount += 1
            }
          }
        },
        request: async (name: string, payload: unknown) => {
          requests.push({ name, payload })
          if (name === 'triage.snapshot') {
            return opts.snapshotHandler ? opts.snapshotHandler() : initialSnapshot
          }
          if (name === 'triage.readFull' && opts.readFullHandler) {
            return opts.readFullHandler(payload)
          }
          return { ok: true }
        }
      }
    }
  }

  const ctx = createContext({
    window: windowObj,
    document: documentObj,
    Element: MockElement,
    HTMLTextAreaElement: MockTextArea,
    CSS: { escape: (s: string) => s },
    URL,
    setTimeout: (fn: () => void, ms?: number) => {
      const t = setTimeout(fn, ms)
      if (typeof t.unref === 'function') t.unref()
      return t
    },
    clearTimeout,
    requestAnimationFrame: (cb: () => void) => cb()
  })

  new Script(code).runInContext(ctx)

  return {
    requests,
    openedExternal,
    tabButtons,
    documentObj,
    byId,
    MockTextArea,
    getBridgeDisposedCount: () => bridgeDisposedCount,
    getWindowListenerCount: (type: string) => (windowListeners.get(type) ?? []).length,
    getDocListenerCount: (type: string) => (docListeners.get(type) ?? []).length,
    pushSnapshot(snap: TriageSnapshot) {
      onSnapshotPush?.(snap)
    },
    emitSettingChange(key: string, value: unknown) {
      settingsMap[key] = value
      onSettingsChange?.({ key, value })
    },
    pressKey(key: string, extra: Record<string, unknown> = {}) {
      for (const fn of [...(windowListeners.get('keydown') ?? [])]) {
        fn({
          key,
          repeat: false,
          metaKey: false,
          ctrlKey: false,
          altKey: false,
          preventDefault: () => {},
          ...extra
        })
      }
    },
    triggerBeforeUnload() {
      for (const fn of [...(windowListeners.get('beforeunload') ?? [])]) {
        fn({})
      }
    },
    typeInComposer(vKey: string, text: string) {
      const ta = new MockTextArea()
      ta.value = text
      ta.attrs.set('data-composer-key', vKey)
      byId.content.dispatch('input', { target: ta })
    },
    clickAction(attrs: Record<string, string>) {
      const fakeTarget = Object.assign(new MockElement(), {
        closest: (sel: string) =>
          sel === '[data-action]'
            ? {
                getAttribute: (k: string) => attrs[k] ?? null
              }
            : null
      })
      for (const fn of [...(docListeners.get('click') ?? [])]) {
        fn({ target: fakeTarget })
      }
    }
  }
}

function makeSnapshot(overrides: Partial<TriageSnapshot> = {}): TriageSnapshot {
  return {
    generatedAt: Date.now(),
    focusedWorkspaceKey: null,
    defaultScope: 'all',
    counts: { approvals: 1, reviews: 1, unreadReviews: 1, running: 1, archived: 1 },
    workspaces: [],
    approvals: [
      {
        id: 'bot-item:u-1',
        kind: 'bot_item',
        title: 'Promote v2.4.0 to staging',
        sourceName: 'Deploy Bot',
        sourceKind: 'bot',
        botId: 'b1',
        botName: 'Deploy Bot',
        workspaceKey: 'bot:local:b1',
        itemNumber: 42,
        itemUid: 'u-1',
        itemVersion: 5,
        eventId: 'ev-9',
        lastEventId: 'ev-9',
        versionKey: 'v5:ev-9:ev-9',
        sessionId: 'c-1',
        context: 'Staging checks are green.',
        hasFullContext: true,
        decisions: [
          {
            question: 'Deploy now?',
            options: [
              { label: 'Approve deploy', recommended: true },
              { label: 'Hold', recommended: false }
            ]
          }
        ],
        requiresManualReview: false,
        canQuickReply: true,
        links: [],
        waitingSince: Date.now() - 60_000,
        seen: false
      }
    ],
    reviews: [
      {
        id: 'session:r-1',
        sessionId: 'r-1',
        kind: 'chat',
        title: 'Fix auth token refresh',
        sourceName: 'Release Bot',
        sourceKind: 'bot',
        botId: 'b2',
        botName: 'Release Bot',
        workspaceKey: 'bot:local:b2',
        summary: 'Added mutex lock.',
        signature: '100:sig',
        updatedAt: Date.now() - 30_000,
        seen: false,
        canReply: true
      }
    ],
    running: [
      {
        id: 'session:run-1',
        sessionId: 'run-1',
        kind: 'chat',
        title: 'Running CI build',
        sourceName: 'acme-api',
        sourceKind: 'workspace',
        workspaceKey: 'ws:acme-api',
        startedAt: Date.now() - 10_000
      }
    ],
    archived: [
      {
        id: 'bot-item:u-1',
        kind: 'approval',
        title: 'Promote v2.4.0 to staging',
        sourceName: 'Deploy Bot',
        botName: 'Deploy Bot',
        workspaceKey: 'bot:local:b1',
        itemNumber: 42,
        archivedAt: Date.now() - 120_000,
        answerText: 'Approve deploy'
      }
    ],
    ...overrides
  }
}

describe('panel keyboard, versioned state, and DOM security', () => {
  test('P0-2 & Item 2: blocks Archived/Running/repeat/stale and sends full strict binding payload on Inbox', async () => {
    const panel = bootPanel(makeSnapshot())
    await new Promise((r) => setTimeout(r, 20))

    // Archived tab (shares id 'bot-item:u-1') MUST block all shortcuts
    panel.tabButtons[2].dispatch('click')
    panel.pressKey('1')
    panel.pressKey('Enter')
    panel.pressKey('e')
    panel.pressKey('r')
    assert.equal(panel.requests.filter((r) => r.name === 'triage.approve').length, 0)
    assert.equal(panel.requests.filter((r) => r.name === 'triage.open').length, 0)

    // Running tab blocked
    panel.tabButtons[1].dispatch('click')
    panel.pressKey('1')
    assert.equal(panel.requests.filter((r) => r.name === 'triage.approve').length, 0)

    // Inbox tab: key-repeat blocked
    panel.tabButtons[0].dispatch('click')
    panel.pressKey('1', { repeat: true })
    assert.equal(panel.requests.filter((r) => r.name === 'triage.approve').length, 0)

    // Stale snapshot blocks BOTH click AND keyboard approval
    panel.pushSnapshot(makeSnapshot({ stale: true, warning: 'degraded' }))
    panel.pressKey('1')
    panel.clickAction({
      'data-action': 'approve-option',
      'data-vkey': 'approval:bot-item:u-1:v5:ev-9:ev-9',
      'data-id': 'bot-item:u-1',
      'data-qidx': '0',
      'data-oidx': '0',
      'data-choice': 'Approve deploy'
    })
    assert.equal(panel.requests.filter((r) => r.name === 'triage.approve').length, 0)

    // Fresh snapshot on Inbox tab -> pressing 1 sends full strict binding
    panel.pushSnapshot(makeSnapshot({ stale: false }))
    panel.pressKey('1')
    const approvals = panel.requests.filter((r) => r.name === 'triage.approve')
    assert.equal(approvals.length, 1)
    assert.deepEqual(JSON.parse(JSON.stringify(approvals[0]?.payload)), {
      id: 'bot-item:u-1',
      versionKey: 'v5:ev-9:ev-9',
      itemUid: 'u-1',
      itemNumber: 42,
      botName: 'Deploy Bot',
      expectedEventId: 'ev-9',
      expectedLastEventId: 'ev-9',
      expectedVersion: 5,
      choiceLabel: 'Approve deploy',
      questionIndex: 0,
      questionText: 'Deploy now?',
      multi: false,
      choiceIndex: 0
    })
  })

  test('Item 1: versionKey change invalidates open composer, stale draft, and drops stale async readFull result with user notice', async () => {
    let resolveReadFull: ((val: { ok: boolean; text: string }) => void) | null = null
    const panel = bootPanel(makeSnapshot(), {
      readFullHandler: () =>
        new Promise((resolve) => {
          resolveReadFull = resolve
        })
    })
    await new Promise((r) => setTimeout(r, 20))

    const oldVKey = 'approval:bot-item:u-1:v5:ev-9:ev-9'
    // Open composer, type draft, and start async detail load on old version
    panel.clickAction({ 'data-action': 'toggle-composer', 'data-vkey': oldVKey, 'data-id': 'bot-item:u-1' })
    panel.typeInComposer(oldVKey, 'Approve old question')
    panel.clickAction({ 'data-action': 'toggle-approval-full', 'data-vkey': oldVKey, 'data-id': 'bot-item:u-1' })
    assert.ok(panel.byId.content.innerHTML.includes('Approve old question'))

    // Now the item updates to a NEW question / version!
    const nextSnap = makeSnapshot()
    nextSnap.approvals[0].itemVersion = 6
    nextSnap.approvals[0].eventId = 'ev-10'
    nextSnap.approvals[0].lastEventId = 'ev-10'
    nextSnap.approvals[0].versionKey = 'v6:ev-10:ev-10'
    panel.pushSnapshot(nextSnap)

    // Old composer & draft MUST be closed/cleared and toast notice shown!
    assert.equal(panel.byId.content.innerHTML.includes('Approve old question'), false)
    assert.equal(panel.byId.content.innerHTML.includes('data-composer-wrap'), false)
    assert.equal(panel.byId.toast.hidden, false)
    assert.match(panel.byId.toast.children[0]?.textContent ?? '', /该事项已更新/)

    // Now resolve the stale async readFull response -> MUST be discarded (not rendered)!
    resolveReadFull?.({ ok: true, text: 'STALE_OLD_DETAIL_BODY' })
    await new Promise((r) => setTimeout(r, 10))
    assert.equal(panel.byId.content.innerHTML.includes('STALE_OLD_DETAIL_BODY'), false)
  })

  test('Item 5: manual refresh in-flight blocks click and keyboard approve/send until resolved', async () => {
    let resolveRefresh: ((s: TriageSnapshot) => void) | null = null
    let callCount = 0
    const initial = makeSnapshot()
    const panel = bootPanel(initial, {
      snapshotHandler: () => {
        callCount += 1
        if (callCount === 1) return Promise.resolve(initial)
        return new Promise((resolve) => {
          resolveRefresh = resolve
        })
      }
    })
    await new Promise((r) => setTimeout(r, 20))

    // Trigger manual refresh
    panel.byId['btn-refresh'].dispatch('click')
    // While refreshing: BOTH keyboard 1 and click approve-option MUST be blocked!
    panel.pressKey('1')
    panel.clickAction({
      'data-action': 'approve-option',
      'data-vkey': 'approval:bot-item:u-1:v5:ev-9:ev-9',
      'data-id': 'bot-item:u-1',
      'data-qidx': '0',
      'data-oidx': '0',
      'data-choice': 'Approve deploy'
    })
    assert.equal(panel.requests.filter((r) => r.name === 'triage.approve').length, 0)

    resolveRefresh?.(makeSnapshot())
    await new Promise((r) => setTimeout(r, 10))
    // Now refreshing finished -> pressing 1 succeeds
    panel.pressKey('1')
    assert.equal(panel.requests.filter((r) => r.name === 'triage.approve').length, 1)
  })

  test('Item 8 & P2-9: openExternal enforces http/https whitelist and beforeunload cleans up listeners and bridge disposables', async () => {
    const panel = bootPanel(makeSnapshot())
    await new Promise((r) => setTimeout(r, 20))

    panel.clickAction({ 'data-action': 'open-url', 'data-url': 'javascript:alert(1)' })
    panel.clickAction({ 'data-action': 'open-url', 'data-url': 'file:///etc/passwd' })
    panel.clickAction({ 'data-action': 'open-url', 'data-url': 'https://github.com/acme/api/pull/42' })
    assert.deepEqual(panel.openedExternal, ['https://github.com/acme/api/pull/42'])

    assert.ok(panel.getWindowListenerCount('keydown') > 0)
    assert.ok(panel.getDocListenerCount('click') > 0)

    panel.triggerBeforeUnload()
    assert.equal(panel.getWindowListenerCount('keydown'), 0)
    assert.equal(panel.getDocListenerCount('click'), 0)
    assert.equal(panel.getBridgeDisposedCount(), 3)
  })

  test('v1.1.0: single-question multi-select supports click + 1-9 toggle, Submit Selected (N), and clears selection on version change', async () => {
    const multiSnap = makeSnapshot()
    multiSnap.approvals[0].decisions = [
      {
        question: 'Select target regions',
        multi: true,
        options: [
          { label: 'us-east-1', detail: 'Primary region', recommended: true },
          { label: 'eu-west-1', detail: 'EU cluster', recommended: false },
          { label: 'ap-northeast-1', recommended: false }
        ]
      }
    ]
    const panel = bootPanel(multiSnap)
    await new Promise((r) => setTimeout(r, 20))

    const vKey = 'approval:bot-item:u-1:v5:ev-9:ev-9'
    assert.ok(panel.byId.content.innerHTML.includes('is-checkbox'))
    assert.ok(panel.byId.content.innerHTML.includes('提交已选 (0)'))
    assert.ok(panel.byId.content.innerHTML.includes('Primary region'))

    // Submitting with 0 selected does NOT dispatch approve
    panel.clickAction({
      'data-action': 'submit-structured-approval',
      'data-vkey': vKey,
      'data-id': 'bot-item:u-1'
    })
    assert.equal(panel.requests.filter((r) => r.name === 'triage.approve').length, 0)

    // Toggle option 0 via click, option 2 via keyboard '3'
    panel.clickAction({
      'data-action': 'toggle-decision-option',
      'data-vkey': vKey,
      'data-id': 'bot-item:u-1',
      'data-qidx': '0',
      'data-oidx': '0'
    })
    panel.pressKey('3')
    assert.ok(panel.byId.content.innerHTML.includes('提交已选 (2)'))

    // Version update MUST immediately clear selections and show toast!
    const nextSnap = makeSnapshot()
    nextSnap.approvals[0].decisions = multiSnap.approvals[0].decisions
    nextSnap.approvals[0].itemVersion = 6
    nextSnap.approvals[0].eventId = 'ev-10'
    nextSnap.approvals[0].lastEventId = 'ev-10'
    nextSnap.approvals[0].versionKey = 'v6:ev-10:ev-10'
    panel.pushSnapshot(nextSnap)
    assert.ok(panel.byId.content.innerHTML.includes('提交已选 (0)'))
    assert.equal(panel.byId.toast.hidden, false)
    const latestToastText = panel.byId.toast.children[panel.byId.toast.children.length - 1]?.textContent ?? ''
    assert.match(latestToastText, /该事项已更新/)

    // Now select options 0 and 1 on v6 and submit
    const v6Key = 'approval:bot-item:u-1:v6:ev-10:ev-10'
    panel.pressKey('1')
    panel.pressKey('2')
    assert.ok(panel.byId.content.innerHTML.includes('提交已选 (2)'))
    panel.clickAction({
      'data-action': 'submit-structured-approval',
      'data-vkey': v6Key,
      'data-id': 'bot-item:u-1'
    })

    const approvals = panel.requests.filter((r) => r.name === 'triage.approve')
    assert.equal(approvals.length, 1)
    assert.deepEqual(JSON.parse(JSON.stringify(approvals[0]?.payload)), {
      id: 'bot-item:u-1',
      versionKey: 'v6:ev-10:ev-10',
      itemUid: 'u-1',
      itemNumber: 42,
      botName: 'Deploy Bot',
      expectedEventId: 'ev-10',
      expectedLastEventId: 'ev-10',
      expectedVersion: 6,
      answers: [
        {
          questionIndex: 0,
          questionText: 'Select target regions',
          multi: true,
          selectedChoiceIndices: [0, 1],
          selectedChoiceLabels: ['us-east-1', 'eu-west-1']
        }
      ]
    })
  })

  test('v1.1.0: multi-question approval renders numbered radio & checkbox groups and submits all questions together via Submit All (M/M)', async () => {
    const multiQSnap = makeSnapshot()
    multiQSnap.approvals[0].canQuickReply = false
    multiQSnap.approvals[0].decisions = [
      {
        question: 'Select rollout ring',
        multi: false,
        options: [
          { label: 'Canary 10%', detail: 'Safer staged rollout', recommended: true },
          { label: 'Full 100%', recommended: false }
        ]
      },
      {
        question: 'Enable safeguards',
        multi: true,
        options: [
          { label: 'Auto-rollback', recommended: true },
          { label: 'Audit logging', recommended: false }
        ]
      }
    ]

    const panel = bootPanel(multiQSnap)
    await new Promise((r) => setTimeout(r, 20))

    const vKey = 'approval:bot-item:u-1:v5:ev-9:ev-9'
    assert.ok(panel.byId.content.innerHTML.includes('1/2'))
    assert.ok(panel.byId.content.innerHTML.includes('2/2'))
    assert.ok(panel.byId.content.innerHTML.includes('is-radio'))
    assert.ok(panel.byId.content.innerHTML.includes('is-checkbox'))
    assert.ok(panel.byId.content.innerHTML.includes('提交全部 (0/2)'))

    // Answer only Q1 -> Submit All still incomplete (1/2) and refuses submit
    panel.clickAction({
      'data-action': 'toggle-decision-option',
      'data-vkey': vKey,
      'data-id': 'bot-item:u-1',
      'data-qidx': '0',
      'data-oidx': '0'
    })
    assert.ok(panel.byId.content.innerHTML.includes('提交全部 (1/2)'))
    panel.clickAction({
      'data-action': 'submit-structured-approval',
      'data-vkey': vKey,
      'data-id': 'bot-item:u-1'
    })
    assert.equal(panel.requests.filter((r) => r.name === 'triage.approve').length, 0)

    // Answer Q2 with both options -> Submit All (2/2) enabled and sends structured answers for both questions
    panel.clickAction({
      'data-action': 'toggle-decision-option',
      'data-vkey': vKey,
      'data-id': 'bot-item:u-1',
      'data-qidx': '1',
      'data-oidx': '0'
    })
    panel.clickAction({
      'data-action': 'toggle-decision-option',
      'data-vkey': vKey,
      'data-id': 'bot-item:u-1',
      'data-qidx': '1',
      'data-oidx': '1'
    })
    assert.ok(panel.byId.content.innerHTML.includes('提交全部 (2/2)'))

    panel.clickAction({
      'data-action': 'submit-structured-approval',
      'data-vkey': vKey,
      'data-id': 'bot-item:u-1'
    })
    const approvals = panel.requests.filter((r) => r.name === 'triage.approve')
    assert.equal(approvals.length, 1)
    assert.deepEqual(JSON.parse(JSON.stringify(approvals[0]?.payload)), {
      id: 'bot-item:u-1',
      versionKey: 'v5:ev-9:ev-9',
      itemUid: 'u-1',
      itemNumber: 42,
      botName: 'Deploy Bot',
      expectedEventId: 'ev-9',
      expectedLastEventId: 'ev-9',
      expectedVersion: 5,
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
          selectedChoiceIndices: [0, 1],
          selectedChoiceLabels: ['Auto-rollback', 'Audit logging']
        }
      ]
    })
  })

  test('P1 #1 regression: same-versionKey silent mutation of questionText, option label, or multi flag immediately clears checked selection and warns user', async () => {
    const makeBaseMulti = (overrides: { question?: string; label0?: string; multi?: boolean } = {}) => {
      const snap = makeSnapshot()
      snap.approvals[0].decisions = [
        {
          question: overrides.question ?? 'Allow staging write?',
          multi: overrides.multi ?? true,
          options: [
            { label: overrides.label0 ?? 'Yes', recommended: true },
            { label: 'No', recommended: false }
          ]
        }
      ]
      return snap
    }

    const panel = bootPanel(makeBaseMulti())
    await new Promise((r) => setTimeout(r, 20))
    const vKey = 'approval:bot-item:u-1:v5:ev-9:ev-9'

    // 1. Check option 0 ("Yes"), then push refresh with SAME versionKey but DIFFERENT questionText (still has "Yes"!)
    panel.clickAction({
      'data-action': 'toggle-decision-option',
      'data-vkey': vKey,
      'data-id': 'bot-item:u-1',
      'data-qidx': '0',
      'data-oidx': '0'
    })
    assert.ok(panel.byId.content.innerHTML.includes('提交已选 (1)'))

    panel.pushSnapshot(makeBaseMulti({ question: 'Delete production database?' }))
    assert.ok(panel.byId.content.innerHTML.includes('提交已选 (0)'))
    assert.match(
      panel.byId.toast.children[panel.byId.toast.children.length - 1]?.textContent ?? '',
      /该事项已更新/
    )

    // 2. Check option 0 again, then mutate option 0 label under SAME versionKey -> cleared!
    panel.clickAction({
      'data-action': 'toggle-decision-option',
      'data-vkey': vKey,
      'data-id': 'bot-item:u-1',
      'data-qidx': '0',
      'data-oidx': '0'
    })
    assert.ok(panel.byId.content.innerHTML.includes('提交已选 (1)'))
    panel.pushSnapshot(makeBaseMulti({ question: 'Delete production database?', label0: 'Confirm wipe' }))
    assert.ok(panel.byId.content.innerHTML.includes('提交已选 (0)'))

    // Attempting submit after auto-clear dispatches ZERO approvals
    panel.clickAction({
      'data-action': 'submit-structured-approval',
      'data-vkey': vKey,
      'data-id': 'bot-item:u-1'
    })
    assert.equal(panel.requests.filter((r) => r.name === 'triage.approve').length, 0)
  })

  test('Custom-reply composer fingerprint: same-versionKey questionText, multi, or decisions-presence drift immediately invalidates draft/composer and never rebinds on send', async () => {
    const makeSnapWithDecisions = (decisions: TriageSnapshot['approvals'][number]['decisions']) => {
      const snap = makeSnapshot()
      snap.approvals[0].decisions = decisions
      return snap
    }

    const q1 = [
      {
        question: 'Approve staging write?',
        multi: false,
        options: [{ label: 'Yes', recommended: true }]
      }
    ]
    const panel = bootPanel(makeSnapWithDecisions(q1))
    await new Promise((r) => setTimeout(r, 20))
    const vKey = 'approval:bot-item:u-1:v5:ev-9:ev-9'

    // 1. Open composer, type draft, then change questionText under SAME versionKey -> composer closed + draft cleared + toast
    panel.clickAction({ 'data-action': 'toggle-composer', 'data-vkey': vKey, 'data-id': 'bot-item:u-1' })
    assert.ok(panel.byId.content.innerHTML.includes('data-composer-wrap'))
    panel.typeInComposer(vKey, 'Go ahead with staging')

    panel.pushSnapshot(
      makeSnapWithDecisions([
        { question: 'Drop production table?', multi: false, options: [{ label: 'Yes', recommended: true }] }
      ])
    )
    assert.equal(panel.byId.content.innerHTML.includes('Go ahead with staging'), false)
    assert.equal(panel.byId.content.innerHTML.includes('data-composer-wrap'), false)
    assert.match(
      panel.byId.toast.children[panel.byId.toast.children.length - 1]?.textContent ?? '',
      /该事项已更新/
    )
    // Clicking send-composer after same-versionKey drift MUST NOT rebind or send!
    panel.clickAction({
      'data-action': 'send-composer',
      'data-vkey': vKey,
      'data-id': 'bot-item:u-1',
      'data-kind': 'approval'
    })
    assert.equal(panel.requests.filter((r) => r.name === 'triage.approve').length, 0)

    // 2. Open composer on 1-question item, type draft, then transition decisions -> [] under SAME versionKey -> invalidated!
    panel.clickAction({ 'data-action': 'toggle-composer', 'data-vkey': vKey, 'data-id': 'bot-item:u-1' })
    panel.typeInComposer(vKey, 'Draft before clearing decisions')
    panel.pushSnapshot(makeSnapWithDecisions([]))
    assert.equal(panel.byId.content.innerHTML.includes('Draft before clearing decisions'), false)
    assert.equal(panel.byId.content.innerHTML.includes('data-composer-wrap'), false)

    // 3. Open composer on 0-decision item, type draft, then transition decisions [] -> [Q] under SAME versionKey -> invalidated!
    panel.clickAction({ 'data-action': 'toggle-composer', 'data-vkey': vKey, 'data-id': 'bot-item:u-1' })
    panel.typeInComposer(vKey, 'Draft before adding question')
    panel.pushSnapshot(makeSnapWithDecisions(q1))
    assert.equal(panel.byId.content.innerHTML.includes('Draft before adding question'), false)
    assert.equal(panel.byId.content.innerHTML.includes('data-composer-wrap'), false)
    assert.equal(panel.requests.filter((r) => r.name === 'triage.approve').length, 0)

    // 4. Unchanged open composer sends captured hasQuestions + questionText + multi + customText
    panel.clickAction({ 'data-action': 'toggle-composer', 'data-vkey': vKey, 'data-id': 'bot-item:u-1' })
    panel.typeInComposer(vKey, 'Proceed with staging write')
    panel.clickAction({
      'data-action': 'send-composer',
      'data-vkey': vKey,
      'data-id': 'bot-item:u-1',
      'data-kind': 'approval'
    })
    const approvals = panel.requests.filter((r) => r.name === 'triage.approve')
    assert.equal(approvals.length, 1)
    assert.deepEqual(JSON.parse(JSON.stringify(approvals[0]?.payload)), {
      id: 'bot-item:u-1',
      versionKey: 'v5:ev-9:ev-9',
      itemUid: 'u-1',
      itemNumber: 42,
      botName: 'Deploy Bot',
      expectedEventId: 'ev-9',
      expectedLastEventId: 'ev-9',
      expectedVersion: 5,
      questionIndex: 0,
      hasQuestions: true,
      questionText: 'Approve staging write?',
      multi: false,
      customText: 'Proceed with staging write'
    })
  })

  test('v1.2.0: time range filter (all/24h/3d/7d/30d) filters To Review and Archived accurately while NEVER hiding Needs-you approvals', async () => {
    const now = Date.now()
    const HOUR = 3600_000
    const DAY = 24 * HOUR

    const snap = makeSnapshot({
      generatedAt: now,
      counts: { approvals: 1, reviews: 5, unreadReviews: 4, running: 1, archived: 5 },
      workspaces: [
        { key: 'bot:local:b1', label: 'Deploy Bot', kind: 'bot', pendingCount: 1, runningCount: 0 },
        { key: 'bot:local:b2', label: 'Release Bot', kind: 'bot', pendingCount: 5, runningCount: 0 }
      ],
      approvals: [
        {
          ...makeSnapshot().approvals[0],
          title: 'Ancient stalled approval (45d)',
          waitingSince: now - 45 * DAY
        }
      ],
      reviews: [
        {
          id: 'session:r-12h',
          sessionId: 'r-12h',
          kind: 'chat',
          title: 'Review 12h ago',
          sourceName: 'Release Bot',
          sourceKind: 'bot',
          botId: 'b2',
          botName: 'Release Bot',
          workspaceKey: 'bot:local:b2',
          summary: 'Recent update.',
          signature: 'sig-12h',
          updatedAt: now - 12 * HOUR,
          seen: false,
          canReply: true
        },
        {
          id: 'session:r-2d',
          sessionId: 'r-2d',
          kind: 'chat',
          title: 'Review 2d ago',
          sourceName: 'Release Bot',
          sourceKind: 'bot',
          botId: 'b2',
          botName: 'Release Bot',
          workspaceKey: 'bot:local:b2',
          summary: 'Two days old.',
          signature: 'sig-2d',
          updatedAt: now - 2 * DAY,
          seen: false,
          canReply: true
        },
        {
          id: 'session:r-5d',
          sessionId: 'r-5d',
          kind: 'chat',
          title: 'Review 5d ago',
          sourceName: 'Release Bot',
          sourceKind: 'bot',
          botId: 'b2',
          botName: 'Release Bot',
          workspaceKey: 'bot:local:b2',
          summary: 'Five days old.',
          signature: 'sig-5d',
          updatedAt: now - 5 * DAY,
          seen: true,
          canReply: true
        },
        {
          id: 'session:r-15d',
          sessionId: 'r-15d',
          kind: 'chat',
          title: 'Review 15d ago',
          sourceName: 'Release Bot',
          sourceKind: 'bot',
          botId: 'b2',
          botName: 'Release Bot',
          workspaceKey: 'bot:local:b2',
          summary: 'Fifteen days old.',
          signature: 'sig-15d',
          updatedAt: now - 15 * DAY,
          seen: false,
          canReply: true
        },
        {
          id: 'session:r-45d',
          sessionId: 'r-45d',
          kind: 'chat',
          title: 'Review 45d ago',
          sourceName: 'Release Bot',
          sourceKind: 'bot',
          botId: 'b2',
          botName: 'Release Bot',
          workspaceKey: 'bot:local:b2',
          summary: 'Forty-five days old.',
          signature: 'sig-45d',
          updatedAt: now - 45 * DAY,
          seen: false,
          canReply: true
        }
      ],
      archived: [
        {
          id: 'session:a-12h',
          kind: 'review',
          title: 'Archived 12h ago',
          sourceName: 'Release Bot',
          workspaceKey: 'bot:local:b2',
          archivedAt: now - 12 * HOUR
        },
        {
          id: 'session:a-2d',
          kind: 'review',
          title: 'Archived 2d ago',
          sourceName: 'Release Bot',
          workspaceKey: 'bot:local:b2',
          archivedAt: now - 2 * DAY
        },
        {
          id: 'session:a-5d',
          kind: 'review',
          title: 'Archived 5d ago',
          sourceName: 'Release Bot',
          workspaceKey: 'bot:local:b2',
          archivedAt: now - 5 * DAY
        },
        {
          id: 'session:a-15d',
          kind: 'review',
          title: 'Archived 15d ago',
          sourceName: 'Release Bot',
          workspaceKey: 'bot:local:b2',
          archivedAt: now - 15 * DAY
        },
        {
          id: 'session:a-45d',
          kind: 'review',
          title: 'Archived 45d ago',
          sourceName: 'Release Bot',
          workspaceKey: 'bot:local:b2',
          archivedAt: now - 45 * DAY
        }
      ]
    })

    const panel = bootPanel(snap)
    await new Promise((r) => setTimeout(r, 20))

    // Open filter bar -> verify all 5 time pills & low-saturation approval hint render
    panel.byId['btn-filter'].dispatch('click')
    assert.equal(panel.byId['filter-bar'].hidden, false)
    assert.ok(panel.byId['filter-bar'].innerHTML.includes('data-window="all"'))
    assert.ok(panel.byId['filter-bar'].innerHTML.includes('data-window="24h"'))
    assert.ok(panel.byId['filter-bar'].innerHTML.includes('data-window="3d"'))
    assert.ok(panel.byId['filter-bar'].innerHTML.includes('data-window="7d"'))
    assert.ok(panel.byId['filter-bar'].innerHTML.includes('data-window="30d"'))
    assert.ok(panel.byId['filter-bar'].innerHTML.includes('待审批不受时间筛选隐藏'))
    assert.equal(panel.byId['filter-dot'].hidden, true)
    assert.equal(panel.byId['count-inbox'].textContent, '6')

    // Helper to assert expected review titles and inbox counts for each window
    const cases: Array<{
      win: string
      label: string
      expectedReviews: string[]
      hiddenReviews: string[]
      expectedArchived: string[]
      hiddenArchived: string[]
      expectedInboxCount: string
    }> = [
      {
        win: '24h',
        label: '24h',
        expectedReviews: ['Review 12h ago'],
        hiddenReviews: ['Review 2d ago', 'Review 5d ago', 'Review 15d ago', 'Review 45d ago'],
        expectedArchived: ['Archived 12h ago'],
        hiddenArchived: ['Archived 2d ago', 'Archived 5d ago', 'Archived 15d ago', 'Archived 45d ago'],
        expectedInboxCount: '2'
      },
      {
        win: '3d',
        label: '3天',
        expectedReviews: ['Review 12h ago', 'Review 2d ago'],
        hiddenReviews: ['Review 5d ago', 'Review 15d ago', 'Review 45d ago'],
        expectedArchived: ['Archived 12h ago', 'Archived 2d ago'],
        hiddenArchived: ['Archived 5d ago', 'Archived 15d ago', 'Archived 45d ago'],
        expectedInboxCount: '3'
      },
      {
        win: '7d',
        label: '7天',
        expectedReviews: ['Review 12h ago', 'Review 2d ago', 'Review 5d ago'],
        hiddenReviews: ['Review 15d ago', 'Review 45d ago'],
        expectedArchived: ['Archived 12h ago', 'Archived 2d ago', 'Archived 5d ago'],
        hiddenArchived: ['Archived 15d ago', 'Archived 45d ago'],
        expectedInboxCount: '4'
      },
      {
        win: '30d',
        label: '30天',
        expectedReviews: ['Review 12h ago', 'Review 2d ago', 'Review 5d ago', 'Review 15d ago'],
        hiddenReviews: ['Review 45d ago'],
        expectedArchived: ['Archived 12h ago', 'Archived 2d ago', 'Archived 5d ago', 'Archived 15d ago'],
        hiddenArchived: ['Archived 45d ago'],
        expectedInboxCount: '5'
      },
      {
        win: 'all',
        label: '全部',
        expectedReviews: ['Review 12h ago', 'Review 2d ago', 'Review 5d ago', 'Review 15d ago', 'Review 45d ago'],
        hiddenReviews: [],
        expectedArchived: ['Archived 12h ago', 'Archived 2d ago', 'Archived 5d ago', 'Archived 15d ago', 'Archived 45d ago'],
        hiddenArchived: [],
        expectedInboxCount: '6'
      }
    ]

    for (const c of cases) {
      // Inbox tab
      panel.tabButtons[0].dispatch('click')
      panel.clickAction({ 'data-action': 'time-filter', 'data-window': c.win })

      // Funnel indicator active iff non-'all'
      assert.equal(panel.byId['filter-dot'].hidden, c.win === 'all')
      assert.equal(panel.byId['count-inbox'].textContent, c.expectedInboxCount)

      // 45-day-old approval MUST ALWAYS be visible!
      assert.ok(panel.byId.content.innerHTML.includes('Ancient stalled approval (45d)'))

      for (const title of c.expectedReviews) {
        assert.ok(panel.byId.content.innerHTML.includes(title), `${c.win} should include ${title}`)
      }
      for (const title of c.hiddenReviews) {
        assert.equal(panel.byId.content.innerHTML.includes(title), false, `${c.win} should hide ${title}`)
      }
      if (c.win !== 'all') {
        assert.ok(panel.byId.content.innerHTML.includes(`已按 ${c.label} 筛选`))
      }

      // Archived tab
      panel.tabButtons[2].dispatch('click')
      for (const title of c.expectedArchived) {
        assert.ok(panel.byId.content.innerHTML.includes(title), `${c.win} archived should include ${title}`)
      }
      for (const title of c.hiddenArchived) {
        assert.equal(
          panel.byId.content.innerHTML.includes(title),
          false,
          `${c.win} archived should hide ${title}`
        )
      }
    }

    // Verify each selection dispatched triage.setTimeWindow persistence request
    const savedWindows = panel.requests
      .filter((r) => r.name === 'triage.setTimeWindow')
      .map((r) => (r.payload as { window: string }).window)
    assert.deepEqual(savedWindows, ['24h', '3d', '7d', '30d', 'all'])

    // Verify Archived fallback to updatedAt when archivedAt is absent/non-finite
    const fallbackSnap = makeSnapshot({
      generatedAt: now,
      archived: [
        {
          id: 'session:a-fallback-recent',
          kind: 'review',
          title: 'Archived fallback 6h',
          sourceName: 'Release Bot',
          workspaceKey: 'bot:local:b2',
          archivedAt: Number.NaN,
          updatedAt: now - 6 * HOUR
        } as unknown as TriageSnapshot['archived'][number],
        {
          id: 'session:a-fallback-old',
          kind: 'review',
          title: 'Archived fallback 10d',
          sourceName: 'Release Bot',
          workspaceKey: 'bot:local:b2',
          archivedAt: Number.NaN,
          updatedAt: now - 10 * DAY
        } as unknown as TriageSnapshot['archived'][number]
      ]
    })
    panel.pushSnapshot(fallbackSnap)
    panel.tabButtons[2].dispatch('click')
    panel.clickAction({ 'data-action': 'time-filter', 'data-window': '24h' })
    assert.ok(panel.byId.content.innerHTML.includes('Archived fallback 6h'))
    assert.equal(panel.byId.content.innerHTML.includes('Archived fallback 10d'), false)
  })

  test('v1.2.0: filtered empty states (with and without approvals, and on Archived tab) offer one-click reset back to All', async () => {
    const now = Date.now()
    const DAY = 24 * 3600_000

    // 1. No approvals, only an older 10d review -> selecting 24h shows full empty state + reset button
    const reviewsOnlySnap = makeSnapshot({
      generatedAt: now,
      counts: { approvals: 0, reviews: 1, unreadReviews: 1, running: 0, archived: 1 },
      approvals: [],
      reviews: [
        {
          id: 'session:old-1',
          sessionId: 'old-1',
          kind: 'chat',
          title: 'Legacy migration report',
          sourceName: 'Release Bot',
          sourceKind: 'bot',
          workspaceKey: 'bot:local:b2',
          summary: 'Migration completed cleanly.',
          signature: 'sig-old-1',
          updatedAt: now - 10 * DAY,
          seen: false,
          canReply: true
        }
      ],
      running: [],
      archived: [
        {
          id: 'session:arch-old',
          kind: 'review',
          title: 'Old archived report',
          sourceName: 'Release Bot',
          workspaceKey: 'bot:local:b2',
          archivedAt: now - 10 * DAY
        }
      ]
    })

    const panel = bootPanel(reviewsOnlySnap)
    await new Promise((r) => setTimeout(r, 20))

    panel.clickAction({ 'data-action': 'time-filter', 'data-window': '24h' })
    assert.equal(panel.byId['count-inbox'].textContent, '0')
    assert.ok(panel.byId.content.innerHTML.includes('近 24h 暂无待验收'))
    assert.ok(panel.byId.content.innerHTML.includes('data-action="reset-time-filter"'))
    assert.ok(panel.byId.content.innerHTML.includes('切回全部'))

    // Pressing j/k/1/e/r/Enter when 0 visible entries must NOT throw or send any action
    panel.pressKey('j')
    panel.pressKey('k')
    panel.pressKey('1')
    panel.pressKey('e')
    panel.pressKey('r')
    panel.pressKey('Enter')
    assert.equal(panel.requests.filter((r) => r.name === 'triage.complete').length, 0)
    assert.equal(panel.requests.filter((r) => r.name === 'triage.open').length, 0)

    // One-click reset back to All restores the older review
    panel.clickAction({ 'data-action': 'reset-time-filter' })
    assert.equal(panel.byId['count-inbox'].textContent, '1')
    assert.equal(panel.byId['filter-dot'].hidden, true)
    assert.ok(panel.byId.content.innerHTML.includes('Legacy migration report'))

    // 2. Archived tab empty state under 24h -> one-click reset restores older archived record
    panel.tabButtons[2].dispatch('click')
    panel.clickAction({ 'data-action': 'time-filter', 'data-window': '24h' })
    assert.ok(panel.byId.content.innerHTML.includes('近 24h 暂无归档记录'))
    assert.ok(panel.byId.content.innerHTML.includes('data-action="reset-time-filter"'))
    panel.clickAction({ 'data-action': 'reset-time-filter' })
    assert.ok(panel.byId.content.innerHTML.includes('Old archived report'))

    // 3. With an approval present AND only an older review -> approval stays visible, To Review shows inline filtered-empty + reset button
    const mixedSnap = makeSnapshot({
      generatedAt: now,
      counts: { approvals: 1, reviews: 1, unreadReviews: 1, running: 0, archived: 0 },
      reviews: reviewsOnlySnap.reviews,
      running: [],
      archived: []
    })
    panel.tabButtons[0].dispatch('click')
    panel.pushSnapshot(mixedSnap)
    panel.clickAction({ 'data-action': 'time-filter', 'data-window': '24h' })
    assert.equal(panel.byId['count-inbox'].textContent, '1')
    assert.ok(panel.byId.content.innerHTML.includes('Promote v2.4.0 to staging'))
    assert.ok(panel.byId.content.innerHTML.includes('filtered-empty'))
    assert.ok(panel.byId.content.innerHTML.includes('data-action="reset-time-filter"'))
    panel.clickAction({ 'data-action': 'reset-time-filter' })
    assert.equal(panel.byId['count-inbox'].textContent, '2')
    assert.ok(panel.byId.content.innerHTML.includes('Legacy migration report'))
  })

  test('v1.2.0: time filter persists across snapshot refreshes and panel reopen via settings and snapshot defaultTimeWindow', async () => {
    const now = Date.now()
    const DAY = 24 * 3600_000
    const makeMultiAgeSnap = (defaultTimeWindow?: 'all' | '24h' | '3d' | '7d' | '30d') =>
      makeSnapshot({
        generatedAt: now,
        ...(defaultTimeWindow ? { defaultTimeWindow } : {}),
        counts: { approvals: 0, reviews: 2, unreadReviews: 2, running: 0, archived: 0 },
        approvals: [],
        reviews: [
          {
            id: 'session:r-fresh',
            sessionId: 'r-fresh',
            kind: 'chat',
            title: 'Fresh 2d review',
            sourceName: 'Release Bot',
            sourceKind: 'bot',
            workspaceKey: 'bot:local:b2',
            summary: 'Fresh.',
            signature: 'sig-f',
            updatedAt: now - 2 * DAY,
            seen: false,
            canReply: true
          },
          {
            id: 'session:r-stale',
            sessionId: 'r-stale',
            kind: 'chat',
            title: 'Stale 12d review',
            sourceName: 'Release Bot',
            sourceKind: 'bot',
            workspaceKey: 'bot:local:b2',
            summary: 'Stale.',
            signature: 'sig-s',
            updatedAt: now - 12 * DAY,
            seen: false,
            canReply: true
          }
        ],
        running: [],
        archived: []
      })

    // 1. Reopen with persisted defaultTimeWindow='7d' in settings -> automatically filters on load!
    const panel1 = bootPanel(makeMultiAgeSnap('all'), {
      settingsValues: { defaultTimeWindow: '7d' }
    })
    await new Promise((r) => setTimeout(r, 20))
    assert.equal(panel1.byId['filter-dot'].hidden, false)
    assert.equal(panel1.byId['count-inbox'].textContent, '1')
    assert.ok(panel1.byId.content.innerHTML.includes('Fresh 2d review'))
    assert.equal(panel1.byId.content.innerHTML.includes('Stale 12d review'), false)

    // Subsequent snapshot push MUST preserve '7d' even if snapshot omits/has older defaultTimeWindow
    panel1.pushSnapshot(makeMultiAgeSnap('all'))
    assert.equal(panel1.byId['count-inbox'].textContent, '1')
    assert.equal(panel1.byId.content.innerHTML.includes('Stale 12d review'), false)

    // External settings change updates panel live
    panel1.emitSettingChange('defaultTimeWindow', '30d')
    await new Promise((r) => setTimeout(r, 10))
    assert.equal(panel1.byId['count-inbox'].textContent, '2')
    assert.ok(panel1.byId.content.innerHTML.includes('Stale 12d review'))

    // 2. Fallback to snapshot.defaultTimeWindow='3d' when settings does not return a valid time window
    const panel2 = bootPanel(makeMultiAgeSnap('3d'))
    await new Promise((r) => setTimeout(r, 20))
    assert.equal(panel2.byId['filter-dot'].hidden, false)
    assert.equal(panel2.byId['count-inbox'].textContent, '1')
    assert.ok(panel2.byId.content.innerHTML.includes('Fresh 2d review'))
    assert.equal(panel2.byId.content.innerHTML.includes('Stale 12d review'), false)
  })

  test('v1.2.0: keyboard shortcuts j/k and 1-9/e stay strictly bound to visible filtered list with zero out-of-bounds or hidden-card actions', async () => {
    const now = Date.now()
    const HOUR = 3600_000
    const DAY = 24 * HOUR

    const snap = makeSnapshot({
      generatedAt: now,
      counts: { approvals: 1, reviews: 3, unreadReviews: 3, running: 0, archived: 0 },
      approvals: [
        {
          ...makeSnapshot().approvals[0],
          waitingSince: now - 40 * DAY
        }
      ],
      reviews: [
        {
          id: 'session:r-visible',
          sessionId: 'r-visible',
          kind: 'chat',
          title: 'Visible 6h review',
          sourceName: 'Release Bot',
          sourceKind: 'bot',
          workspaceKey: 'bot:local:b2',
          summary: 'In 24h window.',
          signature: 'sig-vis',
          updatedAt: now - 6 * HOUR,
          seen: false,
          canReply: true
        },
        {
          id: 'session:r-hidden-5d',
          sessionId: 'r-hidden-5d',
          kind: 'chat',
          title: 'Hidden 5d review',
          sourceName: 'Release Bot',
          sourceKind: 'bot',
          workspaceKey: 'bot:local:b2',
          summary: 'Outside 24h.',
          signature: 'sig-hid-5d',
          updatedAt: now - 5 * DAY,
          seen: false,
          canReply: true
        },
        {
          id: 'session:r-hidden-20d',
          sessionId: 'r-hidden-20d',
          kind: 'chat',
          title: 'Hidden 20d review',
          sourceName: 'Release Bot',
          sourceKind: 'bot',
          workspaceKey: 'bot:local:b2',
          summary: 'Outside 24h.',
          signature: 'sig-hid-20d',
          updatedAt: now - 20 * DAY,
          seen: false,
          canReply: true
        }
      ],
      running: [],
      archived: []
    })

    const panel = bootPanel(snap)
    await new Promise((r) => setTimeout(r, 20))

    // Open composer on 5d review, then switch time window to 24h -> hidden review's composer MUST close and refuse send!
    const hiddenVKey = 'review:session:r-hidden-5d:sig-hid-5d'
    panel.clickAction({ 'data-action': 'toggle-composer', 'data-vkey': hiddenVKey, 'data-id': 'session:r-hidden-5d' })
    panel.typeInComposer(hiddenVKey, 'Reply to hidden review')
    assert.ok(panel.byId.content.innerHTML.includes('data-composer-wrap'))

    panel.clickAction({ 'data-action': 'time-filter', 'data-window': '24h' })
    assert.equal(panel.byId.content.innerHTML.includes('data-composer-wrap'), false)
    panel.clickAction({
      'data-action': 'send-composer',
      'data-vkey': hiddenVKey,
      'data-id': 'session:r-hidden-5d',
      'data-kind': 'review'
    })
    assert.equal(panel.requests.filter((r) => r.name === 'triage.reply').length, 0)

    // Visible entries are now strictly [approval (40d), r-visible (6h)]
    // Move down once with 'j' -> lands on r-visible -> press 'e' -> completes r-visible (never hidden reviews)
    panel.pressKey('j')
    panel.pressKey('e')
    await new Promise((r) => setTimeout(r, 10))
    const completes = panel.requests.filter((r) => r.name === 'triage.complete')
    assert.equal(completes.length, 1)
    assert.deepEqual(JSON.parse(JSON.stringify(completes[0]?.payload)), { id: 'session:r-visible' })

    // Move down again with 'j' -> wraps back to approval (index 0), skipping all hidden reviews!
    panel.pressKey('j')
    // Press '1' on approval -> approves the 40d-old approval cleanly
    panel.pressKey('1')
    await new Promise((r) => setTimeout(r, 10))
    const approvals = panel.requests.filter((r) => r.name === 'triage.approve')
    assert.equal(approvals.length, 1)
    assert.equal((approvals[0]?.payload as { id: string }).id, 'bot-item:u-1')

    // Move up with 'k' -> wraps cleanly to r-visible (index 1) without out-of-bounds
    panel.pressKey('k')
    panel.pressKey('Enter')
    const opens = panel.requests.filter((r) => r.name === 'triage.open')
    assert.equal(opens.length, 1)
    assert.deepEqual(JSON.parse(JSON.stringify(opens[0]?.payload)), {
      id: 'session:r-visible',
      kind: 'review'
    })
  })
})
