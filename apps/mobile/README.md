# Fieldwork mobile

The iOS, Android and web clients render the same React Native quote editor. Staff can create a quote for a client and property, edit and reorder proposal sections, upload line and gallery images, choose optional items and Google reviews, save and apply templates, and review the selected price and deposit before an on-site signature. Quote mutations carry the staff session and the expected server revision.

## Native development

Start the local API and its disposable workspace from the repository root with `npm run dev:workspace`. From `apps/mobile`, run `pnpm start` for Metro, `pnpm android` for an Android development build, or `pnpm ios` on macOS with Xcode. The development default API origin is `http://10.0.2.2:4000` on the Android emulator and `http://127.0.0.1:4000` on the iOS simulator. Set `EXPO_PUBLIC_FSM_API_ORIGIN` to the workspace's HTTPS API before building for a physical device. Credentials are stored in the platform Keychain or Keystore.

## Browser simulator

From `apps/mobile`, run `FSM_API_ORIGIN=http://127.0.0.1:4000 pnpm web` to export and serve the simulator. To serve an existing export, use `pnpm serve:web`. Open [the mobile simulator](http://127.0.0.1:3180). Its same-origin proxy exchanges staff credentials for an HttpOnly session cookie. Direct file uploads and authenticated image reads use the quote's server authorization. Set `FSM_EXPO_DIST` for a custom export directory. For a different port set both `FSM_MOBILE_PORT` and `FSM_MOBILE_ORIGIN`. The default listener is loopback-only. A remote simulator requires HTTPS and an explicit origin.

`pnpm typecheck` checks strict TypeScript. `pnpm export` creates web, iOS Hermes and Android Hermes bundles. The Python Playwright smoke at `tests/quote-mobile.py` uses a disposable seeded workspace, including the Avery Morgan client. It expects `FSM_MOBILE_ORIGIN`, `FSM_WEB_ORIGIN` for the staff Next.js app on the same API, `FSM_TEST_TENANT`, `FSM_TEST_EMAIL` and `FSM_TEST_PASSWORD`. Optional `FSM_CHROMIUM` selects a system browser and `FSM_BROWSER_ARTIFACTS` enables screenshots.

For a self-contained run from the repository root, install the Python packages listed in `tests/browser/requirements.txt`, install Chromium, then run `pnpm --filter @fsm/mobile test:browser`. This requires Docker and the root Node/pnpm dependencies. It exports the Expo browser application, starts an isolated copy of the staff Next.js editor and launches a disposable migrated PostgreSQL/Redis/API environment on loopback, seeds temporary credentials, runs the real quote workflow and shuts down the test processes automatically.

The cross-surface check opens the same quote by ID on both screens, verifies the actual line image, gallery and authored text in the staff editor, and saves staff edits while the customer holds the previous mobile preview. Approval of the old revision is rejected. The Expo app reloads the updated scope, clears the old consent, records a new drawing and converts the accepted quote to a job.
