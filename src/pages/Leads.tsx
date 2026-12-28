import { useState, useEffect, useRef } from 'react'
import { takeLeadFocus, LEAD_FOCUS_EVENT } from '../lib/focusTarget'
import { Users, UserPlus, Calendar, Clock, AlertTriangle, X, Check, CheckCheck, Phone, PhoneOff, Mail, Archive, Loader2, RefreshCw, AlertCircle, Plus, Trash2, ChevronDown, CalendarDays, Search, ArrowUp, ArrowDown, Pencil, PhoneCall, Sparkles, Pause, Play, ListChecks } from 'lucide-react'
import { getLeadPipelineStatuses, createLeadPipelineStatus, deleteLeadPipelineStatus, createManualLead, updateLead as dbUpdateLead, deleteLead as dbDeleteLead } from '../lib/database'
import { getSequences, getLeadSequenceProgress } from '../lib/database'
import { getGoogleCalendars, getGoogleCalendarEvents } from '../lib/database'
import type { DbSequenceWithSteps, DbLeadSequenceProgress, DbGoogleCalendar, DbGoogleCalendarEvent } from '../lib/database'
import { NO_ANSWER_THRESHOLD, countNoAnswer, findNoAnswerStatus, findNoAnswerSequence, mayAutoMove, reachedThreshold } from '../lib/leadNoAnswer'
import type { DbLead, DbLeadHistory, DbLeadPipelineStatus, LeadStatusColor } from '../lib/database'
import { useCan } from '../hooks/useCan'
import { useLang } from '../contexts/LanguageContext'
import { AddLeadStatusModal, LEAD_STATUS_COLORS } from '../components/leads/AddLeadStatusModal'
import { EditLeadStatusModal } from '../components/leads/EditLeadStatusModal'
import { DeleteLeadStatusModal } from '../components/leads/DeleteLeadStatusModal'
import { AddLeadModal } from '../components/leads/AddLeadModal'
import { LeadCalendar } from '../components/leads/LeadCalendar'
import { getAllLeads, getLeadHistory, addLeadHistory, updateLeadPipelineStatus } from '../lib/leadHistory'
import { LeadHistoryPanel } from '../components/leads/LeadHistoryPanel'
import { VclLeadPanel } from '../components/leads/VclLeadPanel'
import { FollowUpTaskRow } from '../components/leads/FollowUpTaskRow'
import { FOLLOW_UP_CALL_DAYS, FOLLOW_UP_CHANGED_EVENT, completeFollowUpTask, createCallback, getFollowUpTasks, pauseFollowUp, resumeFollowUp, startFollowUp, stopFollowUp, type DbLeadFollowUpTask } from '../lib/leadFollowUp'
import { useAuth } from '../hooks/useAuth'
import { getGoogleSheetSyncStatus, syncGoogleSheetLeads, syncColdCallLeads, type GoogleSheetSyncResult } from '../lib/googleSheets'

// ─── Types ────────────────────────────────────────────────────────────────────

type LeadStatus   = 'new' | 'meeting_set' | 'producer' | 'follow_up' | 'archived'
type ActiveStatus = Exclude<LeadStatus, 'archived'>
type LeadType     = 'has_course' | 'producing'
type LeadSource   = 'Facebook' | 'Instagram' | 'Website' | 'Manual'
type FollowUpTone = 'friendly' | 'professional' | 'urgent'
type ModalTab     = 'details' | 'vcl' | 'whatsapp' | 'followup'
type StatsRange   = 'all' | 'today' | 'yesterday' | 'week' | '30d'

interface ChatMessage { from: 'us' | 'lead'; text: string; time: string }

interface Lead {
  campaignName: string; clientName: string; history: DbLeadHistory[]
  id: string; name: string; phone: string; email: string
  source: LeadSource; imported: boolean; leadType: LeadType; status: LeadStatus
  pipelineStatusId: string | null
  sheetRowKey: string | null
  formAnswer: string
  dueAt: string | null
  meetingEndsAt: string | null
  googleEventId: string | null
  googleCalendarId: string | null
  statusUpdatedAt: string
  entryDate: string; lastUpdate: string
  meetingDate?: string; followUpDate?: string
  followUpNote?: string; followUpTone?: FollowUpTone
  inSequence: boolean; notes: string
  chat: ChatMessage[]
}

// ─── Constants ────────────────────────────────────────────────────────────────

const TODAY = new Date()

const SOURCE_COLOR: Record<LeadSource, string> = {
  Facebook:  'bg-blue-100 text-blue-700',
  Instagram: 'bg-pink-100 text-pink-700',
  Website:   'bg-emerald-100 text-emerald-700',
  Manual:    'bg-gray-100 text-gray-600',
}

const LEAD_TYPE_COLOR: Record<LeadType, string> = {
  has_course: 'bg-emerald-100 text-emerald-700',
  producing:  'bg-violet-100 text-violet-700',
}

const LEAD_TYPE_LABEL: Record<LeadType, { he: string; en: string }> = {
  has_course: { he: 'יש קורס', en: 'Has a course' },
  producing: { he: 'מעוניין — בהפקה', en: 'Interested — production' },
}

// Sequence A = existing-course leads, Sequence B = producing leads
const SEQUENCE_LABEL: Record<LeadType, { he: string; en: string }> = {
  has_course: { he: 'שרשרת א׳', en: 'Sequence A' },
  producing: { he: 'שרשרת ב׳', en: 'Sequence B' },
}
const SEQUENCE_COLOR: Record<LeadType, string>  = {
  has_course: 'bg-teal-100 text-teal-700',
  producing:  'bg-purple-100 text-purple-700',
}

const TONE_OPTIONS: Array<{ value: FollowUpTone; labelHe: string; labelEn: string }> = [
  { value: 'friendly', labelHe: 'ידידותי', labelEn: 'Friendly' },
  { value: 'professional', labelHe: 'מקצועי', labelEn: 'Professional' },
  { value: 'urgent', labelHe: 'דחוף', labelEn: 'Urgent' },
]

const STATS_RANGE_OPTIONS: Array<{ value: StatsRange; labelHe: string; labelEn: string }> = [
  { value: 'all', labelHe: 'כל הזמן', labelEn: 'All time' },
  { value: 'today', labelHe: 'היום', labelEn: 'Today' },
  { value: 'yesterday', labelHe: 'אתמול', labelEn: 'Yesterday' },
  { value: 'week', labelHe: 'השבוע', labelEn: 'This week' },
  { value: '30d', labelHe: '30 ימים', labelEn: 'Last 30 days' },
]

// ─── DB → UI mapping ──────────────────────────────────────────────────────────

const DB_STATUS_MAP: Record<DbLead['status'], LeadStatus> = {
  new:        'new',
  meeting:    'meeting_set',
  producing:  'producer',
  followup:   'follow_up',
  irrelevant: 'archived',
}

const UI_STATUS_MAP: Record<LeadStatus, DbLead['status']> = {
  new:         'new',
  meeting_set: 'meeting',
  producer:    'producing',
  follow_up:   'followup',
  archived:    'irrelevant',
}

const DB_SOURCE_MAP: Record<NonNullable<DbLead['source']>, LeadSource> = {
  facebook:  'Facebook',
  instagram: 'Instagram',
  website:   'Website',
}

function dbLeadToLead(row: DbLead): Lead {
  return {
    id:            row.id,
    name:          row.name,
    phone:         row.phone,
    email:         row.email ?? '',
    source:        row.source ? DB_SOURCE_MAP[row.source] : 'Manual',
    imported:      row.sheet_row_key !== null,
    leadType:      row.lead_type ?? 'has_course',
    status:        DB_STATUS_MAP[row.status],
    pipelineStatusId: row.pipeline_status_id,
    sheetRowKey:   row.sheet_row_key,
    campaignName: row.campaign_name ?? '',
    clientName: row.client_name ?? row.name,
    history: [],
    formAnswer: row.form_answer ?? '',
    dueAt: row.due_at,
    meetingEndsAt: row.meeting_ends_at,
    googleEventId: row.google_event_id ?? null,
    googleCalendarId: row.google_calendar_id ?? null,
    statusUpdatedAt: row.status_updated_at,
    entryDate:     row.created_at,
    lastUpdate:    row.follow_up_date ?? row.status_updated_at ?? row.created_at,
    followUpDate:  row.follow_up_date ?? undefined,
    followUpNote:  row.follow_up_note ?? undefined,
    followUpTone:  (row.follow_up_tone as FollowUpTone | undefined) ?? undefined,
    inSequence:    false,
    notes:         row.notes ?? row.follow_up_note ?? '',
    chat:          [],
  }
}

// ─── Loading / error states ───────────────────────────────────────────────────

function LoadingScreen() {
  const { t } = useLang()
  return (
    <div className="flex flex-col items-center justify-center h-64 gap-3 text-gray-400">
      <Loader2 size={32} className="animate-spin text-primary/40" />
      <p className="text-sm">{t('טוען לידים...', 'Loading leads...')}</p>
    </div>
  )
}

