# Security setup: what he clicks, and what the code already does

Two halves. The Worker now refuses on its own (persistent failure counter with a
doubling delay, JWKS refetch cap, session revocation, RLS on every per-account
table). Cloudflare sits in front and stops the flood before it reaches the
Worker. Nothing here needs a new account or a paid plan beyond what he has.

## 1. Cloudflare rate limiting rules (dashboard)

Cloudflare dashboard → the zone for the API (`moha2100cgc.workers.dev` sits under
`workers.dev`, which Cloudflare manages, so if the rule builder does not offer
that zone, use the Worker's own route on a custom domain, or rely on the Worker
half below, which is already active).

Security → WAF → Rate limiting rules → Create rule.

Rule 1 — sign-in, per address:
- Name: `auth-google`
- If incoming requests match: `http.request.uri.path eq "/v1/auth/google"` and
  `http.request.method eq "POST"`
- Rate: 10 requests per 1 minute
- Characteristics: IP address
- Action: Block, duration 10 minutes
- Response: 429

Rule 2 — code claim, per address:
- Name: `auth-code`
- If incoming requests match: `http.request.uri.path eq "/v1/auth/code"`
- Rate: 10 requests per 1 minute
- Characteristics: IP address
- Action: Block, duration 10 minutes

**Which plan allows how many rules:** the number of rate limiting rules and
whether the managed ruleset is included differ between Free, Pro and Business,
and I cannot read his plan from here. The Free plan has historically allowed a
single rule; if the second rule is refused, keep Rule 1 (sign-in) and let the
Worker's own counter handle `/v1/auth/code` — it is per account and persistent,
so the second rule is the belt rather than the braces. Check the number shown on
the Rate limiting rules page and tell me what it says.

## 2. Turnstile (optional, recommended once sign-in traffic justifies it)

1. Cloudflare dashboard → Turnstile → Add site. Domain: `al-qatari.github.io`.
   Widget mode: Managed. Copy the **site key** (public) and the **secret key**.
2. Workers and Pages → bills-calc-api → Settings → Variables and Secrets →
   add `TURNSTILE_SECRET` as a **Secret**, value = the secret key.
3. The app sends the widget's token in the sign-in request as `turnstileToken`.
   The Worker verifies it with Cloudflare before it verifies the Google token.
   With no `TURNSTILE_SECRET` set, the check is skipped and nothing changes.

## 3. What the code already enforces, with no dashboard step

- `auth_throttle` (sql/006): three free failures, then 60s, 120s, 240s … capped
  at 15 minutes, per address on `/v1/auth/google` and per account on
  `/v1/auth/code`. Checked before any crypto and before Google is called.
- One JWKS refetch per minute at most, so an unknown `key id` cannot turn into a
  fetch storm.
- A session row is revoked on sign-out and `requireSession` refuses it at once.
- Row-level security on accounts, sessions, access_codes and notifications, and
  the bill-id allocator that sees every account.
- CSV cells beginning `= + - @` are prefixed so a note can never execute.

## 4. Known limit, stated plainly

`frame-ancestors` cannot be set from a meta tag and GitHub Pages does not let us
send response headers, so clickjacking protection needs either a custom domain
behind Cloudflare with a header rule, or a different host. The CSP in
`web/index.html` covers everything a meta tag can cover.
