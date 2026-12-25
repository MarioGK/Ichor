# Notification Count for Quests 1–21 (Before vs. Now)

Measured on live `https://ichor.mariogk.com` (workspace `Ichor`, quests 1..21, 21 quests, 144 messages) using `deploy/push-count.ts`, and reproduced offline without the owner's key using the sanitized event-only snapshot `deploy/fixtures/ichor-q1-21.json` (timestamps, quest states, event kinds/causes, and message metadata only; zero titles, goals, message text, emails, user IDs, URLs, or keys).

## Live run (UTC, exit 0)

```sh
bun deploy/push-count.ts
```

```text
Notifications per device for Ichor (quests 1..21, 21 quests, 144 messages, tz UTC)

Kind                         Before   Now low   Now high
-------------------------- -------- --------- ----------
Ready to finish (push?)           8         0          0
Stuck                             5         0          0
Delivered                        14         0          0
-------------------------- -------- --------- ----------
Total per device                 27         0          0

What cannot be known from the past:
- Old God answers without 'asks': 0 message(s) ended with '?' without an explicit asks flag (0 had asks:true). Now low assumes none of those old '?' messages stopped work; Now high assumes all of them did.
- Quest event history is capped at 400 events per quest (0 of 21 quest(s) hit 400 events; 4 had no recorded events).
- Assumes one owner device not looking at Ichor, quiet hours 22:00-07:00, and 'When something is live' off.
```

## Live run (America/Sao_Paulo, exit 0)

```sh
bun deploy/push-count.ts --tz America/Sao_Paulo
```

```text
Notifications per device for Ichor (quests 1..21, 21 quests, 144 messages, tz America/Sao_Paulo)

Kind                         Before   Now low   Now high
-------------------------- -------- --------- ----------
Ready to finish (push?)           8         0          0
Stuck                             5         1          1
Delivered                        14         0          0
-------------------------- -------- --------- ----------
Total per device                 27         1          1

What cannot be known from the past:
- Old God answers without 'asks': 0 message(s) ended with '?' without an explicit asks flag (0 had asks:true). Now low assumes none of those old '?' messages stopped work; Now high assumes all of them did.
- Quest event history is capped at 400 events per quest (0 of 21 quest(s) hit 400 events; 4 had no recorded events).
- Assumes one owner device not looking at Ichor, quiet hours 22:00-07:00, and 'When something is live' off.
```

## Reproducing without the owner's key

Both commands below produce byte-for-byte identical output to the live runs above:

```sh
bun deploy/push-count.ts --file deploy/fixtures/ichor-q1-21.json
bun deploy/push-count.ts --file deploy/fixtures/ichor-q1-21.json --tz America/Sao_Paulo
```

Why the drop is 27 → 0 (UTC) and 27 → 1 (America/Sao_Paulo):
- All 14 `Delivered` notifications are off by default (`live: false`).
- All 8 `Ready to finish (push?)` waits settled within 2 minutes or during quiet hours (22:00–07:00).
- 4 of 5 `Stuck` events settled within 2 minutes or during quiet hours; Q4 stuck at 00:33 UTC (21:33 America/Sao_Paulo) stayed open 3m45s, giving 1 notification in `America/Sao_Paulo` and 0 in `UTC`.
