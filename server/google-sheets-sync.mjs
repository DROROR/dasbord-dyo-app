import http from 'node:http'
import { createHash } from 'node:crypto'
import { googleAccessToken, googleCredentialsConfigured } from './google-auth.mjs'

const HOST = '127.0.0.1'
const PORT = Number(process.env.GOOGLE_SHEETS_SYNC_PORT || 3003)
const SUPABASE_URL = process.env.SUPABASE_URL
const SERVICE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY
// Comma separated: the client copies the lead form into new spreadsheets, and
// every one of them is read, each row keyed by the sheet it came from.
const SHEET_IDS = String(process.env.GOOGLE_SHEET_ID || '').split(',').map(id => id.trim()).filter(Boolean)
const SHEET_TAB = process.env.GOOGLE_SHEET_TAB_NAME
const SHEETS_SCOPE = 'https://www.googleapis.com/auth/spreadsheets.readonly'
const SYNC_INTERVAL_MS = Number(process.env.GOOGLE_SHEET_SYNC_INTERVAL_MS || 300_000)
const REQUIRED_HEADERS = ['id', 'created_time', 'מה_מתאר_אותך_הכי_טוב_כרגע', 'email', 'full_name', 'phone_number']
// Meta publishes each new version of the lead form to its own tab in the same
// spreadsheet ("מה מאפיין אותך טופס פילוח קהל (v4)"), and the newer ones carry
// Hebrew column names for the same fields. So the sync reads EVERY tab whose
// header row holds the required fields under any of their known names, instead
// of the single configured tab — a v5 tab then needs no change here. The names
// below are what the forms have used so far; the canonical key on the left is
// what the mapper asks for.
const HEADER_ALIASES = {
  id: ['id'],
  created_time: ['created_time'],
  'מה_מתאר_אותך_הכי_טוב_כרגע': ['מה_מתאר_אותך_הכי_טוב_כרגע'],
  email: ['email', 'דוא"ל', 'דוא״ל', 'דואל', 'אימייל'],
  full_name: ['full_name', 'שם_מלא', 'שם מלא', 'שם'],
  phone_number: ['phone_number', 'מספר_טלפון', 'מספר טלפון', 'טלפון'],
  campaign_name: ['campaign_name'],
  platform: ['platform'],
}
let syncPromise = null
let lastSync = null

// ── Cold-call sheet ───────────────────────────────────────────────────────────
// A second, completely different sheet ("DYO – מעקב פניות למנטורים ויוצרי
// קורסים") whose rows land in the `cold call` pipeline status instead of
// `New lead`. It shares this service's Google auth, dedupe and
// permanently-deleted exclusions, but nothing else: its columns have no overlap
// with the lead-form sheet, so it gets its own mapper below rather than a
// parameter on the existing one.
const COLD_SHEET_ID = process.env.GOOGLE_COLD_CALL_SHEET_ID
const COLD_TAB = process.env.GOOGLE_COLD_CALL_TAB_NAME
// Looked up by label because this status, unlike the original five, has no
// legacy_status to match on.
const COLD_STATUS_LABEL = process.env.GOOGLE_COLD_CALL_STATUS_LABEL || 'cold call'
const COLD_REQUIRED_HEADERS = ['שם', 'טלפון / מייל']
let coldSyncPromise = null
let coldLastSync = null

function sendJson(response, status, body) {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' })
  response.end(JSON.stringify(body))
}

function configured() {
  return Boolean(SUPABASE_URL && SERVICE_KEY && SHEET_IDS.length && SHEET_TAB && googleCredentialsConfigured())
}

function coldConfigured() {
  return Boolean(SUPABASE_URL && SERVICE_KEY && COLD_SHEET_ID && COLD_TAB && googleCredentialsConfigured())
}

const adminHeaders = () => ({ apikey: SERVICE_KEY, Authorization: `Bearer ${SERVICE_KEY}`, 'content-type': 'application/json' })

async function authorize(request) {
  const authorization = request.headers.authorization || ''
  if (!authorization.startsWith('Bearer ')) return false
  const userResponse = await fetch(`${SUPABASE_URL}/auth/v1/user`, { headers: { apikey: SERVICE_KEY, authorization } })
  if (!userResponse.ok) return false
  const user = await userResponse.json()
  const profileResponse = await fetch(`${SUPABASE_URL}/rest/v1/profiles?id=eq.${encodeURIComponent(user.id)}&select=is_owner,is_active,permissions`, { headers: adminHeaders() })
  if (!profileResponse.ok) return false
  const profile = (await profileResponse.json())[0]
  if (!profile || profile.is_active === false) return false
  return profile.is_owner === true || profile.permissions?.leads === 'full'
}

