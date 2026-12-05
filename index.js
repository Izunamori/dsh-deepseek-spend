/**
 * Host half of the "DeepSeek spend" plugin.
 *
 * It prices every DeepSeek model step recorded in a Session log and exposes the
 * result in two places:
 *
 *  - the `deepseekSpend` Session projection (wire view) for the CURRENT chat:
 *    total rubles, total tokens, and a per-step ruble map. The projection is
 *    driven by committed Session events, so the client sees a fresh value after
 *    every assistant message without polling.
 *  - an exact HTTP route `/deepseek-spend/summary` for the day/week/month
 *    aggregates across every locally recorded Session. Those aggregates cannot
 *    be derived from one Session log, so the Client asks for them and refreshes
 *    them whenever the projection changes (i.e. after every answer).
 *
 * Prices are the published DeepSeek API rates in USD per 1M tokens with the
 * peak/off-peak schedule (peak = Mon-Fri 01:00-04:00 and 06:00-10:00 UTC,
 * excluding Chinese public holidays which this plugin does not model). The
 * USD->RUB rate is fetched from the CBR daily JSON mirror and cached; a static
 * fallback keeps the numbers meaningful while offline.
 */

// ---------------------------------------------------------------------------
// Pricing (USD per 1M tokens). Arrays are [offPeak, peak].
// ---------------------------------------------------------------------------
const PRICES = {
  'deepseek-flash': {
    cacheHit: [0.003, 0.006],
    cacheMiss: [0.15, 0.3],
    output: [0.6, 1.2],
  },
  'deepseek-v4-pro': {
    cacheHit: [0.022, 0.044],
    cacheMiss: [0.66, 1.32],
    output: [1.98, 3.96],
  },
  'deepseek-chat': { cacheHit: [0.003, 0.006], cacheMiss: [0.15, 0.3], output: [0.6, 1.2] },
  'deepseek-reasoner': { cacheHit: [0.003, 0.006], cacheMiss: [0.15, 0.3], output: [0.6, 1.2] },
  'deepseek-v4-flash': { cacheHit: [0.003, 0.006], cacheMiss: [0.15, 0.3], output: [0.6, 1.2] },
  'deepseek-v4-flash-vision-exp': { cacheHit: [0.003, 0.006], cacheMiss: [0.15, 0.3], output: [0.6, 1.2] },
}
const FALLBACK_MODEL = 'deepseek-flash'

/** Peak windows in UTC hours (start inclusive, end exclusive). */
const PEAK_UTC_WINDOWS = [
  [1, 4],
  [6, 10],
]

/**
 * Public description of the billing schedule. The Client renders its
 * peak/off-peak dot and hover card from this object, so the indicator can never
 * disagree with the tier the pricer above actually charged: peak is weekday-only
 * (UTC), everything else is off-peak at half the peak rate.
 */
function schedulePayload() {
  return {
    peakWindowsUtc: PEAK_UTC_WINDOWS.map(([start, end]) => [start, end]),
    weekdaysOnly: true,
    timezone: 'UTC',
    holidayAware: false,
  }
}

const FALLBACK_USD_RUB = 82.27
const FALLBACK_CNY_RUB = 11.6
const RATE_SOURCES = [
  {
    name: 'cbr-xml-daily',
    url: 'https://www.cbr-xml-daily.ru/daily_json.js',
    read(json) {
      const readValute = (code) => {
        const entry = json && json.Valute && json.Valute[code]
        const value = Number(entry && entry.Value) / Number((entry && entry.Nominal) || 1)
        return Number.isFinite(value) && value > 0 ? value : undefined
      }
      const usdRub = readValute('USD')
      if (usdRub === undefined) throw new Error('no Valute.USD.Value')
      return {
        usdRub,
        cnyRub: readValute('CNY'),
        date: typeof json.Date === 'string' ? json.Date.slice(0, 10) : null,
      }
    },
  },
  {
    name: 'open-er-api',
    url: 'https://open.er-api.com/v6/latest/USD',
    read(json) {
      const rates = (json && json.rates) || {}
      const usdRub = Number(rates.RUB)
      if (!Number.isFinite(usdRub) || usdRub <= 0) throw new Error('no rates.RUB')
      const cny = Number(rates.CNY)
      const cnyRub = Number.isFinite(cny) && cny > 0 ? usdRub / cny : undefined
      return {
        usdRub,
        cnyRub,
        date: json && json.time_last_update_utc ? String(json.time_last_update_utc).slice(0, 16) : null,
      }
    },
  },
]
const RATE_TTL_MS = 6 * 60 * 60 * 1000
const RATE_TIMEOUT_MS = 8000
const BALANCE_TTL_MS = 30 * 1000

