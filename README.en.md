<p align="center">
  <a href="README.md">简体中文</a> | <b>English</b>
</p>

# cc-proxy

A local transparent proxy for Claude Code: it lets sessions that talk directly to
the Anthropic API or any third-party gateway display deep-thinking output as
`💭 Thinking` dim lines streamed in real time (ported from agy-cc-proxy). When a
thinking block ends it collapses into Claude Code's native collapsible thinking
block, which you can expand at any time.

![Thinking rendering effect](docs/screenshot-thinking.png)

## Installation

Requirements:

- Node.js >= 18
- Claude Code CLI installed (`claude` available on your PATH)

```bash
git clone https://github.com/TsinHzl/cc-proxy.git cc-proxy && cd cc-proxy
npm link          # registers the claude-proxy / cc-proxy commands on your global PATH
```

The repo also ships one-click scripts (they check Node >= 18 and npm, run `npm link`,
and verify the commands afterward):

```bash
./install.sh      # npm link + prerequisite checks + verification
./uninstall.sh    # npm unlink -g cc-proxy; keeps ~/.cc-proxy data
```

Clone-free direct install (npm fetches master from GitHub globally; re-run the
same command to update):

```bash
npm install -g github:TsinHzl/cc-proxy
```

Verify:

```bash
claude-proxy --version    # prints the proxy's own version, e.g. claude-proxy 1.0.0
```

Updating:

Installation is via `npm link` (symlinked to this repo directory), so updates
take effect right after pulling the code — no re-registration needed:

```bash
cd cc-proxy
git pull          # pull the latest code, effective immediately
```

> If an upstream release changes the package structure, run `npm link` once more
> afterward as a safety net.

Uninstall:

```bash
npm unlink -g cc-proxy
```

> Prefer not to install globally? Run `node bin/claude-proxy.js` instead — same behavior.

## Usage

```bash
cc-proxy                    # start the proxy and enter interactive Claude Code
claude-proxy                # equivalent command
cc-proxy -v                 # print the proxy version and exit
cc-proxy -c                 # arguments pass through to claude (--continue here)
cc-proxy -p "explain this"  # non-interactive mode works too
```

`--version` / `-v` and `--setting` are short-circuit commands: they only print the
version or start the settings page — no proxy, no claude spawn.

What the command does:

1. Starts a local transparent proxy on 127.0.0.1 (random free port)
2. Spawns `claude` with `ANTHROPIC_BASE_URL=http://127.0.0.1:<port>` injected (all args/stdio passed through)
3. Shuts the proxy down when claude exits (exit code passed through) and flushes the
   runtime snapshots (upstream health / usage logs); the text summaries
   (requests / input / output / cache tokens / cache-hit rate, plus TTFT and total
   p50/p95 with the 5 slowest requests) are printed to stderr only with `CC_PROXY_LOG=1`

### Choosing an upstream

The proxy forwards to the `ANTHROPIC_BASE_URL` present **when it starts**; if unset
it uses the official `https://api.anthropic.com`.

```bash
# Official API
cc-proxy

# Third-party gateway (the base URL path prefix is prepended as-is)
ANTHROPIC_BASE_URL=https://gw.example.com/api cc-proxy
```

> The variable is saved as the forwarding target first, then replaced with the local
> address for claude, so your existing configuration is not lost.

### OpenAI-only upstreams

1. Set `ANTHROPIC_BASE_URL` and a dedicated key variable such as `CC_PROXY_OPENAI_KEY_MAIN` in the proxy environment. Never enter the secret on the settings page. Use trusted HTTPS endpoints; plain HTTP exposes credentials.
2. Run `cc-proxy --setting`. Under 上游协议, add a rule matching the primary or an existing `upstreams` base URL. Choose Chat Completions or Responses, enter the variable name and map models with one `requested=actual` pair per line. A fallback model alone can cover all requests.
3. Click 保存规则, enable OpenAI 协议转换 and restart `cc-proxy`. Rules do not create connections. Exact model mappings precede the per-target fallback. A missing key, missing model or disabled switch excludes that OpenAI target.

Use a base URL, not a full endpoint. The proxy appends `/v1/chat/completions` or `/v1/responses` without duplicating a trailing `/v1`. Matching normalizes default ports and trailing slashes but does not inherit parent paths. Verify the address: unmatched targets use native Anthropic forwarding and may receive CC credentials. OpenAI targets inherit neither CC nor backup authentication headers.

Only CC `POST /v1/messages` requests are converted. JSON, SSE, client function tools and images require corresponding model support. Chat tool images become user content labeled with the call ID; Responses keeps them in tool results. PDFs, provider-hosted tools and structured output formats are unsupported. Native thinking, effort and cache hints are not forwarded. Other paths such as `count_tokens` require a native upstream. No eligible target yields an error. Missing usage is not recorded.

### Multi-upstream failover

