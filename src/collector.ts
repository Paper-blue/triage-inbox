import { execFile, type ChildProcess } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, join } from 'node:path'
import type {
  ApprovalItem,
  DecisionGroup,
  ExternalLink,
  ReviewItem,
  RunningItem,
  TriageSnapshot,
  WorkspaceOption
} from './protocol'
import {
  buildArchivedList,
  isApprovalAnswered,
  isApprovalSnoozed,
  isReviewArchived,
  isReviewOptimisticallyRunning,
  isReviewSeen,
  type TriagePersistedState
} from './store'
import {
  cleanFullReplyText,
  cleanSummaryText,
  formatAgentLabel,
  makeReplySignature,
  resolveConversationTitle
} from './textClean'

export const MAX_ITEM_PAGES = 5
export const ITEM_PAGE_LIMIT = 50
const MAX_CLI_CONCURRENCY = 4
const MAX_ID_LENGTH = 256
const MAX_CURSOR_LENGTH = 512
const MAX_MESSAGE_LENGTH = 16000

const CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/
const MESSAGE_FORBIDDEN_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/

export interface RawBot {
  id: string
  name: string
  agent?: string
  paused?: boolean
  hostId?: string | null
  environment?: string | null
  on?: string | null
  onClient?: string | null
  server?: { on?: string | null; name?: string | null; id?: string | null } | null
}

export interface RawBotItemPrLink {
  number?: number | null
  title?: string | null
  url?: string | null
  state?: string | null
  repo?: string | null
}

export interface RawBotItemLink {
  kind?: string
  ref?: string
  title?: string | null
  url?: string | null
  state?: string | null
  number?: number | null
  pr?: RawBotItemPrLink | null
}

export interface RawBotItemDecisionReply {
  label: string
  detail?: string
  recommended?: boolean
}

export interface RawBotItemDecision {
  question: string
  multi?: boolean
  replies?: RawBotItemDecisionReply[]
}

export interface RawBotItem {
  uid: string
  number: number
  owner?: { botId?: string; name?: string } | null
  title: string
  description?: string | null
  status: string
  chat?: { id?: string; kind?: string; title?: string } | null
  question?: {
    eventId?: string
    text?: string
    gist?: string
    decisions?: RawBotItemDecision[]
  } | null
  links?: RawBotItemLink[]
  version?: number
  lastEventId?: string
  snoozedUntil?: number | null
  lastActivityAt?: number
  updatedAt?: number
  createdAt?: number
}

export interface RawBotChat {
  id: string
  title: string
  lastActivityAt?: number
  lastAsked?: string
  lastSaid?: string
  home?: boolean
  closed?: boolean
}

export interface RawAgent {
  orcaSessionId: string
  kind?: 'chat' | 'terminal' | string
  agent?: string | null
  state?: 'working' | 'blocked' | 'waiting' | 'done' | string
  mainAgentState?: string | null
  worktreeId?: string | null
  workspace?: string | null
  hostId?: string | null
  paneKey?: string | null
  terminalId?: string | null
  title?: string | null
  lastAssistantMessage?: string | null
  updatedAt?: number | null
}

export interface RawWorkspace {
  id: string
  kind: 'worktree' | 'folder'
  name: string
  project?: string | null
  branch?: string | null
}

export interface RawTerminal {
  handle?: string
  tabId?: string
  leafId?: string
}

export type CliErrorCode =
  | 'CLI_NOT_FOUND'
  | 'OUTCOME_UNKNOWN'
  | 'INVALID_INPUT'
  | 'CHAT_CLOSED'
  | 'ITEM_NOT_FOUND'
  | 'PRECHECK_REJECTED'
  | 'ABORTED'
  | 'REQUEST_FAILED'

export interface CliResult<T = unknown> {
  ok: boolean
  result?: T
  code?: CliErrorCode
  error?: string
  rawCode?: string
  outcomeUnknown?: boolean
}

export interface CliFetchResult<T> {
  ok: boolean
  data: T
  partial?: boolean
  truncated?: boolean
  degraded?: boolean
  code?: CliErrorCode
  error?: string
}

export interface SendReplyResult {
  ok: boolean
  status: 'accepted' | 'outcome_unknown' | 'failed'
  code?: CliErrorCode
  error?: string
}

export interface ShowBotItemResult {
  ok: boolean
  item?: RawBotItem
  degraded?: boolean
  partial?: boolean
  code?: CliErrorCode
  error?: string
}

export interface SendReplyOptions {
  /**
   * Synchronous pre-spawn safety guard executed AFTER acquiring the CLI concurrency semaphore
   * and immediately BEFORE calling `execFile`. Returning a non-empty string aborts without
   * spawning any child process and immediately releases the semaphore slot.
   */
  beforeSpawn?: () => string | null
}

export interface OrcaCliClient {
  listBots(): Promise<CliFetchResult<RawBot[]>>
  listBotItems(botName: string): Promise<CliFetchResult<RawBotItem[]>>
  showBotItem(itemUid: string): Promise<ShowBotItemResult>
  listBotChats(botName: string): Promise<CliFetchResult<RawBotChat[]>>
  listAgents(): Promise<CliFetchResult<RawAgent[]>>
  openBotChat(
    botName: string,
    sessionId: string,
    focus: boolean
  ): Promise<{ ok: boolean; code?: CliErrorCode; error?: string }>
  sendChatReply(
    sessionId: string,
    text: string,
    botName?: string,
    options?: SendReplyOptions
  ): Promise<SendReplyResult>
  readLatestReply(
    sessionId: string
  ): Promise<{ ok: boolean; text: string; code?: CliErrorCode; error?: string }>
  switchTerminalByPaneKey(
    paneKey: string
  ): Promise<{ ok: boolean; code?: CliErrorCode; error?: string }>
  dispose?(): void
}

export function isNeedsYouStatus(status: string | null | undefined): boolean {
  if (!status || typeof status !== 'string') return false
  const normalized = status.trim().toLowerCase()
  return normalized === 'needs_you' || normalized === 'needs-you'
}

/**
 * Triage strictly aggregates only the local Orca host to prevent cross-host same-name bot collisions.
 */