// ---------------------------------------------------------------------------
// Aggregation parameters
// ---------------------------------------------------------------------------
const PERIOD_DAYS = 30
const CORPUS_TTL_MS = 120 * 1000
const CORPUS_CONCURRENCY = 6
const BY_SEQ_LIMIT = 800
const TURN_LIMIT = 400
const SUBAGENT_TTL_MS = 15 * 1000
const SUBAGENT_MAX_DEPTH = 6
const SUBAGENT_MAX_NODES = 200
const SUMMARY_PATH = '/deepseek-spend/summary'
const PROJECTION_KEY = 'deepseekSpend'
const DAY_MS = 24 * 60 * 60 * 1000

/** The projection registry only calls `.parse()` on its schemas. */
const passthroughSchema = { parse: (value) => value }

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------
function logWarn(ctx, message, error) {
  try {
    const logger = ctx && ctx.logger
    if (logger && typeof logger.warn === 'function') {
      logger.warn(`deepseek-spend: ${message}${error === undefined ? '' : ` (${error instanceof Error ? error.message : String(error)})`}`)
    }
  } catch {
    /* logging must never break the plugin */
  }
}

function isDeepseekProvider(provider) {
  return typeof provider === 'string' && (provider === 'deepseek' || provider.startsWith('deepseek-'))
}

function priceRowFor(model) {
  if (typeof model === 'string') {
    const exact = PRICES[model]
    if (exact !== undefined) return exact
    // Tolerate dated/aliased ids such as `deepseek-flash-2509` or `deepseek-chat-0324`.
    for (const key of Object.keys(PRICES)) {
      if (model === key || model.startsWith(`${key}-`) || model.startsWith(`${key}.`)) return PRICES[key]
    }
    if (model.includes('pro')) return PRICES['deepseek-v4-pro']
  }
  return PRICES[FALLBACK_MODEL]
}

/** Whether an epoch-ms timestamp falls in a DeepSeek peak window (UTC weekdays only). */
function isPeakTime(time) {
  const date = new Date(time)
  const weekday = date.getUTCDay()
  if (weekday === 0 || weekday === 6) return false
  const hour = date.getUTCHours() + date.getUTCMinutes() / 60
  for (const [start, end] of PEAK_UTC_WINDOWS) {
    if (hour >= start && hour < end) return true
  }
  return false
}

function usageTokens(usage) {
  const missIn = Number(usage && usage.inputTokens) || 0
  const cacheHit = Number(usage && usage.cacheReadTokens) || 0
  const cacheWrite = Number(usage && usage.cacheWriteTokens) || 0
  const out = Number(usage && usage.outputTokens) || 0
  return { missIn, cacheHit, cacheWrite, out, total: missIn + cacheHit + cacheWrite + out }
}

/** USD cost of one billed model step. */
function usdCost(model, usage, time) {
  const tokens = usageTokens(usage)
  if (tokens.total === 0) return 0
  const row = priceRowFor(model)
  const tier = isPeakTime(time) ? 1 : 0
  return (
    (tokens.missIn * row.cacheMiss[tier] +
      tokens.cacheWrite * row.cacheMiss[tier] +
      tokens.cacheHit * row.cacheHit[tier] +
      tokens.out * row.output[tier]) /
    1e6
  )
}

function emptyTokens() {
  return { missIn: 0, cacheHit: 0, cacheWrite: 0, out: 0, total: 0 }
}

function addTokens(target, tokens) {
  target.missIn += tokens.missIn
  target.cacheHit += tokens.cacheHit
  target.cacheWrite += tokens.cacheWrite
  target.out += tokens.out
  target.total += tokens.total
  return target
}

function emptyBucket() {
  return { usd: 0, tokens: emptyTokens(), responses: 0 }
}

function addBucket(target, bucket) {
  target.usd += bucket.usd
  target.responses += bucket.responses
  addTokens(target.tokens, bucket.tokens)
  return target
}

