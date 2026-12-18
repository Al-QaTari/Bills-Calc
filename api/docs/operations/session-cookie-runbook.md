# Deployment runbook: the session cookie

For whoever deploys this. Written to be followed top to bottom, in order, by a person
who has not read the patches. Each step says how to know it worked before you move on,
and how to undo it.

**Read this first: the last step is not in this document.** The cookie only becomes
first-party once the page and the API answer on the same registrable domain - either a
Pages Function proxying `/v1` on the site's own host, or a custom domain for the Worker.
That decision is not made yet, and nothing here can be finished until it is. Steps 1 to 4
are safe to run before it; step 5 is not, and step 6 is the verification that only works
after it.

Nothing in this document has been executed. It describes what to run, not what was run.

---

## What changes, in one paragraph

The web build used to keep the session token in `localStorage`, where any script on the
page could read it. The Worker now sets it in an httpOnly cookie named `__Host-session`
(Secure, `SameSite=Lax`, `Path=/`, seven days), and the page keeps only non-secret
metadata in `sessionStorage`. The token is still returned in the response body as well,
so the Android APK and the scheduled workflows - which have no cookie jar - keep working
exactly as they do now. Unsafe requests that are authenticated by the cookie must also
name an allowed `Origin` or `Referer`; requests authenticated by the `Authorization`
header are not checked, because a browser never adds that header on its own.

Two configuration facts to know before starting:

- `APP_ENV` in `api/wrangler.jsonc` is `"production"`. Only the exact value
  `"development"` relaxes the cookie (unprefixed `session`, no `Secure`) for a local
  http server. Anything else, including a missing value, is production.
- In production, a request that is not https gets **no** cookie at all. If the site is
  ever served over http, sign-in will appear to work and the session will not persist.
  That is deliberate: a weaker cookie is worse than none.

---

## Step 0 - Before you touch anything

1. Take a database backup. The `DB Backup` workflow can be run by hand from the Actions
   tab (`workflow_dispatch`). Wait for it to finish green.
2. Confirm which commit you are deploying. `git log -1 --oneline` on the branch that
   carries the patch. Write the SHA down; you will need it for the rollback.
3. Note the current time. Every session issued before this deploy lives in a browser's
   `localStorage`; every session issued after it lives in a cookie. Both are valid
   tokens for the same seven-day window, which is why the Worker keeps accepting the
   header.

**How you know step 0 is done:** a backup run finished green, and you have the SHA.

---

## Step 1 - Migrations 000 to 038, in order

The chain now starts at 000, which is new: nothing in `api/sql` used to create
`tbill_purchases`, `cbe_t_bills` or the `bills_api` role, so a fresh environment could
not be built from the migrations at all. On his database 000 changes nothing.

```
cd api
DATABASE_URL=postgres://... node --experimental-strip-types scripts/migrate.mjs --dry-run
```

Read the dry run before running it for real. It prints what would run, what is already
recorded, and any gap in the numbering. Expect:

- the files it lists as pending are exactly the ones you have not applied yet;
- **no** file listed as changed (a changed file makes the runner refuse the whole run,
  by design);
- no unexpected gap. 007 is a known gap and is reported every time; that one is fine.

Then run it without `--dry-run` and with `MIGRATIONS_ALLOWED=1` in the environment (the
runner requires it; applying migrations is a deliberate act).

**How you know step 1 worked:** the run prints each file as applied and ends without an
error. `select version from schema_migrations order by version;` lists every file through
`038_session_version_bump.sql`, and nothing is listed as changed or missing.

**What 038 is for, because it is the one that is not obvious:** it lets a customer bump
his own `session_version` by exactly one. Without it, "sign out everywhere" answers 500
for every customer who is not the admin - it has been broken since 033, and it is fixed
here because the cookie change makes that route a cookie route.

**Rollback:** none, and do not try. A migration that has run cannot be un-run safely, and
038 only widens one guard function. If you need the old behaviour, write a new migration
that restores it; do not edit 038 after it has been recorded, or the runner will refuse
every future run.

---

## Step 2 - The owner script (Python side)

`scripts/sql/python_side_tables.sql` creates `site_sessions` and `site_login_attempts` and
grants them to `bills_py` in the same step. Run it once, as the database owner, after the
migrations and before the Worker.

This is the fix for a silent hole: the grants used to live in a migration guarded on
`if exists`, and on a cold rollout the tables did not exist yet, so the guard skipped the
grant and the migration still reported success. The site then could not write a session
and nobody could log in, with nothing in the output saying why.

**How you know step 2 worked:** the script runs without error, and
`select grantee, privilege_type from information_schema.role_table_grants where table_name = 'site_sessions';`
shows `bills_py` with SELECT, INSERT, UPDATE, DELETE. On a database that already had the
grants, the output is the same and nothing changes.

**Rollback:** `revoke all on site_sessions, site_login_attempts from bills_py;` if you must,
which takes the Python site's login down with it. Re-running the script restores it.

