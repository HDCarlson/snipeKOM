# snipeKOM: technical guide

For developers: how snipeKOM works under the hood, how to run it locally, and how to deploy it. For an overview, see the [README](../README.md).

Link Strava, pick a spot on the map and a radius, and snipeKOM ranks the running segments on your routes from **easiest to hardest KOM/QOM**. It predicts your time from your PBs and adjusts for each segment's real elevation profile.

![logo](../logo.png)

## How it works

1. **PBs:** scans your fastest and most recent runs for Strava `best_efforts` (400m to 10K; longer segments are extrapolated). Glitches that beat a world record are dropped. Suspiciously fast efforts are flagged and you can include them yourself. You can override any time and switch between all-time and the last 3/6/12 months.
2. **Performance curve:** log-log interpolation between your PBs, with Riegel extrapolation (exponent fitted to you, clamped 1.02–1.15) outside them. "Soft" PBs are lifted by faster longer ones.
3. **Elevation:** each segment's altitude stream is turned into a flat-equivalent distance with a GAP-style cost curve, `f(g) = 1 + 0.0298g + 0.0018g²`. Average grade is the fallback.
4. **Ranking:** `predicted ÷ KOM (or QOM)`. Below 100% means gettable. A segment with no QOM/KOM yet ranks first.
5. **Discovery:** since Sep 2026, Strava limits area search (`/segments/explore`) to Extended Access apps. snipeKOM finds segments on **your own runs that pass through the circle** (plus your starred segments). It crawls a few runs per request and pauses at Strava's rate limits.
6. **Shared pool:** segment facts are public on Strava, so they're cached once for everyone (`SEG#<id>/META`) and indexed by area (`GEO#<geohash5>/SEG#<id>`). A segment found on one runner's runs then shows up, labelled "Not run yet", for any other runner searching nearby, and costs them no Strava calls. Shared items hold no athlete ID, PR or star, expire after 7 days like all Strava data, and private segments are never shared. Each runner's PR and star stay under `USER#<id>`. The "Share segments I find" setting (on by default) stops a runner's finds from going into the area index. A permanent index, `AREA#<geohash5>/SEG#<id>`, remembers that a segment exists. It holds only the segment ID and its start and end rounded to about 100 m, and has no TTL. After the 7-day details expire, the next search of that area re-fetches the segment (2 calls, after the searcher's own runs), and it goes back into the pool. Segments that Strava returns as gone or private are removed from the index.
7. **Auto-disconnect:** Strava counts every connected athlete against the app's athlete limit (10 after the self-upgrade) until they disconnect. So snipeKOM disconnects you (revokes the Strava authorization and deletes everything under `USER#<id>`) when you log out, after 15 minutes without activity (`IDLE_MINUTES`), or about a minute after you close the tab (`CLOSE_GRACE_SECONDS`; a reload or the Strava login redirect comes back in time). A Lambda schedule runs the sweep every minute; the page sends a heartbeat while you're using it or a search is running. Anonymous shared segment items stay. To avoid a PB rescan every visit, **the browser keeps your PB efforts and settings** (localStorage, keyed by athlete) and restores them on login via `POST /api/pbs/import` with no Strava calls. Once that copy is 7 days old, the PB card offers **Refresh from Strava**. Before that, rescanning is locked; type a new PB instead.
8. **Offline mode:** when snipeKOM is out of Strava calls (or Strava is down), the pause bar offers **Enter my PBs & show saved segments**. You type PBs by hand, and the search ranks only segments already cached for the area (pool + your own cached ones) with zero Strava calls. **Search my runs too** goes back to the normal crawl.

Strava API Policy rules it follows:
- Your personal data (PBs, PRs, runs, stars) is shown only to you. Public segment facts are shared between snipeKOM users (see Shared pool).
- KOM/QOM **times** are shown; record holders' identities never are.
- Strava data is cached for at most 7 days.
- No scraping, and no AI/ML on Strava data.

## Project layout

| Path | What |
|---|---|
| `api/src/` | Lambda API: `router.mjs` (routes), `discover.mjs` (crawler), `predict.mjs`, `elevation.mjs`, `pbs.mjs`, `strava.mjs`, `auth.mjs`, `db.mjs` |
| `api/test/` | `node:test` suite with a fake Strava, so tests never call the real API |
| `web/` | Static frontend: vanilla JS modules plus Leaflet/OpenStreetMap |
| `dev-server.mjs` | Local server: serves `web/` and runs the API in-process |
| `scripts/fake-strava-server.mjs` | Local fake Strava (OAuth + API) for trying the UI with made-up data |
| `spike/spike.mjs` | One-off feasibility check against the real Strava API |
| `template.yaml` | AWS SAM: S3 + CloudFront + Lambda Function URL + DynamoDB |

## Run locally

Requires Node 22+. There are no npm dependencies to install.

```sh
cp .env.example .env      # fill in STRAVA_CLIENT_ID / STRAVA_CLIENT_SECRET
npm test                  # unit + API tests (fake Strava, no network)
npm run dev               # http://localhost:3000 (uses your real Strava account)
```

The Strava app's **Authorization Callback Domain** must be `localhost` for local login. Local data is stored in `.data/db.json`, which is gitignored.

**Try it with no Strava calls at all:**

```sh
node scripts/fake-strava-server.mjs
STRAVA_API_BASE=http://localhost:4010/api/v3 STRAVA_OAUTH_BASE=http://localhost:4010 PORT=3100 npm run dev
# open http://localhost:3100/api/auth/login?next=%2F%3Flat%3D33.7756%26lng%3D-84.3963%26r%3D1500
```

## Deploy to AWS (about $0–1/month)

Prerequisites:
- AWS CLI, configured.
- [AWS SAM CLI](https://docs.aws.amazon.com/serverless-application-model/latest/developerguide/install-sam-cli.html).
- A Strava subscription (Strava requires one for API access on the Standard tier).

1. **Secrets in SSM Parameter Store.** Standard parameters are free.
   ```sh
   aws ssm put-parameter --name /snipekom/strava-client-id     --type String       --value <client id>
   aws ssm put-parameter --name /snipekom/strava-client-secret --type SecureString --value <client secret>
   aws ssm put-parameter --name /snipekom/session-secret       --type SecureString --value "$(node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))")"
   aws ssm put-parameter --name /snipekom/origin-verify        --type String       --value "$(node -e "console.log(require('crypto').randomBytes(24).toString('base64url'))")"
   ```
2. **Infrastructure:**
   ```sh
   sam build && sam deploy --guided --stack-name snipekom   # accept the defaults; leave DomainName blank for now
   ```
   Without the SAM CLI, plain CloudFormation works too (this is how the live stack was deployed). In Git Bash, set `MSYS_NO_PATHCONV=1` first:
   ```sh
   aws s3api create-bucket --bucket snipekom-artifacts-<account-id>          # once
   aws cloudformation package --template-file template.yaml --s3-bucket snipekom-artifacts-<account-id> --output-template-file packaged.yaml
   aws cloudformation deploy --template-file packaged.yaml --stack-name snipekom --capabilities CAPABILITY_IAM CAPABILITY_AUTO_EXPAND
   ```
3. **Frontend:** `bash scripts/deploy-web.sh snipekom`
4. **Strava:** set the app's Authorization Callback Domain to the `CloudFrontDomain` stack output (for example `d123abc.cloudfront.net`).
5. Optional: raise your Strava app to **10 athletes** (a free self-upgrade in the Strava API settings) to share with friends and double the rate limits.

**Custom domain:** the live site is on **https://snipekom.com**, registered in Route 53, with www redirecting to it. To set it up again: request an ACM certificate **in us-east-1** for `snipekom.com` and `www.snipekom.com` (DNS validation), then deploy with `--parameter-overrides DomainName=snipekom.com CertificateArn=<arn> HostedZoneId=<zone id>`. The stack creates the DNS alias records. Set Strava's callback domain to `snipekom.com`.

How it's wired:
- CloudFront serves `web/` from a private S3 bucket and routes `/api/*` to the Lambda Function URL.
- It adds a secret `x-origin-verify` header, which the Lambda requires, so the raw Function URL is useless on its own.
- Strava tokens are AES-256-GCM encrypted in DynamoDB with a key derived from `session-secret`.
- Every Strava-derived item has a DynamoDB TTL.

**Troubleshooting:** if the API returns 403 `AccessDeniedException` straight from Lambda (not the app's JSON), your account may need `lambda:InvokeFunction` granted for Function URL calls, in addition to the `lambda:InvokeFunctionUrl` that SAM adds. Add a resource-based policy permission for principal `*` on the function.

## Known limits

- Only segments on runs you've done (or starred), or that another snipeKOM runner found in the last 7 days, are found. That's a Strava restriction for small apps.
- Default Strava limits are 100 read requests per 15 minutes and 1,000 per day. A first search on a new area can pause for a few minutes. Repeat searches are almost free thanks to the 7-day cache.
- Predictions for segments under 400 m are marked "rough estimate".
- The `xoms` field is undocumented by Strava, so if Strava changes it, KOM/QOM times could disappear.
- Strava's API base URL moves to `https://api-v3.strava.com` (required by Jun 1, 2027). Set `STRAVA_API_BASE` when that happens.
- The "Connect with Strava" button is styled text. Swap in Strava's official button asset before going public.

## Technical spec

### Architecture

```
Browser ──HTTPS──▶ CloudFront (snipekom.com, www → apex 301 via CloudFront Function)
                      ├── /*      ──▶ S3 bucket (private, OAC): web/
                      └── /api/*  ──▶ Lambda Function URL (+ secret x-origin-verify header)
                                         ├── DynamoDB table (on-demand, TTL)
                                         ├── SSM Parameter Store (secrets)
                                         └── Strava API v3 (OAuth + REST)
EventBridge rate(1 minute) ──▶ same Lambda: auto-disconnect sweep
```

| Part | Choice |
|---|---|
| Frontend | Vanilla JS ES modules, no build step; Leaflet 1.9.4 + OpenStreetMap tiles; mobile-first, desktop layout from 960 px |
| API | One Lambda, Node.js 22, arm64, 256 MB, 25 s timeout, Function URL (AuthType NONE, guarded by `x-origin-verify`) |
| Data | One DynamoDB table, `pk` / `sk`, on-demand, TTL attribute `ttl` |
| Secrets | SSM `/snipekom/{strava-client-id, strava-client-secret, session-secret, origin-verify}` |
| DNS / TLS | Route 53 alias records, ACM certificate in us-east-1, CloudFront PriceClass_100 |
| Deploy | `template.yaml` (SAM transform) via `aws cloudformation package/deploy`, then `scripts/deploy-web.sh` |

### Request flow

Every Strava-heavy job runs in **steps**. The browser calls a step endpoint repeatedly. Each step spends at most `STEP_BUDGET` (12) Strava calls, saves its progress in DynamoDB and returns partial results. At a rate limit the step returns `pausedUntil` and the browser shows a countdown, or offers offline mode.

1. **Login:** `GET /api/auth/login` sets a state cookie (random nonce + safe `next` path) and redirects to Strava OAuth with scope `read,activity:read_all,profile:read_all`. The callback exchanges the code, stores encrypted tokens, creates a session and marks the athlete active.
2. **PB scan:** lists runs (200 per page), picks up to 30 candidates (the 3 fastest runs at each standard distance from 400 m to 10K, plus the 10 most recent), and reads `best_efforts` from each run's detail.
3. **Search:**
   1. adds pool segments for the circle (fresh ones are free; segments known only from the permanent index are queued for last);
   2. adds starred segments;
   3. opens runs that pass through the circle, newest first, collecting `segment_efforts`;
   4. loads each new segment (`/segments/{id}` + elevation stream: 2 calls, or 0 if cached);
   5. stops at 40 own segments, when runs run out, or when the last 10 runs added fewer than 3 new segments;
   6. then re-fetches the queued pool segments.
4. **Ranking:** computed server-side on each response from the PB curve and settings, so re-ranking after a PB edit costs no Strava calls.

### Prediction model

- **PB curve:** log-log interpolation between used PBs. Outside them it uses Riegel `T2 = T1 · (D2/D1)^k`, with `k` fitted to your PBs and clamped to 1.02–1.15 (default 1.06). A soft PB is lifted only by a faster longer PB within 4×.
- **Glitch handling:**
  - Efforts faster than 98% of the world record are dropped.
  - A Strava PB more than 20% faster than the median of what your other PBs imply (distances within a ratio of 0.15) is flagged and left out by default. You can tick it back in.
- **Elevation:** altitude stream with 3-point smoothing, chunks of at least 20 m, grade cost `f(g) = 1 + 0.0298g + 0.0018g²` (g in %, clamped ±30%). The flat-equivalent distance is `Σ dᵢ · f(gᵢ)`. With no stream, the average grade is used.
- **Score:** `ratio = predicted(flat-equivalent distance) ÷ KOM/QOM time`. Segments with no record yet rank first. Confidence is low for segments under 400 m or extrapolated far from your PBs.
- **Record times** come from the undocumented `xoms` field (`"1:17"`, `"17s"`, `"1:02:03"`). Holder identities are never stored.

### Data model (DynamoDB)

| Key (`pk` / `sk`) | Holds | Lifetime |
|---|---|---|
| `USER#<id>` / `PROFILE` | encrypted tokens, slim athlete, settings (target, units, PB window, overrides, use, sharePool) | 90 days, or until disconnect |
| `USER#<id>` / `PBS` | scanned best efforts + scan progress | 7 days |
| `USER#<id>` / `RUNLIST`, `RUNPAGE#…` | slim run list (id, date, distance, speed, decimated polyline) | 7 days |
| `USER#<id>` / `RUN#<activity>` | best efforts + segment refs (with your best time) of one run | 7 days |
| `USER#<id>` / `SEG#<segment>` | your PR, starred flag (private segments: full facts, only here) | 7 days |
| `USER#<id>` / `SEARCH#<id>` | crawl state of one search | 1 day |
| `SESSION#<sha256(token)>` / `S` | athlete id | 30 days |
| `ACTIVE` / `USER#<id>` | lastSeen, closingAt (for auto-disconnect) | until disconnect |
| `APP` / `LIMITS` | last seen Strava rate-limit headers | overwritten |
| `SEG#<segment>` / `META` | public facts: name, polyline, start/end, distance, grade, elevation factor, KOM/QOM times, `fetchedAt` | 7 days |
| `GEO#<geohash5>` / `SEG#<segment>` | area pool entry: id, name, start/end, distance, grade | 7 days |
| `AREA#<geohash5>` / `SEG#<segment>` | permanent index: id + start/end rounded to ~100 m | none |
| `USERCOUNT` / `U#<hmac(athleteId)>` | lifetime unique-user tally: initials only (see `scripts/users.sh`) | none |
| `USER#<id>` / `RECAP`, `RECAPACTS#nnn`, `RECAPEFF#<year>` | hosted year recap: activity pages, PR efforts | 7 days |
| `PLACE#<cell>` / `P` | recap place names for ~5 km cells (OpenStreetMap), no athlete link | 180 days |

Shared items (`SEG#`, `GEO#`, `AREA#`) never contain an athlete ID, PR, star or holder identity. Disconnecting deletes everything under `USER#<id>` and the `ACTIVE` entry. Shared items stay, and so does the `USERCOUNT` entry (initials only, disclosed on `/privacy.html`). Run `scripts/users.sh` to see the count and initials.

### API reference

All routes are under `/api`. Non-GET routes require the header `x-requested-with: snipekom` (CSRF). Routes that need a user return `401 not_logged_in` without a session.

| Route | Does |
|---|---|
| `GET /auth/login?next=` | start Strava OAuth |
| `GET /auth/callback` | finish OAuth, set session cookie |
| `POST /auth/logout` | disconnect Strava, delete your data, clear session |
| `POST /auth/closing` | tab closing: disconnect unless you're back within the grace period |
| `POST /ping` | heartbeat (keeps you connected) |
| `GET /me` / `DELETE /me` | session + settings / same as logout |
| `PUT /settings` | partial update: `target`, `units`, `pbWindow`, `overrides`, `use`, `sharePool` |
| `GET /pbs` / `POST /pbs/step` | PB table / one PB scan step (`restart` optional) |
| `POST /pbs/import` | restore browser-kept PBs `{efforts, savedAt}` (ignored if this connection already scanned); returns `refreshDue` after 7 days |
| `POST /search/step` | one search step: `lat`, `lng`, `radius` (100–5000 m), `searchId`, `cacheOnly` |

Search results carry: `id`, `name`, `distance`, `avgGrade`, `elevGain`, `factor`, `flatDistance`, `elevationSource`, `poly`, `start`, `city`, `starred`, `targetType`, `target`, `open`, `predicted`, `confidence`, `ratio`, `gap`, `pr`, `held`, `checkedAt`, `src` (`run`, `star` or `pool`).

Errors are `{error, message?}`:
- `400 bad_*`: invalid input.
- `401 strava_auth`: reconnect Strava.
- `403 csrf` / `forbidden`: missing CSRF header or origin header.
- `429 rate_limited` + `pausedUntil`: out of Strava calls.
- `503 strava_unavailable` + `pausedUntil`: Strava is down.
- `500 server_error`: anything else.

### Strava constraints

| Constraint | How snipeKOM handles it |
|---|---|
| `/segments/explore` needs Extended Access (since Sep 1 2026) | discovery from your runs, stars and the shared pool |
| Read limits: 100 / 15 min and 1,000 / day (2× after the 10-athlete upgrade); windows reset at :00/:15/:30/:45 and midnight UTC | stepwise crawl, 3-call reserve, `pausedUntil` countdown, offline mode |
| Athlete limit (1, or 10 after the self-upgrade) counts connected athletes | auto-disconnect on logout, 15 min idle, or tab close |
| §6.2: cache Strava data ≤ 7 days | TTL on every Strava-derived item (the permanent `AREA#` index holds only ids and rounded points) |
| §2.3: show data only to that athlete | personal data per user; only public segment facts are shared (grey area) |
| §5.3 no AI/ML, §5.5 no scraping | plain formulas, official API only |

### Security

- Tokens are encrypted with AES-256-GCM using a key derived from `session-secret`.
- Sessions are random tokens stored as SHA-256 hashes, in HttpOnly, Secure, SameSite=Lax cookies.
- The OAuth state cookie guards against login CSRF, and `next` must be a same-site path.
- The Lambda rejects requests without the secret `x-origin-verify` header that CloudFront adds.
- Logs never contain tokens or athlete IDs. Strava error bodies are cut to 200 characters.

### Configuration

| Variable | Default | Meaning |
|---|---|---|
| `TABLE_NAME` | (local: memory/JSON file) | DynamoDB table |
| `SSM_PREFIX` | none | read secrets from SSM instead of env |
| `ORIGIN_VERIFY` | none | required CloudFront header value |
| `STEP_BUDGET` | 12 | max Strava calls per step |
| `IDLE_MINUTES` | 15 | auto-disconnect after this idle time |
| `CLOSE_GRACE_SECONDS` | 60 | wait after tab close before disconnecting |
| `STRAVA_API_BASE` / `STRAVA_OAUTH_BASE` / `STRAVA_REVOKE_PATH` | Strava defaults | point at a fake Strava or a new API host |
| `PUBLIC_URL`, `SECURE_COOKIES` | none / true | local dev overrides |

### Cost

At personal scale this sits in the AWS free tier. Without a free tier:
- the every-minute sweep (about 43,000 Lambda runs a month) costs about $0.05/month;
- each search costs fractions of a cent;
- Route 53 costs $0.50/month per hosted zone, plus the yearly domain fee.
