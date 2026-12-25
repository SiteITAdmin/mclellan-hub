# Morning checks and a proposal for learning from mistakes

## Included in the morning email code

The weekday digest can use its existing three **Needs you** places for two questions. Confirmed deadlines within 48 hours still rank first. The Hub makes no changes to tasks, commitments, appointments or correspondence as a result of these checks.

**What could become difficult if it waits until tomorrow?** The digest looks seven days ahead at open dated work, promises, appointments, key dates and, in Personal, flights and confirmed or scheduled viewings. A recommendation needs a future item plus either a separate supporting record or a calculation showing today has the last suitable gap. The model decides whether the dependency matters and explains the smallest useful move. Code verifies that the cited records were provided. A proposed action today does not become a new deadline.

The calculation uses Dublin planning hours, working days, fixed bookings and pinned blocks. It requires a successful calendar sync within 30 minutes. It tests the first sitting for a sized task, the planner default for an unsized one and 15 minutes for general preparation. Movable work may need rearranging. A date without a start time allows preparation beforehand, while a task can still be done on its due day. An opening describes the diary the Hub can see. It says nothing about an unconnected calendar, another person's availability or a business's opening hours. Only the result of the availability check is shared between spaces.

**Who could still be relying on an earlier plan?** For changes in the past week, the digest follows up to five recorded replacements to find earlier outgoing email. It requires verified wording and a known recipient or copied person in the same space. It checks linked addresses for evidence of the update and gives the model a short sample of subsequent correspondence to consider alongside recent facts and meetings. A promise to pass on news leaves the question open. A verified exchange of the replacement with that recipient removes the candidate. A selected item links to the earlier email and change. The Hub asks Douglas to check. It cannot infer receipt from silence.

Both checks use the existing report worker and draft records. Candidate lists are bounded. Missing capture, an unresolved identity, a change the reader failed to link or evidence outside the sample can all cause misses. The digest rechecks selected records before delivery and withdraws changed recommendations. Only delivered checks count towards repeat suppression. Weekend updates remain free of these prompts.

The synthetic tests in `test/crm-digest-narrative.test.js` exercise evidence selection, validation, ranking, suppression and delivery with a simulated worker and mailer. They do not measure live model judgement.

## Proposed next step, pending agreement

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

**First trial.** Review a small recent sample of reopened promises in one space, read-only. Report one repeated, evidenced mistake if there is one. If the record is too thin, identify what was missing. If no pattern survives review, stop there. This trial and the learning process above are proposals only.