---

## Step 3 - Deploy the Worker

The deploy workflow does this: typecheck, the full API suite, the contract check, then
`wrangler deploy`, then a smoke test against the URL wrangler printed, and an automatic
rollback if the smoke fails. It is gated by the `production` environment, so it needs an
approval if the repository's protection rules are set up.

Do not deploy from a laptop. Run the workflow.

**How you know step 3 worked:** the workflow is green end to end, including the smoke
step. `GET https://<worker-host>/v1/health` answers `{"status":"ok"}` and names the new
version.

**Rollback:** `npx wrangler rollback --message "..."` returns the Worker to the previous
version. Read the next paragraph before you do, because it has a consequence people get
wrong.

**What happens to sessions already issued if you roll back:** sessions created after the
deploy exist in two places - the browser's cookie and the database row - and the old
Worker version never looks at the cookie, only at the `Authorization` header. So:

- a customer who signed in **after** the deploy holds a token in a cookie the rolled-back
  Worker ignores. The web build that was written for the cookie does not send the header
  either, so those customers are signed out on the next request and must sign in again.
  They lose nothing else: the session row is still there, and signing in again works.
- a customer who signed in **before** the deploy still has the token in `localStorage`
  and the old build still sends it as a header, so nothing changes for him.
- nobody is locked out, because sign-in itself does not depend on the cookie: the token
  still comes back in the response body.

The one case to watch: if the **web build** has already shipped the change that stops
reading the token from the body, and you then roll the Worker back, every web customer is
signed out until you either redeploy forward or roll the site back too. Deploy the Worker
first, the site second, and roll them back in the opposite order.

---

## Step 4 - The site

Deploy the web build that (a) calls the API on the same origin as the page and (b) deletes
the `localStorage` copy of the token. **This step cannot be completed until the domain
question is answered** - see the note at the top. On `bills-calc-web.pages.dev` the API
must be reached through a Pages Function on that same host, or the site must move to a
custom domain shared with the Worker.

If you deploy the site before the origin is first-party, the cookie is a third-party
cookie, Safari blocks it by default, and sign-in on iOS Safari fails with no error. Do not
do it.

**How you know step 4 worked:** the browser checks in step 6.

**Rollback:** redeploy the previous web build. The old build reads the token from the
response body, which the Worker still returns, so it works against the new Worker without
touching the server.

---

## Step 5 - The origin decision (blocks steps 4 and 6)

Two shapes are prepared for in the API and neither is deployed:

- **A Pages Function** at `/v1/*` on the site's host, forwarding to the Worker. The page
  then calls `/v1` on its own origin and the cookie is first-party. It must pass
  `Set-Cookie` through untouched, and it must forward the real client IP in a header the
  Worker trusts, or the feed's per-IP rate limit will key on the proxy and throttle
  everybody together.
- **A custom domain** for the Worker under the same registrable domain as the site
  (`api.<domain>` plus the site on `<domain>`). No proxy hop, no IP problem, needs a
  domain he owns and a zone on Cloudflare.

Two things about the move to `bil5azna.pages.dev`, both of which bite in this order:

- `API_ORIGIN` must be set on the **new** Pages project, for **Production and Preview**,
  before the proxy carries anything. A preview deployment with no `API_ORIGIN` has no
  API to call, and that shows up as a blank screen rather than an error.
- `ALLOWED_ORIGINS` in `api/wrangler.jsonc` lists the new host **and** the old one while
  both serve. Remove the old entry only after the old project is deleted - the list is
  read by the CORS headers and the CSRF gate alike (`src/cors.ts`), so an origin dropped
  early is not a broken page, it is a refused write with a 403 nobody expected.
  `al-qatari.github.io` is the legacy GitHub Pages build and can go once nothing serves
  it.

Whichever is chosen, `ALLOWED_ORIGINS` in `api/wrangler.jsonc` must name the site's real
origin, and the old origins stay allowed until the old build is gone.

---

## Step 6 - Verify in a browser, after the origin is first-party

Do all four on a desktop and once on an iPhone with Safari, because Safari is the reason
this change exists.

1. **Sign in.** Open DevTools, Network, the login response. It carries
   `Set-Cookie: __Host-session=...; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=604800`.
   No `Domain` attribute. If the name is `session` without `Secure`, `APP_ENV` is wrong on
   that deployment.
2. **`document.cookie` in the console shows nothing.** That is the whole point: the token
   is not readable by script. If you see the token there, the page is still writing it.
3. **Reload.** The session survives without a new sign-in, and `sessionStorage` holds only
   the non-secret flags (signed in, which account).
4. **Sign out.** The response clears the cookie (`Max-Age=0`, same name, same `Secure`),
   `document.cookie` still shows nothing, and a reload asks for sign-in. Then check
   "sign out everywhere": the same device stays signed in (a new cookie is set) and a
   second device is signed out.
