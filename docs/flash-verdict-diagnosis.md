# Quest 7 Flash Angel diagnosis

The live investigation reported **at least five consecutive** DeepSeek Flash Angel threads failing after reading PNGs. Their T3 error activity said exactly

```text
unsupported tool output part type "input_image"; tool messages carry text only
```

The tool returned an image where the provider accepts only text. The turn failed before delivering a usable verdict. A PNG path alone says nothing about the tool's return type. **The sixth attempt remains unclassified.** The original six run records were unavailable for independent inspection here. The count comes from the quest report, and the [fixtures](../deploy/tests/flash-image-failure.ts) are synthetic.

## Where the diagnostic goes

In T3 0.1.18-nightly.20261225.6761, `thread show` calls `cli.thread.latestRunError`. For a failed run it reads the activity view, takes the last item with `type: "error"` and the thread's `latestRunId`, and returns its full text as top-level `error`. The latest message can belong to an earlier run. [Ichor](../src/t3.ts) previously serialized error objects and kept the first 300 characters. Escaping the quotes or cutting off a long prefix can hide this signature. [Recognition](../src/flash-image-failure.ts) precedes that cut. A failed review supplies no verdict even if an earlier message says it passed.

## Compare the six attempts with later reviews

1. In Quest 7 → Agents, collect all six Angel thread links in time order. Record server, model route, reviewed commit, thread ID, run ID and time for each. Keep the original proof and transcripts.
2. On the review host, use `t3 thread show "$ID" --messages 1 --json` for the latest run. For earlier runs use T3's `t3_thread_read` with the thread ID and `view: "activity"`, paging through the relevant run. Match by run ID, record the last error and preceding tool result type, and mark missing evidence unknown. Exclude instructions, ordinary filenames and assistant quotes.
3. Repeat for subsequent short and normal Flash reviews of affected quests. Record independent DOM, layout or pixel checks returned as text and screenshot paths for the owner. Compare counts of exact rejections, other failures, missing or malformed replies and valid verdicts over the recorded attempts. Verify each verdict belongs to a completed run and has the required proof or actionable findings. Check that repeated failures stop within three recovery attempts. Preserve the review requirement throughout.
4. Run `bun deploy/tests/flash-image-failure.ts` on the combined change. The adapter regression cannot establish live delivery or identify the sixth cause.
