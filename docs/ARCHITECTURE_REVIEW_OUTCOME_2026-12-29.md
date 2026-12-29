# What became of the architecture review of 29 December 2026

The [review](ARCHITECTURE_E2E_REVIEW_2026-12-29.md) looked at commit `4381e39`. Every finding, gap and seam is below, with
the test that keeps it from coming back. Plans are the same as before: nothing in `server/engine/` changed but the
choice of export format.

| Finding | Outcome | Test, or why |
|---|---|---|
| The `store` job ran for six hours | **Fixed.** Commit `c0639a4` made `firestore.rules` ask for a proven e-mail address of the server's own user. A user made in the Firebase console never has one, so the server was locked out of its database: 14 of 18 storage tests failed. One that failed left a server running, and the run waited for it for ever. | `tests/store/rules.test.ts` signs the server in as the console makes it, and shows that nobody else can take its address. `tests/store/leftover.test.ts`: a failed test that leaves a server running ends the run (`tests/stopWhatIsLeft.ts`). |
| No time limit on any job | **Fixed**: 10 to 30 minutes each. | Set in `scp.yml`; GitHub enforces it. |
| Gap 1, seam 4: an unknown export format answers with the journal | **Fixed**: 422, with the formats there are. | `tests/access/asks.test.ts` |
| Seam 3: fields beside a top-level `$ref` are dropped | **Fixed**: 422, with the way to send them. The app's own pages never sent any. | `tests/access/asks.test.ts` |
| Seam 5: planning on the main thread | **Fixed.** Merging two people's orders held up everybody for 0.9 s on the kitchenware example, publishing a scenario for about 0.7 s. Both now run on a thread, and the company's revision and the person's role are looked at again before anything is kept. | `tests/access/commands.test.ts`: "nobody else waits …" fails without either change |
| Seam 1: two ways to change a company | **Done on the server.** Taking and changing orders, purchase orders from the plan to the return, deliveries, invoices, stock postings, inspections, firm orders and the S&OP release can be posted to `/api/companies/:id/commands`: one request, one save, once however often it is sent (`server/company/actions.ts`). The app's pages keep their two steps, see below. | `tests/access/commands.test.ts` does every chain both ways and compares the company after each step |
| Seam 6: `SCP_STATE_FILE` in the container | **Fixed**: removed. The server finds `state.json` in its data folder by itself. | `tests/access/storage.test.ts`: "people and companies saved by the version before …" |
| Seam 6: `SCP_TRUST_PROXY` is not set | **Fixed for Google Cloud Run**, where `c0639a4` had made all visitors share one address, and with it one person's failed sign-ins. Elsewhere it stays off, since a server reached directly must not believe forwarded addresses. The README says when to set it. | `tests/store/server.test.ts`: "on Cloud Run, with nothing switched on …" |
| Seam 6: `SCP_SECRET_KEY` is not set | **Left to whoever runs it.** A key shipped in the image would protect nothing. The README names it beside `docker run`, and the server warns in its log. | – |
| Seam 6: Node 22 while `@firebase/*` asks for 24 | **Not a fault.** Those packages run in the browser; the server's image doesn't contain them. | – |
| Inspection lots and decisions were not exercised | **Tested now**, by page and by command. | `tests/access/commands.test.ts` |
| Seam 2: the company in memory, one server | **Open, the owner's choice** | 1 below |
| Gap 2, seam 8: no mail, SSO or bank files | **Open, the owner's choice** | 2 below |
| Gap 3, seam 8: no Tally, Zoho, Shopify or Odoo connector, no imports in pages | **Open, the owner's choice** | 3 below |
| Seam 7: answers differ in shape | **Open, the owner's choice** | 4 below |
| Seam 8: publishing a scenario covers suppliers' confirmations only | **Left.** It refuses the rest with the reason instead of publishing half a plan. | `tests/access/companies.test.ts` |

## Why the pages keep two steps

The review expected them to send whole companies back and forth and to clash. They don't. Taking an order on the
kitchenware example sends about 1.4 KB and receives about 3 KB, of a company of 209 KB. A save sent twice counts once, and
two people's saves are merged. (A command answers with the whole company, 211 KB.) Moving the pages would cost people *Undo*
for what they just did, and a colleague's save in between would refuse a posting that is merged today. `tests/access/commands.test.ts` ("the page's own two steps stay small …") holds this.

## For the owner to decide

The costs are estimates, not quotes.

| | Cost | Gain | Recommendation |
|---|---|---|---|
| 1. A database and several servers | Weeks: storage, locking and merging are rebuilt | Many companies at work at once, no pause when a server restarts | Not before real customers fill one server |
| 2. Sending mail | Days, and an account with a mail service | Invitations, resets and orders go out by themselves | First of these: everybody meets it on day one |
| 2. SSO, bank payment files | Days to weeks each | Larger firms' sign-in; paying from the app | When a customer asks |
| 3. Connectors | One to two weeks each, and upkeep | Nothing typed twice | Tally first, once an accountant has tried today's Tally file |
| 4. One shape for all answers | A day, and whoever uses the API has to change | Easier for other systems | Leave today's as they are; settle it when the API gets a version 2 |
