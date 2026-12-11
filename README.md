# AppLovin MAX API Wrapper

Metica SmartFloor needs to read MAX revenue reports and update bid floors on selected ad units. This wrapper lets a partner provide that access while keeping both AppLovin account credentials on their own server.

You run the service and give Metica an independent proxy key. Each key grants access to specific **platform/package-name pairs** and **HTTP methods and paths**. You can change or revoke that access without rotating your AppLovin keys. Metica uses the native MAX API paths and payloads with your base URL.

The implementation uses Node.js 22 or newer, with no external dependencies, database or UI. It supports reporting and mediation, including all six endpoints in the MAX API Wrapper partner specification.

## API contract

| Method | Native path | Purpose |
| --- | --- | --- |
| GET | `/maxReport` | Revenue, eCPM, impressions and fill rate |
| GET | `/max/userAdRevenueReport` | Signed download URL for user-level revenue |
| GET | `/mediation/v1/ad_units` | List scoped ad units |
| GET | `/mediation/v1/ad_unit/{id}` | Read an ad unit's configuration |
| POST | `/mediation/v1/ad_unit/{id}` | Update its full ad-network configuration, including bid floors |
| GET | `/mediation/v1/ad_unit_experiment/{id}` | Read an ad unit's experiment configuration |

Routing is based on the path after an optional constant base prefix:

- `/mediation/…` goes to `https://o.applovin.com`, authenticated with your **Management Key** in `Api-Key`.
- Other paths go to `https://r.applovin.com`, authenticated with your **Report Key** in `api_key`.

The router has no fixed endpoint table. New read endpoints can be granted through configuration. Successful responses must expose app identity in the supported native JSON/CSV forms so scope can be checked. Only `POST /mediation/v1/ad_unit/{id}` can be granted write access.

Request bodies pass through byte for byte. Unknown fields and the complete `ad_network_settings` payload are retained; the proxy does not copy AppLovin's update schema. An update body must be one UTF-8 JSON object without `Content-Encoding`, repeated top-level fields or variant spellings of `id`, `platform` and `package_name` such as `ID`, otherwise it is rejected with `400`. Any of those three fields it contains must match the ad unit in the path and its owning app, otherwise it is rejected with `403`. Query parameters keep their original order, values and encoding, except for replacing authentication and injecting missing scope selectors. This includes dates, columns, filters, sorts, pagination, `having`, `not_zero` and `aggregated`. AppLovin validates its own reporting windows and request bodies.

Native statuses, fields and response envelopes are retained. JSON/CSV rows outside scope are removed; an existing JSON `count` is updated to the remaining row count. Kept rows retain numeric precision and field names. If no rows are removed, the response body is byte-identical to the upstream body. CSV headings and content type are preserved. Compressed upstream responses are decoded before checking and returned with fresh HTTP framing.

## Configure and run

Get both credentials from your AppLovin account's Keys page. Supply them through your deployment's secret environment. Generate a separate random proxy key for each consumer, for example with `openssl rand -hex 32`. Keys shorter than 32 characters are rejected.

```sh
cp access-keys.example.json access-keys.json
# Edit the private file: replace the example key and app pairs.
# Inject APPLOVIN_REPORT_KEY and APPLOVIN_MANAGEMENT_KEY from your secret manager.
node server.js
```

No `npm install` is necessary. The private configuration looks like this:

```json
{
  "replace-with-a-random-proxy-key": {
    "apps": [
      { "platform": "android", "package_name": "com.example.game" },
      { "platform": "android", "package_name": "com.example.othergame" }
    ],
    "endpoints": [
      "GET /maxReport",
      "GET /max/userAdRevenueReport",
      "GET /mediation/v1/ad_units",
      "GET /mediation/v1/ad_unit/{id}",
      "POST /mediation/v1/ad_unit/{id}",
      "GET /mediation/v1/ad_unit_experiment/{id}"
    ],
    "rate_limits": {
      "reporting": { "requests": 600, "window_seconds": 3600 },
      "mediation": { "requests": 1000, "window_seconds": 3600 }
    },
    "revoked": false
  }
}
```

Platforms are `android`, `ios` or `fireos`. Package names are literal and case-sensitive. Android permission does not grant iOS permission for the same bundle/package name. Endpoint permissions match the method and full path; `{id}` matches one identifier segment. Remove the POST permission to make a consumer read-only. Optionally set `expires_at` to an ISO 8601 timestamp with a timezone.

| Environment variable | Purpose | Default |
| --- | --- | --- |
| `APPLOVIN_REPORT_KEY` | Real AppLovin Report Key | Required |
| `APPLOVIN_MANAGEMENT_KEY` | Real AppLovin Management Key | Required |
| `ACCESS_KEYS_FILE` | Private access configuration | `./access-keys.json` |
| `BASE_PATH` | Constant mount prefix, e.g. `/max-proxy/v1`; no trailing slash | Empty |
| `HOST` | Listen address | `0.0.0.0` |
| `PORT` | Listen port | `3000` |
| `UPSTREAM_TIMEOUT_MS` | Total request deadline, including ownership reads | `30000` |
| `MAX_REQUEST_BYTES` | Maximum buffered update body | `16777216` (16 MiB) |
| `MAX_RESPONSE_BYTES` | Maximum decompressed upstream response | `134217728` (128 MiB) |