function parseCreatedTime(value) {
  const parsed = new Date(value)
  return Number.isNaN(parsed.getTime()) ? new Date().toISOString() : parsed.toISOString()
}

// ── Identity, for the dedupe below ──────────────────────────────────────────
// A row key is Meta's own lead id, which is NOT stable per person: when the
// form is replaced by a new version, the same person is written to the new
// tab under a NEW id. Dedupe on the key alone therefore let a lead that had
// been permanently deleted come back as a brand-new lead (Limor Mizrachi,
// deleted 16 Sep, returned 13 Oct), and would let one person occupy two rows.
// Phone and email are what actually identify a person across both tabs.

// The last nine digits: the sheet carries Meta's "p:+9725…" while a lead typed
// into the board carries "052-…", and that tail is the same number either way.
function phoneIdentity(value) {
  const digits = String(value || '').replace(/\D/g, '')
  return digits.length >= 9 ? digits.slice(-9) : null
}

function emailIdentity(value) {
  const email = String(value || '').trim().toLowerCase()
  return email.includes('@') ? email : null
}

function identitiesOf(row) {
  return [phoneIdentity(row.phone), emailIdentity(row.email)].filter(Boolean)
}

function sourceFor(platform) {
  const value = String(platform || '').toLowerCase()
  if (value.includes('instagram')) return 'instagram'
  if (value.includes('facebook') || value.includes('fb')) return 'facebook'
  return null
}

/**
 * Column positions keyed by canonical name, or null when this tab is not a lead
 * tab at all (a summary sheet, an empty one, a half-built form).
 */
function resolveHeaders(headerRow) {
  const headers = headerRow.map(value => String(value).trim())
  const index = {}
  for (const [canonical, names] of Object.entries(HEADER_ALIASES)) {
    const position = headers.findIndex(header => names.includes(header))
    if (position !== -1) index[canonical] = position
  }
  return REQUIRED_HEADERS.every(header => index[header] !== undefined) ? index : null
}

/** Every tab title in the lead spreadsheet; the configured one if that fails. */
async function sheetTabTitles(token, sheetId) {
  try {
    const response = await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(sheetId)}?fields=sheets.properties.title`, {
      headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(20_000),
    })
    if (!response.ok) throw new Error(`metadata read failed (${response.status})`)
    const titles = ((await response.json()).sheets || []).map(sheet => sheet.properties?.title).filter(Boolean)
    return titles.length ? titles : [SHEET_TAB]
  } catch (error) {
    console.warn('Could not list the lead sheet tabs, falling back to the configured one:', error.message)
    return [SHEET_TAB]
  }
}

async function tabRows(token, sheetId, title) {
  const range = encodeURIComponent(`${title}!A:Q`)
  const response = await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(sheetId)}/values/${range}?majorDimension=ROWS`, {
    headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(30_000),
  })
  if (!response.ok) throw new Error(`Google Sheets read failed (${response.status})`)
  return (await response.json()).values || []
}

