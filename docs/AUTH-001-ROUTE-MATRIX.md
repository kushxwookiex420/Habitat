# AUTH-001 route authorization matrix (consolidated)

Generated from the running server (AX_ROUTE_POLICY_PROBE=1), 304 registered routes.
Every row is verified at startup: an unclassified route, or a sensitive route without the proof its
class requires, stops the process with AUTH_ROUTE_POLICY_VIOLATION before it listens.

Classes: public by design | authenticated (owner/paired-device/scheduler/scoped client) | verified owner | internal service identity | disabled.

Counts: authenticated=249, public=40, owner=5, internal=10

A route with `mountedBy` is authenticated by a prefix mount (`protectApiRoutes` / `protectContentRoutes`).

## owner (5)

| Method | Path | Reason | Proof in chain | Mounted by |
|---|---|---|---|---|
| POST | `/ax/missions/:missionId/approve` | verified owner device; command token refused | authenticated + owner check in handler | — |
| POST | `/ax/missions/:missionId/revoke` | verified owner device; command token refused | authenticated + owner check in handler | — |
| POST | `/content/jobs/:id/approve-publish` | irreversible publish approval | owner | /content |
| POST | `/content/jobs/:id/publish` | external publish | owner | /content |
| POST | `/content/jobs/:id/upload-to-inbox` | hands media to an external service | owner | /content |

## internal (10)

| Method | Path | Reason | Proof in chain | Mounted by |
|---|---|---|---|---|
| GET | `/ax/nexus/channel` | AX_NEXUS_TOKEN service identity | internal | — |
| GET | `/ax/nexus/inbox` | AX_NEXUS_TOKEN service identity | internal | — |
| POST | `/ax/nexus/messages/:id/acknowledge` | AX_NEXUS_TOKEN service identity | internal | — |
| POST | `/ax/nexus/messages/:id/complete` | AX_NEXUS_TOKEN service identity | internal | — |
| POST | `/ax/nexus/messages/:id/fail` | AX_NEXUS_TOKEN service identity | internal | — |
| POST | `/ax/nexus/messages/:id/progress` | AX_NEXUS_TOKEN service identity | internal | — |
| POST | `/ax/nexus/messages/ask` | AX_NEXUS_TOKEN service identity | internal | — |
| POST | `/ax/nexus/messages/notify` | AX_NEXUS_TOKEN service identity | internal | — |
| GET | `/ax/nexus/thread/:correlationId` | AX_NEXUS_TOKEN service identity | internal | — |
| POST | `/content/autonomous-run` | scheduler token or content service token | internal | /content |

## authenticated (249)