export function isLocalBot(bot: RawBot): boolean {
  if (!bot || typeof bot !== 'object') return false
  if (typeof bot.server?.on === 'string' && bot.server.on.trim() !== '') return false
  if (typeof bot.on === 'string' && bot.on.trim() !== '') return false
  if (typeof bot.onClient === 'string' && bot.onClient.trim() !== '') return false
  if (
    typeof bot.hostId === 'string' &&
    bot.hostId.trim() !== '' &&
    bot.hostId.trim().toLowerCase() !== 'local'
  ) {
    return false
  }
  if (
    typeof bot.environment === 'string' &&
    bot.environment.trim() !== '' &&
    bot.environment.trim().toLowerCase() !== 'local'
  ) {
    return false
  }
  return true
}

export function isLocalAgent(agent: RawAgent): boolean {
  if (!agent || typeof agent !== 'object') return false
  if (
    typeof agent.hostId === 'string' &&
    agent.hostId.trim() !== '' &&
    agent.hostId.trim().toLowerCase() !== 'local'
  ) {
    return false
  }
  return true
}

export function makeBotKey(bot: Pick<RawBot, 'id' | 'name'>): string {
  const ident = (bot.id || bot.name || '').trim()
  return `local:${ident}`
}

export function validateSafeId(raw: unknown, maxLen = MAX_ID_LENGTH): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed || trimmed.length > maxLen) return null
  if (CONTROL_CHARS_RE.test(trimmed)) return null
  return trimmed
}

export function validateMessageText(raw: unknown, maxLen = MAX_MESSAGE_LENGTH): string | null {
  if (typeof raw !== 'string') return null
  if (MESSAGE_FORBIDDEN_RE.test(raw)) return null
  const trimmed = raw.trim()
  if (!trimmed || trimmed.length > maxLen) return null
  return trimmed
}

export function isSafeExternalUrl(raw: unknown): boolean {
  if (typeof raw !== 'string' || !raw.trim()) return false
  try {
    const parsed = new URL(raw.trim())
    return parsed.protocol === 'http:' || parsed.protocol === 'https:'
  } catch {
    return false
  }
}

export function sanitizeCliErrorMessage(code: CliErrorCode): string {
  switch (code) {
    case 'CLI_NOT_FOUND':
      return '未找到本机 Orca CLI，请确认 Orca 已安装或设置 ORCA_CLI_PATH'
    case 'OUTCOME_UNKNOWN':
      return '连接中断或响应超时，结果未知；为避免重复发送未自动重试，请前往原对话核对'
    case 'INVALID_INPUT':
      return '参数格式无效，已拒绝执行'
    case 'CHAT_CLOSED':
      return '目标对话已关闭，请点击「原对话」重新打开'
    case 'ITEM_NOT_FOUND':
      return '目标事项已不存在或已关闭'
    case 'ABORTED':
      return '请求已取消'
    case 'REQUEST_FAILED':
    default:
      return '调用本机 Orca CLI 失败，请确认 Orca 正在运行'
  }
}

export function bareSessionId(raw: string | null | undefined): string {
  if (!raw || typeof raw !== 'string') return ''
  return raw
    .trim()
    .replace(/^chat:/i, '')
    .replace(/^orca_session_id:/i, '')
    .trim()
}

export function formatSessionRef(raw: string): string {
  const bare = bareSessionId(raw)
  return bare ? `orca_session_id:${bare}` : raw.trim()
}

export interface ResolveBinaryEnv {
  platform?: NodeJS.Platform
  env?: NodeJS.ProcessEnv
  homeDir?: string
  exists?: (filePath: string) => boolean
}

export function resolveOrcaBinary(opts: ResolveBinaryEnv = {}): string | null {
  const platform = opts.platform ?? process.platform
  const env = opts.env ?? process.env
  const home = opts.homeDir ?? homedir()
  const fileExists = opts.exists ?? existsSync

  const override = env.ORCA_CLI_PATH?.trim()
  if (override) {
    if (CONTROL_CHARS_RE.test(override)) return null
    if (platform === 'win32' && !override.toLowerCase().endsWith('.exe')) return null
    return fileExists(override) ? override : null
  }

  const fixedCandidates: string[] = []
  let pathNames: string[] = []

  if (platform === 'darwin') {
    fixedCandidates.push(
      '/Applications/Orca.app/Contents/Resources/bin/orca',
      join(home, 'Applications', 'Orca.app', 'Contents', 'Resources', 'bin', 'orca'),
      '/opt/homebrew/bin/orca',
      '/usr/local/bin/orca'
    )
    pathNames = ['orca']
  } else if (platform === 'win32') {
    // Strictly .exe only — execFile(shell: false) cannot directly execute .cmd shims
    const localAppData = env.LOCALAPPDATA?.trim()
    const programFiles = env.ProgramFiles?.trim()
    if (localAppData) {
      fixedCandidates.push(join(localAppData, 'Programs', 'Orca', 'resources', 'bin', 'orca.exe'))
    }
    if (programFiles) {
      fixedCandidates.push(join(programFiles, 'Orca', 'resources', 'bin', 'orca.exe'))
    }
    pathNames = ['orca.exe']
  } else {
    // Linux: strictly `orca-ide` only — NEVER `/usr/bin/orca` (GNOME Orca screen reader!)
    fixedCandidates.push(
      '/usr/local/bin/orca-ide',
      '/usr/bin/orca-ide',
      join(home, '.local', 'bin', 'orca-ide')
    )
    pathNames = ['orca-ide']
  }

  for (const candidate of fixedCandidates) {
    if (candidate && fileExists(candidate)) return candidate
  }

  const pathEnv = env.PATH || env.Path || ''
  if (pathEnv) {
    const dirs = pathEnv.split(delimiter).filter(Boolean)
    for (const dir of dirs) {
      for (const name of pathNames) {
        const candidate = join(dir, name)
        if (fileExists(candidate)) return candidate
      }
    }
  }

  return null
}

function cleanChildEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env }
  delete env.ORCA_SESSION_ID
  delete env.ORCA_DISPATCH_ID
  delete env.ORCA_TASK_ID
  delete env.ORCA_PANE_KEY
  return env
}

class Semaphore {
  private active = 0
  private readonly queue: Array<() => void> = []

  constructor(private readonly limit: number) {}

  async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.active >= this.limit) {
      await new Promise<void>((resolve) => {
        this.queue.push(resolve)
      })
    }
    this.active += 1
    try {
      return await fn()
    } finally {
      this.active -= 1
      const next = this.queue.shift()
      if (next) next()
    }
  }
}

const UNKNOWN_OUTCOME_ERROR_CODES = new Set([
  'runtime_unavailable',
  'operation_unknown',
  'runtime_timeout',
  'timeout',
  'connection_closed',
  'transport_error'
])

