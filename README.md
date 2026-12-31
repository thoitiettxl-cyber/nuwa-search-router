# Nuwa Search Router

An [Oh My Pi (OMP)](https://github.com/can1357/oh-my-pi) extension for public web research with a modular, zero-dependency provider architecture. It adds `search_router` alongside the built-in `web_search` tool without replacing the built-in tool or changing OMP's fallback chain.

Start with **Fast** for a direct lookup. Use **Smart** to discover projects or **Deep** to investigate multiple evidence requirements. The router returns ranked links and short excerpts, not a generated answer.

| Mode | Goals per call | Routing | Links per goal |
| --- | ---: | --- | ---: |
| `fast` (default) | 1–4 | Primary provider only (optional primary failover chain) for each goal. No classifier call. | Up to 5 |
| `smart` | 1–4 | Run primary and TypeSafe Jev concurrently for each goal. For project discovery, add a discovery specialist if fewer than two distinct repository roots are visible. | Up to 5 |
| `deep` | 1–4 | Run primary and Jev for each goal. Request up to two relevant specialists for missing evidence, then merge the rankings. Split distinct deliverables into separate goals. | Up to 10 |

## Load the extension

Tested with OMP 19.8.16 and Bun 1.5.0. There are no package dependencies and no build step.

```sh
git clone https://github.com/thoitiettxl-cyber/nuwa-search-router.git
cd nuwa-search-router
omp --no-extensions --extension "$PWD/index.js"
```

**Provider requests are disabled by default.** The router requires an operator-supplied allowlist (`NUWA_SEARCH_PROVIDERS`) and matching API key variables. Price is tracked only as an estimate and never gates or ranks providers. Passing `--offline` disables all live requests.

## Modular provider architecture

Providers are self-contained files loaded dynamically at startup — adding a new search API requires **one declarative JSON file** and zero changes to `router.js`, `evidence.js`, or `providers.js`:

- **Built-in modules (`./providers/`)**:
  - Standard HTTP JSON/REST providers live as declarative `<id>.json` files (`schemaVersion: 1`).
  - Custom parsers (`jev.js`, `firecrawl-research.js`, `context7.js`) live as repo-owned ES modules.
- **External drop-in directories (`NUWA_SEARCH_PROVIDER_DIRS`)**:
  - Colon-separated list of **absolute paths** containing trusted, operator-managed `<id>.json` files (declarative JSON only — zero arbitrary code execution). Because `key` names an environment variable read by `liveClient`, only load specs you have reviewed and explicitly allowlisted in `NUWA_SEARCH_PROVIDERS`.
  - Security checks open files via `O_NOFOLLOW` + FD-pinned `fstat` and bounded `<= 32 KiB` reads (blocking symlinks and TOCTOU), reject world-writable directories/files, reject ID shadowing of built-in providers, reject prototype-pollution paths, require default-port (`443`) public `https:` URLs (blocking IP literals, `localhost`, `*.local`, `*.internal`, empty labels, credentials, and redirects), and reject forbidden headers.
- **Fixed intent taxonomy (`intents.js`)**:
  - Providers declare `capabilities` from `general`, `papers`, `issues`, `docs`, `literal`, `news`, `announcement`, and `discovery`.
  - Adding new providers adds **zero tokens** to Jev classification requests.

### Drop-in JSON provider example (`<id>.json`)

```json
{
  "schemaVersion": 1,
  "id": "my-news-api",
  "role": "specialist",
  "capabilities": ["news", "announcement"],
  "key": "MY_NEWS_API_KEY",
  "price": 1000,
  "medianMs": 900,
  "timeoutMs": 10000,
  "request": {
    "method": "POST",
    "url": "https://api.example.com/v1/news",
    "auth": { "type": "header", "name": "X-API-KEY" },
    "headers": { "accept": "application/json" },
    "body": { "q": "$query", "limit": 5 }
  },
  "response": {
    "items": "results",
    "maxItems": 5,
    "url": ["url", "link"],
    "title": "title",
    "snippet": ["snippet", "description"]
  }
}
```

- `request.method`: `GET` (with `request.params` map supporting `$query` and `$goal`) or `POST` (with `request.body` JSON supporting recursive `$query` and `$goal` substitution). `$goal` carries the natural-language goal while `$query` carries the keyword query; a missing goal falls back to the query.
- `request.auth`: `{ "type": "bearer" }` or `{ "type": "header", "name": "<Header-Name>" }`.
- `response.okField` / `response.okValue`: optional envelope status check (for APIs returning errors inside HTTP 200 JSON, such as Jina `code: 200`).
- `response.url` / `title` / `snippet`: dot-path string, `{ "path": "...", "join": " " }`, or fallback array of selectors.

## Built-in providers (17 modules)

### Core providers (8)

| Allowlist ID | Role / Capabilities | Credential variable |
| --- | --- | --- |
| `parallel` | Primary (`general`) | `PARALLEL_API_KEY` |
| `jev` | Classifier (`jev-1.16.0`) | `TYPESAFE_API_KEY` |
| `exa` | Specialist (`discovery`) | `EXA_API_KEY` |
| `keenable` | Specialist (`literal`) | `KEENABLE_API_KEY` |
| `context7` | Specialist (`docs`) | `CONTEXT7_API_KEY` |
| `firecrawl-research` | Specialist (`papers`) | `FIRECRAWL_API_KEY` |
| `firecrawl-developer` | Specialist (`issues`) | `FIRECRAWL_API_KEY` |
| `youcom` | Specialist (`news`, `announcement`) | `YDC_API_KEY` |

### Built-in addon modules (9)

| Allowlist ID | Role / Capabilities | Credential variable | Notes |
| --- | --- | --- | --- |
| `serper` | Primary (`general`) | `SERPER_API_KEY` | Google SERP (`POST /search`) |
| `serper-news` | Specialist (`news`, `announcement`) | `SERPER_API_KEY` | Google News (`POST /news`) |
| `serper-scholar` | Specialist (`papers`) | `SERPER_API_KEY` | Google Scholar (`POST /scholar`, reads `organic`) |
| `jina` | Primary (`general`) | `JINA_API_KEY` | `s.jina.ai` with `X-Respond-With: no-content` and `code === 200` check |
| `exa-personal` | Specialist (`discovery`) | `EXA_PERSONAL_API_KEY` | Secondary Exa account for `discovery` failover |
| `searlo` | Primary (`general`) | `SEARLO_API_KEY` | Searlo Web SERP (`GET /api/v1/search/web`) |
| `searlo-scholar` | Specialist (`papers`) | `SEARLO_API_KEY` | Searlo Scholar (`GET /api/v1/search/scholar`) |
| `treg` | Primary (`general`) | `TREG_API_KEY` | Treg `:free` web router (`X-Treg-Token`, $0 estimated) |
| `treg-news` | Specialist (`news`, `announcement`) | `TREG_API_KEY` | Treg `:free` news router (`X-Treg-Token`, $0 estimated) |

## Configure a live session

Only enable providers authorized to receive public search text. Supply keys through your environment or secret manager, never in tool arguments or committed files.

```sh
NUWA_SEARCH_PROVIDERS=parallel,jev,exa,exa-personal,keenable,context7,firecrawl-research,firecrawl-developer,youcom,serper,serper-news,serper-scholar,jina,searlo,searlo-scholar,treg,treg-news \
NUWA_SEARCH_PRIMARY=exa,parallel,serper,jina,treg \
NUWA_SEARCH_FRESH_PRIMARY=parallel \
NUWA_SEARCH_FALLBACK=1 \
omp --no-extensions --extension "$PWD/index.js"
```

### Environment controls

- `NUWA_SEARCH_PROVIDERS`: comma-separated allowlist of enabled provider IDs.
- `NUWA_SEARCH_BUDGET_MICRO_USD`: accepted for backward compatibility but no longer gates requests; `price` is reporting metadata only.
- `NUWA_SEARCH_PROVIDER_DIRS`: optional colon-separated absolute directory paths containing external `<id>.json` provider specs.
- `NUWA_SEARCH_PRIMARY`: optional comma-separated primary provider chain (default `parallel`). When multiple primaries are configured, failover activates automatically on transient/quota errors (`http_402`, `http_429`, `http_5xx`, `timeout`, `transport`, `provider_error`, `invalid_response`), empty results, and per-provider cooldowns; pre-skips unkeyed primaries (`missing_key`) when a later keyed primary exists, and fails over on auth denials (`http_401`, `http_403`) while emitting explicit `warnings` (`primary_missing_key:<id>`, `primary_auth_failed:<id>:<status>`) alongside the failed attempt in `calls`. A provider returning `Retry-After` on HTTP 429/503 is skipped with status `cooldown` and cost 0 until the cooldown expires. Never fails over on `disabled`.
- `NUWA_SEARCH_FRESH_PRIMARY`: optional provider id to promote to the front of the primary chain for goals/queries with explicit freshness cues (`today`, `latest`, `hôm nay`, `mới nhất`, recent hour/day windows). Unset or empty disables promotion. Only an existing primary is reordered; other fallbacks keep their relative order. Applies to fast, smart and deep.
- `NUWA_SEARCH_FALLBACK`: set to `1` to enable specialist failover across multiple allowed providers covering the same capability (e.g. `youcom` -> `treg-news` -> `serper-news` in median-latency order, `exa` -> `exa-personal`, `firecrawl-research` -> `serper-scholar` -> `searlo-scholar`). Disabled by default.
- `NUWA_SEARCH_MAX_EXTRA_MICRO_USD`: accepted for backward compatibility but no longer gates specialist selection.
- `NUWA_SEARCH_MAX_EXTRA_MS`: maximum admitted specialist median latency and per-request timeout, up to 10,000 ms.

### Specialist selection order

When multiple allowed specialists cover an intent, candidates within the latency limit are ranked by:
1. Key availability (configured key preferred when at least one candidate has its key),
2. Historical `medianMs` ascending,
3. Position in `NUWA_SEARCH_PROVIDERS` ascending.

Providers already called for the same goal (including primary providers) are excluded from specialist selection and specialist backups.

Price is not used for admission or ordering; `estimatedMicroUSD` remains an estimate only.

## Request examples

Each `goal` and optional `query` must be a public, single-line string of at most 500 characters. Input checks reject common URLs, emails, search operators, and secret-like strings, but **they are not a privacy boundary**. Use a dedicated route for X, Hacker News, or operator-constrained searches.

```json
{
  "mode": "deep",
  "goals": [
    { "goal": "Find the Node.js API reference for util.parseArgs." },
    { "goal": "Find the Node.js pull request that introduced util.parseArgs." }
  ]
}
```

## Interpret a result

Returns `{ mode, estimatedMicroUSD, groups }`. Each group contains:

- `status`: `ok`, `empty`, `partial`, `failed`, or `clarify`. A slot that recovers via configured failover resolves to `ok`, while every failed attempt remains visible in `calls` and `estimatedMicroUSD`. Goals are processed concurrently and preserve input order; an unexpected error in one goal becomes a failed group without discarding other goals.
- `calls`: every attempted provider `{ id, status, cost }`.
- `warnings`: optional array present when primary chain pre-skipped an unkeyed primary (`primary_missing_key:<id>`) or failed over after an auth denial (`primary_auth_failed:<id>:<status>`).
- `evidence`: inferred `intent`, heuristic gap `before` and `after`, selected `provider`, or `skip` reason.
- `sources`: original untouched citations with `title`, `snippet`, and per-provider `ranks`. URL deduplication ignores fragments, common tracking parameters, trailing slashes, and leading `www.`.

## Test without provider access

```sh
bun run test
```

On Nuwa (where standalone `bun` is not on `PATH`), run the offline test suite using OMP's embedded Bun runtime:

```sh
BUN_BE_BUN=1 /usr/local/bin/omp test ./test/router.test.js ./test/adaptive.test.js ./test/modular.test.js ./test/vault-providers.test.js ./test/provider-contract.test.js ./test/router-contract.test.js
```

All tests run offline using recorded public captures and local transport fixtures (`test/router.test.js`, `test/adaptive.test.js`, `test/modular.test.js`, `test/vault-providers.test.js`, `test/provider-contract.test.js`, `test/router-contract.test.js`). No credentials or network access are required.
