export type TriageTab = 'inbox' | 'running' | 'archived'

export type TimeWindow = 'all' | '24h' | '3d' | '7d' | '30d'

export type AgentKind = string

export interface ExternalLink {
  kind: 'pr' | 'url' | 'file' | 'dispatch' | 'automation'
  label: string
  url?: string
  state?: string | null
}

export interface DecisionOption {
  label: string
  detail?: string
  recommended: boolean
}

export interface DecisionGroup {
  question: string
  multi?: boolean
  options: DecisionOption[]
}

export interface QuestionSelection {
  questionIndex: number
  questionText: string
  multi: boolean
  selectedChoiceIndices: number[]
  selectedChoiceLabels: string[]
}

export interface ApprovalItem {
  /** Stable unique ID, e.g. `bot-item:<uid>` or `agent-blocked:<sessionId>` */
  id: string
  kind: 'bot_item' | 'agent_blocked'
  /** Display title — always the real item/chat title, never just the bot name */
  title: string
  /** Secondary chat title when distinct from item title */
  chatTitle?: string
  /** Bot name or workspace name */
  sourceName: string
  sourceKind: 'bot' | 'workspace'
  botId?: string
  botName?: string
  workspaceId?: string
  workspaceKey: string
  agent?: AgentKind
  itemNumber?: number
  itemUid?: string
  itemVersion?: number
  eventId?: string
  lastEventId?: string
  /** Composite version/event key used to detect new questions or updates */
  versionKey: string
  sessionId?: string
  terminalId?: string
  paneKey?: string
  /** Short cleaned context summary (<= 240 chars; full text fetched on-demand via triage.readFull) */
  context: string
  /** Whether full details are available on-demand via triage.readFull */
  hasFullContext?: boolean
  decisions: DecisionGroup[]
  /** True when the item cannot be submitted inline and must be handled in the original chat/terminal */
  requiresManualReview?: boolean
  /** True when inline free-text quick-reply composer is safely supported (single-question chat only; never raw terminal injection) */
  canQuickReply?: boolean
  links: ExternalLink[]
  /** When the item started waiting on the user */
  waitingSince: number
  seen: boolean
  /** Whether an answer is currently in flight / optimistically submitted */
  pendingAction?: string
}

export interface ReviewItem {
  /** Stable unique ID, e.g. `session:<sessionId>` */
  id: string
  sessionId: string
  kind: 'chat' | 'terminal'
  /** Real conversation title (resolved from bot chats / session title / topic extraction) */
  title: string
  /** Bot name or workspace name */
  sourceName: string
  sourceKind: 'bot' | 'workspace'
  botId?: string
  botName?: string
  workspaceId?: string
  workspaceKey: string
  agent?: AgentKind
  terminalId?: string
  paneKey?: string
  /** Cleaned 2-line summary of the latest assistant reply (<= 240 chars) */
  summary: string
  /** Signature of latest reply for archive/resurface detection */
  signature: string
  updatedAt: number
  seen: boolean
  /** True only for chat sessions that support `orca agent send` (never terminal injection) */
  canReply: boolean
}

export interface RunningItem {
  id: string
  sessionId?: string
  kind: 'chat' | 'terminal' | 'bot_item'
  title: string
  sourceName: string
  sourceKind: 'bot' | 'workspace'
  botId?: string
  botName?: string
  workspaceId?: string
  workspaceKey: string
  agent?: AgentKind
  terminalId?: string
  paneKey?: string
  statusText?: string
  /** Number of active child workers currently executing under this chat/session */
  activeWorkerCount?: number
  startedAt: number
}

export interface ArchivedItem {
  id: string
  kind: 'review' | 'approval' | 'snoozed'
  title: string
  sourceName: string
  botId?: string
  botName?: string
  workspaceId?: string
  workspaceKey: string
  agent?: AgentKind
  itemNumber?: number
  sessionId?: string
  preview?: string
  archivedAt: number
  /** Present when kind === 'snoozed' */
  snoozedUntil?: number
  /** Present when kind === 'approval' */
  answerText?: string
}

export interface WorkspaceOption {
  key: string
  label: string
  kind: 'bot' | 'workspace'
  pendingCount: number
  runningCount: number
}

export interface TriageCounts {
  approvals: number
  reviews: number
  unreadReviews: number
  running: number
  archived: number
}

export interface TriageSnapshot {
  generatedAt: number
  focusedWorkspaceKey: string | null
  defaultScope: 'all' | 'focused'
  defaultTimeWindow?: TimeWindow
  counts: TriageCounts
  workspaces: WorkspaceOption[]
  approvals: ApprovalItem[]
  reviews: ReviewItem[]
  running: RunningItem[]
  archived: ArchivedItem[]
  /** True when one or more data sources failed/truncated and cached/partial data is shown */
  stale?: boolean
  warning?: string
  /** Number of entries omitted to stay strictly inside Orca storage/IPC byte budgets */
  truncatedCount?: number
}

export interface ApproveRequest {
  id: string
  itemUid?: string
  itemNumber?: number
  botName?: string
  expectedEventId?: string
  expectedLastEventId?: string
  expectedVersion?: number
  expectedUpdatedAt?: number
  versionKey?: string
  questionIndex?: number
  /** Explicitly binds whether the approval had decision questions when the user drafted a custom reply */
  hasQuestions?: boolean
  questionText?: string
  multi?: boolean
  choiceIndex?: number
  choiceLabel?: string
  /** Structured per-question selections for multi-select (`multi: true`) and multi-question (`decisions.length > 1`) approvals */
  answers?: QuestionSelection[]
  customText?: string
}

export interface ActionResult {
  ok: boolean
  code?: string
  message?: string
  undoId?: string
  undoLabel?: string
}

export interface FullReplyResult {
  ok: boolean
  text: string
  error?: string
}

declare module 'orca' {
  interface PluginRequests {
    'triage.snapshot': {
      input?: { force?: boolean }
      output: TriageSnapshot
    }
    'triage.approve': {
      input: ApproveRequest
      output: ActionResult
    }
    'triage.snooze': {
      input: {
        id: string
        durationMs: number
      }
      output: ActionResult
    }
    'triage.open': {
      input: {
        id: string
        kind: 'approval' | 'review' | 'running' | 'archived'
      }
      output: ActionResult
    }
    'triage.complete': {
      input: {
        id: string
      }
      output: ActionResult
    }
    'triage.restore': {
      input: {
        id: string
      }
      output: ActionResult
    }
    'triage.reply': {
      input: {
        id: string
        text: string
      }
      output: ActionResult
    }
    'triage.readFull': {
      input: {
        sessionId?: string
        itemUid?: string
        id?: string
        versionKey?: string
      }
      output: FullReplyResult
    }
    'triage.setThemeMode': {
      input: {
        mode: 'auto' | 'dark' | 'light'
      }
      output: { ok: boolean; mode: 'auto' | 'dark' | 'light' }
    }
    'triage.setTimeWindow': {
      input: {
        window: TimeWindow
      }
      output: { ok: boolean; window: TimeWindow }
    }
  }

  interface PluginPanelEvents {
    'triage.snapshot': TriageSnapshot
  }
}