| Method | Path | Reason | Proof in chain | Mounted by |
|---|---|---|---|---|
| GET | `/auth/tiktok/profile` | outbound TikTok call with the owner token | authenticated | /auth/tiktok/profile |
| GET | `/ax/command/agents` | Ax service token; owner-only actions verify the owner device in the handler | authenticated + owner check in handler | — |
| POST | `/ax/command/agents/delegate` | Ax service token; owner-only actions verify the owner device in the handler | authenticated + owner check in handler | — |
| POST | `/ax/command/agents/restore` | Ax service token; owner-only actions verify the owner device in the handler | authenticated + owner check in handler | — |
| POST | `/ax/command/agents/revoke` | Ax service token; owner-only actions verify the owner device in the handler | authenticated + owner check in handler | — |
| POST | `/ax/command/agents/select` | Ax service token; owner-only actions verify the owner device in the handler | authenticated + owner check in handler | — |
| GET | `/ax/command/device/capabilities` | Ax service token; owner-only actions verify the owner device in the handler | authenticated + owner check in handler | — |
| GET | `/ax/command/device/pairing/audit` | Ax service token; owner-only actions verify the owner device in the handler | authenticated + owner check in handler | — |
| GET | `/ax/command/device/state` | Ax service token; owner-only actions verify the owner device in the handler | authenticated + owner check in handler | — |
| GET | `/ax/command/diagnostics` | Ax service token; owner-only actions verify the owner device in the handler | authenticated + owner check in handler | — |
| GET | `/ax/command/events` | Ax service token; owner-only actions verify the owner device in the handler | authenticated + owner check in handler | — |
| GET | `/ax/command/history` | Ax service token; owner-only actions verify the owner device in the handler | authenticated + owner check in handler | — |
| GET | `/ax/command/memory` | Ax service token; owner-only actions verify the owner device in the handler | authenticated + owner check in handler | — |
| POST | `/ax/command/memory` | Ax service token; owner-only actions verify the owner device in the handler | authenticated + owner check in handler | — |
| GET | `/ax/command/memory/:project/:key` | Ax service token; owner-only actions verify the owner device in the handler | authenticated + owner check in handler | — |
| POST | `/ax/command/memory/:project/:key/delete` | Ax service token; owner-only actions verify the owner device in the handler | authenticated + owner check in handler | — |
| GET | `/ax/command/memory/:project/:key/history` | Ax service token; owner-only actions verify the owner device in the handler | authenticated + owner check in handler | — |
| POST | `/ax/command/memory/import/apply` | Ax service token; owner-only actions verify the owner device in the handler | authenticated + owner check in handler | — |
| POST | `/ax/command/memory/import/preview` | Ax service token; owner-only actions verify the owner device in the handler | authenticated + owner check in handler | — |
| GET | `/ax/command/memory/insights` | Ax service token; owner-only actions verify the owner device in the handler | authenticated + owner check in handler | — |
| POST | `/ax/command/memory/owner` | Ax service token; owner-only actions verify the owner device in the handler | authenticated + owner check in handler | — |
| GET | `/ax/command/memory/search` | Ax service token; owner-only actions verify the owner device in the handler | authenticated + owner check in handler | — |
| GET | `/ax/command/memory/stats` | Ax service token; owner-only actions verify the owner device in the handler | authenticated + owner check in handler | — |
| GET | `/ax/command/messages` | Ax service token; owner-only actions verify the owner device in the handler | authenticated + owner check in handler | — |
| POST | `/ax/command/messages` | Ax service token; owner-only actions verify the owner device in the handler | authenticated + owner check in handler | — |
| GET | `/ax/command/messages/:id` | Ax service token; owner-only actions verify the owner device in the handler | authenticated + owner check in handler | — |
| POST | `/ax/command/messages/:id/answer` | Ax service token; owner-only actions verify the owner device in the handler | authenticated + owner check in handler | — |
| GET | `/ax/command/messages/thread/:correlationId` | Ax service token; owner-only actions verify the owner device in the handler | authenticated + owner check in handler | — |
| GET | `/ax/command/network/approvals` | Ax service token; owner-only actions verify the owner device in the handler | authenticated + owner check in handler | — |
| POST | `/ax/command/network/approvals` | Ax service token; owner-only actions verify the owner device in the handler | authenticated + owner check in handler | — |
| GET | `/ax/command/network/approvals/:id` | Ax service token; owner-only actions verify the owner device in the handler | authenticated + owner check in handler | — |
| POST | `/ax/command/network/approvals/:id/approve` | Ax service token; owner-only actions verify the owner device in the handler | authenticated + owner check in handler | — |
| POST | `/ax/command/network/approvals/:id/deny` | Ax service token; owner-only actions verify the owner device in the handler | authenticated + owner check in handler | — |
| GET | `/ax/command/network/capabilities` | Ax service token; owner-only actions verify the owner device in the handler | authenticated + owner check in handler | — |
| GET | `/ax/command/network/channels` | Ax service token; owner-only actions verify the owner device in the handler | authenticated + owner check in handler | — |
| POST | `/ax/command/network/channels/eligibility` | Ax service token; owner-only actions verify the owner device in the handler | authenticated + owner check in handler | — |
| GET | `/ax/command/network/status` | Ax service token; owner-only actions verify the owner device in the handler | authenticated + owner check in handler | — |
| GET | `/ax/command/network/suppliers` | Ax service token; owner-only actions verify the owner device in the handler | authenticated + owner check in handler | — |
| GET | `/ax/command/network/suppliers/:id` | Ax service token; owner-only actions verify the owner device in the handler | authenticated + owner check in handler | — |
| POST | `/ax/command/network/suppliers/fit` | Ax service token; owner-only actions verify the owner device in the handler | authenticated + owner check in handler | — |
| GET | `/ax/command/network/treasury` | Ax service token; owner-only actions verify the owner device in the handler | authenticated + owner check in handler | — |
| GET | `/ax/command/network/treasury/events` | Ax service token; owner-only actions verify the owner device in the handler | authenticated + owner check in handler | — |
| POST | `/ax/command/network/treasury/events` | Ax service token; owner-only actions verify the owner device in the handler | authenticated + owner check in handler | — |
| GET | `/ax/command/network/treasury/payouts` | Ax service token; owner-only actions verify the owner device in the handler | authenticated + owner check in handler | — |
| POST | `/ax/command/network/treasury/payouts` | Ax service token; owner-only actions verify the owner device in the handler | authenticated + owner check in handler | — |
| GET | `/ax/command/notifications` | Ax service token; owner-only actions verify the owner device in the handler | authenticated + owner check in handler | — |
| POST | `/ax/command/notifications/:id/ack` | Ax service token; owner-only actions verify the owner device in the handler | authenticated + owner check in handler | — |
| GET | `/ax/command/objectives` | Ax service token; owner-only actions verify the owner device in the handler | authenticated + owner check in handler | — |
| POST | `/ax/command/objectives` | Ax service token; owner-only actions verify the owner device in the handler | authenticated + owner check in handler | — |
| GET | `/ax/command/objectives/:id` | Ax service token; owner-only actions verify the owner device in the handler | authenticated + owner check in handler | — |
| POST | `/ax/command/objectives/:id/authorize` | Ax service token; owner-only actions verify the owner device in the handler | authenticated + owner check in handler | — |
| POST | `/ax/command/objectives/:id/cancel` | Ax service token; owner-only actions verify the owner device in the handler | authenticated + owner check in handler | — |
| POST | `/ax/command/objectives/:id/checkpoint` | Ax service token; owner-only actions verify the owner device in the handler | authenticated + owner check in handler | — |
| POST | `/ax/command/objectives/:id/complete` | Ax service token; owner-only actions verify the owner device in the handler | authenticated + owner check in handler | — |
| POST | `/ax/command/objectives/:id/deny` | Ax service token; owner-only actions verify the owner device in the handler | authenticated + owner check in handler | — |
| POST | `/ax/command/objectives/:id/dispatch` | Ax service token; owner-only actions verify the owner device in the handler | authenticated + owner check in handler | — |
| POST | `/ax/command/objectives/:id/evidence` | Ax service token; owner-only actions verify the owner device in the handler | authenticated + owner check in handler | — |
| POST | `/ax/command/objectives/:id/fail` | Ax service token; owner-only actions verify the owner device in the handler | authenticated + owner check in handler | — |
| POST | `/ax/command/objectives/:id/plan` | Ax service token; owner-only actions verify the owner device in the handler | authenticated + owner check in handler | — |
| POST | `/ax/command/objectives/:id/recover` | Ax service token; owner-only actions verify the owner device in the handler | authenticated + owner check in handler | — |
| POST | `/ax/command/objectives/:id/request-approval` | Ax service token; owner-only actions verify the owner device in the handler | authenticated + owner check in handler | — |
| POST | `/ax/command/objectives/:id/start` | Ax service token; owner-only actions verify the owner device in the handler | authenticated + owner check in handler | — |
| POST | `/ax/command/objectives/:id/tasks` | Ax service token; owner-only actions verify the owner device in the handler | authenticated + owner check in handler | — |
| POST | `/ax/command/objectives/:id/understand` | Ax service token; owner-only actions verify the owner device in the handler | authenticated + owner check in handler | — |
| POST | `/ax/command/objectives/:id/verify` | Ax service token; owner-only actions verify the owner device in the handler | authenticated + owner check in handler | — |
| POST | `/ax/command/objectives/:id/work` | Ax service token; owner-only actions verify the owner device in the handler | authenticated + owner check in handler | — |
| POST | `/ax/command/objectives/:id/work/stop` | Ax service token; owner-only actions verify the owner device in the handler | authenticated + owner check in handler | — |
| GET | `/ax/command/presence` | Ax service token; owner-only actions verify the owner device in the handler | authenticated + owner check in handler | — |
| GET | `/ax/command/projects` | Ax service token; owner-only actions verify the owner device in the handler | authenticated + owner check in handler | — |
| GET | `/ax/command/projects/:id` | Ax service token; owner-only actions verify the owner device in the handler | authenticated + owner check in handler | — |
| GET | `/ax/command/provider/gateway` | Ax service token; owner-only actions verify the owner device in the handler | authenticated + owner check in handler | — |
| GET | `/ax/command/providers` | Ax service token; owner-only actions verify the owner device in the handler | authenticated + owner check in handler | — |
| GET | `/ax/command/recovery` | Ax service token; owner-only actions verify the owner device in the handler | authenticated + owner check in handler | — |
| GET | `/ax/command/recovery/incidents` | Ax service token; owner-only actions verify the owner device in the handler | authenticated + owner check in handler | — |
| POST | `/ax/command/recovery/incidents/:id/recover` | Ax service token; owner-only actions verify the owner device in the handler | authenticated + owner check in handler | — |
| POST | `/ax/command/recovery/scan` | Ax service token; owner-only actions verify the owner device in the handler | authenticated + owner check in handler | — |
| GET | `/ax/command/roles` | Ax service token; owner-only actions verify the owner device in the handler | authenticated + owner check in handler | — |
| GET | `/ax/command/runs` | Ax service token; owner-only actions verify the owner device in the handler | authenticated + owner check in handler | — |
| POST | `/ax/command/runs` | Ax service token; owner-only actions verify the owner device in the handler | authenticated + owner check in handler | — |
| GET | `/ax/command/runs/:id` | Ax service token; owner-only actions verify the owner device in the handler | authenticated + owner check in handler | — |
| GET | `/ax/command/scheduler/status` | Ax service token; owner-only actions verify the owner device in the handler | authenticated + owner check in handler | — |
| POST | `/ax/command/scheduler/tick` | Scheduler, bridge or Ax service token; refuses embedded overrun acknowledgement | authenticated; separately claims one durable acknowledgement before execution | — |
| POST | `/ax/command/scheduler/overrun/acknowledge` | Owner-only paired device; scheduler/bridge token; signature and nonce verification | authenticated + owner device, verifier and fail-closed audit; never resolves scheduler or executes | — |
| GET | `/ax/command/security/events` | Ax service token; owner-only actions verify the owner device in the handler | authenticated + owner check in handler | — |
| GET | `/ax/command/security/integrity` | Ax service token; owner-only actions verify the owner device in the handler | authenticated + owner check in handler | — |
| GET | `/ax/command/supervisor` | Ax service token; owner-only actions verify the owner device in the handler | authenticated + owner check in handler | — |
| POST | `/ax/command/supervisor/autonomy` | Ax service token; owner-only actions verify the owner device in the handler | authenticated + owner check in handler | — |
| POST | `/ax/command/supervisor/cycle` | Ax service token; owner-only actions verify the owner device in the handler | authenticated + owner check in handler | — |
| GET | `/ax/command/tasks` | Ax service token; owner-only actions verify the owner device in the handler | authenticated + owner check in handler | — |
| POST | `/ax/command/tasks` | Ax service token; owner-only actions verify the owner device in the handler | authenticated + owner check in handler | — |
| GET | `/ax/command/tasks/:id` | Ax service token; owner-only actions verify the owner device in the handler | authenticated + owner check in handler | — |
| POST | `/ax/command/tasks/:id/approval` | Ax service token; owner-only actions verify the owner device in the handler | authenticated + owner check in handler | — |
| POST | `/ax/command/tasks/:id/approve` | Ax service token; owner-only actions verify the owner device in the handler | authenticated + owner check in handler | — |
| POST | `/ax/command/tasks/:id/cancel` | Ax service token; owner-only actions verify the owner device in the handler | authenticated + owner check in handler | — |
| POST | `/ax/command/tasks/:id/checkpoint` | Ax service token; owner-only actions verify the owner device in the handler | authenticated + owner check in handler | — |
| POST | `/ax/command/tasks/:id/complete` | Ax service token; owner-only actions verify the owner device in the handler | authenticated + owner check in handler | — |
| POST | `/ax/command/tasks/:id/deny` | Ax service token; owner-only actions verify the owner device in the handler | authenticated + owner check in handler | — |
| POST | `/ax/command/tasks/:id/fail` | Ax service token; owner-only actions verify the owner device in the handler | authenticated + owner check in handler | — |
| POST | `/ax/command/tasks/:id/plan` | Ax service token; owner-only actions verify the owner device in the handler | authenticated + owner check in handler | — |
| POST | `/ax/command/tasks/:id/retry` | Ax service token; owner-only actions verify the owner device in the handler | authenticated + owner check in handler | — |
| GET | `/ax/command/tools` | Ax service token; owner-only actions verify the owner device in the handler | authenticated + owner check in handler | — |
| POST | `/ax/device/:deviceId/revoke` | Ax bridge token | authenticated | — |
| POST | `/ax/device/commands` | Ax bridge token | authenticated | — |
| GET | `/ax/device/commands/:id` | Ax bridge token | authenticated | — |
| GET | `/ax/device/devices` | Ax bridge token | authenticated | — |
| POST | `/ax/device/pairings` | Ax bridge token | authenticated | — |
| GET | `/ax/device/screenshots/:id` | Ax bridge token | authenticated | — |
| POST | `/ax/missions` | Ax service token | authenticated | — |
| GET | `/ax/missions/:missionId` | Ax service token | authenticated | — |
| GET | `/ax/missions/:missionId/authorizations` | Ax service token | authenticated | — |
| POST | `/ax/missions/:missionId/run` | Ax service token | authenticated | — |
| GET | `/ax/v1/audit` | scoped gateway client token | authenticated | — |
| GET | `/ax/v1/browser` | scoped gateway client token | authenticated | — |
| POST | `/ax/v1/browser/actions/:id/approve` | scoped gateway client token | authenticated | — |
| GET | `/ax/v1/browser/captures/:captureId/screenshot` | scoped gateway client token | authenticated | — |
| GET | `/ax/v1/browser/history` | scoped gateway client token | authenticated | — |
| POST | `/ax/v1/browser/sessions` | scoped gateway client token | authenticated | — |
| GET | `/ax/v1/browser/sessions/:id` | scoped gateway client token | authenticated | — |
| POST | `/ax/v1/browser/sessions/:id/act` | scoped gateway client token | authenticated | — |
| POST | `/ax/v1/browser/sessions/:id/capture` | scoped gateway client token | authenticated | — |
| POST | `/ax/v1/browser/sessions/:id/close` | scoped gateway client token | authenticated | — |
| POST | `/ax/v1/browser/sessions/:id/navigate` | scoped gateway client token | authenticated | — |
| POST | `/ax/v1/chatgpt/missions` | scoped gateway client token | authenticated | — |
| GET | `/ax/v1/cockpit` | scoped gateway client token | authenticated | — |
| POST | `/ax/v1/consult` | scoped gateway client token | authenticated | — |
| GET | `/ax/v1/consults` | scoped gateway client token | authenticated | — |
| GET | `/ax/v1/consults/:id` | scoped gateway client token | authenticated | — |
| GET | `/ax/v1/heartbeat` | scoped gateway client token | authenticated | — |
| POST | `/ax/v1/heartbeat/ack` | scoped gateway client token | authenticated | — |
| GET | `/ax/v1/missions` | scoped gateway client token | authenticated | — |
| POST | `/ax/v1/missions` | scoped gateway client token | authenticated | — |
| GET | `/ax/v1/missions/:id` | scoped gateway client token | authenticated | — |
| POST | `/ax/v1/missions/:id/decision` | scoped gateway client token | authenticated | — |
| GET | `/ax/v1/opportunities` | scoped gateway client token | authenticated | — |
| POST | `/ax/v1/opportunities` | scoped gateway client token | authenticated | — |
| GET | `/ax/v1/opportunities/:id` | scoped gateway client token | authenticated | — |
| POST | `/ax/v1/opportunities/:id/status` | scoped gateway client token | authenticated | — |
| GET | `/ax/v1/opportunities/summary` | scoped gateway client token | authenticated | — |
| POST | `/ax/v1/recover` | scoped gateway client token | authenticated | — |
| GET | `/ax/v1/session` | scoped gateway client token | authenticated | — |
| POST | `/ax/v1/session` | scoped gateway client token | authenticated | — |
| POST | `/ax/v1/session/checkpoints` | scoped gateway client token | authenticated | — |
| POST | `/ax/v1/session/decisions` | scoped gateway client token | authenticated | — |
| POST | `/ax/v1/session/facts` | scoped gateway client token | authenticated | — |
| GET | `/ax/v1/session/history` | scoped gateway client token | authenticated | — |
| GET | `/ax/v1/status` | scoped gateway client token | authenticated | — |
| GET | `/ax/v1/supervisor` | scoped gateway client token | authenticated | — |
| GET | `/ax/v1/supervisor/incidents` | scoped gateway client token | authenticated | — |
| POST | `/ax/v1/supervisor/scan` | scoped gateway client token | authenticated | — |
| POST | `/ax/v1/supervisor/stop` | scoped gateway client token | authenticated | — |
| GET | `/ax/v1/tasks` | scoped gateway client token | authenticated | — |
| GET | `/ax/v1/tasks/:id` | scoped gateway client token | authenticated | — |
| POST | `/ax/v1/tasks/:id/claim` | scoped gateway client token | authenticated | — |
| POST | `/ax/v1/tasks/:id/complete` | scoped gateway client token | authenticated | — |
| POST | `/ax/v1/tasks/:id/progress` | scoped gateway client token | authenticated | — |
| POST | `/ax/v1/tasks/:id/renew` | scoped gateway client token | authenticated | — |
| POST | `/ax/v1/tasks/claim-next` | scoped gateway client token | authenticated | — |
| GET | `/ax/v1/vision` | scoped gateway client token | authenticated | — |
| GET | `/ax/v1/vision/browser` | scoped gateway client token | authenticated | — |
| GET | `/ax/v1/vision/demos` | scoped gateway client token | authenticated | — |
| GET | `/ax/v1/vision/demos/:id` | scoped gateway client token | authenticated | — |
| GET | `/ax/v1/vision/demos/:id/screenshot` | scoped gateway client token | authenticated | — |
| GET | `/ax/v1/vision/health` | scoped gateway client token | authenticated | — |
| GET | `/ax/v1/vision/leads` | scoped gateway client token | authenticated | — |
| GET | `/ax/v1/vision/proposals` | scoped gateway client token | authenticated | — |
| GET | `/ax/v1/vision/proposals/:slug` | scoped gateway client token | authenticated | — |
| GET | `/ax/v1/workforce` | scoped gateway client token | authenticated | — |
| GET | `/ax/v1/workforce/assignments` | scoped gateway client token | authenticated | — |
| POST | `/ax/v1/workforce/credentials` | scoped gateway client token | authenticated | — |
| POST | `/ax/v1/workforce/credentials/:id/revoke` | scoped gateway client token | authenticated | — |
| POST | `/ax/v1/workforce/credentials/:id/rotate` | scoped gateway client token | authenticated | — |
| GET | `/ax/v1/workforce/health` | scoped gateway client token | authenticated | — |
| POST | `/ax/v1/workforce/leases/:leaseId/release` | scoped gateway client token | authenticated | — |
| POST | `/ax/v1/workforce/leases/:leaseId/renew` | scoped gateway client token | authenticated | — |
| POST | `/ax/v1/workforce/leases/acquire` | scoped gateway client token | authenticated | — |
| GET | `/ax/v1/workforce/missions` | scoped gateway client token | authenticated | — |
| GET | `/ax/v1/workforce/missions/:id` | scoped gateway client token | authenticated | — |
| GET | `/ax/v1/workforce/reassignments` | scoped gateway client token | authenticated | — |
| GET | `/ax/v1/workforce/recovery` | scoped gateway client token | authenticated | — |
| GET | `/ax/v1/workforce/recovery/queue` | scoped gateway client token | authenticated | — |
| GET | `/ax/v1/workforce/uncertain` | scoped gateway client token | authenticated | — |
| GET | `/ax/v1/workforce/uncertain/:key` | scoped gateway client token | authenticated | — |
| POST | `/ax/v1/workforce/uncertain/:key/reconcile` | scoped gateway client token | authenticated | — |
| GET | `/ax/v1/workforce/workers` | scoped gateway client token | authenticated | — |
| POST | `/ax/v1/workforce/workers` | scoped gateway client token | authenticated | — |
| GET | `/ax/v1/workforce/workers/:id` | scoped gateway client token | authenticated | — |
| GET | `/ax/v1/workforce/workers/:id/credentials` | scoped gateway client token | authenticated | — |
| POST | `/ax/v1/workforce/workers/:id/deregister` | scoped gateway client token | authenticated | — |
| POST | `/ax/v1/workforce/workers/:id/heartbeat` | scoped gateway client token | authenticated | — |
| POST | `/bridge/console/claim` | operator session or token | authenticated | — |
| GET | `/bridge/console/dashboard` | operator session or token | authenticated | — |
| GET | `/bridge/console/file` | operator session or token | authenticated | — |
| GET | `/bridge/console/files` | operator session or token | authenticated | — |
| POST | `/bridge/console/pairing` | operator session or token | authenticated | — |
| GET | `/bridge/console/replies` | operator session or token | authenticated | — |
| GET | `/bridge/console/screenshots/:id` | operator session or token | authenticated | — |
| POST | `/bridge/console/send` | operator session or token | authenticated | — |
| GET | `/bridge/console/tasks` | operator session or token | authenticated | — |
| POST | `/bridge/console/tasks` | operator session or token | authenticated | — |
| POST | `/chat` | model + device effects; status branch stays public inside the handler | authenticated | /chat |
| GET | `/content/jobs` | content service token | internal | /content |
| POST | `/content/jobs` | content service token | internal | /content |
| GET | `/content/jobs/:id` | content service token | internal | /content |
| POST | `/content/jobs/:id/analytics` | content service token | internal | /content |
| GET | `/content/jobs/:id/artifact` | content service token | internal | /content |
| POST | `/content/jobs/:id/ax-review` | content service token | internal | /content |
| POST | `/content/jobs/:id/edit` | content service token | internal | /content |
| POST | `/content/jobs/:id/publish-result` | content service token | internal | /content |
| POST | `/content/jobs/:id/publish-status` | content service token | internal | /content |
| POST | `/content/jobs/:id/quality-gate` | content service token | internal | /content |
| POST | `/content/jobs/:id/render` | content service token | internal | /content |
| POST | `/content/jobs/:id/render-loop` | content service token | internal | /content |
| POST | `/content/jobs/:id/render-plan` | content service token | internal | /content |
| POST | `/content/jobs/:id/research` | content service token | internal | /content |
| POST | `/content/jobs/:id/run-next` | content service token | internal | /content |
| POST | `/content/jobs/:id/script` | content service token | internal | /content |
| POST | `/content/publisher/creator-info` | content service token | internal | /content |
| GET | `/content/publisher/status` | content service token | internal | /content |
| GET | `/content/workers` | content service token | internal | /content |
| POST | `/device/commands/:id/result` | paired device token | authenticated | — |
| GET | `/device/commands/next` | paired device token | authenticated | — |
| GET | `/device/habitat` | paired device token | authenticated | — |
| GET | `/device/habitat/file` | paired device token | authenticated | — |
| POST | `/device/habitat/phone` | paired device token | authenticated | — |
| POST | `/device/heartbeat` | paired device token | authenticated | — |
| POST | `/device/screenshots` | paired device token | authenticated | — |
| GET | `/device/status` | device presence; private mount | authenticated | /device/status |
| GET | `/diagnostics/provider` | outbound provider call | authenticated | /diagnostics/provider |
| POST | `/mcp` | scoped gateway client token | authenticated | — |
| POST | `/orchestrate/dropilot` | paid model calls | authenticated | /orchestrate |
| POST | `/orchestrate/vicecity` | paid model calls | authenticated | /orchestrate |
| POST | `/product-demo/clip-plan` | outbound research, download and render | authenticated | /product-demo |
| POST | `/product-demo/render` | outbound research, download and render | authenticated | /product-demo |
| GET | `/product-demo/render/:id/artifact` | outbound research, download and render | authenticated | /product-demo |
| POST | `/product-demo/research` | outbound research, download and render | authenticated | /product-demo |
| GET | `/product-image-video/:id/artifact` | download and render | authenticated | /product-image-video |
| POST | `/product-image-video/render` | download and render | authenticated | /product-image-video |
| POST | `/promotion/plan` | planning compute | authenticated | /promotion |
| GET | `/shopify/audit` | store-wide catalog audit | authenticated | /shopify |
| GET | `/shopify/products` | store catalog with the stored token | authenticated | /shopify |
| GET | `/storage/check` | storage health; private mount | authenticated | /storage/check |
| POST | `/system-check` | model call and task write | authenticated | /system-check |
| GET | `/tasks` | task read | authenticated | /tasks |
| POST | `/tasks` | task write | authenticated | /tasks |
| GET | `/tasks/:id` | task write and read | authenticated | /tasks |
| POST | `/tasks/:id/delegate` | task write and read | authenticated | /tasks |
| POST | `/tasks/:id/retry` | task write and read | authenticated | /tasks |
| POST | `/worker/claude` | paid model call | authenticated | /worker |
| GET | `/workers` | worker inventory; private mount | authenticated | /workers |
| GET | `/workers/:id` | worker detail; private mount | authenticated | /workers |