Configure an `upstreams` array in `~/.cc-proxy/config.json` to enable backup
upstreams (read once and fixed at startup):

```json
{
  "upstreams": [
    { "name": "backup-a", "baseUrl": "https://gw-a.example.com/api", "headers": { "x-api-key": "sk-a" } },
    { "name": "backup-b", "baseUrl": "https://gw-b.example.com" }
  ]
}
```

Candidate order starts with the primary upstream (`ANTHROPIC_BASE_URL`) followed by
each entry of `upstreams`. The primary gets same-upstream retries on 502/503/529
(1s/2s/4s); once exhausted — or immediately on 429/500, or after connection-level
failures exhaust retries — it fails over to the next candidate, merging that
entry's `headers` (e.g. its own API key). If all upstreams fail, the client
receives the last error response. `name` defaults to the host; `baseUrl` path
prefix handling matches the primary upstream.

Backups are not strictly kept in config order: once a backup has at least 3 health
samples it is re-ranked by **success rate descending, then TTFT p50 ascending**;
when the primary is `open` the backups move to the front. Upstreams with too few
samples keep their configured order so noise cannot steer routing.

> Keys in `headers` are stored only in `~/.cc-proxy/config.json` (file mode 0600)
> and never printed to logs. The startup banner and failover events are visible
> with `CC_PROXY_LOG=1`, silent by default. Without `upstreams` configured,
> behavior is identical to before.

Circuit breaker: an upstream that fails 3 times in a row becomes `open` (skipped during
routing; the settings page shows a "circuit open" badge with the remaining cooldown).
After a 30s cooldown the next request is let through as a `half-open` probe — success
closes the circuit, failure re-opens it. If every upstream is open the proxy ignores
the breaker and tries them in order (the breaker is not a final veto). Breaker state is
always tracked and shown in the upstream status panel; without `upstreams` there is
nothing to fail over to, so it does not affect routing (single-upstream behavior is
unchanged).

### Rendering

Applies only when the client UA starts with `claude-cli` / `claude-code` (followed by
`/`, whitespace, or end of string). During streaming a thinking block is rewritten to:

```
💭 Thinking
line-by-line reasoning (dimmed)
```

When the block ends a duration line is appended (`💭 Thought for 12s`, or `1m16s`
at 60s and above). Immediately after, the proxy emits a **native thinking block at the
same index** (carrying the upstream signature), which Claude Code renders as a collapsed
`Thought for Xs` entry you can expand or collapse with
<kbd>Ctrl</kbd>+<kbd>O</kbd>. This keeps the line-by-line streaming feel without leaving
an expanded static text block in the transcript.

Other clients (curl, language SDKs, etc.) pass through untouched and are **not counted
in local usage stats**; they still appear in the upstream status and usage-log
panels, but are excluded from the session latency summary.

In multi-turn conversations, already-rendered thinking text in the message history is
stripped before forwarding, so the context does not keep growing; thinking blocks without
a valid `signature` are dropped so gateways that echo them back cannot trigger upstream
signature validation errors.

Limits: 256KB of thinking text per block and 1MB per response. A block that exceeds them
stops accumulating further content; if its preview already streamed, it is still overwritten
with the buffered prefix as a collapsible thinking block instead of breaking the stream.

### Settings page

```bash
cc-proxy --setting
```

Starts a temporary web settings server bound to `127.0.0.1` and opens your default
browser. The page holds six switches and three read-only dashboards.

Switches (written to `~/.cc-proxy/config.json` immediately and atomically; they take
effect on the next proxy session; the initial `/api/settings` read drives the controls,
and a save failure rolls back to the last server-authoritative state):

- `Suggestion Mode 输入建议转发` — off by default; when on, suggestion requests are forwarded upstream (extra token cost). Supports a target-upstream list where each entry can override to "force forward / force intercept"; unmatched entries follow the global switch.
- `思考内容文本化展示` — on by default; turn it off to restore Claude Code's native collapsed Thinking block.
- `Effort 覆写` — on by default (`high`); native Anthropic requests use the selected level with per-target overrides.
- `OpenAI 协议转换` — off by default; click 保存规则 to save protocol, key variable name and model mappings per upstream.
- `系统提示词覆写` — off by default; replaces the `system` field of every request with the text in the box.
- `用量展示缩放` — off by default; scales the context usage reported to Claude Code by a ratio.

The page has two top-level tabs: `设置` (settings) and `使用日志` (usage logs). The three read-only dashboards are grouped under `使用日志`; each is fetched independently and never part of the saved settings:

- **Usage dashboard (last 30 days)** — 今日 / 七天 / 一个月 range tabs, daily bar chart, per-model breakdown, cache-hit rate, cost estimate, tiered alert dot, and CSV / JSON export.
- **Upstream status** — per-upstream success rate, TTFT p50/p95, request and failure counts, breaker badge, and the 20 most recent failover events.
- **Usage logs** — locally persisted request metadata (time / status / upstream / Base URL / model / TTFT / flags), with exact Base URL filtering and pagination; click a row to expand the redacted header summary.

