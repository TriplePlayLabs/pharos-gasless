# Hosting the gasless demo on Cloud Run

This guide puts `pnpm demo` online at `pharos-gasless.tripleplaylabs.com`. The hosted demo runs on **QuotaGuardSponsorV2**, never on the submitted v1 contract, and the server never holds the owner key.

## Before it can go public: fund the v2 vault (owner decision)

The node sponsors a `0x53` only while the payer's vault holds at least the water level W = 1,000 × 20,000,000 × P. At P = 1 gwei that is **20 PHRS**. The v2 vault (`0x71E064915E924a8220D73afB65C813acd46633aF`) is empty, and the owner key holds about 0.83 PHRS. Until the owner locks 20 PHRS plus the headroom, the page loads but says the vault is low, and nothing is sent.

Once the PHRS is there:

```sh
pnpm gasless v2-vault --fund 20.05 --yes   # owner locks 20.05 PHRS
pnpm gasless v2-vault --pool-cap 0.05      # refused on chain if above the headroom
pnpm gasless fund --to QUOTA_MANAGER,DEMO_FUNDER --amount 0.003 --yes
```

`setPoolCap` refuses a cap above what the vault holds over the water level, so honest quota holders can never push the vault below W.

## What the server holds, and what a leak would cost

| Secret                      | What it can do                                                                                                                                                          | Worst case if it leaks                                                                                                                                                                                              |
| --------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `QUOTA_MANAGER_PRIVATE_KEY` | `activate(address)`: the fixed demo quota (1 transaction, 0.00025 PHRS) for an account that never had one, drawn from its own sub-cap. `expireAccount` for unused ones. | It fills the manager's sub-cap (0.0025 PHRS, ten wallets) with its own accounts, and can expire demo wallets that have not sent yet. It cannot touch any other quota, the policy or the vault. Its own gas balance. |
| `ISSUER_PRIVATE_KEY`        | Signs vouchers.                                                                                                                                                         | It can let accounts that already hold a quota spend it on allowlisted calls. It cannot give anyone a quota or raise a budget.                                                                                       |
| `DEMO_FUNDER_PRIVATE_KEY`   | Sends 1 wei to new wallets so they exist in state.                                                                                                                      | Its own balance. Keep it at a few thousandths of a PHRS.                                                                                                                                                            |

The owner key (`SPONSOR_OWNER_PRIVATE_KEY`) and the main funder key (`FUNDER_PRIVATE_KEY`) must not be set on the service: a public server refuses to start when either is present. The owner key stays on the owner's machine. Rotate the manager with `setQuotaManager` (a zero address removes the role) and the issuer with `setVoucherIssuer`.

## Environment variables

Keys come from Secret Manager; the rest are plain variables.

| Variable                                    | Default       | Meaning                                                                                                                             |
| ------------------------------------------- | ------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `DEMO_FUNDER_PRIVATE_KEY`                   | required      | Secret. Activates new wallets with 1 wei.                                                                                           |
| `QUOTA_MANAGER_PRIVATE_KEY`                 | required (v2) | Secret. Gives new wallets their quota.                                                                                              |
| `ISSUER_PRIVATE_KEY`                        | required      | Secret. Signs vouchers.                                                                                                             |
| `PORT`                                      | 8788          | Cloud Run sets it (8080).                                                                                                           |
| `DEMO_HOST`                                 | 127.0.0.1     | The image sets `0.0.0.0`.                                                                                                           |
| `DEMO_ALLOWED_HOSTS`                        | none          | Comma-separated host names the server answers, e.g. `pharos-gasless.tripleplaylabs.com,<service>.run.app`. Any other Host gets 421. |
| `DEMO_POLICY`                               | v2            | `v1` needs the owner key and runs only on localhost.                                                                                |
| `DEMO_TRUSTED_PROXY_HOPS`                   | 0 (image: 1)  | See "Client addresses" below.                                                                                                       |
| `DEMO_DISABLED`                             | false         | Kill switch: `true` refuses every new request, and the page says the demo is paused.                                                |
| `DEMO_MIN_HEADROOM_PHRS`                    | 0.02          | Vault floor: below this headroom above W the server refuses new requests, and the page says the vault is low.                       |
| `DEMO_ACTIVATIONS_PER_MINUTE` / `_PER_HOUR` | 3 / 20        | New wallets in all.                                                                                                                 |
| `DEMO_ACTIVATIONS_PER_CLIENT_PER_HOUR`      | 3             | New wallets per client.                                                                                                             |
| `DEMO_VOUCHERS_PER_ADDRESS_PER_HOUR`        | 3             | Vouchers per wallet.                                                                                                                |
| `DEMO_VOUCHERS_PER_HOUR`                    | 30            | Vouchers in all.                                                                                                                    |
| `DEMO_DAILY_BUDGET_PHRS`                    | 0.005         | Most sponsored fees reserved per UTC day (gas limit × max fee per voucher). Unused vouchers give theirs back.                       |
| `DEMO_REQUESTS_PER_CLIENT_PER_MINUTE`       | 30            | Every API request, checked before the body is read or the chain is touched.                                                         |
| `DEMO_REQUESTS_PER_MINUTE`                  | 300           | Every API request, in all.                                                                                                          |
| `DEMO_ACTIVATION_TTL_SECONDS`               | 900           | A wallet that has not sent by then gets its quota expired, so abandoned wallets do not fill the pool.                               |

## Deploy

