import { execFile, type ChildProcess } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, join } from 'node:path'
import type {
  ApprovalItem,
  DecisionGroup,
  ExternalLink,
  QuestionSelection,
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
  agent?: string | null
  startedAt?: number | null
  settledAt?: number | null
  number?: number | null
  pr?: RawBotItemPrLink | null
}

export interface RawBotWorkItem {
  id?: string
  title?: string | null
  agent?: string | null
  state?: string | null
  dispatchId?: string | null
  workspace?: string | null
  server?: string | null
  startedAt?: number | null
  source?: {
    source?: string | null
    title?: string | null
    chatId?: string | null
  } | null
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

export interface AtomicApprovalSendResult extends SendReplyResult {
  rejectedByVerifier?: boolean
  rejectCode?: string
  rejectMessage?: string
}

export interface VerifyAndSendBotItemParams {
  itemUid: string
  sessionId: string
  botName?: string
  verifyLiveItem: (
    liveRes: ShowBotItemResult
  ) => { ok: true; payloadText: string } | { ok: false; code: string; message: string }
  beforeSpawn?: () => string | null
}

export interface VerifyAndSendBlockedAgentParams {
  sessionId: string
  botName?: string
  payloadText: string
  verifyLiveAgents: (
    liveRes: CliFetchResult<RawAgent[]>
  ) => { ok: true } | { ok: false; code: string; message: string }
  beforeSpawn?: () => string | null
}

export interface OrcaCliClient {
  listBots(): Promise<CliFetchResult<RawBot[]>>
  listBotItems(botName: string): Promise<CliFetchResult<RawBotItem[]>>
  showBotItem(itemUid: string): Promise<ShowBotItemResult>
  listBotChats(botName: string): Promise<CliFetchResult<RawBotChat[]>>
  listBotWork?(botName: string): Promise<CliFetchResult<RawBotWorkItem[]>>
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
  /**
   * Acquires ONE CLI semaphore slot and holds it across live `showBotItem` re-verification,
   * synchronous `beforeSpawn` state check, and `agent send` `execFile` without releasing the slot
   * in between — eliminating the queue-wait TOCTOU window even when no background refresh occurs.
   */
  verifyAndSendBotItemApproval?(
    params: VerifyAndSendBotItemParams
  ): Promise<AtomicApprovalSendResult>
  /**
   * Same single-slot atomic verify-then-send guarantee for `agent_blocked` chat approvals.
   */
  verifyAndSendBlockedAgentApproval?(
    params: VerifyAndSendBlockedAgentParams
  ): Promise<AtomicApprovalSendResult>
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

const ACTIVE_WORKER_STATES = new Set([
  'working',
  'running',
  'starting',
  'queued',
  'pending',
  'in_progress',
  'active',
  'dispatched',
  'ready'
])

const TERMINAL_WORKER_STATES = new Set([
  'completed',
  'done',
  'failed',
  'error',
  'stopped',
  'canceled',
  'cancelled',
  'abandoned',
  'rejected',
  'exited'
])

/**
 * Explicit allowlist of non-terminal worker/dispatch states.
 * Terminal or unknown states (completed, failed, stopped, canceled, null) return false.
 */
export function isActiveWorkerState(state: string | null | undefined): boolean {
  if (!state || typeof state !== 'string') return false
  return ACTIVE_WORKER_STATES.has(state.trim().toLowerCase())
}

export function isTerminalWorkerState(state: string | null | undefined): boolean {
  if (!state || typeof state !== 'string') return false
  return TERMINAL_WORKER_STATES.has(state.trim().toLowerCase())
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

  function execJsonInHeldSlot<T>(
    args: string[],
    timeoutMs = 12000,
    runOpts?: { beforeSpawn?: () => string | null }
  ): Promise<CliResult<T>> {
    return new Promise<CliResult<T>>((resolve) => {
      if (disposed) {
        resolve({ ok: false, code: 'ABORTED', error: sanitizeCliErrorMessage('ABORTED') })
        return
      }
      if (!orcaBinary) {
        resolve({
          ok: false,
          code: 'CLI_NOT_FOUND',
          error: sanitizeCliErrorMessage('CLI_NOT_FOUND')
        })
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
  }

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

    return semaphore.run(() => execJsonInHeldSlot<T>(args, timeoutMs, runOpts))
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
          '--status=needs_you,in_progress',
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

    async listBotWork(botName: string) {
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
      const res = await runJson<{ items?: RawBotWorkItem[] }>(
        ['bot', 'work', 'list', `--bot=${safeBot}`, '--json'],
        10000
      )
      if (!res.ok) {
        return { ok: false, data: [], degraded: true, code: res.code, error: res.error }
      }
      return {
        ok: true,
        data: Array.isArray(res.result?.items) ? res.result.items : []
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

    async verifyAndSendBotItemApproval(params: VerifyAndSendBotItemParams) {
      const safeUid = validateSafeId(params.itemUid)
      const safeSid = validateSafeId(bareSessionId(params.sessionId))
      if (!safeUid || !safeSid) {
        return {
          ok: false,
          status: 'failed',
          code: 'INVALID_INPUT',
          error: sanitizeCliErrorMessage('INVALID_INPUT')
        }
      }
      if (params.botName !== undefined && !validateSafeId(params.botName)) {
        return {
          ok: false,
          status: 'failed',
          code: 'INVALID_INPUT',
          error: sanitizeCliErrorMessage('INVALID_INPUT')
        }
      }
      if (disposed) {
        return { ok: false, status: 'failed', code: 'ABORTED', error: sanitizeCliErrorMessage('ABORTED') }
      }
      if (!orcaBinary) {
        return {
          ok: false,
          status: 'failed',
          code: 'CLI_NOT_FOUND',
          error: sanitizeCliErrorMessage('CLI_NOT_FOUND')
        }
      }

      // Hold a SINGLE semaphore slot continuously across:
      //   1) live `bot item show`
      //   2) `verifyLiveItem`
      //   3) synchronous `beforeSpawn` guard
      //   4) `agent send` `execFile`
      // Zero slot re-acquisition -> impossible to deadlock, impossible to hit a queue-wait TOCTOU window!
      return semaphore.run(async (): Promise<AtomicApprovalSendResult> => {
        if (disposed) {
          return {
            ok: false,
            status: 'failed',
            code: 'ABORTED',
            error: sanitizeCliErrorMessage('ABORTED')
          }
        }

        const showRaw = await execJsonInHeldSlot<{ item?: RawBotItem }>(
          ['bot', 'item', 'show', `--id=${safeUid}`, '--json'],
          10000
        )
        const showRes: ShowBotItemResult = !showRaw.ok
          ? { ok: false, code: showRaw.code, error: showRaw.error }
          : !showRaw.result?.item
            ? {
                ok: false,
                code: 'ITEM_NOT_FOUND',
                error: sanitizeCliErrorMessage('ITEM_NOT_FOUND')
              }
            : { ok: true, item: showRaw.result.item }

        const verified = params.verifyLiveItem(showRes)
        if (!verified.ok) {
          return {
            ok: false,
            status: 'failed',
            rejectedByVerifier: true,
            rejectCode: verified.code,
            rejectMessage: verified.message,
            error: verified.message
          }
        }

        const safeBody = validateMessageText(verified.payloadText)
        if (!safeBody) {
          return {
            ok: false,
            status: 'failed',
            code: 'INVALID_INPUT',
            error: sanitizeCliErrorMessage('INVALID_INPUT')
          }
        }

        const ref = formatSessionRef(safeSid)
        const sendRaw = await execJsonInHeldSlot(
          ['agent', 'send', '--json', `--id=${ref}`, `--text=${safeBody}`],
          20000,
          { beforeSpawn: params.beforeSpawn }
        )

        if (!sendRaw.ok) {
          if (sendRaw.code === 'PRECHECK_REJECTED') {
            return {
              ok: false,
              status: 'failed',
              code: 'PRECHECK_REJECTED',
              error: sendRaw.error || '发送前状态复核未通过，已中止发送'
            }
          }
          if (sendRaw.outcomeUnknown || sendRaw.code === 'OUTCOME_UNKNOWN') {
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
            code: sendRaw.code ?? 'REQUEST_FAILED',
            error: sendRaw.error || sanitizeCliErrorMessage('REQUEST_FAILED')
          }
        }
        return { ok: true, status: 'accepted' }
      })
    },

    async verifyAndSendBlockedAgentApproval(params: VerifyAndSendBlockedAgentParams) {
      const safeSid = validateSafeId(bareSessionId(params.sessionId))
      const safeBody = validateMessageText(params.payloadText)
      if (!safeSid || !safeBody) {
        return {
          ok: false,
          status: 'failed',
          code: 'INVALID_INPUT',
          error: sanitizeCliErrorMessage('INVALID_INPUT')
        }
      }
      if (params.botName !== undefined && !validateSafeId(params.botName)) {
        return {
          ok: false,
          status: 'failed',
          code: 'INVALID_INPUT',
          error: sanitizeCliErrorMessage('INVALID_INPUT')
        }
      }
      if (disposed) {
        return { ok: false, status: 'failed', code: 'ABORTED', error: sanitizeCliErrorMessage('ABORTED') }
      }
      if (!orcaBinary) {
        return {
          ok: false,
          status: 'failed',
          code: 'CLI_NOT_FOUND',
          error: sanitizeCliErrorMessage('CLI_NOT_FOUND')
        }
      }

      return semaphore.run(async (): Promise<AtomicApprovalSendResult> => {
        if (disposed) {
          return {
            ok: false,
            status: 'failed',
            code: 'ABORTED',
            error: sanitizeCliErrorMessage('ABORTED')
          }
        }

        const agentsRaw = await execJsonInHeldSlot<{ agents?: RawAgent[]; truncated?: boolean }>(
          ['agent', 'list', '--json'],
          12000
        )
        const liveAgentsRes: CliFetchResult<RawAgent[]> = !agentsRaw.ok
          ? { ok: false, data: [], degraded: true, code: agentsRaw.code, error: agentsRaw.error }
          : {
              ok: true,
              data: (Array.isArray(agentsRaw.result?.agents) ? agentsRaw.result.agents : []).filter(
                isLocalAgent
              ),
              ...(agentsRaw.result?.truncated
                ? {
                    truncated: true,
                    degraded: true,
                    error: '会话列表已被截断，当前视图可能不完整'
                  }
                : {})
            }

        const verified = params.verifyLiveAgents(liveAgentsRes)
        if (!verified.ok) {
          return {
            ok: false,
            status: 'failed',
            rejectedByVerifier: true,
            rejectCode: verified.code,
            rejectMessage: verified.message,
            error: verified.message
          }
        }

        const ref = formatSessionRef(safeSid)
        const sendRaw = await execJsonInHeldSlot(
          ['agent', 'send', '--json', `--id=${ref}`, `--text=${safeBody}`],
          20000,
          { beforeSpawn: params.beforeSpawn }
        )

        if (!sendRaw.ok) {
          if (sendRaw.code === 'PRECHECK_REJECTED') {
            return {
              ok: false,
              status: 'failed',
              code: 'PRECHECK_REJECTED',
              error: sendRaw.error || '发送前状态复核未通过，已中止发送'
            }
          }
          if (sendRaw.outcomeUnknown || sendRaw.code === 'OUTCOME_UNKNOWN') {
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
            code: sendRaw.code ?? 'REQUEST_FAILED',
            error: sendRaw.error || sanitizeCliErrorMessage('REQUEST_FAILED')
          }
        }
        return { ok: true, status: 'accepted' }
      })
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

/**
 * Returns true only when a multi-question approval has a question with no selectable options
 * (so structured radio/checkbox selection cannot complete all questions inline).
 */
export function requiresManualDecisionReview(decisions: DecisionGroup[]): boolean {
  if (decisions.length > 1) {
    return decisions.some((d) => !Array.isArray(d.options) || d.options.length === 0)
  }
  return false
}

export interface VerifiedStructuredAnswer {
  questionIndex: number
  question: string
  multi: boolean
  selectedChoiceIndices: number[]
  selectedChoiceLabels: string[]
}

export type DecisionValidationResult =
  | {
      ok: true
      answerText: string
      verifiedAnswers?: VerifiedStructuredAnswer[]
    }
  | {
      ok: false
      code: 'INVALID_INPUT' | 'INVALID_BINDING' | 'OPTION_MISMATCH' | 'MANUAL_REVIEW_REQUIRED'
      message: string
    }

function isNonNegSafeIntLocal(val: unknown): val is number {
  return typeof val === 'number' && Number.isSafeInteger(val) && val >= 0
}

/**
 * Strictly validate an approval submission against a DecisionGroup[] (used both during live
 * `showBotItem` verification and synchronously inside `beforeSpawn`).
 * Never falls back to label-only fuzzy matching when indices are missing or mismatched.
 */
export function validateAndFormatDecisionSubmission(
  decisions: DecisionGroup[],
  input: {
    questionIndex?: number
    hasQuestions?: boolean
    questionText?: string
    multi?: boolean
    choiceIndex?: number
    choiceLabel?: string
    answers?: QuestionSelection[]
    customText?: string
  }
): DecisionValidationResult {
  if (requiresManualDecisionReview(decisions)) {
    return {
      ok: false,
      code: 'MANUAL_REVIEW_REQUIRED',
      message: '该多题审批包含无预设选项的问题，请点击「原对话」完整作答'
    }
  }

  const hasAnswers = input.answers !== undefined
  const hasChoiceInput = input.choiceLabel !== undefined || input.choiceIndex !== undefined
  const choice =
    input.choiceLabel !== undefined ? validateMessageText(input.choiceLabel, 2000) : null
  const custom = input.customText !== undefined ? validateMessageText(input.customText) : null

  if (input.choiceLabel !== undefined && !choice) {
    return { ok: false, code: 'INVALID_INPUT', message: '选项文本无效或包含非法字符' }
  }
  if (input.customText !== undefined && !custom) {
    return { ok: false, code: 'INVALID_INPUT', message: '自定义回复无效或包含非法字符' }
  }

  // Structured multi-select / multi-question path
  if (hasAnswers) {
    if (!Array.isArray(input.answers) || input.answers.length === 0) {
      return {
        ok: false,
        code: 'INVALID_BINDING',
        message: '结构化审批缺少有效的题目选择数据'
      }
    }
    if (decisions.length === 0) {
      return {
        ok: false,
        code: 'OPTION_MISMATCH',
        message: '最新审批事项不再包含预设决策选项，已取消发送并刷新列表'
      }
    }

    const seenQuestions = new Set<number>()
    const verified: VerifiedStructuredAnswer[] = []

    for (const rawAns of input.answers) {
      if (!rawAns || typeof rawAns !== 'object') {
        return { ok: false, code: 'INVALID_BINDING', message: '审批选项条目格式无效' }
      }
      const qIdx = rawAns.questionIndex
      if (!isNonNegSafeIntLocal(qIdx)) {
        return { ok: false, code: 'INVALID_BINDING', message: '审批题目缺少有效的 questionIndex' }
      }
      if (seenQuestions.has(qIdx)) {
        return { ok: false, code: 'INVALID_BINDING', message: '审批提交包含重复的题目索引' }
      }
      const reqQuestionText = validateMessageText(rawAns.questionText, 2000)
      if (!reqQuestionText || typeof rawAns.multi !== 'boolean') {
        return {
          ok: false,
          code: 'INVALID_BINDING',
          message: '每道审批题目必须携带完整的 questionText 与 multi 绑定字段'
        }
      }
      const group = decisions[qIdx]
      if (!group) {
        return {
          ok: false,
          code: 'OPTION_MISMATCH',
          message: '审批题目索引与最新内容不匹配，已取消发送并刷新列表'
        }
      }
      const isMulti = Boolean(group.multi)
      if (group.question !== reqQuestionText || isMulti !== rawAns.multi) {
        return {
          ok: false,
          code: 'OPTION_MISMATCH',
          message: '审批题干或题型已变更，已取消发送并刷新列表'
        }
      }
      seenQuestions.add(qIdx)

      const indices = rawAns.selectedChoiceIndices
      const labels = rawAns.selectedChoiceLabels
      if (
        !Array.isArray(indices) ||
        !Array.isArray(labels) ||
        indices.length === 0 ||
        indices.length !== labels.length
      ) {
        return {
          ok: false,
          code: 'INVALID_BINDING',
          message: '每道题必须携带成对且非空的 selectedChoiceIndices 与 selectedChoiceLabels'
        }
      }

      if (!isMulti && indices.length !== 1) {
        return {
          ok: false,
          code: 'OPTION_MISMATCH',
          message: '单选题仅允许选择 1 项，与最新题型不匹配，已取消发送'
        }
      }

      const seenChoices = new Set<number>()
      const paired: Array<{ idx: number; label: string }> = []
      for (let i = 0; i < indices.length; i += 1) {
        const cIdx = indices[i]
        const rawLabel = labels[i]
        if (!isNonNegSafeIntLocal(cIdx)) {
          return {
            ok: false,
            code: 'INVALID_BINDING',
            message: '选项索引必须为非负整数'
          }
        }
        const safeLabel = validateMessageText(rawLabel, 2000)
        if (!safeLabel) {
          return {
            ok: false,
            code: 'INVALID_INPUT',
            message: '选项文本无效或包含非法字符'
          }
        }
        if (seenChoices.has(cIdx)) {
          return {
            ok: false,
            code: 'INVALID_BINDING',
            message: '同一题目包含重复的选项索引'
          }
        }
        const targetOption = group.options[cIdx]
        if (!targetOption || targetOption.label !== safeLabel) {
          return {
            ok: false,
            code: 'OPTION_MISMATCH',
            message: '审批问题或选项索引与最新内容不匹配，已取消发送并刷新列表'
          }
        }
        seenChoices.add(cIdx)
        paired.push({ idx: cIdx, label: targetOption.label })
      }

      // Preserve original option order (matches Orca native multi-select formatting)
      paired.sort((a, b) => a.idx - b.idx)
      verified.push({
        questionIndex: qIdx,
        question: group.question,
        multi: isMulti,
        selectedChoiceIndices: paired.map((p) => p.idx),
        selectedChoiceLabels: paired.map((p) => p.label)
      })
    }

    if (seenQuestions.size !== decisions.length) {
      return {
        ok: false,
        code: 'INVALID_BINDING',
        message: '请完成全部审批题目后再提交'
      }
    }

    verified.sort((a, b) => a.questionIndex - b.questionIndex)

    // Match Orca native Needs-you reply format:
    // - single-question single-select: `<label>`
    // - single-question multi-select or multi-question: `<question> → <label1>, <label2>` per line
    const lines = verified.map((v) => {
      const joined = v.selectedChoiceLabels.join(', ')
      if (decisions.length === 1 && !v.multi && v.selectedChoiceLabels.length === 1) {
        return joined
      }
      return `${v.question} → ${joined}`
    })
    const formatted = lines.join('\n')
    const answerText = custom ? `${formatted}\n\n${custom}` : formatted
    return { ok: true, answerText, verifiedAnswers: verified }
  }

  // Legacy single-question single-select or single-question customText path
  if (decisions.length > 1) {
    return {
      ok: false,
      code: 'INVALID_BINDING',
      message: '多题审批必须通过结构化 answers 完整作答全部题目'
    }
  }

  if (!isNonNegSafeIntLocal(input.questionIndex)) {
    return {
      ok: false,
      code: 'INVALID_BINDING',
      message: '审批请求缺少必需的 questionIndex 绑定字段'
    }
  }

  if (hasChoiceInput || !custom) {
    const reqQuestionText = validateMessageText(input.questionText, 2000)
    if (
      !isNonNegSafeIntLocal(input.choiceIndex) ||
      !choice ||
      !reqQuestionText ||
      typeof input.multi !== 'boolean'
    ) {
      return {
        ok: false,
        code: 'INVALID_BINDING',
        message: '单选审批必须携带完整的题干、题型、选项索引与选项文案'
      }
    }
    const targetGroup = decisions[input.questionIndex]
    if (!targetGroup) {
      return {
        ok: false,
        code: 'OPTION_MISMATCH',
        message: '审批问题索引与最新内容不匹配，已取消发送并刷新列表'
      }
    }
    const isMulti = Boolean(targetGroup.multi)
    if (targetGroup.question !== reqQuestionText || isMulti !== input.multi) {
      return {
        ok: false,
        code: 'OPTION_MISMATCH',
        message: '审批题干或题型已变更，已取消发送并刷新列表'
      }
    }
    if (isMulti) {
      return {
        ok: false,
        code: 'OPTION_MISMATCH',
        message: '该题为多选题，必须通过多选 answers 完整提交'
      }
    }
    const targetOption = targetGroup.options[input.choiceIndex]
    if (!targetOption || targetOption.label !== choice) {
      return {
        ok: false,
        code: 'OPTION_MISMATCH',
        message: '审批问题或选项索引与最新内容不匹配，已取消发送并刷新列表'
      }
    }
    const answerText = custom ? `${choice}\n\n${custom}` : choice
    return { ok: true, answerText }
  }

  // Standalone customText on 0-decision or single-question (single or multi) item
  const reqHasQuestionBinding =
    input.hasQuestions === true ||
    input.questionText !== undefined ||
    input.multi !== undefined

  if (decisions.length === 0) {
    if (reqHasQuestionBinding) {
      return {
        ok: false,
        code: 'OPTION_MISMATCH',
        message: '审批事项已变更为无预设题目状态，已取消发送并刷新列表'
      }
    }
    return { ok: true, answerText: custom }
  }

  if (input.hasQuestions === false) {
    return {
      ok: false,
      code: 'OPTION_MISMATCH',
      message: '审批事项已新增预设决策题目，已取消发送并刷新列表'
    }
  }
  const targetGroup = decisions[input.questionIndex]
  if (!targetGroup) {
    return {
      ok: false,
      code: 'OPTION_MISMATCH',
      message: '审批问题索引无效，已取消发送并刷新列表'
    }
  }
  const reqQuestionText = validateMessageText(input.questionText, 2000)
  if (!reqQuestionText || typeof input.multi !== 'boolean') {
    return {
      ok: false,
      code: 'INVALID_BINDING',
      message: '自定义回复缺少必需的 questionText 或 multi 绑定字段'
    }
  }
  if (targetGroup.question !== reqQuestionText || Boolean(targetGroup.multi) !== input.multi) {
    return {
      ok: false,
      code: 'OPTION_MISMATCH',
      message: '审批题干或题型已变更，已取消发送并刷新列表'
    }
  }
  return { ok: true, answerText: custom }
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
  botWorkByBot?: Map<string, RawBotWorkItem[]>
  agents: RawAgent[]
  workspaces: RawWorkspace[]
  focusedWorkspaceId?: string | null
  focusedWorkspaceName?: string | null
  state: TriagePersistedState
  defaultScope: 'all' | 'focused'
  defaultTimeWindow?: import('./protocol').TimeWindow
  seedRecentHours: number
  now: number
  degraded?: boolean
}

interface ActiveWorkerEntry {
  dispatchId?: string
  sessionId?: string
  title?: string
  agent?: string
  workspace?: string
  startedAt: number
}

function formatActiveWorkersStatus(workers: ActiveWorkerEntry[]): string {
  const firstTitle = workers
    .map((w) => (w.title ? cleanSummaryText(w.title, 72) : ''))
    .find(Boolean)
  if (workers.length <= 1) {
    return firstTitle ? `1 个 Worker 运行中：${firstTitle}` : '1 个 Worker 运行中'
  }
  return firstTitle
    ? `${workers.length} 个 Worker 运行中：${firstTitle} 等`
    : `${workers.length} 个 Worker 运行中`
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
    botWorkByBot = new Map<string, RawBotWorkItem[]>(),
    agents,
    workspaces,
    focusedWorkspaceId,
    focusedWorkspaceName,
    defaultScope,
    defaultTimeWindow,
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
  const botChatsByKeyAndTitle = new Map<string, Map<string, RawBotChat[]>>()
  for (const [mapKey, chats] of botChatsByBot.entries()) {
    const meta = resolveBotMetaForMapKey(mapKey)
    if (!meta) continue
    let titleMap = botChatsByKeyAndTitle.get(meta.botKey)
    if (!titleMap) {
      titleMap = new Map()
      botChatsByKeyAndTitle.set(meta.botKey, titleMap)
    }
    for (const chat of chats) {
      const bare = bareSessionId(chat.id)
      if (bare) {
        botChatBySession.set(bare, { meta, chat })
      }
      const normTitle = (chat.title ?? '').trim()
      if (normTitle) {
        const list = titleMap.get(normTitle) ?? []
        list.push(chat)
        titleMap.set(normTitle, list)
      }
    }
  }

  // Pre-pass: collect every `dispatchId` that has settled or reached a terminal state in EITHER
  // `bot item list` links OR `bot work list`, so a stale `working` row in the other source can
  // NEVER resurrect an already-finished dispatch as active.
  const settledDispatchIds = new Set<string>()
  for (const [mapKey, items] of botItemsByBot.entries()) {
    const meta = resolveBotMetaForMapKey(mapKey)
    if (!meta) continue
    for (const item of items) {
      if (!Array.isArray(item.links)) continue
      for (const link of item.links) {
        if (!link || link.kind !== 'dispatch') continue
        const ref = link.ref?.trim()
        if (!ref) continue
        if (
          (typeof link.settledAt === 'number' && link.settledAt > 0) ||
          isTerminalWorkerState(link.state)
        ) {
          settledDispatchIds.add(ref)
        }
      }
    }
  }
  for (const [mapKey, workItems] of botWorkByBot.entries()) {
    const meta = resolveBotMetaForMapKey(mapKey)
    if (!meta) continue
    for (const w of workItems) {
      if (!w) continue
      const did = w.dispatchId?.trim()
      if (did && isTerminalWorkerState(w.state)) {
        settledDispatchIds.add(did)
      }
    }
  }

  // Collect active workers per parent chat session from BOTH:
  // 1) `bot item list` dispatch links (authoritative exact chat.id UUID)
  // 2) `bot work list` active items (catches itemless/ad-hoc worker dispatches via source.chatId or unambiguous unique source.title)
  // Enforces unique `dispatchId` ownership: a given `dispatchId` belongs to at most ONE chat.
  const activeWorkersBySession = new Map<string, ActiveWorkerEntry[]>()
  const dispatchOwnerById = new Map<string, string>()

  const addActiveWorker = (sessionId: string, entry: ActiveWorkerEntry) => {
    const bare = bareSessionId(sessionId)
    if (!bare) return
    if (entry.dispatchId) {
      if (settledDispatchIds.has(entry.dispatchId)) return
      const existingOwner = dispatchOwnerById.get(entry.dispatchId)
      if (existingOwner && existingOwner !== bare) {
        return
      }
      dispatchOwnerById.set(entry.dispatchId, bare)
    }

    const list = activeWorkersBySession.get(bare) ?? []
    const existing = list.find((prev) => {
      if (entry.dispatchId && prev.dispatchId && entry.dispatchId === prev.dispatchId) {
        return true
      }
      if (
        entry.title &&
        prev.title &&
        entry.title === prev.title &&
        entry.startedAt > 0 &&
        prev.startedAt === entry.startedAt
      ) {
        return true
      }
      return false
    })
    if (existing) {
      if (!existing.title && entry.title) existing.title = entry.title
      if (!existing.workspace && entry.workspace) existing.workspace = entry.workspace
      if (!existing.agent && entry.agent) existing.agent = entry.agent
      if (!existing.sessionId && entry.sessionId) existing.sessionId = entry.sessionId
      if (entry.startedAt > existing.startedAt) existing.startedAt = entry.startedAt
    } else {
      list.push(entry)
      activeWorkersBySession.set(bare, list)
    }
  }

  for (const [mapKey, items] of botItemsByBot.entries()) {
    const meta = resolveBotMetaForMapKey(mapKey)
    if (!meta) continue
    for (const item of items) {
      const chatId = bareSessionId(item.chat?.id)
      if (!chatId || !Array.isArray(item.links)) continue
      for (const link of item.links) {
        if (!link || link.kind !== 'dispatch') continue
        const ref = link.ref?.trim() || undefined
        if (ref && settledDispatchIds.has(ref)) continue
        if (typeof link.settledAt === 'number' && link.settledAt > 0) continue
        if (!isActiveWorkerState(link.state)) continue
        const startedAt =
          typeof link.startedAt === 'number' && Number.isFinite(link.startedAt) && link.startedAt > 0
            ? link.startedAt
            : item.lastActivityAt || item.updatedAt || now
        addActiveWorker(chatId, {
          dispatchId: ref,
          title: link.title?.trim() || undefined,
          agent: formatAgentLabel(link.agent),
          startedAt
        })
      }
    }
  }

  for (const [mapKey, workItems] of botWorkByBot.entries()) {
    const meta = resolveBotMetaForMapKey(mapKey)
    if (!meta) continue
    const titleMap = botChatsByKeyAndTitle.get(meta.botKey)
    for (const w of workItems) {
      if (!w || !isActiveWorkerState(w.state)) continue
      const dispatchId = w.dispatchId?.trim() || undefined
      if (dispatchId && settledDispatchIds.has(dispatchId)) continue

      // 1. If this dispatchId already has an authoritative owner from `bot item list`, reuse it
      //    (merges workspace/title metadata without ever double-claiming another chat).
      let chatId = dispatchId ? dispatchOwnerById.get(dispatchId) ?? '' : ''

      // 2. Otherwise prefer explicit `source.chatId`.
      if (!chatId) {
        chatId = bareSessionId(w.source?.chatId)
      }

      // 3. Fallback to `source.title` ONLY when unambiguous within this bot
      //    (exactly 1 matching chat, or exactly 1 non-closed chat when duplicates exist).
      if (!chatId && w.source?.title && titleMap) {
        const candidates = titleMap.get(w.source.title.trim()) ?? []
        if (candidates.length === 1) {
          chatId = bareSessionId(candidates[0].id)
        } else if (candidates.length > 1) {
          const openCandidates = candidates.filter((c) => !c.closed)
          if (openCandidates.length === 1) {
            chatId = bareSessionId(openCandidates[0].id)
          }
        }
      }
      if (!chatId) continue
      const startedAt =
        typeof w.startedAt === 'number' && Number.isFinite(w.startedAt) && w.startedAt > 0
          ? w.startedAt
          : now
      addActiveWorker(chatId, {
        dispatchId,
        title: w.title?.trim() || undefined,
        agent: formatAgentLabel(w.agent),
        workspace: w.workspace?.trim() || undefined,
        startedAt
      })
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
      const requiresManualReview = !chatId || requiresManualDecisionReview(decisions)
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
        canQuickReply: Boolean(chatId) && decisions.length <= 1,
        links,
        waitingSince,
        seen: isReviewSeen(nextState, id, versionKey)
      })
      touchWs(wsKey, botName, 'bot', { pending: 1 })
    }
  }

  // 2. Collect Live Local Agents across Bots & Workspaces
  const seededArchiveAdditions: Record<string, TriagePersistedState['archived'][string]> = {}
  const runningSessionIds = new Set<string>()
  const representedChildWorkers: ActiveWorkerEntry[] = []
  interface DeferredWorkingAgent {
    agent: RawAgent
    sid: string
    kind: 'chat' | 'terminal'
    realTitle: string
    sourceName: string
    wsKey: string
    agentLabel?: string
    rawReply: string
    updatedAt: number
  }
  const deferredWorkingWorkspaceAgents: DeferredWorkingAgent[] = []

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
    const activeWorkers = activeWorkersBySession.get(sid) ?? []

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
      if (!isBot) {
        deferredWorkingWorkspaceAgents.push({
          agent,
          sid,
          kind,
          realTitle,
          sourceName,
          wsKey,
          agentLabel,
          rawReply,
          updatedAt
        })
        continue
      }
      const workerStatus =
        activeWorkers.length > 0
          ? formatActiveWorkersStatus(activeWorkers)
          : cleanSummaryText(rawReply, 90) || '正在处理中…'
      running.push({
        id: `session:${sid}`,
        sessionId: sid,
        kind,
        title: realTitle,
        sourceName,
        sourceKind: 'bot',
        botId: matchedMeta?.bot.id,
        botName: matchedMeta?.bot.name.trim(),
        workspaceId: agent.worktreeId ?? undefined,
        workspaceKey: wsKey,
        agent: agentLabel,
        terminalId: agent.terminalId ?? undefined,
        paneKey: agent.paneKey ?? undefined,
        statusText: workerStatus,
        ...(activeWorkers.length > 0 ? { activeWorkerCount: activeWorkers.length } : {}),
        startedAt: updatedAt
      })
      touchWs(wsKey, sourceName, 'bot', { running: 1 })
      runningSessionIds.add(sid)
      if (activeWorkers.length > 0) {
        representedChildWorkers.push(...activeWorkers)
      }
      continue
    }

    // 2c. Coordinator/Bot chat is idle/done, but still owns >= 1 active child worker -> Running (NEVER To Review)
    if (activeWorkers.length > 0) {
      if (activeApprovalSessions.has(sid)) continue
      const latestWorkerStart = activeWorkers.reduce((acc, w) => Math.max(acc, w.startedAt), 0)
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
        statusText: formatActiveWorkersStatus(activeWorkers),
        activeWorkerCount: activeWorkers.length,
        startedAt: latestWorkerStart > 0 ? latestWorkerStart : updatedAt
      })
      touchWs(wsKey, sourceName, isBot ? 'bot' : 'workspace', { running: 1 })
      runningSessionIds.add(sid)
      representedChildWorkers.push(...activeWorkers)
      continue
    }

    // 2d. Done agents without active workers -> To Review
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

  // Fallback: bot chats with active workers that were not returned in `orca agent list`
  for (const [sid, activeWorkers] of activeWorkersBySession.entries()) {
    if (activeWorkers.length === 0) continue
    if (runningSessionIds.has(sid) || activeApprovalSessions.has(sid)) continue
    const botChatInfo = botChatBySession.get(sid)
    if (!botChatInfo) continue
    const { meta, chat } = botChatInfo
    const botName = meta.bot.name.trim()
    const realTitle = resolveConversationTitle({
      botChatTitle: chat.title,
      sourceName: botName,
      isHomeChat: chat.home,
      lastAssistantMessage: chat.lastSaid,
      lastAsked: chat.lastAsked
    })
    const latestWorkerStart = activeWorkers.reduce((acc, w) => Math.max(acc, w.startedAt), 0)
    running.push({
      id: `session:${sid}`,
      sessionId: sid,
      kind: 'chat',
      title: realTitle,
      sourceName: botName,
      sourceKind: 'bot',
      botId: meta.bot.id,
      botName,
      workspaceKey: meta.wsKey,
      agent: formatAgentLabel(meta.bot.agent),
      statusText: formatActiveWorkersStatus(activeWorkers),
      activeWorkerCount: activeWorkers.length,
      startedAt: latestWorkerStart > 0 ? latestWorkerStart : chat.lastActivityAt || now
    })
    touchWs(meta.wsKey, botName, 'bot', { running: 1 })
    runningSessionIds.add(sid)
    representedChildWorkers.push(...activeWorkers)
  }

  // Emit standalone working workspace agents, skipping ONLY child workers that have an explicit
  // session ID match OR both exact title AND non-empty workspace/worktree match (never swallow
  // standalone workspace terminals/sessions by title alone when workspace is missing).
  const workspaceMatchesWorker = (
    workerWs: string,
    agentWs: string,
    agentWorktreeId: string
  ): boolean => {
    if (!workerWs) return false
    if (agentWs && agentWs === workerWs) return true
    if (agentWorktreeId) {
      if (agentWorktreeId === workerWs) return true
      const normalized = agentWorktreeId.replace(/\\/g, '/')
      if (normalized.endsWith(`/${workerWs}`)) return true
    }
    return false
  }

  for (const entry of deferredWorkingWorkspaceAgents) {
    const agentTitle = (entry.agent.title ?? '').trim()
    const agentWorkspace = (entry.agent.workspace ?? '').trim()
    const agentWorktreeId = (entry.agent.worktreeId ?? '').trim()
    const collapsedIntoParent = representedChildWorkers.some((w) => {
      if (w.sessionId && bareSessionId(w.sessionId) === entry.sid) {
        return true
      }
      if (entry.kind === 'terminal') {
        return false
      }
      const wTitle = (w.title ?? '').trim()
      const wWorkspace = (w.workspace ?? '').trim()
      if (!agentTitle || !wTitle || wTitle !== agentTitle) return false
      if (!wWorkspace) return false
      return workspaceMatchesWorker(wWorkspace, agentWorkspace, agentWorktreeId)
    })
    if (collapsedIntoParent) continue

    running.push({
      id: `session:${entry.sid}`,
      sessionId: entry.sid,
      kind: entry.kind,
      title: entry.realTitle,
      sourceName: entry.sourceName,
      sourceKind: 'workspace',
      workspaceId: entry.agent.worktreeId ?? undefined,
      workspaceKey: entry.wsKey,
      agent: entry.agentLabel,
      terminalId: entry.agent.terminalId ?? undefined,
      paneKey: entry.agent.paneKey ?? undefined,
      statusText: cleanSummaryText(entry.rawReply, 90) || '正在处理中…',
      startedAt: entry.updatedAt
    })
    touchWs(entry.wsKey, entry.sourceName, 'workspace', { running: 1 })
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
    ...(defaultTimeWindow ? { defaultTimeWindow } : {}),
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
  botWorkByBot: Map<string, RawBotWorkItem[]>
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
    botWorkByBot?: Map<string, RawBotWorkItem[]>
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
      botWorkByBot: previous?.botWorkByBot ?? new Map(),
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
  const botWorkByBot = new Map<string, RawBotWorkItem[]>()
  const failedBotKeys: string[] = []
  let anyIncomplete = Boolean(botsRes.degraded || agentsRes.degraded)
  let firstWarning =
    (!botsRes.ok ? botsRes.error : undefined) ||
    (!agentsRes.ok ? agentsRes.error : undefined) ||
    (botsRes.degraded ? botsRes.error : undefined) ||
    (agentsRes.degraded ? agentsRes.error : undefined)

  await mapWithConcurrency(bots, 4, async (bot) => {
    const botKey = makeBotKey(bot)
    const [itemsRes, chatsRes, workRes] = await Promise.all([
      cli.listBotItems(bot.name),
      cli.listBotChats(bot.name),
      cli.listBotWork
        ? cli.listBotWork(bot.name)
        : Promise.resolve<CliFetchResult<RawBotWorkItem[]>>({ ok: true, data: [] })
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

    if (workRes.ok) {
      botWorkByBot.set(botKey, workRes.data)
      if (workRes.degraded) {
        anyIncomplete = true
        if (!firstWarning) firstWarning = workRes.error
      }
    } else {
      failedBotKeys.push(`work:${botKey}`)
      anyIncomplete = true
      if (!firstWarning) firstWarning = workRes.error
      botWorkByBot.set(botKey, previous?.botWorkByBot?.get(botKey) ?? [])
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
    botWorkByBot,
    agents,
    failedBotKeys,
    botsOk: botsRes.ok,
    agentsOk: agentsRes.ok,
    allFailed: false,
    degraded,
    warning
  }
}
