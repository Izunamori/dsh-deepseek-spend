/**
 * Client half of the "DeepSeek spend" plugin.
 *
 * Renders three surfaces, all fed by the Host half:
 *  - a compact ruble pill in `conversation.composer.dock` for the current chat;
 *  - a portaled hover/focus popup with day/week/month rubles AND tokens, the
 *    remaining DeepSeek Platform balance, and the current USD->RUB rate;
 *  - one small "cost of this answer" row under every finished DeepSeek answer
 *    (a Chat node Definition + renderer).
 *
 * The current-chat figures come from the `deepseekSpend` Session projection, so
 * they update after every assistant message without polling. The day/week/month
 * aggregates and the balance come from the Host route
 * `/deepseek-spend/summary`, re-fetched whenever the projection changes.
 */
window.__ModuleLoader__.load({
  id: '@local/deepseek-spend',
  factory(require) {
    const React = require('react')
    const ReactDOM = require('react-dom')
    const h = React.createElement

    const NS = 'deepseekSpend'
    const PROJECTION_KEY = 'deepseekSpend'
    const SUMMARY_ROUTE = 'deepseek-spend/summary'
    const REFRESH_INTERVAL_MS = 60000

    // -----------------------------------------------------------------------
    // Locale dictionaries (host plugin inventory reads ./locale/*.json)
    // -----------------------------------------------------------------------
    const EN = {
      'badge.title': 'DeepSeek spend',
      'badge.chat': 'This chat',
      'badge.allChat': 'All This chat',
      'badge.allChats': 'All chats',
      'badge.project': 'Project',
      'badge.projectTotal': 'All time',
      'badge.allTime': 'All time',
      'badge.today': 'Today',
      'badge.week': '7 days',
      'badge.month': '30 days',
      'badge.tokens': 'tokens',
      'badge.tokensShort': 'tok.',
      'badge.balance': 'Balance left',
      'badge.bonus': 'bonus',
      'badge.signedOut': 'Sign in to see the balance',
      'badge.balanceUnavailable': 'Balance unavailable',
      'badge.rate': 'Rate',
      'badge.updated': 'updated',
      'badge.loading': 'Calculating…',
      'badge.subagents': 'Subagents',
      'badge.steps': 'steps',
      'badge.perAnswer': 'DeepSeek spend for this answer',
      'badge.open': 'Show DeepSeek spend and balance',
      'badge.summary': 'Summary',
      'badge.peakAria': 'DeepSeek peak and off-peak hours',
      'badge.peakTitle': 'DeepSeek peak hours',
      'badge.peakWeekdays': 'Mon–Fri',
      'badge.peakDaily': 'Every day',
      'badge.peakBeijing': 'Beijing, UTC+8',
      'badge.peakLocal': 'your time',
      'badge.peakNowPeak': 'Now: peak hours',
      'badge.peakNowOff': 'Now: off-peak',
      'badge.peakUntilPeak': 'Until peak hours',
      'badge.peakUntilOff': 'Until off-peak hours',
      'badge.peakDiscount': 'Peak hours bill at the full rate; off-peak is 50% cheaper.',
      'badge.peakHoliday': 'Chinese public holidays are not modelled.',
      'badge.unitDay': 'd',
      'badge.unitHour': 'h',
      'badge.unitMinute': 'min',
      'badge.lessMinute': 'less than a minute',
    }
    const RU = {
      'badge.title': 'Траты DeepSeek',
      'badge.chat': 'Этот чат',
      'badge.allChat': 'Весь этот чат',
      'badge.allChats': 'Все чаты',
      'badge.project': 'Проект',
      'badge.projectTotal': 'За всё время',
      'badge.allTime': 'За всё время',
      'badge.today': 'Сегодня',
      'badge.week': 'Неделя',
      'badge.month': 'Месяц',
      'badge.tokens': 'токенов',
      'badge.tokensShort': 'ток.',
      'badge.balance': 'Остаток',
      'badge.bonus': 'бонус',
      'badge.signedOut': 'Войдите, чтобы видеть баланс',
      'badge.balanceUnavailable': 'Баланс недоступен',
      'badge.rate': 'Курс',
      'badge.updated': 'обновлено',
      'badge.loading': 'Считаю…',
      'badge.subagents': 'Подагенты',
      'badge.steps': 'шагов',
      'badge.perAnswer': 'Расход DeepSeek за этот ответ',
      'badge.open': 'Показать траты DeepSeek и баланс',
      'badge.summary': 'Summary',
      'badge.peakAria': 'Пиковые и непиковые часы DeepSeek',
      'badge.peakTitle': 'Пиковые часы DeepSeek',
      'badge.peakWeekdays': 'Пн–Пт',
      'badge.peakDaily': 'Каждый день',
      'badge.peakBeijing': 'Пекин, UTC+8',
      'badge.peakLocal': 'у вас',
      'badge.peakNowPeak': 'Сейчас: пиковые часы',
      'badge.peakNowOff': 'Сейчас: непиковые часы',
      'badge.peakUntilPeak': 'До пиковых',
      'badge.peakUntilOff': 'До непиковых',
      'badge.peakDiscount': 'В пиковые часы — полная цена, в непиковые — на 50% дешевле.',
      'badge.peakHoliday': 'Праздники КНР не учитываются.',
      'badge.unitDay': 'д',
      'badge.unitHour': 'ч',
      'badge.unitMinute': 'мин',
      'badge.lessMinute': 'меньше минуты',
    }

    // -----------------------------------------------------------------------
    // Formatting
    // -----------------------------------------------------------------------
    const rubFormat = new Intl.NumberFormat('ru-RU', {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    })

    function formatRub(value) {
      const amount = Number(value)
      if (!Number.isFinite(amount)) return '—'
      return `${rubFormat.format(amount)} ₽`
    }

    function trimDecimal(text) {
      return text.replace(/\.0+$/, '').replace(/(\.\d)0$/, '$1').replace('.', ',')
    }

    function formatCount(value) {
      const amount = Number(value)
      if (!Number.isFinite(amount)) return '—'
      // Short suffixes keep the token column narrow: `10m` reads as ten million.
      if (amount >= 1000000) return `${trimDecimal((amount / 1000000).toFixed(2))}m`
      if (amount >= 1000) {
        // A thousand-scaled value must never print as `1000k`.
        if (amount >= 999950) return `${trimDecimal((amount / 1000000).toFixed(2))}m`
        return `${trimDecimal((amount / 1000).toFixed(1))}k`
      }
      return String(Math.round(amount))
    }

    function formatTokens(value, t) {
      if (!Number.isFinite(Number(value))) return '—'
      return `${formatCount(value)} ${t('badge.tokensShort')}`
    }

    function currencySymbol(currency) {
      if (currency === 'CNY') return 'CN¥'
      if (currency === 'USD') return '$'
      return currency || ''
    }

    function formatWallet(wallet) {
      const amount = Number(wallet && wallet.amount)
      const text = Number.isFinite(amount) ? trimDecimal(amount.toFixed(2)) : String((wallet && wallet.amount) || '')
      return `${text} ${currencySymbol(wallet && wallet.currency)}`.trim()
    }

    function formatClock(time) {
      if (!Number.isFinite(Number(time))) return ''
      try {
        return new Date(Number(time)).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' })
      } catch {
        return ''
      }
    }

    function formatRate(value) {
      const amount = Number(value)
      if (!Number.isFinite(amount)) return '—'
      return trimDecimal(amount.toFixed(2))
    }

    // -----------------------------------------------------------------------
    // Billing schedule (peak / off-peak indicator)
    //
    // The windows travel in the Host projection (`schedule.peakWindowsUtc`), so
    // the dot can never disagree with the prices the Host actually charges.
    // The fallback below mirrors `PEAK_UTC_WINDOWS` in index.js for the moment
    // before the first projection frame arrives.
    // -----------------------------------------------------------------------
    const DEFAULT_SCHEDULE = { peakWindowsUtc: [[1, 4], [6, 10]], weekdaysOnly: true }
    const BEIJING_OFFSET_MIN = 8 * 60

    // #region peak-math
    /** Normalise the Host-supplied windows into `[startHour, endHour]` pairs. */
    function normalizeWindows(schedule) {
      const raw = schedule && Array.isArray(schedule.peakWindowsUtc) ? schedule.peakWindowsUtc : DEFAULT_SCHEDULE.peakWindowsUtc
      const windows = []
      for (const entry of raw) {
        if (!Array.isArray(entry) || entry.length < 2) continue
        const start = Number(entry[0])
        const end = Number(entry[1])
        if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) continue
        windows.push([Math.max(0, Math.min(24, start)), Math.max(0, Math.min(24, end))])
      }
      return windows.length > 0 ? windows : DEFAULT_SCHEDULE.peakWindowsUtc.map(([start, end]) => [start, end])
    }

    /** Whether `ms` falls in a peak window (UTC hours, weekday-only by default). */
    function isPeakAt(ms, windows, weekdaysOnly) {
      const date = new Date(ms)
      if (weekdaysOnly !== false) {
        const weekday = date.getUTCDay()
        if (weekday === 0 || weekday === 6) return false
      }
      const hour = date.getUTCHours() + date.getUTCMinutes() / 60 + date.getUTCSeconds() / 3600
      for (const [start, end] of windows) if (hour >= start && hour < end) return true
      return false
    }

    /** First whole-minute instant after `ms` at which the peak flag flips. */
    function nextTransitionAt(ms, windows, weekdaysOnly) {
      const current = isPeakAt(ms, windows, weekdaysOnly)
      let probe = Math.floor(ms / 60000) * 60000 + 60000
      const limit = ms + 8 * 24 * 60 * 60 * 1000
      while (probe < limit) {
        if (isPeakAt(probe, windows, weekdaysOnly) !== current) return probe
        probe += 60000
      }
      return null
    }

    /** Windows expressed as minute ranges on a local clock with `offsetMin`. */
    function rangesForOffset(windows, offsetMin) {
      const segments = []
      for (const [start, end] of windows) {
        let from = (start * 60 + offsetMin) % 1440
        let to = (end * 60 + offsetMin) % 1440
        if (from < 0) from += 1440
        if (to <= 0) to += 1440
        if (to > from) segments.push([from, to])
        else {
          segments.push([from, 1440])
          segments.push([0, to])
        }
      }
      return segments
    }

    function formatMinutesOfDay(minutes) {
      const hour = Math.floor(minutes / 60)
      const minute = minutes % 60
      return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`
    }

    function formatRanges(segments) {
      return segments.map(([from, to]) => `${formatMinutesOfDay(from)}–${formatMinutesOfDay(to)}`).join(', ')
    }

    /** Compact duration such as `1 д 3 ч` / `2 h 15 min`. */
    function formatDuration(ms, t) {
      const totalMinutes = Math.max(0, Math.round(ms / 60000))
      if (totalMinutes < 1) return t('badge.lessMinute')
      const days = Math.floor(totalMinutes / 1440)
      const hours = Math.floor((totalMinutes % 1440) / 60)
      const minutes = totalMinutes % 60
      const parts = []
      if (days > 0) parts.push(`${days} ${t('badge.unitDay')}`)
      if (hours > 0) parts.push(`${hours} ${t('badge.unitHour')}`)
      if (minutes > 0 && days === 0) parts.push(`${minutes} ${t('badge.unitMinute')}`)
      return parts.join(' ')
    }

    /** Re-renders the caller every `intervalMs` so a live countdown stays live. */
    function useNow(intervalMs) {
      const [now, setNow] = React.useState(() => Date.now())
      React.useEffect(() => {
        const handle = setInterval(() => setNow(Date.now()), intervalMs)
        return () => clearInterval(handle)
      }, [intervalMs])
      return now
    }
    // #endregion peak-math

    /** Compare two Session ids, tolerating an optional `session-` prefix. */
    function sameSession(left, right) {
      if (typeof left !== 'string' || typeof right !== 'string') return false
      const strip = (value) => (value.startsWith('session-') ? value.slice('session-'.length) : value)
      return strip(left) === strip(right)
    }

    /** Subagent share reported for the chat currently shown by the badge. */
    function subagentShare(summary, sessionId) {
      const data = summary && summary.data
      if (!data || data.sessionId === null || data.sessionId === undefined || !sameSession(data.sessionId, sessionId)) return 0
      const total = data.sessionTotal
      if (!total) return 0
      const rub = Number(total.subagentRub)
      return Number.isFinite(rub) && rub > 0 ? rub : 0
    }

    /** Chat row: own spend from the live projection plus the subagent share from the route. */
    function sessionRowData(summary, spend, t) {
      const data = summary && summary.data
      const total = data ? data.sessionTotal : null
      const own = total && total.own ? total.own : data ? data.session : null
      let rub
      let tokens
      if (spend !== undefined && spend !== null) {
        rub = Number(spend.rub)
        tokens = spend.tokens ? Number(spend.tokens.total) : 0
      } else if (own !== null) {
        rub = Number(own.rub)
        tokens = own.tokens ? Number(own.tokens.total) : 0
      } else {
        return { money: '—', tokens: '', ownMoney: '—', ownTokens: '', subagents: null }
      }
      const subRub = total && Number.isFinite(Number(total.subagentRub)) ? Number(total.subagentRub) : 0
      const subTokens = total && Number.isFinite(Number(total.subagentTokens)) ? Number(total.subagentTokens) : 0
      const ownRub = Number.isFinite(rub) ? rub : 0
      const ownTokens = Number.isFinite(tokens) ? tokens : 0
      return {
        money: formatRub(ownRub + subRub),
        tokens: formatTokens(ownTokens + subTokens, t),
        ownMoney: formatRub(ownRub),
        ownTokens: formatTokens(ownTokens, t),
        subagents: subRub > 0 || subTokens > 0 ? { rub: subRub, tokens: subTokens } : null,
      }
    }

    // -----------------------------------------------------------------------
    // Styles (theme tokens only; no host primitive imports)
    // -----------------------------------------------------------------------
    const CSS = `
.dsx-anchor{display:inline-flex;align-items:center;min-width:0;font-size:calc(var(--dsh-content-font-size-secondary,13px) - 1px);line-height:calc(20px + var(--dsh-content-font-delta-secondary,0px))}
.dsx-peak{display:inline-flex;align-items:center;justify-content:center;flex:none;width:18px;height:18px;margin-right:-3px;padding:0;border:0;border-radius:var(--dsw-radius-sm);background:0 0;color:inherit;cursor:pointer}
.dsx-peak:hover,.dsx-peak[aria-expanded="true"]{background:var(--dsw-alias-interactive-bg-hover)}
.dsx-dot{display:inline-block;flex:none;width:7px;height:7px;border-radius:50%}
.is-peak .dsx-dot{background:var(--dsw-alias-state-error-primary);box-shadow:0 0 6px 1px var(--dsw-alias-state-error-primary)}
.is-off .dsx-dot{background:var(--dsw-alias-state-success-primary);box-shadow:0 0 6px 1px var(--dsw-alias-state-success-primary)}
.dsx-pill{box-sizing:border-box;display:inline-flex;align-items:center;gap:6px;max-width:100%;padding:1px 8px;border:0;border-radius:var(--dsw-radius-sm);background:0 0;color:var(--dsw-alias-label-tertiary);font:inherit;font-variant-numeric:tabular-nums;line-height:inherit;white-space:nowrap;cursor:pointer}
.dsx-pill .dsx-pill-label{overflow:hidden;text-overflow:ellipsis;min-width:0}
.dsx-pill:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-secondary)}
.dsx-pill[aria-expanded="true"]{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-secondary)}
.dsx-period{color:var(--dsw-alias-label-caption);font-size:11px;margin-left:2px}
.dsx-pop{position:fixed;z-index:100;box-sizing:border-box;overflow:auto;overscroll-behavior:contain;max-height:calc(100vh - 24px);padding:10px 12px 9px;border-radius:12px;color:var(--dsw-alias-label-primary);font-size:12px;line-height:18px;background:var(--dsw-specific-menu);backdrop-filter:var(--dsw-menu-backdrop-filter,none);box-shadow:var(--dsw-elevation-prominent);border:.5px solid var(--dsw-alias-border-l1)}
.dsx-pop-head{display:flex;align-items:baseline;justify-content:space-between;gap:8px;margin-bottom:4px}
.dsx-pop-title{font-size:13px;font-weight:500;color:var(--dsw-alias-label-primary)}
.dsx-pop-updated{font-size:11px;color:var(--dsw-alias-label-caption);white-space:nowrap}
.dsx-row{display:flex;align-items:baseline;gap:8px;padding:1px 0}
.dsx-row-label{flex:1 1 auto;min-width:0;color:var(--dsw-alias-label-secondary)}
.dsx-row-tokens{flex:none;color:var(--dsw-alias-label-tertiary);font-variant-numeric:tabular-nums;white-space:nowrap}
.dsx-row-money{flex:none;min-width:76px;text-align:right;color:var(--dsw-alias-label-primary);font-variant-numeric:tabular-nums;white-space:nowrap}
.dsx-section{display:flex;align-items:center;gap:6px;margin:8px 0 2px;color:var(--dsw-alias-label-caption);font-size:11px}
.dsx-section:after{content:"";flex:1 1 auto;height:.5px;background:var(--dsw-alias-border-l1)}
.dsx-dim{color:var(--dsw-alias-label-tertiary)}
.dsx-err{color:var(--dsw-alias-state-error-primary);font-size:11px;margin-top:6px}
.dsx-foot{margin-top:8px;padding-top:7px;border-top:.5px solid var(--dsw-alias-border-l1);color:var(--dsw-alias-label-caption);font-size:11px;line-height:16px;display:flex;flex-wrap:wrap;justify-content:space-between;gap:4px 10px}
.dsx-answer{display:flex;align-items:baseline;gap:6px;margin:2px 0 0;color:var(--dsw-alias-label-tertiary);font-size:calc(var(--dsh-content-font-size-secondary,13px) - 1px);line-height:calc(20px + var(--dsh-content-font-delta-secondary,0px));font-variant-numeric:tabular-nums;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.dsx-answer .dsx-answer-model{color:var(--dsw-alias-label-caption)}
.dsx-answer .dsx-answer-label{color:var(--dsw-alias-label-caption)}
.dsx-peak-pop{width:302px}
.dsx-peak-line{margin-top:3px;color:var(--dsw-alias-label-secondary)}
.dsx-peak-dim{color:var(--dsw-alias-label-caption)}
.dsx-peak-state{display:flex;align-items:center;gap:6px;margin-top:8px;padding-top:7px;border-top:.5px solid var(--dsw-alias-border-l1);color:var(--dsw-alias-label-primary);font-weight:500}
.dsx-peak-state .dsx-dot{box-shadow:none}
.dsx-peak-count{margin-top:2px;color:var(--dsw-alias-label-secondary)}
.dsx-peak-count b{font-weight:500;color:var(--dsw-alias-label-primary);font-variant-numeric:tabular-nums}
.dsx-peak-note{margin-top:6px;color:var(--dsw-alias-label-caption);font-size:11px;line-height:16px}
`

    function installStyles() {
      const tagId = '@local/deepseek-spend/client.css'
      if (typeof document === 'undefined') return () => {}
      const existing = document.querySelector(`style[data-plugin-css=${JSON.stringify(tagId)}]`)
      if (existing !== null) return () => {}
      const tag = document.createElement('style')
      tag.dataset.plugin = '@local/deepseek-spend'
      tag.dataset.pluginCss = tagId
      tag.textContent = CSS
      document.head.appendChild(tag)
      return () => {
        tag.remove()
      }
    }

    // -----------------------------------------------------------------------
    // Summary fetch hook
    // -----------------------------------------------------------------------
    function useSummary(sessionId, refreshKey) {
      const [state, setState] = React.useState({ data: null, error: null, loading: false })
      const ticketRef = React.useRef(0)
      const lastAtRef = React.useRef(0)
      const sessionRef = React.useRef(sessionId)
      sessionRef.current = sessionId

      const load = React.useCallback(
        (options) => {
          const force = options === true || (options && options.force === true)
          if (!force && Date.now() - lastAtRef.current < 4000) return
          lastAtRef.current = Date.now()
          const ticket = ++ticketRef.current
          const id = sessionRef.current
          setState((previous) => ({ data: previous.data, error: previous.error, loading: true }))
          const url = `${SUMMARY_ROUTE}?sessionId=${encodeURIComponent(String(id || ''))}`
          Promise.resolve()
            .then(() =>
              fetch(url, { headers: { accept: 'application/json' }, credentials: 'same-origin' }),
            )
            .then((response) => {
              if (!response.ok) throw new Error(`HTTP ${response.status}`)
              return response.json()
            })
            .then((payload) => {
              if (ticket !== ticketRef.current) return
              if (payload && payload.ok) setState({ data: payload, error: null, loading: false })
              else setState((previous) => ({ data: previous.data, error: (payload && payload.error) || 'bad payload', loading: false }))
            })
            .catch((error) => {
              if (ticket !== ticketRef.current) return
              setState((previous) => ({ data: previous.data, error: error && error.message ? error.message : String(error), loading: false }))
            })
        },
        [],
      )

      React.useEffect(() => {
        lastAtRef.current = 0
        load(true)
        // eslint-disable-next-line react-hooks/exhaustive-deps
      }, [load, sessionId, refreshKey])

      React.useEffect(() => {
        const handle = setInterval(() => load(), REFRESH_INTERVAL_MS)
        return () => clearInterval(handle)
      }, [load])

      return { data: state.data, error: state.error, loading: state.loading, reload: load }
    }

    // -----------------------------------------------------------------------
    // Anchored popup geometry
    // -----------------------------------------------------------------------
    const POPUP_WIDTH = 330
    // Head + chat block + project block + period section + all-time row + balance + footer.
    const POPUP_ESTIMATED_HEIGHT = 308
    const PEAK_POPUP_WIDTH = 302
    const PEAK_POPUP_ESTIMATED_HEIGHT = 190

    function computePosition(trigger, width = POPUP_WIDTH, height = POPUP_ESTIMATED_HEIGHT, baseline = null) {
      if (trigger === null || trigger === undefined || typeof window === 'undefined') return null
      const rect = trigger.getBoundingClientRect()
      const base = baseline === null || baseline === undefined ? rect : baseline.getBoundingClientRect()
      const clampedWidth = Math.min(width, window.innerWidth - 16)
      let left = rect.left + rect.width / 2 - clampedWidth / 2
      left = Math.max(8, Math.min(left, window.innerWidth - clampedWidth - 8))
      const gap = 10
      if (base.top - height - gap >= 8) {
        // Anchor by the BOTTOM edge, not by a guessed height: every popup keeps
        // the same gap over the dock regardless of how tall its content is, and
        // all of them sit on one visible line.
        return { left, width: clampedWidth, bottom: window.innerHeight - base.top + gap, maxHeight: base.top - gap - 8 }
      }
      const belowTop = base.bottom + gap
      return {
        left,
        width: clampedWidth,
        top: belowTop,
        maxHeight: Math.max(120, window.innerHeight - belowTop - 8),
      }
    }

    /** Inline style for a computed popup position (bottom-anchored or below the dock). */
    function positionStyle(position) {
      if (position === null) return { visibility: 'hidden', left: 0, top: 0 }
      const style = { left: `${position.left}px`, width: `${position.width}px` }
      if (position.bottom !== undefined) style.bottom = `${position.bottom}px`
      if (position.top !== undefined) style.top = `${position.top}px`
      if (position.maxHeight !== undefined) style.maxHeight = `${position.maxHeight}px`
      return style
    }

    // -----------------------------------------------------------------------
    // Popup body
    // -----------------------------------------------------------------------
    function DataRow(label, money, tokensText) {
      return h(
        'div',
        { className: 'dsx-row', key: String(label) },
        h('span', { className: 'dsx-row-label' }, label),
        h('span', { className: 'dsx-row-tokens' }, tokensText || ''),
        h('span', { className: 'dsx-row-money' }, money),
      )
    }

    function periodRows(data, t) {
      const periods = data && data.periods
      if (!periods) return []
      const rows = []
      const items = [
        ['badge.today', periods.day],
        ['badge.week', periods.week],
        ['badge.month', periods.month],
      ]
      for (const [labelKey, bucket] of items) {
        const money = bucket ? formatRub(bucket.rub) : '—'
        const tokensText = bucket && bucket.tokens ? formatTokens(bucket.tokens.total, t) : ''
        rows.push(DataRow(t(labelKey), money, tokensText))
      }
      return rows
    }

    function balanceRow(data, t) {
      const balance = data && data.balance
      if (data === null) return DataRow(t('badge.balance'), '—', t('badge.loading'))
      if (balance === null) return DataRow(t('badge.balance'), '—', t('badge.balanceUnavailable'))
      if (balance.signedOut) return DataRow(t('badge.balance'), '—', t('badge.signedOut'))
      if (!balance.available) return DataRow(t('badge.balance'), '—', t('badge.balanceUnavailable'))
      const bonus = Number(balance.bonusRub) || 0
      const total = (Number(balance.rub) || 0) + bonus
      const wallets = (balance.wallets || []).map(formatWallet).join(' · ')
      const notes = wallets === '' ? '' : wallets
      return DataRow(t('badge.balance'), formatRub(total), notes)
    }

    function popupBody(props) {
      const { summary, spend, t } = props
      const data = summary.data
      const updated = data && data.generatedAt ? formatClock(data.generatedAt) : ''
      const children = [
        h(
          'div',
          { className: 'dsx-pop-head', key: 'head' },
          h('span', { className: 'dsx-pop-title' }, t('badge.title')),
          h('span', { className: 'dsx-pop-updated' }, updated === '' ? '' : `${t('badge.updated')} ${updated}`),
        ),
      ]

      const sessionRow = sessionRowData(summary, spend, t)
      children.push(DataRow(t('badge.allChat'), sessionRow.money, sessionRow.tokens))
      // Split the total only when subagents actually spent something: otherwise
      // "This chat" would repeat the total and "Subagents" would be a zero.
      if (sessionRow.subagents !== null) {
        children.push(DataRow(t('badge.chat'), sessionRow.ownMoney, sessionRow.ownTokens))
        children.push(DataRow(t('badge.subagents'), formatRub(sessionRow.subagents.rub), formatTokens(sessionRow.subagents.tokens, t)))
      }

      // The project block sits between the chat and the whole-corpus periods:
      // it is an all-time total for the working directory the chat was started
      // in, so it never depends on the 30-day window.
      const project = data && data.project
      if (project && project.cwd) {
        children.push(
          h('div', { className: 'dsx-section', key: 'project-section' }, `${t('badge.project')} · ${project.name}`),
        )
        children.push(DataRow(t('badge.projectTotal'), formatRub(project.rub), project.tokens ? formatTokens(project.tokens.total, t) : ''))
      }

      children.push(h('div', { className: 'dsx-section', key: 'section' }, t('badge.allChats')))
      const rows = periodRows(data, t)
      if (rows.length === 0) {
        children.push(DataRow(t('badge.loading'), '—', ''))
      } else {
        for (const row of rows) children.push(row)
      }
      // The 30-day window is followed by the all-time total of the same corpus:
      // every chat ever recorded locally, not just this project.
      const allTime = data && data.allTime
      if (allTime) {
        children.push(
          DataRow(t('badge.allTime'), formatRub(allTime.rub), allTime.tokens ? formatTokens(allTime.tokens.total, t) : ''),
        )
      }
      if (data !== null) children.push(balanceRow(data, t))

      const rate = data && data.rate
      const rateText = rate ? `${t('badge.rate')}: ${formatRate(rate.usdRub)} ₽/$ · ${formatRate(rate.cnyRub)} ₽/¥` : ''
      const footRight =
        summary.error !== null
          ? h('span', { className: 'dsx-err' }, summary.error)
          : data && data.corpusError
            ? h('span', { className: 'dsx-err' }, data.corpusError)
            : null
      children.push(
        h(
          'div',
          { className: 'dsx-foot', key: 'foot' },
          h('span', null, rateText),
          footRight,
        ),
      )
      return children
    }

    // -----------------------------------------------------------------------
    // Peak / off-peak hover card (opened by the dot left of the cost pill)
    // -----------------------------------------------------------------------
    function peakPopupBody(props) {
      const { peak, next, now, windows, weekdaysOnly, t } = props
      const offsetMin = -new Date(now).getTimezoneOffset()
      const weekdayLabel = weekdaysOnly === false ? t('badge.peakDaily') : t('badge.peakWeekdays')
      const children = [
        h('div', { className: 'dsx-pop-title', key: 'title' }, t('badge.peakTitle')),
        h(
          'div',
          { className: 'dsx-peak-line', key: 'beijing' },
          h('span', { className: 'dsx-peak-dim' }, `${weekdayLabel} `),
          formatRanges(rangesForOffset(windows, BEIJING_OFFSET_MIN)),
          h('span', { className: 'dsx-peak-dim' }, ` (${t('badge.peakBeijing')})`),
        ),
      ]
      if (offsetMin !== BEIJING_OFFSET_MIN) {
        children.push(
          h(
            'div',
            { className: 'dsx-peak-line', key: 'local' },
            h('span', { className: 'dsx-peak-dim' }, `${t('badge.peakLocal')}: `),
            formatRanges(rangesForOffset(windows, offsetMin)),
          ),
        )
      }
      children.push(
        h(
          'div',
          { className: `dsx-peak-state ${peak ? 'is-peak' : 'is-off'}`, key: 'state' },
          h('span', { className: 'dsx-dot' }),
          h('span', null, peak ? t('badge.peakNowPeak') : t('badge.peakNowOff')),
        ),
      )
      if (next !== null) {
        children.push(
          h(
            'div',
            { className: 'dsx-peak-count', key: 'count' },
            h('span', null, `${peak ? t('badge.peakUntilOff') : t('badge.peakUntilPeak')}: `),
            h('b', null, formatDuration(next - now, t)),
          ),
        )
      }
      children.push(
        h(
          'div',
          { className: 'dsx-peak-note', key: 'note' },
          t('badge.peakDiscount'),
          ' ',
          t('badge.peakHoliday'),
        ),
      )
      return children
    }

    // -----------------------------------------------------------------------
    // Composer dock badge
    // -----------------------------------------------------------------------
    const DeepSeekSpendBadge = React.memo(function DeepSeekSpendBadge(props) {
      const t = typeof props.t === 'function' ? props.t : (key) => key
      const sessionId = props.sessionId
      const useProjection = typeof props.useProjection === 'function' ? props.useProjection : null
      const spend = useProjection === null ? undefined : useProjection(PROJECTION_KEY)

      const refreshKey = spend === undefined || spend === null ? 'none' : `${spend.responses}:${Math.round((Number(spend.rub) || 0) * 100)}`
      const summary = useSummary(sessionId, refreshKey)

      // Peak/off-peak schedule: the Host projection carries the same windows the
      // pricer uses, so the dot and the billed tier cannot drift apart.
      const schedule = spend === undefined || spend === null ? DEFAULT_SCHEDULE : spend.schedule || DEFAULT_SCHEDULE
      const peakWindows = normalizeWindows(schedule)
      const weekdaysOnly = !(schedule && schedule.weekdaysOnly === false)

      const [open, setOpen] = React.useState(false)
      const [position, setPosition] = React.useState(null)
      const anchorRef = React.useRef(null)
      const triggerRef = React.useRef(null)
      const pinnedRef = React.useRef(false)
      const timerRef = React.useRef(null)

      const [peakOpen, setPeakOpen] = React.useState(false)
      const [peakPosition, setPeakPosition] = React.useState(null)
      const peakRef = React.useRef(null)
      const peakTimerRef = React.useRef(null)
      const now = useNow(peakOpen ? 1000 : 10000)
      const peak = isPeakAt(now, peakWindows, weekdaysOnly)
      const peakNext = nextTransitionAt(now, peakWindows, weekdaysOnly)

      const cancelTimer = React.useCallback(() => {
        if (timerRef.current !== null) {
          clearTimeout(timerRef.current)
          timerRef.current = null
        }
      }, [])

      const changeOpen = React.useCallback(
        (next) => {
          if (next) {
            setPeakOpen(false)
            setPosition(computePosition(triggerRef.current, POPUP_WIDTH, POPUP_ESTIMATED_HEIGHT, anchorRef.current))
            setOpen(true)
            summary.reload(true)
          } else {
            setOpen(false)
          }
        },
        [summary],
      )

      const scheduleOpen = React.useCallback(() => {
        cancelTimer()
        if (open) return
        timerRef.current = setTimeout(() => {
          timerRef.current = null
          setPeakOpen(false)
          changeOpen(true)
        }, 130)
      }, [cancelTimer, changeOpen, open])

      const scheduleClose = React.useCallback(() => {
        cancelTimer()
        if (pinnedRef.current) return
        timerRef.current = setTimeout(() => {
          timerRef.current = null
          changeOpen(false)
        }, 180)
      }, [cancelTimer, changeOpen])

      const cancelPeakTimer = React.useCallback(() => {
        if (peakTimerRef.current !== null) {
          clearTimeout(peakTimerRef.current)
          peakTimerRef.current = null
        }
      }, [])

      const openPeak = React.useCallback(() => {
        cancelPeakTimer()
        if (peakOpen) return
        peakTimerRef.current = setTimeout(() => {
          peakTimerRef.current = null
          pinnedRef.current = false
          cancelTimer()
          setOpen(false)
          setPeakPosition(computePosition(peakRef.current, PEAK_POPUP_WIDTH, PEAK_POPUP_ESTIMATED_HEIGHT, anchorRef.current))
          setPeakOpen(true)
        }, 80)
      }, [cancelPeakTimer, peakOpen, cancelTimer])

      const closePeakSoon = React.useCallback(() => {
        cancelPeakTimer()
        peakTimerRef.current = setTimeout(() => {
          peakTimerRef.current = null
          setPeakOpen(false)
        }, 160)
      }, [cancelPeakTimer])

      React.useEffect(
        () => () => {
          cancelTimer()
          cancelPeakTimer()
        },
        [cancelTimer, cancelPeakTimer],
      )

      React.useEffect(() => {
        pinnedRef.current = false
        setOpen(false)
        setPeakOpen(false)
      }, [sessionId])

      React.useEffect(() => {
        if (!open) return undefined
        const reposition = () => setPosition(computePosition(triggerRef.current, POPUP_WIDTH, POPUP_ESTIMATED_HEIGHT, anchorRef.current))
        const onKeyDown = (event) => {
          if (event.key !== 'Escape') return
          event.preventDefault()
          pinnedRef.current = false
          setOpen(false)
        }
        const onPointerDown = (event) => {
          const target = event.target
          const insideTrigger = triggerRef.current !== null && triggerRef.current.contains(target)
          const panel = document.querySelector('[data-dsx-panel="true"]')
          const insidePanel = panel !== null && panel.contains(target)
          if (insideTrigger || insidePanel) return
          pinnedRef.current = false
          setOpen(false)
        }
        window.addEventListener('resize', reposition)
        window.addEventListener('scroll', reposition, true)
        document.addEventListener('keydown', onKeyDown)
        document.addEventListener('pointerdown', onPointerDown, true)
        return () => {
          window.removeEventListener('resize', reposition)
          window.removeEventListener('scroll', reposition, true)
          document.removeEventListener('keydown', onKeyDown)
          document.removeEventListener('pointerdown', onPointerDown, true)
        }
      }, [open])

      React.useEffect(() => {
        if (!peakOpen) return undefined
        const reposition = () => setPeakPosition(computePosition(peakRef.current, PEAK_POPUP_WIDTH, PEAK_POPUP_ESTIMATED_HEIGHT, anchorRef.current))
        const onKeyDown = (event) => {
          if (event.key !== 'Escape') return
          event.preventDefault()
          setPeakOpen(false)
        }
        const onPointerDown = (event) => {
          const target = event.target
          const insideTrigger = peakRef.current !== null && peakRef.current.contains(target)
          const panel = document.querySelector('[data-dsx-peak-panel="true"]')
          const insidePanel = panel !== null && panel.contains(target)
          if (insideTrigger || insidePanel) return
          setPeakOpen(false)
        }
        window.addEventListener('resize', reposition)
        window.addEventListener('scroll', reposition, true)
        document.addEventListener('keydown', onKeyDown)
        document.addEventListener('pointerdown', onPointerDown, true)
        return () => {
          window.removeEventListener('resize', reposition)
          window.removeEventListener('scroll', reposition, true)
          document.removeEventListener('keydown', onKeyDown)
          document.removeEventListener('pointerdown', onPointerDown, true)
        }
      }, [peakOpen])

      if (spend === undefined || spend === null) return null

      const money = formatRub((Number(spend.rub) || 0) + subagentShare(summary, sessionId))
      const peakStateText = peak ? t('badge.peakNowPeak') : t('badge.peakNowOff')
      const peakCountdown = peakNext === null ? '' : formatDuration(peakNext - now, t)
      const peakAria =
        peakNext === null
          ? `${t('badge.peakAria')}: ${peakStateText}`
          : `${t('badge.peakAria')}: ${peakStateText}, ${peak ? t('badge.peakUntilOff') : t('badge.peakUntilPeak')} ${peakCountdown}`
      const dot = h(
        'button',
        {
          type: 'button',
          ref: peakRef,
          className: `dsx-peak ${peak ? 'is-peak' : 'is-off'}`,
          'aria-haspopup': 'dialog',
          'aria-expanded': peakOpen ? 'true' : 'false',
          'aria-label': peakAria,
          onMouseEnter: openPeak,
          onMouseLeave: closePeakSoon,
          onFocus: openPeak,
          onBlur: closePeakSoon,
        },
        h('span', { className: 'dsx-dot' }),
      )
      const pill = h(
        'span',
        { className: 'dsx-anchor', ref: anchorRef },
        dot,
        h(
          'button',
          {
            type: 'button',
            ref: triggerRef,
            className: 'dsx-pill',
            'aria-haspopup': 'dialog',
            'aria-expanded': open ? 'true' : 'false',
            'aria-label': `${t('badge.open')}: ${money}`,
            onMouseEnter: scheduleOpen,
            onMouseLeave: scheduleClose,
            onFocus: () => changeOpen(true),
            onBlur: () => scheduleClose(),
            onClick: () => {
              const next = !open
              pinnedRef.current = next
              changeOpen(next)
            },
          },
          h('span', { className: 'dsx-pill-label' }, money),
        ),
      )

      const panel =
        open && typeof document !== 'undefined'
          ? ReactDOM.createPortal(
              h(
                'div',
                {
                  ref: null,
                  className: 'dsx-pop',
                  role: 'dialog',
                  'aria-label': t('badge.title'),
                  'data-dsx-panel': 'true',
                  style: positionStyle(position),
                  onMouseEnter: cancelTimer,
                  onMouseLeave: scheduleClose,
                },
                popupBody({ summary, spend, t }),
              ),
              document.body,
            )
          : null

      const peakPanel =
        peakOpen && typeof document !== 'undefined'
          ? ReactDOM.createPortal(
              h(
                'div',
                {
                  className: 'dsx-pop dsx-peak-pop',
                  role: 'dialog',
                  'aria-label': t('badge.peakTitle'),
                  'data-dsx-peak-panel': 'true',
                  style: positionStyle(peakPosition),
                  onMouseEnter: cancelPeakTimer,
                  onMouseLeave: closePeakSoon,
                },
                peakPopupBody({ peak, next: peakNext, now, windows: peakWindows, weekdaysOnly, t }),
              ),
              document.body,
            )
          : null

      return h(React.Fragment, null, pill, panel, peakPanel)
    })

    // -----------------------------------------------------------------------
    // Chat node: cost of one finished answer
    // -----------------------------------------------------------------------
    function isDeepseekProvider(provider) {
      return typeof provider === 'string' && (provider === 'deepseek' || provider.startsWith('deepseek-'))
    }

    function usageTokensOf(usage) {
      if (usage === undefined || usage === null) return null
      const missIn = Number(usage.inputTokens) || 0
      const cacheHit = Number(usage.cacheReadTokens) || 0
      const cacheWrite = Number(usage.cacheWriteTokens) || 0
      const out = Number(usage.outputTokens) || 0
      const total = missIn + cacheHit + cacheWrite + out
      if (total === 0) return null
      return { missIn, cacheHit, cacheWrite, out, total }
    }

    // Per-step spending: shown inside each reasoning/process step and folded
    // together with it, so a long answer does not scatter rows under every
    // intermediate step.
    const stepSpendDefinition = {
      kind: 'deepseek-step-spend',
      target: 'chat',
      match(event) {
        if (event === null || event === undefined || event.type !== 'assistant/message') return null
        if (event.surfaceOp !== undefined && event.surfaceOp !== 'append') return null
        const data = event.data || {}
        const usage = data.usage
        if (usage === undefined || usage === null) return null
        const source = (data.message && data.message.source) || {}
        if (!isDeepseekProvider(source.provider)) return null
        if (usageTokensOf(usage) === null) return null
        const messageId = data.message && typeof data.message.id === 'string' ? data.message.id : undefined
        return { id: messageId ?? `step:${data.turn}:${data.step}`, role: 'start' }
      },
      start(context, match) {
        const data = match.event.data || {}
        const source = (data.message && data.message.source) || {}
        return {
          turn: Number(data.turn) || 0,
          step: Number(data.step) || 0,
          seq: Number(match.event.seq) || 0,
          location: match.location,
          model: typeof source.model === 'string' ? source.model : '',
          tokens: usageTokensOf(data.usage) || { missIn: 0, cacheHit: 0, cacheWrite: 0, out: 0, total: 0 },
        }
      },
      update(context) {
        return context.state
      },
      buildViewNode(context) {
        const state = context.state
        if (state === undefined || state === null) return null
        return {
          key: context.key,
          kind: 'deepseek-step-spend',
          id: context.id,
          target: 'chat',
          anchorSeq: Number(state.seq) + 0.25,
          location: state.location || { kind: 'unresolved' },
          visibility: 'visible',
          data: {
            turn: state.turn,
            step: state.step,
            model: state.model,
            tokens: state.tokens,
          },
        }
      },
    }

    // One finished answer: every model step of the turn is summed into a single
    // row that appears only after the turn ends, so it always sits under the
    // final answer rather than under the intermediate reasoning.
    const answerSpendDefinition = {
      kind: 'deepseek-answer-spend',
      target: 'chat',
      match(event) {
        if (event === null || event === undefined) return null
        if (event.type === 'assistant/message') {
          if (event.surfaceOp !== undefined && event.surfaceOp !== 'append') return null
          const data = event.data || {}
          const usage = data.usage
          if (usage === undefined || usage === null) return null
          const source = (data.message && data.message.source) || {}
          if (!isDeepseekProvider(source.provider)) return null
          if (usageTokensOf(usage) === null) return null
          return { id: `turn:${Number(data.turn) || 0}`, role: 'start' }
        }
        if (event.type === 'turn/end') {
          const data = event.data || {}
          const turn = Number(data.turn)
          if (!Number.isFinite(turn)) return null
          return { id: `turn:${turn}`, role: 'start' }
        }
        return null
      },
      start(context, match) {
        const event = match.event || {}
        const data = event.data || {}
        const source = (data.message && data.message.source) || {}
        return {
          turn: Number(data.turn) || 0,
          lastSeq: Number(event.seq) || 0,
          lastLocation: match.location,
          model: typeof source.model === 'string' ? source.model : '',
          steps: event.type === 'turn/end' ? 0 : 1,
          ended: event.type === 'turn/end',
        }
      },
      update(context, match) {
        const state = context.state
        if (state === undefined || state === null) return state
        const event = match.event || {}
        if (event.type === 'turn/end') return { ...state, ended: true }
        const data = event.data || {}
        const source = (data.message && data.message.source) || {}
        return {
          ...state,
          lastSeq: Number(event.seq) || state.lastSeq,
          lastLocation: match.location || state.lastLocation,
          steps: state.steps + 1,
          model: typeof source.model === 'string' ? source.model : state.model,
        }
      },
      buildViewNode(context) {
        const state = context.state
        if (state === undefined || state === null) return null
        if (state.ended !== true || state.steps === 0) return null
        return {
          key: context.key,
          kind: 'deepseek-answer-spend',
          id: context.id,
          target: 'chat',
          anchorSeq: Number(state.lastSeq) + 0.08,
          location: state.lastLocation || { kind: 'unresolved' },
          visibility: 'visible',
          groupTree: 'turn',
          data: {
            turn: state.turn,
            model: state.model,
            steps: state.steps,
          },
        }
      },
    }

    const DeepSeekStepSpend = React.memo(function DeepSeekStepSpend(props) {
      const t = typeof props.t === 'function' ? props.t : (key) => key
      const node = props.node
      const data = (node && node.data) || {}
      const useProjection = typeof props.useProjection === 'function' ? props.useProjection : null
      const spend = useProjection === null ? undefined : useProjection(PROJECTION_KEY)
      let rub
      if (spend !== undefined && spend !== null && spend.bySeq) rub = spend.bySeq[`${data.turn}:${data.step}`]
      const parts = []
      if (rub !== undefined && rub !== null && Number.isFinite(Number(rub))) parts.push(formatRub(Number(rub)))
      if (data.tokens) parts.push(formatTokens(data.tokens.total, t))
      return h('div', { className: 'dsx-answer', 'data-deepseek-spend': 'step' }, parts.join(' · '))
    })

    const DeepSeekAnswerSpend = React.memo(function DeepSeekAnswerSpend(props) {
      const t = typeof props.t === 'function' ? props.t : (key) => key
      const node = props.node
      const data = (node && node.data) || {}
      const useProjection = typeof props.useProjection === 'function' ? props.useProjection : null
      const spend = useProjection === null ? undefined : useProjection(PROJECTION_KEY)
      const turn = spend !== undefined && spend !== null && spend.turns ? spend.turns[String(data.turn)] : undefined
      if (turn === undefined || turn === null) return null
      const parts = [formatRub(turn.rub)]
      parts.push(formatTokens(turn.tokens ? turn.tokens.total : 0, t))
      const children = [
        h('span', { key: 'l', className: 'dsx-answer-label' }, `${t('badge.summary')} ·`),
        h('span', { key: 'v' }, parts.join(' · ')),
      ]
      if (Number(turn.steps) > 1) {
        children.push(h('span', { key: 's', className: 'dsx-answer-model' }, `· ${turn.steps} ${t('badge.steps')}`))
      }
      if (turn.model) children.push(h('span', { key: 'm', className: 'dsx-answer-model' }, `· ${turn.model}`))
      return h('div', { className: 'dsx-answer', 'data-deepseek-spend': 'answer' }, children)
    })

    // -----------------------------------------------------------------------
    // Plugin
    // -----------------------------------------------------------------------
    /** Register one Definition without letting a single failure take the badge down. */
    function registerDefinition(ctx, definition, label) {
      try {
        return ctx.uiConversation.events.register(definition)
      } catch (error) {
        if (typeof console !== 'undefined' && typeof console.error === 'function') {
          console.error(`deepseek-spend: ${label} definition registration failed`, error)
        }
        return () => {}
      }
    }

    return {
      name: '@local/deepseek-spend',
      inject: ['slots', 'locale', 'uiConversation'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, { en: EN, ru: RU }), 'deepseek-spend: dictionaries')
        ctx.effect(() => installStyles(), 'deepseek-spend: styles')
        ctx.effect(() => registerDefinition(ctx, stepSpendDefinition, 'step'), 'deepseek-spend: step definition')
        ctx.effect(() => registerDefinition(ctx, answerSpendDefinition, 'answer'), 'deepseek-spend: answer definition')

        ctx.slots.inject('conversation.composer.dock', () =>
          ctx.slots.register(
            {
              name: 'conversation.composer.dock',
              id: 'deepseek-spend',
              order: 2,
              locale: NS,
            },
            DeepSeekSpendBadge,
          ),
        )

        ctx.slots.inject('conversation.chat.node', function* () {
          yield ctx.slots.register(
            {
              name: 'conversation.chat.node',
              key: 'deepseek-step-spend',
              locale: NS,
            },
            DeepSeekStepSpend,
          )
          yield ctx.slots.register(
            {
              name: 'conversation.chat.node',
              key: 'deepseek-answer-spend',
              locale: NS,
            },
            DeepSeekAnswerSpend,
          )
        })
      },
    }
  },
})