async function syncSheet() {
  const token = await googleAccessToken(SHEETS_SCOPE)

  const statusResponse = await fetch(`${SUPABASE_URL}/rest/v1/lead_pipeline_statuses?legacy_status=eq.new&select=id&limit=1`, { headers: adminHeaders() })
  if (!statusResponse.ok) throw new Error('Could not load the New Lead pipeline status')
  const newStatusId = (await statusResponse.json())[0]?.id
  if (!newStatusId) throw new Error('New Lead pipeline status is missing')

  let skipped = 0
  const tabsRead = []
  const leadRows = []
  for (const sheetId of SHEET_IDS) {
    for (const title of await sheetTabTitles(token, sheetId)) {
      const rows = await tabRows(token, sheetId, title)
      if (rows.length < 2) continue
      const index = resolveHeaders(rows[0])
      if (!index) continue
      tabsRead.push(title)
      for (const row of rows.slice(1)) leadRows.push({ row, index, title, sheetId })
    }
  }
  // Every tab failing the header check means the sheet itself changed shape —
  // the same error the single-tab version raised, rather than a silent zero.
  if (!tabsRead.length) throw new Error(`Missing sheet headers: ${REQUIRED_HEADERS.join(', ')}`)

  const leads = leadRows.flatMap(({ row, index, title, sheetId }, offset) => {
    const get = header => (index[header] === undefined ? '' : String(row[index[header]] ?? '').trim())
    const name = get('full_name')
    const phone = get('phone_number')
    if (!name || !phone) { skipped += 1; return [] }
    // The id column is Meta's own lead id, unique across tabs, so a lead that
    // appears in a newer tab is still recognised as the same row. Rows typed in
    // by hand carry free text there ("העתקה ידנית 13.12" on several rows), so
    // only a real Meta id is trusted as the key.
    const metaId = /^l:\d+$/.test(get('id')) ? get('id') : ''
    const externalId = metaId || createHash('sha256').update(`${title}|${get('created_time')}|${get('email')}|${phone}|${offset + 2}`).digest('hex')
    return [{
      sheet_row_key: `google:${sheetId}:${externalId}`,
      name,
      client_name: name,
      phone,
      email: get('email') || null,
      form_answer: get('מה_מתאר_אותך_הכי_טוב_כרגע') || null,
      campaign_name: get('campaign_name') || null,
      source: sourceFor(get('platform')),
      status: 'new',
      pipeline_status_id: newStatusId,
      created_at: parseCreatedTime(get('created_time')),
    }]
  })

  // Every lead on the board, not only the imported ones: a person typed in by
  // hand must not be imported again either. The explicit limit is there
  // because PostgREST would otherwise stop at its default 1000.
  const existingResponse = await fetch(`${SUPABASE_URL}/rest/v1/leads?select=id,sheet_row_key,name,client_name,campaign_name,source,phone,email&limit=5000`, { headers: adminHeaders() })
  if (!existingResponse.ok) throw new Error('Could not check existing imported leads')
  const existingRows = await existingResponse.json()
  const existing = new Set(existingRows.map(row => row.sheet_row_key).filter(Boolean))
  const exclusionsResponse = await fetch(`${SUPABASE_URL}/rest/v1/lead_sync_exclusions?select=sheet_row_key&limit=5000`, { headers: adminHeaders() })
  if (!exclusionsResponse.ok) throw new Error('Could not load permanently deleted leads')
  const excluded = new Set((await exclusionsResponse.json()).map(row => row.sheet_row_key))
  // The same Meta lead id in a copied spreadsheet is the same deleted lead.
  const rowIdOf = key => String(key).split(':').slice(2).join(':')
  const excludedRowIds = new Set([...excluded].map(rowIdOf))
  const isExcluded = lead => excluded.has(lead.sheet_row_key) || excludedRowIds.has(rowIdOf(lead.sheet_row_key))

  // Who was deleted on purpose, by person rather than by row id. The sheet
  // still holds the row each exclusion was made against, so their phone and
  // email are read straight back out of it — no backfill needed, and every
  // exclusion ever recorded is covered.
  const excludedIdentities = new Set()
  for (const lead of leads) {
    if (!isExcluded(lead)) continue
    for (const identity of identitiesOf(lead)) excludedIdentities.add(identity)
  }

  // Who is already on the board.
  const liveIdentities = new Set()
  for (const row of existingRows) {
    for (const identity of identitiesOf(row)) liveIdentities.add(identity)
  }

  const newLeads = []
  let existingCount = 0
  let excludedCount = 0
  let duplicates = 0
  for (const lead of leads) {
    if (existing.has(lead.sheet_row_key)) { existingCount += 1; continue }
    if (isExcluded(lead)) { excludedCount += 1; continue }
    const identities = identitiesOf(lead)
    // Deleted on purpose, and back under a new form id: stay deleted.
    if (identities.some(identity => excludedIdentities.has(identity))) { excludedCount += 1; continue }
    // Already on the board — the same person in both tabs, or a second form
    // submission. The lead that is there keeps its notes, calls and status.
    if (identities.some(identity => liveIdentities.has(identity))) { duplicates += 1; continue }
    for (const identity of identities) liveIdentities.add(identity)
    newLeads.push(lead)
  }
  const created = newLeads.length
  if (newLeads.length) {
    const insertResponse = await fetch(`${SUPABASE_URL}/rest/v1/leads`, {
      method: 'POST', headers: { ...adminHeaders(), Prefer: 'return=minimal' }, body: JSON.stringify(newLeads),
    })
    if (!insertResponse.ok) throw new Error(`Supabase lead sync failed (${insertResponse.status})`)
  }
  const sheetLeadByKey = new Map(leads.map(lead => [lead.sheet_row_key, lead]))
  const pendingUpdates = existingRows.flatMap(row => {
    const sheetLead = sheetLeadByKey.get(row.sheet_row_key)
    if (!sheetLead) return []
    const patch = {}
    if (row.name !== sheetLead.name) patch.name = sheetLead.name
    if (row.client_name !== sheetLead.name) patch.client_name = sheetLead.name
    if (!row.campaign_name && sheetLead.campaign_name) patch.campaign_name = sheetLead.campaign_name
    if (row.source !== sheetLead.source && sheetLead.source) patch.source = sheetLead.source
    return Object.keys(patch).length ? [{ id: row.id, patch }] : []
  })
  for (let start = 0; start < pendingUpdates.length; start += 20) {
    const batch = pendingUpdates.slice(start, start + 20)
    const updates = await Promise.all(batch.map(row => fetch(`${SUPABASE_URL}/rest/v1/leads?id=eq.${encodeURIComponent(row.id)}`, {
      method: 'PATCH', headers: { ...adminHeaders(), Prefer: 'return=minimal' },
      body: JSON.stringify(row.patch),
    })))
    if (updates.some(response => !response.ok)) throw new Error('Could not update imported lead details')
  }
  return { created, existing: existingCount, excluded: excludedCount, duplicates, skipped, total: leads.length, tabs: tabsRead }
}

