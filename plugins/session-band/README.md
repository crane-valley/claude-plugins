# session-band

Session figures in the band directly above the Claude Code prompt, on the terminal and in the desktop app's Code tab:

![session-band in the desktop app's Code tab](images/session-band.png)

- Cache: time left before the main thread's prompt cache expires. On Claude Code versions that report it, the expiry and TTL come from Claude Code itself (`$.session.usage()`'s `promptCache`); otherwise the row applies the `cacheTtl` option and counts from the start of the last main-thread request that read or wrote the cache, since generation time counts against the cache lifetime. After a session is resumed or forked, the plugin has no request start time, only the time the last response finished (Claude Code's SessionStart field `seconds_since_last_response`), so the restored countdown is an estimate that can run long by up to that response's generation time and is shown followed by the word `estimated` in dim text, for example `4:00  estimated`, until the next main-thread response that reads or writes the cache replaces it with the exact countdown. On resume, a cache Claude Code reports as still alive after more than 5 idle minutes is counted as a `1h` one. When Claude Code reports on resume that the prompt cache has likely expired, the row shows `expired` instead. The countdown turns to the warning color in the last minute with a `5m` TTL or in the last 5 minutes with a `1h` TTL, and stays in that color once expired.
- Session: the session's API-priced cost and how long it has run.
- Limits: each rate-limit window the API reports, with a usage bar and the time to its reset. The plugin names `five_hour` as `5h`, `seven_day` as `7d` and `spend_limit` (a Claude gateway's spend limit) as `Spend`; any other window shows under its raw kind. The row is hidden until the first response of the session reports a reading. Plans billed in usage credits, such as Enterprise seats, report no window on responses; turn on `showCredits` to add their monthly credit spend as `Credits`, which is read when the session starts, so with it the row can show before any response.
- Context: the context window fill, split by the largest categories in `/context`'s colors. The fill is measured against the token count at which auto-compaction runs, and against the model's context window when auto-compaction is off or its threshold is not reported.

While an agent's transcript is on screen (opened from the tasks list), the Cache and Context rows are hidden because an agent has its own cache and context window; Session and Limits stay, since cost and limits cover the whole session.

## Requirements

Function hooks are an early-access Claude Code API that may change between releases without notice. CI tests this plugin on Claude Code 2.1.354. If the band does not appear, update Claude Code; a build where function hooks are still off by default needs `CLAUDE_CODE_ENABLE_FUNCTION_HOOKS=1` in its environment.

## Install

```sh
claude plugin marketplace add crane-valley/claude-plugins
claude plugin install session-band@crane-valley
```

## Options

Set them with `/plugin configure session-band@crane-valley`, in `/config`, or with `--config KEY=VALUE` on `claude plugin install`. Unset options take the defaults below.

| Option | Default | Meaning |
| --- | --- | --- |
| `cacheTtl` | `5m` | The prompt cache TTL your main thread uses (`5m` or `1h`). It is used only before a resumed session's first response and on Claude Code versions that do not report the cache expiry, so a wrong value shows a wrong countdown there. |
| `showCost` | `true` | Show the session's cost. On a subscription this is the API price of the usage, not what you are billed. |
| `showCredits` | `false` | Add the account's monthly usage-credit spend to the Limits row, as Claude Code's `/usage` shows it under Usage credits. The plugin asks the same endpoint with your own login at most every 5 minutes, or sooner after a failed request (30 seconds, doubling back up to 5 minutes). The endpoint is undocumented, so when it changes the row is left out; failed requests keep the last figure for up to 30 minutes. It carries no reset time, so none is shown. It needs a claude.ai login: on Bedrock, Vertex, a gateway or an API key the plugin sends no request and shows no `Credits`. |

## Sharing the band

The band above the prompt is one slot shared by every plugin. session-band appends its rows to whatever the plugins beneath it drew, so other plugins' rows stay visible; a plugin that draws the band without calling `next(e)` hides the ones beneath it.

## License

MIT