5. **The CSRF gate, from the site and then from curl.** The API tests prove the handler
   refuses a foreign Origin, but a browser is the only place an `Origin` header is
   genuine, and this gate is what stops another site driving the account with a cookie
   the browser attaches on its own. A browser will not let you set `Origin`, so the
   replay is curl - that is the only reason curl appears in this runbook.

   a. From the site, flip one harmless switch and flip it back: on the notifications
      screen turn the market alerts off and on again. That is
      `PATCH /v1/account/notifications/prefs` with `{"market": false}` then
      `{"market": true}` - a preference, no money, no bill, and the second call is the
      undo. Expect `200` both times, with the stored state in the answer.
   b. Copy the session cookie: DevTools, Network, any successful call, the request's
      `Cookie:` header (`__Host-session=...`). It is HttpOnly, so `document.cookie` will
      not show it - that is check 2, not a problem here.
   c. Replay the write with a foreign Origin:
      ```
      curl -i -X PATCH 'https://<api-host>/v1/account/notifications/prefs' \
        -H 'Cookie: __Host-session=<value>' \
        -H 'Origin: https://evil.example' \
        -H 'content-type: application/json' \
        -d '{"market": false}'
      ```
      Expect `403` and `{"error":{"code":"origin_refused","message":"..."}}`, and the
      preference unchanged in the site.
   d. The same replay with no `Origin` header at all: also `403 origin_refused`. The
      answer does not distinguish missing from wrong, and both are refused.
   e. Control, so you know the gate is not simply refusing everything: the same replay
      with the site's real origin answers `200` and returns the stored state. If that
      one fails, the gate is too strict and nobody can use the site.
   Undo: the only state that changed is that one switch, and (a) already put it back. If
   (e) ran with `{"market": false}`, run it once more with `{"market": true}`.
   If the account is read-only (lapsed subscription), the authenticated call in (e)
   answers `403 read_only_mode` instead of `200`; (c) and (d) are still `403
   origin_refused`, which is what is being tested.

If any of those fail on iPhone but pass on desktop, the cookie is third-party and step 5
is not done.

---

## The one schedule in this repository that must not go quiet

`Ledger maturity alerts` tells a customer that a bill matures tomorrow and that one
matures today. If it stops, nothing in this repository notices - which is why it is
worth a paragraph in a cookie runbook: the same deploy window is when nobody is
watching the Actions tab.

Three ways it stops, and what covers each:

- **A run fails.** Covered already: the workflow has a step that sends a Telegram
  message when it fails.
- **GitHub drops scheduled runs.** It does, for a day or more at a time. Covered now
  by a dead-man ping: every run pings an external check, and a check that stops
  receiving pings alarms on its own. This is the same switch the scrape has used
  (`scripts/heartbeat.py`). It needs one thing from a person: create a healthchecks.io
  (or equivalent) check with a period of a few hours, and put its ping URL in the
  repository secret `LEDGER_ALERTS_DEADMAN_URL`. Until that secret exists the step
  writes "not configured" to the run summary and never fails the job.
- **GitHub disables the schedule.** This repository is **public**, and GitHub's
  documentation says it plainly: "In a public repository, scheduled workflows are
  automatically disabled when no repository activity has occurred in 60 days." The
  activity that keeps the clock alive here is the scrape committing data, so the timer
  only runs out once the scrape is already broken - the moment the alert matters most.

  How to notice: GitHub emails the repository owner when it disables a workflow, and
  the Actions tab shows the workflow with a "This scheduled workflow is disabled"
  banner instead of a schedule. Both are easy to miss, which is what the dead-man ping
  above is for - it alarms on the silence itself rather than on a notice nobody reads.

  How to re-enable: Actions, pick the workflow in the left sidebar, click **Enable
  workflow**; or `gh workflow enable ledger_alerts.yml`. Any push to the default branch
  also resets the 60-day clock, which is why a working scrape keeps it alive.

  What cannot be fixed by a setting: a schedule that depends on repository activity is
  only as reliable as the job that creates that activity. If the alerts must not depend
  on it at all, the durable place for them is the Worker's own Cron Trigger
  (`wrangler.jsonc` already runs a daily sweep at 02:15 UTC for the trash purge, the
  throttle prune and the export purge), where nothing switches them off for inactivity.
  That is a change, not a setting, and it has not been made.

## What is not verified by any of this

- A real browser storing the cookie on the final origin. Everything in the API tests is
  about the bytes of the header and how the Worker reads it; whether Safari accepts it is
  a browser and origin question that only step 6 answers.
- The web build deleting its `localStorage` copy. That is the app half; until it ships,
  the old token is still readable by script and this change buys nothing on that device.
- Sliding refresh. Sessions last seven days and then the customer signs in again. There
  is no refresh, by design, and adding one is a separate decision about how long a stolen
  cookie stays useful.

## Order, in one line

Backup, migrations 000 to 038, the owner script, the Worker, then the site - and the
site only after the origin is first-party. Roll back in the reverse order, and never roll
the Worker back after the site has shipped unless you also roll the site back.