// ── Cold-call row mapping ─────────────────────────────────────────────────────
// Column E holds a phone and/or an email in one free-text cell ("054-6696232",
// sometimes an address). leads.phone is NOT NULL, so a row with no usable phone
// is skipped rather than invented.
function splitContact(raw) {
  const parts = String(raw || '').split(/[\/,;|]|\s{2,}/).map(part => part.trim()).filter(Boolean)
  let email = null
  let phone = null
  for (const part of parts.length ? parts : [String(raw || '').trim()]) {
    if (!email && part.includes('@')) { email = part; continue }
    if (!phone && part.replace(/\D/g, '').length >= 7) phone = part
  }
  // A single cell such as "054-880-4422" splits on the slashes above, so fall
  // back to the whole value once nothing matched piecewise.
  if (!phone) {
    const whole = String(raw || '').trim()
    if (!whole.includes('@') && whole.replace(/\D/g, '').length >= 7) phone = whole
  }
  return { phone, email }
}

// Sheet dates are Hebrew-locale day-first, with the year sometimes omitted
// ("04/10/2026", "6/10"). Anything unparseable falls back to null so the caller
// can decide, rather than silently becoming today.
function parseSheetDate(raw) {
  const match = String(raw || '').trim().match(/^(\d{1,2})[./-](\d{1,2})(?:[./-](\d{2,4}))?$/)
  if (!match) return null
  const day = Number(match[1])
  const month = Number(match[2])
  let year = match[3] ? Number(match[3]) : new Date().getFullYear()
  if (year < 100) year += 2000
  if (month < 1 || month > 12 || day < 1 || day > 31) return null
  const date = new Date(Date.UTC(year, month - 1, day))
  return Number.isNaN(date.getTime()) ? null : date
}

// The rich research columns have nowhere of their own in `leads`, and throwing
// them away would lose the reason the lead is worth calling. Collected into
// notes, each labelled, so the lead dialog shows the full context.
function coldNotes(get) {
  const lines = [
    ['ערוץ פנייה', get('ערוץ פנייה')],
    ['קישור לפרופיל', get('קישור לפרופיל')],
    ['גודל קהל משוער', get('גודל קהל משוער')],
    ['איך עובדים היום', get('איך עובדים היום')],
    ['מה ראיתי', get('מה ראיתי (לפרסונליזציה)')],
    ['סטטוס בגיליון', get('סטטוס')],
    ['עדיפות', get('עדיפות')],
    ['הערות', get('הערות')],
    ['הודעת פתיחה מומלצת', get('הודעת פתיחה מומלצת')],
  ].filter(([, value]) => value)
  return lines.length ? lines.map(([label, value]) => `${label}: ${value}`).join('\n') : null
}

