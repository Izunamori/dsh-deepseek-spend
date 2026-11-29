# DeepSeek spend (`@local/deepseek-spend`)

A DeepSeek Harness Web UI plugin that shows DeepSeek API spend in rubles:

- **Composer dock pill** — total DeepSeek spend of the current chat, **including every subagent it spawned**, refreshed after every assistant message. Styled exactly like the two shipped statistic pills next to it (`13px - 1px` secondary size, tertiary label colour, tabular numerals, no native `title` tooltip).
- **Hover / focus popup** — the chat breakdown plus **day / 7 days / 30 days** totals across all locally recorded chats, each with rubles **and** token counts, the remaining DeepSeek Platform wallet balance converted to rubles, and the current USD→RUB / CNY→RUB rate. The chat rows are `All This chat` (chat **and** its subagents), then — only when subagents actually spent something — `This chat` (this chat alone) and `Subagents` (the child Sessions' share), so the three figures always add up; no row is duplicated when the chat has no subagents. Both popups are anchored by their **bottom edge** on one shared line above the dock (the gap does not depend on the content height), so the cost card and the peak-hours card sit at exactly the same level and the card flips below the dock only when the viewport is too short.
- **Peak/off-peak dot** — a small indicator left of the pill: **green** while the current time bills off-peak, **red** while it bills at the peak rate. Hovering (or focusing) it opens a themed card with the peak windows in Beijing time and in the viewer's time zone, the current tier, and the live countdown to the next switch ("until peak hours" / "until off-peak hours"). Native `title` tooltips are not used anywhere in the plugin.
- **Per-answer row** — one `Summary · ₽ · tokens · steps · model` line under each **finished answer**, summing every model step of that turn. It appears only after the turn ends, so it always sits under the answer and never under an intermediate reasoning step.
- **Per-step row** — each reasoning/process step keeps its own `₽ · tokens` line inside the foldable process area: expand the process to see where the money of that answer went.

## Preview

| Spend popup | Peak-hours popup |
| --- | --- |
| ![DeepSeek spend popup: chat and period totals, wallet balance and exchange rate](https://i.ibb.co/tPCDsJpw/image.png) | ![DeepSeek peak-hours popup: peak windows, current tier and countdown to the next switch](https://i.ibb.co/zWBtKJmf/image.png) |

## Install

The plugin is a normal profile bundle: a host half (`index.js`) plus a static client bundle (`client.js`), inserted into the Web profile by `cordis.patch.yml`.

1. Clone the checkout somewhere stable, e.g. `~/dsh-deepseek-spend`.
2. In the Web profile's `package.json` (`~/.dsh/profiles/web/package.json`) register it twice — as a dependency and as a bundle:
   ```json
   {
     "dependencies": { "@local/deepseek-spend": "link:/home/<you>/dsh-deepseek-spend" },
     "dsh": { "profile": { "bundles": ["…", "@local/deepseek-spend"] } }
   }
   ```
3. Restart the Harness (the host half adds a Session projection and the `/deepseek-spend/summary` route) and reload the Web page (the client bundle is served statically).

The plugin reads the local Session corpus under `~/.dsh/sessions`, the CBR rate feed and the DeepSeek Platform wallet through `ctx.deepseekAccount`; it never writes credentials or Session events. It needs no configuration keys.

## How it works

| Half | File | Responsibility |
| --- | --- | --- |
| Host | `index.js` | Prices every `assistant/message` usage record, owns the `deepseekSpend` Session projection, walks the `subagentCatalog` of the current Session to fold child Sessions, scans the local Session corpus for period totals, serves `/deepseek-spend/summary`, caches the CBR exchange rate and the Platform balance. |
| Client | `client.js` | Static browser bundle: composer-dock badge with the peak/off-peak dot and its portaled hover card, the cost popup, two Chat node Definitions/renderers (per answer, per step), locale dictionaries, theme-token CSS. |
| Patch | `cordis.patch.yml` | Inserts the host row into the profile. |

Data flow:

1. The host projection `deepseekSpend` folds committed `assistant/message` events and `turn/end` markers. Its wire view carries `{ rub, tokens, responses, bySeq, turns, rate, schedule }`:
   - `bySeq` is keyed `"turn:step"` and holds that step's rubles — the per-step row reads it.
   - `turns` is keyed `"<turn>"` and holds `{ rub, tokens, steps, lastStep, ended, model }` — the per-answer row reads it and renders only when `ended` is true.
   - `schedule` is `{ peakWindowsUtc: [[1,4],[6,10]], weekdaysOnly: true }` — the same constant the pricer uses, so the dot cannot disagree with the tier actually billed. The `/deepseek-spend/summary` payload carries it too; the client falls back to the same default until the first projection frame.
2. The projection is driven by the framework's change feed, so the pill, the popup's chat row and the answer rows update **without polling** as soon as an answer commits.
3. Day/week/month totals cannot be derived from one Session log, so they come from the exact Host route `/deepseek-spend/summary?sessionId=…`. The client re-fetches it whenever the projection changes (after each answer), on hover, and every 60 s. The host scans the session corpus at most once per 120 s and overlays the live session's current log.
4. **Subagents**: a child Session records its parent in its header and the parent lists it in the `subagentCatalog` projection. The route walks that catalog (recursively, bounded by depth 6 / 200 child Sessions), folds each child's log, and returns `sessionTotal = own + subagents` plus a per-child breakdown. The badge adds the subagent share to the live projection value, so the chat figure is the money actually spent on this chat.

## Pricing

USD per 1M tokens, from the DeepSeek API pricing page (peak/off-peak):

| model | cache hit (off/peak) | cache miss (off/peak) | output (off/peak) |
| --- | --- | --- | --- |
| `deepseek-flash` | 0.003 / 0.006 | 0.15 / 0.30 | 0.60 / 1.20 |
| `deepseek-v4-pro` | 0.022 / 0.044 | 0.66 / 1.32 | 1.98 / 3.96 |

- Peak = Mon–Fri **01:00–04:00** and **06:00–10:00 UTC** (= 09:00–12:00 and 14:00–18:00 Beijing, i.e. weekday business hours); everything else is off-peak at exactly half. The composer-dock dot reads these windows from `schedule` in the projection, so the indicator and the billed tier cannot drift apart; it is evaluated live in the browser (the card counts down every second while open).
- Legacy ids (`deepseek-chat`, `deepseek-reasoner`, `deepseek-v4-flash*`) map to the flash row; an unknown DeepSeek id falls back to flash pricing; non-DeepSeek providers are ignored entirely.
- Chinese public holidays are not modelled (they bill at off-peak), so holiday traffic is slightly over-estimated.
- Prices live in the `PRICES` constant at the top of `index.js`.

## Exchange rate and balance

- Rates: `https://www.cbr-xml-daily.ru/daily_json.js` (`Valute.USD.Value`, `Valute.CNY.Value`, divided by `Nominal`), fallback `https://open.er-api.com/v6/latest/USD` (`rates.RUB`, `rates.RUB / rates.CNY`), cached for 6 h, with `82.27 ₽/$` and `11.60 ₽/¥` fallbacks.
- Balance: `ctx.deepseekAccount.getBalance()` (the account provider owns the Platform call), cached 30 s, wallets kept in their own currency (`CN¥`/`$`) and converted with the current rates. Signed-out accounts render "Войдите, чтобы видеть баланс". Granted/bonus balance is reported separately from the topped-up balance.
- Both are only read — the plugin never writes credentials, settings, or Session events.

## Limitations

- Only locally recorded Session logs are aggregated; spend from another machine or the Platform web chat is not included.
- Forked Sessions inherit their parent's log prefix; inherited events are skipped so shared history is not counted twice.
- Period totals come from the local session corpus and are at most 120 s stale; the live chat is overlaid fresh on every request. The subagent breakdown is re-read at most once per 15 s.
- Per-answer rubles for very old turns fall out of the projection's bounded maps (last 400 turns / 800 steps) and then render tokens only.
- A turn is shown only after its `turn/end` marker commits; an aborted turn keeps its partial cost once it ends.
