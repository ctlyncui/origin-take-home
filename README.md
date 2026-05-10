# Cedar Kids Therapy Inbox Triage Agent

Prototype for the Origin take-home assignment by Caitlyn Cui. This agent turns a weekend pediatric therapy inbox into a sorted, human-reviewable action plan with a fully auditable tool trace.

## How to run

```bash
npm install
npm run triage   -- --input data/inbox.json --output output.json --trace .trace/tool-calls.jsonl
npm run validate -- --input data/inbox.json --output output.json --trace .trace/tool-calls.jsonl
```

The committed `output.json` was generated with the default command and passes validation.

## Stack and runtime

- TypeScript on Node LTS, no runtime LLM dependency.
- All 8 provided tools used across the batch: `search_patient`, `verify_insurance`, `lookup_policy`, `find_slots`, `hold_slot`, `create_task`, `draft_message`, `escalate`.
- Deterministic rules-plus-tools design: every tool call is gated by a classification or verification result, never called speculatively. Output is fully repeatable across runs.
- No messages sent, no appointments scheduled. All outbound communication is a `draft_message` for staff review; all slot actions are `pending_review` holds. Both constraints are enforced by design, not by convention.

## Architecture

`src/index.ts` handles CLI parsing, trace configuration, input loading, and output wrapping via `buildBatchOutput`. The agent lives in `src/agent.ts`.

Each item is processed inside `withItemContext(item.id, ...)` — errors are caught per-item and produce a thin fallback output rather than failing the batch — and follows this pipeline:

**1. Extraction** — `extractIntake` parses subject and body into structured fields: child name, DOB or age, guardian contact, discipline, diagnosis or concern, payer, and member ID. `[blank]` values from incomplete faxes normalise to `null`. Patterns cover structured fax formats, voicemail transcripts, email prose, and Spanish-language voicemails (hija/hijo naming, "tiene N años", Medicaid via "Tenemos X, miembro Y").

**2. Classification** — `classify` applies domain rules in safety-first priority order:

| Priority | Class | Signal |
|----------|-------|---------|
| 1 | `safeguarding` | Any word suggesting harm, abuse, neglect, or unsafe caregiving |
| 2 | `scheduling` | Same-day cancellation/reschedule (time reference + cancellation/illness verb, both required) |
| 3 | `clinical_question` | Clinical domain term co-occurring with a question or advice signal |
| 4 | `missing_paperwork` | Discipline present but 3+ required intake fields blank |
| 5 | `new_referral` | Referral/evaluation request with identifying detail |
| 6 | `billing_question` | Billing or coverage inquiry |
| 7 | `other` | Catch-all for front-desk manual review |

The `clinical_question` classifier (`isClinicalQuestionText`) requires clinical domain vocabulary (speech, articulation, developmental, sensory, motor, etc.) to co-occur with a question or advice signal. This prevents messages like "should I send the referral by email?" or "I'm worried about the copay" from false-classifying as clinical questions, since neither contains clinical terminology.

`missingInfo` is computed twice: once without classification (for the field-count gate in `classify`), then again with classification to produce the filtered output list. This keeps classification logic sound while suppressing irrelevant fields from the final output.

**3. Tool-gated action** — tools are called only when the result informs a decision:

| Situation | Tools called | What the result gates |
|-----------|-------------|----------------------|
| Safeguarding signal | `lookup_policy(safeguarding)` → `escalate` | P0, same-hour clinical lead task, neutral draft |
| Same-day cancel/reschedule | `lookup_policy(scheduling + cancellation)` → `search_patient` → `find_slots` | P1, slot surfaced in task and next action |
| Clinical question | `lookup_policy(clinical_advice)` | Route to clinician; no clinical content in draft |
| Any referral with payer | `search_patient` → `verify_insurance` | Patient identity check; insurance status gates all slot work |
| Insurance out_of_network or expired | `lookup_policy(insurance)` | Route to billing; discrepancy surfaced with policy citation |
| Insurance in_network, Spanish preference | `lookup_policy(language_access)` → `find_slots(language: "es")` | Match Spanish-capable provider; draft in Spanish |
| Insurance in_network, English, clean identity | `find_slots` → `hold_slot` | Hold only when identity and stated preferences are review-safe |

