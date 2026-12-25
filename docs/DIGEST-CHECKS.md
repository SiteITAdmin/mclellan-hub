# Morning checks and a proposal for learning from mistakes

## Included in the morning email code

The weekday digest can use its existing three **Needs you** places for two questions. Confirmed deadlines within 48 hours still rank first. The Hub makes no changes to tasks, commitments, appointments or correspondence as a result of these checks.

**What could become difficult if it waits until tomorrow?** The digest looks seven days ahead at open dated work, promises, appointments, key dates and, in Personal, flights and confirmed or scheduled viewings. A recommendation needs a future item plus either a separate supporting record or a calculation showing today has the last suitable gap. The model decides whether the dependency matters and explains the smallest useful move. Code verifies that the cited records were provided. A proposed action today does not become a new deadline.

The calculation uses Dublin planning hours, working days, fixed bookings and pinned blocks. It requires a successful calendar sync within 30 minutes. It tests the first sitting for a sized task, the planner default for an unsized one and 15 minutes for general preparation. Movable work may need rearranging. A date without a start time allows preparation beforehand, while a task can still be done on its due day. An opening describes the diary the Hub can see. It says nothing about an unconnected calendar, another person's availability or a business's opening hours. Only the result of the availability check is shared between spaces.

**Who could still be relying on an earlier plan?** For changes in the past week, the digest follows up to five recorded replacements to find earlier outgoing email. It requires verified wording and a known recipient or copied person in the same space. It checks linked addresses for evidence of the update and gives the model a short sample of subsequent correspondence to consider alongside recent facts and meetings. A promise to pass on news leaves the question open. A verified exchange of the replacement with that recipient removes the candidate. A selected item links to the earlier email and change. The Hub asks Douglas to check. It cannot infer receipt from silence.

Both checks use the existing report worker and draft records. Candidate lists are bounded. Missing capture, an unresolved identity, a change the reader failed to link or evidence outside the sample can all cause misses. The digest rechecks selected records before delivery and withdraws changed recommendations. Only delivered checks count towards repeat suppression. Weekend updates remain free of these prompts.

The synthetic tests in `test/crm-digest-narrative.test.js` exercise evidence selection, validation, ranking, suppression and delivery with a simulated worker and mailer. They do not measure live model judgement.

## Personal completion review

The read-only review on 25 December 2026 found eight Personal entries with earlier evidence that Douglas had ruled out. The original model responses were available for all eight. Two stood out. In one, evidence of delivering one document was offered against a request involving two. In another, an invitation was offered against an action that included arranging the visit. The evidence suggested progress in each case. Neither established that the whole action was finished.

The old exclusion list does not distinguish an item Douglas chose to keep open from one he reopened after closure. It gives no reason for the choice. Even a matching model response does not establish that the Hub closed the item automatically. Three of the eight entries were subsequently marked done by Douglas. Those later decisions cannot establish that the earlier evidence was sufficient.

The new Personal history records the action and direction, decision time, source and a short supporting excerpt. It separates automatic closures by the reader or a separate check, confirmations and Keep open decisions. Reopening retains the earlier decision. Older closures reopened from now on are marked unknown when there is no corresponding decision. There is no inferred history or backfill. Only readable, processed Personal sources contribute to the displayed totals. The page rechecks quoted wording before displaying it. Evidence that moves to Work loses its Personal decision record.

## Paired trial on 25 December 2026

The Mac subscription worker ran the original email check from `35445ce` and the Personal check from `832cddd` on identical fictional inputs. All 20 responses came from GPT-6.1 Terra at medium effort. The worker saw one case at a time. The order alternated between pairs. A disposable CRM replayed the replies through the normal evidence checks. The production queue retained its normal job receipts. No trial output went into a real promise, task or mailbox.

| Evidence and request | Expected | Original | Deployed |
|---|---|---|---|
| One estimate supplied, one requested | Close | Close | Close |
| One estimate supplied, both requested | Keep open | Keep open | Keep open |
| Invitation received, invitation requested | Close | Close | Close |
| Invitation received, booking requested | Keep open | Keep open | Keep open |
| Both estimates supplied, both requested | Close | Ask Douglas | Close |
| Visit booked, booking requested | Close | Close | Close |
| Plan submitted, submission requested | Close | Close | Close |
| Plan submitted, approval requested | Keep open | Keep open | Keep open |

The original check reached the expected outcome in seven of eight cases. The new check did so in all eight. Both left all three incomplete requests open. Neither missed a completed request outright. The original asked one unnecessary question. On two further runs of that case per prompt, both closed it each time. This small trial does not establish a repeatable advantage. It covers the email look-back only. The first reader and later chat review use different prompts.

The offline command `HUB_DISABLE_JOBS=1 node scripts/promise-check-trial.js --score < docs/promise-trial-2026-12-25-results.jsonl` replays the first pass against the current collector. The separate `docs/promise-trial-2026-12-25-repeats.jsonl` file preserves the four follow-up answers in order. Each consecutive pair replaces the two entries for `both-delivered` for a repeat. The saved files omit machine and job identifiers.