## public (40)

| Method | Path | Reason | Proof in chain | Mounted by |
|---|---|---|---|---|
| GET | `/` | service banner | — | — |
| GET | `/` | service banner | — | — |
| GET | `/auth/shopify` | OAuth start; state is stored server-side | — | — |
| GET | `/auth/shopify/callback` | OAuth callback; HMAC + state checked | — | — |
| GET | `/auth/shopify/status` | presence booleans for the connect page | — | — |
| GET | `/auth/tiktok` | OAuth start; state is stored server-side | — | — |
| GET | `/auth/tiktok/callback` | OAuth callback; state + cookie checked | — | — |
| GET | `/auth/tiktok/status` | presence booleans for the connect page | — | — |
| GET | `/ax/command/openapi.json` | schema only, no secret | — | — |
| GET | `/ax/v1/chatgpt/openapi.json` | schema only, no secret | — | — |
| POST | `/ax/v1/github/events` | authenticated by the GitHub HMAC, not a bearer | — | — |
| GET | `/ax/v1/openapi.json` | schema only, no secret | — | — |
| GET | `/brain/status` | provider presence booleans, no values | — | — |
| GET | `/bridge/console` | console HTML shell, no data | — | — |
| POST | `/bridge/console/login` | credential exchange | — | — |
| POST | `/bridge/console/logout` | clears the caller's own cookie | — | — |
| GET | `/bridge/console/session` | reports whether the caller is authenticated | — | — |
| GET | `/capabilities` | read-only capability summary | — | — |
| GET | `/continuity` | committed checkpoint text (P3) | — | — |
| GET | `/continuity/status` | checkpoint pointer | — | — |
| GET | `/control` | console shell; data comes from authenticated routes | — | — |
| GET | `/control/app.js` | console shell asset | — | — |
| GET | `/demo` | public marketing page | — | — |
| POST | `/device/pair` | one-time pairing code exchange | — | — |
| GET | `/diagnostics/providers` | provider presence booleans, no call | — | — |
| GET | `/features` | public marketing page | — | — |
| GET | `/health` | readiness and non-sensitive deployment facts | — | — |
| GET | `/privacy` | public legal page | — | — |
| GET | `/product-demo/render/status` | toolchain check only | authenticated | /product-demo |
| GET | `/product-demo/status` | feature description only | authenticated | /product-demo |
| GET | `/product-image-video/status` | toolchain check only | authenticated | /product-image-video |
| GET | `/promotion/status` | feature description only | authenticated | /promotion |
| GET | `/support` | public support page | — | — |
| GET | `/system/autonomy` | redacted autonomy reading (P3) | — | — |
| GET | `/system/status` | redacted status, names only (P3) | — | — |
| GET | `/terms` | public legal page | — | — |
| GET | `/tiktokHneXL520kS7uOGdvMUO1qp4jZQmlfuiE.txt` | domain verification file | — | — |
| GET | `/tiktokHneXL520kS7uOGdvMUO1qp4jZQmlfuiE.txt` | domain verification file | — | — |
| GET | `/workflow` | public marketing page | — | — |
| GET | `/workspace` | public marketing page | — | — |

