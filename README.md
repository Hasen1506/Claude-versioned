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
| `SCP_DATA_DIR` | `.scp-data` | The folder where accounts and companies are kept, as plain files. Back it up. |
| `SCP_STATE_FILE` | `state.json` in that folder | The single file earlier versions kept. It is read once, into the folder, and left as it was. |
| `SCP_SIGNUP` | `open` (container: `invite`) | `open`, `invite` or `closed`. The first account can always be made. |
| `SCP_REQUIRE_SIGNIN` | `0` (container: `1`) | `1` refuses everything except sign-in to signed-out visitors |
| `SCP_IMPORT_HOSTS` | none | Hosts scheduled imports may read, separated by commas |
| `SCP_FRAME_ANCESTORS` | none | Sites that may show the app in a frame |
| `SCP_TIMEZONE` | `UTC` | Time zone for scheduled imports of companies that name none |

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
| `server/company/` | A company: rights, approval, saves, merging, imports, supplier links. `commitCompanyDataset` in `records.ts` is the one way to change it. |
| `server/accounts.ts` | Accounts, sessions and sign-in |
| `server/api/` | HTTP routes |
| `scp/web/` | The React client |
| `scp/examples/`, `server/industryPacks.ts` | Fictional example companies |
| `docs/` | Audits and plans |

An earlier Python version of the engine was replaced by this one. It is in git history at commit `fa5de81` (`scp/engine`).