This is a breaking configuration change from the earlier reporting-only version: replace package-name arrays with app-pair objects and endpoint grants, replace `APPLOVIN_API_KEY` with `APPLOVIN_REPORT_KEY`, and add `APPLOVIN_MANAGEMENT_KEY`.

## Authentication and scope

Send the proxy key in `Api-Key` on any endpoint. Reporting also accepts the native `api_key` query parameter. If both are supplied, the header takes precedence. The caller's query key is removed before forwarding; your server credential is substituted for the correct API. Mediation requires header authentication.

For `/maxReport`, supplied `filter_platform` and `filter_package_name` values must be within scope. Missing filters are injected with **all** applicable values, so an unfiltered portfolio request can return every authorized app. Responses are checked again using package and platform, including CSV responses.

There is one unavoidable aggregation boundary: if a key allows Android app A and iOS app B, independent upstream filters also select iOS A and Android B. Include `platform` and `package_name` in `columns` for such a mixed-platform portfolio, or narrow a filter so every selected combination is authorized. If the returned aggregate omits the identity needed to separate allowed and forbidden pairs, the proxy returns a marked `502` instead of exposing combined data. It never silently adds grouping columns or recomputes AppLovin metrics. Scopes covering one platform, or every selected platform/package combination, support the specification's `day,package_name,impressions` query unchanged.

For `/max/userAdRevenueReport`, AppLovin uses the native selectors `application` and `platform`, not `filter_package_name`. These selectors must resolve one authorized app. Missing selectors are filled when scope identifies exactly one pair; otherwise supply the app explicitly, as required by the native user-level API. Android `store_id` can be the package name. To use an iOS numeric `store_id`, add that string to the corresponding app object in the private config. The signed download URL is returned in AppLovin's native response and should be treated as sensitive.

Mediation list responses are filtered by exact app pairs. Single-ad-unit and experiment requests first resolve the owning app from an internal, paginated `ad_units` catalogue. Ownership is cached for 60 seconds. On a cold or expired cache, this can require catalogue reads before a denial; the denied target operation is never forwarded. Catalogue reads consume mediation quota. Pagination parameters on a client list request remain upstream parameters, so filtering can shorten a page. The catalogue contains active ad units; an unresolvable ID is denied.

## Calling the wrapper

Set `BASE` to your deployment URL, including its prefix if any, and set `PROXY_KEY` securely. Use dates for which AppLovin has completed data.

```sh
# Reporting: native query authentication; no app filter required.
curl --get "$BASE/maxReport" \
  --data-urlencode "api_key=$PROXY_KEY" \
  --data-urlencode 'start=2026-12-01' \
  --data-urlencode 'end=2026-12-02' \
  --data-urlencode 'columns=day,package_name,platform,impressions,estimated_revenue' \
  --data-urlencode 'format=json'

# Header authentication returns the same scoped report. Use format=csv for CSV.
curl --get "$BASE/maxReport" -H "Api-Key: $PROXY_KEY" \
  --data-urlencode 'start=2026-12-01' \
  --data-urlencode 'end=2026-12-02' \
  --data-urlencode 'columns=day,package_name,platform,impressions,estimated_revenue' \
  --data-urlencode 'format=json'

curl "$BASE/mediation/v1/ad_units" -H "Api-Key: $PROXY_KEY"
curl "$BASE/mediation/v1/ad_unit/$AD_UNIT_ID" -H "Api-Key: $PROXY_KEY"
curl "$BASE/mediation/v1/ad_unit_experiment/$AD_UNIT_ID" -H "Api-Key: $PROXY_KEY"
curl "$BASE/_proxy/health"
```

To update floors, first read the target ad unit and prepare AppLovin's complete configuration for each changed network. Submit the exact JSON, then GET the ad unit again to verify the applied values:

```sh
curl --request POST "$BASE/mediation/v1/ad_unit/$AD_UNIT_ID" \
  -H "Api-Key: $PROXY_KEY" -H 'Content-Type: application/json' \
  --data-binary @ad-unit-update.json
```

The only operational route is unauthenticated `GET {base}/_proxy/health`, returning `200` and `{"status":"ok"}`. Other `/_proxy/` routes are reserved.

## Revocation, quotas and errors

Configuration is loaded at startup. After atomically replacing the private JSON file, send `SIGHUP` to the `node` process to reload it, or restart the service. An `npm start` wrapper exits on `SIGHUP` without forwarding it, so the previous configuration stays active. A valid reload takes effect for new requests immediately; requests already authorized may finish. Invalid replacements are rejected and the previous configuration remains active. Set `revoked: true`, remove a key, or give it an expiry to end access. Keep a revoked entry if you want the explicit “revoked” response instead of “unknown”.

