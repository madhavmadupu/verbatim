# Verbatim, prototype README

**Verbatim, "Spoken. Verified. On record."** A voice-first audit and vendor
operations agent for the Build with Google Gemini hackathon (Hack2skill),
PS-02 Voice-Driven Agentic Workflow Automation.

Built by Madhav Madupu. All vendors, invoices and contracts are **synthetic
sample data**: no real PwC / Google Maps client data, vendor names or
internal tools.

## What it does (4 voice flows)

1. **Partial audit check**: "Verify invoice INV-4821 against contract CNT-104
   and flag mismatches." The agent retrieves the invoice + contract + audit
   procedure, compares every line against the rate card, detects duplicate
   billing, and drafts findings with source citations.
2. **Vendor follow-up**: "Chase the vendor on pending invoice INV-4821 and
   draft the email." Checks the 14-day overdue rule from the payment policy
   and drafts the reminder email.
3. **Contracting step**: "Pull the payment terms from contract CNT-104 and
   log the renewal date." Reports the Net 30 terms, renewal 15 Mar 2027 and the
   29 Jan 2027 notice deadline on file for CNT-104, and drafts the renewal log
   entry. These three values are constants for CNT-104, not parsed from the
   contract text yet.
4. **Full-cycle review**: "Do the full check on invoice INV-4821: audit it,
   chase the vendor and check the contract renewal." One spoken command chains
   all three tools end to end (audit check → vendor follow-up draft →
   contract renewal check) under a single human approval: approving executes
   the whole chain (payment hold + vendor follow-up draft logged + renewal log; nothing is actually emailed), rejecting
   executes nothing. Citations are kept per step and unioned, covering all
   four source documents.

Every flow ends at a **human approval gate** (Approve / Edit / Reject) before
anything that changes money or vendor status executes. Every tool call,
transcript, citation and approval decision is written to the **audit trail**
with a reference ID (exportable as CSV). The agent confirms completed work
back by voice with the reference ID.

The approval gate is a **product control** (a human decides before anything is
recorded), not access control. Access to the API is covered separately below.

## Transactional safety, idempotent ledger + undo

Approved actions are posted to an **idempotent ledger** (`src/lib/ledger.ts`,
served by `/api/agent`, with `/api/ledger` rewriting to it): every write carries a unique idempotency key
(`hold:<referenceId>`, `email:<referenceId>`, `renewal:<referenceId>`), and
replaying the same write is deduped, never double-posted. A posted entry can
be **undone** from the confirmation panel ("Undo this ledger entry"): the
original entry is kept and marked `reversed`, and a new reversal entry is
posted to the audit trail, nothing is ever silently deleted. Serverless
instances each hold their own in-memory ledger, so if an undo lands on an
instance that never saw the approval, the entries are rebuilt from the
invoice and contract on file (same idempotency keys, amounts recomputed)
before being reversed; the rebuild is logged in the audit trail. Undoing a
full-cycle approval reverses all three of its entries.

## Known limits: demo state on serverless

Pending approvals, the ledger and the audit trail are held per server instance.
On Vercel (read-only filesystem) they live in that instance's memory, so they
do not persist across redeploys, and a request that lands on a different or
freshly started instance will not see them. After a cold start an approval can
fail with "No pending action found for that reference ID" and may need a retry: run the instruction again,
then approve. Locally the ledger and audit trail are file-backed JSON. A shared
store is not built yet.

## Access guards

- **Per-approval tokens (always on).** Each pending result carries a random
  `approvalToken`. Approve, edit and reject (`POST /api/agent`, `action: "approve"`)
  fail with 403 unless the matching token is sent, so a guessed `VRB-...`
  reference ID is not enough. The UI sends the token automatically. Undo acts on
  already posted ledger entries, not a pending result, so it takes no token.
- **Per-IP rate limit (always on).** `/api/agent` allows 30 requests per minute
  per IP and then answers 429 with a `Retry-After` header. Counters are per
  server instance, like the Gemini cap.
- **Demo passphrase (optional).** Set `VERBATIM_DEMO_KEY` and every API route
  requires it in an `x-verbatim-key` header (constant-time compare, 401
  otherwise). The UI asks for it once per tab and sends it on each request.
  Leave it unset and no passphrase is needed anywhere. The page itself stays
  public; only the API is protected.

```bash
curl -H "x-verbatim-key: $VERBATIM_DEMO_KEY" https://<host>/api/ledger
```

## Gemini daily cap

