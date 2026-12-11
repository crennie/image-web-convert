# Architecture

Image Web Convert serves a browser workflow for trusted users. A React Router server delivers the page. One Express process authorizes requests, schedules one encoder child at a time and owns the filesystem records used to recover after a restart.

| View                                                                                                        | What to look for                                                                    |
| ----------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| [System context](static/context.md) and [containers](static/containers.md)                                  | Who uses the service, where code runs and which requests carry a session token      |
| [Deployment](static/deployment.md) and [self-host guide](../self-host.md)                                   | Same-origin proxy, SSR server, API process and storage ownership                    |
| [Domain](static/domain.md) and [data](static/data.md)                                                       | Session lifetime, immutable manifest, file slots and evidence of a committed output |
| [API components](static/components/api.md)                                                                  | Which code admits uploads, runs the encoder, verifies outputs and serves downloads  |
| [Conversion lifecycle](dynamic/process-conversion.md) and [restart recovery](dynamic/recover-conversion.md) | When processing starts, what survives failure and when the API becomes ready        |
| [Constraints](quality/constraints.md) and [quality requirements](quality/requirements.md)                   | Operating limits and where the behavior is tested                                   |

For the rationale behind the single storage owner, backend scheduling and independent file commits, see the [decision records](decisions/). For prioritized changes and measurements against the current implementation, see the [performance and security review](../reviews/performance-and-security.md).