The dashboard endpoints are `GET /api/usage`, `GET /api/upstream-health` and
`GET /api/usage-logs`; when one fails, its panel degrades silently to a placeholder
(`用量数据不可用` / `上游状态不可用` / `使用日志不可用`) and never blocks the settings page.

Full endpoint list:

| Method | Path | Purpose |
|---|---|---|
| `GET` | `/` | Settings page HTML (one-time bootstrap nonce injected) |
| `POST` | `/api/bootstrap` | Exchange the nonce for a session token (valid 30s, single use) |
| `GET` | `/api/session` | SSE lease (10s heartbeat) |
| `GET` / `PATCH` | `/api/settings` | Read / write settings (PATCH accepts only allowlisted fields) |
| `GET` | `/api/captured-system-prompt` | Read the captured CC default system prompt |
| `GET` | `/api/usage` | Last 30 days of usage detail |
| `GET` | `/api/usage/export?format=csv\|json` | Export usage |
| `GET` | `/api/upstream-health` | Upstream health snapshot |
| `GET` | `/api/usage-logs?baseUrl=&page=&pageSize=` | Paginated usage logs with exact Base URL filter |

> The settings page edits six switches and their associated rules; `upstreams`,
> `alerts`, `usageAlert`, `models` and the retained `thinkingWindow` field must be
> edited by hand in `config.json`.

The terminal and browser only show the credential-free base URL:

```text
http://127.0.0.1:<port>/
```

Each page load receives a 30-second, single-use bootstrap nonce; the page exchanges it
for a temporary API token in a same-origin request, so the token never enters the URL,
terminal output or the Referer header. At most 256 unconsumed nonces are kept, evicting
the oldest.

The settings service binds `127.0.0.1` only and exits 2 seconds after the last settings
page closes; refreshing within that grace period and re-establishing a lease cancels the
exit. If no browser connects within 30 seconds the service also exits. If connections
linger more than 1 second during shutdown, the remaining sockets are destroyed and the
port released. If the browser does not open automatically, visit the local URL printed
in the terminal. A missing or corrupted config file falls back to defaults without
affecting startup.

Switches are written atomically to `~/.cc-proxy/config.json` and take effect on the next
proxy session; new files get mode `0600` and existing files keep their mode. Config keys
map to page sections as follows:

| Config key | Default | Editable in page |
|---|---|---|
| `forwardSuggestionMode` | `{ enabled: false, baseUrls: [] }` | ✅ |
| `thinkingAsText` | `true` | ✅ |
| `effortOverride` | `{ enabled: true, level: 'high', baseUrls: [], omitTopLevelBaseUrls: [] }` | ✅ |
| `systemPromptOverride` | `{ enabled: false, prompt: '' }` | ✅ |
| `usageScale` | `{ enabled: false, ratio: 1.0, baseUrls: [] }` | ✅ |
| `openaiAdapter` | `{ enabled: false, baseUrls: [] }` | ✅ |
| `upstreams` | `[]` | ❌ |
| `alerts` | `{ dailyTokens: 0, dailyCost: 0 }` | ❌ |
| `usageAlert` | `{ warnThreshold: 0.8, limitThreshold: 1.0 }` | ❌ |
| `models` | `{}` | ❌ |
| `thinkingWindow` | `{ enabled: false, lines: 10 }` | ❌ (**retained field, no consumer in this version**) |

Security chain:

1. **Host check** — the `Host` header must equal `127.0.0.1:<port>` exactly, otherwise 403.
2. **Origin check** — bootstrap and PATCH require `Origin` to equal `http://127.0.0.1:<port>`.
3. **One-time nonce** — 30s TTL, single use, capacity 256.
4. **Token check** — `x-cc-proxy-token` compared in constant time via `timingSafeEqual`;
   apart from `GET /` and `POST /api/bootstrap`, every `/api/*` request must carry it.
5. **Response headers** — CSP `default-src 'none'; style-src 'unsafe-inline'; script-src
   'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'`, plus
   `referrer-policy: no-referrer`.

Bodies are capped at 320KB with a 5s read timeout; any `/api/*` path outside the
allowlist returns 404.

#### System prompt override

When enabled, the proxy replaces the `system` field of every Claude Code request with
the custom prompt from the input box (byte-for-byte passthrough when off, matching the
previous behavior). Key points:

- **Pre-fill**: the first time you enable it with an empty box, the page fetches the CC
  default system prompt the proxy captured from a real request (persisted to
  `~/.cc-proxy/captured-system-prompt.json`, always storing the pre-override original) as
  a starting point; with no captured data the box stays empty and no error is raised.
- **Templates**: the dropdown offers five preset roles (marketing copy / writing
  assistant / product manager / data analyst / translation expert), each a complete
  structure (role definition + conduct rules + workflow + output spec + session
  guidance); selecting one only fills the box, and edits are saved on blur.
