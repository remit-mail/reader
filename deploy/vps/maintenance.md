# Reader — one-off maintenance jobs

Companion to the [deployment README](README.md).

## Rescanning pre-upgrade mail

Mail whose body was stored before the classifier examined it stays
`uncategorized`. `POST /accounts/{accountId}/messages/rescan`, or the
`rescan_messages` MCP tool, checks up to ten messages per call with the
category classifier and the spam service. It sets a category only on
`uncategorized` mail and moves nothing unless the call sets `move`.