Each server instance allows a limited number of Gemini-backed steps (classify,
draft, tool loop) per UTC day: `GEMINI_DAILY_CAP`, default 300, `0` turns Gemini
off. Past the cap, requests use the on-device demo engine and the result is
labelled "Demo engine, daily Gemini cap reached, on-device fallback", never as
Gemini output. The counter is in memory, so it resets on a cold start; it is a
guard rail, not a hard global limit.

## Noisy Hindi / Hinglish voice handling

The voice console accepts Hinglish commands (try the "Hinglish command"
example: "arre um, INV-4821 ka audit karo na, mismatch flag karo"). The
classifier (`src/lib/gemini.ts`) handles code-mixed Hindi-English, filler
words, Devanagari keywords, spoken digit-word invoice/contract IDs
("INV four eight two one", "INV chaar aath do ek", "INV forty eight
twenty one"), and self-corrections ("INV-4819 nahi nahi, 4821"), the last
ID wins. Proof: `tests/hinglish.test.ts` runs 22 noisy-fixture
classifications plus 2 end-to-end `runFlow` checks against the real seed
corpus, all passing. Known limits are listed in `../METRICS.md` §10.

## Run locally

```bash
cd verbatim
npm install
npm run build
npm start        # http://localhost:3000
# or: npm run dev
```

## Deploy

Vercel (recommended, this is a plain Next.js app, no server needed beyond
API routes):

```bash
cd verbatim
vercel deploy --prod
```

Or deploy `verbatim/` from the Vercel dashboard by importing the repo.
No environment variables are required for demo mode.

## Engines, demo vs live Gemini

The app ships with two engines behind one interface (`src/lib/gemini.ts`):

| Engine | When | What it does |
|---|---|---|
| `demo-mock` | Vertex AI not configured, invalid, or failing (default) | Deterministic on-device engine. Intent classification by rules; rate comparison and duplicate detection computed from the documents; drafting from templates. The UI always labels it "Demo engine". |
| `gemini-text` | Vertex AI configured (see below) | Gemini on Vertex AI via the `@google/genai` SDK (`gemini-3.5-flash-lite` to classify, `gemini-3.8-flash` to draft and for the tool loop), labelled "Vertex AI Gemini (model)", for intent classification and drafting, with retrieved context injected. Retrieval, comparison and approval logic are unchanged. |

### Vertex AI configuration

Live Gemini runs on Vertex AI, so calls bill to the GCP project (and its credits).
Set these server-side (`.env.local`, or Vercel environment variables):

| Variable | Required | Format |
|---|---|---|
| `GOOGLE_CLOUD_PROJECT` | yes | GCP project ID, e.g. `gen-lang-client-0170552302` |
| `GOOGLE_CLOUD_LOCATION` | no | Vertex location, default `global` |
| `GCP_PROJECT_NUMBER` | OIDC route, all four | Numeric GCP project number, e.g. `632227411457` |
| `GCP_WORKLOAD_IDENTITY_POOL_ID` | OIDC route, all four | Workload identity pool ID, e.g. `vercel` |
| `GCP_WORKLOAD_IDENTITY_POOL_PROVIDER_ID` | OIDC route, all four | Pool provider ID, e.g. `vercel-production` |
| `GCP_SERVICE_ACCOUNT_EMAIL` | OIDC route, all four | Service account to impersonate (needs `roles/aiplatform.user`) |
| `GOOGLE_SERVICE_ACCOUNT_JSON` | alternative | Service-account key JSON (needs `client_email` and `private_key`), as one line or base64-encoded |
| `GEMINI_API_KEY` | alternative | A Vertex AI API key, sent to Vertex AI (not the Gemini Developer API) |

Precedence, never mixed:

1. **Vercel OIDC federation** when any `GCP_*` variable above is set. All four must then be
   set and valid, or the demo engine runs. A partial config never falls through to a
   key.
2. `GOOGLE_SERVICE_ACCOUNT_JSON`, which must be valid.
3. `GEMINI_API_KEY`.
4. Nothing, or no `GOOGLE_CLOUD_PROJECT`: the demo engine.

An invalid value logs one line (never the value) and runs the demo engine; it never
crashes. If the config is valid but the token exchange or a Vertex call fails at run
time, that step falls back to the labelled demo engine.

**Vercel OIDC, no stored secret (production route).** The server fetches the deployment's
Vercel OIDC token (`@vercel/oidc` `getVercelOidcToken`), exchanges it at Google STS through
a workload identity pool, and impersonates the service account
(`google-auth-library` `ExternalAccountClient`), then hands that auth client to
`@google/genai` in Vertex mode. Production values:

```
GOOGLE_CLOUD_PROJECT=gen-lang-client-0170552302
GOOGLE_CLOUD_LOCATION=global
GCP_PROJECT_NUMBER=632227411457
GCP_WORKLOAD_IDENTITY_POOL_ID=vercel
GCP_WORKLOAD_IDENTITY_POOL_PROVIDER_ID=vercel-production
GCP_SERVICE_ACCOUNT_EMAIL=ais-gemini-key-2712b32453044c9@632227411457.iam.gserviceaccount.com
```

GCP side, done outside this repo: enable the Vertex AI API; create a workload identity
pool and an OIDC provider whose issuer is the Vercel team issuer URL
(`https://oidc.vercel.com/<team-slug>`) and whose allowed audience is
`https://vercel.com/<team-slug>`; map `google.subject` to `assertion.sub`; grant the
principal `roles/iam.workloadIdentityUser` on the service account (so it can impersonate
it), and give the service account `roles/aiplatform.user`. Vercel only issues the OIDC
token on deployments, so locally this route falls back to the demo engine at call time
unless you run `vercel env pull`.

**Before an API key works on Vertex AI**, two things must be done in GCP, or
live calls fail and the app shows the labelled demo fallback (an org policy can block the
first step, which is why the OIDC route exists):

1. Add `aiplatform.googleapis.com` to the API key's restrictions (keep the Gemini API allowed).
2. Grant the service account bound to the key the Vertex AI User role (`roles/aiplatform.user`)
   on the project. The Vertex AI API must also be enabled on the project.

Credentials stay server-side; the browser never sees them. Until a live call has been
checked (for example with `scripts/probe-live-key.mjs`), model availability, location
support and credit draw are unverified.

**Gemini Live API** (`gemini-3.8-live`): adapter coded, not wired. `src/lib/live.ts`
holds function declarations and a session config only. There is no WebSocket
client, no `/api/live` route, and nothing reads `GEMINI_LIVE_ENABLED`, so the
Live path has never run. The demo voice path uses the browser Web Speech API
(SpeechRecognition, en-IN / hi-IN) for mic input, a text box for typed commands
(English, Hindi or Hinglish), and speechSynthesis for the spoken confirmation.

## Architecture

```
Voice console (Next.js, src/app/page.tsx)
  └─ mic (Web Speech API) / text input / example commands
  └─ POST /api/agent  →  Orchestrator (src/lib/flows.ts)
        ├─ Intent      →  src/lib/gemini.ts (Gemini text or demo rules)
        ├─ Retrieval   →  src/lib/corpus.ts (TF-scored RAG over src/data/*.md)
        ├─ Execution   →  rate comparison, duplicate detection, drafting
        ├─ Orchestration → src/lib/orchestration.ts (full-cycle chain)
        ├─ Approval    →  Approve / Edit / Reject (human gate)
        ├─ Ledger      →  src/lib/ledger.ts (idempotent writes + undo)
        └─ Audit trail →  src/lib/audit.ts (JSON file locally, memory on serverless)
  └─ GET /api/audit (?format=csv) — rewrite to /api/agent?view=audit
  └─ GET/POST /api/ledger (list entries; undo by reference ID) — rewrite to /api/agent?view=ledger (POST undo)
```

Sample corpus (`src/data/`): `contract-cnt-104.md`, `invoice-inv-4821.md`
(two planted mismatches: ₹7,500 rate over-billing + ₹1,100 duplicate),
`invoice-inv-4819.md` (clean, paid), `policy-vendor-payments.md`,
`policy-partial-audit.md`. All fictional.

## Files

- `verbatim/`, the Next.js app
- `../METRICS.md`, measured metrics (honest numbers, method stated)
- `../demo-video-script.md`, narration script for the demo video
- `../SUBMISSION.md`, 6 Dec submission checklist
- `../verbatim-demo.mp4`, recorded demo video (71 s)
- `../record-demo.cjs`, Playwright script that records the demo video

## Cost

Prototype runs entirely on free tiers in demo mode (no API calls, no cloud
spend). With Vertex AI configured, usage is a handful of `gemini-3.5-flash-lite` and `gemini-3.8-flash` calls per
session, within the $100 GCP credits qualitatively. No prices are quoted:
Gemini Enterprise / Live API per-minute pricing is unverified on official
pages (see RESEARCH.md §3).