- **Empty prompt is a no-op**: with `enabled` true but the prompt empty, the override
  does nothing — no destructive request with an empty system prompt is produced.
- **No system field, no injection**: a request body without `system` passes through
  byte-for-byte; no prompt is injected.
- **Feature-completeness warning**: CC's built-in tool/skill descriptions rely on the
  system prompt and may break after an override — assess the trade-off yourself.
- The prompt is capped at 256KB (UTF-8 bytes), and the settings API body cap is 320KB.

#### Effort override

```json
{
  "effortOverride": {
    "enabled": true,
    "level": "high",
    "baseUrls": [
      "https://a.example.com",
      { "url": "https://gateway.example.com/api", "level": "max", "label": "main gateway" }
    ],
    "omitTopLevelBaseUrls": ["https://opencode.ai/inference/go/anthropic"]
  }
}
```

With the override on, the proxy writes the configured level to both `output_config.effort`
and top-level `effort` by default.

If a gateway rejects top-level `effort`, add its base URL under `cc-proxy --setting` →
`Effort 覆写` → `省略顶层 effort 的上游 Base URL` and start a new session. This list
(`omitTopLevelBaseUrls`) uses the same matching rules as `baseUrls` but works independently.
A match removes even a client-supplied top-level `effort` and keeps `output_config.effort`.
An empty list or a miss keeps both fields. This setting has no effect when the override
is off or when the proxy adapts a request to an OpenAI protocol.

- **On by default at `high`**: factory default is `enabled: true` / `level: high`, so
  even unconfigured everything forwards as `high`; turning it off passes bytes through
  and restores CC's local level.
- **Levels**: `low` / `medium` / `high` / `xhigh` / `max` / `ultracode`; an invalid value
  falls back to `high`.
- **Targeted override (`baseUrls`)**: empty by default, meaning the override applies to
  **all** upstreams. With a non-empty list, a matching entry gives that upstream its own
  level, while **upstreams matching no entry still get the global `level`** (same as an
  empty list). Matching rules are identical to the usage display scaling: protocol + host
  + port (default ports normalized as http→80 / https→443) must match exactly, and the
  path matches by **segment prefix** (a configured `/api` hits `/api` and `/api/x`, not
  `/apiv2`; an empty path covers every path of that origin); trailing slashes are
  normalized. Under multi-upstream failover the decision is made **per candidate
  upstream**: a matching one gets that entry's level body, a non-matching one gets the
  global level body. The settings page offers a dynamic target-upstream list for the
  `Effort 覆写` block (add / remove / save on blur), with invalid URLs blocked locally
  from being submitted.
- **Per-entry level**: `baseUrls` entries come in two forms that can be mixed in one
  array — a plain string such as `"https://a.example.com"` means **that entry inherits
  the global `level`**, while an object `{ "url": ..., "level": ... }` gives that upstream
  its own level. In the example above `gateway.example.com/api` receives `max`,
  `a.example.com` receives the global `high`, and non-matching upstreams fall back to the
  global `level`. Each row in the settings page has a level dropdown, where `继承全局`
  corresponds to the string form.
- **Per-entry label**: an object entry may carry an optional `label` (up to 80 characters)
  to annotate which vendor / purpose the URL serves (e.g. "Volcengine Ark"). The label is
  **display-only**: it takes no part in matching or forwarding and never affects the level.
  Each row in the settings page has a label input; leaving it blank keeps the entry in the
  string form (or an object form with only the level). A hand-edited `label` that is
  empty, all whitespace, non-string or over-length drops only that field — the URL entry
  itself is kept.
- **More specific wins**: a single upstream can match several entries (say both
  `https://a.com` and `https://a.com/api`); the **entry with the longer (more specific)
  path** takes effect — upstream `https://a.com/api/x` uses the `/api` entry's level while
  `https://a.com/other` uses the `a.com` entry's. The same URL counts only once (after
  trailing-slash normalization duplicates are dropped, keeping the first occurrence).
- **Claude Code requests only**: non-CC clients and non-JSON bodies pass through untouched.
- **Restart required**: the config is read once at proxy startup; switches take effect on
  the next session.
- **Config tolerance**: an invalid item in a hand-edited `config.json` (a string that
  cannot be parsed or is not http/https; an object with an invalid `url` or a `level`
  outside the enum) is dropped item by item; an object missing `level` or carrying an
  invalid one is normalized to the string form (i.e. it inherits the global level); an
  invalid `label` (non-string / empty / over 80 characters) drops only that field while
  the URL entry is kept; if
  **all** items are invalid the list degrades to empty → equivalent to a blanket override,
  so take care. The legacy `["https://a.com"]` string-only config needs no migration — its
  semantics equal "every entry inherits the global level".

#### Usage display scaling