Reporting and mediation quotas are independent, per consumer. The example/default quotas are **local policy choices**, not a claim about AppLovin's reporting allowance. An additional account-wide limiter allows at most 2,000 mediation upstream requests per rolling hour. Ownership lookups count too. Local throttles include `Retry-After` and `X-RateLimit-Remaining`. Quota history survives configuration reloads.

Limiters and the ownership cache are in memory. Run one instance per AppLovin account, or enforce shared quotas at your gateway before scaling horizontally. A process restart resets local counters; other tools using the same AppLovin account key also consume the upstream account allowance.

Proxy-originated errors are JSON, with `X-Proxy-Error: 1`:

| Status | Meaning |
| --- | --- |
| `400` | Ambiguous authentication/scope syntax, an unverifiable ad-unit update body or an ambiguous user-level app selection |
| `401` | Key missing, unknown, revoked or expired; the message distinguishes these |
| `403` | App pair, ad unit or method/path outside scope |
| `404` | Wrong base prefix or unknown reserved operational route |
| `408` / `413` | Incomplete/timed-out request upload / configured body limit exceeded |
| `429` | Local per-key or account mediation quota exceeded, or AppLovin throttled an internal ownership lookup |
| `502` | Upstream unavailable/timed out, unreadable/unverifiable response, protected credential echo or response buffer limit exceeded |

Native AppLovin error statuses and bodies pass through unchanged, preserving the distinction between upstream `400`, `403` and `429`. They do not receive the proxy-error marker. If AppLovin answers an internal ownership lookup with an error, the proxy's JSON error includes `upstreamStatus`. An AppLovin `429` stays `429` with AppLovin's `Retry-After`; any other error status becomes `502`. Network failures use `502`, not `503`. There are no automatic retries, including for writes.

Responses are buffered before scope and credential checks. A truncated response is never returned as a complete successful report. Client disconnections cancel upstream requests. Redirects are not followed; `Location`, `Set-Cookie` and upstream authentication headers are not exposed. Both AppLovin keys are checked against response bodies and forwarded header values. Responses use `Cache-Control: no-store`.

## Deploy

```sh
docker build -t applovin-reporting-proxy .
docker run --rm -p 127.0.0.1:3000:3000 \
  -e APPLOVIN_REPORT_KEY -e APPLOVIN_MANAGEMENT_KEY \
  -v "$PWD/access-keys.json:/app/access-keys.json:ro" \
  applovin-reporting-proxy
```

The container runs as the non-root `node` user. Ensure it can read the mounted configuration. The image contains only runtime source and package metadata; private configs and `.env` files are excluded.

Put the service behind HTTPS. Keep both AppLovin keys in your secret manager and the access file private. Disable query-string and credential-header logging at ingress: reporting clients may authenticate in the query. The application logs only fixed startup/reload messages, without URLs, request bodies, upstream errors or credentials. Choose response limits and request concurrency appropriate to the report sizes and available memory; use native pagination for large reports.

## Verification and handover

```sh
npm test
```

The offline suite covers the six required endpoints, both authentication methods, exact app-pair isolation, portfolio injection, native JSON/CSV filtering, full unknown-field update payloads and bid-floor readback, revocation, separate quotas, error distinction, credential echoes, path/query ambiguity and actual HTTP transport failures. It makes no account changes or external API calls. An optional Node.js 22/24 CI template is in `docs/github-actions-test.yml`.

To run the opt-in live acceptance checks, inject both server credentials securely and choose two packages with data under that account on the same platform:

```sh
TEST_PACKAGE_NAME=com.example.game \
TEST_DENIED_PACKAGE_NAME=com.example.othergame \
TEST_PLATFORM=android \
TEST_DATE=2026-12-09 \
npm run test:live
```

`TEST_DATE` defaults to yesterday UTC; choose a completed day if needed. The script starts a temporary proxy with a private temporary configuration, compares JSON/CSV reports with direct AppLovin responses, checks both auth methods and multi-app reporting, reads scoped mediation lists/single units/experiments, and verifies a user-level report URL. It logs check results only, cleans up the process and temporary file, and **never updates production floors**. Reports can change between reads, so investigate any live parity failure before treating it as a proxy defect.

The offline suite performs a full POST and subsequent GET against a controlled upstream. Before production handover, also verify a deliberately approved floor change against a designated live ad unit, using its complete network configuration and a planned restoration. That live write is not part of `test:live`.

Give Metica your base URL, the independently generated proxy key through a secure channel, the exact app pairs in scope and your per-key quotas. Confirm the reporting auth methods return identical results, portfolio queries include all scoped apps, out-of-scope requests are denied, mediation responses keep their native schemas, the approved floor write reads back correctly, invalid keys return `401`, no account credentials are exposed, and health returns `200`.

AppLovin references: [Revenue Reporting API](https://support.applovin.com/en/max/reporting-apis/revenue-reporting-api), [User-Level Ad Revenue API](https://support.applovin.com/en/max/reporting-apis/user-level-ad-revenue-api), [Ad Unit Management API](https://support.applovin.com/en/max/advanced-features/ad-unit-management-api).

## License

MIT. This is an independent project, not an official AppLovin product.