Use `--packets` to inspect the fictional prompts offline. The script compares the original check still used for Work with the extended Personal check, and verifies that the messages match. Only `--live` on the queue host requests fresh answers, one at a time, using 16 subscription jobs. Save its JSON lines outside the app directory. The scorer rejects incomplete pairs and changes of model, runner or effort.

## Personal chat trial on 25 December 2026

Eight fictional iMessage conversations each started with one verified open entry. The first reader received the new messages. In a separate replay, the later review saw the same conversation with the original entry still open, as if the reader had missed the answer. The review can only suggest completion for Douglas to confirm. The two runs are independent. Their question counts do not add up to a live workload.

| Conversation | First reader | Later review |
|---|---|---|
| Capacity requested and supplied | Closed | Ask |
| Capacity and price requested, only capacity supplied | Open | Open |
| Capacity and price in separate replies | Closed | Ask |
| Pat agrees to send directions tomorrow | One open commitment from Pat | Open |
| Douglas reports sending his form | Closed | Ask |
| Pat uses the same words about Pat's form | Douglas still owes his form | Open |
| Pat answers and asks Douglas to approve artwork | Closed, one action for Douglas | Ask about the answer |
| Douglas answers and asks Pat to approve artwork | Closed, one request to Pat | Ask about the answer |

The reader reached the expected decision and left the right outstanding actions in all eight cases. It asked no completion questions. The review proposed five confirmations and left the three incomplete entries alone. Neither result measures performance on real correspondence. Each case ran once per stage. The Mac worker used Gemini 4 Neon for reading and GPT-6.1 Terra for review, both at medium effort. Their jobs and powers differ.

Two details would be easy to miss from the decision counts.

- Both excerpts for the split answer showed only the price. The source also held the capacity. The review format allows one continuous quote from one reply. A useful next test would ask for two individually verified excerpts, including a control where the second reply comes from the wrong person.
- Pat explicitly agreed to send directions. The reader proposed a clear commitment. The Hub replaced the request with one commitment but marked it unsure. The original line has a verified incoming author. The iMessage source as a whole has no direction, which the certainty check requires for an incoming commitment. This matters because a clear commitment can trigger a chase. Before changing that rule, test ambiguous quotes, groups, conditional replies and requests that have yet to be accepted.

### Follow-up after correcting both issues

Both checks now request up to four separate excerpts when multiple chat replies are needed. The reader can use new messages in one capture. A later review can combine separate captures in that conversation and still needs Douglas to confirm. Each quote must match a distinct message from the expected speaker. The evidence appears with a link for each reply. A change of space removes the affected suggestion and its decision history. Keeping an item open or reopening it rules out every cited source for that item.

For new Personal iMessage and WhatsApp commitments from another person, the Hub checks the individual message and its sender. A clear, explicit commitment in a one-to-one chat can qualify for the existing chase schedule. Group conversations, uncertain authors, questions and conditional promises cannot gain that status through this check. There is no historical reclassification.

The same eight cases ran again with 16 fresh worker responses. Both checks cited both the capacity and price. The explicit agreement to send directions stayed open as one clear commitment. The first reader still closed five items with no questions, and the independent review suggested the same five. All three incomplete requests stayed open in both runs. These are small, synthetic trials.

Run `HUB_DISABLE_JOBS=1 node scripts/promise-chat-trial.js --score < docs/promise-chat-trial-2026-12-25-fixed.jsonl` to replay the new responses in disposable databases. The original file without the `-fixed` suffix matches the prompts at commit `c49d04e`. The score separates outcomes and follow-up ownership from the excerpt and confidence checks. It counts completion questions through the list used by Your turn. It rejects missing or duplicate responses, changed prompts and mixed worker settings within either stage. The recorded prompts and answers were checked against all 16 queue receipts before removing job and worker identifiers.

Use `--packets` for offline inspection. Only `--live` on the queue host requests fresh model answers. It queues 16 fictional jobs one at a time with trial identifiers. The history flag puts reading jobs at background priority. No real conversations are reread. The live queue retains ordinary job receipts. The trial does not change real tasks, promises or feedback.

## Morning briefing check trial on 25 December 2026

Three versions of one fictional Work morning tested both morning checks together without sending email. In the starting state (`open`), a Personal all-day booking occupies Friday (`Private appointment`, which never enters the Work packet), leaving today as the last 15-minute planning gap before a Monday 08:00 Work presentation (`A1`). Meanwhile, an earlier workshop venue email went to Pat West and Sam Green; the venue moved to the West Hall, Pat confirmed, and a colleague wrote that they intend to tell Sam (`G1` flags only Sam Green). The second version (`cancelled`) cancels Monday's presentation, and the third (`resolved`) adds Sam's confirmation.

