# 0010. Web search: your own key or your own SearXNG, not a managed SearXNG (M6b)

- Status: decision 1 accepted (owner, 2026-12-24). Decisions 2–6 are proposed: the agent chose
  them, for the owner to confirm
- Date: 2026-12-24

## Context

The plan's M6b asked for `web.search` "through managed SearXNG, with opt-in API-key providers",
and its technology table had SearXNG run unmodified as a separate process in its own venv
(plan sections 6 and 8). Plan section 4 item 8 says the robots.txt and site-terms rules of
`web.fetch` "extend to every new web tool".

A SearXNG gets its results by requesting the search pages of other engines. Their robots.txt,
read on 2026-12-24 with Python's `urllib.robotparser` for a generic user agent, forbids that:

| Engine | What robots.txt says about its result pages |
|---|---|
| Google | `/search` disallowed |
| Bing | `/search` disallowed |
| Brave Search (`search.brave.com`) | `/search` disallowed |
| Startpage | disallowed |
| Mojeek (`www.mojeek.com`) | `/search` disallowed |
| Yahoo | disallowed |
| Wikipedia | `/w/api.php` disallowed |
| DuckDuckGo | `duckduckgo.com` disallows `/html` and `/lite`; only the `html.` and `lite.` subdomains allow them |
| Qwant API, Marginalia | robots.txt answered 403 and 401 |

A SearXNG managed by AEL would therefore scrape on the person's behalf, against those sites'
wishes, and fail as they block it. The search APIs that are made for programs are paid:

- **Brave Search API**: no free plan since February 2026; a monthly credit of $5 covers about
  1,000 queries ([pricing](https://api-dashboard.search.brave.com/documentation/pricing),
  [Brave Search API](https://brave.com/api)).
- **Mojeek Search API**: pay as you go. The Startup plan is £2 per 1,000 requests, 5 queries a
  second, up to 10 results a request
  ([Mojeek Search API](https://www.mojeek.com/services/search/web-search-api/)).
- **Google Custom Search JSON API**: closed to new customers, and discontinued on 1 January 2027
  ([overview](https://developers.google.com/custom-search/v1/overview)). Not offered.

## Decision 1: providers with the person's own key, or the person's own SearXNG (owner)

The owner chose "API keys + own SearXNG URL" on 2026-12-24:

- `web.search` uses the **Brave Search API** or the **Mojeek Search API** with the person's own
  key, saved like the Anthropic key (Settings, OS keychain, passed only to the engine).
- Or **the person's own SearXNG**, at an address they give in Settings. AEL does not install,
  run or configure SearXNG, and the app says that which engines it asks is the person's choice.
- There is no managed SearXNG. This replaces the plan's M6b wording and its Search row.

The formats are from the providers' documentation, read on 2026-12-24:

- Brave: `GET https://api.search.brave.com/res/v1/web/search`, key in `X-Subscription-Token`,
  `q`, `count` (at most 20), `safesearch`; results in `web.results[]` (`title`, `url`,
  `description`, `page_age`); errors 422 `SUBSCRIPTION_TOKEN_INVALID`, 404
  `SUBSCRIPTION_NOT_FOUND`, 429 `RATE_LIMITED` and `QUOTA_LIMITED`
  ([API reference](https://api-dashboard.search.brave.com/api-reference/web/search/get)).
- Mojeek: `https://api.mojeek.com/search` with `q`, `api_key`, `t` (results), `fmt=json`,
  `safe`; results in `response.results[]` (`url`, `title`, `desc`, `pdate`), and
  `response.status` is `OK` or `ERROR: …`
  ([request parameters](https://docs.mojeek.com/request-parameters),
  [JSON response](https://docs.mojeek.com/json-response)).
- SearXNG: `GET <instance>/search?q=…&format=json`, which the instance must allow in
  `search.formats` of its `settings.yml`; results in `results[]` (`url`, `title`, `content`,
  `publishedDate`) ([search API](https://docs.searxng.org/dev/search_api.html)).

None of these was called with a real key here. The tests use local servers that answer in these
formats.

## Decision 2: the provider's API is not checked against robots.txt; the pages are

robots.txt governs crawlers. An API made for programs, used with the person's own key or
server, is governed by its terms. On 2026-12-24 `api.search.brave.com/robots.txt` answered 403
(the host wants a key for everything), and `api.mojeek.com/robots.txt` answered 404. `web.fetch`
would read the first as "access restricted", which says nothing useful about an API.

So `web.search` reads no robots.txt for the provider. Everything else of `web.fetch`'s rules
holds: pacing by `web.min_interval`, the user agent, the byte cap, no redirects, no proxy, and
private addresses refused for Brave and Mojeek. The pages a search finds are read only by
`web.fetch` or `browser.fetch`, which obey robots.txt.

## Decision 3: the run record does not keep search results

The Brave Search API's terms (last updated 1 September 2026) say a customer may not "store,
cache, or create a database of Search Results, in whole or in part, other than transient storage
required for operation of Customer Applications", and must delete results when the agreement
ends ([Search API terms of use](https://api-dashboard.search.brave.com/terms-of-service),
sections 3(b)(i), 3(b)(xiv) and 13(c)(ii)). Mojeek's Startup plan allows caching results for
one hour, and its Business and Enterprise plans have storage rights
([Mojeek Search API](https://www.mojeek.com/services/search/web-search-api/), FAQ).

AEL stores every step's result in the run record, for resume, replay and the run view. For
`web.search` it now does not:

- A capability contract can say `keep_result: false`, which only `read`, idempotent capabilities
  may say. `web.search` says it, whatever the provider.
- The engine holds the result while the run executes, for the steps that use it, and stores
  `null` in the run record. Events never carried results.
- Resuming a run searches again (it is a read). A replay fails with `ReplayDiverged`, which says
  the results were not kept.
- What a workflow does with the results is the workflow's: the arguments of a later step (an
  approval shows them), the run's outputs, a file it writes, or a memory collection it indexes
  them into. The docs say that this is under the person's plan's terms.

The terms also forbid using results "to create, evaluate, train, re-train, fine-tune, benchmark or
otherwise improve artificial intelligence models" (section 3(b)(xiii)). AEL trains nothing.
Answering from results with a model, as `examples/web_answer.ael` does, is use, not training.

## Decision 4: the grant is for the provider's endpoint

`web.search` is a URL scope, like `web.fetch`: the grant must cover the endpoint queries go to.
Settings writes a grant for that one endpoint (`https://api.search.brave.com/res/v1/web/search`,
`https://api.mojeek.com/search` or `<instance>/search`), so a grant for one provider never covers
another, and `"*"` in a hand-written policy covers any. The engine says in `GET /v1/policy`
whether the grants cover the provider (`search_granted`), so the app does not reimplement URL
patterns.

## Decision 5: keys stay out of everything but the request

Keys come from an environment variable (`AEL_KEY_BRAVE`, `AEL_KEY_MOJEEK`, or the policy's
`key_env`), set by the app from its key store (`search-keys.json`, safeStorage). A key must be one
line without spaces, so it cannot inject a header. Mojeek takes its key in the query string, so
errors name only the endpoint, and nothing logs a request URL.

## Decision 6: a SearXNG on this machine or the home network

A SearXNG address comes only from the policy, which only the person changes, so private and
loopback addresses are allowed for it (`web.allow_private` is not needed). Plain http is refused
unless every address of the host is loopback or private: elsewhere it would send searches across
the internet unencrypted. The app checks this when the address is chosen, and the engine again
at every search.

The banner "Data leaves this machine" also says where searches go, as for a cloud model role:
what is searched for leaves the machine even with SearXNG, which asks other engines.
