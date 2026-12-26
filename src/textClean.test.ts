import { assert, describe, test } from 'orca/testing'
import {
  cleanFullReplyText,
  cleanSummaryText,
  extractTopicFromText,
  formatAgentLabel,
  makeReplySignature,
  resolveConversationTitle
} from './textClean'

describe('textClean', () => {
  test('strips markdown headings, bold, code fences, links and verbose paths', () => {
    const raw = `
### 1. Summary
Verified **/Users/dev/workspace/acme-api/src/worker.ts**, see [report](https://example.com/r).

\`\`\`ts
const ok = true
\`\`\`
`
    const summary = cleanSummaryText(raw, 200)
    assert.ok(!summary.includes('###'))
    assert.ok(!summary.includes('**'))
    assert.ok(!summary.includes('```'))
    assert.ok(!summary.includes('/Users/dev/workspace/acme-api/src/worker.ts'))
    assert.ok(summary.includes('…/src/worker.ts'))
    assert.ok(summary.includes('report'))
  })

  test('strips inline markdown headings and rules when CLI flattened newlines', () => {
    const raw = 'Grouped by region: ### 1. US Cluster --- details below ## 2. EU Cluster'
    const summary = cleanSummaryText(raw)
    assert.ok(!summary.includes('###'))
    assert.ok(!summary.includes('##'))
    assert.ok(!summary.includes('---'))
    assert.ok(summary.includes('US Cluster'))
  })

  test('strips Orca mail envelope prefix when present', () => {
    const raw =
      '──── From: ORCA_SESSION_ID:11111111 (handoff) ──── Subject: Release v2.4 staging checklist\n\nAll integration checks passed.'
    const summary = cleanSummaryText(raw)
    assert.equal(summary, 'All integration checks passed.')
  })

  test('prefers real bot chat title over generic bot name', () => {
    const title = resolveConversationTitle({
      botChatTitle: 'Fix auth token refresh race condition',
      agentTitle: 'Release Bot',
      sourceName: 'Release Bot',
      lastAssistantMessage: 'Verified token refresh retry logic.'
    })
    assert.equal(title, 'Fix auth token refresh race condition')
  })

  test('extracts topic from quoted headline when bot chat title is missing and agentTitle equals bot name', () => {
    const title = resolveConversationTitle({
      botChatTitle: '',
      agentTitle: 'Release Bot',
      sourceName: 'Release Bot',
      lastAssistantMessage:
        '「Migrate billing webhook handler to v2」：Updated schema validation and added unit tests.'
    })
    assert.equal(title, 'Migrate billing webhook handler to v2')
  })

  test('formats Home chat gracefully', () => {
    const title = resolveConversationTitle({
      botChatTitle: 'Home',
      agentTitle: 'Release Bot',
      sourceName: 'Release Bot',
      isHomeChat: true,
      lastAssistantMessage: ''
    })
    assert.equal(title, 'Release Bot · Home')
  })

  test('extractTopicFromText handles Subject line fallback', () => {
    const topic = extractTopicFromText('Subject: Audit cache invalidation path\nFull details here')
    assert.equal(topic, 'Audit cache invalidation path')
  })

  test('cleanFullReplyText preserves newlines and truncates safely', () => {
    const longText = `${'a'.repeat(100)}\n${'b'.repeat(100)}`
    const truncated = cleanFullReplyText(longText, 120)
    assert.ok(truncated.includes('\n'))
    assert.ok(truncated.includes('点击「原对话」查看完整内容'))
  })

  test('makeReplySignature changes when reply text or timestamp changes', () => {
    const s1 = makeReplySignature(1000, 'First draft reply')
    const s2 = makeReplySignature(1000, 'Second draft reply')
    const s3 = makeReplySignature(2000, 'First draft reply')
    assert.notEqual(s1, s2)
    assert.notEqual(s1, s3)
  })

  test('formatAgentLabel normalizes known agent names', () => {
    assert.equal(formatAgentLabel('opencode'), 'OpenCode')
    assert.equal(formatAgentLabel('antigravity'), 'Antigravity')
    assert.equal(formatAgentLabel('codex'), 'Codex')
    assert.equal(formatAgentLabel('custom-agent'), 'custom-agent')
  })
})