```json
{
  "usageScale": {
    "enabled": true,
    "ratio": 0.5,
    "baseUrls": [
      "https://a.example.com",
      { "url": "https://gateway.example.com/api", "ratio": 0.25, "label": "main gateway" }
    ]
  }
}
```

Claude Code computes Ctx% (context usage) from the returned usage counters and triggers
auto-compact at roughly 82%. Some third-party gateways count differently from what CC
expects, causing a skewed display or surprising compaction timing.

With this enabled, the proxy scales the usage **input-class fields** returned to Claude
Code by `ratio` (`input_tokens`, `cache_creation_input_tokens`, `cache_read_input_tokens`
and `cache_creation.ephemeral_*`; rounded up), while `output_tokens` is never scaled (so
output-length calculations stay unaffected). Key points:

- **Off by default**: when off, it stays "whatever the upstream says" 1:1 passthrough,
  identical to the original behavior. `ratio` defaults to `1.0` (equivalent to no scaling)
  and may be omitted.
- **Custom ratio**: a finite number in (0, 10] — scale down (e.g. `0.5`, delaying
  auto-compact) or up (e.g. `2`, triggering it earlier).
- **Targeted scaling (`baseUrls`)**: empty by default, meaning scaling applies to **all**
  upstreams. With a non-empty list, a matching entry scales by that entry's ratio, while
  **upstreams matching no entry still scale by the global `ratio`** (same as an empty
  list). Matching rules: protocol + host + port (default ports normalized as http→80 /
  https→443) must match exactly, and the path matches by **segment prefix** (a configured
  `/api` hits `/api` and `/api/x`, not `/apiv2`; an empty path covers every path of that
  origin); trailing slashes are normalized. Under multi-upstream failover the decision
  uses the upstream of the final response. The settings page offers a dynamic
  target-upstream list for the `用量展示缩放` block (add / remove / save on blur), with
  invalid URLs blocked locally from being submitted.
- **Per-entry ratio**: `baseUrls` entries are fully aligned with the Effort override and
  may be mixed in one array — a plain string such as `"https://a.example.com"` means that
  **entry inherits the global `ratio`**, while an object `{ "url": ..., "ratio": ... }`
  gives that upstream its own ratio. In the example above `gateway.example.com/api` scales
  by `0.25`, `a.example.com` by the global `0.5`, and non-matching upstreams by the global
  `ratio`. Each row in the settings page has a ratio input, where leaving it blank
  corresponds to the string form (inheriting the global ratio).
- **Per-entry label**: same as the Effort override — an object entry may carry an optional
  `label` (up to 80 characters) naming the vendor / purpose. It is display-only and takes
  no part in forwarding; each row has a label input, and leaving it blank keeps the field
  out of the config. An invalid or over-length `label` drops only that field.
- **More specific wins**: a single upstream can match several entries (say both
  `https://a.com` and `https://a.com/api`); the **entry with the longer (more specific)
  path** takes effect, and the same URL counts only once (after trailing-slash
  normalization duplicates are dropped, keeping the first occurrence).
- **Client-visible values only**: internal usage stats (`usage.json`) and the settings
  dashboard always record the upstream's real values; non-Claude-Code clients, error
  responses and non-message JSON pass through untouched.
- **Restart required**: the config is read once at proxy startup; switches take effect on
  the next session.
- **Config tolerance**: an invalid `baseUrls` item in a hand-edited `config.json`
  (unparsable or not http/https; an object with an invalid `url`, or a `ratio` that is not
  a finite number within (0, 10]) is dropped item by item; an object missing `ratio` or
  carrying an invalid one is normalized to the string form (i.e. inheriting the global
  ratio); an invalid `label` (non-string / empty / over 80 characters) drops only that
  field while the URL entry is kept; if **all** items are invalid the list degrades to
  empty → equivalent to blanket scaling, so take care. The legacy `["https://a.com"]`
  string-only config needs no migration — its semantics equal "every entry inherits the
  global ratio".

### Suggestion Mode

Claude Code sends extra `[SUGGESTION MODE`-prefixed input-suggestion requests
outside the main conversation (extra token cost). By default this proxy
**intercepts** them and returns a structurally complete empty response
(streaming/non-streaming adaptive); the main conversation is unaffected and
`usage.json` / debug logs see zero increase. Non-Claude-Code clients are
unaffected.

Toggling the forwarding switch in the web settings page writes it to disk
immediately; if the save fails the page reverts to its previous state and shows an
error while the settings service stays available.

When enabled, suggestion requests are forwarded upstream
(Claude Code shows input suggestions, at extra cost). Settings persist as
`forwardSuggestionMode` in `~/.cc-proxy/config.json`:

```json
{
  "forwardSuggestionMode": {
    "enabled": false,
    "baseUrls": [
      "https://inherit.example.com",
      { "url": "https://cheap.example.com", "forward": true, "label": "cheap upstream" },
      { "url": "https://costly.example.com", "forward": false }
    ]
  }
}
```

