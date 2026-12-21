import http from 'node:http'
import { handleUnsubscribe } from './lead-unsubscribe.mjs'
import { handleFinance } from './finance-api.mjs'

const HOST = '127.0.0.1'
const PORT = Number(process.env.ANTHROPIC_PROXY_PORT || 3002)
const MAX_BODY_BYTES = 1_000_000
const API_KEY = process.env.ANTHROPIC_API_KEY
const TRANSLATION_API_KEY = process.env.ANTHROPIC_TRANSLATION_API_KEY
const NOTIFY_TICKET_DEPLOYED_URL = process.env.NOTIFY_TICKET_DEPLOYED_URL
const SEND_TICKET_MESSAGE_URL = process.env.SEND_TICKET_MESSAGE_URL
const GET_TICKET_MESSAGES_URL = process.env.GET_TICKET_MESSAGES_URL
const DEPLOY_SECRET = process.env.DEPLOY_SECRET
const API_TICKET_WEBHOOKS_URL = process.env.API_TICKET_WEBHOOKS_URL
const API_PLATFORM_CONTENT_URL = process.env.API_PLATFORM_CONTENT_URL
const API_WEBHOOK_SECRET = process.env.API_WEBHOOK_SECRET

const isApiAppId = appId => typeof appId === 'string' && /^[a-f0-9]{24}$/i.test(appId.trim())

const FIREBASE_TICKET_URLS = {
  deployed: NOTIFY_TICKET_DEPLOYED_URL,
  'send-message': SEND_TICKET_MESSAGE_URL,
  'get-messages': GET_TICKET_MESSAGES_URL,
}

function ticketTarget(action, appId) {
  if (isApiAppId(appId)) {
    if (!API_TICKET_WEBHOOKS_URL || !API_WEBHOOK_SECRET) return null
    return { url: `${API_TICKET_WEBHOOKS_URL.replace(/\/$/, '')}/${action}`, secret: API_WEBHOOK_SECRET }
  }
  const url = FIREBASE_TICKET_URLS[action]
  if (!url || !DEPLOY_SECRET) return null
  return { url, secret: DEPLOY_SECRET }
}

async function relay(response, target, body, timeoutMs = 30_000) {
  const upstream = await fetch(target.url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-webhook-secret': target.secret },
    body,
    signal: AbortSignal.timeout(timeoutMs),
  })
  const data = Buffer.from(await upstream.arrayBuffer())
  response.writeHead(upstream.status, {
    'content-type': upstream.headers.get('content-type') || 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  })
  return response.end(data)
}

// ── Who is calling ───────────────────────────────────────────────────────────
//
// These endpoints reach a paid Anthropic account and the ticket webhooks, and
// they used to ask the caller for nothing: anyone who knew the URL could spend
// the account's money from a terminal. The browser now sends the signed-in
// user's Supabase token on every call (src/lib/claudeApiAuth.ts); this checks
// it.
//
// It is OFF until CLAUDE_REQUIRE_AUTH=on. The reason is the people who already
// have the planner open: their tab is running the bundle from before the token
// was sent, and switching enforcement on in the same breath as the deploy
// would lock every one of them out mid-sentence until they happened to reload.
// While it is off the check still runs and still logs, so the log answers the
// only question that matters before turning it on — is anybody still calling
// without a token.
const REQUIRE_AUTH = process.env.CLAUDE_REQUIRE_AUTH === 'on'
const SUPABASE_URL = process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL
const SUPABASE_ANON_KEY = process.env.SUPABASE_ANON_KEY || process.env.VITE_SUPABASE_ANON_KEY

// A token is good for a while, so it is checked once and remembered rather
// than costing a round trip to Supabase on every translation keystroke.
const TOKEN_TTL_MS = 5 * 60_000
const tokenCache = new Map()

async function callerIsSignedIn(request) {
  const header = request.headers.authorization || ''
  const token = header.startsWith('Bearer ') ? header.slice(7).trim() : ''
  if (!token) return { ok: false, why: 'no token' }
  if (!SUPABASE_URL || !SUPABASE_ANON_KEY) return { ok: false, why: 'auth not configured' }

  const cached = tokenCache.get(token)
  if (cached && Date.now() - cached.at < TOKEN_TTL_MS) return cached.result

  let result
  try {
    const upstream = await fetch(`${SUPABASE_URL}/auth/v1/user`, {
      headers: { apikey: SUPABASE_ANON_KEY, authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(10_000),
    })
    result = upstream.ok ? { ok: true } : { ok: false, why: `rejected (${upstream.status})` }
  } catch {
    // Supabase unreachable. Not the caller's fault, so this is not treated as
    // a failed sign-in: a blip there must not take the planner's AI down.
    return { ok: true, why: 'auth check unavailable — allowed' }
  }
  if (tokenCache.size > 500) tokenCache.clear()
  tokenCache.set(token, { at: Date.now(), result })
  return result
}

if (!API_KEY) {
  console.error('ANTHROPIC_API_KEY is required')
  process.exit(1)
}

function sendJson(response, status, body) {
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  })
  response.end(JSON.stringify(body))
}

