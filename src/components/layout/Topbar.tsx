import { useRef, useState, useEffect } from 'react'
import { Bell, Search, PanelRight, X, Check, AlertTriangle, MessageSquare, Code, Palette, RotateCcw, Clock, Send, Globe, ExternalLink, UserPlus, ListChecks, Moon, Sun, Users, ListTodo, FileText, Video, Loader2, Smartphone } from 'lucide-react'
import { useNotifications } from '../../contexts/NotificationContext'
import { requestTaskFocus, requestClientFocus, requestLeadFocus, requestDocFocus } from '../../lib/focusTarget'
import { useAuth } from '../../hooks/useAuth'
import { searchEverything, type SearchHit, type SearchKind } from '../../lib/globalSearch'
import { useLang } from '../../contexts/LanguageContext'
import type { NotificationType, AppNotification } from '../../types/work'
import { useTheme } from '../../contexts/theme'
import { useMeetings } from '../../hooks/useMeetings'
import { MeetingsModal } from '../meetings/MeetingsModal'
import { MeetingReminderDialog } from '../meetings/MeetingReminderDialog'
import { GoogleMeetIcon } from '../meetings/GoogleMeetIcon'
import { countdownText, meetingStage, meetingTimeInZone, msUntil, MEETING_ZONES } from '../../lib/meetings'
import { meetingNotificationsAllowed, notifyMeeting, playMeetingBeep } from '../../lib/meetingAlerts'
import { FollowUpReminder } from '../leads/FollowUpReminder'
import { VCL_ORIGIN } from '../../lib/vclLeads'
import { supabase } from '../../lib/supabase'

const PAGE_TITLES: Record<string, { he: string; en: string }> = {
  dashboard:   { he: 'לוח בקרה',    en: 'Dashboard' },
  clients:     { he: 'לקוחות',      en: 'Clients' },
  billing:     { he: 'חיוב',        en: 'Billing' },
  whatsapp:    { he: 'וואטסאפ',     en: 'WhatsApp' },
  leads:       { he: 'לידים',       en: 'Leads' },
  agents:      { he: 'סוכנים',      en: 'Agents' },
  bots:        { he: 'אימון בוטים', en: 'Bot Training' },
  permissions: { he: 'הרשאות',      en: 'Permissions' },
  work:        { he: 'Work',        en: 'Work' },
  settings:    { he: 'הגדרות',      en: 'Settings' },
}

const NOTIF_ICON: Record<NotificationType, React.ElementType> = {
  support_opened:        AlertTriangle,
  support_escalation:    MessageSquare,
  code_review:           Code,
  ux_review:             Palette,
  fixing:                RotateCcw,
  review_stale:          Clock,
  ticket_unclaimed:      AlertTriangle,
  ticket_stale:          AlertTriangle,
  wa_pending:            MessageSquare,
  status_owner_assigned: Bell,
  task_done_return:      Check,
  task_assigned:         UserPlus,
  subtask_assigned:      ListChecks,
  task_status_changed:   ListChecks,
}

const NOTIF_COLOR: Record<NotificationType, string> = {
  support_opened:        'bg-red-100 text-red-600',
  support_escalation:    'bg-amber-100 text-amber-700',
  code_review:           'bg-purple-100 text-purple-600',
  ux_review:             'bg-pink-100 text-pink-600',
  fixing:                'bg-orange-100 text-orange-600',
  review_stale:          'bg-red-100 text-red-600',
  ticket_unclaimed:      'bg-red-100 text-red-600',
  ticket_stale:          'bg-red-100 text-red-600',
  wa_pending:            'bg-green-100 text-green-600',
  status_owner_assigned: 'bg-blue-100 text-blue-600',
  task_done_return:      'bg-green-100 text-green-600',
  task_assigned:         'bg-blue-100 text-blue-700',
  subtask_assigned:      'bg-cyan-100 text-cyan-700',
  task_status_changed:   'bg-purple-100 text-purple-700',
}