`baseUrls` is an optional target list (empty = apply `enabled` to every upstream):
a string entry inherits the global switch, while an object entry with
`forward: true` forces forwarding and `forward: false` forces interception —
i.e. it can override the global switch in either direction. The decision uses the
full base URL of the upstream **actually selected** for this request (including
the first candidate after failover); when several entries match, the more specific
one (longer path) wins. The legacy boolean form (`"forwardSuggestionMode": true`)
is migrated automatically to `{ enabled: true, baseUrls: [] }`.

The change takes effect on the **next session start** (the running proxy reads the
config once at startup). Intercepted suggestion requests never reach an upstream
and never consume a breaker half-open probe slot.

### Usage tracking

The proxy automatically extracts token usage from responses (SSE
`message_start`/`message_delta` or non-streaming JSON) and persists daily totals in one
of two storage modes: `~/.cc-proxy/usage.db` when Node's built-in `node:sqlite` is
available, otherwise `~/.cc-proxy/usage.json`. The structure below is the JSON mode:

```json
{
  "2026-10-07": {
    "requests": 42,
    "inputTokens": 123456,
    "outputTokens": 5678,
    "cacheReadTokens": 89012,
    "cacheCreationTokens": 1234,
    "byModel": {
      "claude-sonnet-5": { "requests": 40, "inputTokens": 120000, "outputTokens": 5400, "cacheReadTokens": 88000, "cacheCreationTokens": 1200 }
    }
  }
}
```

A missing or corrupted file falls back to empty stats; write failures never
block proxy traffic. When `claude` exits, the day's totals are printed to
stderr (requires `CC_PROXY_LOG=1`).

> Display scaling (`usageScale`) only changes **what Claude Code sees**; internal stats
> and the dashboard always record the real upstream values. Requests from non-Claude-Code
> clients are not counted at all.

### Usage dashboard and alerts

```bash
cc-proxy --setting
```

The settings page shows a usage dashboard (`GET /api/usage`). The endpoint always
returns the **last 30 days**; the page offers **今日 / 七天 / 一个月** tabs (default
`今日`; `一个月` means 30 days) that slice that payload client-side without refetching.
Each range renders a daily bar chart, a range summary (total tokens / cache-hit rate /
estimated cost) and a per-model table. Data comes from the per-model `byModel` totals of
the active usage store (SQLite or JSON mode); requests without a model are grouped under
`unknown`.

- **Export**: two buttons at the top of the board (`导出 CSV` / `导出 JSON`) download
  via `GET /api/usage/export?format=csv|json`. The CSV columns are
  `date,requests,inputTokens,outputTokens,cacheReadTokens,cacheCreationTokens,cost`,
  identical to the dashboard `days` array; cost is an empty field when it cannot be
  estimated, and fields containing commas / quotes / newlines are escaped per RFC 4180.
  An invalid or missing `format` returns 400; a non-GET request returns 405.
- **Storage mode**: the board labels the proxy's current store — SQLite when Node's
  built-in `node:sqlite` is available (WAL + `busy_timeout=5000`, tables `usage_daily` /
  `usage_by_model` / `usage_hourly`), otherwise JSON. On first start the existing
  `usage.json` is imported into SQLite before any request is forwarded and the original
  file is renamed to `usage.json.imported` as a backup; if the import fails, that run is
  forced into JSON mode and the original file is kept.
- **Cache-hit rate**: `cacheRead / (cacheRead + cacheCreation + input)`; with
  no requests the denominator is 0 and the value shows as `n/a`.
- **Cost estimation**: built-in default pricing for claude-opus-5 /
  claude-sonnet-5 / claude-haiku-4-5 (USD per million tokens); date-suffixed
  variants (e.g. `claude-sonnet-5-2026xxxx`) match via longest-prefix. Models
  without pricing show no cost. The estimate is conservative: if any model of a day
  lacks pricing the whole day's cost is blank (and a range containing such a day is
  blank too), so partial sums cannot understate spend.
- **Pricing override**: set `models.<model>.pricing =
  { input, output, cacheRead, cacheCreation }` in `~/.cc-proxy/config.json` to
  override the built-in table (prefix keys supported; exact keys win over
  prefixes).
- **Tiered daily usage alert**: set `alerts.dailyTokens` (positive integer) or
  `alerts.dailyCost` (cost budget in USD, > 0) to arm it. The ratio is
  `max(today's tokens / dailyTokens, today's cost / dailyCost)`, with defaults
  `usageAlert.warnThreshold = 0.8` (warning) and `limitThreshold = 1.0` (over limit).
  A warning shows a yellow dot (`今日用量预警 · 已用 N%`), exceeding the limit a red dot
  (`今日用量已超限 · 已用 N%`); when unset (0) nothing is emitted.
- **CLI startup warning**: at startup, if `alerts.dailyTokens > 0` and today's cumulative
  tokens already exceed that **raw** threshold, one WARNING is printed before the startup
  banner (visible with `CC_PROXY_LOG=1`). This check ignores `dailyCost` and the
  `usageAlert` tiers; it is independent of the dashboard dots.

