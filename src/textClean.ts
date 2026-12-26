/**
 * Pure text cleaning, noise stripping, hashing, and real conversation title resolution.
 */

const SYSTEM_ENVELOPE_RE = /^─{2,}\s*From:[\s\S]*?(?:Subject:\s*([^\n]+))?[\s\S]*?(?:\n\n|$)/i
const PATH_HOME_RE = /(?:\/Users\/|\/home\/|[A-Za-z]:\\Users\\)[^/\s\\"'`]+/g
const LONG_PATH_RE = /(?:~|\/[\w.-]+)(?:\/[\w.@+-]+){3,}/g

/**
 * Clean raw Markdown / Orca envelope / path clutter into a crisp 1–2 line summary.
 */
export function cleanSummaryText(raw: string | null | undefined, maxLen = 180): string {
  if (!raw || typeof raw !== 'string') return ''

  let text = raw.replace(/\r\n/g, '\n').trim()
  if (!text) return ''

  // Strip Orca mail envelope header if it somehow appears at the start
  if (/^─{2,}\s*From:/i.test(text)) {
    const lines = text.split('\n')
    const bodyIdx = lines.findIndex((line, i) => i > 0 && line.trim() === '')
    if (bodyIdx > 0 && bodyIdx < lines.length - 1) {
      text = lines.slice(bodyIdx + 1).join('\n').trim()
    } else {
      text = text.replace(SYSTEM_ENVELOPE_RE, '').trim()
    }
  }

  // Strip fenced code blocks (keep compact inline placeholder)
  text = text.replace(/```[\w-]*\n?([\s\S]*?)```/g, (_m, body: string) => {
    const firstLine = body.trim().split('\n')[0]?.trim() ?? ''
    return firstLine ? ` ${firstLine.slice(0, 60)} ` : ' [code] '
  })

  // Strip markdown images ![alt](url) -> alt
  text = text.replace(/!\[([^\]]*)\]\([^)]+\)/g, '$1')
  // Markdown links [label](url) -> label
  text = text.replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
  // Headings ### Title -> Title (both line-start and inline when CLI flattened newlines)
  text = text.replace(/^\s{0,3}#{1,6}\s+/gm, '')
  text = text.replace(/(?:^|\s)#{2,6}\s+/g, ' ')
  // Horizontal rules --- / *** (line-start or inline surrounded by spaces)
  text = text.replace(/^\s*[-*_]{3,}\s*$/gm, ' ')
  text = text.replace(/\s+---+\s+/g, ' ')
  // Markdown tables: strip separator rows and collapse pipes
  text = text.replace(/^\s*\|?[\s:-]+\|[\s|:-]*$/gm, ' ')
  text = text.replace(/\|/g, ' · ')
  // Blockquotes & list bullets
  text = text.replace(/^\s*>\s?/gm, '')
  text = text.replace(/^\s*[-*+]\s+/gm, '')
  text = text.replace(/^\s*\d+\.\s+/gm, '')
  // Inline formatting (**bold**, *italic*, ~~strike~~, `code`)
  text = text.replace(/\*\*([^*]+)\*\*/g, '$1')
  text = text.replace(/__([^_]+)__/g, '$1')
  text = text.replace(/\*([^*\n]+)\*/g, '$1')
  text = text.replace(/~~([^~]+)~~/g, '$1')
  text = text.replace(/`([^`\n]+)`/g, '$1')

  // Shorten verbose filesystem paths
  text = text.replace(PATH_HOME_RE, '~')
  text = text.replace(LONG_PATH_RE, (full) => {
    const parts = full.split('/').filter(Boolean)
    if (parts.length <= 2) return full
    return `…/${parts.slice(-2).join('/')}`
  })

  // Collapse whitespace and duplicate separators
  text = text
    .replace(/\s+/g, ' ')
    .replace(/(?:\s*·\s*){2,}/g, ' · ')
    .replace(/^·\s*|\s*·$/g, '')
    .trim()

  if (text.length <= maxLen) return text
  return `${text.slice(0, maxLen - 1).trimEnd()}…`
}

/**
 * Clean full reply text for the in-card expandable reader: keeps line breaks and structure,
 * removes only awkward leading/trailing noise and truncates safely.
 */
export function cleanFullReplyText(raw: string | null | undefined, maxChars = 4000): string {
  if (!raw || typeof raw !== 'string') return ''
  const normalized = raw.replace(/\r\n/g, '\n').trim()
  if (!normalized) return ''
  if (normalized.length <= maxChars) return normalized
  return `${normalized.slice(0, maxChars).trimEnd()}\n\n…（回复较长，点击「原对话」查看完整内容）`
}

/**
 * Extract a meaningful topic headline from message text when the platform only returned a generic bot/workspace name.
 */
export function extractTopicFromText(raw: string | null | undefined): string | null {
  if (!raw) return null
  const text = raw.trim()
  if (!text) return null

  // Match corner-bracket quoted titles like 「Release v2.4 staging checklist」
  const bracketMatch = text.match(/「([^」]{4,60})」/)
  if (bracketMatch?.[1]) {
    const candidate = bracketMatch[1].trim()
    if (candidate.length >= 4 && !/^(已看|未看|进行中|已完成)$/.test(candidate)) {
      return candidate
    }
  }

  // Match Subject: line from handoff/mail if present
  const subjectMatch = text.match(/Subject:\s*([^\n]{4,80})/i)
  if (subjectMatch?.[1]) {
    return subjectMatch[1].trim()
  }

  // Fall back to first clean clause
  const cleaned = cleanSummaryText(text, 48)
  if (!cleaned) return null
  const firstClause = cleaned.split(/[。！？!?\n]/)[0]?.trim() ?? cleaned
  return firstClause.length >= 4 ? firstClause.slice(0, 48) : cleaned
}

export interface TitleResolveInput {
  botChatTitle?: string | null
  agentTitle?: string | null
  sourceName: string
  isHomeChat?: boolean
  lastAssistantMessage?: string | null
  lastAsked?: string | null
}

/**
 * Resolve the true human-scannable conversation title.
 * Never returns the bare bot/workspace name if a real chat title or topic is available.
 */
export function resolveConversationTitle(input: TitleResolveInput): string {
  const source = input.sourceName.trim()
  const botChatTitle = (input.botChatTitle ?? '').trim()
  const agentTitle = (input.agentTitle ?? '').trim()

  const isGeneric = (value: string): boolean => {
    if (!value) return true
    if (value.toLowerCase() === source.toLowerCase()) return true
    if (/^(home|main|default|chat|new chat|untitled)$/i.test(value)) return true
    return false
  }

  // 1. Prefer real bot chat title from `orca bot chats`
  if (botChatTitle && !isGeneric(botChatTitle)) {
    return botChatTitle
  }

  // 2. Prefer non-generic agent title (workspace chats & terminals usually have real titles here)
  if (agentTitle && !isGeneric(agentTitle)) {
    return agentTitle
  }

  // 3. Explicit Bot Home Chat
  if (input.isHomeChat || /^home$/i.test(botChatTitle)) {
    const topic = extractTopicFromText(input.lastAssistantMessage)
    return topic ? `Home · ${topic}` : `${source} · Home`
  }

  // 4. Extract topic from last assistant reply or last asked prompt so cards are distinguishable
  const fromReply = extractTopicFromText(input.lastAssistantMessage)
  if (fromReply) return fromReply

  const fromAsked = extractTopicFromText(input.lastAsked)
  if (fromAsked) return fromAsked

  return agentTitle || botChatTitle || source || '未命名对话'
}

/**
 * Fast deterministic non-crypto hash for reply signatures (survives JSON serialization, compact).
 */
export function shortHash(input: string): string {
  let h = 2166136261
  for (let i = 0; i < input.length; i += 1) {
    h ^= input.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  return (h >>> 0).toString(36)
}

export function makeReplySignature(updatedAt: number, replyText: string): string {
  const normalized = cleanSummaryText(replyText, 120)
  return `${Math.floor(updatedAt)}:${shortHash(normalized)}`
}

/**
 * Normalize agent identifiers into clean short labels.
 */
export function formatAgentLabel(agent: string | null | undefined): string | undefined {
  if (!agent) return undefined
  const key = agent.trim().toLowerCase()
  const map: Record<string, string> = {
    opencode: 'OpenCode',
    opencode2: 'OpenCode',
    antigravity: 'Antigravity',
    claude: 'Claude',
    codex: 'Codex',
    gemini: 'Gemini',
    pi: 'Pi',
    cursor: 'Cursor',
    copilot: 'Copilot',
    hermes: 'Hermes',
    grok: 'Grok',
    kimi: 'Kimi'
  }
  return map[key] ?? agent.trim()
}
