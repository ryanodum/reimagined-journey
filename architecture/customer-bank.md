# Saved invoice payments and US bank verification

A verified billing contact can save a card in the Client Hub and use it on a later delivered invoice. Another contact who can open the invoice must supply their own payment method. The customer authorizes the displayed principal and optional tip for each payment. The hosted card setup verifies the same processor customer on return. The same flow applies to UK customers. Automatic collection requires a separate eligible subscription and an active recurring mandate. Staff preview cannot access these operations.

US ACH requires an enabled US Stripe merchant, approved processing limits, a USD invoice and the invoice’s ACH option. Bank login uses Plaid Link with the Auth product. The API checks the public token and selected account against the originating Link session, exchanges the token, retrieves the selected account and removes the temporary Plaid Item. Both bank login and manual entry confirm a Stripe SetupIntent. If Stripe requests microdeposits, the customer verifies the amounts or statement descriptor before using the account. The API stores the acceptance time, processor mandate and method references and the last four digits. Configure `PLAID_CLIENT_ID`, `PLAID_SECRET`, the merchant’s Stripe secret reference and HTTPS `FSM_PORTAL_ORIGIN`. For OAuth institutions, register the same Client Hub return URL in Plaid and `FSM_PLAID_REDIRECT_URI`. Test against Plaid’s sandbox using `FSM_PLAID_ENV=sandbox`.

The Check Scan Lab also requires a paid subscription and an active merchant-specific approval. The platform operator records or revokes that approval using `FSM_BOOTSTRAP_DATABASE_URL` and the following commands.

```sh
node tools/check-scan-enrollment.ts approve TENANT_UUID GATEWAY_UUID PARTNER_APPROVAL_REFERENCE
node tools/check-scan-enrollment.ts revoke TENANT_UUID GATEWAY_UUID
```

The Client Hub’s camera control accepts a single JPEG or PNG up to 5 MB and 12 megapixels. The API verifies the customer session and enrollment before reading the body, normalizes orientation, crops the number band and runs the Tesseract English engine. Install `tesseract-ocr` and the English language data on the API host. The customer reviews and may correct the extracted numbers before authorizing an electronic debit. An unreadable photograph leaves manual entry available. Images and recognized number strings stay in memory while processing. No scan is persisted. A linked method remains revocable if the merchant leaves the Lab.

A customer payment reserves capacity through the common invoice collection domain. The processor receives the reservation identifier as its idempotency key. Signed callbacks reconcile the captured principal and tip. Refund, payout and accounting workers use the resulting ledger entries. Production reconciles actual provider-reported fees. The local bank simulator issues a separate signed fee event for the standard 1% ACH fee, rounded to the nearest cent. The invoice remains credited for the full principal.

A local merchant with a `simulator:` credential exercises Link consent, microdeposits, lockout after three failed attempts, delayed bank settlement and revocation. Local tests use synthetic account details and require no external credentials. Production wire contracts are covered with an injected transport. The browser camera test uses a generated image; live institutional login, physical device cameras and production processor settlement require independent verification.