```json
{
  "alerts": { "dailyTokens": 5000000, "dailyCost": 20 },
  "usageAlert": { "warnThreshold": 0.8, "limitThreshold": 1.0 },
  "models": {
    "my-model-v2": { "pricing": { "input": 2, "output": 10, "cacheRead": 0.2, "cacheCreation": 2.5 } }
  }
}
```

### Upstream status

The `上游状态` panel reports per-upstream health (`GET /api/upstream-health`): success
rate (`(requests - failures) / requests`, hidden when there are no requests), TTFT
p50/p95, request and failure counts, plus a `最近切换` table listing the time,
`from → to` and reason of the 20 most recent failover events.

Breaker state renders as a badge: `open` shows `熔断中（剩余 Ns）`, `half-open` shows
`半开探测`, and `closed` shows nothing (missing or invalid fields are tolerated as
`closed`).

The stats are **passive telemetry**: only requests the proxy actually forwarded are
recorded (including non-CC clients), and no probe request is ever sent upstream. An
upstream's id is its configured `name`, falling back to the host. TTFT keeps the 500 most
recent samples; the snapshot is debounce-flushed (500 ms) to
`~/.cc-proxy/runtime/upstream-health.json` (write failures are silent and never block
forwarding). When the data is unavailable the panel reads `上游状态不可用`.

### Usage logs

The settings page has two top-level tabs: `设置` (settings) and `使用日志` (usage logs). `使用日志` gathers the 30-day usage dashboard, upstream health and the usage log table, replacing the former `最近请求` panel.

Usage logs are persisted locally: SQLite by default (`~/.cc-proxy/usage-logs.db`, at most 500000 entries with oldest evicted), falling back to `~/.cc-proxy/usage-logs.json` (at most 200 entries) when `node:sqlite` is unavailable or fails to open. The page shows the active storage mode and cap. Write failures are silent and never block proxying; the settings page reads read-only and coexists with the proxy's WAL writes.

Each row shows time, status code, upstream name (host when `name` is absent), full Base URL, model, TTFT and flags (`💭` thinking rewritten to text, `⇄` failed over). Clicking a row expands the redacted request and response header summary. All actually forwarded requests are covered (including non-CC clients); intercepted Suggestion Mode requests are not forwarded and never appear.

The `Base URL` dropdown is built from distinct recorded full Base URLs and filters by **exact match** after normalization (clearing restores all). Results are paged 50 per page with previous / next buttons. The API `GET /api/usage-logs?baseUrl=&page=&pageSize=` returns 400 for invalid parameters.

Logs **never include request or response bodies**. Headers are redacted at write time: `authorization` / `x-api-key` / `anthropic-api-key` / `cookie` / `proxy-authorization` / `set-cookie` keep only the last 4 characters when longer than 4 (`***xxxx`) and become `***` otherwise; response headers only record `content-type` / `request-id` / `anthropic-version`.

### Debug request log

```bash
CC_PROXY_DEBUG=1 cc-proxy
```

With `CC_PROXY_DEBUG=1`, each request's method/url/status/duration, request
body, and SSE event stream are written to `~/.cc-proxy/logs/` (one `.log`
file per request) — useful for troubleshooting third-party gateway
compatibility:

- Headers record names only; values (authorization, API keys, etc.) are never written
- Request bodies are truncated at the first 512KB; file names follow
  `<timestamp>-<seq>-<method><path>.log`
- Write failures are silently dropped and never affect proxy traffic
- When unset: zero overhead, zero files

### Data directory and runtime files

All state lives under `~/.cc-proxy/`:

| Path | Contents | Notes |
|---|---|---|
| `config.json` | Persistent settings | Missing/corrupt falls back to defaults; writes are tmp + rename atomic and keep the existing mode (0600 for new files) |
| `usage.db` / `usage.json` | Usage stats | `.db` when `node:sqlite` is available, otherwise `.json` |
| `usage.json.imported` | History import backup | The original file renamed after a successful one-time SQLite import; present only after an import |
| `captured-system-prompt.json` | Captured CC default system prompt | Always the pre-override original; deleted files are re-captured by later proxy sessions (not rebuilt within the running one) |
| `runtime/upstream-health.json` | Health / breaker / failover snapshot | Safe to delete the whole `runtime/` directory; the proxy rebuilds it |
| `usage-logs.db` / `usage-logs.json` | Usage logs | SQLite preferred (at most 500000 entries), JSON fallback (200 entries) |
| `logs/` | Per-request logs from `CC_PROXY_DEBUG=1` | Safe to delete |

## Environment variables