async function syncColdCallSheet() {
  const token = await googleAccessToken(SHEETS_SCOPE)
  const range = encodeURIComponent(`${COLD_TAB}!A:O`)
  const sheetResponse = await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(COLD_SHEET_ID)}/values/${range}?majorDimension=ROWS`, {
    headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(30_000),
  })
  if (!sheetResponse.ok) throw new Error(`Cold-call sheet read failed (${sheetResponse.status})`)
  const rows = (await sheetResponse.json()).values || []
  if (!rows.length) return { created: 0, existing: 0, excluded: 0, skipped: 0, total: 0 }
  const headers = rows[0].map(value => String(value).trim())
  const missing = COLD_REQUIRED_HEADERS.filter(header => !headers.includes(header))
  if (missing.length) throw new Error(`Missing cold-call sheet headers: ${missing.join(', ')}`)
  const index = Object.fromEntries(headers.map((header, position) => [header, position]))

  const statusResponse = await fetch(`${SUPABASE_URL}/rest/v1/lead_pipeline_statuses?label_en=eq.${encodeURIComponent(COLD_STATUS_LABEL)}&select=id&limit=1`, { headers: adminHeaders() })
  if (!statusResponse.ok) throw new Error('Could not load the cold-call pipeline status')
  const coldStatusId = (await statusResponse.json())[0]?.id
  if (!coldStatusId) throw new Error(`Pipeline status "${COLD_STATUS_LABEL}" does not exist — create it in the Leads board first`)

  let skipped = 0
  const leads = rows.slice(1).flatMap(row => {
    const get = header => String(row[index[header]] ?? '').trim()
    const name = get('שם')
    // The first data row is a filled-in template ("דוגמה: …"), not a real lead.
    if (!name || name.startsWith('דוגמה')) { skipped += 1; return [] }
    const { phone, email } = splitContact(get('טלפון / מייל'))
    // leads.phone is NOT NULL but an empty string satisfies it, so a row whose
    // contact cell is blank or holds only an email is still imported — the
    // research behind it is the point, and the number can be filled in later.
    // Only a nameless row or the template is dropped.
    const profileLink = get('קישור לפרופיל')
    // No id column exists, so identity is the profile link when there is one and
    // otherwise name+phone. Never the row number: rows get sorted and inserted,
    // which would re-import everything under new keys.
    const identity = createHash('sha256').update(profileLink || `${name}|${phone}`).digest('hex')
    const firstContact = parseSheetDate(get('תאריך פנייה ראשונה'))
    const followUp = parseSheetDate(get('תאריך פולואפ הבא'))
    return [{
      sheet_row_key: `google:${COLD_SHEET_ID}:${identity}`,
      name,
      client_name: name,
      phone: phone || '',
      email: email || null,
      // The category badge on each lead card reads form_answer.
      form_answer: get('תחום') || null,
      // "מקור הליד" is free text (גוגל, ספריית מודעות, הפניה מלקוח, אחר) and the
      // leads.source enum only holds facebook/instagram, so it goes to the
      // campaign field, which the board already offers as a filter.
      campaign_name: get('מקור הליד') || null,
      source: null,
      notes: coldNotes(get),
      follow_up_date: followUp ? followUp.toISOString().slice(0, 10) : null,
      // status is a NOT NULL enum with no cold-call member; the pipeline status
      // below is what the board actually displays.
      status: 'new',
      pipeline_status_id: coldStatusId,
      created_at: (firstContact ?? new Date()).toISOString(),
    }]
  })

  const existingResponse = await fetch(`${SUPABASE_URL}/rest/v1/leads?sheet_row_key=like.google:${encodeURIComponent(COLD_SHEET_ID)}:*&select=sheet_row_key`, { headers: adminHeaders() })
  if (!existingResponse.ok) throw new Error('Could not check existing cold-call leads')
  const existing = new Set((await existingResponse.json()).map(row => row.sheet_row_key))
  const exclusionsResponse = await fetch(`${SUPABASE_URL}/rest/v1/lead_sync_exclusions?select=sheet_row_key`, { headers: adminHeaders() })
  if (!exclusionsResponse.ok) throw new Error('Could not load permanently deleted leads')
  const excluded = new Set((await exclusionsResponse.json()).map(row => row.sheet_row_key))

  const newLeads = leads.filter(lead => !existing.has(lead.sheet_row_key) && !excluded.has(lead.sheet_row_key))
  if (newLeads.length) {
    const insertResponse = await fetch(`${SUPABASE_URL}/rest/v1/leads`, {
      method: 'POST', headers: { ...adminHeaders(), Prefer: 'return=minimal' }, body: JSON.stringify(newLeads),
    })
    if (!insertResponse.ok) throw new Error(`Cold-call lead sync failed (${insertResponse.status}): ${(await insertResponse.text()).slice(0, 200)}`)
  }
  return {
    created: newLeads.length,
    existing: leads.filter(lead => existing.has(lead.sheet_row_key)).length,
    excluded: leads.filter(lead => excluded.has(lead.sheet_row_key)).length,
    skipped,
    total: leads.length,
  }
}

async function runColdSync() {
  if (coldSyncPromise) return coldSyncPromise
  coldSyncPromise = syncColdCallSheet()
    .then(result => { coldLastSync = { at: new Date().toISOString(), ok: true, result }; return result })
    .catch(error => { coldLastSync = { at: new Date().toISOString(), ok: false, error: error instanceof Error ? error.message : 'Unknown error' }; throw error })
    .finally(() => { coldSyncPromise = null })
  return coldSyncPromise
}

async function runSync() {
  if (syncPromise) return syncPromise
  syncPromise = syncSheet()
    .then(result => { lastSync = { at: new Date().toISOString(), ok: true, result }; return result })
    .catch(error => { lastSync = { at: new Date().toISOString(), ok: false, error: error instanceof Error ? error.message : 'Unknown error' }; throw error })
    .finally(() => { syncPromise = null })
  return syncPromise
}

const server = http.createServer(async (request, response) => {
  if (request.method === 'GET' && request.url === '/health') {
    return sendJson(response, 200, {
      status: 'ok',
      configured: configured(),
      lastSync,
      coldCall: {
        configured: coldConfigured(),
        lastSync: coldLastSync,
        // Lets the board tell a cold-call lead from a form lead after it has
        // been archived, which overwrites the pipeline status but never the
        // row key. Not a secret: the sheet itself stays private to the
        // service account (anonymous reads get 401).
        keyPrefix: COLD_SHEET_ID ? `google:${COLD_SHEET_ID}:` : null,
      },
    })
  }

  const isLeadFormSync = request.method === 'POST' && request.url === '/sync'
  const isColdCallSync = request.method === 'POST' && request.url === '/cold-call/sync'
  if (!isLeadFormSync && !isColdCallSync) return sendJson(response, 404, { error: 'Not found' })

  const ready = isColdCallSync ? coldConfigured() : configured()
  if (!ready) return sendJson(response, 503, { error: 'Google Sheets sync is not configured yet' })

  try {
    // Both sheets sit behind the same check the lead board uses, so a member
    // who may not manage leads cannot pull either one in.
    if (!await authorize(request)) return sendJson(response, 403, { error: 'Full Leads permission is required' })
    return sendJson(response, 200, isColdCallSync ? await runColdSync() : await runSync())
  } catch (error) {
    const label = isColdCallSync ? 'Cold-call sheet sync' : 'Google Sheets sync'
    console.error(`${label} failed:`, error instanceof Error ? error.message : 'Unknown error')
    return sendJson(response, 502, { error: error instanceof Error ? error.message : `${label} failed` })
  }
})

server.requestTimeout = 65_000
server.headersTimeout = 10_000
server.listen(PORT, HOST, () => {
  console.log(`Google Sheets sync listening on http://${HOST}:${PORT}`)
  if (configured()) {
    const scheduled = () => runSync().catch(error => console.error('Scheduled Google Sheets sync failed:', error instanceof Error ? error.message : 'Unknown error'))
    void scheduled()
    setInterval(scheduled, Math.max(SYNC_INTERVAL_MS, 60_000))
  }
  if (coldConfigured()) {
    const scheduledCold = () => runColdSync().catch(error => console.error('Scheduled cold-call sheet sync failed:', error instanceof Error ? error.message : 'Unknown error'))
    void scheduledCold()
    setInterval(scheduledCold, Math.max(SYNC_INTERVAL_MS, 60_000))
  }
})
