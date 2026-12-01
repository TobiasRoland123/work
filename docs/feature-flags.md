# Feature flags

Unfinished or staged features are gated behind server-side environment flags defined in `lib/feature-flags.ts`.

Every flag **fails closed**: when unset, empty, or set to any value other than `true` or `1` (case-insensitive), the flag is off.

## Active flags

| Feature | Flag | Default | Scope when off | Scope when on (`true` / `1`) |
| --- | --- | --- | --- | --- |
| Personal attendance dashboard (`My stats`, `/my-stats`) | `FEATURE_MY_STATS` | Off | Hidden in navigation and blocked at `/my-stats` and `getPersonalStats` for employees and managers. Admins keep access. | Shown in navigation and accessible at `/my-stats` for all active workspace members (employees, managers, and admins). |

## Testing both states

- **Flag off (production default)**: leave `FEATURE_MY_STATS` unset (or set `FEATURE_MY_STATS=false`). Employees and managers do not see **My stats** and direct visits to `/my-stats` redirect to `/permission-denied`. Admins still see **My stats** and all other admin features.
- **Flag on (development / test environment)**: set `FEATURE_MY_STATS=true` in `.env.local` or the test environment configuration and restart the server. Employees, managers, and admins can see **My stats** and load `/my-stats`.
