# SAPINAXIS 67

Supply planning for small and mid-sized makers and distributors. Load your products, stock, orders and sales history
from spreadsheets, and it works out what to buy, make and move, when, and why.

## Run it

```bash
npm ci
npm run build:web
npm start            # http://localhost:3000
```

Node 22.18 or later. Or in a container:
`docker build -f docker/Dockerfile -t scp . && docker run -p 3000:3000 -v scp-data:/data scp`. Add
`-e SCP_SECRET_KEY=…` before you schedule imports that send a password or key (without it they are stored readable), and
`-e SCP_TRUST_PROXY=1` when the container is behind a proxy of yours. Published from Google AI
Studio it keeps its data in Firestore: see [docs/AI_STUDIO.md](docs/AI_STUDIO.md) first.

| Setting | Default | Meaning |
|---|---|---|
| `PORT` | `3000` | Port to listen on |
| `SCP_DATA_DIR` | `.scp-data` | The folder where accounts and companies are kept, as plain files. Back it up. |
| `SCP_STORE` | `firestore` on Google Cloud Run, else `file` | Where the server keeps its data |
| `SCP_STORE_PASSWORD` | none | The password of the server's own Firebase user, 20 characters or more. Used as fallback encryption key for scheduled import passwords when `SCP_SECRET_KEY` is unset. Keep it with the host's secrets. |
| `SCP_SECRET_KEY` | none | Dedicated secret key (20 characters or more, preferred over `SCP_STORE_PASSWORD`) for sealing scheduled import credentials. |
| `SCP_PUBLIC_URL` | none | The address people use, when a proxy hides it from the server |
| `SCP_TRUST_PROXY` | `1` on Google Cloud Run, else `0` (off) | Trust `X-Forwarded-*` headers from proxies: `0`/`false`, hop count (e.g. `1`), `true`, or Express proxy string (e.g. `loopback`). Set it to `1` behind a reverse proxy of your own: without it everybody shares the proxy's address, and with it one person's failed sign-ins and daily limits. |
| `SCP_STATE_FILE` | `state.json` in that folder | The single file earlier versions kept. It is read once, into the folder, and left as it was. |
| `SCP_SIGNUP` | `open` (container: `invite`) | `open`, `invite` or `closed`; anything else counts as `closed`. The first account can always be made. |
| `SCP_REQUIRE_SIGNIN` | `0` (container: `1`) | `1` refuses everything except sign-in to signed-out visitors |
| `SCP_GUEST_MB` | `100` | What one address may save in a day without an account. `0` keeps nothing for people who aren't signed in. |
| `SCP_GUEST_TTL_DAYS` | `30` | Days before idle guest browser folders are pruned in file mode. |
| `SCP_IMPORT_HOSTS` | none | Hosts scheduled imports may read, separated by commas |
| `SCP_FRAME_ANCESTORS` | none | Sites that may show the app in a frame |
| `SCP_TIMEZONE` | `UTC` | Time zone for scheduled imports of companies that name none |
| `SCP_THREADS` | processors − 1, up to 4, fewer with little memory | Threads that calculate. Default allocates at most one thread per `1024 MB` of available memory (up to 4); each worker gets a `128–4096 MB` old-generation cap. |
| `SCP_CALCULATION_SECONDS` | `120` | A calculation that takes longer is stopped, and the person who asked is told |

Without an account, your company stays in your browser. Signed in, it is saved on the server and can be shared.

## Keep it running

- **Health**: `GET /api/health` answers 503 when nothing can be saved (the data folder can't be written to, its disk
  is full, or the database can't be reached). Point your monitor at it.
- **Log**: one line on standard output for a request that failed on the server or took over five seconds: the time, the
  route, the answer and how long. No names, addresses or data.
- **Backup**: copy `SCP_DATA_DIR` at any time; every file in it is written whole. To restore, stop the server, put the
  copy back and start it.
- **Stop**: `SIGTERM` lets requests under way finish for up to eight seconds. A save is on the disk before it is reported
  as saved.
- **One process**: companies are kept in files that one server owns. Run one copy, not several behind a balancer.
- **Size**: on a 4-vCPU host, a company with 500 products kept in 1,000 places, a year of weekly sales and 4,500 orders is
  planned in under one second (~0.9 s) and forecast in ~24 s for 500 DC series (~48 s for 1,000 series); other people's requests are answered meanwhile.

## Check it

```bash
npm run lint         # types and lint
npm test             # engine and API tests, including hand-worked planning cases in tests/golden
npm run test:e2e     # a planner's journeys in a real browser
npm run test:store   # storage on its own; CI runs it against Google's Firestore emulator
```

CI runs them all, then builds the container and restarts it to check that data survives.

## Where things are

| Path | What |
|---|---|
| `server/engine/` | Forecast, supply plan, promising, capacity, inventory, S&OP, transport and money. Pure functions over one dataset. |
| `server/company/` | A company: rights, approval, saves, merging, imports, supplier links. `commitCompanyDataset` in `records.ts` is the one way to change it. |
| `server/company/actions.ts` | What a signed-in member may post to a company in one request (`/api/companies/:id/commands`): orders, deliveries, invoices, stock, inspections, the S&OP release. Each command has an id of its own, so sending it twice posts it once. |
| `server/accounts.ts` | Accounts, sessions and sign-in |
| `server/api/` | HTTP routes. `calls.ts` lists every calculation; `pool.ts` runs them in threads. |
| `scp/web/` | The React client |
| `scp/examples/`, `server/industryPacks.ts` | Fictional example companies |
| `docs/AUDIT_2026-12-23.md` | The latest audit: scores, findings, proof and what is still weak. Older files in `docs/` are history. |

An earlier Python version of the engine was replaced by this one. It is in git history at commit `fa5de81` (`scp/engine`).