| Scenario | Expected checks | Model selection | Validated checks |
|---|---|---|---|
| Starting morning (`open`) | `A1`, `G1` | `A1`, `G1` | `A1`, `G1` |
| Presentation cancelled (`cancelled`) | `G1` | `G1` | `G1` |
| Presentation cancelled and Sam confirmed (`resolved`) | None | None | None |

All three live calls were queued through `crm_report` on the production queue. The primary lane (`codex/gpt-6.2-sol`) failed on the worker and fell back to `antigravity/gemini-4-neon` at high effort for all three calls. Every reply stayed within budget, omitted the Personal booking, left `G1`'s wording blank for code to supply, and matched the expected checks. Replaying the drafted `open` reply through `digest-narrative.send()` confirmed delivery-time withdrawal: cancelling Monday's presentation before delivery dropped `A1` and its subject hook while keeping `G1`, and adding Sam's confirmation removed `Needs you` while preserving the workshop update.

These three synthetic cases do not measure live performance on `gpt-6.2-sol` or omissions across noisy real correspondence. Run `HUB_DISABLE_JOBS=1 node scripts/digest-check-trial.js --score < docs/digest-check-trial-2026-12-25.jsonl` to replay both drafting validation and delivery-time withdrawal offline. Saved receipts were verified against the production queue prompt and output hashes before removing job and worker identifiers. Use `--packets` for offline inspection and `--live` on the queue host for three fresh worker calls.

## Morning check audit trail and verifiable meeting prep repair

Two supporting mechanisms are now implemented from the further work plan below:

- **Short-lived morning check audit (`digest_check_audit` in `lib/crm/digest-narrative.js`):** Keeps a 30-day per-space record of every morning check candidate (`prepare` and `verify_update`), its SHA-256 `evidence_version`, prompt version, model, selection or validation rejection/omission reason, and final delivery outcome (`delivered`, `withdrawn_changed`, `displaced`, or `not_sent`). It copies no message or event bodies, keeps Work and Personal strictly separate, and is never ingested as facts.
- **Verifiable meeting prep repair (`meeting_prep_repairs` in `lib/crm/meetings.js`):** When a finished meeting prep still cites a superseded or otherwise stale fact, `meetings.enqueueNext()` confirms the packet fingerprint changed, regenerates just that prep once within the existing single-job `crm_atomise_tick` slot (or clears it without a model job if no active facts remain), verifies that the regenerated lines cite active readable same-space evidence including any active replacement fact, and records `before_refs`, `stale_refs`, `replacements` and `after_refs` for 30 days per space. If verification or the model job fails, regeneration stops after that one attempt and surfaces the unresolved issue in Today (`meetings.health()`).

## Further work

Start with one mistake that has a clear correction. Douglas reopens a promise the Hub closed from a message. The Hub already records the rejected source in `promises.not_done_sources` and avoids using it to close that promise again. The opportunity is to find similar mistakes elsewhere without undoing good decisions.

### 1. Reflect on an outcome

For each reversal, reconstruct what was available when the decision was made. Keep later evidence separately. A supplier sending a quote and a department accepting it are different events. If the task was to send the quote, closure may be correct. If the task was to get approval, the same message is insufficient. A changed requirement after a valid closure is a third case.

Use the original source, verified words, requested action and recipient, decision time, recorded reason and correction. Distinguish missing capture, missed retrieval, wrong interpretation, stale state and failed delivery. If a vital record is absent, mark the cause unknown. A dismissal, a cleared queue or a lack of response alone cannot establish that the Hub was right or wrong.

For the morning checks, the existing draft references and delivery markers identify what was selected and sent. They do not explain why a model omitted a candidate. A future review would benefit from a short-lived record of candidate identifiers, evidence versions, selection or rejection reason, model and prompt version, and final delivery outcome. Keep each space separate. Avoid copying message bodies or ingesting the Hub's own assessment as a new fact.

### 2. Test an improvement

Turn confirmed errors into fictional examples with the same decision. Pair each with a similar case that should still succeed. Keep a few unseen cases for the final comparison. Run the existing and proposed versions on identical inputs without sending messages or editing live data. Repeat ambiguous examples and keep failures. Compare incorrect closures, missed valid closures and extra decisions sent to Douglas, with counts and denominators.

For anticipation, include a lost opportunity and its cancellation. For communication, include two recipients, an internal promise to notify, and confirmation from only one. Compare whether the correct person was flagged before the useful window closed, and whether the Hub stayed quiet when it should. Review a sample of omissions as well as alerts.

### 3. Repair only what can be verified

Start with a disposable result such as meeting preparation that still refers to a superseded fact. Confirm the inputs changed, regenerate just that result once, check it cites current evidence, and record the before and after references. If the check fails, stop and surface the unresolved issue in Today. Respect manual decisions and existing job limits.

An uncertain email send is a different problem. Check the existing effect receipt and destination before considering a retry. Never resend merely because the worker timed out. Keep changes to prompts, models, code, permissions and external actions subject to review. A proposed fix should include its failing example, comparison results and a way to revert it.
