---
status: accepted
date: 2026-12-27
decision-makers: Kiyoaki Tsurutani
---

# session-band reads cache expiry and auto-compaction threshold from the engine

## Context and Problem Statement

ADR 0001 made the prompt cache TTL an option because the API did not expose it,
so a wrong option showed a warm cache as expired. Separately, the Context row
measured fill against the model's context window, but auto-compaction ran far
earlier.

## Considered Options

- Read `promptCache` from `$.session.usage()`, falling back to `cacheTtl`.
- Infer the TTL only from hook inputs (`cache_ttl` on model switch and
  `prompt_cache_likely_expired` on resume).
- Read `ephemeral_1h_input_tokens` from the transcript file.
- Measure Context against `breakdown.autoCompactThreshold`, falling back to the
  model's window.
- Keep the model's window and add the threshold as a second figure.

## Decision Outcome

Chosen: use `promptCache` (`expiresAt`, `ttl`) from `$.session.usage()` for the
Cache row, and measure the Context row against `breakdown.autoCompactThreshold`.

`promptCache` is present in Claude Code 2.1.350, 2.1.353 and 2.1.354, and absent
from the 2.1.288 API types. The `cacheTtl` option stays as the fallback before
a resumed session's first response and on versions that do not report
`promptCache`. A Cache row dropped by a compaction or a model switch stays
dropped until the next main-thread request, even if the engine still reports an
expiry, because the next request writes a new cache.

Inferring the TTL only from hook inputs (`cache_ttl` on model switch,
`prompt_cache_likely_expired` on resume) was rejected because it leaves most
sessions uncorrected; the resume input is still used for the one case where it
proves a `1h` TTL (a cache still alive after more than 5 idle minutes). Reading
`ephemeral_1h_input_tokens` from the transcript file was rejected because
`$.fs.read` has no range and would read the whole file each time.

For the Context row, fill is measured against `breakdown.autoCompactThreshold`,
falling back to the model's window when auto-compaction is off or its threshold
is not reported. Measured on Claude Code 2.1.354 on 2026-12-27: window
1,000,000, threshold 367,000; recent auto-compactions in local transcripts ran
at 363k to 368k tokens on several occasions, others between 200k and 614k.
Keeping the model's window and adding the threshold as a second figure was
rejected because it makes the row longer and leaves the percentage misleading.

### Consequences

- Good: no TTL setting is needed on current Claude Code versions; the Context
  percentage shows how close auto-compaction is.
- Bad: the model's full window is no longer shown while auto-compaction is on;
  CI type-checks against 2.1.288, so the plugin declares the `promptCache` shape
  itself.
