# The embed protocol

## What

With `?embed=1&parent=<origin>` the page posts messages to the page framing it.
Only the Viewmux web app uses it today (its session moderation log). It is
separate from the KickPlus extension bridge (`bck-mod`/`bck-feed`, kick.com
only).

## Target origin

`parent` must be an exact origin (https, or http only for localhost/127.0.0.1)
and equal `location.ancestorOrigins[0]` where the browser has it (Chromium,
Safari), else the origin of `document.referrer` (Firefox; the embedder must not
use `no-referrer`). Otherwise nothing is posted.

Every message is posted with that origin as targetOrigin, never `'*'`. Framing
itself is still governed by `FRAME_ANCESTORS`. Receivers must check
`event.origin` equals the BetterChat origin they framed and `event.source` is
that iframe's `contentWindow`, and validate every field.

## Envelope

Every message carries the envelope:

```json
{
  "source": "betterchat",
  "type": "ready | moderation",
  "v": 1
}
```

Messages:
- `ready` (no payload, once at startup before the session starts; silence
  means an older deployment).
- `moderation` with `{ "entry": ... }`.

## Entry table

| Field | Type | Description |
| --- | --- | --- |
| `action` | string | One of: `banned`, `timedOut`, `unbanned`, `timeoutLifted`, `chatCleared`, `deleted`. |
| `target` | string? | Target username. `null` only for `chatCleared`. |
| `moderator` | string? | Moderator username, only when Kick named one. Never present for `deleted` (Kick does not say who deleted a message). |
| `duration` | string? | `timedOut` only, as the core wrote it (e.g. `"10 minutes"`). |
| `text` | string? | `deleted` only. Plain text representation of the message parts: text as-is, emotes as their names, collapsed emote runs as `name ×n`, mentions as `@name`. Untrusted text; never interpret as markup. |

## Derived from

Entries are derived from mod `line` rows and `update {deleted:'deleted'}`,
mirroring Viewmux desktop's mapping so both moderation logs agree.

This depends on the page's settings:
- `showModeration`: when off, no mod lines are emitted by the core.
- `deletedMessages: 'gray'`: under `'remove'` or `'keep'` no deletion entry is
  posted.
- A ban, timeout, or chat clear's per-row deletions are not entries (their
  deletion reason is not `'deleted'`).

## Versioning

`v` goes up when an existing message or field changes meaning or a new `action`
value is added in a way an old receiver would show wrongly; adding an optional
field does not bump `v`. Receivers ignore unknown `type`s and fields, and
messages whose `v` they do not know.
