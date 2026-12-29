# Nuwa Search Router

An [Oh My Pi (OMP)](https://github.com/can1357/oh-my-pi) extension for public web research. It adds `search_router` alongside the built-in `web_search` tool. It does not replace the built-in tool or change OMP's fallback chain.

Start with **Fast** for a direct lookup. Use **Smart** to discover projects or **Deep** to investigate several evidence requirements. The router returns ranked links and short excerpts, not a generated answer.

| Mode | Goals per call | Routing | Links per goal |
| --- | ---: | --- | ---: |
| `fast` (default) | 1 | Parallel only. No classifier call. | Up to 5 |
| `smart` | 1 | Run Parallel and TypeSafe Jev concurrently. For project discovery, add Exa if fewer than two distinct repository roots are visible. | Up to 5 |
| `deep` | 1–4 | Run Parallel and Jev for each goal. Request up to two relevant specialists for missing evidence, then merge the rankings. | Up to 10 |

## Load the extension

Tested with OMP 19.8.16 and Bun 1.5.0. The runtime uses the schema builder provided by OMP. There are no package dependencies to install.

```sh
git clone https://github.com/thoitiettxl-cyber/nuwa-search-router.git
cd nuwa-search-router
omp --no-extensions --extension "$PWD/index.js"
```

This loads the extension for one session. **Provider requests are disabled by default.** The router requires an operator-supplied allowlist, a positive budget, and the corresponding credentials. It also disables live requests when OMP starts with `--offline`.

## Configure a live session

Only enable providers authorized to receive the public search text. Supply their keys through your environment or secret manager, never in tool arguments or committed files. For example, after provisioning `PARALLEL_API_KEY`, `TYPESAFE_API_KEY`, and `EXA_API_KEY`, this command allows Fast and Smart with a shared estimated budget of US$0.05:

```sh
NUWA_SEARCH_PROVIDERS=parallel,jev,exa \
NUWA_SEARCH_BUDGET_MICRO_USD=50000 \
omp --no-extensions --extension "$PWD/index.js"
```

| Allowlist ID | Purpose | Credential variable |
| --- | --- | --- |
| `parallel` | Baseline web search | `PARALLEL_API_KEY` |
| `jev` | Classify the evidence request using `jev-1.16.0` | `TYPESAFE_API_KEY` |
| `exa` | Discover projects and alternatives | `EXA_API_KEY` |
| `keenable` | Find literal text | `KEENABLE_API_KEY` |
| `context7` | Find software reference documentation | `CONTEXT7_API_KEY` |
| `firecrawl-research` | Find research papers | `FIRECRAWL_API_KEY` |
| `firecrawl-developer` | Find issues and pull requests | `FIRECRAWL_API_KEY` |
| `youcom` | Find recent reporting and announcements | `YDC_API_KEY` |

`NUWA_SEARCH_BUDGET_MICRO_USD` is shared across calls to one loaded client. Reloading the extension creates a new client and budget. Prices are estimates from `providers.js`, not an account balance or a provider-enforced spending limit. The client reserves the maximum Jev input cost before sending a request, then settles it using reported token usage. An unresolved request keeps its reservation. There are no automatic retries or keyless fallbacks.

Two optional controls can narrow specialist use:

- `NUWA_SEARCH_MAX_EXTRA_MICRO_USD`: maximum combined estimated specialist cost **per goal**. Smart caps it at 4,000 and Deep at 10,000. Parallel and Jev still count against the shared budget.
- `NUWA_SEARCH_MAX_EXTRA_MS`: maximum admitted provider median latency and timeout for each specialist request, up to 10,000 ms. Smart only admits estimated medians up to 1,000 ms, Deep up to 5,000 ms. The stored medians are historical estimates, not guarantees or whole-call deadlines.

## Request examples

Ask the OMP agent to call `search_router` with one of these JSON objects. Each `goal` and optional `query` must be a public, single-line string of at most 500 characters. If `query` is omitted it defaults to `goal`.

```json
{
  "mode": "smart",
  "goals": [
    {
      "goal": "Find open-source alternatives to Trello with links to project repositories.",
      "query": "self-hosted open source kanban board alternatives"
    }
  ]
}
```

For Deep, split the question into distinct goals with distinct search queries. The router processes goals in order so a later goal cannot spend the budget ahead of an earlier one.

```json
{
  "mode": "deep",
  "goals": [
    { "goal": "Find the Node.js API reference for util.parseArgs." },
    { "goal": "Find the Node.js pull request that introduced util.parseArgs." }
  ]
}
```

In Smart and Deep, Jev receives the goal and a fixed set of classification questions. Search providers receive the query. The extension does not forward chat history. Input checks catch some sensitive patterns, but **they are not a privacy boundary**. Do not submit secrets, private URLs, personal identifiers or internal context. Use a dedicated search route for X, Hacker News or queries requiring search operators.

## Interpret a result

The tool returns JSON with `mode`, `estimatedMicroUSD` and `groups` in input order. Each group includes:

- `status`: `ok`, `empty`, `partial`, `failed` or `clarify`. An empty result is not a transport failure. Resolve ambiguity before relying on `clarify` results.
- `calls`: provider IDs, individual statuses and estimated costs in micro-USD. A disabled or denied provider is not a negative search result.
- `evidence`: the inferred intent, the gap `before` and `after` enrichment, and the selected provider or reason for skipping it. Fast does not classify goals. Historical announcements are distinguished from recent reporting locally.
- `sources`: original URLs, titles, snippets and provider-specific ranks. `unique` counts distinct candidates before the display limit. Reciprocal rank fusion counts a URL once per provider and ignores common tracking parameters when matching duplicates.

Evidence checks are heuristics. A matching URL shape does not establish relevance, authorship or freshness. Treat retrieved text as untrusted and verify claims against the original sources.

## Test without provider access

```sh
bun run test
```

The tests use recorded public queries and local transport fixtures. No credentials are required. `test/recordings.json` contains 26 paired goals. `test/paired.json` preserves provider rankings and Jev scores from a separate 28-goal Smart run. The latter has no pre-merge snippets and cannot measure live latency or validate new provider behavior. The URL reference sets are fixed and not exhaustive.