/**
 * Strictly classify CLI errors by structured `error.code` (never fuzzy prose matching).
 */
export function classifyStructuredCliError(rawCode?: string): {
  code: CliErrorCode
  outcomeUnknown: boolean
} {
  const normalized = (rawCode ?? '').trim().toLowerCase()
  if (UNKNOWN_OUTCOME_ERROR_CODES.has(normalized)) {
    return { code: 'OUTCOME_UNKNOWN', outcomeUnknown: true }
  }
  if (normalized === 'chat_closed') {
    return { code: 'CHAT_CLOSED', outcomeUnknown: false }
  }
  if (normalized === 'not_found' || normalized === 'item_not_found') {
    return { code: 'ITEM_NOT_FOUND', outcomeUnknown: false }
  }
  if (normalized === 'invalid_argument' || normalized === 'invalid_params') {
    return { code: 'INVALID_INPUT', outcomeUnknown: false }
  }
  return { code: 'REQUEST_FAILED', outcomeUnknown: false }
}

export function createOrcaCliClient(
  orcaBinary: string | null = resolveOrcaBinary(),
  options: { maxConcurrency?: number } = {}
): OrcaCliClient {
  const semaphore = new Semaphore(Math.max(1, options.maxConcurrency ?? MAX_CLI_CONCURRENCY))
  const activeChildren = new Set<ChildProcess>()
  let disposed = false

  async function runJson<T>(
    args: string[],
    timeoutMs = 12000,
    runOpts?: { beforeSpawn?: () => string | null }
  ): Promise<CliResult<T>> {
    if (disposed) {
      return { ok: false, code: 'ABORTED', error: sanitizeCliErrorMessage('ABORTED') }
    }
    if (!orcaBinary) {
      return { ok: false, code: 'CLI_NOT_FOUND', error: sanitizeCliErrorMessage('CLI_NOT_FOUND') }
    }

    return semaphore.run(
      () =>
        new Promise<CliResult<T>>((resolve) => {
          if (disposed) {
            resolve({ ok: false, code: 'ABORTED', error: sanitizeCliErrorMessage('ABORTED') })
            return
          }

          if (runOpts?.beforeSpawn) {
            let rejectReason: string | null = null
            try {
              rejectReason = runOpts.beforeSpawn()
            } catch {
              rejectReason = '发送前状态复核异常，已中止发送'
            }
            if (rejectReason) {
              resolve({
                ok: false,
                code: 'PRECHECK_REJECTED',
                error: rejectReason
              })
              return
            }
          }

          let settled = false
          const finish = (res: CliResult<T>) => {
            if (settled) return
            settled = true
            resolve(res)
          }

          let child: ChildProcess
          try {
            child = execFile(
              orcaBinary,
              args,
              {
                shell: false,
                windowsHide: true,
                timeout: timeoutMs,
                maxBuffer: 12 * 1024 * 1024,
                env: cleanChildEnv()
              },
              (err, stdout) => {
                activeChildren.delete(child)
                if (disposed) {
                  finish({ ok: false, code: 'ABORTED', error: sanitizeCliErrorMessage('ABORTED') })
                  return
                }

                const raw = (stdout || '').trim()
                if (raw) {
                  try {
                    const parsed = JSON.parse(raw) as {
                      ok?: boolean
                      result?: T
                      error?: { code?: string; message?: string } | string
                    }
                    if (parsed.ok) {
                      finish({ ok: true, result: parsed.result })
                      return
                    }
                    const rawCode =
                      typeof parsed.error === 'object' && parsed.error
                        ? parsed.error.code
                        : undefined
                    const classified = classifyStructuredCliError(rawCode)
                    finish({
                      ok: false,
                      code: classified.code,
                      rawCode,
                      outcomeUnknown: classified.outcomeUnknown,
                      error: sanitizeCliErrorMessage(classified.code)
                    })
                    return
                  } catch {
                    // Non-JSON output on error -> treat as transport disruption / outcome unknown
                    finish({
                      ok: false,
                      code: 'OUTCOME_UNKNOWN',
                      outcomeUnknown: true,
                      error: sanitizeCliErrorMessage('OUTCOME_UNKNOWN')
                    })
                    return
                  }
                }

                const nodeErr = err as (NodeJS.ErrnoException & {
                  killed?: boolean
                  signal?: string
                }) | null
                if (nodeErr?.code === 'ENOENT') {
                  finish({
                    ok: false,
                    code: 'CLI_NOT_FOUND',
                    error: sanitizeCliErrorMessage('CLI_NOT_FOUND')
                  })
                  return
                }
                // Timeout, killed signal, or empty transport disconnect -> outcome unknown
                if (
                  nodeErr?.killed ||
                  nodeErr?.code === 'ETIMEDOUT' ||
                  nodeErr?.signal === 'SIGTERM' ||
                  nodeErr?.signal === 'SIGKILL' ||
                  Boolean(nodeErr)
                ) {
                  finish({
                    ok: false,
                    code: 'OUTCOME_UNKNOWN',
                    outcomeUnknown: true,
                    error: sanitizeCliErrorMessage('OUTCOME_UNKNOWN')
                  })
                  return
                }
                finish({
                  ok: false,
                  code: 'REQUEST_FAILED',
                  error: sanitizeCliErrorMessage('REQUEST_FAILED')
                })
              }
            )
            activeChildren.add(child)
          } catch {
            finish({
              ok: false,
              code: 'CLI_NOT_FOUND',
              error: sanitizeCliErrorMessage('CLI_NOT_FOUND')
            })
          }
        })
    )
  }

  return {
    async listBots() {
      const res = await runJson<{ bots?: RawBot[]; unreachable?: unknown[] }>(
        ['bot', 'list', '--json'],
        10000
      )
      if (!res.ok) {
        return { ok: false, data: [], degraded: true, code: res.code, error: res.error }
      }
      const allBots = Array.isArray(res.result?.bots) ? res.result.bots : []
      const localBots = allBots.filter(isLocalBot)
      const hasUnreachable =
        Array.isArray(res.result?.unreachable) && res.result.unreachable.length > 0
      return {
        ok: true,
        data: localBots,
        ...(hasUnreachable
          ? { degraded: true, error: '部分 Bot 节点不可达，当前数据可能不完整' }
          : {})
      }
    },

    async listBotItems(botName: string) {
      const safeBot = validateSafeId(botName)
      if (!safeBot) {
        return {
          ok: false,
          data: [],
          degraded: true,
          code: 'INVALID_INPUT',
          error: sanitizeCliErrorMessage('INVALID_INPUT')
        }
      }

      const collected: RawBotItem[] = []
      const seenUids = new Set<string>()
      const seenCursors = new Set<string>()
      let cursor: string | null = null
      let degraded = false
      let degradedReason: string | undefined

      for (let page = 0; page < MAX_ITEM_PAGES; page += 1) {
        const args = [
          'bot',
          'item',
          'list',
          `--bot=${safeBot}`,
          '--status=needs_you',
          `--limit=${ITEM_PAGE_LIMIT}`,
          '--json'
        ]
        if (cursor) {
          args.push(`--cursor=${cursor}`)
        }
        const res = await runJson<{ items?: RawBotItem[]; nextCursor?: string | null }>(args, 10000)
        if (!res.ok) {
          if (page === 0) {
            return { ok: false, data: [], degraded: true, code: res.code, error: res.error }
          }
          return {
            ok: false,
            partial: true,
            degraded: true,
            data: collected,
            code: res.code,
            error: res.error
          }
        }

        const pageItems = Array.isArray(res.result?.items) ? res.result.items : []
        for (const item of pageItems) {
          if (item?.uid && !seenUids.has(item.uid)) {
            seenUids.add(item.uid)
            collected.push(item)
          }
        }

        const rawNext = res.result?.nextCursor
        if (!rawNext) {
          break
        }
        const nextCursor = validateSafeId(rawNext, MAX_CURSOR_LENGTH)
        if (!nextCursor) {
          degraded = true
          degradedReason = '审批列表分页游标异常'
          break
        }
        if (seenCursors.has(nextCursor)) {
          degraded = true
          degradedReason = '审批列表分页出现重复游标'
          break
        }
        if (page === MAX_ITEM_PAGES - 1) {
          // Hit 5-page cap while server still has more pages -> degraded/incomplete
          degraded = true
          degradedReason = '待审批条目超过单次拉取上限，列表可能不完整'
          break
        }
        seenCursors.add(nextCursor)
        cursor = nextCursor
      }

      return {
        ok: true,
        data: collected,
        ...(degraded ? { degraded: true, error: degradedReason } : {})
      }
    },

    async showBotItem(itemUid: string) {
      const safeUid = validateSafeId(itemUid)
      if (!safeUid) {
        return {
          ok: false,
          code: 'INVALID_INPUT',
          error: sanitizeCliErrorMessage('INVALID_INPUT')
        }
      }
      const res = await runJson<{ item?: RawBotItem }>(
        ['bot', 'item', 'show', `--id=${safeUid}`, '--json'],
        10000
      )
      if (!res.ok) {
        return { ok: false, code: res.code, error: res.error }
      }
      if (!res.result?.item) {
        return {
          ok: false,
          code: 'ITEM_NOT_FOUND',
          error: sanitizeCliErrorMessage('ITEM_NOT_FOUND')
        }
      }
      return { ok: true, item: res.result.item }
    },

    async listBotChats(botName: string) {
      const safeBot = validateSafeId(botName)
      if (!safeBot) {
        return {
          ok: false,
          data: [],
          degraded: true,
          code: 'INVALID_INPUT',
          error: sanitizeCliErrorMessage('INVALID_INPUT')
        }
      }
      const res = await runJson<{ chats?: RawBotChat[] }>(
        ['bot', 'chats', `--bot=${safeBot}`, '--json'],
        10000
      )
      if (!res.ok) {
        return { ok: false, data: [], degraded: true, code: res.code, error: res.error }
      }
      return {
        ok: true,
        data: Array.isArray(res.result?.chats) ? res.result.chats : []
      }
    },

    async listAgents() {
      const res = await runJson<{ agents?: RawAgent[]; truncated?: boolean }>(
        ['agent', 'list', '--json'],
        12000
      )
      if (!res.ok) {
        return { ok: false, data: [], degraded: true, code: res.code, error: res.error }
      }
      const allAgents = Array.isArray(res.result?.agents) ? res.result.agents : []
      const localAgents = allAgents.filter(isLocalAgent)
      const truncated = Boolean(res.result?.truncated)
      return {
        ok: true,
        data: localAgents,
        ...(truncated
          ? { truncated: true, degraded: true, error: '会话列表已被截断，当前视图可能不完整' }
          : {})
      }
    },

    async openBotChat(botName: string, sessionId: string, focus: boolean) {
      const safeBot = validateSafeId(botName)
      const bare = validateSafeId(bareSessionId(sessionId))
      if (!safeBot || !bare) {
        return {
          ok: false,
          code: 'INVALID_INPUT',
          error: sanitizeCliErrorMessage('INVALID_INPUT')
        }
      }
      const args = ['bot', 'chats', 'open', `--chat=${bare}`, `--bot=${safeBot}`, '--json']
      if (focus) args.push('--focus')
      const res = await runJson<{ focused?: boolean }>(args, 10000)
      if (!res.ok) return { ok: false, code: res.code, error: res.error }
      return { ok: true }
    },

    async sendChatReply(
      sessionId: string,
      text: string,
      botName?: string,
      sendOpts?: SendReplyOptions
    ) {
      const safeSid = validateSafeId(bareSessionId(sessionId))
      const safeBody = validateMessageText(text)
      if (!safeSid || !safeBody) {
        return {
          ok: false,
          status: 'failed',
          code: 'INVALID_INPUT',
          error: sanitizeCliErrorMessage('INVALID_INPUT')
        }
      }
      if (botName !== undefined && !validateSafeId(botName)) {
        return {
          ok: false,
          status: 'failed',
          code: 'INVALID_INPUT',
          error: sanitizeCliErrorMessage('INVALID_INPUT')
        }
      }

      const ref = formatSessionRef(safeSid)
      // Dispatch ONCE — never auto-retry on any error or fuzzy message match to prevent double-send.
      // Execute `beforeSpawn` right after acquiring the concurrency semaphore slot and before execFile.
      const res = await runJson(
        ['agent', 'send', '--json', `--id=${ref}`, `--text=${safeBody}`],
        20000,
        { beforeSpawn: sendOpts?.beforeSpawn }
      )

      if (!res.ok) {
        if (res.code === 'PRECHECK_REJECTED') {
          return {
            ok: false,
            status: 'failed',
            code: 'PRECHECK_REJECTED',
            error: res.error || '发送前状态复核未通过，已中止发送'
          }
        }
        if (res.outcomeUnknown || res.code === 'OUTCOME_UNKNOWN') {
          return {
            ok: false,
            status: 'outcome_unknown',
            code: 'OUTCOME_UNKNOWN',
            error: sanitizeCliErrorMessage('OUTCOME_UNKNOWN')
          }
        }
        return {
          ok: false,
          status: 'failed',
          code: res.code ?? 'REQUEST_FAILED',
          error: res.error || sanitizeCliErrorMessage('REQUEST_FAILED')
        }
      }
      return { ok: true, status: 'accepted' }
    },

    async readLatestReply(sessionId: string) {
      const safeSid = validateSafeId(bareSessionId(sessionId))
      if (!safeSid) {
        return {
          ok: false,
          text: '',
          code: 'INVALID_INPUT',
          error: sanitizeCliErrorMessage('INVALID_INPUT')
        }
      }
      const ref = formatSessionRef(safeSid)
      const res = await runJson<{ entries?: { kind?: string; role?: string; text?: string }[] }>(
        ['agent', 'read', '--json', `--id=${ref}`, '--limit=80'],
        12000
      )
      if (!res.ok) return { ok: false, text: '', code: res.code, error: res.error }
      const entries = Array.isArray(res.result?.entries) ? res.result.entries : []
      for (let i = entries.length - 1; i >= 0; i -= 1) {
        const entry = entries[i]
        if (entry?.kind === 'message' && entry?.role === 'assistant' && entry.text?.trim()) {
          return { ok: true, text: cleanFullReplyText(entry.text) }
        }
      }
      return { ok: true, text: '暂未读到助手正文回复。' }
    },

    async switchTerminalByPaneKey(paneKey: string) {
      const safePaneKey = validateSafeId(paneKey)
      if (!safePaneKey) {
        return {
          ok: false,
          code: 'INVALID_INPUT',
          error: sanitizeCliErrorMessage('INVALID_INPUT')
        }
      }
      const list = await runJson<{ terminals?: RawTerminal[] }>(['terminal', 'list', '--json'], 8000)
      if (!list.ok) return { ok: false, code: list.code, error: list.error }
      const hit = (list.result?.terminals ?? []).find(
        (t) => t.tabId && t.leafId && `${t.tabId}:${t.leafId}` === safePaneKey && t.handle
      )
      const safeHandle = validateSafeId(hit?.handle)
      if (!safeHandle) {
        return { ok: false, code: 'ITEM_NOT_FOUND', error: '未能定位原终端' }
      }
      const sw = await runJson(['terminal', 'switch', `--terminal=${safeHandle}`, '--json'], 8000)
      return sw.ok ? { ok: true } : { ok: false, code: sw.code, error: sw.error }
    },

    dispose() {
      disposed = true
      for (const child of activeChildren) {
        try {
          child.kill('SIGTERM')
        } catch {
          // Ignore already-exited child
        }
      }
      activeChildren.clear()
    }
  }
}

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>
): Promise<R[]> {
  const results: R[] = new Array(items.length)
  let nextIdx = 0
  async function worker() {
    while (nextIdx < items.length) {
      const idx = nextIdx
      nextIdx += 1
      results[idx] = await fn(items[idx])
    }
  }
  const workers = Array.from({ length: Math.min(limit, items.length) }, () => worker())
  await Promise.all(workers)
  return results
}