// A notification type with no entry above must never blank the screen.
const FALLBACK_ICON  = Bell
const FALLBACK_COLOR = 'bg-gray-100 text-gray-600'

function fmtRelative(iso: string, lang: 'he' | 'en') {
  const diff = Date.now() - new Date(iso).getTime()
  const m = Math.floor(diff / 60_000)
  if (m < 1) return lang === 'he' ? 'עכשיו' : 'just now'
  if (m < 60) return lang === 'he' ? 'לפני ' + m + ' דק׳' : m + 'm ago'
  const h = Math.floor(m / 60)
  if (h < 24) return lang === 'he' ? 'לפני ' + h + ' שעות' : h + 'h ago'
  return lang === 'he' ? 'לפני ' + Math.floor(h / 24) + ' ימים' : Math.floor(h / 24) + 'd ago'
}

// ─── WA approval inline panel ────────────────────────────────────────────────

function WaApprovalPanel({ n, onDone }: { n: AppNotification; onDone: () => void }) {
  const { t } = useLang()
  const [msg, setMsg] = useState(n.waDetails?.message ?? '')

  return (
    <div className="px-4 py-3 bg-green-50 border-t border-green-100" dir="rtl">
      <p className="text-[11px] font-semibold text-green-800 mb-2">
        {t('📱 שלח WhatsApp ל', '📱 Send WhatsApp to ')}{n.waDetails?.clientName}
      </p>
      <textarea
        value={msg}
        onChange={e => setMsg(e.target.value)}
        rows={3}
        className="w-full text-xs text-gray-700 border border-green-200 rounded-lg px-3 py-2 resize-none focus:outline-none focus:border-green-400 bg-white leading-relaxed"
      />
      <div className="flex gap-2 mt-2 justify-end">
        <button
          onClick={onDone}
          className="px-3 py-1.5 text-xs font-semibold bg-white border border-green-200 text-green-700 rounded-lg hover:bg-green-50 transition-colors"
        >
          {t('בטל', 'Cancel')}
        </button>
        <button
          onClick={onDone}
          className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold bg-green-600 text-white rounded-lg hover:bg-green-700 transition-colors"
        >
          <Send size={11} /> {t('אשר ושלח', 'Approve and send')}
        </button>
      </div>
    </div>
  )
}

const SEARCH_ICON: Record<SearchKind, React.ElementType> = {
  lead: Users, task: ListTodo, doc: FileText, client: Users, meditation: Video,
}

const SEARCH_GROUP: Record<SearchKind, { he: string; en: string }> = {
  lead:       { he: 'לידים',        en: 'Leads' },
  task:       { he: 'משימות',       en: 'Tasks' },
  doc:        { he: 'מסמכים',       en: 'Documents' },
  client:     { he: 'לקוחות',       en: 'Clients' },
  meditation: { he: 'מדיטציות',     en: 'Meditations' },
}

const SEARCH_ORDER: SearchKind[] = ['lead', 'task', 'doc', 'client', 'meditation']

interface Props {
  activePage: string
  onToggleSidebar: () => void
  onNavigate: (page: string) => void
}

