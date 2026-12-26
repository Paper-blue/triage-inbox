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
}

function bootPanel(initialSnapshot: TriageSnapshot, opts: BootOptions = {}) {
  const code = readFileSync(resolve(process.cwd(), 'panel/app.js'), 'utf8')
  const requests: Array<{ name: string; payload: unknown }> = []
  const openedExternal: string[] = []
  let onSnapshotPush: ((snap: TriageSnapshot) => void) | null = null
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
        get: async () => 'auto',
        onDidChange: () => ({
          dispose: () => {
            bridgeDisposedCount += 1
          }
        })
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
})
