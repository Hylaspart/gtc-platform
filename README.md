# Global Talent Club: profile check (version 2)

One page (`index.html`) that takes a person from their LinkedIn and CV to an organised evidence file for the UK Global Talent visa (digital technology), plus the API that runs on Cloudflare (`worker.js`).

- Live page: https://hylaspart.github.io/gtc-platform/
- Adviser view: https://hylaspart.github.io/gtc-platform/?adviser (Google accounts listed in `ADMIN_EMAILS`)
- Previous version: `v1.html`

## The flow

1. **Profile in:** LinkedIn link and/or CV (PDF, Word, text; read in the browser), plus optional links.
2. **Club comparison:** members with a similar background (needs `MATCH_API`; shows a placeholder until connected).
3. **Proceed:** Google sign-in and consent to the web search. The case is saved in the database.
4. **Research:** Claude with web search looks for talks, press, code, products, company records, research and awards, filters namesakes, and keeps only links it saw in the search results.
5. **Is this you?:** the person confirms or rejects each find and can add links.
6. **Evidence map:** confirmed items filed under the mandatory and optional criteria and the business connection, with the 10-document limit and a five-year flag.
7. **Fill the gaps:** documents the CV suggests the person has; "I can provide this", "I can't" or upload now.
8. **Referees:** LinkedIn links checked against the letter requirements and house rules (seniority, product-led company, 12 months, different organisations).
9. **Result:** documents in place, referee status, questions for the call, a call request, and the case file.

The page never says a criterion is met and never gives a probability. A regulated adviser assesses the case.

## Cloudflare setup (Worker `gtc-api`)

| Setting | Type | What it is |
|---|---|---|
| `DB` | D1 binding | Database `gtc-db`. Tables are created on first use. |
| `FILES_KV` | KV binding | Namespace `gtc-files` (EU) for uploads. An R2 bucket bound as `FILES` is used instead if present. |
| `APIFY_TOKEN` | Secret | Apify token for LinkedIn reading. |
| `ANTHROPIC_API_KEY` | Secret | Claude API key for the profile merge, research, gap prompts and referee checks. |
| `GOOGLE_CLIENT_ID` | Text | Google OAuth Client ID. |
| `ALLOWED_ORIGINS` | Text | `https://hylaspart.github.io` (add `https://visa.tlnt.one` when the page moves). |
| `ADMIN_EMAILS` | Text | Comma-separated Google emails for the adviser view. |
| `MATCH_API` | Text, optional | URL of the member-match service. |

Daily limits: per IP for LinkedIn, profile and match; per account for research (4), gap prompts, referee checks and uploads.

## Data

Profile, finds, map, referees and call requests are stored per case in D1; uploads in KV. See `privacy.html`.
