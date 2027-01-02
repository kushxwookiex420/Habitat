# Android phone layer (Galaxy S26 Ultra)

Habitat is an **additional intelligence and control layer** on a fully functional Samsung phone. It
does not replace Android, does not need root or device-admin, and does not run an always-on service.
Nothing in this document has been installed, packaged or sent.

## 1. Surfaces, cheapest first

| Surface | What it is | Status |
|---|---|---|
| Web cockpit | `/control`, mobile-first, WebGL brain + Control tab | built, runs in any browser |
| Installable web app (PWA) | "Add to Home screen" for `/control`; full-screen, safe-area aware | requires only a manifest + the owner's tap; not packaged |
| Trusted Web Activity wrapper | optional small APK showing the same cockpit full-screen | design only; needs signing and approval |
| Home-screen widget | App Widget + `RemoteViews` | design only; needs a native companion for live data (see §3) |
| Notifications | Android channels mapped to exception severity | prepared in `ax-notification-routing.mjs`; not sent |
| AX hologram | `ax-avatar.mjs` in a cockpit surface | module + renderer built; not rendered on device |

## 2. Preserved Samsung/Android behaviour

- No launcher replacement, no kiosk mode, no device owner, no accessibility-service abuse.
- Habitat never disables Samsung apps, Knox features, updates, or the Play Store.
- The cockpit is a web view/page; back gesture, rotation, split screen and DeX keep working.
- Any future widget is a normal App Widget and can be removed like any other.

## 3. Home-screen widget: what is actually possible

A widget cannot safely hold the Ax command token, and Android widgets cannot run arbitrary web
JavaScript. Two honest options:

1. **Shortcut tile (no native app).** A 1×1 or 2×1 widget that deep-links to
   `/control?tab=control` (and `/control?tab=approvals`). It shows a static Habitat mark and no live
   state. This is shippable with a tiny native module or a PWA shortcut.
2. **Live status widget (native companion).** A small app performs the authenticated fetch (token in
   Android Keystore, never in the widget process), caches the last payload, and pushes it to
   `RemoteViews` on a 15–30 minute WorkManager interval. This is the only way to show real state
   without lying, and it needs an APK, signing and owner approval.

Do not ship a widget that displays a hard-coded "online" light: that is exactly the false-health
problem the cockpit avoids.

## 4. Notification channels (prepared, not sent)

`ax-notification-routing.mjs` classifies exceptions and produces channel/collapse metadata:

| Channel | Importance | Sources |
|---|---|---|
| `habitat_approvals` | high | work waiting for owner approval |
| `habitat_failures` | high | failed tasks, retry exhaustion, recovery failure |
| `habitat_security` | high | auth failures, owner-authorization rejections, invariant stops |
| `habitat_scheduler` | default | scheduler stale, missed ticks, overlap refusal |
| `habitat_digest` | low | completed work and routine status |

Rules: one notification per collapse key (task id / exception kind), no task payload, no credential,
no database identifier, no personal data in the title. The owner tapping a notification deep-links to
the relevant cockpit tab; the app then performs the authenticated read.

Delivery needs a real integration (FCM project + server key, or a local notification from the native
companion). **No message was sent and no FCM project exists.**

## 5. Background, battery and the free staging tier

- Render free instances sleep. A phone polling a sleeping service will time out; the cockpit shows the
  failure instead of a stale success.
- No always-on foreground service, no wake locks, no exact alarms.
- Foreground polling is the existing 15s cockpit refresh, paused when the tab is hidden.
- A future live widget must use WorkManager's minimum interval (15 min) and backoff, accepting that
  status can be up to 15 minutes old; the widget must show "as of <time>".

## 6. AX avatar on the phone

`ax-avatar.mjs` ships a dependency-free 2D canvas renderer. It is driven by
`window.__habitatAvatarState` from the same authenticated payload as the cockpit. If the heartbeat is
missing it renders `offline` — it never implies presence it cannot observe. See
[AX_HOLOGRAM.md](./AX_HOLOGRAM.md) for the state contract, budget and voice limits (ChatGPT's native
voice cannot be intercepted).

## 7. Rollout phases and required approvals

1. **Now (no approval needed):** open `/control` in the phone browser; nothing is installed.
2. **PWA install:** add a manifest and icons, then the owner taps "Add to Home screen". No APK.
3. **TWA/APK:** needs signing keys, a build pipeline, and the owner's explicit approval to install.
4. **Live widget companion:** needs an APK, Keystore-backed token storage, and approval.
5. **Notifications:** needs an FCM project (or companion-local checks), a server credential stored as
   a Sites/deployment secret, and the owner granting notification permission.

Each of 3–5 is a separate owner decision. None is performed by this mission.
