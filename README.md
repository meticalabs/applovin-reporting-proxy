# AppLovin Reporting Proxy

A small, dependency-free proxy for the [AppLovin MAX Revenue Reporting API](https://support.applovin.com/en/max/reporting-apis/revenue-reporting-api). Each proxy access key can query only its configured package names. The real AppLovin reporting key stays on the server.

One endpoint: `GET /maxReport`. No database, UI, caching, or background jobs.

## Run

Requires Node.js 22 or newer. No `npm install` is needed.

```sh
cp access-keys.example.json access-keys.json
# Edit access-keys.json: replace example keys and package names.
# Generate each proxy key with: openssl rand -hex 32
export APPLOVIN_API_KEY='your-real-applovin-report-key'
npm start
```

The private JSON file maps proxy keys to arrays of allowed package names:

```json
{
  "replace-with-a-random-proxy-key": ["com.example.game", "com.example.othergame"],
  "replace-with-another-random-proxy-key": ["com.example.thirdgame"]
}
```

Configuration is loaded at startup. Restart after changing it. Invalid or empty mappings fail startup. Package names are case-sensitive literal identifiers containing letters, digits, dots, underscores, or hyphens, beginning with a letter or digit. Wildcards and lists inside a single string are not supported.

| Environment variable | Purpose | Default |
| --- | --- | --- |
| `APPLOVIN_API_KEY` | Real AppLovin report key | Required |
| `ACCESS_KEYS_FILE` | Path to private JSON mapping | `./access-keys.json` |
| `PORT` | Listening port | `3000` |

## Request

Supply a **proxy** key as `api_key`, not the real AppLovin key. Every request must specify **exactly one** allowed `filter_package_name`.

```sh
curl --get 'http://localhost:3000/maxReport' \
  --data-urlencode 'api_key=replace-with-a-random-proxy-key' \
  --data-urlencode 'filter_package_name=com.example.game' \
  --data-urlencode 'start=2026-12-01' \
  --data-urlencode 'end=2026-12-02' \
  --data-urlencode 'columns=day,package_name,estimated_revenue' \
  --data-urlencode 'format=json'
```

Use dates within AppLovin's current reporting window. Use `format=csv` for CSV. Query parameters such as `columns`, `start`, `end`, `limit`, `offset`, other filters, and sorts pass through; only `api_key` is replaced. Query encoding is normalized, while parameter values and order are retained. Parameter names must be lowercase ASCII identifiers; duplicate parameters are rejected.

The proxy forwards only to `https://r.applovin.com/maxReport`. It streams the upstream body unchanged and preserves status, content type, and `Retry-After`, including upstream errors. Client headers, cookies, and request bodies are not forwarded. Redirects are not followed, and `Location` and `Set-Cookie` are not returned. Responses are marked `Cache-Control: no-store`.

Local errors return JSON:

| Status | Meaning |
| --- | --- |
| `400` | Missing/invalid package filter or duplicate/ambiguous parameter |
| `401` | Missing or unknown proxy key |
| `403` | Package not allowed for this key |
| `404` | Unknown path |
| `405` | Method other than GET |
| `502` | Upstream connection failure |
| `504` | Upstream timeout before the response starts |

A 30-second timeout covers both fetching and streaming. If a timeout or transport failure happens after the response starts, the connection is terminated: clients must discard the partial report. Client disconnects cancel the upstream request. There are no retries.

## Docker

```sh
docker build -t applovin-reporting-proxy .
docker run --rm -p 127.0.0.1:3000:3000 \
  -e APPLOVIN_API_KEY \
  -v "$PWD/access-keys.json:/app/access-keys.json:ro" \
  applovin-reporting-proxy
```

The container runs as the non-root `node` user. Ensure the mounted config is readable by it. The image includes only the server and package metadata, never the private mapping.

## Operating notes

- Put the service behind HTTPS before exposing it remotely. The Node process listens on all interfaces.
- Treat proxy keys as credentials. Do not log query strings in any ingress/access logger. The service itself logs only startup/listen messages, never request URLs or keys.
- Keep the real report key in your deployment's secret environment, and keep the JSON mapping private. Real config and `.env` files are git-ignored.
- Authorization relies on AppLovin honoring its documented `filter_package_name` filter. The proxy does not parse or post-filter reports. Before production use, verify an allowed package returns only that package with your real AppLovin account.
- This project covers MAX revenue reporting, not advertiser reporting or user-level revenue APIs. It does not provide rate limiting, key management, or deployment infrastructure.

## Tests

```sh
npm test
```

Tests exercise the HTTP server with a controlled upstream, covering key/package isolation, malformed and duplicate parameters, CSV/JSON forwarding, upstream failures before and after the first response byte, redirects, full-response timeouts, large streams under backpressure, client cancellation, and empty responses. An optional GitHub Actions workflow for Node.js 22 and 24 is provided in `docs/github-actions-test.yml`; move it to `.github/workflows/test.yml` using a credential with workflow permission to enable CI.

The suite also uses real local HTTP sockets to check compressed responses, truncated bodies, upstream resets, cancellation before headers, and raw request-target parsing. It does not contact AppLovin or require a reporting key.

### Live smoke test

To verify your real account, set `APPLOVIN_API_KEY` through your usual secret environment, then run:

```sh
TEST_PACKAGE_NAME=com.example.game \
TEST_DENIED_PACKAGE_NAME=com.example.othergame \
npm run test:live
```

Both packages must have data under that reporting key for the test day. `TEST_DATE` defaults to yesterday in UTC; set it to a complete day within the API's reporting window if needed. The test checks direct access to both packages, starts a temporary proxy using the documented CLI and a private temporary mapping, compares JSON and CSV responses byte for byte, checks isolation between two proxy keys, and verifies upstream error forwarding. It stops the proxy and removes the mapping on completion. It prints check results only, without credentials or report bodies, and makes no account changes. Live reporting can change between requests; if byte comparison fails, investigate the direct responses before treating it as a proxy defect.

AppLovin CSV headings can use capitalization such as `Day` and `Package_name`; the proxy preserves them as received. Read the header row instead of assuming JSON field-name casing.

## License

MIT. This is an independent project, not an official AppLovin product.