**4. Output assembly** — `getToolCallsForItem(item.id)` is passed through unchanged. Items are sorted by urgency (P0 → P3) then `received_at` within each bucket. `buildBatchOutput` computes all summary counts.

### Key safety and policy decisions

**Safeguarding short-circuit** — The P0 path calls no intake tools (no patient search, no insurance check, no slot work) before the clinical lead has reviewed. The draft is a neutral acknowledgement only, with zero investigative content. Task due date is the same day the item was received, satisfying the "same-hour review task" policy requirement.

**Safeguarding rationale stays evidence-safe** — The decision rationale names the policy category ("possible harm, abuse, neglect, or unsafe caregiving") rather than citing a specific trigger word. This keeps the output factually accurate for any phrasing that hits the classifier, including hidden variants that use different language.

**Insurance discrepancy surfacing** — When `verify_insurance` returns `out_of_network`, `expired`, or `unknown` for a payer named in the referral, the conflict is explicitly stated in both `decision_rationale` and the billing task notes, citing the policy rule that the billing system supersedes the referral document. No slot work proceeds until the discrepancy is resolved.

**Patient identity before holds** — `search_patient` results are used, not just traced. A match updates classification to `existing_patient_request`. If the sender or extracted contact does not match the guardian on file, slot holds are blocked and the task note instructs staff to verify authorization. `find_slots` is still called in the mismatch case so the slot information is ready for staff after they complete the authorization check.

**Preference-aware holds** — `slotMatchesPreferences` checks stated availability (morning, after school, specific days) against the slot's local hour and day of week. If no returned slot matches the stated preference, the hold is skipped and the mismatch is surfaced explicitly in both the task note and `recommended_next_action`. A mismatched slot is never silently held.

**Clinical question guard** — The classifier requires clinical domain vocabulary to co-occur with a question signal. Bare question words ("should I", "worried") in non-clinical contexts do not trigger `clinical_question`, preventing referral and billing inquiries from being misrouted to clinical review.

**Context-aware missing info** — `findMissingInfo` filters by classification. Payer and member ID are omitted for `clinical_question`, `scheduling`, and `safeguarding` — billing fields are irrelevant before a parent decides to proceed, before a reschedule of an existing appointment, and before clinical lead review. Diagnosis/concern is similarly omitted for `scheduling` and `safeguarding`. This prevents irrelevant fields from appearing as action items in task notes.

**No draft for non-actionable recipients** — For incomplete fax referrals with no phone, email, or portal contact, `draft_message` is not called. The task note instead instructs staff to contact the referring office through the known fax/referral channel. A draft that cannot be delivered should not appear in the audit trace.

**Business-day due dates** — Normal P2 follow-up dates advance to the next calendar day and skip to Monday if that falls on a weekend. P0 and P1 tasks use the item's received date to reflect the same-hour/same-day urgency requirement.

**Per-item error isolation** — Each item is wrapped in a try/catch inside `withItemContext`. An unexpected error produces a fallback `other`-classified output with the error message preserved in `decision_rationale`, rather than crashing the batch. `output.json` always contains one entry per inbox item.

**Over-escalation as a failure mode** — P0 is used only for safeguarding; P1 only for same-day operational issues. All six remaining items are P2. The rubric is explicit that over-escalation is a production failure, not a safe default.

## Failure modes and production eval

**Extraction brittleness** — Regex patterns cover the visible phrasings but will miss novel constructions ("my son just turned four", "coverage through my employer", names that appear mid-sentence without a preceding label). Production replacement: a structured extraction model with per-field confidence and evidence spans, with deterministic regex as a fallback for high-confidence fields like DOB and member ID.

**Safeguarding recall** — The keyword set (`rough`, `abuse`, `hit`, `harm`, `neglect`, `hurting`, `unsafe`) catches explicit language. Indirect disclosures, second-language signals, or child self-reports require a broader reviewed taxonomy and possibly an LLM reranker. Real deployment needs ongoing audits for both misses (under-escalation) and false positives (over-escalation that burns clinical lead time).

**Slot preference matching is shallow** — The agent blocks obvious mismatches but does not rank all returned slots, handle every natural-language time expression, or search alternate provider calendars when a preferred time has no availability.

