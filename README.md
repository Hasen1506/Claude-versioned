# SAPINAXIS 67

Supply planning for small and mid-sized makers and distributors. Load your products, stock, orders and sales history
from spreadsheets, and it works out what to buy, make and move, when, and why.

## Run it

```bash
npm ci
npm run build:web
npm start            # http://localhost:3000
```

Node 22.18 or later. Or in a container: `docker build -t scp . && docker run -p 3000:3000 -v scp-data:/data scp`

| Setting | Default | Meaning |
|---|---|---|
| `PORT` | `3000` | Port to listen on |
| `SCP_STATE_FILE` | `.scp-data/state.json` | Where accounts and companies are kept. Back this file up. |
| `SCP_SIGNUP` | `open` (container: `invite`) | `open`, `invite` or `closed`. The first account can always be made. |
| `SCP_REQUIRE_SIGNIN` | `0` (container: `1`) | `1` refuses everything except sign-in to signed-out visitors |

Without an account, your company stays in your browser. Signed in, it is saved on the server and can be shared.

## Check it

```bash
npm run lint         # types and lint
npm test             # engine and API tests, including hand-worked planning cases in tests/golden
npm run test:e2e     # a planner's journeys in a real browser
```

CI runs all three, then builds the container and restarts it to check that data survives.

## Where things are

| Path | What |
|---|---|
| `server/engine/` | Forecast, supply plan, promising, capacity, inventory, S&OP, transport and money. Pure functions over one dataset. |
| `server/state.ts` | Accounts, companies, revisions and storage |
| `server.ts` | HTTP routes |
| `scp/web/` | The React client |
| `scp/examples/`, `server/industryPacks.ts` | Fictional example companies |
| `docs/` | Audits and plans |

An earlier Python version of the engine was replaced by this one. It is in git history at commit `fa5de81` (`scp/engine`).