export function parseDecisions(item: RawBotItem): DecisionGroup[] {
  const raw = item.question?.decisions
  if (!Array.isArray(raw) || raw.length === 0) return []
  const groups: DecisionGroup[] = []
  for (const d of raw) {
    if (!d?.question) continue
    const options = Array.isArray(d.replies)
      ? d.replies
          .filter((r) => r && typeof r.label === 'string' && r.label.trim())
          .map((r) => ({
            label: r.label.trim(),
            detail: typeof r.detail === 'string' && r.detail.trim() ? r.detail.trim() : undefined,
            recommended: Boolean(r.recommended)
          }))
      : []
    groups.push({
      question: d.question.trim(),
      multi: Boolean(d.multi),
      options
    })
  }
  return groups
}

export function isComplexDecisionSet(decisions: DecisionGroup[]): boolean {
  if (decisions.length > 1) return true
  return decisions.some((d) => Boolean(d.multi))
}

export function buildBotItemVersionKey(item: RawBotItem): string {
  const ver = typeof item.version === 'number' && Number.isSafeInteger(item.version) ? item.version : 0
  const qEv = item.question?.eventId?.trim() || ''
  const lastEv = item.lastEventId?.trim() || ''
  return `v${ver}:${qEv}:${lastEv}`
}

export function parseLinks(item: RawBotItem): ExternalLink[] {
  if (!Array.isArray(item.links)) return []
  const links: ExternalLink[] = []
  for (const l of item.links) {
    if (!l?.kind) continue
    if (l.kind === 'pr') {
      const prNum =
        typeof l.pr?.number === 'number' && Number.isSafeInteger(l.pr.number)
          ? l.pr.number
          : typeof l.number === 'number' && Number.isSafeInteger(l.number)
            ? l.number
            : null
      const rawUrl = l.pr?.url || l.url || ''
      const safeUrl = isSafeExternalUrl(rawUrl) ? rawUrl.trim() : undefined
      const title = l.pr?.title || l.title || l.ref || 'PR'
      const label = prNum ? `PR #${prNum}` : title
      const state = l.pr?.state ?? l.state ?? null
      links.push({ kind: 'pr', label, url: safeUrl, state })
    } else if (l.kind === 'url' && (l.url || l.ref)) {
      const rawUrl = (l.url || l.ref || '').trim()
      if (!isSafeExternalUrl(rawUrl)) continue
      let label = l.title?.trim() || ''
      if (!label) {
        try {
          label = new URL(rawUrl).hostname.replace(/^www\./, '')
        } catch {
          label = rawUrl.slice(0, 32)
        }
      }
      links.push({ kind: 'url', label, url: rawUrl })
    }
  }
  return links
}

