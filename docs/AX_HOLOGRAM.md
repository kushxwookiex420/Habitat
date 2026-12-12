# AX holographic presence

AX is the owner-facing presence of the Habitat operating system. The hologram is a **projection of
observed state**, not a character with feelings and not a decoration that moves on a timer. If the
backend cannot be read, AX is visibly unavailable. The module is `ax-avatar.mjs`; the renderer is
`avatarClientSource()`.

## 1. State model

Every mode is derived from facts another module owns. `deriveAvatarState()` takes only those facts and
never invents one.

| Mode | Derived when | Tone | What the UI says |
|---|---|---|---|
| `offline` | control plane unreadable, no presence report, executor not mounted, or no verified heartbeat | bad | `Unavailable: <reason>` / `Disconnected` |
| `degraded` | emergency stop active, heartbeat older than 180s, or scheduler enabled **and** stale | warn | `Stopped: emergency stop is active…`, `Stale: heartbeat stale (900s)` |
| `idle` | connected; paused, asleep, or simply no active work | good/warn | `Paused`, `Asleep`, `Ready` |
| `thinking` | connected **and** at least one real unsettled task | good | `Working: 2 active tasks` |
| `listening` | a real voice session is `active` and in `listening` | good | `Listening` |
| `speaking` | a real voice session is `active` and in `speaking` | good | `Speaking` |

Rules that are enforced in code and tests:

- A missing heartbeat or an unreadable control plane can never render as `idle`.
- `thinking` requires `activeRuns > 0`; there is no decorative "thinking" animation.
- `speaking` requires an active voice session; a voice object that is not active is ignored.
- Emergency stop is `degraded`, not `idle`, and the reason says so.
- A disabled scheduler is not an error; a stale enabled scheduler is.

## 2. Identity

`AVATAR_SEED = 20261206` derives a fixed set of facial proportions (face width/length, jaw, eye
spacing and size, iris radius, brow tilt/lift, nose, mouth, skin lightness, hue pair) with a small LCG.
The same numbers are produced on every device and every session without downloading an asset, so AX
is recognisable. Changing the seed changes AX's face everywhere; treat it as an identity record, not a
tuning knob.

## 3. Rendering

`startAvatar()` paints a layered 2D canvas:

1. receding holographic rings (depth cue, removed under reduced motion),
2. neck/shoulder silhouette,
3. head as a gradient-filled ellipse with a glowing stroke,
4. jaw/chin hologram line,
5. eyes with a radial iris gradient, blinking driven by time, not by a random generator,
6. fixed brows and a single-line nose ridge,
7. a mouth whose opening is `0` at rest and follows real speaking amplitude,
8. optional scanlines and a status caption from `state.reason`.

Why 2D canvas rather than WebGL/Three: no shader compilation, no context-loss recovery, no asset
pipeline, and a per-frame cost that is a few hundred draw calls at most. The existing control center
keeps its WebGL brain; the avatar does not compete for that context.

Performance targets (to be measured on device, not claimed here):

- one canvas, `devicePixelRatio` capped at 2;
- 60 fps target, frame budget under 4 ms on a mid-range GPU;
- no per-frame allocation of large arrays, no image decoding, no network;
- `prefers-reduced-motion` disables rings, scanlines, breathing, saccades and blinking.

## 4. Voice and mouth movement

- The only audio AX may lip-sync is **Habitat's own** TTS output. The cockpit creates an
  `AudioContext` from a real user gesture, routes the TTS element through an `AnalyserNode`, and
  writes a smoothed RMS value (0..1) into `__habitatAvatarState.amplitude`.
- **ChatGPT's native voice interface cannot be intercepted, observed or replaced.** Habitat does not
  claim to lip-sync ChatGPT's voice, and the two voice surfaces are separate.
- Without an analyser (autoplay blocked, no TTS, muted), `amplitude` stays `0`: the mouth is closed
  while `speaking` is still shown only if a real session says so. This is a visual fallback, not a
  claim of audio.
- `listening` is a state reported by the voice session, never inferred from microphone permission.

## 5. Integration with the real cockpit

The renderer is network-free. The page that hosts it owns the data:

```js
// after the existing authenticated poll
const [presence, cockpit] = await Promise.all([
  api("/ax/command/presence"),
  api("/ax/command/cockpit")
]);
window.__habitatAvatarState = {
  mode: avatar.mode,          // deriveAvatarState(...).mode from ax-avatar.mjs (server or client copy)
  reason: avatar.reason,
  amplitude: voiceAmplitude() // 0 unless Habitat TTS is really playing
};
```

On the S26 the Control tab already polls every 15s and re-reads after each mutation. The avatar must
be updated from the **same** payload as the status rows, so it cannot show a fresher or healthier
picture than the text beside it.

## 6. Degradation and accessibility

- `offline` drops colour, stops motion and shows the reason; it never loops an idle animation.
- Flashing is bounded: no state flashes faster than 3 Hz, and the pulse is a slow sine.
- Reduced motion removes rings, scanlines, gaze and blink; the face and caption remain.
- The caption is plain text from `describeState()`; it doubles as the accessible description. A
  screen-reader label should be `describeState(state)`, not "AX is thinking".
- No audio is autoplayed. Voice requires a user gesture, per browser policy.

## 7. Photoreal roadmap (not built)

A realistic human-like face needs a 3D asset pipeline (head mesh + blendshapes or a viseme set),
identity-locked textures, and on-device inference for gaze/blink. That is a separate renderer behind
the same state contract; the state machine and integration above do not change. Until such a renderer
exists, this module ships a stylised holographic face and says so.

## 8. Verification status

- Unit-tested: state mapping for all six modes, deterministic identity, bounded motion, reduced
  motion, and the renderer source contract (no URL, no CDN, no credential, no dynamic eval).
- **Not verified:** actual rendering on a phone, frame timing on the S26, and audio-driven lip-sync
  (no TTS pipeline is wired to an analyser yet). Do not report the hologram as device-proven.
