# Fieldwork mobile

The iOS, Android and web clients render the same React Native quote editor. Staff can create a quote for a client and property, edit and reorder proposal sections, upload line and gallery images, choose optional items and Google reviews, save and apply templates, and review the selected price and deposit before an on-site signature. Quote mutations carry the staff session and the expected server revision.

## Native development

Start the local API and its disposable workspace from the repository root with `npm run dev:workspace`. From `apps/mobile`, run `pnpm start` for Metro, `pnpm android` for an Android development build, or `pnpm ios` on macOS with Xcode. The development default API origin is `http://10.0.2.2:4000` on the Android emulator and `http://127.0.0.1:4000` on the iOS simulator. Set `EXPO_PUBLIC_FSM_API_ORIGIN` to the workspace's HTTPS API before building for a physical device. Credentials are stored in the platform Keychain or Keystore.

## Browser simulator

From `apps/mobile`, run `FSM_API_ORIGIN=http://127.0.0.1:4000 pnpm web` to export and serve the simulator. To serve an existing export, use `pnpm serve:web`. Open [the mobile simulator](http://127.0.0.1:3180). Its same-origin proxy exchanges staff credentials for an HttpOnly session cookie. Direct file uploads and authenticated image reads use the quote's server authorization. Set `FSM_EXPO_DIST` for a custom export directory. For a different port set both `FSM_MOBILE_PORT` and `FSM_MOBILE_ORIGIN`. The default listener is loopback-only. A remote simulator requires HTTPS and an explicit origin.

`pnpm typecheck` checks strict TypeScript. `pnpm export` creates web, iOS Hermes and Android Hermes bundles. The Python Playwright smoke at `tests/quote-mobile.py` uses a disposable seeded workspace, including the Avery Morgan client. It expects `FSM_MOBILE_ORIGIN`, `FSM_WEB_ORIGIN` for the staff Next.js app on the same API, `FSM_TEST_TENANT`, `FSM_TEST_EMAIL` and `FSM_TEST_PASSWORD`. Optional `FSM_CHROMIUM` selects a system browser and `FSM_BROWSER_ARTIFACTS` enables screenshots.

For a self-contained run from the repository root, install the Python packages listed in `tests/browser/requirements.txt`, install Chromium, then run `pnpm --filter @fsm/mobile test:browser`. This requires Docker and the root Node/pnpm dependencies. It exports the Expo browser application, starts an isolated copy of the staff Next.js editor and launches a disposable migrated PostgreSQL/Redis/API environment on loopback, seeds temporary credentials, runs the real quote workflow and shuts down the test processes automatically.

The cross-surface check opens the same quote by ID on both screens, verifies the actual line image, gallery and authored text in the staff editor, and saves staff edits while the customer holds the previous mobile preview. Approval of the old revision is rejected. The Expo app reloads the updated scope, clears the old consent, records a new drawing and converts the accepted quote to a job.

## Assigned field day

**Today** opens after sign-in. Open it while connected to load today’s assigned visits, instructions and checklists. The bottom tabs lead to Schedule, Clients, Timesheet and More. More contains Sync and offline, Quotes, language, account switching, and the tools available to the signed-in worker. Opening a visit offline allows notes with photos, checklist answers and signatures, timer events and visit completion. The sync queue retains those operations after restart. A rescheduled or reassigned visit surfaces a conflict for review. Resubmitting against the current visit keeps its original position relative to later queued work.

On iOS and Android, SQLite uses SQLCipher with a device-held key. The file spool encrypts media in chunks and verifies the content hash during upload. The Expo browser simulator runs the same SQLite replay code through WebAssembly and stores files in IndexedDB. The browser's service worker caches the application shell for offline reload. Photos share a 500,000,000-byte budget per signed-in workspace and device. Files referenced by pending work stay on the device until every referencing command is acknowledged.

Run the field-day Chromium test on a disposable PostgreSQL workspace from the repository root with the same Docker, Python Playwright and Chromium prerequisites as the quote test.

```sh
pnpm --filter @fsm/mobile test:field
```

The test disables Chromium's network, reloads offline, stops a timer, attaches a real photo to a note and checklist, completes the visit, reloads again and reconnects. The runtime E2E-06 test additionally checks a dropped post-commit response, a visit-version conflict, duplicate uploads, the storage limit and a successful online simulator charge. All runtime acceptance tests run under `npm run test:core`.

A native build is required for encrypted SQLite, camera access, background visit boundaries and Tap to Pay. Build it with `pnpm --filter @fsm/mobile android` or `pnpm --filter @fsm/mobile ios` after configuring `EXPO_PUBLIC_FSM_API_ORIGIN` for the device. **Location settings** allows a signed-in worker to enable action waypoints and, if permitted by account mode, background visit boundaries. iOS monitors up to 20 regions and Android up to 100. The screen displays the number currently registered. Location events require connectivity. Background events use measured device coordinates to validate a boundary crossing. Manual action waypoints are requested only after the corresponding field command succeeds.

Tap to Pay requires an approved field device and merchant terminal location. Simulator approvals work without hardware. A live intent opens the Stripe Terminal presentation flow on the enrolled phone and refreshes the payment result from the server before showing confirmation.

## Language and crew controls

The mobile app opens in the device language when it is English or Spanish. **Language** switches between the device language, English and Spanish. A signed-in worker's choice persists independently on this installation. Customer names, authored quote terms, form questions, answers and notes retain their original wording. The browser test verifies both a saved Spanish choice and a new Spanish-language device session.

A permitted Plus worker can open **Crew clock** on an assigned visit and select eligible people for clock-in or clock-out. The field-day browser test starts and stops selected timers, enables foreground location, and checks the resulting action waypoints through the authenticated API. Hardware geofence background delivery and contactless card presentation require a native device with the relevant permissions and enrollment.

## Vehicle display

On a signed-in iOS or Android phone, open the field day, enable **Vehicle display** and confirm consent. The head unit lists open visits assigned to that worker today. Directions open the system navigator. Calling looks up the permitted number for the selected visit. An arrival message requires a second tap to confirm the ETA and an active transactional SMS preference. Turning off the display clears its protected device cache. Locking the phone hides the itinerary.

The mobile build includes the local Expo module in `modules/fsm-vehicle`. Apple distribution requires an approved CarPlay Driving Task entitlement and a matching provisioning profile. Android Auto uses the AndroidX Car App POI service and a verified host connection. Run a signed iOS build in Xcode with a CarPlay simulator or compatible vehicle. Run the Android build against Android Auto's Desktop Head Unit or compatible hardware. [Apple CarPlay interface](https://developer.apple.com/documentation/carplay/building-your-apps-initial-carplay-interface) · [Android for Cars testing](https://developer.android.com/training/cars/testing)

`node apps/mobile/tests/vehicle-config.cjs` checks the Expo module registry, automotive service metadata, phone/CarPlay scene declarations and entitlements. The PostgreSQL runtime suite exercises device enrollment, scoped tokens, SMS consent, duplicate commands, signed provider callbacks and revocation. A loopback `FSM_API_ORIGIN` connects the local worker and simulator webhook. Production delivery requires `FSM_VEHICLE_SMS_MODE=production`, an HTTPS `FSM_PUBLIC_WEBHOOK_ORIGIN` and tenant-keyed `FSM_TWILIO_ACCOUNTS` with `accountSid`, `authToken` and `from`.

## Staff invitations

An owner or administrator can invite a worker from **Settings → Team invitations**, selecting English or Spanish for the message and first mobile sign-in. Only an owner can invite a new administrator. Issuing the invitation reserves a seat immediately. Reissuing replaces the invitation link. Deactivation revokes a pending invitation and preserves the billed seat count.

The recipient opens the seven-day link, creates a password or proves their existing Fieldwork password, and enters the invited workspace. A prior identity retains its credentials and accounts. On first mobile sign-in, the invited language becomes the initial preference for that membership. A subsequent language selection persists independently.

Run the full invitation browser check from the repository root with `pnpm --filter @fsm/mobile test:invitation`. The test provisions an isolated workspace, sends a Spanish invitation through the staff UI, opens the simulator message, establishes the new account session, and checks the worker's mobile language and override. `bash tools/local-staff-mail.sh CONTAINER RECIPIENT` retrieves the latest simulator invitation for a known recipient from a disposable local database.

Production uses the existing encrypted outbound mail queue and Resend delivery process. Configure `FSM_WEB_ORIGIN` with the HTTPS staff workspace origin, `FSM_HUB_MAIL_MODE=production`, the 256-bit hexadecimal `FSM_HUB_MAIL_KEY`, `FSM_HUB_FROM_EMAIL` and `RESEND_API_KEY`. The delivery process and runtime roles use the same configuration as Client Hub mail.

### Receipt capture and supplier invoices

Open **Expenses** in the field app or **Job expenses** on a visit. Take or select up to five photos of one receipt. Review the proposed job, supplier, date and amount before approval. In the staff workspace, **Expenses** accepts up to 25 supplier documents and exposes a rotating per-account forwarding address. Each supplier PDF produces its own draft. Other supplier attachments remain available for manual review.

The local worker uses Tesseract (English language data), ImageMagick with HEIF support for iPhone camera originals, and Poppler’s pdfinfo, pdftotext and pdftocairo. Supplier PDFs with no text layer are rendered before recognition. Run `pnpm --filter @fsm/mobile test:receipts` for the camera-roll picker, real OCR, expense approval, staff edit and mobile search. The disposable environment requires the same PostgreSQL, Redis, Chromium and Playwright prerequisites as the field-day test.

Set `FSM_EXPENSE_OCR_MODE=production`, `FSM_AZURE_DOCUMENT_ENDPOINT` and `FSM_AZURE_DOCUMENT_KEY` for the Azure Document Intelligence invoice/receipt models. Set `FSM_EXPENSE_FORWARD_DOMAIN` to your configured inbound domain. Point Postmark's authenticated inbound webhook at `/v1/expenses/inbound` with `FSM_POSTMARK_INBOUND_USER` and `FSM_POSTMARK_INBOUND_PASSWORD`. The simulator posts the same inbound envelope to the authenticated route. Azure credentials and a physical camera are only needed to verify the corresponding external or hardware paths.
