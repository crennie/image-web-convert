# Architecture

Image Web Convert lets trusted users convert a batch of images and download successful files before their session expires. The private installation runs on one host. An operator can optionally export telemetry to a collector.

The React Router server renders the page. After hydration, the browser holds the bearer token and selected files in memory, submits uploads and polls snapshots. Reloading loses the browser's access to the batch. [SSR entry](../../apps/web/app/entry.server.tsx) · [Session provider](../../libs/ui/src/lib/session/SessionContext.tsx) · [Browser controller](../../apps/web/app/routes/conversion/conversionController.ts)

One Express process owns the storage volume and the conversion queue. It runs one encoder child at a time, publishes each successful file independently and recovers committed results from disk before serving requests. The [HTTP reference](../api.md) documents the requests and responses, and the web and API share the [request and snapshot schemas](../../libs/schemas/src/lib/api/).

| Question                                           | Where to look                                                                                        |
| -------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| How do requests reach the web server and API?      | [Deployment](static/deployment.md) and [self-host setup](../self-host.md)                            |
| How do sessions, operations and file slots relate? | [Domain model](static/domain.md) and [storage layout](static/data.md)                                |
| What happens between file selection and download?  | [Conversion lifecycle](dynamic/process-conversion.md) and [API components](static/components/api.md) |
| Which files survive a crash?                       | [Restart recovery](dynamic/recover-conversion.md)                                                    |
| Where are limits enforced and guarantees tested?   | [Operating constraints](quality/constraints.md) and [quality requirements](quality/requirements.md)  |

## Design decisions

- [ADR-001 — One API process owns the storage root](decisions/ADR-001-use-process-owned-filesystem-runtime.md)
- [ADR-002 — Commit converted files independently](decisions/ADR-002-commit-files-independently.md)
- [ADR-003 — The backend schedules conversions](decisions/ADR-003-backend-owned-conversions.md)