async function readBody(request) {
  const chunks = []
  let size = 0
  for await (const chunk of request) {
    size += chunk.length
    if (size > MAX_BODY_BYTES) throw new Error('REQUEST_TOO_LARGE')
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}

// ─── Ticket chat states ──────────────────────────────────────────────────────
// The board needs to show, without opening each task, whether a ticket we
// messaged has been answered. The upstream function answers one ticket at a
// time, so the fan-out happens here: one browser request, a short server-side
// cache, and a small concurrency cap so a board full of tickets cannot turn
// into a burst of upstream reads.
const TICKET_STATE_TTL_MS = 60_000
const TICKET_STATE_MAX_TICKETS = 200
const TICKET_STATE_CONCURRENCY = 6
const TICKET_STATE_CACHE_MAX = 2000
const ticketStateCache = new Map()

function summariseTicketMessages(messages) {
  const list = Array.isArray(messages) ? messages : []
  let dyoCount = 0
  let adminCount = 0
  let lastAt = null
  let lastSender = null
  for (const message of list) {
    const isDyo = message && message.sender === 'dyo'
    if (isDyo) dyoCount += 1
    else adminCount += 1
    const at = message && typeof message.timestamp === 'number' ? message.timestamp : null
    if (at !== null && (lastAt === null || at >= lastAt)) {
      lastAt = at
      lastSender = isDyo ? 'dyo' : 'admin'
    }
  }
  // A thread whose messages carry no usable timestamp still has an order.
  if (lastSender === null && list.length > 0) {
    lastSender = list[list.length - 1] && list[list.length - 1].sender === 'dyo' ? 'dyo' : 'admin'
  }
  return { total: list.length, dyoCount, adminCount, lastSender, lastAt }
}

function readTicketStateCache(key) {
  const hit = ticketStateCache.get(key)
  if (!hit) return null
  if (Date.now() - hit.at >= TICKET_STATE_TTL_MS) {
    ticketStateCache.delete(key)
    return null
  }
  return hit.state
}

function writeTicketStateCache(key, state) {
  if (ticketStateCache.size >= TICKET_STATE_CACHE_MAX) {
    for (const [cached, entry] of ticketStateCache) {
      if (Date.now() - entry.at >= TICKET_STATE_TTL_MS) ticketStateCache.delete(cached)
    }
    // Still full of fresh entries: drop the oldest insertions.
    while (ticketStateCache.size >= TICKET_STATE_CACHE_MAX) {
      const oldest = ticketStateCache.keys().next()
      if (oldest.done) break
      ticketStateCache.delete(oldest.value)
    }
  }
  ticketStateCache.set(key, { at: Date.now(), state })
}

const server = http.createServer(async (request, response) => {
  if (request.method === 'GET' && request.url === '/health') {
    return sendJson(response, 200, { status: 'ok' })
  }

  // The unsubscribe link in follow-up emails. Public by nature — whoever
  // clicks it has no account — and guarded by the signature inside the link
  // instead, so it is answered before the sign-in check below.
  if (request.url === '/unsubscribe' || request.url.startsWith('/unsubscribe?')) {
    return handleUnsubscribe(request, response).catch(error => {
      console.error(`Unsubscribe failed: ${error.message}`)
      if (!response.headersSent) sendJson(response, 500, { error: 'Something went wrong' })
    })
  }

  // The finance platform's read-only API (server/finance-api.mjs), guarded by
  // its own key and reached through nginx's /api/finance/.
  if (request.url === '/finance' || request.url.startsWith('/finance/')) {
    return handleFinance(request, response).catch(error => {
      console.error(`Finance API failed: ${error.message}`)
      if (!response.headersSent) sendJson(response, 500, { error: 'Something went wrong' })
    })
  }

  const isClaudeRequest = request.method === 'POST' && (request.url === '/v1/messages' || request.url === '/v1/translation-messages')
  const isDeployNotification = request.method === 'POST' && request.url === '/notify-ticket-deployed'
  const isSendTicketMessage = request.method === 'POST' && request.url === '/send-ticket-message'
  const isGetTicketMessages = request.method === 'POST' && request.url === '/get-ticket-messages'
  const isGetTicketMessageStates = request.method === 'POST' && request.url === '/get-ticket-message-states'
  const isSavePlatformContent = request.method === 'POST' && request.url === '/save-platform-content'
  if (!isClaudeRequest && !isDeployNotification && !isSendTicketMessage && !isGetTicketMessages && !isGetTicketMessageStates && !isSavePlatformContent) {
    return sendJson(response, 404, { error: 'Not found' })
  }

  const caller = await callerIsSignedIn(request)
  if (!caller.ok) {
    if (REQUIRE_AUTH) {
      console.warn(`Rejected an unauthenticated ${request.url} (${caller.why})`)
      return sendJson(response, 401, { error: 'Sign in to use this' })
    }
    console.warn(`Unauthenticated ${request.url} (${caller.why}) — allowed, CLAUDE_REQUIRE_AUTH is not on`)
  }

  try {
    const rawBody = await readBody(request)
    const parsedBody = JSON.parse(rawBody.toString('utf8'))

    if (isSavePlatformContent) {
      if (!API_PLATFORM_CONTENT_URL || !API_WEBHOOK_SECRET) return sendJson(response, 503, { error: 'API platform content is not configured' })
      return relay(response, { url: API_PLATFORM_CONTENT_URL, secret: API_WEBHOOK_SECRET }, rawBody)
    }

    if (isDeployNotification) {
      const target = ticketTarget('deployed', parsedBody && parsedBody.app_id)
      if (!target) return sendJson(response, 503, { error: 'Deployment notification is not configured' })
      return relay(response, target, rawBody)
    }

    if (isSendTicketMessage) {
      const target = ticketTarget('send-message', parsedBody && parsedBody.app_id)
      if (!target) return sendJson(response, 503, { error: 'Ticket messaging is not configured' })
      return relay(response, target, rawBody)
    }

    if (isGetTicketMessageStates) {
      const wanted = parsedBody && Array.isArray(parsedBody.tickets) ? parsedBody.tickets : []
      const jobs = []
      const seen = new Set()
      for (const entry of wanted) {
        const appId = entry && typeof entry.app_id === 'string' ? entry.app_id : ''
        const ticketId = entry && typeof entry.ticket_id === 'string' ? entry.ticket_id : ''
        if (!appId || !ticketId) continue
        const key = `${appId}/${ticketId}`
        if (seen.has(key)) continue
        seen.add(key)
        jobs.push({ appId, ticketId, key })
        if (jobs.length >= TICKET_STATE_MAX_TICKETS) break
      }

      const states = {}
      const misses = []
      for (const job of jobs) {
        const cached = readTicketStateCache(job.key)
        if (cached) states[job.key] = cached
        else misses.push(job)
      }

      let cursor = 0
      const worker = async () => {
        while (cursor < misses.length) {
          const job = misses[cursor]
          cursor += 1
          const target = ticketTarget('get-messages', job.appId)
          if (!target) continue
          try {
            const upstream = await fetch(target.url, {
              method: 'POST',
              headers: { 'content-type': 'application/json', 'x-webhook-secret': target.secret },
              body: JSON.stringify({ app_id: job.appId, ticket_id: job.ticketId }),
              signal: AbortSignal.timeout(20_000),
            })
            if (!upstream.ok) continue
            const data = await upstream.json()
            const state = summariseTicketMessages(data && data.messages)
            writeTicketStateCache(job.key, state)
            states[job.key] = state
          } catch {
            // A ticket that cannot be read is left out of the reply, and the
            // board shows no badge for it rather than a wrong one.
          }
        }
      }
      await Promise.all(Array.from({ length: Math.min(TICKET_STATE_CONCURRENCY, misses.length) }, worker))
      return sendJson(response, 200, { states })
    }

    if (isGetTicketMessages) {
      const target = ticketTarget('get-messages', parsedBody && parsedBody.app_id)
      if (!target) return sendJson(response, 503, { error: 'Ticket messaging is not configured' })
      const upstream = await fetch(target.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-webhook-secret': target.secret },
        body: rawBody,
        signal: AbortSignal.timeout(30_000),
      })
      const body = Buffer.from(await upstream.arrayBuffer())
      response.writeHead(upstream.status, {
        'content-type': upstream.headers.get('content-type') || 'application/json; charset=utf-8',
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
      })
      return response.end(body)
    }

    const anthropicKey = request.url === '/v1/translation-messages' ? TRANSLATION_API_KEY : API_KEY
    if (!anthropicKey) return sendJson(response, 503, { error: { message: 'AI service is not configured' } })

    const upstream = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': anthropicKey,
        'anthropic-version': '2023-06-01',
      },
      body: rawBody,
      signal: AbortSignal.timeout(120_000),
    })

    const body = Buffer.from(await upstream.arrayBuffer())
    response.writeHead(upstream.status, {
      'content-type': upstream.headers.get('content-type') || 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
    })
    response.end(body)
  } catch (error) {
    if (error instanceof Error && error.message === 'REQUEST_TOO_LARGE') {
      return sendJson(response, 413, { error: 'Request body too large' })
    }
    console.error('Anthropic proxy request failed:', error instanceof Error ? error.message : 'unknown error')
    return sendJson(response, 502, { error: 'AI service unavailable' })
  }
})

server.requestTimeout = 125_000
server.headersTimeout = 10_000
server.listen(PORT, HOST, () => {
  console.log(`Anthropic proxy listening on http://${HOST}:${PORT}`)
})