function ErrorScreen({ message, onRetry }: { message: string; onRetry: () => void }) {
  const { t } = useLang()
  return (
    <div className="flex flex-col items-center justify-center h-64 gap-4">
      <AlertCircle size={32} className="text-red-300" />
      <p className="text-sm text-red-500">{message}</p>
      <button onClick={onRetry} className="flex items-center gap-2 text-xs text-primary border border-primary/30 px-3 py-2 rounded-lg hover:bg-primary/5 transition-colors">
        <RefreshCw size={13} />{t('נסה שוב', 'Try again')}
      </button>
    </div>
  )
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

function daysDiff(from: Date, to: Date) {
  return Math.floor((to.getTime() - from.getTime()) / 864e5)
}

function isStale(lead: Lead): boolean {
  return lead.status === 'meeting_set' && !!lead.meetingDate &&
    daysDiff(new Date(lead.meetingDate), TODAY) >= 3
}

function fmtDate(iso: string, withYear = false, lang: 'he' | 'en' = 'he'): string {
  return new Date(iso).toLocaleDateString(lang === 'he' ? 'he-IL' : 'en-GB', {
    day: '2-digit', month: '2-digit',
    ...(withYear ? { year: '2-digit' } : {}),
  })
}

function fmtDateTime(iso: string, lang: 'he' | 'en'): string {
  return new Date(iso).toLocaleString(lang === 'he' ? 'he-IL' : 'en-GB', {
    day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit',
  })
}

function isLeadDueOverdue(lead: Lead): boolean {
  return lead.status === 'meeting_set' && !!lead.dueAt && new Date(lead.dueAt).getTime() < Date.now()
}

function getStatsRangeBounds(range: StatsRange, nowMs: number): { start?: number; end?: number } {
  const now = new Date(nowMs)
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime()
  if (range === 'today') return { start: startOfToday, end: nowMs }
  if (range === 'yesterday') return { start: startOfToday - 864e5, end: startOfToday }
  if (range === 'week') return { start: startOfToday - now.getDay() * 864e5, end: nowMs }
  if (range === '30d') return { start: startOfToday - 29 * 864e5, end: nowMs }
  return {}
}

function isWithinStatsRange(iso: string, bounds: { start?: number; end?: number }): boolean {
  const value = new Date(iso).getTime()
  return Number.isFinite(value) && (bounds.start === undefined || value >= bounds.start) && (bounds.end === undefined || value < bounds.end)
}

function followUpUrgency(iso: string): 'overdue' | 'today' | 'upcoming' {
  const d = new Date(iso)
  if (d.toDateString() === TODAY.toDateString()) return 'today'
  if (d < TODAY) return 'overdue'
  return 'upcoming'
}
function leadCategoryColor(answer: string): string {
  const value = answer.toLowerCase()
  if (value.includes('community') || value.includes('קהילה')) return 'bg-purple-100 text-purple-700'
  if (value.includes('create') || value.includes('ליצור')) return 'bg-blue-100 text-blue-700'
  return 'bg-green-100 text-green-600'
}


// ─── Stat card ────────────────────────────────────────────────────────────────

// `compact` shrinks the card so five of them stack into two rows beside the
// call-activity box without the whole stats strip growing taller than it.
function StatCard({ icon, label, value, alert = false, compact = false }: {
  icon: React.ReactNode; label: string; value: number; alert?: boolean; compact?: boolean
}) {
  const hot = alert && value > 0
  return (
    <div className={`bg-surface rounded-2xl border shadow-sm flex items-center gap-2.5 h-full ${compact ? 'p-2' : 'p-3'} ${hot ? 'border-red-200 bg-red-50/30' : 'border-gray-100'}`}>
      <div className={`rounded-xl flex items-center justify-center shrink-0 ${compact ? 'w-8 h-8' : 'w-9 h-9'} ${hot ? 'bg-red-100 text-red-500' : 'bg-primary/10 text-primary'}`}>
        {icon}
      </div>
      <div className="min-w-0">
        <p className={`font-bold leading-none mb-0.5 ${compact ? 'text-lg' : 'text-xl'} ${hot ? 'text-red-600' : 'text-gray-800'}`}>{value}</p>
        <p className={`text-gray-400 leading-snug ${compact ? 'text-[11px]' : 'text-xs'}`}>{label}</p>
      </div>
    </div>
  )
}

// ─── Lead card ────────────────────────────────────────────────────────────────

/**
 * A lead nobody has touched yet: nothing in its history (no note, no call, no
 * contact attempt), no scheduled call and no follow-up date. Any of those is an
 * action, so the NEW mark clears itself the moment someone works the lead —
 * and moving it out of the entry column clears it too, since the column itself
 * is what decides whether the mark is shown at all.
 */
function isUntouchedLead(lead: Lead): boolean {
  return lead.history.length === 0 && !lead.dueAt && !lead.followUpDate
}

function LeadCard({ lead, onClick, isNew = false }: { lead: Lead; onClick: () => void; isNew?: boolean }) {
  const { t, lang } = useLang()
  const alert = isStale(lead) || isLeadDueOverdue(lead)
  const category = lead.formAnswer || t(LEAD_TYPE_LABEL[lead.leadType].he, LEAD_TYPE_LABEL[lead.leadType].en)
  const calls = lead.history.filter(entry => entry.kind === 'completed_call').map(entry => entry.occurred_at).sort()
  const attempts = lead.history.filter(entry => entry.kind === 'no_answer').length
  const short = (iso?: string) => iso ? new Date(iso).toLocaleString(lang === 'he' ? 'he-IL' : 'en-GB', { day: '2-digit', month: '2-digit', year: '2-digit', hour: '2-digit', minute: '2-digit' }) : '—'
  return (
    <button onClick={onClick} className="grid min-h-14 w-full min-w-[1280px] grid-cols-[minmax(150px,1.5fr)_120px_minmax(130px,1fr)_110px_110px_110px_90px_minmax(120px,1fr)_90px_110px] items-center gap-3 border-b border-gray-100 bg-surface px-3 py-2 text-start transition-colors last:border-b-0 hover:bg-gray-50">
      <span className="flex min-w-0 items-center gap-2">
        <strong className="truncate text-sm text-gray-800">{lead.name}</strong>
        {isNew && (
          <span title={t('ליד חדש — עוד לא נעשתה בו פעולה', 'New lead — nothing has been done with it yet')} className="flex shrink-0 items-center gap-1 rounded-md bg-blue-500/10 px-1.5 py-0.5 text-[10px] font-bold uppercase tracking-wide text-blue-600">
            <Sparkles size={9} />{t('חדש', 'New')}
          </span>
        )}
        {alert && <AlertTriangle size={13} className="shrink-0 text-red-500" />}
      </span>
      <span dir="ltr" className="truncate text-xs text-gray-500">{lead.phone}</span>
      <span className={`w-fit max-w-full truncate rounded-md px-2 py-1 text-xs font-semibold ${leadCategoryColor(category)}`}>{category}</span>
      <span className="text-xs text-gray-600"><small className="block text-[10px] text-gray-400">{t('נכנס', 'Entry')}</small>{short(lead.entryDate)}</span>
      <span className="text-xs text-gray-600"><small className="block text-[10px] text-gray-400">{t('שיחה ראשונה', 'First Call')}</small>{short(calls[0])}</span>
      <span className="text-xs text-gray-600"><small className="block text-[10px] text-gray-400">{t('שיחה אחרונה', 'Last Call')}</small>{short(calls.at(-1))}</span>
      {/* Shown against the threshold, so "4/5" says on the board itself that
          one more failed call carries this lead over on its own. */}
      <span className={`text-xs ${attempts >= NO_ANSWER_THRESHOLD ? 'font-semibold text-amber-600' : 'text-gray-600'}`}><small className="block text-[10px] text-gray-400">{t('אין מענה', 'No Answer')}</small>{attempts}/{NO_ANSWER_THRESHOLD}</span>
      <span className="min-w-0 truncate text-xs text-gray-600"><small className="block text-[10px] text-gray-400">{t('קמפיין', 'Campaign')}</small>{lead.campaignName || '—'}</span>
      <span className="min-w-0 truncate text-xs text-gray-600"><small className="block text-[10px] text-gray-400">{t('פלטפורמה', 'Platform')}</small>{lead.source === 'Manual' ? (lead.imported ? '—' : t('ידני', 'Manual')) : lead.source}</span>
      <span className={`text-xs ${isLeadDueOverdue(lead) ? 'font-semibold text-red-600' : 'text-gray-600'}`}><small className="block text-[10px] text-gray-400">{t('שיחה מתוזמנת', 'Scheduled')}</small>{short(lead.dueAt ?? undefined)}</span>
    </button>
  )
}

// ─── Kanban column ────────────────────────────────────────────────────────────

function KanbanColumn({ col, leads, onLeadClick, onDelete, onEdit, onMoveUp, onMoveDown }: {
  col: DbLeadPipelineStatus
  onDelete?: () => void
  onEdit?: () => void
  onMoveUp?: () => void
  onMoveDown?: () => void
  leads: Lead[]
  onLeadClick: (l: Lead) => void
}) {
  const { t } = useLang()
  const [open, setOpen] = useState(false)
  // The two columns leads land in: the form's "New lead" and the cold-call
  // import. Elsewhere the lead has already been moved, which is itself an
  // action, so no mark.
  const entryColumn = col.legacy_status === 'new'
    || (col.label_en || '').trim().toLowerCase() === 'cold call'
    || (col.label_he || '').trim().toLowerCase() === 'cold call'
  const untouched = leads.filter(isUntouchedLead).length
  return (
    <div className="flex w-full flex-col overflow-hidden rounded-xl border border-gray-100 bg-surface">
      <div className="flex items-center gap-2 px-3 py-2.5">
        <button onClick={() => setOpen(value => !value)} className="flex min-w-0 flex-1 items-center gap-2 text-start">
          <ChevronDown size={15} className={`shrink-0 text-gray-400 transition-transform ${open ? 'rotate-180' : ''}`} />
          <h3 className={`truncate rounded-md px-2 py-1 text-xs font-semibold ${LEAD_STATUS_COLORS[col.color].badge}`}>{t(col.label_he, col.label_en)}</h3>
          <span className="rounded-md bg-gray-100 px-2 py-0.5 text-xs font-semibold text-gray-500">{leads.length}</span>
          {entryColumn && untouched > 0 && (
            <span title={t('לידים חדשים שלא טופלו', 'New leads nobody has worked yet')} className="flex shrink-0 items-center gap-1 rounded-md bg-blue-500/10 px-1.5 py-0.5 text-[10px] font-bold uppercase tracking-wide text-blue-600">
              <Sparkles size={9} />{untouched} {t('חדש', 'New')}
            </span>
          )}
        </button>
        {onMoveUp && <button onClick={onMoveUp} className="rounded-lg p-1.5 text-gray-400 hover:bg-gray-100 hover:text-primary" title={t('העבר למעלה', 'Move up')}><ArrowUp size={14} /></button>}
        {onMoveDown && <button onClick={onMoveDown} className="rounded-lg p-1.5 text-gray-400 hover:bg-gray-100 hover:text-primary" title={t('העבר למטה', 'Move down')}><ArrowDown size={14} /></button>}
        {onEdit && <button onClick={onEdit} className="rounded-lg p-1.5 text-gray-400 hover:bg-gray-100 hover:text-primary" title={t('ערוך סטטוס', 'Edit status')}><Pencil size={14} /></button>}
        {onDelete && (
          <button onClick={onDelete} className="ms-auto rounded-lg p-1.5 text-gray-400 hover:bg-red-50 hover:text-red-600" title={t('מחק סטטוס', 'Delete status')}>
            <Trash2 size={14} />
          </button>
        )}
      </div>
      {open && <div className="overflow-x-auto bg-gray-50/30 p-2">
        {leads.length === 0
          ? <p className="py-5 text-center text-xs text-gray-400">{t('אין לידים', 'No leads')}</p>
          : leads.map(l => <LeadCard key={l.id} lead={l} onClick={() => onLeadClick(l)} isNew={entryColumn && isUntouchedLead(l)} />)
        }
      </div>}
    </div>
  )
}

// ─── No-answer notice tile ────────────────────────────────────────────────────

type NoAnswerNotice = {
  name: string
  attempts: number
  /** The lead was carried into the target column by this attempt. */
  moved: boolean
  /** Set when the threshold was reached but the column is one the automation leaves alone. */
  heldIn?: string
  statusLabel?: string
}

/**
 * The strip above the board after an attempt is recorded. Three readings, each
 * with its own weight: still counting (quiet amber), moved (filled, because
 * something actually changed), and held because somebody had set the status by
 * hand (grey, since nothing happened on purpose).
 */
function NoAnswerNoticeTile({ notice, onClose }: { notice: NoAnswerNotice; onClose: () => void }) {
  const { t } = useLang()
  const { attempts, moved, heldIn } = notice
  const left = Math.max(0, NO_ANSWER_THRESHOLD - attempts)
  // All three sit on the plain surface, which is also what carries the theme
  // (bg-white is remapped for dark mode in index.css). The reading is told
  // apart by the border and the icon, never by a coloured fill behind text:
  // amber behind amber was the unreadable version of this.
  const tone = moved
    ? 'border-amber-400 bg-white text-amber-800 shadow-sm'
    : heldIn
      ? 'border-gray-200 bg-white text-gray-700'
      : 'border-amber-200 bg-white text-amber-800'

  return (
    <div className={`mb-3 flex items-center gap-3 rounded-xl border px-3 py-2.5 ${tone}`}>
      <span className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-full ${moved ? 'bg-amber-500 text-white' : heldIn ? 'bg-gray-100 text-gray-500' : 'bg-amber-100 text-amber-700'}`}>
        <PhoneOff size={14} />
      </span>

      <div className="min-w-0 flex-1">
        <p className="truncate text-xs font-bold">{notice.name}</p>
        <p className={`truncate text-[11px] ${moved ? 'text-amber-800' : heldIn ? 'text-gray-500' : 'text-amber-700'}`}>
          {moved
            ? t(`הועבר ל"${notice.statusLabel}" — ${attempts} ניסיונות ללא מענה`, `Moved to "${notice.statusLabel}" — ${attempts} unanswered attempts`)
            : heldIn
              ? t(`${attempts} ניסיונות — נשאר ב"${heldIn}" (סטטוס שנקבע ידנית)`, `${attempts} attempts — stays in "${heldIn}" (status set by hand)`)
              : t(`ניסיון ללא מענה נרשם · עוד ${left} ויעבור אוטומטית`, `Unanswered attempt recorded · ${left} more and it moves automatically`)}
        </p>
      </div>

      {/* One dot per attempt up to the threshold: the distance left, at a glance. */}
      <span className="hidden shrink-0 items-center gap-1 sm:flex" aria-hidden="true">
        {Array.from({ length: NO_ANSWER_THRESHOLD }, (_, i) => (
          <span
            key={i}
            className={`h-1.5 w-1.5 rounded-full ${i < attempts
              ? moved ? 'bg-amber-500' : heldIn ? 'bg-gray-400' : 'bg-amber-400'
              : moved ? 'bg-amber-100' : heldIn ? 'bg-gray-200' : 'bg-amber-100'}`}
          />
        ))}
      </span>

      <span className={`shrink-0 rounded-lg px-2 py-0.5 text-xs font-bold tabular-nums ${moved ? 'bg-amber-100 text-amber-800' : heldIn ? 'bg-gray-100 text-gray-700' : 'bg-amber-50 text-amber-800'}`}>
        {attempts >= NO_ANSWER_THRESHOLD ? attempts : `${attempts}/${NO_ANSWER_THRESHOLD}`}
      </span>

      <button onClick={onClose} className={`shrink-0 rounded-md p-1 transition-colors ${moved ? 'text-amber-700 hover:text-amber-800' : 'text-gray-400 hover:text-gray-600'}`} aria-label={t('סגור', 'Dismiss')}>
        <X size={13} />
      </button>
    </div>
  )
}

// ─── No-answer automation panel ───────────────────────────────────────────────

/**
 * What the unanswered-call automation has done, or will do, for this one lead.
 *
 * Shown only once there is something to say — an attempt on the record or a
 * chain already running — so a lead nobody has tried to call yet looks exactly
 * as it did before. It reports state and offers the one manual override
 * (stopping the chain); it never sends anything and never counts anything of
 * its own.
 */
function NoAnswerPanel({ lead, status, sequence, progress, canEdit, onStopSequence }: {
  lead: Lead
  status?: DbLeadPipelineStatus
  sequence?: DbSequenceWithSteps
  progress?: DbLeadSequenceProgress
  canEdit: boolean
  onStopSequence?: (progressId: string) => Promise<void>
}) {
  const { t, lang } = useLang()
  const [stopping, setStopping] = useState(false)
  const attempts = countNoAnswer(lead.history)
  if (attempts === 0 && !progress) return null

  const left = Math.max(0, NO_ANSWER_THRESHOLD - attempts)
  const inTargetColumn = !!status && lead.pipelineStatusId === status.id
  const steps = [...(sequence?.steps ?? [])].sort((a, b) => a.day - b.day)
  // -1 is "nothing has gone out". Reading 0 as the floor counted a step
  // scheduled for day 0 as already delivered, so the dialog said "1 of 4 sent"
  // while no message had left the building.
  const lastDaySent = progress ? (progress.last_day_sent < 0 ? -1 : progress.last_day_sent) : -1
  const nextStep = progress?.status === 'active' ? steps.find(step => step.day > lastDaySent) : undefined
  const sentCount = steps.filter(step => step.day <= lastDaySent).length
  const nextDate = nextStep && progress
    ? new Date(new Date(progress.started_at).getTime() + nextStep.day * 86_400_000)
    : undefined

  return <section className="space-y-2 border-t border-gray-100 pt-4">
    <h3 className="flex items-center gap-1.5 text-sm font-bold text-gray-800">
      <PhoneOff size={14} className="text-amber-600" />
      {t('אוטומציית אין מענה', 'No-answer automation')}
    </h3>

    <div className={`rounded-xl border bg-white p-3 text-xs text-gray-700 ${attempts >= NO_ANSWER_THRESHOLD ? 'border-amber-400' : 'border-amber-200'}`}>
      {/* The count as a figure with the distance drawn next to it, rather than
          a sentence the eye has to read to the end. */}
      <div className="flex items-center gap-2.5">
        {/* The denominator is the distance to the move, so it stops being
            worth printing once the move has happened: "7/5" read as an error. */}
        <span className={`rounded-lg px-2 py-0.5 text-sm font-bold tabular-nums ${attempts >= NO_ANSWER_THRESHOLD ? 'bg-amber-100 text-amber-800' : 'bg-amber-50 text-amber-800'}`}>
          {attempts >= NO_ANSWER_THRESHOLD ? attempts : `${attempts}/${NO_ANSWER_THRESHOLD}`}
        </span>
        <span className="flex shrink-0 items-center gap-1" aria-hidden="true">
          {Array.from({ length: NO_ANSWER_THRESHOLD }, (_, index) => (
            <span key={index} className={`h-1.5 w-1.5 rounded-full ${index < attempts ? 'bg-amber-500' : 'bg-amber-100'}`} aria-hidden="true" />
          ))}
        </span>
        <span className="min-w-0 flex-1 text-[11px] leading-tight text-gray-500">
          {t('ניסיונות ללא מענה', 'unanswered attempts')}
          {left > 0 && !inTargetColumn && (
            <>{' · '}{t(`עוד ${left} ויעבור אוטומטית`, `${left} more and it moves automatically`)}</>
          )}
        </span>
      </div>

      {/* Without a "No Answer" column there is nothing to move to, and saying
          so here is the only place anybody would find that out. */}
      {!status && (
        <p className="mt-2 border-t border-amber-100 pt-2 text-[11px] text-gray-500">
          {t(
            'אין עמודת "אין מענה" בלוח — צור אותה בכפתור "הוסף סטטוס" כדי להפעיל את ההעברה',
            'No "No Answer" column on the board yet — create one with "Add Status" to switch the move on',
          )}
        </p>
      )}
      {inTargetColumn && status && (
        <p className="mt-2 flex items-center gap-1 border-t border-amber-100 pt-2 font-semibold text-amber-700">
          {t(`נמצא בעמודת "${status.label_he}"`, `Sitting in the "${status.label_en}" column`)}
        </p>
      )}

      {progress ? (
        <p className="mt-2 border-t border-amber-100 pt-2">
          {progress.status === 'active' ? (
            <>
              <strong>{t('מעקב וואטסאפ פעיל', 'WhatsApp follow-up running')}</strong>
              {' · '}{t(`${sentCount} מתוך ${steps.length} נשלחו`, `${sentCount} of ${steps.length} sent`)}
              {nextDate && <>{' · '}{t('הבא', 'next')} {nextDate.toLocaleDateString(lang === 'he' ? 'he-IL' : 'en-GB', { day: '2-digit', month: '2-digit', year: '2-digit' })}</>}
              {!nextStep && <>{' · '}{t('הושלם', 'finished')}</>}
            </>
          ) : (
            <span className="text-gray-500">{progress.status === 'paused' ? t('מעקב וואטסאפ מושהה', 'WhatsApp follow-up paused') : progress.status === 'done' ? t('מעקב וואטסאפ הסתיים', 'WhatsApp follow-up finished') : t('מעקב וואטסאפ הופסק', 'WhatsApp follow-up stopped')}</span>
          )}
        </p>
      ) : (
        !sequence && attempts >= NO_ANSWER_THRESHOLD && (
          <p className="mt-2 border-t border-amber-100 pt-2 text-gray-500">
            {t(
              'אין שרשרת מעקב מוגדרת — לכן לא נשלחו הודעות',
              'No follow-up chain is set up yet — so no messages have gone out',
            )}
          </p>
        )
      )}

      {canEdit && progress?.status === 'active' && onStopSequence && (
        <button
          onClick={async () => { setStopping(true); try { await onStopSequence(progress.id) } finally { setStopping(false) } }}
          disabled={stopping}
          className="mt-2 flex h-8 items-center gap-1 rounded-lg border border-gray-300 bg-surface px-3 text-xs font-semibold text-gray-600 transition-colors hover:border-gray-400 disabled:opacity-40"
        >
          {stopping ? <Loader2 size={12} className="animate-spin" /> : <X size={12} />}
          {t('הפסק מעקב', 'Stop follow-up')}
        </button>
      )}
    </div>
  </section>
}

// ─── Follow-up sequence panel ─────────────────────────────────────────────────

/**
 * The calls-and-WhatsApp follow-up for this one lead: put it on the chain,
 * answer the call that is due, hold the chain, pick it up again, or end it.
 *
 * Everything it does goes through src/lib/leadFollowUp.ts, which announces the
 * change; the page refetches on that announcement, so this panel keeps no copy
 * of its own to fall out of step.
 */
function FollowUpPanel({ lead, sequence, progress, tasks, statuses, archived, coldCall }: {
  coldCall: boolean
  lead: Lead
  sequence?: DbSequenceWithSteps
  progress?: DbLeadSequenceProgress
  tasks: DbLeadFollowUpTask[]
  statuses: DbLeadPipelineStatus[]
  archived: boolean
}) {
  const { t, lang } = useLang()
  const [busy, setBusy] = useState(false)
  const [confirmStart, setConfirmStart] = useState(false)
  const [callbackAt, setCallbackAt] = useState('')
  const [error, setError] = useState('')

  const chainTasks = progress ? tasks.filter(task => task.progress_id === progress.id) : []
  // A chain started by the old five-attempts rule has no calls of its own and
  // is left to the panel below, exactly as before.
  const withCalls = !!progress && chainTasks.length > 0
  const running = withCalls && progress!.status === 'active'
  const paused = withCalls && progress!.status === 'paused'
  const legacyRunning = !!progress && !withCalls && progress.status === 'active'
  const openChainTask = chainTasks.find(task => task.status === 'open')
  const callbacks = tasks.filter(task => task.progress_id === null && task.status === 'open')
  const confirmed = chainTasks.filter(task => task.status === 'done' && task.outcome === 'no_answer').length
  const steps = [...(sequence?.steps ?? [])].sort((a, b) => a.day - b.day)
  const leadRef = { id: lead.id, pipeline_status_id: lead.pipelineStatusId }
  const day = (iso: string) => new Date(iso).toLocaleDateString(lang === 'he' ? 'he-IL' : 'en-GB', { day: '2-digit', month: '2-digit', year: '2-digit' })

  const run = async (work: () => Promise<unknown>) => {
    if (busy) return
    setBusy(true)
    setError('')
    try { await work() }
    catch (err) { setError(err instanceof Error ? err.message : t('הפעולה נכשלה', 'That did not work')) }
    finally { setBusy(false); setConfirmStart(false) }
  }

  const outline = 'flex h-8 items-center gap-1 rounded-lg border border-gray-300 bg-surface px-3 text-xs font-semibold text-gray-600 transition-colors hover:border-gray-400 disabled:opacity-40'

  return <section className="space-y-2 border-t border-gray-100 pt-4">
    <h3 className="flex items-center gap-1.5 text-sm font-bold text-gray-800">
      <ListChecks size={14} className="text-primary" />
      {t('רצף מעקב — שיחות ווואטסאפ', 'Follow-up sequence — calls and WhatsApp')}
    </h3>

    {(running || paused) && (
      <div className="space-y-2 rounded-xl border border-gray-200 bg-white p-3">
        <p className="text-xs text-gray-600">
          <strong className={paused ? 'text-gray-600' : 'text-primary'}>{paused ? t('מושהה', 'Paused') : t('פעיל', 'Running')}</strong>
          {' · '}{t('התחיל', 'started')} {day(progress!.started_at)}
          {' · '}{t(`${confirmed} מתוך ${FOLLOW_UP_CALL_DAYS.length} שיחות אושרו ללא מענה`, `${confirmed} of ${FOLLOW_UP_CALL_DAYS.length} calls confirmed unanswered`)}
        </p>
        {running && openChainTask && <FollowUpTaskRow task={openChainTask} lead={leadRef} progress={progress} statuses={statuses} />}
        {running && !openChainTask && (
          <p className="text-[11px] text-gray-500">{t('כל השיחות בוצעו. הודעות הוואטסאפ שנותרו יישלחו במועדן.', 'All calls are done. The remaining WhatsApp messages go out on their days.')}</p>
        )}
        {paused && <p className="text-[11px] text-gray-500">{t('בזמן השהיה לא נשלחות הודעות ולא מוצגות תזכורות.', 'While paused, no messages are sent and no reminders are shown.')}</p>}
        <div className="flex flex-wrap gap-1.5">
          {running && <button onClick={() => void run(() => pauseFollowUp(progress!.id))} disabled={busy} className={outline}><Pause size={12} />{t('השהה', 'Pause')}</button>}
          {paused && <button onClick={() => void run(() => resumeFollowUp(progress!))} disabled={busy} className="flex h-8 items-center gap-1 rounded-lg bg-primary px-3 text-xs font-semibold text-white disabled:opacity-40"><Play size={12} />{t('המשך', 'Resume')}</button>}
          <button onClick={() => void run(() => stopFollowUp(progress!.id))} disabled={busy} className={outline}><X size={12} />{t('הסר מהרצף', 'Remove from sequence')}</button>
          {busy && <Loader2 size={14} className="animate-spin self-center text-primary" />}
        </div>
      </div>
    )}

    {/* The sequence is for people who asked to be contacted. A cold-call lead
        never did, so it is not offered one — only a callback, below. */}
    {!running && !paused && !legacyRunning && sequence && !archived && coldCall && (
      <p className="rounded-xl border border-gray-200 bg-white p-3 text-xs text-gray-500">
        {t('ליד משיחות קרות — הרצף מיועד ללידים נכנסים בלבד.', 'Cold-call lead — this sequence is for inbound leads only.')}
      </p>
    )}

    {!running && !paused && !legacyRunning && sequence && !archived && !coldCall && (
      <div className="rounded-xl border border-gray-200 bg-white p-3">
        {!confirmStart ? (
          <button onClick={() => setConfirmStart(true)} className="flex h-9 items-center gap-1.5 rounded-lg bg-primary px-3.5 text-xs font-semibold text-white transition-colors hover:bg-primary/90">
            <Play size={13} />{t('הוסף לרצף "לידים שלא עונים"', 'Add to the "Unresponsive leads" sequence')}
          </button>
        ) : (
          <div className="space-y-2">
            <p className="text-xs leading-relaxed text-gray-600">
              {t(
                `תיווצר משימת שיחה ראשונה להיום, ואחריה עוד ${FOLLOW_UP_CALL_DAYS.length - 1} שיחות (ימים ${FOLLOW_UP_CALL_DAYS.slice(1).join(', ')}) — כל אחת רק אחרי שאישרת את הקודמת.`,
                `A first call task is created for today, followed by ${FOLLOW_UP_CALL_DAYS.length - 1} more (days ${FOLLOW_UP_CALL_DAYS.slice(1).join(', ')}) — each only after you confirm the one before.`,
              )}
              {steps.length > 0 && <>{' '}{t(
                `הודעות וואטסאפ אוטומטיות: ${steps.map(step => `יום ${step.day}`).join(', ')}.`,
                `Automatic WhatsApp messages: ${steps.map(step => `day ${step.day}`).join(', ')}.`,
              )}</>}
            </p>
            <div className="flex gap-1.5">
              <button onClick={() => void run(() => startFollowUp(lead.id, sequence.id, progress))} disabled={busy} className="flex h-8 items-center gap-1 rounded-lg bg-primary px-3 text-xs font-semibold text-white disabled:opacity-40">
                {busy ? <Loader2 size={12} className="animate-spin" /> : <Check size={12} />}{t('התחל', 'Start')}
              </button>
              <button onClick={() => setConfirmStart(false)} disabled={busy} className="h-8 px-2 text-xs text-gray-500">{t('ביטול', 'Cancel')}</button>
            </div>
          </div>
        )}
      </div>
    )}

    {callbacks.map(task => <FollowUpTaskRow key={task.id} task={task} lead={leadRef} statuses={statuses} />)}

    {!archived && (
      <div className="flex flex-wrap items-center gap-2">
        <label className="text-xs font-semibold text-gray-500">{t('קבע שיחת חזרה', 'Schedule a callback')}</label>
        <input type="datetime-local" value={callbackAt} onChange={event => setCallbackAt(event.target.value)} className="h-8 rounded-lg border border-gray-200 bg-surface px-2 text-xs text-gray-700" />
        <button onClick={() => void run(async () => { await createCallback(lead.id, new Date(callbackAt).toISOString()); setCallbackAt('') })} disabled={busy || !callbackAt} className={outline}><Plus size={12} />{t('הוסף משימה', 'Add task')}</button>
      </div>
    )}

    {error && <p className="text-xs text-red-600">{error}</p>}
  </section>
}

// ─── Lead modal ───────────────────────────────────────────────────────────────

function LeadModal({ lead, onClose, onUpdate, onAddHistory, onDelete, canEdit, canDelete, statuses, noAnswerStatus, noAnswerSequence, sequenceProgress, onStopSequence, followUpTasks, followUpAvailable, coldCall }: {
  coldCall: boolean
  lead: Lead
  onClose: () => void
  onUpdate: (id: string, patch: Partial<Lead>) => Promise<void>
  onAddHistory: (id: string, kind: DbLeadHistory['kind'], body?: string, occurredAt?: string) => Promise<void>
  onDelete: (id: string) => Promise<void>
  canEdit: boolean
  canDelete: boolean
  statuses: DbLeadPipelineStatus[]
  /** The column the automation moves to, when one has been created. */
  noAnswerStatus?: DbLeadPipelineStatus
  /** The follow-up chain it starts, when one has been set up. */
  noAnswerSequence?: DbSequenceWithSteps
  /** This lead's own place in that chain, if it was ever enrolled. */
  sequenceProgress?: DbLeadSequenceProgress
  onStopSequence?: (progressId: string) => Promise<void>
  /** This lead's follow-up calls. Empty until it is put on the sequence. */
  followUpTasks: DbLeadFollowUpTask[]
  /** False until the follow-up table exists, which keeps the panel away entirely. */
  followUpAvailable: boolean
}) {
  const { t, lang } = useLang()
  const [tab,          setTab]          = useState<ModalTab>('details')
  const [followUpDate, setFollowUpDate] = useState(lead.followUpDate ?? '')
  const [followUpNote, setFollowUpNote] = useState(lead.followUpNote ?? '')
  const [tone,         setTone]         = useState<FollowUpTone>(lead.followUpTone ?? 'friendly')
  const [fupSaved,     setFupSaved]     = useState(false)
  const [detailFormAnswer, setDetailFormAnswer] = useState(lead.formAnswer)
  const [detailClientName, setDetailClientName] = useState(lead.clientName)
  const [detailDueAt, setDetailDueAt] = useState(lead.dueAt ? new Date(new Date(lead.dueAt).getTime() - new Date(lead.dueAt).getTimezoneOffset() * 60_000).toISOString().slice(0, 16) : '')
  const [detailsSaved, setDetailsSaved] = useState(false)
  const [saveError, setSaveError] = useState('')
  const [schedulingMeeting, setSchedulingMeeting] = useState(false)
  const [saving, setSaving] = useState<'details' | 'followup' | null>(null)
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const [deleteError, setDeleteError] = useState('')
  const modalPipeline = statuses.find(status => status.id === lead.pipelineStatusId)
  // The archived status is what "not relevant" means here: the board filters
  // it out of the columns and the Archive view keys off is_archived, so moving
  // a lead there takes it off the board without destroying any of its history.
  const archivedStatus = statuses.find(status => status.is_archived)
  const needsAttention = (modalPipeline?.legacy_status === 'meeting' || (!modalPipeline && lead.status === 'meeting_set')) && !!lead.dueAt && new Date(lead.dueAt).getTime() < Date.now()

  const persistPatch = async (patch: Partial<Lead>): Promise<boolean> => {
    try { await onUpdate(lead.id, patch); setSaveError(''); return true }
    catch (error) { setSaveError(error instanceof Error ? error.message : t('שמירת הליד נכשלה', 'Could not save lead')); return false }
  }

  const confirmMeeting = () => {
    if (!detailDueAt) return
    const dueAt = new Date(detailDueAt).toISOString()
    void persistPatch({ status: 'meeting_set', pipelineStatusId: statuses.find(item => item.legacy_status === 'meeting')?.id ?? lead.pipelineStatusId, dueAt, statusUpdatedAt: new Date().toISOString(), lastUpdate: new Date().toISOString().slice(0, 10) })
    setSchedulingMeeting(false)
  }

  const changePipelineStatus = (pipelineStatusId: string) => {
    const pipeline = statuses.find(item => item.id === pipelineStatusId)
    if (!pipeline) return
    const isMeetingStatus = pipeline.legacy_status === 'meeting'
    const mappedStatus = pipeline.legacy_status ? DB_STATUS_MAP[pipeline.legacy_status] : lead.status
    setSchedulingMeeting(false)
    if (isMeetingStatus && !detailDueAt) {
      setSchedulingMeeting(true)
      return
    }
    void persistPatch({
      pipelineStatusId,
      status: mappedStatus,
      ...(isMeetingStatus && detailDueAt ? { dueAt: new Date(detailDueAt).toISOString() } : {}),
      statusUpdatedAt: new Date().toISOString(),
      lastUpdate: new Date().toISOString(),
    })
    if (pipeline.legacy_status === 'followup') setTab('followup')
  }

  const handleDelete = async () => {
    if (!canDelete || deleting) return
    setDeleting(true)
    setDeleteError('')
    try {
      await onDelete(lead.id)
    } catch (error) {
      setDeleteError(error instanceof Error ? error.message : t('מחיקת הליד נכשלה', 'Could not delete lead'))
      setDeleting(false)
    }
  }

  const saveFollowUp = async () => {
    if (!canEdit || saving) return
    setSaving('followup')
    try {
      if (!await persistPatch({ followUpDate, followUpNote, followUpTone: tone })) return
      setFupSaved(true)
      setTimeout(() => setFupSaved(false), 2500)
    } finally {
      setSaving(null)
    }
  }

  const saveDetails = async () => {
    if (!canEdit || saving) return
    setSaving('details')
    try {
      if (!await persistPatch({ clientName: detailClientName, formAnswer: detailFormAnswer, dueAt: detailDueAt ? new Date(detailDueAt).toISOString() : null })) return
      setDetailsSaved(true)
      setTimeout(() => setDetailsSaved(false), 2000)
    } finally {
      setSaving(null)
    }
  }

  const MODAL_TABS: Array<{ id: ModalTab; label: string }> = [
    { id: 'details', label: t('פרטים', 'Details') },
    ...(lead.sheetRowKey?.startsWith('vcl:') ? [{ id: 'vcl' as const, label: 'VCL' }] : []),
    { id: 'whatsapp', label: 'WhatsApp'    },
    { id: 'followup', label: t('תזכורת חזרה', 'Follow-up reminder') },
  ]

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
      <div className="absolute inset-0 bg-black/40 backdrop-blur-sm" onClick={onClose} />
      <div className="relative bg-surface rounded-2xl shadow-2xl w-full max-w-4xl flex flex-col max-h-[88vh]">

        {/* Header */}
        <div className="flex items-start justify-between p-5 border-b border-gray-100 shrink-0">
          <div>
            <h2 className="text-base font-bold text-primary">{lead.name}</h2>
            <div className="flex items-center gap-2 mt-1.5 flex-wrap">
              <span className={`inline-flex items-center px-2 py-0.5 rounded-full text-xs font-medium ${SOURCE_COLOR[lead.source]}`}>
                {lead.source === 'Manual' ? (lead.imported ? '—' : t('ידני', 'Manual')) : lead.source}
              </span>
              <span className={`inline-flex items-center px-2 py-0.5 rounded-full text-xs font-medium ${leadCategoryColor(lead.formAnswer || LEAD_TYPE_LABEL[lead.leadType].en)}`}>
                {lead.formAnswer || t(LEAD_TYPE_LABEL[lead.leadType].he, LEAD_TYPE_LABEL[lead.leadType].en)}
              </span>
              {lead.inSequence && (
                <span className={`inline-flex items-center px-2 py-0.5 rounded-full text-xs font-medium ${SEQUENCE_COLOR[lead.leadType]}`}>
                  {t(SEQUENCE_LABEL[lead.leadType].he, SEQUENCE_LABEL[lead.leadType].en)}
                </span>
              )}
              {needsAttention && (
                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs font-medium bg-red-100 text-red-600">
                  <AlertTriangle size={10} />{t('ממתין לעדכון', 'Waiting for update')}
                </span>
              )}
            </div>
          </div>
          <button onClick={onClose} className="text-gray-400 hover:text-gray-600 transition-colors p-1 shrink-0 mt-0.5">
            <X size={18} />
          </button>
        </div>

        {/* Tabs */}
        <div className="flex border-b border-gray-100 shrink-0 px-5">
          {MODAL_TABS.map(t => (
            <button
              key={t.id}
              onClick={() => setTab(t.id)}
              className={`px-4 py-3 text-sm font-medium border-b-2 transition-all ${
                tab === t.id ? 'border-primary text-primary' : 'border-transparent text-gray-400 hover:text-gray-600'
              }`}
            >
              {t.label}
            </button>
          ))}
        </div>

        {/* Content */}
        <div className="overflow-y-auto flex-1 p-5">
          {needsAttention && (
            <div className="mb-3 flex items-start gap-3 rounded-xl border border-red-300 bg-red-50 px-4 py-3 text-red-700">
              <AlertTriangle size={20} className="mt-0.5 shrink-0" />
              <div><p className="text-sm font-bold">{t('הפגישה עברה — נדרש עדכון', 'Meeting passed — update required')}</p><p className="mt-0.5 text-xs">{t('עדכן את סטטוס הליד או קבע מועד חדש לפגישה.', 'Update the lead status or schedule a new meeting time.')}</p></div>
            </div>
          )}

          {/* ── פרטים ── */}
          {tab === 'details' && (
              <div className="space-y-2">

                {/* Contact */}
                <div className="space-y-2.5">
                  <p className="text-xs font-semibold text-gray-400 uppercase tracking-wide">{t('פרטי יצירת קשר', 'Contact details')}</p>
                  <div className="flex items-center gap-2.5 text-sm text-gray-700">
                    <Phone size={14} className="text-gray-400 shrink-0" />
                    <span dir="ltr">{lead.phone}</span>
                  </div>
                  <div className="flex items-center gap-2.5 text-sm text-gray-700">
                    <Mail size={14} className="text-gray-400 shrink-0" />
                    <span dir="ltr">{lead.email}</span>
                  </div>
                  <div className="grid gap-2 sm:grid-cols-3">
                    <div className="flex items-center gap-2 rounded-lg bg-gray-50 px-3 py-2 text-xs text-gray-600">
                      <Calendar size={14} className="shrink-0 text-gray-400" />
                      <span><strong className="block text-[10px] text-gray-400">{t('נוצר', 'Created')}</strong>{fmtDateTime(lead.entryDate, lang)}</span>
                    </div>
                    <div className="flex items-center gap-2 rounded-lg bg-gray-50 px-3 py-2 text-xs text-gray-600">
                      <Clock size={14} className="shrink-0 text-gray-400" />
                      <span><strong className="block text-[10px] text-gray-400">{t('תאריך ושעת יעד', 'Due date & time')}</strong>{lead.dueAt ? fmtDateTime(lead.dueAt, lang) : t('לא נקבע', 'Not set')}</span>
                    </div>
                    <div className="flex items-center gap-2 rounded-lg bg-gray-50 px-3 py-2 text-xs text-gray-600">
                      <RefreshCw size={14} className="shrink-0 text-gray-400" />
                      <span><strong className="block text-[10px] text-gray-400">{t('עדכון סטטוס אחרון', 'Last status update')}</strong>{fmtDateTime(lead.statusUpdatedAt, lang)}</span>
                    </div>
                  </div>
                  <div className="grid gap-2 sm:grid-cols-2">
                    <div className="rounded-lg bg-gray-50 px-3 py-2 text-xs text-gray-600"><strong className="block text-[10px] text-gray-400">{t('קמפיין', 'Campaign')}</strong>{lead.campaignName || '—'}</div>
                    <div className="rounded-lg bg-gray-50 px-3 py-2 text-xs text-gray-600"><strong className="block text-[10px] text-gray-400">{t('פלטפורמה', 'Platform')}</strong>{lead.source === 'Manual' ? (lead.imported ? '—' : t('ידני', 'Manual')) : lead.source}</div>
                  </div>
                </div>

                <div className="grid gap-3 sm:grid-cols-2">
                  <label className="text-xs font-semibold text-gray-500 sm:col-span-2">{t('תשובת הטופס / קטגוריה', 'Form answer / category')}
                    <input value={detailFormAnswer} onChange={e => setDetailFormAnswer(e.target.value)} disabled={!canEdit} className="mt-1.5 h-10 w-full rounded-lg border border-gray-200 bg-surface px-3 text-sm text-gray-700 outline-none focus:border-primary disabled:opacity-50" />
                  </label>
                  <label className="text-xs font-semibold text-gray-500 sm:col-span-2">{t('תאריך ושעת יעד', 'Due date and time')}
                    <input type="datetime-local" value={detailDueAt} onChange={e => setDetailDueAt(e.target.value)} disabled={!canEdit} className="mt-1.5 h-10 w-full rounded-lg border border-gray-200 bg-surface px-3 text-sm text-gray-700 outline-none focus:border-primary disabled:opacity-50" />
                  </label>
                  <label className="text-xs font-semibold text-gray-500 sm:col-span-2">{t('שם הלקוח', 'Customer name')}
                    <input value={detailClientName} onChange={e => setDetailClientName(e.target.value)} disabled={!canEdit} className="mt-1.5 h-10 w-full rounded-lg border border-gray-200 bg-surface px-3 text-sm text-gray-700 outline-none focus:border-primary disabled:opacity-50" />
                  </label>
                </div>

                <div>
                  <label className="mb-2 block text-xs font-semibold uppercase tracking-wide text-gray-400">{t('סטטוס צינור', 'Pipeline status')}</label>
                  <select value={lead.pipelineStatusId ?? ''} onChange={e => changePipelineStatus(e.target.value)} disabled={!canEdit}
                    className="h-10 w-full rounded-lg border border-gray-200 bg-surface px-3 text-sm text-gray-700 outline-none focus:border-primary disabled:opacity-50">
                    {statuses.map(status => (
                      <option key={status.id} value={status.id}>{t(status.label_he, status.label_en)}</option>
                    ))}
                  </select>
                </div>

                {schedulingMeeting && (
                  <div className="rounded-xl border border-blue-200 bg-blue-50 p-3">
                    <p className="mb-2 text-xs font-semibold text-blue-700">{t('בחר תאריך ושעה לפגישה', 'Select meeting date and time')}</p>
                    <div className="flex flex-wrap items-center gap-2">
                      <input type="datetime-local" value={detailDueAt} onChange={e => setDetailDueAt(e.target.value)} className="h-9 min-w-[220px] flex-1 rounded-lg border border-blue-200 bg-surface px-3 text-sm" />
                      <button onClick={() => setSchedulingMeeting(false)} className="h-9 px-3 text-sm text-gray-500">{t('ביטול', 'Cancel')}</button>
                      <button onClick={confirmMeeting} disabled={!detailDueAt} className="h-9 rounded-lg bg-primary px-4 text-sm font-semibold text-white disabled:opacity-40">{t('אשר פגישה', 'Confirm meeting')}</button>
                    </div>
                  </div>
                )}

              </div>
          )}

          {tab === 'details' && canEdit && followUpAvailable && (
            <FollowUpPanel
              lead={lead}
              sequence={noAnswerSequence}
              progress={sequenceProgress}
              tasks={followUpTasks}
              statuses={statuses}
              coldCall={coldCall}
              archived={!!archivedStatus && lead.pipelineStatusId === archivedStatus.id}
            />
          )}
          {tab === 'details' && (
            <NoAnswerPanel
              lead={lead}
              status={noAnswerStatus}
              sequence={noAnswerSequence}
              progress={sequenceProgress}
              canEdit={canEdit}
              onStopSequence={onStopSequence}
            />
          )}
          {tab === 'details' && <LeadHistoryPanel entries={lead.history} canEdit={canEdit} onAdd={(kind, body, occurredAt) => onAddHistory(lead.id, kind, body, occurredAt)} onNotRelevant={canEdit && archivedStatus && lead.pipelineStatusId !== archivedStatus.id ? () => changePipelineStatus(archivedStatus.id) : undefined} />}
          {tab === 'vcl' && lead.sheetRowKey && <VclLeadPanel leadKey={lead.sheetRowKey.slice(4)} />}
          {/* ── WhatsApp ── */}
          {tab === 'whatsapp' && (
            <div>
              <p className="text-xs text-gray-400 text-center mb-4">{t('היסטוריית שיחה עם ', 'Conversation history with ')}{lead.name}</p>
              <div className="space-y-2" dir="ltr">
                {lead.chat.map((msg, i) => (
                  <div key={i} className={`flex ${msg.from === 'us' ? 'justify-end' : 'justify-start'}`}>
                    <div
                      className={`max-w-[80%] px-3.5 py-2 rounded-2xl text-sm leading-relaxed ${
                        msg.from === 'us'
                          ? 'bg-primary text-white rounded-bl-sm'
                          : 'bg-gray-100 text-gray-800 rounded-br-sm'
                      }`}
                      dir="rtl"
                    >
                      <p>{msg.text}</p>
                      <div className={`flex items-center gap-1 mt-1 ${msg.from === 'us' ? 'justify-end' : 'justify-start'}`}>
                        <span className={`text-xs ${msg.from === 'us' ? 'text-white/60' : 'text-gray-400'}`}>{msg.time}</span>
                        {msg.from === 'us' && <CheckCheck size={12} className="text-white/60" />}
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* ── Follow-up ── */}
          {tab === 'followup' && (
            <div className="space-y-2">
              <div>
                <label className="block text-xs font-semibold text-gray-400 uppercase tracking-wide mb-2">{t('תאריך חזרה', 'Follow-up date')}</label>
                <input
                  type="date"
                  value={followUpDate}
                  onChange={e => setFollowUpDate(e.target.value)}
                  min={new Date().toISOString().slice(0, 10)}
                  className="w-full border border-gray-200 rounded-xl px-4 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-primary/20 focus:border-primary"
                  dir="ltr"
                />
              </div>
              <div>
                <label className="block text-xs font-semibold text-gray-400 uppercase tracking-wide mb-2">{t('הערת הקשר לבוט', 'Context note for the bot')}</label>
                <textarea
                  value={followUpNote}
                  onChange={e => setFollowUpNote(e.target.value)}
                  rows={3}
                  placeholder={t('מה לאמר כשמתקשרים בחזרה? הבוט ישתמש בהערה זו.', 'What should be said when following up? The bot will use this note.')}
                  className="w-full border border-gray-200 rounded-xl px-4 py-3 text-sm resize-none focus:outline-none focus:ring-2 focus:ring-primary/20 focus:border-primary leading-relaxed"
                />
              </div>
              <div>
                <label className="block text-xs font-semibold text-gray-400 uppercase tracking-wide mb-2">{t('טון הפנייה', 'Message tone')}</label>
                <div className="flex gap-2">
                  {TONE_OPTIONS.map(opt => (
                    <button
                      key={opt.value}
                      onClick={() => setTone(opt.value)}
                      className={`flex-1 py-2 px-3 rounded-xl text-sm font-medium transition-all border ${
                        tone === opt.value
                          ? 'bg-primary text-white border-primary'
                          : 'border-gray-200 text-gray-600 hover:border-primary/40 hover:bg-primary/5'
                      }`}
                    >
                      {t(opt.labelHe, opt.labelEn)}
                    </button>
                  ))}
                </div>
              </div>
            </div>
          )}
        </div>
        {saveError && <p className="px-5 py-2 text-xs text-red-600">{saveError}</p>}
        <div className="flex shrink-0 items-center gap-2 border-t border-gray-100 bg-surface px-5 py-3">
          {canDelete && <button onClick={() => { setDeleteError(''); setConfirmDelete(true) }} className="flex h-9 items-center gap-1.5 rounded-lg px-3 text-sm font-semibold text-red-600 transition-colors hover:bg-red-50"><Trash2 size={14} />{t('מחק ליד', 'Delete lead')}</button>}
          <div className="ms-auto flex items-center gap-2">
            <button onClick={onClose} className="h-9 px-3 text-sm text-gray-500">{t('סגור', 'Close')}</button>
            {tab === 'details' && canEdit && <button onClick={() => void saveDetails()} disabled={saving !== null} className="h-9 rounded-lg bg-primary px-4 text-sm font-semibold text-white disabled:cursor-not-allowed disabled:opacity-50">{saving === 'details' ? t('שומר...', 'Saving...') : detailsSaved ? t('נשמר', 'Saved') : t('שמור פרטים', 'Save details')}</button>}
            {tab === 'followup' && canEdit && <button onClick={() => void saveFollowUp()} disabled={saving !== null} className="h-9 rounded-lg bg-primary px-4 text-sm font-semibold text-white disabled:cursor-not-allowed disabled:opacity-50">{saving === 'followup' ? t('שומר...', 'Saving...') : fupSaved ? t('נשמר!', 'Saved!') : t('שמור תזכורת', 'Save reminder')}</button>}
          </div>
        </div>
      </div>
      {confirmDelete && (
        <div className="absolute inset-0 z-10 flex items-center justify-center p-4">
          <button className="absolute inset-0 bg-black/50 backdrop-blur-[1px]" onClick={() => !deleting && setConfirmDelete(false)} aria-label={t('ביטול', 'Cancel')} />
          <div className="relative w-full max-w-sm rounded-2xl border border-gray-100 bg-surface p-5 shadow-2xl">
            <div className="mb-4 flex h-11 w-11 items-center justify-center rounded-xl bg-red-100 text-red-600"><Trash2 size={20} /></div>
            <h3 className="text-base font-bold text-gray-800">{t('למחוק את הליד?', 'Delete this lead?')}</h3>
            <p className="mt-1.5 text-sm leading-6 text-gray-500">{t('פעולה זו תמחק לצמיתות את', 'This will permanently delete')} <strong className="text-gray-700">{lead.name}</strong>. {t('לא ניתן לבטל פעולה זו.', 'This action cannot be undone.')}</p>
            {deleteError && <p className="mt-3 rounded-lg bg-red-50 px-3 py-2 text-xs text-red-600">{deleteError}</p>}
            <div className="mt-5 flex justify-end gap-2 border-t border-gray-100 pt-4">
              <button onClick={() => setConfirmDelete(false)} disabled={deleting} className="h-9 rounded-lg border border-gray-200 px-4 text-sm font-medium text-gray-600 disabled:opacity-50">{t('ביטול', 'Cancel')}</button>
              <button onClick={() => void handleDelete()} disabled={deleting} className="flex h-9 items-center gap-1.5 rounded-lg bg-red-600 px-4 text-sm font-semibold text-white transition-colors hover:bg-red-700 disabled:cursor-not-allowed disabled:opacity-50">{deleting ? <Loader2 size={14} className="animate-spin" /> : <Trash2 size={14} />}{deleting ? t('מוחק...', 'Deleting...') : t('מחק לצמיתות', 'Delete permanently')}</button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}

// ─── Archive view ─────────────────────────────────────────────────────────────

function ArchiveView({ leads, onLeadClick }: { leads: Lead[]; onLeadClick: (l: Lead) => void }) {
  const { t, lang } = useLang()
  if (leads.length === 0) {
    return (
      <div className="flex flex-col items-center justify-center py-16 text-center bg-surface rounded-2xl border border-gray-100 shadow-sm">
        <p className="text-3xl mb-3">📭</p>
        <p className="text-sm text-gray-400">{t('אין לידים בארכיב', 'No archived leads')}</p>
      </div>
    )
  }
  return (
    <div className="bg-surface rounded-2xl border border-gray-100 shadow-sm overflow-hidden">
      <div className="overflow-x-auto">
        <table className="w-full text-sm">
          <thead>
            <tr className="border-b border-gray-100 bg-gray-50/60">
              {[t('שם', 'Name'), t('טלפון', 'Phone'), t('מקור', 'Source'), t('סוג', 'Type'), t('נכנס', 'Added'), t('הערה', 'Note')].map(h => (
                <th key={h} className="text-right text-xs font-medium text-gray-400 px-4 py-3 whitespace-nowrap">{h}</th>
              ))}
            </tr>
          </thead>
          <tbody className="divide-y divide-gray-50">
            {leads.map(lead => (
              <tr key={lead.id} onClick={() => onLeadClick(lead)} className="hover:bg-gray-50/50 cursor-pointer transition-colors">
                <td className="px-4 py-3">
                  <div className="flex items-center gap-2">
                    <div className="w-7 h-7 rounded-lg bg-gray-100 flex items-center justify-center text-gray-500 text-xs font-bold shrink-0">
                      {lead.name[0]}
                    </div>
                    <span className="font-medium text-gray-700">{lead.name}</span>
                  </div>
                </td>
                <td className="px-4 py-3 text-xs text-gray-400" dir="ltr">{lead.phone}</td>
                <td className="px-4 py-3">
                  <span className={`inline-flex items-center px-2 py-0.5 rounded-full text-xs font-medium ${SOURCE_COLOR[lead.source]}`}>
                    {lead.source === 'Manual' ? (lead.imported ? '—' : t('ידני', 'Manual')) : lead.source}
                  </span>
                </td>
                <td className="px-4 py-3">
                  <span className={`inline-flex items-center px-2 py-0.5 rounded-full text-xs font-medium ${leadCategoryColor(lead.formAnswer || LEAD_TYPE_LABEL[lead.leadType].en)}`}>
                    {lead.formAnswer || t(LEAD_TYPE_LABEL[lead.leadType].he, LEAD_TYPE_LABEL[lead.leadType].en)}
                  </span>
                </td>
                <td className="px-4 py-3 text-xs text-gray-400 whitespace-nowrap">{fmtDateTime(lead.entryDate, lang)}</td>
                <td className="px-4 py-3 text-xs text-gray-500 max-w-xs truncate">{lead.history.filter(entry => entry.kind === 'note').at(-1)?.body || lead.notes || '—'}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  )
}

// ─── Main export ──────────────────────────────────────────────────────────────


export function Leads() {
  const { t } = useLang()
  const canEdit = useCan('leads', 'edit')
  const canDeleteStatuses = useCan('leads', 'full')
  const [leads,        setLeads]        = useState<Lead[]>([])
  const [loading,      setLoading]      = useState(true)
  const [fetchError,   setFetchError]   = useState<string | null>(null)
  const [view, setView] = useState<'kanban' | 'calendar' | 'archive'>('calendar')
  const [selectedLead, setSelectedLead] = useState<Lead | null>(null)
  // Kept current for the focus listener, which is registered once at mount.
  const leadsRef = useRef<Lead[]>([])
  const noticeTimerRef = useRef<number | null>(null)
  const [statuses, setStatuses] = useState<DbLeadPipelineStatus[]>([])
  const [googleCalendars, setGoogleCalendars] = useState<DbGoogleCalendar[]>([])
  const [googleEvents, setGoogleEvents] = useState<DbGoogleCalendarEvent[]>([])
  const [addingStatus, setAddingStatus] = useState(false)
  const [addingLead, setAddingLead] = useState(false)
  const [deletingStatus, setDeletingStatus] = useState<DbLeadPipelineStatus | null>(null)
  const [editingStatus, setEditingStatus] = useState<DbLeadPipelineStatus | null>(null)
  const [statusOrderError, setStatusOrderError] = useState('')
  const [reorderingStatus, setReorderingStatus] = useState(false)
  const [leadQuery, setLeadQuery] = useState('')
  const [leadStatusFilter, setLeadStatusFilter] = useState('all')
  const [leadSourceFilter, setLeadSourceFilter] = useState('all')
  const [leadCategoryFilter, setLeadCategoryFilter] = useState('all')
  const [campaignFilter, setCampaignFilter] = useState('all')
  const [clientFilter, setClientFilter] = useState('all')
  const [entryDateFilter, setEntryDateFilter] = useState('')
  const [callDateFilter, setCallDateFilter] = useState('')
  const [attemptFilter, setAttemptFilter] = useState('')
  const [leadSort, setLeadSort] = useState<'entry_desc' | 'entry_asc' | 'call_desc' | 'call_asc'>('entry_desc')
  const [attentionOnly, setAttentionOnly] = useState(false)
  const [syncingSheet, setSyncingSheet] = useState(false)
  const [sheetSyncResult, setSheetSyncResult] = useState<GoogleSheetSyncResult | null>(null)
  const [sheetSyncError, setSheetSyncError] = useState('')
  const [sheetSyncedAt, setSheetSyncedAt] = useState<Date | null>(null)
  const [sheetConfigured, setSheetConfigured] = useState(false)
  const [coldConfigured, setColdConfigured] = useState(false)
  const [coldKeyPrefix, setColdKeyPrefix] = useState('')
  const [syncingCold, setSyncingCold] = useState(false)
  const [clockNow, setClockNow] = useState(() => Date.now())
  const [statsRange, setStatsRange] = useState<StatsRange>('all')
  // The follow-up chains and where each lead stands in one. Loaded alongside
  // the leads so the automation below can decide without a round trip, and so
  // the lead dialog can show a chain that is already running.
  const [sequences, setSequences] = useState<DbSequenceWithSteps[]>([])
  const [sequenceProgress, setSequenceProgress] = useState<DbLeadSequenceProgress[]>([])
  // The tile above the board. Shown after EVERY unanswered attempt, not only
  // the one that moves the lead, so the count is visible without opening the
  // card again.
  const [noAnswerNotice, setNoAnswerNotice] = useState<NoAnswerNotice | null>(null)
  // Follow-up calls. `followUpAvailable` stays false while the table is not
  // there, and with it every piece of the follow-up screen stays hidden.
  const [followUpTasks, setFollowUpTasks] = useState<DbLeadFollowUpTask[]>([])
  const [followUpAvailable, setFollowUpAvailable] = useState(false)
  const { profile } = useAuth()
  useEffect(() => { const interval = window.setInterval(() => setClockNow(Date.now()), 60_000); return () => window.clearInterval(interval) }, [])

  const load = async (showLoading = true) => {
    if (showLoading) setLoading(true)
    setFetchError(null)
    try {
      // The two new reads are additive and failure-tolerant on purpose: a
      // leads board that cannot read the follow-up chains must still load the
      // leads, so neither of them can break this screen.
      const [rows, pipelineStatuses, history, chains, progress, followUps, calendars, calendarEvents] = await Promise.all([
        getAllLeads(),
        getLeadPipelineStatuses(),
        getLeadHistory(),
        getSequences().catch(() => [] as DbSequenceWithSteps[]),
        getLeadSequenceProgress().catch(() => [] as DbLeadSequenceProgress[]),
        getFollowUpTasks().then(tasks => ({ available: true, tasks })).catch(() => ({ available: false, tasks: [] as DbLeadFollowUpTask[] })),
        getGoogleCalendars().catch(() => [] as DbGoogleCalendar[]),
        getGoogleCalendarEvents().catch(() => [] as DbGoogleCalendarEvent[]),
      ])
      const byLead = new Map<string, DbLeadHistory[]>()
      history.forEach(entry => byLead.set(entry.lead_id, [...(byLead.get(entry.lead_id) ?? []), entry]))
      const fresh = rows.map(row => ({ ...dbLeadToLead(row), history: byLead.get(row.id) ?? [] }))
      setLeads(fresh)
      // An open dialog has to follow the refreshed row, or it keeps showing the
      // state from when the page loaded.
      setSelectedLead(prev => prev ? fresh.find(lead => lead.id === prev.id) ?? prev : null)
      setStatuses(pipelineStatuses)
      setSequences(chains)
      setSequenceProgress(progress)
      setFollowUpTasks(followUps.tasks)
      setFollowUpAvailable(followUps.available)
      setGoogleCalendars(calendars)
      setGoogleEvents(calendarEvents)
    } catch (err) {
      setFetchError(err instanceof Error ? err.message : t('שגיאה בטעינת לידים', 'Failed to load leads'))
    } finally {
      if (showLoading) setLoading(false)
    }
  }

  useEffect(() => { leadsRef.current = leads }, [leads])

  useEffect(() => { void load() }, [])

  // The board is worked by more than one person at a time, and this page used
  // to load once and never look again: a lead someone else had already called
  // still showed as untouched, and a note written after the page loaded was
  // invisible until a manual reload. Coming back to the tab refetches, at most
  // once every 30 seconds so switching windows is not a storm of requests.
  useEffect(() => {
    let lastRefresh = Date.now()
    const refreshIfStale = () => {
      if (document.visibilityState !== 'visible') return
      if (Date.now() - lastRefresh < 30_000) return
      lastRefresh = Date.now()
      void load(false)
    }
    window.addEventListener('focus', refreshIfStale)
    document.addEventListener('visibilitychange', refreshIfStale)
    return () => {
      window.removeEventListener('focus', refreshIfStale)
      document.removeEventListener('visibilitychange', refreshIfStale)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // A follow-up call was answered, moved or cancelled — here or in the reminder
  // in the top bar. Either way the board is refetched rather than patched.
  useEffect(() => {
    const refetch = () => { void load(false) }
    window.addEventListener(FOLLOW_UP_CHANGED_EVENT, refetch)
    return () => window.removeEventListener(FOLLOW_UP_CHANGED_EVENT, refetch)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // The header search navigates here with a lead id. Two paths, same as the
  // task deep link in Work: sessionStorage for the case where this page is
  // mounting now, and the event for when it is already the page on screen.
  useEffect(() => {
    if (!leads.length) return
    const requested = takeLeadFocus()
    if (!requested) return
    const lead = leads.find(item => item.id === requested)
    if (lead) setSelectedLead(lead)
  }, [leads])

  useEffect(() => {
    function onLeadFocusRequested(event: Event) {
      const requested = (event as CustomEvent<string>).detail
      takeLeadFocus()
      const lead = leadsRef.current.find(item => item.id === requested)
      if (lead) setSelectedLead(lead)
    }
    window.addEventListener(LEAD_FOCUS_EVENT, onLeadFocusRequested)
    return () => window.removeEventListener(LEAD_FOCUS_EVENT, onLeadFocusRequested)
  }, [])
  useEffect(() => {
    // Not gated on canDeleteStatuses: the sync buttons are (where they are
    // rendered), but every member sees the counters that need keyPrefix.
    void getGoogleSheetSyncStatus()
      .then(status => {
        setSheetConfigured(status.configured)
        setColdConfigured(status.coldCall?.configured === true)
        setColdKeyPrefix(status.coldCall?.keyPrefix ?? '')
      })
      .catch(() => { setSheetConfigured(false); setColdConfigured(false) })
  }, [])

  const handleSheetSync = async () => {
    if (syncingSheet) return
    setSyncingSheet(true)
    setSheetSyncError('')
    try {
      const result = await syncGoogleSheetLeads()
      setSheetSyncResult(result)
      setSheetSyncedAt(new Date())
      await load(false)
    } catch (error) {
      setSheetSyncResult(null)
      setSheetSyncError(error instanceof Error ? error.message : t('סנכרון Google Sheets נכשל', 'Google Sheets sync failed'))
    } finally {
      setSyncingSheet(false)
    }
  }

  // The cold-call sheet is a separate research list whose rows land in the
  // `cold call` pipeline status. Same permission gate and the same result
  // banner as the lead-form sheet above; only the endpoint differs.
  const handleColdSync = async () => {
    if (syncingCold) return
    setSyncingCold(true)
    setSheetSyncError('')
    try {
      const result = await syncColdCallLeads()
      setSheetSyncResult(result)
      setSheetSyncedAt(new Date())
      await load(false)
    } catch (error) {
      setSheetSyncResult(null)
      setSheetSyncError(error instanceof Error ? error.message : t('סנכרון שיחות קרות נכשל', 'Cold-call sheet sync failed'))
    } finally {
      setSyncingCold(false)
    }
  }

  const pipelineFor = (lead: Lead) => statuses.find(status => status.id === lead.pipelineStatusId)
  const hasLegacyStatus = (lead: Lead, status: DbLead['status']) =>
    pipelineFor(lead)?.legacy_status === status || (!pipelineFor(lead) && UI_STATUS_MAP[lead.status] === status)
  const isArchivedLead = (lead: Lead) => pipelineFor(lead)?.is_archived || hasLegacyStatus(lead, 'irrelevant')
  const isPendingMeeting = (lead: Lead) => hasLegacyStatus(lead, 'meeting')
  const isOverdueMeeting = (lead: Lead) => isPendingMeeting(lead) && !!lead.dueAt && new Date(lead.dueAt).getTime() < Date.now()

  const archived = leads.filter(isArchivedLead)
  const categoryOptions = Array.from(new Set(leads.map(lead => lead.formAnswer || LEAD_TYPE_LABEL[lead.leadType].en).filter(Boolean))).sort()
  const campaignOptions = Array.from(new Set(leads.map(lead => lead.campaignName).filter(Boolean))).sort()
  const clientOptions = Array.from(new Set(leads.map(lead => lead.clientName).filter(Boolean))).sort()
  const normalizedLeadQuery = leadQuery.trim().toLowerCase()
  const filteredBoardLeads = leads.filter(lead => {
    const category = lead.formAnswer || LEAD_TYPE_LABEL[lead.leadType].en
    if (normalizedLeadQuery && !(lead.name + ' ' + lead.phone + ' ' + lead.email).toLowerCase().includes(normalizedLeadQuery)) return false
    if (leadStatusFilter !== 'all' && lead.pipelineStatusId !== leadStatusFilter) return false
    if (leadSourceFilter !== 'all' && lead.source !== leadSourceFilter) return false
    if (leadCategoryFilter !== 'all' && category !== leadCategoryFilter) return false
    if (campaignFilter !== 'all' && lead.campaignName !== campaignFilter) return false
    if (clientFilter !== 'all' && lead.clientName !== clientFilter) return false
    if (entryDateFilter && new Date(lead.entryDate).toLocaleDateString('en-CA') !== entryDateFilter) return false
    if (callDateFilter && !lead.history.some(entry => entry.kind === 'completed_call' && new Date(entry.occurred_at).toLocaleDateString('en-CA') === callDateFilter)) return false
    if (attemptFilter !== '' && lead.history.filter(entry => entry.kind === 'no_answer').length < Number(attemptFilter)) return false
    if (attentionOnly && !isOverdueMeeting(lead) && !isStale(lead)) return false
    return true
  })
  filteredBoardLeads.sort((a, b) => {
    const latestCall = (lead: Lead) => lead.history.filter(entry => entry.kind === 'completed_call').map(entry => entry.occurred_at).sort().at(-1) ?? ''
    const left = leadSort.startsWith('call') ? latestCall(a) : a.entryDate
    const right = leadSort.startsWith('call') ? latestCall(b) : b.entryDate
    if (leadSort.startsWith('call') && !left) return right ? 1 : 0
    if (leadSort.startsWith('call') && !right) return -1
    return leadSort.endsWith('asc') ? left.localeCompare(right) : right.localeCompare(left)
  })
  const boardFiltersActive = Boolean(leadQuery || leadStatusFilter !== 'all' || leadSourceFilter !== 'all' || leadCategoryFilter !== 'all' || campaignFilter !== 'all' || clientFilter !== 'all' || entryDateFilter || callDateFilter || attemptFilter !== '' || attentionOnly || leadSort !== 'entry_desc')

  const activeLeads = leads.filter(lead => !isArchivedLead(lead))
  const statsRangeBounds = getStatsRangeBounds(statsRange, clockNow)
  const countHistory = (kind: DbLeadHistory['kind']) =>
    activeLeads.reduce((total, lead) => total + lead.history.filter(entry => entry.kind === kind && isWithinStatsRange(entry.occurred_at, statsRangeBounds)).length, 0)
  // The archived status is the single source of "not relevant" — the board
  // filters it out of the columns, so without a counter it is invisible.
  const coldCallStatus = statuses.find(status => (status.label_en || '').trim().toLowerCase() === 'cold call'
    || (status.label_he || '').trim().toLowerCase() === 'cold call')
  // Archiving overwrites pipeline_status_id, so after the fact only the row
  // key still says where a lead came from — every cold-call row carries the
  // cold sheet's prefix. One sitting in the cold-call column counts too, so
  // a hand-added one is attributed correctly until it is archived.
  const isColdCallLead = (lead: Lead) =>
    (coldKeyPrefix !== '' && (lead.sheetRowKey ?? '').startsWith(coldKeyPrefix))
    || (coldCallStatus !== undefined && lead.pipelineStatusId === coldCallStatus.id)
  const stats = {
    active: activeLeads.length,
    notRelevantLeads: archived.filter(lead => !isColdCallLead(lead)).length,
    notRelevantCold: archived.filter(isColdCallLead).length,
    coldCall: coldCallStatus ? leads.filter(lead => lead.pipelineStatusId === coldCallStatus.id).length : 0,
    newToday: activeLeads.filter(lead => new Date(lead.entryDate).toDateString() === new Date().toDateString()).length,
    meetings: activeLeads.filter(lead => !!lead.dueAt && new Date(lead.dueAt).getTime() >= clockNow).length,
    completedCalls: countHistory('completed_call'),
    noAnswerAttempts: countHistory('no_answer'),
  }

  const handleUpdate = async (id: string, patch: Partial<Lead>) => {
    if (!canEdit) return
    const applySaved = (saved: DbLead) => {
      const merge = (lead: Lead) => lead.id === id ? { ...lead, ...dbLeadToLead(saved), history: lead.history } : lead
      setLeads(prev => prev.map(merge))
      setSelectedLead(prev => prev ? merge(prev) : null)
    }
      if (patch.status === 'archived') {
        applySaved(await dbUpdateLead(id, { status: 'irrelevant', ...(patch.pipelineStatusId !== undefined ? { pipeline_status_id: patch.pipelineStatusId } : {}) }))
        return
      }
      type DbPatch = Parameters<typeof dbUpdateLead>[1]
      const dbPatch: DbPatch = {}
      if (patch.status      !== undefined) dbPatch.status         = UI_STATUS_MAP[patch.status]
      if (patch.pipelineStatusId !== undefined) dbPatch.pipeline_status_id = patch.pipelineStatusId
      if (patch.leadType    !== undefined) dbPatch.lead_type      = patch.leadType
      if (patch.followUpDate !== undefined) dbPatch.follow_up_date = patch.followUpDate ?? null
      if (patch.followUpNote !== undefined) dbPatch.follow_up_note = patch.followUpNote ?? null
      if (patch.followUpTone !== undefined) dbPatch.follow_up_tone = patch.followUpTone ?? null
      if (patch.formAnswer !== undefined) dbPatch.form_answer = patch.formAnswer || null
      if (patch.clientName !== undefined) dbPatch.client_name = patch.clientName || null
      if (patch.dueAt !== undefined) dbPatch.due_at = patch.dueAt
      if (Object.keys(dbPatch).length > 0) applySaved(await dbUpdateLead(id, dbPatch))
  }


  const handleAddHistory = async (id: string, kind: DbLeadHistory['kind'], body?: string, occurredAt?: string) => {
    const entry = await addLeadHistory({ lead_id: id, kind, ...(body ? { body } : {}), ...(occurredAt ? { occurred_at: occurredAt } : {}) })
    const append = (lead: Lead) => lead.id === id ? { ...lead, history: [...lead.history, entry] } : lead
    setLeads(prev => prev.map(append))
    setSelectedLead(prev => prev ? append(prev) : null)
    if (kind === 'no_answer') await runNoAnswerAutomation(id, [...(leadsRef.current.find(lead => lead.id === id)?.history ?? []), entry])
    if (kind === 'no_answer') await confirmOpenCallUnanswered(id)
  }

  /**
   * The "No Answer" button in the history panel is the same fact as answering
   * the open call task with "No Answer", so it closes that task too — once,
   * with the attempt already written above — instead of leaving the reminder
   * asking about a call that has just been logged. A lead with no open task,
   * which is every lead that is not on the sequence, is untouched.
   */
  const confirmOpenCallUnanswered = async (id: string) => {
    if (!canEdit) return
    const lead = leadsRef.current.find(item => item.id === id)
    const pausedIds = new Set(sequenceProgress.filter(row => row.status === 'paused').map(row => row.id))
    const task = followUpTasks
      .filter(item => item.lead_id === id && item.status === 'open' && !pausedIds.has(item.progress_id ?? ''))
      .sort((a, b) => a.due_at.localeCompare(b.due_at))[0]
    if (!lead || !task) return
    try {
      await completeFollowUpTask({
        task,
        outcome: 'no_answer',
        progress: sequenceProgress.find(row => row.id === task.progress_id),
        statuses,
        lead: { id, pipeline_status_id: lead.pipelineStatusId },
        userId: profile?.id ?? null,
        lang: t('he', 'en') as 'he' | 'en',
        historyAlreadyRecorded: true,
      })
    } catch (err) {
      console.error('Could not close the follow-up call task:', err)
    }
  }

  /**
   * The unanswered-call automation, run only right after an attempt was just
   * recorded — never as a sweep over existing rows, so deploying this moves
   * nothing by itself. Every step is optional and silent when its piece is not
   * set up yet: no "No Answer" column means no move, no "no_answer" sequence
   * means no chain, and a failure in either is swallowed so that recording the
   * attempt itself — the thing the agent actually did — always stands.
   */
  const runNoAnswerAutomation = async (id: string, history: DbLeadHistory[]) => {
    const attempts = countNoAnswer(history)
    const lead = leadsRef.current.find(item => item.id === id)
    if (!lead) return
    const target = findNoAnswerStatus(statuses)
    const current = statuses.find(status => status.id === lead.pipelineStatusId)
    const atThreshold = reachedThreshold(attempts)
    const moving = !!target && atThreshold && canEdit && mayAutoMove(current, target)

    // The tile goes up for every attempt, including the ones still counting.
    setNoAnswerNotice({
      name: lead.name,
      attempts,
      moved: moving,
      ...(moving ? { statusLabel: t(target!.label_he, target!.label_en) } : {}),
      ...(atThreshold && !moving && current ? { heldIn: t(current.label_he, current.label_en) } : {}),
    })
    if (noticeTimerRef.current) window.clearTimeout(noticeTimerRef.current)
    noticeTimerRef.current = window.setTimeout(() => setNoAnswerNotice(null), moving ? 10_000 : 6000)

    if (!canEdit || !atThreshold) return

    try {
      if (moving && target) {
        await handleUpdate(id, {
          pipelineStatusId: target.id,
          statusUpdatedAt: new Date().toISOString(),
          lastUpdate: new Date().toISOString(),
        })
        // Why the lead suddenly changed column, written where whoever opens it
        // will look. Without this the move reads as somebody else's edit.
        const note = await addLeadHistory({
          lead_id: id,
          kind: 'note',
          body: t(
            `הועבר אוטומטית ל"${target.label_he}" לאחר ${attempts} ניסיונות ללא מענה`,
            `Moved automatically to "${target.label_en}" after ${attempts} unanswered attempts`,
          ),
        })
        const append = (item: Lead) => item.id === id ? { ...item, history: [...item.history, note] } : item
        setLeads(prev => prev.map(append))
        setSelectedLead(prev => prev ? append(prev) : null)
      }

      // No chain is started here. The client's rule: a sequence begins only
      // when a person starts it from the lead's own dialog — never by itself,
      // and so never for a cold-call lead who merely did not pick up.
    } catch (err) {
      console.error('No-answer automation failed:', err)
    }
  }

  const handleStopSequence = async (progressId: string) => {
    const stopped = await stopFollowUp(progressId)
    setSequenceProgress(prev => prev.map(row => row.id === progressId ? stopped : row))
  }

  const handleDeleteLead = async (id: string) => {
    await dbDeleteLead(id)
    setLeads(prev => prev.filter(lead => lead.id !== id))
    setSelectedLead(null)
  }

  const handleAddStatus = async (label: string, color: LeadStatusColor) => {
    const created = await createLeadPipelineStatus({
      label_he: label, label_en: label, color,
      position: (statuses.at(-1)?.position ?? 0) + 10,
    })
    setStatuses(prev => [...prev, created])
  }

  const handleSaveStatus = async (id: string, patch: { label_he: string; label_en: string; color: LeadStatusColor }) => {
    const updated = await updateLeadPipelineStatus(id, patch)
    setStatuses(prev => prev.map(status => status.id === id ? updated : status))
  }

  const handleMoveStatus = async (id: string, direction: -1 | 1) => {
    if (reorderingStatus) return
    // Reorder among the statuses the board actually draws. The archived status
    // still occupies a position in the middle of the list, and the previous
    // version treated it as an ordinary neighbour and refused to swap with it —
    // which made it an invisible wall: a column could not be moved past the
    // point where "Not relevant" happened to sit, even though nothing is
    // rendered there. The up/down buttons were already enabled from the
    // filtered list, so the two disagreed and the arrow silently did nothing.
    const visible = [...statuses].filter(status => !status.is_archived).sort((a, b) => a.position - b.position)
    const archived = [...statuses].filter(status => status.is_archived).sort((a, b) => a.position - b.position)
    const index = visible.findIndex(status => status.id === id)
    const target = index + direction
    if (index < 0 || target < 0 || target >= visible.length) return
    setStatusOrderError('')
    setReorderingStatus(true)
    ;[visible[index], visible[target]] = [visible[target], visible[index]]
    // Archived statuses are renumbered after the visible ones: their position
    // is never displayed anywhere (the board filters them out and the Archive
    // view keys off is_archived), so parking them at the end keeps them from
    // ever blocking a move again.
    const ordered = [...visible, ...archived]
    try {
      const updated = await Promise.all(ordered.map((status, position) => updateLeadPipelineStatus(status.id, { position: (position + 1) * 10 })))
      setStatuses(updated.sort((a, b) => a.position - b.position))
    } catch (error) {
      setStatusOrderError(error instanceof Error ? error.message : 'Could not reorder statuses')
      await load(false)
    } finally {
      setReorderingStatus(false)
    }
  }

  const handleDeleteStatus = async (status: DbLeadPipelineStatus) => {
    await deleteLeadPipelineStatus(status.id)
    setStatuses(prev => prev.filter(item => item.id !== status.id))
  }

  const handleAddLead = async (data: { name: string; phone: string; email: string; formAnswer: string; statusId: string; source: LeadSource; createdAt: string }) => {
    const selectedStatus = statuses.find(status => status.id === data.statusId)
    const created = await createManualLead({ name: data.name, phone: data.phone, email: data.email, form_answer: data.formAnswer, pipeline_status_id: data.statusId, source: data.source === 'Manual' ? null : data.source.toLowerCase() as 'facebook' | 'instagram' | 'website', status: selectedStatus?.legacy_status ?? 'new', created_at: data.createdAt })
    setLeads(prev => [dbLeadToLead(created), ...prev])
  }

  if (loading) return <LoadingScreen />
  if (fetchError) return <ErrorScreen message={fetchError} onRetry={load} />

  return (
    <div className="space-y-2">
      {/* Stats */}
      <div className="grid grid-cols-1 gap-2 xl:grid-cols-5">
        {/* Six compact cards in two rows, so this half matches the height of
            the call-activity box beside it instead of leaving it overhanging. */}
        <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 xl:col-span-3">
          <StatCard compact icon={<Users size={16} />}    label={t('לידים פעילים', 'Active leads')}    value={stats.active}   />
          <StatCard compact icon={<UserPlus size={16} />} label={t('חדש היום', 'New today')}        value={stats.newToday} />
          <StatCard compact icon={<Calendar size={16} />} label={t('שיחות מתוזמנות', 'Scheduled Calls')} value={stats.meetings} />
          <StatCard compact icon={<PhoneCall size={16} />} label={t('שיחות קרות', 'Cold call')}       value={stats.coldCall} />
          <StatCard compact icon={<Archive size={16} />}  label={t('לא רלוונטי — לידים', 'Not relevant — leads')}       value={stats.notRelevantLeads} />
          <StatCard compact icon={<Archive size={16} />}  label={t('לא רלוונטי — שיחות קרות', 'Not relevant — cold calls')} value={stats.notRelevantCold} />
        </div>
        <div className="grid grid-cols-1 gap-2 rounded-xl border border-gray-100 bg-surface p-1.5 sm:grid-cols-2 xl:col-span-2">
          <div className="col-span-1 flex items-center justify-between gap-2 px-1 sm:col-span-2">
            <p className="text-xs font-semibold uppercase tracking-wide text-gray-400">{t('פעילות שיחות', 'Call activity')}</p>
            <label className="flex items-center gap-1.5 text-xs font-semibold text-gray-500">
              {t('טווח', 'Range')}
              <select
                value={statsRange}
                onChange={event => setStatsRange(event.target.value as StatsRange)}
                className="h-8 min-w-32 rounded-lg border border-gray-200 bg-surface px-2.5 text-xs font-semibold text-gray-700 outline-none focus:border-primary"
              >
                {STATS_RANGE_OPTIONS.map(option => <option key={option.value} value={option.value}>{t(option.labelHe, option.labelEn)}</option>)}
              </select>
            </label>
          </div>
          <StatCard icon={<Phone size={16} />}         label={t('שיחות שהושלמו', 'Completed Calls')} value={stats.completedCalls} />
          <StatCard icon={<PhoneOff size={16} />}      label={t('אין מענה', 'No Answer Attempts')} value={stats.noAnswerAttempts} />
        </div>
      </div>

      {/* View controls */}
      <div className="flex w-full flex-wrap items-center gap-1 rounded-xl bg-gray-100/60 p-1">
        <button onClick={() => setView('kanban')} className={`rounded-lg px-4 py-2 text-sm font-medium transition-all ${view === 'kanban' ? 'bg-surface text-primary shadow-sm' : 'text-gray-400 hover:text-gray-600'}`}>{t('לוח קנבן', 'Kanban board')}</button>
        <button onClick={() => setView('calendar')} className={`flex items-center gap-1.5 rounded-lg px-4 py-2 text-sm font-medium transition-all ${view === 'calendar' ? 'bg-surface text-primary shadow-sm' : 'text-gray-400 hover:text-gray-600'}`}><CalendarDays size={13} />{t('יומן', 'Calendar')}</button>
        <button onClick={() => setView('archive')} className={`flex items-center gap-1.5 rounded-lg px-4 py-2 text-sm font-medium transition-all ${view === 'archive' ? 'bg-surface text-primary shadow-sm' : 'text-gray-400 hover:text-gray-600'}`}><Archive size={13} />{t('ארכיב', 'Archive')}{archived.length > 0 && <span className="rounded-md bg-gray-200 px-1.5 py-0.5 text-xs text-gray-500">{archived.length}</span>}</button>
        <div dir="ltr" className="ms-auto flex flex-wrap items-center gap-1.5">
          {canDeleteStatuses && <button onClick={() => void handleSheetSync()} disabled={syncingSheet || !sheetConfigured} title={!sheetConfigured ? t('ממתין להגדרת חשבון השירות', 'Waiting for service-account configuration') : undefined} className={`flex h-9 items-center gap-2 rounded-lg border px-3.5 text-sm font-semibold transition-colors ${sheetConfigured ? 'border-[#0F9D58] bg-[#0F9D58] text-white hover:bg-[#0B8043]' : 'cursor-not-allowed border-green-200 bg-green-50 text-green-700'}`}><img src="/google-sheets-logo.svg" alt="" className="h-[18px] w-[14px] shrink-0 object-contain" />{syncingSheet ? t('מסנכרן...', 'Syncing...') : !sheetConfigured ? t('Google Sheet לא מוגדר', 'Google Sheet not configured') : t('סנכרן Google Sheet', 'Sync Google Sheet')}</button>}
          {canDeleteStatuses && coldConfigured && <button onClick={() => void handleColdSync()} disabled={syncingCold} title={t('מייבא מגיליון השיחות הקרות אל סטטוס cold call', 'Imports the cold-call sheet into the cold call status')} className="flex h-9 items-center gap-2 rounded-lg border border-[#0F9D58] bg-[#0F9D58] px-3.5 text-sm font-semibold text-white transition-colors hover:bg-[#0B8043] disabled:cursor-not-allowed disabled:opacity-60"><img src="/google-sheets-logo.svg" alt="" className="h-[18px] w-[14px] shrink-0 object-contain" />{syncingCold ? t('מסנכרן...', 'Syncing...') : t('סנכרן Cold Call', 'Sync Cold Call')}</button>}
          {canEdit && <button onClick={() => setAddingLead(true)} className="flex h-9 items-center gap-1.5 rounded-lg bg-primary px-4 text-sm font-semibold text-white transition-colors hover:bg-primary/90"><UserPlus size={15} />{t('הוסף ליד', 'Add Lead')}</button>}
          {view === 'kanban' && canEdit && <><span className="mx-1 h-6 w-px bg-gray-300" aria-hidden="true" /><button onClick={() => setAddingStatus(true)} className="flex h-9 items-center gap-1.5 rounded-lg bg-primary px-4 text-sm font-semibold text-white transition-colors hover:bg-primary/90"><Plus size={15} />{t('הוסף סטטוס', 'Add Status')}</button></>}
        </div>
      </div>

      {sheetSyncResult && <div className="flex flex-wrap items-center gap-2 rounded-lg border border-green-200 bg-green-50 px-3 py-2 text-xs text-green-700"><Check size={14} /><strong>{t('הסנכרון הושלם', 'Sheet sync complete')}</strong><span>{sheetSyncResult.created} {t('נוצרו', 'created')} · {sheetSyncResult.existing} {t('כבר קיימים', 'already existed')} · {sheetSyncResult.excluded ?? 0} {t('נמחקו לצמיתות', 'permanently deleted')} · {sheetSyncResult.skipped} {t('דולגו', 'skipped')}</span>{sheetSyncedAt && <span className="ms-auto text-green-600">{sheetSyncedAt.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</span>}<button onClick={() => setSheetSyncResult(null)}><X size={13} /></button></div>}
      {sheetSyncError && <div className="flex items-center gap-2 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700"><AlertTriangle size={14} /><span>{sheetSyncError}</span><button onClick={() => setSheetSyncError('')} className="ms-auto"><X size={13} /></button></div>}
      {statusOrderError && <p className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700">{statusOrderError}</p>}

      {view !== 'calendar' && (
        <div className="flex flex-wrap items-center gap-1.5 rounded-xl border border-gray-100 bg-surface p-2">
          <label className="relative min-w-44 flex-1 sm:max-w-64"><Search size={14} className="absolute start-2.5 top-2 text-gray-400" /><input value={leadQuery} onChange={e => setLeadQuery(e.target.value)} placeholder={t('חפש שם, טלפון או אימייל', 'Search name, phone or email')} className="h-8 w-full rounded-lg border border-gray-200 bg-surface ps-8 pe-3 text-xs outline-none focus:border-primary" /></label>
          <select value={leadStatusFilter} onChange={e => setLeadStatusFilter(e.target.value)} className="h-8 min-w-36 rounded-lg border border-gray-200 bg-surface px-2 text-xs text-gray-600"><option value="all">{t('כל הסטטוסים', 'All statuses')}</option>{statuses.map(status => <option key={status.id} value={status.id}>{t(status.label_he, status.label_en)}</option>)}</select>
          <select value={leadSourceFilter} onChange={e => setLeadSourceFilter(e.target.value)} className="h-8 min-w-28 rounded-lg border border-gray-200 bg-surface px-2 text-xs text-gray-600"><option value="all">{t('כל המקורות', 'All sources')}</option><option value="Manual">{t('ידני', 'Manual')}</option><option value="Facebook">Facebook</option><option value="Instagram">Instagram</option><option value="Website">{t('אתר', 'Website')}</option></select>
          <select value={leadCategoryFilter} onChange={e => setLeadCategoryFilter(e.target.value)} className="h-8 min-w-32 rounded-lg border border-gray-200 bg-surface px-2 text-xs text-gray-600"><option value="all">{t('כל הקטגוריות', 'All categories')}</option>{categoryOptions.map(category => <option key={category} value={category}>{category}</option>)}</select>
          <select value={campaignFilter} onChange={e => setCampaignFilter(e.target.value)} aria-label={t('קמפיין', 'Campaign')} className="h-8 min-w-32 rounded-lg border border-gray-200 bg-surface px-2 text-xs text-gray-600"><option value="all">{t('כל הקמפיינים', 'All campaigns')}</option>{campaignOptions.map(campaign => <option key={campaign} value={campaign}>{campaign}</option>)}</select>
          <select value={clientFilter} onChange={e => setClientFilter(e.target.value)} aria-label={t('לקוח', 'Client')} className="h-8 min-w-28 rounded-lg border border-gray-200 bg-surface px-2 text-xs text-gray-600"><option value="all">{t('כל הלקוחות', 'All clients')}</option>{clientOptions.map(client => <option key={client} value={client}>{client}</option>)}</select>
          <label className="flex items-center gap-1 text-xs text-gray-500">{t('תאריך כניסה', 'Entry date')}<input type="date" value={entryDateFilter} onChange={e => setEntryDateFilter(e.target.value)} className="h-8 rounded-lg border border-gray-200 bg-surface px-2 text-xs" /></label>
          <label className="flex items-center gap-1 text-xs text-gray-500">{t('תאריך שיחה', 'Call date')}<input type="date" value={callDateFilter} onChange={e => setCallDateFilter(e.target.value)} className="h-8 rounded-lg border border-gray-200 bg-surface px-2 text-xs" /></label>
          <label className="flex items-center gap-1 text-xs text-gray-500">{t('לפחות ניסיונות ללא מענה', 'Min no-answer attempts')}<input type="number" min="0" value={attemptFilter} onChange={e => setAttemptFilter(e.target.value)} className="h-8 w-14 rounded-lg border border-gray-200 bg-surface px-2 text-xs" /></label>
          <select value={leadSort} onChange={e => setLeadSort(e.target.value as typeof leadSort)} aria-label={t('מיון', 'Sort')} className="h-8 min-w-40 rounded-lg border border-gray-200 bg-surface px-2 text-xs text-gray-600"><option value="entry_desc">{t('כניסה: חדש לישן', 'Entry: newest first')}</option><option value="entry_asc">{t('כניסה: ישן לחדש', 'Entry: oldest first')}</option><option value="call_desc">{t('שיחה אחרונה: חדש לישן', 'Last call: newest first')}</option><option value="call_asc">{t('שיחה אחרונה: ישן לחדש', 'Last call: oldest first')}</option></select>
          <button onClick={() => setAttentionOnly(value => !value)} className={`flex h-8 items-center gap-1 rounded-lg px-2.5 text-xs font-semibold ${attentionOnly ? 'bg-red-100 text-red-600' : 'border border-gray-200 text-gray-500'}`}><AlertTriangle size={13} />{t('דורש עדכון', 'Needs attention')}</button>
          {boardFiltersActive && <button onClick={() => { setLeadQuery(''); setLeadStatusFilter('all'); setLeadSourceFilter('all'); setLeadCategoryFilter('all'); setCampaignFilter('all'); setClientFilter('all'); setEntryDateFilter(''); setCallDateFilter(''); setAttemptFilter(''); setLeadSort('entry_desc'); setAttentionOnly(false) }} className="h-8 px-2 text-xs text-gray-500">{t('נקה', 'Clear')}</button>}
        </div>
      )}

      {noAnswerNotice && (
        <NoAnswerNoticeTile notice={noAnswerNotice} onClose={() => setNoAnswerNotice(null)} />
      )}

      {view === 'kanban' && (
        <div className="flex w-full flex-col gap-2">
          {statuses.filter(status => !status.is_archived).map(col => (
            <KanbanColumn key={col.id} col={col} leads={filteredBoardLeads.filter(lead => lead.pipelineStatusId === col.id)} onLeadClick={setSelectedLead}
              onDelete={canDeleteStatuses && col.legacy_status === null ? () => setDeletingStatus(col) : undefined}
              onEdit={canDeleteStatuses && !reorderingStatus ? () => setEditingStatus(col) : undefined}
              onMoveUp={canDeleteStatuses && !reorderingStatus && statuses.filter(status => !status.is_archived).findIndex(status => status.id === col.id) > 0 ? () => void handleMoveStatus(col.id, -1) : undefined}
              onMoveDown={canDeleteStatuses && !reorderingStatus && statuses.filter(status => !status.is_archived).findIndex(status => status.id === col.id) < statuses.filter(status => !status.is_archived).length - 1 ? () => void handleMoveStatus(col.id, 1) : undefined} />
          ))}
        </div>
      )}

      {view === 'calendar' && (
        <LeadCalendar leads={leads.filter(lead => lead.dueAt).map(lead => ({ id: lead.id, name: lead.name, phone: lead.phone, email: lead.email, dueAt: lead.dueAt!, endsAt: lead.meetingEndsAt, googleEventId: lead.googleEventId, calendarId: lead.googleCalendarId, pipelineStatusId: lead.pipelineStatusId, meetingPending: isPendingMeeting(lead), source: lead.source, category: lead.formAnswer || LEAD_TYPE_LABEL[lead.leadType].en, campaignName: lead.campaignName, clientName: lead.clientName }))} calendars={googleCalendars} googleEvents={googleEvents} statuses={statuses} onOpen={id => setSelectedLead(leads.find(lead => lead.id === id) ?? null)} />
      )}

      {view === 'archive' && <ArchiveView leads={filteredBoardLeads.filter(isArchivedLead)} onLeadClick={setSelectedLead} />}

      {addingLead && <AddLeadModal statuses={statuses} onClose={() => setAddingLead(false)} onAdd={handleAddLead} />}
      {/* Modal */}
      {selectedLead && (
        <LeadModal
          lead={selectedLead}
          onClose={() => setSelectedLead(null)}
          onUpdate={handleUpdate}
          onAddHistory={handleAddHistory}
          noAnswerStatus={findNoAnswerStatus(statuses)}
          noAnswerSequence={findNoAnswerSequence(sequences)}
          sequenceProgress={sequenceProgress.find(row => row.lead_id === selectedLead.id && row.status === 'active')
            ?? sequenceProgress.find(row => row.lead_id === selectedLead.id)}
          onStopSequence={handleStopSequence}
          followUpTasks={followUpTasks.filter(task => task.lead_id === selectedLead.id)}
          followUpAvailable={followUpAvailable}
          coldCall={isColdCallLead(selectedLead)}
          onDelete={handleDeleteLead}
          canEdit={canEdit}
          canDelete={canDeleteStatuses}
          statuses={statuses}
        />
      )}
      {addingStatus && <AddLeadStatusModal onClose={() => setAddingStatus(false)} onAdd={handleAddStatus} />}
      {deletingStatus && <DeleteLeadStatusModal status={deletingStatus} leadCount={leads.filter(lead => lead.pipelineStatusId === deletingStatus.id).length} onClose={() => setDeletingStatus(null)} onDelete={() => handleDeleteStatus(deletingStatus)} />}
      {editingStatus && <EditLeadStatusModal status={editingStatus} onClose={() => setEditingStatus(null)} onSave={patch => handleSaveStatus(editingStatus.id, patch)} />}
    </div>
  )
}
