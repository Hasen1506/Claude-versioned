# Running it from Google AI Studio

AI Studio publishes the app on Google Cloud Run. Its disk is wiped whenever the app goes to sleep or is published again,
so there the server keeps accounts, companies, histories and saved plans in the app's Firestore database (the one named in
`firebase-applet-config.json`). `npm start` does this by itself on Cloud Run; nothing has to be switched on.

## Before publishing: let the server into its database

On a standard Google Cloud project you own (not the Starter Tier), give the Cloud Run service account *Cloud Datastore User*
and leave `SCP_STORE_PASSWORD` unset; the repository's `firestore.rules` keeps `/server/{part=**}` closed to all client callers.

On the Starter Tier (where the server signs in as a dedicated Firebase Email/Password user via `SCP_STORE_PASSWORD`):

1. **Make the user.** [Firebase console](https://console.firebase.google.com) → the project `gen-lang-client-0028713952` →
   *Authentication* → *Sign-in method*: turn on **Email/Password** (and disable public self-signup if only the server uses it).
   Then *Users* → *Add user*:
   - e-mail `server@gen-lang-client-0028713952.firebaseapp.com` (exactly this; no mailbox is needed),
   - a password of 20 characters or more made by a password manager.

   Mark `emailVerified: true` once via the Admin SDK or Identity Toolkit `accounts:update` API and note the user's immutable **UID**.
   Do **not** grant `/server/*` access by email alone — pin the exact `request.auth.uid` and require `email_verified == true`.
2. **Give the app the password.** AI Studio → *Settings* → *Secrets*: add `SCP_STORE_PASSWORD` with that password. Don't put
   it in the chat, the code or GitHub.
3. **Publish the rules.** Firebase console → *Firestore Database* → choose the database
   `ai-studio-claudeversioned-fa9d68f7-88fc-408e-b0db-5afe27636645` → *Rules*: replace what is there with this repository's
   `firestore.rules` (keeping `/server/{part=**}` closed for IAM mode, or adding a UID-pinned + `email_verified == true` rule for
   Starter Tier password mode) and publish.
4. **Check who may sign up.** In the same *Secrets* panel, `SCP_SIGNUP` is `open` (anyone), `invite` (people a company
   owner invited) or `closed`. Anything else, such as `false`, counts as `closed`. The first account can always be made.
5. **Bring in the code**: AI Studio → *Settings* → *GitHub* → pull, then publish.

## After publishing: is it right?

Open `/api/health` on the published address.

| It says | It means |
|---|---|
| `"status":"ok","database":"firestore"` | Ready. Make an account, publish once more, and sign in with it: it is still there. |
| `"status":"failing"` with a `detail` | The detail names the step above that is missing. Planning works, also for people who were signed in (not with `SCP_REQUIRE_SIGNIN=1`: the server can't tell who they are); signing in and saving on the server answer that they are not available. The server looks again every minute while somebody uses it. |
| `"database":"file, until this server sleeps"` | It was started with `npm run dev`. That is right for AI Studio's preview and wrong for the published app. |

The preview keeps its own files, says on the sign-in form that they don't last, and never touches the published app's data.

If you own the Google Cloud project outright (not the Starter Tier), you can leave out `SCP_STORE_PASSWORD` and give the
Cloud Run service account the role *Cloud Datastore User* instead.

## Limits to know

- **One instance.** One server owns the data. A second one takes over from the first, whose saves are then refused (never
  lost or mixed). The Starter Tier runs one at most; elsewhere set Cloud Run's *maximum instances* to 1.
- **The free amounts are shared by every database in the account**: 40,000 writes and 50,000 reads a day, 1 GiB stored. A
  save costs about five writes, so roughly 8,000 saves a day. Waking up costs about two reads for each company, and the
  first time somebody opens a company about one read for each saved revision (up to about a hundred). When the amount is used
  up, saves are refused with that reason until midnight Pacific time.
- **Changing `SCP_STORE_PASSWORD` locks out saved import passwords.** Enter the header of each scheduled import again after it.
- **Scheduled imports run only while the app is awake.** One that came due while it slept runs within a minute of the next
  visit.
- **Two old windows can lose one booking.** When the app is updated while two windows are open and the same scrap is booked in
  both, one of the two is lost. Reload every window after publishing.
- **A supplier bill cancelled after its goods went out** splits their value wrongly between stock and cost of goods sold. The
  two together are right.
- **Backup**: Firestore's own export needs a paid project. Without one, an owner can download a company from the *Data* page.

## Trying it on your own machine

`npm run test:store` runs the storage tests against a stand-in. To run them against Google's own emulators, as CI does
(Java 25 or later):

```bash
npx firebase-tools@16.0.1 emulators:exec --project demo-scp --only auth,firestore --config tests/store/firebase.json "npm run test:store"
```

Never start a server on your machine with the published app's password: it would take over the data.