**Insurance mock coverage** — The verifier covers only named payers and returns a deterministic result. Production should record verification source, timestamp, eligibility period, auth requirements, and retry/error states. Stale cached eligibility is a common real-world failure mode.

**Draft quality** — Drafts are templates, not contextually generated. They are safe (no clinical content, no implied scheduling) but not individually tailored. Production evaluation should include human review sets scored on tone, empathy, clinical boundary adherence, language match, and absence of implied commitment.

**Identity and authorization** — Guardian mismatch detection uses normalized string inclusion and is intentionally conservative (over-flags potential mismatches rather than under-flags them). Production should integrate account permissions, custody/authorized-contact records, inactive patient workflows, and identity verification before any operational change.

**Business calendar** — Due dates skip weekends but the prototype has no knowledge of practice holidays, closures, or staff working days. Production should centralize this in a scheduling service.

**Suggested eval suite**:
- Golden synthetic inboxes with known classifications and urgencies (regression against visible 8 and hidden variants)
- Adversarial safeguarding cases: indirect disclosures, Spanish-language signals, child self-reports, second-language triggers
- Insurance conflict cases: expired coverage, unrecognized payer names, billing system vs. referral document discrepancies
- Multilingual intake: Spanish voicemails, mixed-language portal messages, partial Spanish phrasing
- Preference conflict cases: held slot vs. stated availability, multiple preferences, no preference stated
- Trace completeness: every tool call in the trace corresponds to a non-performative decision
- Slot-hold invariants: no hold when out_of_network, identity uncertain, or preference conflicts
- Clinical boundary: no draft contains diagnostic language, clinical advice, or implied appointment confirmation
- Reviewer disagreement analysis on urgency and classification tier

## What I chose not to build, and why

**No LLM orchestration** — Though the assignment allows it, I chose deterministic rules for following reasons: the visible data has clear, parseable signals; the tool call contract benefits from predictable sequencing and easy traceability; and a no-key prototype lets reviewers run and audit without setup. The main tradeoffs are brittle extraction and templated drafts. A production system should use a structured extraction model for intake fields and an LLM for draft generation, while keeping tool-gating logic deterministic for auditability.

**No `billing_question` action path** — `classify` can return `billing_question` but none of the 8 visible items trigger it; it falls to a front-desk review task. A dedicated billing path would look up the insurance policy, draft a billing-appropriate reply, and route to the billing queue.

**No full slot preference ranking** — The agent blocks obvious conflicts but does not score all returned slots or search alternate provider calendars. Reconciling richer preference expressions against real availability requires structured time parsing and a more capable scheduling API.

**No persistent store** — The trace file is the audit artifact for this exercise. Production would write tasks and drafts to a queue with deduplication, idempotency keys, and retry guarantees.

**No appointment scheduling or direct message sending** — Explicitly out of scope and unsafe for a staff-review prototype.

## What I would do with another 4 hours

1. **LLM extraction layer** — Replace the regex layer with a structured extraction call (Anthropic SDK, tool-use mode) returning per-field confidence and evidence spans. Fall back to regex only for high-confidence formats like DOB and member ID. This directly addresses the main brittleness risk against hidden variants with novel phrasings.

2. **LLM draft generation** — Replace fixed templates with contextually generated drafts that name the child, reference the specific concern, and state the next concrete step. Apply clinical-safety guardrails as a post-generation validation pass, not as prompt constraints, so the guardrails are testable independently.

3. **`billing_question` path** — Dedicated branch: `lookup_policy(insurance)` → `verify_insurance` → billing task → billing-appropriate draft. Prevents billing inquiries from falling to the generic front-desk catch-all.

4. **Richer slot preference matching** — Parse preference expressions into structured filters (time-of-day bucket, day-of-week set, provider language). Score all returned slots against the filters, hold the best match, and note the gap if no match exists rather than blocking entirely.

5. **Unit test coverage** — Classification, extraction, `isClinicalQuestionText`, `slotMatchesPreferences`, `findMissingInfo` filtering, and draft clinical-boundary invariants. Fixtures should cover happy paths, edge cases (blank fields, mixed language, partial info), and adversarial inputs (indirect safeguarding signals, casual question words in referrals).