export function Topbar({ activePage, onToggleSidebar, onNavigate }: Props) {
  const { notifications, unreadCount, markRead, markAllRead, browserPermission, enableBrowserNotifications } = useNotifications()
  const { t, lang, toggle } = useLang()
  const { theme, toggleTheme } = useTheme()
  const pt = PAGE_TITLES[activePage]
  const pageTitle = pt ? t(pt.he, pt.en) : activePage
  const [panelOpen, setPanelOpen]   = useState(false)
  const [expandedWa, setExpandedWa] = useState<string | null>(null)
  const panelRef = useRef<HTMLDivElement>(null)

  const { canViewPage, hasPermission } = useAuth()

  // Team meetings — the Meet button, its countdown badge, the dialog it opens
  // and the "starts soon" warning all hang off the top bar, so they follow the
  // user across every page instead of living inside one tab.
  const canSeeMeetings = hasPermission('work', 'view')
  const canSetMeetings = hasPermission('work', 'edit')
  const { meetings, schedules, next, dueSoon, now, reload, applyLocal } = useMeetings(canSeeMeetings)
  const [meetingsOpen, setMeetingsOpen] = useState(false)
  // Every warning is announced once: a beep, and a desktop notification that
  // arrives even when the planner is behind another window. Kept here rather
  // than in the dialog so dismissing one warning cannot silence the next.
  const announcedStages = useRef<Set<string>>(new Set())
  useEffect(() => {
    for (const meeting of dueSoon) {
      const stage = meetingStage(meeting, now)
      if (!stage) continue
      const key = `${meeting.id}@${meeting.starts_at}#${stage}`
      if (announcedStages.current.has(key)) continue
      announcedStages.current.add(key)

      // The first warning gets one beep, the last call three, the start two.
      playMeetingBeep(stage === 'final' ? 3 : stage === 'live' ? 2 : 1)

      const when = MEETING_ZONES
        .map(z => `${z.flag} ${meetingTimeInZone(meeting.starts_at, z.zone, lang === 'he' ? 'he-IL' : 'en-GB')}`)
        .join('  ·  ')
      const headline = stage === 'live'
        ? t('הפגישה מתחילה עכשיו', 'The meeting is starting now')
        : `${t('הפגישה מתחילה בעוד', 'Meeting starts in')} ${countdownText(msUntil(meeting.starts_at, now), lang === 'he')}`
      notifyMeeting(`${meeting.title} — ${headline}`, `${when}\n${meeting.meet_link}`, `meeting-${meeting.id}`)
    }
  }, [dueSoon, now, lang, t])
  // Only count down in the button once the meeting is close enough to matter.
  const nextMs = next ? msUntil(next.starts_at, now) : null
  const meetingBadge = next && nextMs !== null && nextMs <= 60 * 60_000
    ? (nextMs > 0 ? countdownText(nextMs, lang === 'he') : t('עכשיו', 'now'))
    : null

  const [query, setQuery] = useState('')
  const [hits, setHits] = useState<SearchHit[]>([])
  const [searching, setSearching] = useState(false)
  const [resultsOpen, setResultsOpen] = useState(false)
  const searchRef = useRef<HTMLDivElement>(null)

  // Debounced: typing a name should not fire a query per keystroke.
  useEffect(() => {
    const term = query.trim()
    if (term.length < 2) {
      setHits([])
      setSearching(false)
      return
    }
    setSearching(true)
    let cancelled = false
    const timer = window.setTimeout(() => {
      void searchEverything(term, canViewPage)
        .then(found => { if (!cancelled) { setHits(found); setResultsOpen(true) } })
        .catch(() => { if (!cancelled) setHits([]) })
        .finally(() => { if (!cancelled) setSearching(false) })
    }, 250)
    return () => { cancelled = true; window.clearTimeout(timer) }
  }, [query, canViewPage])

  useEffect(() => {
    function onClickOutside(e: MouseEvent) {
      if (searchRef.current && !searchRef.current.contains(e.target as Node)) setResultsOpen(false)
    }
    if (resultsOpen) document.addEventListener('mousedown', onClickOutside)
    return () => document.removeEventListener('mousedown', onClickOutside)
  }, [resultsOpen])

  function openHit(hit: SearchHit) {
    setResultsOpen(false)
    setQuery('')
    // The page may already be the one on screen, which is why each of these
    // dispatches an event as well as leaving the id in sessionStorage.
    if (hit.kind === 'task') requestTaskFocus(hit.id)
    if (hit.kind === 'client') requestClientFocus(hit.id)
    if (hit.kind === 'lead') requestLeadFocus(hit.id)
    if (hit.kind === 'doc') requestDocFocus(hit.id)
    onNavigate(hit.page)
  }

  useEffect(() => {
    function onClickOutside(e: MouseEvent) {
      if (panelRef.current && !panelRef.current.contains(e.target as Node)) {
        setPanelOpen(false)
        setExpandedWa(null)
      }
    }
    if (panelOpen) document.addEventListener('mousedown', onClickOutside)
    return () => document.removeEventListener('mousedown', onClickOutside)
  }, [panelOpen])

  function handleNotifClick(n: AppNotification) {
    if (n.type === 'wa_pending') {
      setExpandedWa(prev => prev === n.id ? null : n.id)
      markRead(n.id)
    } else if (n.taskId) {
      openTicket(n)
    } else if (n.clientId) {
      openClient(n)
    } else {
      markRead(n.id)
    }
  }

  function openTicket(n: AppNotification) {
    if (!n.taskId) return
    markRead(n.id)
    setPanelOpen(false)
    requestTaskFocus(n.taskId)
    onNavigate('work')
  }

  function openClient(n: AppNotification) {
    if (!n.clientId) return
    markRead(n.id)
    setPanelOpen(false)
    requestClientFocus(n.clientId)
    onNavigate('clients')
  }

  return (
    <header className="relative h-12 bg-surface border-b border-gray-200 flex items-center justify-between px-5 shrink-0 gap-4">
      {/* Right: Toggle + Page title — z-10 so it always paints above the
          decorative banner below, regardless of any incidental overlap. */}
      <div className="relative z-10 flex items-center gap-3">
        <button
          onClick={onToggleSidebar}
          className="p-2 rounded-lg text-gray-500 hover:bg-gray-100 hover:text-primary transition-colors"
          aria-label="Toggle sidebar"
        >
          <PanelRight size={18} />
        </button>
        <h1 className="text-base font-semibold text-primary">
          {pageTitle}
        </h1>
      </div>


      {/* Left: Search + Notifications + Avatar */}
      <div className="relative z-10 flex items-center gap-2">
        {activePage === 'leads' && (
          <>
            <a
              href={`${VCL_ORIGIN}/sales/`}
              target="_blank"
              rel="noreferrer"
              onClick={async event => {
                event.preventDefault()
                const { data } = await supabase.auth.getSession()
                const token = data.session?.access_token
                window.open(`${VCL_ORIGIN}/sales/${token ? `#planner=${encodeURIComponent(token)}` : ''}`, '_blank', 'noopener,noreferrer')
              }}
              title={t('כל הלידים והדמואים של VCL עם קישור, ושליחה ללקוח בוואטסאפ', 'All VCL leads and demos with their links, and sending them to the client on WhatsApp')}
              className="flex h-9 items-center gap-2 rounded-lg border border-gray-200 bg-white px-2.5 font-semibold text-gray-600 transition-colors hover:border-gray-300 hover:bg-gray-50"
            >
              <Smartphone size={17} />
              <span className="hidden text-xs sm:inline">{t('לידים ודמואים של VCL', 'VCL leads & demos')}</span>
            </a>
            {canSeeMeetings && <span className="h-6 w-px bg-gray-200" aria-hidden="true" />}
          </>
        )}
        {/* Team meetings — opens Google Meet. First in the row, and a labelled
            button rather than one more grey icon, because this is the one
            control in the top bar that is time-critical. */}
        {canSeeMeetings && (
          <button
            onClick={() => setMeetingsOpen(true)}
            title={next ? next.title : t('פגישות צוות', 'Team meetings')}
            className={`flex h-9 items-center gap-2 rounded-lg border px-2.5 font-semibold transition-colors ${
              meetingBadge
                ? 'border-[#00832d]/30 bg-[#00832d]/10 text-[#00832d] hover:bg-[#00832d]/15'
                : 'border-gray-200 bg-white text-gray-600 hover:border-gray-300 hover:bg-gray-50'
            }`}
          >
            <GoogleMeetIcon size={18} />
            <span className="hidden text-xs sm:inline">{t('פגישה', 'Meeting')}</span>
            {meetingBadge && (
              <span className="rounded-full bg-[#00832d] px-1.5 py-0.5 text-[10px] font-bold tabular-nums text-white">
                {meetingBadge}
              </span>
            )}
          </button>
        )}

        {/* Lead follow-up calls due today. Renders nothing unless there are any. */}
        <FollowUpReminder onNavigate={onNavigate} />

        <button
          onClick={toggleTheme}
          title={theme === 'dark' ? t('מצב בהיר', 'Light mode') : t('מצב כהה', 'Dark mode')}
          aria-label={theme === 'dark' ? t('עבור למצב בהיר', 'Switch to light mode') : t('עבור למצב כהה', 'Switch to dark mode')}
          className="flex h-9 w-9 items-center justify-center rounded-lg text-gray-500 transition-colors hover:bg-gray-100 hover:text-primary"
        >
          {theme === 'dark' ? <Sun size={17} /> : <Moon size={17} />}
        </button>

        {/* Search — across leads, tasks, documents, clients and meditations */}
        <div className="relative hidden sm:block" ref={searchRef}>
          {searching
            ? <Loader2 size={15} className="absolute top-1/2 -translate-y-1/2 end-3 animate-spin text-gray-400" />
            : <Search size={15} className="absolute top-1/2 -translate-y-1/2 end-3 text-gray-400 pointer-events-none" />}
          <input
            type="text"
            value={query}
            onChange={e => setQuery(e.target.value)}
            onFocus={() => { if (hits.length) setResultsOpen(true) }}
            onKeyDown={e => {
              if (e.key === 'Escape') { setResultsOpen(false); setQuery('') }
              if (e.key === 'Enter' && hits.length) openHit(hits[0])
            }}
            placeholder={t('חיפוש בכל המערכת...', 'Search everything...')}
            className="w-48 lg:w-64 bg-gray-50 border border-gray-200 rounded-lg text-sm pe-9 ps-3 py-2 text-right placeholder:text-gray-400 focus:outline-none focus:ring-2 focus:ring-primary/20 focus:border-primary transition-all"
          />

          {resultsOpen && query.trim().length >= 2 && (
            <div className="absolute end-0 top-full z-50 mt-1 max-h-[70vh] w-80 overflow-y-auto rounded-xl border border-gray-200 bg-white shadow-xl lg:w-96">
              {hits.length === 0 && !searching && (
                <p className="px-3 py-4 text-center text-xs text-gray-400">{t('לא נמצאו תוצאות', 'Nothing found')}</p>
              )}
              {SEARCH_ORDER.map(kind => {
                const group = hits.filter(hit => hit.kind === kind)
                if (!group.length) return null
                const Icon = SEARCH_ICON[kind]
                return (
                  <div key={kind} className="border-b border-gray-50 last:border-b-0">
                    <p className="px-3 pt-2 pb-1 text-[10px] font-semibold uppercase tracking-wider text-gray-400">
                      {t(SEARCH_GROUP[kind].he, SEARCH_GROUP[kind].en)}
                    </p>
                    {group.map(hit => (
                      <button
                        key={`${hit.kind}-${hit.id}`}
                        onClick={() => openHit(hit)}
                        className="flex w-full items-start gap-2.5 px-3 py-2 text-start transition-colors hover:bg-gray-50"
                      >
                        <Icon size={14} className="mt-0.5 shrink-0 text-primary" />
                        <span className="min-w-0 flex-1">
                          <span className="block truncate text-xs font-semibold text-gray-700">{hit.title}</span>
                          {hit.subtitle && <span className="block truncate text-[10px] text-gray-400">{hit.subtitle}</span>}
                        </span>
                      </button>
                    ))}
                  </div>
                )
              })}
            </div>
          )}
        </div>

        {/* Language toggle */}
        <button
          onClick={toggle}
          title={t('שנה שפה', 'Change language')}
          className="flex items-center gap-1.5 px-2.5 h-9 rounded-lg text-xs font-semibold text-gray-500 hover:bg-gray-100 hover:text-primary transition-colors"
        >
          <Globe size={15} />
          {lang === 'he' ? 'EN' : 'עב'}
        </button>

        {/* Notifications */}
        <div className="relative" ref={panelRef}>
          <button
            onClick={() => setPanelOpen(o => !o)}
            className="relative p-2 rounded-lg text-gray-500 hover:bg-gray-100 hover:text-primary transition-colors"
          >
            <Bell size={18} />
            {unreadCount > 0 && (
              <span className="absolute top-1 end-1 min-w-[16px] h-4 rounded-full bg-red-500 text-white text-[9px] font-bold flex items-center justify-center px-0.5 leading-none">
                {unreadCount > 99 ? '99+' : unreadCount}
              </span>
            )}
          </button>

          {panelOpen && (
            <div
              className="absolute end-0 top-full mt-2 w-96 bg-white border border-gray-200 rounded-2xl shadow-xl z-50 overflow-hidden"
              style={{ maxHeight: '520px' }}
            >
              {/* Panel header */}
              <div className="flex items-center justify-between px-4 py-3 border-b border-gray-100">
                <div className="flex items-center gap-2">
                  <Bell size={14} className="text-gray-500" />
                  <span className="text-sm font-semibold text-gray-800">{t('התראות', 'Notifications')}</span>
                  {unreadCount > 0 && (
                    <span className="text-[10px] font-bold bg-red-100 text-red-600 px-1.5 py-0.5 rounded-full">{unreadCount} {t('חדשות', 'new')}</span>
                  )}
                </div>
                <div className="flex items-center gap-1">
                  {unreadCount > 0 && (
                    <button onClick={markAllRead} className="flex items-center gap-1 text-[10px] text-gray-400 hover:text-primary transition-colors px-2 py-1 rounded-lg hover:bg-gray-100">
                      <Check size={10} /> {t('סמן הכל כנקרא', 'Mark all read')}
                    </button>
                  )}
                  <button onClick={() => setPanelOpen(false)} className="p-1 rounded-lg text-gray-400 hover:bg-gray-100 hover:text-gray-600 transition-colors">
                    <X size={13} />
                  </button>
                </div>
              </div>

              {/* Browser permission prompt — belongs with the notifications
                  themselves, in the one place that is on every page. It used
                  to sit in the Work tab bar, where it took room from the board
                  tabs on the single page that has the least to spare. */}
              {browserPermission === 'default' && (
                <button
                  onClick={() => void enableBrowserNotifications()}
                  className="flex w-full items-center gap-2 border-b border-primary/10 bg-primary/5 px-4 py-2.5 text-start text-xs font-semibold text-primary transition-colors hover:bg-primary/10"
                >
                  <Bell size={12} className="shrink-0" />
                  {t('הפעל התראות בדפדפן', 'Enable browser notifications')}
                </button>
              )}

              {/* List */}
              <div className="overflow-y-auto" style={{ maxHeight: '440px' }}>
                {notifications.length === 0 ? (
                  <div className="flex flex-col items-center justify-center py-12 gap-2 text-center">
                    <Bell size={24} className="text-gray-200" />
                    <p className="text-sm text-gray-400">{t('אין התראות עדיין', 'No notifications yet')}</p>
                  </div>
                ) : (
                  notifications.map(n => {
                    const Icon    = NOTIF_ICON[n.type]  ?? FALLBACK_ICON
                    const iconCls = NOTIF_COLOR[n.type] ?? FALLBACK_COLOR
                    const isHigh  = n.severity === 'high'
                    const isWa    = n.type === 'wa_pending'
                    return (
                      <div key={n.id}>
                        <button
                          onClick={() => handleNotifClick(n)}
                          className={`flex items-start gap-3 w-full px-4 py-3 border-b border-gray-50 text-left transition-colors hover:bg-gray-50 ${!n.read ? 'bg-blue-50/40' : ''}`}
                        >
                          <div className={`w-8 h-8 rounded-xl flex items-center justify-center shrink-0 mt-0.5 ${iconCls}`}>
                            <Icon size={14} />
                          </div>
                          <div className="flex-1 min-w-0">
                            <p className={`text-xs leading-snug ${!n.read ? 'font-semibold text-gray-800' : 'text-gray-600'} ${isHigh ? 'text-red-800' : ''}`}>
                              {n.message}
                            </p>
                            {n.taskTitle && n.taskTitle !== n.message && (
                              <p className="text-[10px] text-gray-400 mt-0.5 truncate">{n.taskTitle}</p>
                            )}

                            {/* Who it is about, and how to get to them */}
                            {(n.clientName || n.phone) && (
                              <p className="text-[10px] text-gray-500 mt-1 truncate">
                                <span className="font-semibold">{n.clientName || t('לקוח לא מזוהה', 'Unknown client')}</span>
                                {n.phone && <span className="text-gray-400"> · {n.phone}</span>}
                              </p>
                            )}
                            {(n.taskId || n.clientId) && (
                              <span className="flex items-center gap-3 mt-1.5">
                                {n.taskId && (
                                  <span
                                    role="link"
                                    tabIndex={0}
                                    onClick={e => { e.stopPropagation(); openTicket(n) }}
                                    onKeyDown={e => { if (e.key === 'Enter') { e.stopPropagation(); openTicket(n) } }}
                                    className="inline-flex items-center gap-1 text-[10px] font-semibold text-primary hover:underline cursor-pointer"
                                  >
                                    <ExternalLink size={9} />{t('פתח קריאה', 'Open ticket')}
                                  </span>
                                )}
                                {n.clientId && (
                                  <span
                                    role="link"
                                    tabIndex={0}
                                    onClick={e => { e.stopPropagation(); openClient(n) }}
                                    onKeyDown={e => { if (e.key === 'Enter') { e.stopPropagation(); openClient(n) } }}
                                    className="inline-flex items-center gap-1 text-[10px] font-semibold text-primary hover:underline cursor-pointer"
                                  >
                                    <ExternalLink size={9} />{t('כרטיס לקוח', 'Client profile')}
                                  </span>
                                )}
                              </span>
                            )}

                            <p className="text-[10px] text-gray-300 mt-0.5">{fmtRelative(n.timestamp)}</p>
                          </div>
                          {!n.read && <span className="w-2 h-2 rounded-full bg-blue-400 shrink-0 mt-1.5" />}
                          {isWa && <span className="text-[9px] text-green-600 font-semibold shrink-0 mt-1">{expandedWa === n.id ? '▲' : '▼'}</span>}
                        </button>

                        {isWa && expandedWa === n.id && (
                          <WaApprovalPanel
                            n={n}
                            onDone={() => {
                              setExpandedWa(null)
                              markRead(n.id)
                            }}
                          />
                        )}
                      </div>
                    )
                  })
                )}
              </div>
            </div>
          )}
        </div>

        {/* Avatar */}
        <button className="w-8 h-8 rounded-full bg-primary flex items-center justify-center text-white text-sm font-semibold hover:bg-primary-dark transition-colors">
          א
        </button>
      </div>

      {meetingsOpen && (
        <MeetingsModal
          meetings={meetings}
          schedules={schedules}
          now={now}
          canEdit={canSetMeetings}
          onClose={() => setMeetingsOpen(false)}
          onChanged={applyLocal}
          onReload={reload}
        />
      )}

      {/* Shown over whatever page is open, not only over the meetings dialog. */}
      {dueSoon.length > 0 && <MeetingReminderDialog meetings={dueSoon} now={now} />}
    </header>
  )
}