export interface SnapshotInput {
  bots: RawBot[]
  botItemsByBot: Map<string, RawBotItem[]>
  botChatsByBot: Map<string, RawBotChat[]>
  agents: RawAgent[]
  workspaces: RawWorkspace[]
  focusedWorkspaceId?: string | null
  focusedWorkspaceName?: string | null
  state: TriagePersistedState
  defaultScope: 'all' | 'focused'
  seedRecentHours: number
  now: number
  degraded?: boolean
}

export interface SnapshotBuildResult {
  snapshot: TriageSnapshot
  nextState: TriagePersistedState
  stateChanged: boolean
}

export function buildTriageSnapshot(input: SnapshotInput): SnapshotBuildResult {
  const {
    bots,
    botItemsByBot,
    botChatsByBot,
    agents,
    workspaces,
    focusedWorkspaceId,
    focusedWorkspaceName,
    defaultScope,
    seedRecentHours,
    now,
    degraded = false
  } = input

  // Enforce local-only scope defensively even when called directly in unit tests
  const localBots = bots.filter(isLocalBot)
  const localAgents = agents.filter(isLocalAgent)

  let nextState = input.state
  let stateChanged = false
  const isFirstSeed = nextState.seededAt === null && !degraded
  const seedCutoffMs = seedRecentHours > 0 ? now - seedRecentHours * 3600 * 1000 : now

  interface ResolvedBotMeta {
    bot: RawBot
    botKey: string
    wsKey: string
  }

  const botByKey = new Map<string, ResolvedBotMeta>()
  const botByName = new Map<string, ResolvedBotMeta>()

  for (const b of localBots) {
    const name = b.name.trim()
    const botKey = makeBotKey(b)
    const meta: ResolvedBotMeta = {
      bot: b,
      botKey,
      wsKey: `bot:${botKey}`
    }
    botByKey.set(botKey, meta)
    botByName.set(name, meta)
  }

  const resolveBotMetaForMapKey = (mapKey: string): ResolvedBotMeta | null => {
    const direct = botByKey.get(mapKey)
    if (direct) return direct
    const byName = botByName.get(mapKey)
    if (byName) return byName
    return null
  }

  const botChatBySession = new Map<string, { meta: ResolvedBotMeta; chat: RawBotChat }>()
  for (const [mapKey, chats] of botChatsByBot.entries()) {
    const meta = resolveBotMetaForMapKey(mapKey)
    if (!meta) continue
    for (const chat of chats) {
      const bare = bareSessionId(chat.id)
      if (bare) {
        botChatBySession.set(bare, { meta, chat })
      }
    }
  }

  const workspaceById = new Map<string, RawWorkspace>()
  for (const ws of workspaces) {
    workspaceById.set(ws.id, ws)
  }

  const approvals: ApprovalItem[] = []
  const reviews: ReviewItem[] = []
  const running: RunningItem[] = []

  const activeApprovalSessions = new Set<string>()
  const wsMeta = new Map<
    string,
    { label: string; kind: 'bot' | 'workspace'; pending: number; running: number }
  >()

  const touchWs = (
    key: string,
    label: string,
    kind: 'bot' | 'workspace',
    delta: { pending?: number; running?: number }
  ) => {
    const existing = wsMeta.get(key) ?? { label, kind, pending: 0, running: 0 }
    existing.pending += delta.pending ?? 0
    existing.running += delta.running ?? 0
    wsMeta.set(key, existing)
  }

  // 1. Collect Local Bot `needs_you` items
  for (const [mapKey, items] of botItemsByBot.entries()) {
    const meta = resolveBotMetaForMapKey(mapKey)
    if (!meta) continue
    const botName = meta.bot.name.trim()
    const wsKey = meta.wsKey

    for (const item of items) {
      if (!isNeedsYouStatus(item.status)) continue
      if (typeof item.snoozedUntil === 'number' && item.snoozedUntil > now) continue

      const id = `bot-item:${item.uid}`
      const versionKey = buildBotItemVersionKey(item)
      const chatId = bareSessionId(item.chat?.id)

      if (isApprovalAnswered(nextState, id, versionKey, now)) {
        const answeredRec = nextState.answered[id]
        if (answeredRec) {
          running.push({
            id: `answering:${item.uid}`,
            sessionId: chatId || undefined,
            kind: 'bot_item',
            title: item.title,
            sourceName: botName,
            sourceKind: 'bot',
            botId: meta.bot.id,
            botName,
            workspaceKey: wsKey,
            agent: formatAgentLabel(meta.bot.agent),
            statusText: `已提交决策，等待 ${botName} 处理`,
            startedAt: answeredRec.at
          })
          touchWs(wsKey, botName, 'bot', { running: 1 })
        }
        continue
      }

      if (isApprovalSnoozed(nextState, id, versionKey, now)) {
        continue
      }

      const rawContext = item.question?.gist || item.question?.text || item.description || ''
      const context = cleanSummaryText(rawContext, 220)
      const rawFull = (item.question?.text || item.description || rawContext).trim()
      const hasFullContext = rawFull.length > context.length + 20 || rawFull.includes('\n')
      const decisions = parseDecisions(item)
      const requiresManualReview = isComplexDecisionSet(decisions)
      const links = parseLinks(item)
      const chatTitle = item.chat?.title?.trim() || undefined
      const waitingSince = item.lastActivityAt || item.updatedAt || item.createdAt || now

      if (chatId) activeApprovalSessions.add(chatId)

      approvals.push({
        id,
        kind: 'bot_item',
        title: item.title.trim() || chatTitle || `${botName} #${item.number}`,
        chatTitle: chatTitle && chatTitle !== item.title.trim() ? chatTitle : undefined,
        sourceName: botName,
        sourceKind: 'bot',
        botId: meta.bot.id,
        botName,
        workspaceKey: wsKey,
        agent: formatAgentLabel(meta.bot.agent),
        itemNumber: item.number,
        itemUid: item.uid,
        itemVersion:
          typeof item.version === 'number' && Number.isSafeInteger(item.version)
            ? item.version
            : undefined,
        eventId: item.question?.eventId || item.lastEventId,
        lastEventId: item.lastEventId,
        versionKey,
        sessionId: chatId || undefined,
        context,
        hasFullContext,
        decisions,
        requiresManualReview,
        canQuickReply: Boolean(chatId) && !requiresManualReview,
        links,
        waitingSince,
        seen: isReviewSeen(nextState, id, versionKey)
      })
      touchWs(wsKey, botName, 'bot', { pending: 1 })
    }
  }

  // 2. Collect Live Local Agents across Bots & Workspaces
  const seededArchiveAdditions: Record<string, TriagePersistedState['archived'][string]> = {}

  for (const agent of localAgents) {
    const sid = bareSessionId(agent.orcaSessionId)
    if (!sid) continue

    const botChatInfo = botChatBySession.get(sid)
    const rawWsName = (agent.workspace ?? '').trim()
    const matchedMeta = botChatInfo?.meta || botByName.get(rawWsName)
    const isBot = Boolean(matchedMeta)

    const wsObj = agent.worktreeId ? workspaceById.get(agent.worktreeId) : undefined
    const sourceName = matchedMeta?.bot.name.trim() || rawWsName || wsObj?.name || 'Workspace'
    const wsKey = matchedMeta ? matchedMeta.wsKey : `ws:${agent.worktreeId || sourceName}`
    const agentLabel = formatAgentLabel(agent.agent)
    const kind: 'chat' | 'terminal' = agent.kind === 'terminal' ? 'terminal' : 'chat'
    const hasValidUpdatedAt =
      typeof agent.updatedAt === 'number' && Number.isFinite(agent.updatedAt) && agent.updatedAt > 0
    const updatedAt = hasValidUpdatedAt ? (agent.updatedAt as number) : now

    const rawReply = agent.lastAssistantMessage || botChatInfo?.chat.lastSaid || ''
    const realTitle = resolveConversationTitle({
      botChatTitle: botChatInfo?.chat.title,
      agentTitle: agent.title,
      sourceName,
      isHomeChat: botChatInfo?.chat.home,
      lastAssistantMessage: rawReply,
      lastAsked: botChatInfo?.chat.lastAsked
    })

    const stateStr = (agent.state || agent.mainAgentState || 'done').toLowerCase()

    // 2a. Blocked / Waiting workspace agents -> Needs you
    if (stateStr === 'blocked' || stateStr === 'waiting') {
      if (activeApprovalSessions.has(sid)) continue
      const id = `agent-blocked:${sid}`
      const versionKey = hasValidUpdatedAt
        ? `${stateStr}:${Math.floor(updatedAt)}`
        : `${stateStr}:unknown`
      if (isApprovalAnswered(nextState, id, versionKey, now)) continue
      if (isApprovalSnoozed(nextState, id, versionKey, now)) continue

      const context =
        cleanSummaryText(rawReply, 220) ||
        (stateStr === 'blocked'
          ? '智能体处于阻塞状态，等待你的确认或授权。'
          : '智能体正在等待你的输入。')
      const hasFullContext = rawReply.trim().length > context.length + 20

      activeApprovalSessions.add(sid)
      approvals.push({
        id,
        kind: 'agent_blocked',
        title: realTitle,
        sourceName,
        sourceKind: isBot ? 'bot' : 'workspace',
        botId: matchedMeta?.bot.id,
        botName: matchedMeta?.bot.name.trim(),
        workspaceId: agent.worktreeId ?? undefined,
        workspaceKey: wsKey,
        agent: agentLabel,
        versionKey,
        sessionId: sid,
        terminalId: agent.terminalId ?? undefined,
        paneKey: agent.paneKey ?? undefined,
        context,
        hasFullContext,
        decisions: [],
        requiresManualReview: kind === 'terminal' || !hasValidUpdatedAt,
        canQuickReply: kind === 'chat' && hasValidUpdatedAt,
        links: [],
        waitingSince: hasValidUpdatedAt ? updatedAt : 0,
        seen: isReviewSeen(nextState, id, versionKey)
      })
      touchWs(wsKey, sourceName, isBot ? 'bot' : 'workspace', { pending: 1 })
      continue
    }

    // 2b. Working agents -> Running
    if (stateStr === 'working') {
      running.push({
        id: `session:${sid}`,
        sessionId: sid,
        kind,
        title: realTitle,
        sourceName,
        sourceKind: isBot ? 'bot' : 'workspace',
        botId: matchedMeta?.bot.id,
        botName: matchedMeta?.bot.name.trim(),
        workspaceId: agent.worktreeId ?? undefined,
        workspaceKey: wsKey,
        agent: agentLabel,
        terminalId: agent.terminalId ?? undefined,
        paneKey: agent.paneKey ?? undefined,
        statusText: cleanSummaryText(rawReply, 90) || '正在处理中…',
        startedAt: updatedAt
      })
      touchWs(wsKey, sourceName, isBot ? 'bot' : 'workspace', { running: 1 })
      continue
    }

    // 2c. Done agents -> To Review
    if (activeApprovalSessions.has(sid)) continue
    const summary = cleanSummaryText(rawReply, 220)
    if (!summary) continue

    const id = `session:${sid}`
    const signature = makeReplySignature(updatedAt, rawReply)

    if (isReviewOptimisticallyRunning(nextState, id, signature, updatedAt, now)) {
      const rep = nextState.replied[id]
      running.push({
        id: `replying:${sid}`,
        sessionId: sid,
        kind,
        title: realTitle,
        sourceName,
        sourceKind: isBot ? 'bot' : 'workspace',
        botId: matchedMeta?.bot.id,
        botName: matchedMeta?.bot.name.trim(),
        workspaceId: agent.worktreeId ?? undefined,
        workspaceKey: wsKey,
        agent: agentLabel,
        terminalId: agent.terminalId ?? undefined,
        paneKey: agent.paneKey ?? undefined,
        statusText: rep?.text ? `已回复「${rep.text.slice(0, 32)}」` : '等待新回复…',
        startedAt: rep?.at ?? now
      })
      touchWs(wsKey, sourceName, isBot ? 'bot' : 'workspace', { running: 1 })
      continue
    }

    if (isFirstSeed && updatedAt < seedCutoffMs) {
      seededArchiveAdditions[id] = {
        at: updatedAt,
        signature,
        title: realTitle,
        sourceName,
        botId: matchedMeta?.bot.id,
        botName: matchedMeta?.bot.name.trim(),
        workspaceId: agent.worktreeId ?? undefined,
        workspaceKey: wsKey,
        agent: agentLabel,
        sessionId: sid,
        preview: summary
      }
      continue
    }

    if (isReviewArchived(nextState, id, signature, updatedAt)) {
      continue
    }

    reviews.push({
      id,
      sessionId: sid,
      kind,
      title: realTitle,
      sourceName,
      sourceKind: isBot ? 'bot' : 'workspace',
      botId: matchedMeta?.bot.id,
      botName: matchedMeta?.bot.name.trim(),
      workspaceId: agent.worktreeId ?? undefined,
      workspaceKey: wsKey,
      agent: agentLabel,
      terminalId: agent.terminalId ?? undefined,
      paneKey: agent.paneKey ?? undefined,
      summary,
      signature,
      updatedAt,
      seen: isReviewSeen(nextState, id, signature),
      canReply: kind === 'chat'
    })
    touchWs(wsKey, sourceName, isBot ? 'bot' : 'workspace', { pending: 1 })
  }

  if (isFirstSeed) {
    nextState = {
      ...nextState,
      seededAt: now,
      seedCutoffAt: seedCutoffMs,
      archived: {
        ...nextState.archived,
        ...seededArchiveAdditions
      }
    }
    stateChanged = true
  }

  approvals.sort((a, b) => b.waitingSince - a.waitingSince)
  reviews.sort((a, b) => {
    if (a.seen !== b.seen) return a.seen ? 1 : -1
    return b.updatedAt - a.updatedAt
  })
  running.sort((a, b) => b.startedAt - a.startedAt)

  const archived = buildArchivedList(nextState, now)

  const workspaceOptions: WorkspaceOption[] = Array.from(wsMeta.entries())
    .map(([key, meta]) => ({
      key,
      label: meta.label,
      kind: meta.kind,
      pendingCount: meta.pending,
      runningCount: meta.running
    }))
    .sort((a, b) => {
      if (b.pendingCount !== a.pendingCount) return b.pendingCount - a.pendingCount
      if (b.runningCount !== a.runningCount) return b.runningCount - a.runningCount
      return a.label.localeCompare(b.label, 'zh-CN')
    })

  let focusedWorkspaceKey: string | null = null
  const focusedName = focusedWorkspaceName?.trim()
  if (focusedName && botByName.has(focusedName)) {
    focusedWorkspaceKey = botByName.get(focusedName)!.wsKey
  } else if (focusedWorkspaceId) {
    focusedWorkspaceKey = `ws:${focusedWorkspaceId}`
  }

  const unreadReviews = reviews.filter((r) => !r.seen).length

  const snapshot: TriageSnapshot = {
    generatedAt: now,
    focusedWorkspaceKey,
    defaultScope,
    counts: {
      approvals: approvals.length,
      reviews: reviews.length,
      unreadReviews,
      running: running.length,
      archived: archived.length
    },
    workspaces: workspaceOptions,
    approvals,
    reviews,
    running,
    archived,
    ...(degraded ? { stale: true } : {})
  }

  return { snapshot, nextState, stateChanged }
}

