# `workload.ui_audit` — control-center UI audit

A deterministic, zero-cost audit of Habitat's **real** control-center page. It renders the page with
the same `renderControlCenter()` the server uses, then inspects the resulting bytes in-process.

- **No browser.** Nothing is launched, no Playwright, no Chromium.
- **No network.** The rendered HTML is the only input; `fetch` is never called.
- **No writes.** Report only: evidence and findings.
- **No cost.** No paid service and no external dependency.

## Input (closed schema)

```json
{ "maxFindings": 10 }
```

`maxFindings` is optional, integer 1–20 (default 10). Any other field is refused with
`input_unknown_field` — a task cannot pass a path, URL or selector.

## Checks

| id | Rule |
|---|---|
| `html_lang` | `<html lang="…">` is present and non-empty |
| `viewport_fit` | viewport meta contains `viewport-fit=cover` |
| `theme_color` | `theme-color` meta is present |
| `document_title` | a non-empty `<title>` |
| `single_h1` | exactly one `<h1>`, with text |
| `no_external_assets` | no `http(s)://` script/style/image/font reference |
| `no_inline_secrets` | no Bearer token, `ax_bridge_…`, `d1_api_token_`, `HABITAT_*_TOKEN=`, private key or JWT shape |
| `labeled_controls` | every `<button>` has text or `aria-label`; every `<input>` has `aria-label(ledby)` or a `<label for>` |
| `touch_targets` | CSS declares a `min-height` of at least 44px |
| `reduced_motion` | a `prefers-reduced-motion: reduce` rule exists |
| `focus_visible` | a `:focus-visible` rule exists |
| `graphics_text_alternative` | a decorative `<canvas aria-hidden="true">` has `aria-describedby` pointing at a real element, or an `sr-only`/`visually-hidden` description exists |

A failed check is a **finding**, not an execution failure. The adapter still returns `ok: true`, a
summary and evidence; only an invalid input, an aborted run or a renderer that threw produce
`ok: false` with blockers.

## Evidence

```
ui:pass:<check-id>
ui:fail:<check-id>
```

`decisions` carries at most `maxFindings` lines of the form `ui:fix:<check-id>:<detail>`.

## Submit it

```json
{
  "objective": "Audit the Habitat control center UI",
  "role": "ax",
  "adapter": "workload.ui_audit",
  "input": { "maxFindings": 10 },
  "idempotencyKey": "workload.ui_audit:v1",
  "priority": 0
}
```

`POST /ax/command/tasks` with the Ax token, exactly like `workload.repo_health`. The deterministic
`idempotencyKey` means a duplicate submission replays the existing task instead of creating a second
one. The task only executes while the supervised runtime is enabled; nothing here enables it.

## Non-goals

- It does not prove real-device rendering, frame rate or touch behaviour. That needs a browser or the
  S26, and is reported separately.
- It does not audit screens rendered by client-side JavaScript after load; it audits the server-sent
  document.
- It does not modify the page or suggest a patch. Findings are review items.
- It performs no external action and has no approval gate because it is `read_only`.