function localDayKey(time) {
  const date = new Date(time)
  const year = date.getFullYear()
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${year}-${month}-${day}`
}

function localDayStart(time) {
  const date = new Date(time)
  date.setHours(0, 0, 0, 0)
  return date.getTime()
}

/**
 * Project key of one Session header `cwd`: an absolute directory path with
 * forward slashes and no trailing separator, so two spellings of the same
 * project compare equal. `undefined` means the Session recorded no project.
 */
function normalizeCwd(cwd) {
  if (typeof cwd !== 'string') return undefined
  const slashed = cwd.trim().replace(/\\/g, '/')
  if (slashed === '') return undefined
  const trimmed = slashed.replace(/\/+$/, '')
  return trimmed === '' ? '/' : trimmed
}

/** Display name of a project directory: its last path segment. */
function projectName(cwd) {
  const normalized = normalizeCwd(cwd)
  if (normalized === undefined) return ''
  const parts = normalized.split('/')
  return parts[parts.length - 1] || normalized
}

function stepKey(turn, step) {
  return `${Number(turn) || 0}:${Number(step) || 0}`
}

function parseStepKey(key) {
  const index = key.indexOf(':')
  return index < 0 ? 0 : Number(key.slice(0, index)) || 0
}

// ---------------------------------------------------------------------------
// USD -> RUB rate owner
// ---------------------------------------------------------------------------
const rateState = {
  usdRub: FALLBACK_USD_RUB,
  cnyRub: FALLBACK_CNY_RUB,
  source: 'fallback',
  date: null,
  fetchedAt: 0,
  inFlight: null,
  lastError: null,
}

async function fetchJson(url) {
  if (typeof fetch !== 'function') throw new Error('fetch is unavailable')
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), RATE_TIMEOUT_MS)
  try {
    const response = await fetch(url, {
      signal: controller.signal,
      headers: { accept: 'application/json,text/plain,*/*' },
    })
    if (!response.ok) throw new Error(`HTTP ${response.status}`)
    return await response.json()
  } finally {
    clearTimeout(timer)
  }
}

function refreshRate(ctx) {
  if (rateState.inFlight !== null) return rateState.inFlight
  rateState.inFlight = (async () => {
    for (const source of RATE_SOURCES) {
      try {
        const json = await fetchJson(source.url)
        const parsed = source.read(json)
        rateState.usdRub = parsed.usdRub
        if (parsed.cnyRub !== undefined) rateState.cnyRub = parsed.cnyRub
        rateState.source = source.name
        rateState.date = parsed.date
        rateState.fetchedAt = Date.now()
        rateState.lastError = null
        return rateState
      } catch (error) {
        rateState.lastError = error instanceof Error ? error.message : String(error)
      }
    }
    logWarn(ctx, 'USD->RUB rate refresh failed; keeping the previous value', rateState.lastError)
    return rateState
  })()
  const current = rateState.inFlight
  current
    .catch(() => {})
    .finally(() => {
      if (rateState.inFlight === current) rateState.inFlight = null
    })
  return current
}

function startRateClock(ctx, config) {
  const fallback = Number(config && config.fallbackRate)
  if (Number.isFinite(fallback) && fallback > 0) rateState.usdRub = fallback
  const fallbackCny = Number(config && config.fallbackCnyRate)
  if (Number.isFinite(fallbackCny) && fallbackCny > 0) rateState.cnyRub = fallbackCny
  const refreshHours = Number(config && config.refreshHours)
  const ttl = Number.isFinite(refreshHours) && refreshHours > 0 ? refreshHours * 60 * 60 * 1000 : RATE_TTL_MS
  const tick = () => {
    if (rateState.inFlight === null && Date.now() - rateState.fetchedAt >= ttl) void refreshRate(ctx)
  }
  void refreshRate(ctx)
  const handle = setInterval(tick, Math.min(ttl, 30 * 60 * 1000))
  if (typeof handle.unref === 'function') handle.unref()
  return () => clearInterval(handle)
}

// ---------------------------------------------------------------------------
// Platform account balance (remaining money), converted to rubles
// ---------------------------------------------------------------------------
const balanceState = {
  at: 0,
  payload: null,
  inFlight: null,
  error: null,
}

function walletRub(wallet) {
  const amount = Number(wallet && wallet.balance)
  if (!Number.isFinite(amount)) return 0
  const currency = wallet && wallet.currency
  if (currency === 'CNY') return amount * rateState.cnyRub
  if (currency === 'USD') return amount * rateState.usdRub
  return 0
}

function walletPayload(wallet) {
  return {
    currency: String((wallet && wallet.currency) || ''),
    amount: String((wallet && wallet.balance) || '0'),
    rub: walletRub(wallet),
  }
}

function sumRub(wallets) {
  let total = 0
  for (const wallet of wallets) total += wallet.rub
  return total
}

/**
 * Fetch the DeepSeek Platform wallet balance (the account provider owns the call)
 * and convert every wallet to rubles with the current rates.
 */
async function readBalance(rctx) {
  const now = Date.now()
  if (balanceState.payload !== null && now - balanceState.at < BALANCE_TTL_MS) return balanceState.payload
  if (balanceState.inFlight !== null) return balanceState.inFlight
  const account = rctx.get('deepseekAccount')
  if (account === undefined || typeof account.getBalance !== 'function') {
    balanceState.error = 'account service unavailable'
    return balanceState.payload
  }
  const pending = (async () => {
    try {
      const details = await account.getBalance({
        version: '1.0.0',
        locale: 'ru',
        timezoneOffsetSeconds: -new Date().getTimezoneOffset() * 60,
      })
      if (details === null || details === undefined) {
        balanceState.payload = { available: false, signedOut: true, error: null }
        balanceState.at = Date.now()
        balanceState.error = null
        return balanceState.payload
      }
      if (details.status !== 'ready') {
        balanceState.error = 'balance request failed'
        return balanceState.payload
      }
      const wallets = (details.value || []).map(walletPayload)
      const bonusWallets = (details.bonusWallets || []).map(walletPayload)
      balanceState.payload = {
        available: true,
        signedOut: false,
        rub: sumRub(wallets),
        bonusRub: sumRub(bonusWallets),
        wallets,
        bonusWallets,
        error: null,
        fetchedAt: Date.now(),
      }
      balanceState.at = Date.now()
      balanceState.error = null
      return balanceState.payload
    } catch (error) {
      balanceState.error = error instanceof Error ? error.message : String(error)
      return balanceState.payload
    }
  })()
  balanceState.inFlight = pending
  try {
    return await pending
  } finally {
    if (balanceState.inFlight === pending) balanceState.inFlight = null
  }
}

// ---------------------------------------------------------------------------
// Session-log folds
// ---------------------------------------------------------------------------
/**
 * Fold one Session log into spend facts.
 * @param events committed Session events (oldest first)
 * @param inheritedCount fork-inherited prefix length; those events belong to the parent log
 * @param since only day buckets at or after this epoch-ms are retained
 */
function foldEvents(events, inheritedCount, since) {
  const result = {
    usd: 0,
    tokens: emptyTokens(),
    responses: 0,
    byDay: new Map(),
    bySeq: new Map(),
  }
  for (const event of events) {
    if (event.type !== 'assistant/message') continue
    if (event.surfaceOp !== undefined && event.surfaceOp !== 'append') continue
    if (typeof event.seq === 'number' && typeof inheritedCount === 'number' && event.seq < inheritedCount) continue
    const data = event.data || {}
    const usage = data.usage
    if (!usage) continue
    const source = (data.message && data.message.source) || {}
    if (!isDeepseekProvider(source.provider)) continue
    const tokens = usageTokens(usage)
    if (tokens.total === 0) continue
    const usd = usdCost(source.model, usage, event.time)
    result.usd += usd
    addTokens(result.tokens, tokens)
    result.responses += 1
    result.bySeq.set(stepKey(data.turn, data.step), usd)
    const dayKey = localDayKey(event.time)
    if (event.time >= since) {
      let bucket = result.byDay.get(dayKey)
      if (bucket === undefined) {
        bucket = emptyBucket()
        result.byDay.set(dayKey, bucket)
      }
      bucket.usd += usd
      bucket.responses += 1
      addTokens(bucket.tokens, tokens)
    }
  }
  return result
}

function windowStart(now) {
  return localDayStart(now - (PERIOD_DAYS - 1) * DAY_MS)
}

function periodKeys(now) {
  return {
    today: localDayKey(now),
    week: localDayKey(localDayStart(now) - 6 * DAY_MS),
    month: localDayKey(windowStart(now)),
  }
}

// ---------------------------------------------------------------------------
// Whole-corpus cache for day/week/month aggregates
// ---------------------------------------------------------------------------
const corpus = {
  at: 0,
  sessions: new Map(),
  inFlight: null,
  lastError: null,
}

async function loadCorpus(rctx) {
  const sessionQuery = rctx.get('sessionQuery')
  if (sessionQuery === undefined) {
    throw new Error('sessionQuery is unavailable, so day/week/month totals cannot be computed')
  }
  const records = await sessionQuery.listSessions()
  const since = windowStart(Date.now())
  const next = new Map()
  let cursor = 0
  const worker = async () => {
    while (cursor < records.length) {
      const index = cursor++
      const record = records[index]
      const id = record && record.header && record.header.id
      if (typeof id !== 'string') continue
      try {
        const snapshot = await sessionQuery.readSession(id)
        next.set(id, {
          // `fold.usd` sums the whole log, so the same fold also carries the
          // all-time project total; `byDay` only affects the period buckets.
          fold: foldEvents(snapshot.events, snapshot.inheritedEventCount, since),
          cwd: headerCwd(snapshot.header) ?? headerCwd(record.header),
        })
      } catch (error) {
        corpus.lastError = error instanceof Error ? error.message : String(error)
      }
    }
  }
  await Promise.all(Array.from({ length: CORPUS_CONCURRENCY }, worker))
  corpus.sessions = next
  corpus.at = Date.now()
  return corpus
}

async function ensureCorpus(rctx) {
  if (corpus.at !== 0 && Date.now() - corpus.at < CORPUS_TTL_MS) return corpus
  if (corpus.inFlight !== null) return corpus.inFlight
  const pending = loadCorpus(rctx)
    .catch((error) => {
      corpus.lastError = error instanceof Error ? error.message : String(error)
      return corpus
    })
    .finally(() => {
      if (corpus.inFlight === pending) corpus.inFlight = null
    })
  corpus.inFlight = pending
  return pending
}

function aggregatePeriods(now, liveSessionId, liveFold) {
  const keys = periodKeys(now)
  const totals = { day: emptyBucket(), week: emptyBucket(), month: emptyBucket() }
  const consume = (folded) => {
    for (const [dayKey, bucket] of folded.byDay) {
      if (dayKey > keys.today) continue
      if (dayKey >= keys.month) addBucket(totals.month, bucket)
      if (dayKey >= keys.week) addBucket(totals.week, bucket)
      if (dayKey === keys.today) addBucket(totals.day, bucket)
    }
  }
  for (const [id, entry] of corpus.sessions) {
    if (id === liveSessionId) continue
    consume(entry.fold)
  }
  if (liveFold !== undefined) consume(liveFold)
  return totals
}

/**
 * All-time spend of every locally recorded Session, with no window and no
 * project filter — the whole corpus the popup scans. The live Session replaces
 * its corpus copy so a chat that is still running is counted exactly once.
 */
function aggregateAllChats(liveSessionId, liveFold) {
  const totals = { ...emptyBucket(), sessions: 0 }
  for (const [id, entry] of corpus.sessions) {
    if (id === liveSessionId) continue
    addBucket(totals, entry.fold)
    totals.sessions += 1
  }
  if (liveFold !== undefined) {
    addBucket(totals, liveFold)
    totals.sessions += 1
  }
  return totals
}

/**
 * All-time spend of every locally recorded Session that belongs to one project
 * (the `cwd` in its header), subagent Sessions and teammate Sessions included
 * because they record the same working directory. The live Session replaces its
 * corpus copy so a chat that is still running is counted exactly once.
 */
function aggregateProject(projectCwd, liveSessionId, liveFold) {
  const totals = { ...emptyBucket(), sessions: 0 }
  const want = normalizeCwd(projectCwd)
  if (want === undefined) return totals
  for (const [id, entry] of corpus.sessions) {
    if (id === liveSessionId) continue
    if (entry.cwd !== want) continue
    addBucket(totals, entry.fold)
    totals.sessions += 1
  }
  if (liveFold !== undefined) {
    addBucket(totals, liveFold)
    totals.sessions += 1
  }
  return totals
}

// ---------------------------------------------------------------------------
// Host route payload
// ---------------------------------------------------------------------------
function rubOf(usd) {
  return usd * rateState.usdRub
}

function bucketPayload(bucket) {
  return {
    rub: rubOf(bucket.usd),
    usd: bucket.usd,
    responses: bucket.responses,
    tokens: { ...bucket.tokens },
  }
}

function sessionPayload(fold) {
  return {
    rub: rubOf(fold.usd),
    usd: fold.usd,
    responses: fold.responses,
    tokens: { ...fold.tokens },
  }
}

/**
 * Rebase every ruble of one response on the rate pinned by `summaryPayload`.
 * `usd` is the source of truth, so a rate refresh that lands between two awaits
 * cannot make two rows of the same card use two rates — otherwise the 30-day
 * row and the all-time row (or the project row) would silently disagree.
 */
function pinRate(payload, rate) {
  const apply = (part) => {
    if (part === null || part === undefined || typeof part !== 'object') return
    if (Number.isFinite(part.usd)) part.rub = part.usd * rate
  }
  apply(payload.session)
  apply(payload.sessionTotal)
  apply(payload.sessionTotal && payload.sessionTotal.own)
  apply(payload.subagents)
  if (payload.subagents !== null && payload.subagents !== undefined && Array.isArray(payload.subagents.sessions)) {
    for (const row of payload.subagents.sessions) apply(row)
  }
  apply(payload.project)
  apply(payload.allTime)
  if (payload.periods !== null && payload.periods !== undefined) {
    apply(payload.periods.day)
    apply(payload.periods.week)
    apply(payload.periods.month)
  }
  if (payload.sessionTotal !== null && payload.sessionTotal !== undefined) {
    payload.sessionTotal.subagentRub = (payload.subagents === null || payload.subagents === undefined ? 0 : payload.subagents.usd) * rate
  }
}

/** Header cwd of one Session, normalised for equality checks, or undefined. */
function headerCwd(header) {
  return normalizeCwd(header && header.cwd)
}

function liveSessionSource(rctx, sessionId) {
  const sessions = rctx.get('sessions')
  const session = sessions && typeof sessions.get === 'function' ? sessions.get(sessionId) : undefined
  if (session === undefined) return undefined
  return {
    events: session.snapshotEvents(),
    inheritedCount: session.inheritedEventCount,
    cwd: headerCwd(session.header),
  }
}

async function readPersistedSession(rctx, sessionId) {
  const sessionQuery = rctx.get('sessionQuery')
  if (sessionQuery === undefined) return undefined
  const snapshot = await sessionQuery.readSession(sessionId)
  return {
    events: snapshot.events,
    inheritedCount: snapshot.inheritedEventCount,
    cwd: headerCwd(snapshot.header),
  }
}

async function readSessionSource(rctx, sessionId) {
  const live = liveSessionSource(rctx, sessionId)
  if (live !== undefined) return live
  try {
    return await readPersistedSession(rctx, sessionId)
  } catch {
    return undefined
  }
}

// ---------------------------------------------------------------------------
// Child Sessions (subagents, teammate members) of one chat.
//
// A subagent is a separate Session whose header names its parent and whose
// parent records it in the `subagentCatalog` projection; its model steps are
// billed to the same account, so the chat total has to add them.
// ---------------------------------------------------------------------------
const subagentState = {
  lastError: null,
  bySession: new Map(),
}

function emptySubagentTotals() {
  return { rub: 0, usd: 0, responses: 0, tokens: emptyTokens(), count: 0, sessions: [] }
}

async function disposeObservation(observation) {
  if (observation === null || observation === undefined) return
  const dispose = observation[Symbol.asyncDispose] ?? observation[Symbol.dispose]
  if (typeof dispose !== 'function') return
  try {
    await dispose.call(observation)
  } catch {
    /* releasing an observation must never fail the request */
  }
}

async function readCatalogChildren(rctx, sessionId) {
  const sessionQuery = rctx.get('sessionQuery')
  if (sessionQuery === undefined || typeof sessionQuery.observeSession !== 'function') return []
  const observation = await sessionQuery.observeSession(sessionId, {})
  try {
    const values = observation && observation.projections ? observation.projections.values : undefined
    const entries = values ? values.subagentCatalog : undefined
    if (!Array.isArray(entries)) return []
    const children = []
    for (const entry of entries) {
      if (entry === null || entry === undefined || typeof entry.id !== 'string') continue
      children.push({
        id: entry.id,
        label: typeof entry.label === 'string' ? entry.label : '',
        mode: typeof entry.mode === 'string' ? entry.mode : '',
        createdAt: Number(entry.createdAt) || 0,
      })
    }
    return children
  } finally {
    await disposeObservation(observation)
  }
}

async function collectDescendants(rctx, rootId) {
  const found = new Map()
  const pending = [{ id: rootId, depth: 0 }]
  const seenParents = new Set()
  while (pending.length > 0 && found.size < SUBAGENT_MAX_NODES) {
    const current = pending.shift()
    if (current.depth >= SUBAGENT_MAX_DEPTH) continue
    if (seenParents.has(current.id)) continue
    seenParents.add(current.id)
    let children
    try {
      children = await readCatalogChildren(rctx, current.id)
    } catch (error) {
      subagentState.lastError = error instanceof Error ? error.message : String(error)
      continue
    }
    for (const child of children) {
      if (child.id === rootId || found.has(child.id)) continue
      found.set(child.id, { ...child, parentId: current.id, depth: current.depth + 1 })
      pending.push({ id: child.id, depth: current.depth + 1 })
    }
  }
  return [...found.values()]
}

/** Fold every descendant Session of one chat into one spend total. */
async function subagentTotals(rctx, sessionId) {
  if (typeof sessionId !== 'string' || sessionId === '') return emptySubagentTotals()
  const cached = subagentState.bySession.get(sessionId)
  if (cached !== undefined && Date.now() - cached.at < SUBAGENT_TTL_MS) return cached.value
  const since = windowStart(Date.now())
  const rows = []
  const total = { usd: 0, tokens: emptyTokens(), responses: 0 }
  let descendants = []
  try {
    descendants = await collectDescendants(rctx, sessionId)
  } catch (error) {
    subagentState.lastError = error instanceof Error ? error.message : String(error)
  }
  for (const child of descendants) {
    const source = await readSessionSource(rctx, child.id)
    if (source === undefined) {
      rows.push({ id: child.id, label: child.label, mode: child.mode, parentId: child.parentId, rub: 0, usd: 0, responses: 0, tokens: emptyTokens() })
      continue
    }
    const fold = foldEvents(source.events, source.inheritedCount, since)
    total.usd += fold.usd
    total.responses += fold.responses
    addTokens(total.tokens, fold.tokens)
    rows.push({
      id: child.id,
      label: child.label,
      mode: child.mode,
      parentId: child.parentId,
      rub: rubOf(fold.usd),
      usd: fold.usd,
      responses: fold.responses,
      tokens: { ...fold.tokens },
    })
  }
  rows.sort((left, right) => right.usd - left.usd)
  const value = {
    rub: rubOf(total.usd),
    usd: total.usd,
    responses: total.responses,
    tokens: { ...total.tokens },
    count: rows.length,
    sessions: rows,
  }
  subagentState.bySession.set(sessionId, { at: Date.now(), value })
  return value
}

function sessionIdCandidates(sessionId) {
  const candidates = [sessionId]
  if (sessionId.startsWith('session-')) candidates.push(sessionId.slice('session-'.length))
  else candidates.push(`session-${sessionId}`)
  return candidates
}

/** Resolve the caller's Session id in either the prefixed or the bare form. */
async function resolveSession(rctx, sessionId) {
  for (const candidate of sessionIdCandidates(sessionId)) {
    const live = liveSessionSource(rctx, candidate)
    if (live !== undefined) return { id: candidate, source: live }
    try {
      const persisted = await readPersistedSession(rctx, candidate)
      if (persisted !== undefined) return { id: candidate, source: persisted }
    } catch {
      /* try the next spelling */
    }
  }
  return undefined
}

async function summaryPayload(rctx, sessionId) {
  const now = Date.now()
  const since = windowStart(now)
  // Pin the USD->RUB rate for the whole response: the awaits below can let the
  // background rate refresh land, and no card may mix two rates.
  const rate = rateState.usdRub
  let sessionFold
  let sessionError = null
  let sessionCwd
  let canonicalId = typeof sessionId === 'string' ? sessionId : ''
  if (typeof sessionId === 'string' && sessionId !== '') {
    try {
      const resolved = await resolveSession(rctx, sessionId)
      if (resolved !== undefined) {
        canonicalId = resolved.id
        sessionFold = foldEvents(resolved.source.events, resolved.source.inheritedCount, since)
        sessionCwd = normalizeCwd(resolved.source.cwd)
      } else {
        sessionError = 'session not found'
      }
    } catch (error) {
      sessionError = error instanceof Error ? error.message : String(error)
    }
  }
  let subagents = null
  let subagentsError = null
  if (canonicalId !== '') {
    try {
      subagents = await subagentTotals(rctx, canonicalId)
    } catch (error) {
      subagentsError = error instanceof Error ? error.message : String(error)
    }
  }
  let sessionTotal = null
  if (sessionFold !== undefined) {
    const own = sessionPayload(sessionFold)
    const childRub = subagents === null ? 0 : subagents.rub
    const childUsd = subagents === null ? 0 : subagents.usd
    sessionTotal = {
      rub: own.rub + childRub,
      usd: own.usd + childUsd,
      responses: own.responses + (subagents === null ? 0 : subagents.responses),
      tokens: subagents === null ? own.tokens : addTokens({ ...own.tokens }, subagents.tokens),
      own,
      subagentRub: childRub,
      subagentTokens: subagents === null ? 0 : subagents.tokens.total,
    }
  }
  let periods = null
  let allTotals = null
  let project = null
  let corpusError = null
  try {
    await ensureCorpus(rctx)
    // The canonical id picks the corpus spelling, so a bare id still replaces
    // its own corpus copy instead of being counted twice.
    periods = aggregatePeriods(now, canonicalId, sessionFold)
    // The same corpus without a window: everything ever recorded locally.
    allTotals = aggregateAllChats(canonicalId, sessionFold)
    // A live Session always carries a header, but the stored copy is the more
    // trustworthy source for `cwd`; fall back to it when the live one is bare.
    let projectCwd = sessionCwd
    if (projectCwd === undefined && canonicalId !== '') {
      const stored = corpus.sessions.get(canonicalId)
      projectCwd = stored === undefined ? undefined : stored.cwd
    }
    if (projectCwd !== undefined) {
      project = { cwd: projectCwd, name: projectName(projectCwd), totals: aggregateProject(projectCwd, canonicalId, sessionFold) }
    }
  } catch (error) {
    corpusError = error instanceof Error ? error.message : String(error)
  }
  let balance = null
  try {
    balance = await readBalance(rctx)
  } catch (error) {
    balanceState.error = error instanceof Error ? error.message : String(error)
  }
  const payload = {
    ok: true,
    sessionId: canonicalId === '' ? null : canonicalId,
    session: sessionFold === undefined ? null : sessionPayload(sessionFold),
    sessionTotal,
    subagents,
    subagentsError,
    sessionError,
    periods:
      periods === null
        ? null
        : { day: bucketPayload(periods.day), week: bucketPayload(periods.week), month: bucketPayload(periods.month) },
    allTime: allTotals === null ? null : { sessions: allTotals.sessions, ...bucketPayload(allTotals) },
    project:
      project === null
        ? null
        : { cwd: project.cwd, name: project.name, sessions: project.totals.sessions, ...bucketPayload(project.totals) },
    corpusError,
    balance: balance === null ? null : { ...balance, error: balance.error ?? balanceState.error },
    rate: {
      usdRub: rate,
      cnyRub: rateState.cnyRub,
      source: rateState.source,
      date: rateState.date,
      fetchedAt: rateState.fetchedAt,
      fallback: rateState.source === 'fallback',
    },
    periodDays: PERIOD_DAYS,
    schedule: schedulePayload(),
    scanAgeMs: corpus.at === 0 ? null : Math.max(0, now - corpus.at),
    generatedAt: now,
  }
  pinRate(payload, rate)
  return payload
}

// ---------------------------------------------------------------------------
// Session projection: current-chat spend, pushed after every assistant message
// ---------------------------------------------------------------------------
function projectionDefinition() {
  return {
    key: PROJECTION_KEY,
    stateVersion: 2,
    stateSchema: passthroughSchema,
    init(_header, inheritedEventCount) {
      return {
        inheritedCount: typeof inheritedEventCount === 'number' ? inheritedEventCount : 0,
        usd: 0,
        tokens: emptyTokens(),
        responses: 0,
        bySeq: {},
        turns: {},
      }
    },
    apply(state, event) {
      if (event.type === 'turn/end') {
        if (typeof event.seq === 'number' && event.seq < state.inheritedCount) return state
        const data = event.data || {}
        const turn = Number(data.turn)
        if (!Number.isFinite(turn)) return state
        const current = state.turns[turn]
        if (current === undefined || current.ended === true) return state
        return { ...state, turns: { ...state.turns, [turn]: { ...current, ended: true } } }
      }
      if (event.type !== 'assistant/message') return state
      if (event.surfaceOp !== undefined && event.surfaceOp !== 'append') return state
      if (typeof event.seq === 'number' && event.seq < state.inheritedCount) return state
      const data = event.data || {}
      const usage = data.usage
      if (!usage) return state
      const source = (data.message && data.message.source) || {}
      if (!isDeepseekProvider(source.provider)) return state
      const tokens = usageTokens(usage)
      if (tokens.total === 0) return state
      const usd = usdCost(source.model, usage, event.time)
      const turn = Number(data.turn) || 0
      const step = Number(data.step) || 0
      const bySeq = { ...state.bySeq }
      bySeq[stepKey(turn, step)] = usd
      const size = Object.keys(bySeq).length
      if (size > BY_SEQ_LIMIT) {
        const overflow = Object.keys(bySeq)
          .sort((left, right) => parseStepKey(left) - parseStepKey(right))
          .slice(0, size - BY_SEQ_LIMIT)
        for (const key of overflow) delete bySeq[key]
      }
      const previous = state.turns[turn]
      const turns = { ...state.turns }
      turns[turn] = {
        usd: (previous === undefined ? 0 : previous.usd) + usd,
        tokens: addTokens({ ...(previous === undefined ? emptyTokens() : previous.tokens) }, tokens),
        steps: (previous === undefined ? 0 : previous.steps) + 1,
        lastStep: step,
        ended: false,
        model: typeof source.model === 'string' ? source.model : previous === undefined ? '' : previous.model,
      }
      const turnKeys = Object.keys(turns).map(Number).sort((left, right) => left - right)
      if (turnKeys.length > TURN_LIMIT) {
        for (const key of turnKeys.slice(0, turnKeys.length - TURN_LIMIT)) delete turns[key]
      }
      return {
        inheritedCount: state.inheritedCount,
        usd: state.usd + usd,
        tokens: addTokens({ ...state.tokens }, tokens),
        responses: state.responses + 1,
        bySeq,
        turns,
      }
    },
    wire: {
      summary: false,
      viewSchema: passthroughSchema,
      view(state) {
        const rate = rateState.usdRub
        const bySeq = {}
        for (const key of Object.keys(state.bySeq)) bySeq[key] = rubOf(state.bySeq[key])
        const turns = {}
        for (const key of Object.keys(state.turns)) {
          const turn = state.turns[key]
          turns[key] = {
            rub: rubOf(turn.usd),
            usd: turn.usd,
            tokens: { ...turn.tokens },
            steps: turn.steps,
            lastStep: turn.lastStep,
            ended: turn.ended === true,
            model: turn.model,
          }
        }
        return {
          rub: rubOf(state.usd),
          usd: state.usd,
          responses: state.responses,
          tokens: { ...state.tokens },
          bySeq,
          turns,
          rate,
          rateSource: rateState.source,
          rateDate: rateState.date,
          schedule: schedulePayload(),
          generatedAt: Date.now(),
        }
      },
    },
  }
}

// ---------------------------------------------------------------------------
// Plugin
// ---------------------------------------------------------------------------
export function apply(ctx, config) {
  ctx.effect(() => startRateClock(ctx, config), 'deepseek-spend rate clock')

  ctx.inject(['sessionProjections'], (pctx) => {
    const registration = pctx.sessionProjections.register(projectionDefinition())
    if (registration && typeof registration.catch === 'function') {
      registration.catch((error) => logWarn(pctx, 'projection registration failed', error))
    }
  })

  ctx.inject(['webServer'], (wctx) => {
    const route = {
      kind: 'exact',
      path: SUMMARY_PATH,
      async resource(request) {
        try {
          const url = new URL(request.url, 'http://localhost')
          const sessionId = url.searchParams.get('sessionId')
          const payload = await summaryPayload(wctx, sessionId === null ? '' : sessionId)
          return new Response(JSON.stringify(payload), {
            status: 200,
            headers: {
              'content-type': 'application/json; charset=utf-8',
              'cache-control': 'no-store',
            },
          })
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          return new Response(JSON.stringify({ ok: false, error: message }), {
            status: 500,
            headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
          })
        }
      },
    }
    wctx.effect(() => wctx.webServer.register(route), 'deepseek-spend summary route')

    // Warm the corpus scan shortly after activation so the first popup does not
    // pay for it; repeated scans are still gated by CORPUS_TTL_MS.
    const warmup = setTimeout(() => {
      void ensureCorpus(wctx).catch(() => {})
    }, 2500)
    if (typeof warmup.unref === 'function') warmup.unref()
    wctx.effect(() => () => clearTimeout(warmup), 'deepseek-spend corpus warmup')
  })
}
