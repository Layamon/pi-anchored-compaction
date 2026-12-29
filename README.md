# Anchored Compaction for Pi

**Keep the correction. Check the job. Look up the log.**

Anchored replaces Pi's compaction step for people who spend many turns in one coding session. It keeps Pi's recent messages intact and gives the assistant a way back to older evidence on the **current branch**. It does not maintain a second transcript database or run a background model.

Consider a build that was started before the context filled up. The user then revoked permission to deploy. The last log says `run-73 running`, and a second tool request has no recorded response. The next useful action is to **check the existing build**, not restart it or deploy. Anchored distinguishes a missing receipt from a failed operation and keeps corrections next to their sources.

**A check you can run on main:** [thirty consecutive synthetic compactions](test/rollup.test.mjs) check that a correction, an open task, a rejected approach and a missing result stay visible. Each round looks up an omitted detail in the original tool result. The test also checks that the checkpoint size levels off under a stable workload. It uses Pi with scripted responses, not a live-model benchmark.

## Install

Tested with Pi 1.12.0 and Node 24. Use Node 22.19 or newer. **Disable any other compaction replacement first.** For the [released npm package](https://www.npmjs.com/package/pi-anchored-compaction/v/0.1.0):

```sh
pi install npm:pi-anchored-compaction@0.1.0
```

Prefer Git? Use `pi install git:github.com/Layamon/pi-anchored-compaction@v0.1.0` **instead**. The [GitHub tag](https://github.com/Layamon/pi-anchored-compaction/tree/v0.1.0) and npm package contain the same extension code. Install only one.

**Rolling checkpoints are on main, not in 0.1.0.** To try them, review a checkout of this branch and run `pi -e "$PWD"` from the checkout instead of installing a release.

Restart Pi or run `/reload` in an idle session. Use `/compact` as usual; automatic compaction follows the same hook. Select a model directly in Pi that can follow JSON instructions. Virtual model routing is not supported. Allow all three recovery tools if you want transport-error recovery. No separate model key, note directory or database is required.

To uninstall, replace `pi install` with `pi remove` in the command you used. Pi loads the TypeScript directly, without a build step.

## How it compares

| Approach | Choose it when… | What Anchored does differently |
| --- | --- | --- |
| [Pi built-in compaction](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/compaction.md) | You want the stock summary and recent tail, with no extra tools. | For eligible tool-heavy histories, Anchored copies visible dialogue instead of asking a model to rewrite it. It links to older results and flags calls with unknown outcomes. It also checks for a changed branch before publishing. |
| [pi-blackhole 0.6.0](https://www.npmjs.com/package/pi-blackhole/v/0.6.0) | You want structural compaction without a model call at cut time, optionally backed by background observations and reflections. | Anchored has **no background model work**. It spends a risk check at the cut instead. This trades some foreground latency for no ongoing memory-worker requests. |
| [pi-session-memory 3.5.0](https://www.npmjs.com/package/pi-session-memory/v/3.5.0) | You also want indexed cross-session search and reusable knowledge. Its current-branch lookup works without a database too. | Anchored combines branch-local lookup with a checked compaction boundary, exact evidence selection and a bounded same-attempt fallback. It deliberately does **not** search other sessions. |

These are design differences, not a speed or cost ranking. An ordinary conversation can cost more to compact than with stock Pi. For a long-running task, compare total requests, what is visible after compaction and what the assistant actually recovers before taking action.

## Rolling checkpoints (main)

A previous extractive checkpoint used to become a quote inside the next one. On a long task, even the list of old log IDs could grow at every cut. Anchored now records character ranges and a checksum alongside the checkpoint, not another copy of its text. With the recovery tools available, the next eligible cut uses those ranges to merge older observations with the new dialogue.

- Identical user messages keep their latest position. Distinct requests and corrections remain in order. Missing tool receipts, review warnings and important evidence travel forward. Equivalent polls can coalesce when the same tool reports the same identified job; an intervening state change matters.
- Recent progress and cues for decisions, unfinished work and measurements stay visible. A review can pin an exact excerpt. Repeated long, identical evidence can point to the first copy without losing the separate source positions. Job observations have their own stricter matching rules.
- A timeout does not pin an entire log. The checkpoint can carry up to 4,096 UTF-16 units of older, routine tool previews and a rolling list of 32 automatic lookup IDs. These limits do not apply to user requirements, explicit reviewer selections or unresolved operations. A plain archive pointer is a clue, not proof that a task was completed. Use `anchored_search` with `listResults: true` to find earlier results, even without a keyword.
- On main, routine timing information from successful, untruncated Codemode command results can retire. An exit failure, job update or explicit selection is not a routine timing. For a repeated `read`, Anchored compares the request and the returned contents and details on this branch. It can use a newer identical excerpt instead of carrying both. Older fixed excerpts may have been selected explicitly. Keep their evidence, but allow shorter labels and shared literals.
- [Two 100-cut tests](test/lifecycle.test.mjs) alternate reads of unchanged files and poll a running job while command timings change. One test accepts every risk check and the other times out every time. They check that the summary size levels off, constraints remain visible and the first log is still searchable. These are scripted SDK tests, not live latency measurements.
- Older extractive checkpoints can be upgraded when their audit and source boundaries match. By default, a checkpoint from another session is opaque. Independent open items, distinct constraints and unverified results can still grow. This is not a fixed-size or lossless memory.

### Full branch copies (optional integration on main)

A trusted host that copies the entire active branch can provide `fullClone` to [`install`](src/integration.ts). It must validate the exact copied prefix, parent and child IDs, and each hop back to the checkpoint owner. A parent filename or a partial export isn't sufficient. Anchored never opens the parent file. An inherited decision is context, not authorization.

An eligible copy can reuse the parent's checked block index. Before a request, the extension estimates room for the prompt, tools, messages and response reserve. If necessary, it prepares a temporary view with shorter source labels and references to identical text. The saved history stays intact. A first prompt that still won't fit is blocked without a model call.

During a tool loop, the temporary view can run out of space before Pi's usage counter reaches its threshold. With automatic compaction enabled, Anchored can then submit a checked checkpoint at the end of the tool batch. Pi keeps the latest calls and results together and continues without replaying the tools. The child owns the new checkpoint. If the copy cannot be verified or no safe cut fits, sending still stops. Check the original branch and the tool results before using `/compact` and continuing.

## What gets kept

- **Tool-heavy context:** if dialogue, mandatory evidence and tail fit with room to shrink, keep the visible dialogue in order. Index eligible tool outputs by entry ID. Preserve signals such as running job IDs, unverified revisions and missing receipts. A single tool-free review can request additional **exact** excerpts or flag uncertainty; it cannot supply replacement prose. This is a heuristic, not lossless compression.
- **Older evidence (main):** with history tools available, recheck the exact source before retiring automatic success timing. Retire routine progress lines from an untruncated, successful shell report only with a retained, versioned conclusion and evidence location. Do this before review, even during repeated timeouts. Explicit keeps are not routine progress. If an indexed summary takes over half the available window, shorten fixed tool labels and share repeated literals without dropping the source keys. A local checkpoint may itself quote an older checkpoint; only exact, branch-checked tool excerpts inside that quotation qualify for shorter labels and literal sharing. This does not import a foreign checkpoint, prove a clone or make missing sources readable. Distinct obligations can still grow.
- **Other context:** draft a summary and check it against the effective sources and retained tail. Split turns can require two drafts. Each review window must cite consecutive source ranges and literal witnesses. At most one repair is attempted before rechecking. A witness proves a string exists, not that its interpretation is right.
- **Before publication:** check the branch, cut, model, available tools, queue and proposed size again. Require the summary to shrink the replaced prefix under both Pi's projected message estimate and a separate UTF-8 size estimate. Reserve room for the tail and runtime independently. Neither estimate is a provider token count. Remove a previous recovery appendix only when its own receipt and boundary match. Later edits to already summarized inputs can stop the next cut rather than silently endorsing stale text.
- **When a call stalls:** calls share up to 90 seconds of model wait time per attempt, not 90 seconds each. Model requests stop waiting by 100 seconds from the start of the attempt. The publication check rejects attempts at or beyond 105 seconds. An eligible extractive cut can recover from recognized transport failures. On main, a timeout while drafting an ordinary summary or checking its first version can also trigger local extraction. Anchored discards the draft, uses the original projection and makes no additional model request. This requires all recovery tools and a safe reduction. It does not bypass a reported gap, repair, cancellation, veto or malformed response. The result is marked conservative, not model-verified. This is not an end-to-end latency guarantee.
- **Optional references (main):** the reviewer gets a list of allowed result IDs from this cut, earlier checked blocks and the retained tail. Tail hints are tied to unchanged observations, not advertised as archived evidence. An unresolvable ID-shaped hint cannot add a citation. With all three recovery tools available, Anchored preserves required excerpts and flags the uncertainty without another model call. Diagnostics include counts, categories and up to eight short fingerprints, not the rejected strings. Invalid required selections, malformed verdicts and explicit vetoes still cancel.

An unsafe or oversized checkpoint is cancelled. If an automatic threshold check fails inside an active tool loop at the context limit, Anchored asks Pi to pause that continuation rather than keep requesting truncated replies. This does not stop external jobs or roll back tools. Check the work and context, run `/compact`, then continue after a successful cut. A manual compact, an explicit cancellation or a pending queue does not trigger this pause.

Automatic repeats of the same failed turn or prefix are suppressed. On upgrade, a previous `unknown deferred source` failure or an eligible ordinary draft timeout may recover under pressure without another model call. The same turn and original prefix must be verifiable; for a failed optional reference, all possible evidence selections must also be recoverable. Inspect the cause and use `/compact` to request a fresh attempt. Cancellation does not guarantee that a task will continue or that a provider is available again. `PI_ANCHORED_PARALLEL=1` opts into overlapping independent draft or review requests on a provider that supports it. The default is serial.

## Recovering a fact

Ask Pi: *“Check the last correction and recover the original build result before proposing a retry.”* The assistant has three read-only tools, not slash commands:

| Tool | Use |
| --- | --- |
| `anchored_work` | Find linked work items by literal text, ID or tag such as `job`, `correction`, `boundary` or `pending`. Links are created on completed turn events, not retroactively for all old sessions. |
| `anchored_search` | Search eligible messages before the latest cut by literal substring or exact ID, newest first. On main, `listResults: true` limits matches to tool and shell results and makes the query optional. Pass `skip` to page through matches. |
| `anchored_read` | Expand a search ticket, optionally at a character `offset`. Tickets expire on edits, navigation, new cuts or reload. Search again when necessary. |

The history tools follow Pi's active branch and effective replacements. Omitted messages, hidden reasoning and raw tool arguments are not searchable records. A previously written summary is **not** a deletion mechanism. A historical statement, even an exact quote, is not new permission.

## Optional local notes

Off by default. To point the user to existing Markdown notes, create an index **outside this repository**. For example, next to a `guides/` directory containing `orchard.md`:

```json
{
  "topics": [
    { "terms": ["orchard", "FRUIT-32"], "pages": ["guides/orchard.md"] }
  ]
}
```

```sh
PI_ANCHORED_INDEX=/absolute/path/to/index.json pi
```

The extension matches the latest task on the branch. A short “continue” can reuse its topic. Only one unambiguous row with existing, relative Markdown paths qualifies. **The extension reads the index and checks file metadata, not page bodies.** It adds a generic lookup hint, never page names, terms or the index location, to the checkpoint. Type `/anchored-notes` in the terminal to list relative paths. It checks again at that time. Missing files, ambiguity, invalid input or a slow lookup yield no reference. No model requests are added. A reference is not evidence, authorization or a reason to omit a fact.

Use a trusted local directory. The index limit is 64 KiB; each row accepts up to 16 literal terms and six Markdown paths. Path components use letters, digits, `_`, `-` and internal dots. Links and parent traversal are not accepted. If you want the agent to read a page, decide separately what you are willing to share with the configured provider.

## Privacy and limits

- The default extension uses Pi's session manager and configured model. **It is not an offline redaction service.** Ordinary review can send visible history, tool outputs, tool-call data and the recent tail to that provider. The extractive path sends selected material. Text already in the conversation is not protected by the local notes setting. Filtering is best effort.
- Checkpoints and work links live in Pi's usual session storage. There is no independent telemetry, upload service, global transcript crawl or cross-session import. If a result is unavailable, check the original source before acting. Searching by a known term is not evidence of automatic recall.
- A trusted wrapper can import `install` from `src/index.ts` instead of loading the default entry. See `src/integration.ts` for the optional evidence and fork-lineage contracts. An evidence adapter can explicitly provide checked passages to the model. Unlike the metadata-only notes feature, this changes the data boundary. No such adapter or knowledge base is bundled.

## Reproduce the checks

Use a checkout of this branch for these commands. The npm package contains the runtime, README and license, not the test fixtures.

```sh
npm ci --ignore-scripts
npm run check
npm test
npm run demo
```

The tests use the Pi SDK, temporary sessions and scripted provider responses. They do not require a model subscription or send prompts. `npm run demo` makes thirty consecutive checkpoints, each with a synthetic long tool result. In every round it checks that the correction, running job and missing receipt remain visible, the obsolete request stays absent, and a detail absent from the checkpoint can be recovered from the first result. The script fails if any assertion fails. This checks the mechanics, not a real model's judgment. The [pressure tests](test/pressure.test.mjs) also inject thirty consecutive provider timeouts, paginate older results and check Pi's first-overflow continuation.

## Feedback

What did Pi need after compaction that the checkpoint left out? [Open an issue](https://github.com/Layamon/pi-anchored-compaction/issues/new) with the Pi version, the next action you expected and a small **synthetic** example. Please don't share private transcripts or logs. If Anchored helps you keep a long task on track, a [GitHub star](https://github.com/Layamon/pi-anchored-compaction) helps others find it.

## License

[MIT](https://github.com/Layamon/pi-anchored-compaction/blob/v0.1.0/LICENSE)
