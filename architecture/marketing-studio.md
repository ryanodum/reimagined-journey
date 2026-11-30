# Marketing Suite

The staff Marketing workspace brings together brand settings, social accounts, campaigns, quarterly planning, showcases and Google Business Profile. The account's plan, add-ons and active member grants control the available actions. Approval and background delivery both check the sponsor's current access. Every customer image keeps its source record and media permission.

## Local workflows

Use the credentials printed by the disposable workspace launcher to open Marketing. Google and Meta consent open a local authorization screen. Approving consent creates separate persistent simulated external accounts for the business listing, Facebook page and Instagram professional account. Scheduled publications record the provider response, status and timestamp. Instagram requires an approved photo. The Google profile screen supports creating a listing and completing simulated verification before connecting reviews.

The campaign editor supports copies, reusable templates, text generation, direct or automated delivery, recipient variables, an optional CTA and consent-checked images. Email previews require sender verification. In a disposable workspace, retrieve the latest message for a specific address with `bash tools/local-campaign-mail.sh <workspace-container-id> <recipient-email>`. The verification link displays a confirmation form. The POST confirms ownership. For a referral campaign, enable rewarded referrals and publish a default intake form. Each eligible recipient receives their own persistent referral URL.

A quarterly plan collects the chosen business line, priority services and communication frequency. Drafts remain editable until approved. Rescheduling updates the underlying queued campaign or social post. The worker records publication from its delivery receipt. Job showcases and Google photo suggestions start with a completed job. A member explicitly confirms publication rights, chooses channels and approves the selected images. Withdrawal removes the hosted rendition and cancels scheduled distribution. Marketing Performance includes opted-in website visits, verified booking receipts, scoped campaign deliveries and first-job invoiced revenue by lead source.

## Provider configuration

| Configuration | Usage |
| --- | --- |
| `FSM_SOCIAL_MODE=production` | Real publishing adapter with the same account and scheduled-post contracts as the local simulator. |
| `FSM_WEB_ORIGIN` | Public HTTPS staff origin. Register its `/marketing/connect` callback with the provider. |
| `FSM_SOCIAL_VAULT_KEY` | Base64-encoded 32-byte key for authenticated encryption of the tenant's social grants. |
| `FSM_META_APP_ID`, `FSM_META_APP_SECRET`, `FSM_META_GRAPH_VERSION` | Meta app with page management, publishing and applicable Instagram permissions. Connect an authorized Facebook Page or linked Instagram professional account. |
| `FSM_GOOGLE_SOCIAL_CLIENT_ID`, `FSM_GOOGLE_SOCIAL_CLIENT_SECRET` | Google OAuth app with Business Profile access. Existing locations must be eligible for merchant management. |
| `FSM_GOOGLE_BUSINESS_MODE=production`, `FSM_GOOGLE_BUSINESS_ACCOUNTS` | Google Business Profile adapter. Tenant-keyed entries with `accountId`, `clientId`, `clientSecret` and `refreshToken` authorize parent-account listing creation and non-OAuth imported location references. Google completes the production verification process. |
| `FSM_GOOGLE_PLACES_API_KEY` | Google Places competitor rating and review-count lookup. |
| `FSM_SOCIAL_MEDIA_ORIGIN`, `FSM_RETENTION_PUBLIC_ORIGIN`, `FSM_SITES_ORIGIN` | Public HTTPS API and sites origins for scoped media delivery, verification, review links and referrals. |
| `FSM_MARKETING_TEXT_PROVIDER` | Select `openai`, `anthropic` or `gemini` and configure the matching `FSM_OPENAI_API_KEY`, `FSM_ANTHROPIC_API_KEY` or `FSM_GEMINI_API_KEY`. The local provider generates deterministic output. |
| `FSM_QUOTE_MESSAGES_MODE=production`, `FSM_QUOTE_MESSAGING_ACCOUNTS` | Tenant-scoped Resend email and Twilio SMS credentials used by retention deliveries. The campaign sender must match the provider's configured email. See the retention delivery configuration. |

## Verification

The runtime suites exercise the staff API, restricted database role and worker delivery contracts. E2E-10 verifies job closure, six-month review throttling, campaign receipt and single-credit invoice accounting. The Studio suite verifies social consent and publishing, draft regeneration, quarterly calendar decisions, review and showcase publication, and source-controlled media. The Campaign suite exercises template reuse, test emails, verified sender ownership, future-only recurring audience matches and personalized referrals. The website suite links an opted-in visitor to the actual request receipt. The marketing and retention browser suites exercise the corresponding staff routes.

Credentialed publication to a live Meta page or Google Business location requires the provider's app approval and an authorized account. The automated tests use stateful local providers and separate mocked production-contract tests.