export interface LiveDataResult {
  bots: RawBot[]
  botItemsByBot: Map<string, RawBotItem[]>
  botChatsByBot: Map<string, RawBotChat[]>
  agents: RawAgent[]
  failedBotKeys: string[]
  botsOk: boolean
  agentsOk: boolean
  allFailed: boolean
  degraded: boolean
  warning?: string
}

/**
 * Fetch live data from local Orca CLI with exhaustive degraded/incomplete condition tracking.
 */
export async function fetchLiveData(
  cli: OrcaCliClient,
  previous?: {
    bots?: RawBot[]
    botItemsByBot?: Map<string, RawBotItem[]>
    botChatsByBot?: Map<string, RawBotChat[]>
    agents?: RawAgent[]
  }
): Promise<LiveDataResult> {
  const [botsRes, agentsRes] = await Promise.all([cli.listBots(), cli.listAgents()])

  if (!botsRes.ok && !agentsRes.ok) {
    const primaryErr = botsRes.error || agentsRes.error || sanitizeCliErrorMessage('REQUEST_FAILED')
    return {
      bots: previous?.bots ?? [],
      botItemsByBot: previous?.botItemsByBot ?? new Map(),
      botChatsByBot: previous?.botChatsByBot ?? new Map(),
      agents: previous?.agents ?? [],
      failedBotKeys: [],
      botsOk: false,
      agentsOk: false,
      allFailed: true,
      degraded: true,
      warning: `${primaryErr}（当前展示上次缓存，已暂停直接审批与发送）`
    }
  }

  const bots = (botsRes.ok ? botsRes.data : (previous?.bots ?? [])).filter(isLocalBot)
  const agents = (agentsRes.ok ? agentsRes.data : (previous?.agents ?? [])).filter(isLocalAgent)

  const botItemsByBot = new Map<string, RawBotItem[]>()
  const botChatsByBot = new Map<string, RawBotChat[]>()
  const failedBotKeys: string[] = []
  let anyIncomplete = Boolean(botsRes.degraded || agentsRes.degraded)
  let firstWarning =
    (!botsRes.ok ? botsRes.error : undefined) ||
    (!agentsRes.ok ? agentsRes.error : undefined) ||
    (botsRes.degraded ? botsRes.error : undefined) ||
    (agentsRes.degraded ? agentsRes.error : undefined)

  await mapWithConcurrency(bots, 4, async (bot) => {
    const botKey = makeBotKey(bot)
    const [itemsRes, chatsRes] = await Promise.all([
      cli.listBotItems(bot.name),
      cli.listBotChats(bot.name)
    ])

    if (itemsRes.ok) {
      botItemsByBot.set(botKey, itemsRes.data)
      if (itemsRes.degraded) {
        anyIncomplete = true
        if (!firstWarning) firstWarning = itemsRes.error
      }
    } else {
      failedBotKeys.push(botKey)
      anyIncomplete = true
      if (!firstWarning) firstWarning = itemsRes.error
      const fallbackItems =
        itemsRes.partial && itemsRes.data.length > 0
          ? itemsRes.data
          : (previous?.botItemsByBot?.get(botKey) ?? [])
      botItemsByBot.set(botKey, fallbackItems)
    }

    if (chatsRes.ok) {
      botChatsByBot.set(botKey, chatsRes.data)
      if (chatsRes.degraded) {
        anyIncomplete = true
        if (!firstWarning) firstWarning = chatsRes.error
      }
    } else {
      failedBotKeys.push(`chats:${botKey}`)
      anyIncomplete = true
      if (!firstWarning) firstWarning = chatsRes.error
      botChatsByBot.set(botKey, previous?.botChatsByBot?.get(botKey) ?? [])
    }
  })

  const degraded = !botsRes.ok || !agentsRes.ok || anyIncomplete || failedBotKeys.length > 0
  const warning = degraded
    ? `${firstWarning || '部分数据源采集降级'}（已保留缓存数据并暂停直接审批与发送）`
    : undefined

  return {
    bots,
    botItemsByBot,
    botChatsByBot,
    agents,
    failedBotKeys,
    botsOk: botsRes.ok,
    agentsOk: agentsRes.ok,
    allFailed: false,
    degraded,
    warning
  }
}
