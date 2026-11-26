# Flagsweep design

## The problem, verified against Flagsmith's source

Flagsmith models a flag's life with `lifecycle_stage`
(`features/feature_lifecycle/services.py`):

| Stage              | Code references | STALE tag | Recent SDK usage | Permanent tag |
| ------------------ | --------------- | --------- | ---------------- | ------------- |
| `new`              | no              | no        | -                | no            |
| `live`             | yes             | no        | -                | no            |
| `stale`            | yes             | yes       | -                | no            |
| `needs_monitoring` | no              | yes       | yes              | no            |
| `to_remove`        | no              | yes       | no               | no            |
| `permanent`        | -               | -         | -                | yes           |

Three gaps stop that lifecycle from working on a self-hosted, open-source
Flagsmith:

1. **Nothing feeds code references unless you use GitHub.** The
   `POST /api/v1/projects/{id}/code-references/` endpoint exists, but the
   only `vcs_provider` is `github`, and the scanner that fills it is a
   regex-based CI job. Without code references every flag is `new`.
2. **Nothing marks a flag stale.** `Project.stale_flags_limit_days` (default 30)
   exists, but the open-source image contains no code that applies a
   `TagType.STALE` tag, and the Tags API makes `type` read-only. On a
   self-hosted instance a flag can never reach `stale`, `needs_monitoring`
   or `to_remove`.
3. **Nothing removes the flag from the code.** Even on Cloud, `stale` is
   a label: a person still has to find every call site, decide which branch
   survives, delete the dead branch and come back to archive the flag.

## What Flagsweep does

```
 scan ──► code references ──► Flagsmith (code-references API, dashboard shows usages)
   │
   ▼
 audit ◄── Flagsmith state: features, feature states per environment,
   │       segment and identity overrides, multivariate weights,
   │       experiments and their results, stale_flags_limit_days
   ▼
 classification per flag: missing · unused · stale · concluded · live · permanent
   │
   ▼
 clean <flag> ──► AST codemod inlines the resolved value, deletes the dead
   │              branch, shows a diff; nothing is written without approval
   ▼
 rescan ──► flag has no code references ──► archive (with approval)
```

### Classification rules

A flag is **stale** only when all of these hold, so removing it cannot change
what any user sees:

- it is referenced in code;
- every environment serves the same `enabled` and the same value;
- no environment has segment overrides or identity overrides;
- no multivariate option has a non-zero weight anywhere;
- no experiment is draft, running or paused on it;
- nothing about it changed for `stale_flags_limit_days` (taken from the
  project, so Flagsweep and Flagsmith agree);
- it is not tagged permanent.

"Last changed" is the newest `updated_at` across all its feature states
(environment, segment and identity level). That works with or without
feature versioning v2, while `last_modified_in_any_environment` is `null`
unless v2 is enabled and the audit log is not always populated.

A flag is **concluded** when an experiment on it has completed, or when its
results give one variation a win probability at or above the configured
threshold (default 0.95). The surviving value is the winner's value.

**missing** (in code, not in Flagsmith or archived) is reported as an error:
it means the code reads a flag that will always be off.

**unused** (in Flagsmith, not in code) is reported separately, because a flag
read by another repository or by a dynamic name may still be live.

### Safety

- References whose flag name can't be resolved statically (for example
  `hasFeature(name)`) are reported as dynamic. Any dynamic reference
  downgrades "unused" to "unverified", because that call could read any flag.
- The codemod rewrites only call shapes it understands and refuses the rest,
  listing each refused site with the reason.
- Flagsweep writes to Flagsmith only when a command was run with
  `--apply`, and asks before archiving.