| Variable | Default | Purpose |
|---|---|---|
| `ANTHROPIC_BASE_URL` | `https://api.anthropic.com` | Primary upstream; read and saved at startup, then replaced with the local address when spawning claude |
| `CC_PROXY_OPENAI_KEY_*` | unset | Dedicated key per OpenAI target; use uppercase letters, digits and underscores in the suffix |
| `CLAUDE_PROXY_BIN` | `claude` | Executable name spawned as Claude Code, e.g. to point at a specific install |
| `CC_PROXY_LOG` | unset (silent) | `=1` restores stderr logging and prints the usage / latency summary when claude exits |
| `CC_PROXY_DEBUG` | unset | `=1` writes per-request details and SSE events to `~/.cc-proxy/logs/` |
| `CC_PROXY_CONFIG_DIR` | `~/.cc-proxy` | Used only by the legacy terminal settings menu (`bin/settings-cli.js`); the proxy and web settings page ignore it |

## Development

```bash
npm test                                            # full suite (node:test)
node --test "test/thinking-text.test.mjs"           # run a single test file
node --test --test-name-pattern="历史剥离" test/thinking-text.test.mjs  # filter by name
```

> Known environment issue: on Node 25.x `npm test` can hang with
> `--test-concurrency=0`; use
> `node --test --test-timeout=15000 "test/"*.test.mjs` instead.

## Layout

| Path | Purpose |
|---|---|
| `bin/claude-proxy.js` | CLI entry: --version / --setting / start proxy → inject env → spawn claude; exit summary and runtime snapshot flush |
| `bin/settings-web.js` | `--setting` local web page, protected API (settings / usage / upstream health / usage logs / export) and browser launch |
| `bin/settings-page.js` | Settings page HTML: template + inline script + styles, bootstrap nonce injection |
| `bin/settings-page-targetlist.js` | Target-upstream list factory (shared by usageScale / effortOverride / forwardSuggestionMode; per-row level, ratio and forward-policy select, plus label input) |
| `bin/settings-page-usage.js` | Usage dashboard script fragment (range tabs, export, alert dot, storage-mode badge) |
| `bin/settings-page-health.js` | Upstream status board script fragment (success rate / TTFT / breaker badge / failover list) |
| `bin/settings-page-recent-requests.js` | Usage logs table script fragment (Base URL filter, pagination, redacted-header detail expansion) |
| `bin/settings-session.js` | Settings page SSE lease, timers, socket tracking and shutdown flow |
| `bin/settings-cli.js` | Legacy terminal settings menu (no longer invoked by the CLI) |
| `install.sh` / `uninstall.sh` | One-click install / uninstall scripts (`npm link` / `npm unlink -g`; keeps `~/.cc-proxy` data) |
| `src/thinking-text.js` | Rendering core: formatting, streaming rewrite, history strip, UA gate |
| `src/proxy.js` | HTTP proxy and response rewriting (SSE / non-streaming JSON), Suggestion Mode intercept, usage/debug hooks |
| `src/upstream.js` | Upstream URL resolution, retries and failover forwarding (exports `FAILOVER_STATUS`) |
| `src/upstream-breaker.js` | Upstream circuit breaker (3 consecutive failures → open → 30s cooldown → half-open probe recovery), used by routing and the settings-page badge |
| `src/upstream-health.js` | Upstream health stats (rolling success rate / TTFT samples / failover events) → `runtime/upstream-health.json` |
| `src/base-url-match.js` | Targeting primitives (base URL normalization, segment-prefix hit test, three-state resolution; shared by all three features) |
| `src/request-log.js` | Persisted usage logs (SQLite up to 500000 entries, JSON fallback 200; redacted headers, no bodies; Base URL filter and pagination) |
| `src/settings.js` | Config read/write (`~/.cc-proxy/config.json`), missing/corrupt falls back to defaults |
| `src/suggestion-mode.js` | Suggestion request detection and empty-response building (streaming/non-streaming) |
| `src/system-prompt.js` | System prompt capture and override (string / blocks forms) |
| `src/usage.js` | Usage extraction and daily persistence (JSON mode), with per-model `byModel` grouping |
| `src/usage-scale.js` | Client-visible usage scaling (usageScale config; output is never scaled, internal stats keep real values) |
| `src/usage-store.js` | Usage storage abstraction (`node:sqlite` detection first, JSON fallback; imports an existing `usage.json` at startup) |
| `src/pricing.js` | Model pricing and cost estimation (built-in table + config override + prefix match), cache-hit rate |
| `src/latency.js` | Session-level latency stats (TTFT / total p50/p95, 5 slowest; memory only, never persisted) |
| `src/debug-log.js` | Per-request debug log (`CC_PROXY_DEBUG=1`) |
| `src/logger.js` | Proxy-internal silent logging (`CC_PROXY_LOG=1` restores stderr output) |
| `test/*.test.mjs` | Unit and end-to-end tests (node:test) |
| `docs/` | Screenshots and blog posts |
| `openspec/` | Spec-driven development: `project.md`, archived specs (`specs/`) and proposals (`changes/`) |