```sh
PROJECT=<gcp-project>; REGION=europe-west1; SERVICE=pharos-gasless-demo
REPO=$REGION-docker.pkg.dev/$PROJECT/demo/$SERVICE
# A runtime identity that can read only these three secrets, nothing else in the project.
RUNTIME_SA=gasless-demo@$PROJECT.iam.gserviceaccount.com

# Secrets: read from the local .env without printing them.
for name in DEMO_FUNDER QUOTA_MANAGER ISSUER; do
  grep "^${name}_PRIVATE_KEY=" .env | cut -d= -f2- | tr -d '\n' |
    gcloud secrets create "gasless-${name,,}-key" --data-file=- --project "$PROJECT"
  gcloud secrets add-iam-policy-binding "gasless-${name,,}-key" --project "$PROJECT" \
    --member "serviceAccount:$RUNTIME_SA" --role roles/secretmanager.secretAccessor
done

gcloud builds submit --tag "$REPO" --project "$PROJECT"
gcloud run deploy "$SERVICE" --image "$REPO" --region "$REGION" --project "$PROJECT" \
  --allow-unauthenticated --port 8080 --service-account "$RUNTIME_SA" \
  --min-instances 1 --max-instances 1 --no-cpu-throttling --concurrency 40 --memory 512Mi \
  --set-secrets DEMO_FUNDER_PRIVATE_KEY=gasless-demo_funder-key:latest,QUOTA_MANAGER_PRIVATE_KEY=gasless-quota_manager-key:latest,ISSUER_PRIVATE_KEY=gasless-issuer-key:latest \
  --set-env-vars DEMO_ALLOWED_HOSTS=pharos-gasless.tripleplaylabs.com,DEMO_TRUSTED_PROXY_HOPS=1
gcloud beta run domain-mappings create --service "$SERVICE" --domain pharos-gasless.tripleplaylabs.com \
  --region "$REGION" --project "$PROJECT"
```

Create the runtime account first (`gcloud iam service-accounts create gasless-demo --project "$PROJECT"`); it needs no project role beyond reading those three secrets. Add the service's own host to `DEMO_ALLOWED_HOSTS` if you want it to answer there too. New services get a URL of the form `https://<service>-<projectnumber>.<region>.run.app` (for example `pharos-gasless-demo-123456789012.europe-west1.run.app`); older services may still have the `https://<service>-<hash>-<region-code>.a.run.app` form. Use the host exactly as `gcloud run services describe $SERVICE --region $REGION --format 'value(status.url)'` prints it.

- **One instance (`--max-instances 1`).** Rate limits, the daily budget and the write queue live in memory, and two instances would also collide on the manager's and funder's nonces.
- **`--min-instances 1` and `--no-cpu-throttling`.** The sweep that expires abandoned wallets and releases unused vouchers runs on a timer, outside requests; with CPU throttled between requests it would stall. At boot and every 10 minutes, the server also looks up the quotas its manager gave in the last 10,000 blocks and expires the unused ones it does not track.
- **Dedicated runtime account (`--service-account`).** The default compute account can usually do far more in the project; the demo needs only its three secrets.
- **Health check:** `GET /healthz` answers `{"ok":true}` for any Host, without touching the chain.
- **Kill switch:** `gcloud run services update $SERVICE --region $REGION --update-env-vars DEMO_DISABLED=true`.

## Client addresses (rate limits)

A client can put anything in `X-Forwarded-For`; each proxy in front of the server appends one entry. Only the entry the last trusted proxy added is trusted, so `DEMO_TRUSTED_PROXY_HOPS` must match the setup:

- **1**: Cloud Run reached through its `run.app` URL or a Cloud Run domain mapping. Google's front end appends the client's address as the last entry.
- **2**: behind an external Application Load Balancer with a serverless NEG. The balancer appends the client's address and then its own.
- **0**: local runs; the socket address is used.

A wrong value lets a client choose its own rate-limit key, so check it once after deploying: send a request with `X-Forwarded-For: 203.0.113.1` and confirm the limits still apply to your real address. IPv6 clients are keyed on their /64, because one subscriber usually holds a whole /64.

## What the server does and does not protect

- The page talks only to its own origin. There is no CORS header on any route, and a `POST` must be `application/json`, so a cross-site form cannot post to it.
- Bodies are capped at 16 KB. The server proxies no RPC method a client chooses: it reads the chain itself and broadcasts only the transaction it prepared.
- The target, function, expiry, gas limit and fee are fixed on the server. Before it relays, it checks that the signed `0x53` is exactly that call with its voucher. That check keeps the demo's budget honest; it is **not** the security boundary. The contract is: it pays only for allowlisted calls with a valid voucher bound to the exact calldata, gas limit and fee, within the quota holder's budget, and its pool cap stays within the vault's headroom.
- The server activates only wallets that prove they hold their key (a signed message, at most 5 minutes old), never an address in `deployments/atlantic.json` or a role key it knows, and never an account that already has or had a quota. On v2 the contract enforces the last point too.
- The activation proof is a Sign-In-with-Ethereum-style message naming the site (one of `DEMO_ALLOWED_HOSTS`), the chain, both keys and the time. In session mode both the main wallet and the session key sign it. Requests for one key run one at a time, so parallel requests cannot reserve twice.
- **Known gap, needs a redeploy:** the deployed `SessionForwarder` still inherits OpenZeppelin's `renounceOwnership`. If the owner renounced it, nobody could change which calls a grant may reach; existing grants and revocation keep working, and no funds are at stake (the forwarder holds none). The fix (an override that reverts, as in QuotaGuardSponsorV2) means redeploying the forwarder, the SessionCounter and the v2 sponsor, which is best done together with funding the v2 vault. Until then: never call it.
- No key is ever sent to the browser or written to a log; errors shown to users carry no internals, and the RPC URL is redacted from every logged error.
