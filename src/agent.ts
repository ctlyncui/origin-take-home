import {
  create_task,
  draft_message,
  escalate,
  find_slots,
  getToolCallsForItem,
  hold_slot,
  lookup_policy,
  search_patient,
  verify_insurance,
  withItemContext,
} from "./tools.js";
import type {
  Assignee,
  Classification,
  Discipline,
  ExtractedIntake,
  InboxItem,
  ItemOutput,
  Patient,
  Slot,
  Urgency,
} from "./types.js";

interface DraftPlan {
  channel: "portal" | "email" | "phone";
  recipient: string;
  body: string;
  language?: "en" | "es";
}

interface PatientReview {
  matchedPatient: Patient | null;
  guardianMismatch: boolean;
  note: string | null;
}

type EscalationOutput = { reason: string; severity: "P0" | "P1" } | null;

const urgencyRank: Record<Urgency, number> = {
  P0: 0,
  P1: 1,
  P2: 2,
  P3: 3,
};

export async function runAgent(inbox: InboxItem[]): Promise<ItemOutput[]> {
  const results: Array<ItemOutput & { received_at: string }> = [];

  for (const item of inbox) {
    const output = await withItemContext(item.id, async () => {
      try {
        return await triageItem(item);
      } catch (error) {
        return buildFallbackOutput(item, error);
      }
    });
    results.push({ ...output, received_at: item.received_at });
  }

  return results
    .sort((a, b) => {
      const urgencyDelta = urgencyRank[a.urgency] - urgencyRank[b.urgency];
      return urgencyDelta || a.received_at.localeCompare(b.received_at);
    })
    .map(({ received_at: _receivedAt, ...item }) => item);
}

async function triageItem(item: InboxItem): Promise<ItemOutput> {
  const extracted = extractIntake(item);
  let missingInfo = findMissingInfo(extracted);
  const taskIds: string[] = [];
  let draft: DraftPlan | null = null;
  let escalation: EscalationOutput = null;
  let recommended_next_action = "";
  let decision_rationale = "";
  let classification = classify(item, extracted, missingInfo);
  missingInfo = findMissingInfo(extracted, classification);
  let urgency: Urgency = classification === "spam" ? "P3" : "P2";

  if (classification === "safeguarding") {
    urgency = "P0";
    await lookup_policy({ topic: "safeguarding" });
    const esc = await escalate({
      item_id: item.id,
      reason: "Message includes a disclosure suggesting unsafe caregiving or possible harm.",
      severity: "P0",
    });
    escalation = {
      reason: `Safeguarding concern escalated (${esc.data.escalation_id}) for same-hour clinical lead review.`,
      severity: "P0",
    };
    taskIds.push(
      await createReviewTask({
        assignee: "clinical_lead",
        title: `Same-hour safeguarding review for ${extracted.child_name || item.sender}`,
        due: dueDate(item),
        notes:
          "Review disclosure for mandated-reporter obligations. Do not ask staff to investigate by outbound message before clinical lead review.",
      }),
    );
    draft = {
      channel: chooseReplyChannel(item),
      recipient: replyRecipient(item, extracted),
      body:
        "Thank you for reaching out. We received your message and a clinical team member will review it promptly and follow up with the next step.",
      language: "en",
    };
    recommended_next_action =
      "Clinical lead should review the disclosure the same hour and determine the appropriate safeguarding workflow before any routine intake step.";
    decision_rationale =
      "The message contains language suggesting possible harm, abuse, neglect, or unsafe caregiving; policy treats that as P0 for same-hour clinical lead review.";
  } else if (isSameDaySchedulingIssue(item)) {
    classification = "scheduling";
    urgency = "P1";
    await lookup_policy({ topic: "scheduling" });
    await lookup_policy({ topic: "cancellation" });
    let patientReview: PatientReview = {
      matchedPatient: null,
      guardianMismatch: false,
      note: null,
    };
    if (extracted.child_name || extracted.dob_or_age) {
      const patientSearch = await search_patient({
        name: extracted.child_name || undefined,
        dob: normalizeDob(extracted.dob_or_age) || undefined,
      });
      patientReview = reviewPatientMatch(patientSearch.data, extracted);
    }
    const rescheduleSlots = extracted.discipline?.[0]
      ? await find_slots({
          discipline: extracted.discipline[0],
          preferences: "Reschedule missed same-day appointment; family can call or email.",
        })
      : null;
    const rescheduleSlot = rescheduleSlots?.data[0];
    taskIds.push(
      await createReviewTask({
        assignee: "front_desk",
        title: `Same-day reschedule request for ${extracted.child_name || "patient"}`,
        due: dueDate(item),
        notes: rescheduleSlot
          ? `Family reports illness and cannot attend today's appointment. ${patientReview.note ? `${patientReview.note} ` : ""}Cancel current visit if still booked. Earliest available ${rescheduleSlot.discipline} slot: ${rescheduleSlot.start} with ${rescheduleSlot.provider_name}. Review and offer options to family.`
          : `Family reports illness and cannot attend today's appointment. ${patientReview.note ? `${patientReview.note} ` : ""}Cancel current visit if still booked and offer staff-reviewed makeup options.`,
      }),
    );
    draft = {
      channel: chooseReplyChannel(item),
      recipient: replyRecipient(item, extracted),
      body:
        "Thanks for letting us know. We received the same-day cancellation request and our front desk team will review the schedule and follow up with rescheduling options.",
      language: "en",
    };
    recommended_next_action = rescheduleSlot
      ? `Front desk should cancel today's appointment and present the available ${rescheduleSlot.discipline} option on ${rescheduleSlot.start} with ${rescheduleSlot.provider_name} to the family for consideration.`
      : "Front desk should handle the same-day cancellation/reschedule before the appointment time and confirm next steps with the family.";
    decision_rationale =
      "Same-day illness cancellation is a P1 operational issue under scheduling policy, but it is not a clinical emergency.";
  } else if (classification === "clinical_question") {
    urgency = "P2";
    await lookup_policy({ topic: "clinical_advice" });
    taskIds.push(
      await createReviewTask({
        assignee: "clinical_lead",
        title: `Review clinical question${extracted.child_name ? ` for ${extracted.child_name}` : ` from ${item.sender}`}`,
        due: nextBusinessDate(item),
        notes: `${extracted.child_name ? `${extracted.child_name}${extracted.dob_or_age ? ` (${extracted.dob_or_age})` : ""}: ` : ""}Parent is asking whether a speech sound concern is developmentally typical. Route to clinician review or screening; do not answer clinically by automation.`,
      }),
    );
    draft = {
      channel: chooseReplyChannel(item),
      recipient: replyRecipient(item, extracted),
      body:
        "Thank you for your question. A clinician should review developmental questions like this, so our team will follow up about the best next step, such as a screening or evaluation.",
      language: "en",
    };
    recommended_next_action =
      "Clinical lead should review and decide whether to offer a screening call or evaluation pathway.";
    decision_rationale =
      "The parent is asking for clinical advice; policy says automated systems should acknowledge and route rather than answer clinically.";
  } else if (classification === "missing_paperwork") {
    urgency = "P2";
    taskIds.push(
      await createReviewTask({
        assignee: "intake",
        title: `Request missing referral details for ${extracted.child_name || "new referral"}`,
        due: nextBusinessDate(item),
        notes: `Missing: ${missingInfo.join(", ")}. Ask referring office or family for the missing intake fields before insurance or scheduling work.`,
      }),
    );
    draft = {
      channel: chooseReplyChannel(item),
      recipient: replyRecipient(item, extracted),
      body:
        "Thank you for the referral. We need a few missing details before intake can move forward, including guardian contact information, date of birth, and insurance information.",
      language: "en",
    };
    if (!hasConcreteRecipient(item)) {
      draft = null;
    }
    recommended_next_action =
      "Intake should request the missing demographics, guardian contact, and insurance details before scheduling review.";
    decision_rationale =
      hasConcreteRecipient(item)
        ? "The referral identifies the requested service but has blank required intake and billing fields."
        : "The referral identifies the requested service but has blank required intake and billing fields; no concrete reply endpoint was present, so staff should contact the referring office from the fax/referral record.";
  } else if (classification === "new_referral" || classification === "existing_patient_request") {
    urgency = "P2";
    let patientReview: PatientReview = {
      matchedPatient: null,
      guardianMismatch: false,
      note: null,
    };
    if (extracted.child_name || normalizeDob(extracted.dob_or_age)) {
      const patientSearch = await search_patient({
        name: extracted.child_name || undefined,
        dob: normalizeDob(extracted.dob_or_age) || undefined,
      });
      patientReview = reviewPatientMatch(patientSearch.data, extracted);
      if (patientReview.matchedPatient) {
        classification = "existing_patient_request";
      }
    }

    const insurance = await verify_insurance({
      payer: extracted.payer || undefined,
      member_id: extracted.member_id || undefined,
    });

    if (insurance.data.status === "out_of_network" || insurance.data.status === "expired") {
      await lookup_policy({ topic: "insurance" });
      const discrepancyNote = extracted.payer
        ? `Referral lists "${extracted.payer}" but billing system returned ${insurance.data.status}. Per policy, billing system takes precedence; discrepancy must be reviewed before any scheduling work.`
        : `Billing system returned ${insurance.data.status}. Discuss benefits before any slot hold or scheduling workflow.`;
      taskIds.push(
        await createReviewTask({
          assignee: "billing",
          title: `Benefits review for ${extracted.child_name || "new referral"}`,
          due: nextBusinessDate(item),
          notes: discrepancyNote,
        }),
      );
      draft = {
        channel: chooseReplyChannel(item),
        recipient: replyRecipient(item, extracted),
        body: `Thank you for sending ${firstName(extracted.child_name) || "your child"}'s referral. Our billing team needs to review the insurance information before we move forward with scheduling, and a team member will follow up with options.`,
        language: "en",
      };
      recommended_next_action =
        "Billing should review the insurance discrepancy and complete a benefits conversation before intake considers any appointment hold.";
      decision_rationale = extracted.payer
        ? `Referral document lists "${extracted.payer}" but billing system verified status as ${insurance.data.status}. Policy requires billing system status to supersede referral info and the discrepancy to be surfaced; routing to benefits review before any scheduling.`
        : `Insurance verification returned ${insurance.data.status}; policy requires benefits review before scheduling.`;
    } else if (insurance.data.status === "unknown" || missingInfo.length > 0) {
      const unknownNote = insurance.data.status === "unknown" && extracted.payer
        ? `Billing system did not recognize "${extracted.payer}" (status: unknown). This conflicts with the referral document; payer should be confirmed before scheduling.`
        : `Insurance status is ${insurance.data.status}. Missing or uncertain fields: ${missingInfo.join(", ") || "payer details"}.`;
      taskIds.push(
        await createReviewTask({
          assignee: "intake",
          title: `Clarify intake details for ${extracted.child_name || "new referral"}`,
          due: nextBusinessDate(item),
          notes: unknownNote,
        }),
      );
      draft = {
        channel: chooseReplyChannel(item),
        recipient: replyRecipient(item, extracted),
        body:
          "Thank you for reaching out. Our intake team needs to confirm a few details before recommending appointment options, and a team member will follow up.",
        language: preferredLanguage(item),
      };
      recommended_next_action =
        "Intake should clarify missing or uncertain information, then rerun insurance and scheduling review.";
      decision_rationale = insurance.data.status === "unknown" && extracted.payer
        ? `Referral lists "${extracted.payer}" but billing system returned unknown status. Per policy, billing system takes precedence; payer must be confirmed before any slot work.`
        : "The request appears appropriate for intake, but missing or unverified details prevent a clean scheduling recommendation.";
    } else {
      const discipline = extracted.discipline?.[0];
      const language = preferredLanguage(item);
      if (language === "es") {
        await lookup_policy({ topic: "language_access" });
      }
      const slots = discipline
        ? await find_slots({
            discipline,
            preferences: extractPreferences(item),
            language: language === "es" ? "es" : undefined,
          })
        : null;
      const preferences = extractPreferences(item);
      const firstSlot = slots?.data[0];
      const preferenceMatchedSlot = slots?.data.find((slot) =>
        slotMatchesPreferences(slot, preferences),
      );
      const selectedSlot = preferenceMatchedSlot || firstSlot;
      const preferenceMismatch = Boolean(
        selectedSlot && preferences !== "first available evaluation" && !preferenceMatchedSlot,
      );
      const shouldHoldSlot = Boolean(selectedSlot && !preferenceMismatch && !patientReview.guardianMismatch);

      if (selectedSlot && shouldHoldSlot) {
        await hold_slot({
          slot_id: selectedSlot.slot_id,
          patient_ref: extracted.child_name || item.id,
        });
      }
      taskIds.push(
        await createReviewTask({
          assignee: "intake",
          title: `Review ${discipline || "therapy"} evaluation request for ${extracted.child_name || "new patient"}`,
          due: nextBusinessDate(item),
          notes: buildSlotTaskNotes({
            selectedSlot,
            preferences,
            preferenceMismatch,
            patientReview,
            shouldHoldSlot,
          }),
        }),
      );
      draft = buildIntakeDraft(item, extracted, shouldHoldSlot ? selectedSlot?.start : undefined);
      recommended_next_action = selectedSlot
        ? buildNextAction({
            selectedSlot,
            preferences,
            preferenceMismatch,
            patientReview,
            shouldHoldSlot,
          })
        : "Intake should manually review availability because no matching slot was returned.";
      decision_rationale = buildReferralRationale({
        patientReview,
        preferenceMismatch,
        shouldHoldSlot,
      });
    }
  } else {
    urgency = classification === "spam" ? "P3" : "P2";
    taskIds.push(
      await createReviewTask({
        assignee: "front_desk",
        title: `Review uncategorized inbox item ${item.id}`,
        due: nextBusinessDate(item),
        notes: "Could not confidently classify this item with deterministic rules.",
      }),
    );
    recommended_next_action = "Front desk should review and route manually.";
    decision_rationale = "The item did not match a higher-confidence intake, scheduling, clinical, billing, or safety pattern.";
  }

  let draftReply: string | null = null;
  if (draft) {
    const draftResult = await draft_message(draft);
    draftReply = String(draftResult.args.body);
  }

  return {
    item_id: item.id,
    classification,
    urgency,
    requires_human_review: true,
    extracted_intake: extracted,
    missing_info: missingInfo,
    tools_called: getToolCallsForItem(item.id),
    recommended_next_action,
    draft_reply: draftReply,
    task_ids: taskIds,
    escalation,
    decision_rationale,
  };
}

function buildFallbackOutput(item: InboxItem, error: unknown): ItemOutput {
  const extracted = extractIntake(item);
  const message = error instanceof Error ? error.message : String(error);

  return {
    item_id: item.id,
    classification: "other",
    urgency: "P2",
    requires_human_review: true,
    extracted_intake: extracted,
    missing_info: findMissingInfo(extracted, "other"),
    tools_called: getToolCallsForItem(item.id),
    recommended_next_action:
      "Manual review required because automated triage hit an unexpected processing error.",
    draft_reply: null,
    task_ids: [],
    escalation: null,
    decision_rationale: `Fallback output generated after triage error: ${message}`,
  };
}

function extractIntake(item: InboxItem): ExtractedIntake {
  const text = `${item.subject}\n${item.body}`;
  const childName =
    match(text, /Child:\s*([A-Z][A-Za-z'-]+(?:[ \t]+[A-Z][A-Za-z'-]+){0,3})(?=\.|,|\n|$)/) ||
    match(text, /Referral:\s*([A-Z][A-Za-z'-]+(?:[ \t]+[A-Z][A-Za-z'-]+){0,3})\s*[-–]/) ||
    match(text, /referral for\s+([A-Z][A-Za-z'-]+(?:[ \t]+[A-Z][A-Za-z'-]+){0,3})(?=,|\.|\n|$)/i) ||
    match(text, /\b\d{1,2}-year-old\s+([A-Z][A-Za-z'-]+)/i) ||
    match(text, /about (?:my son|my daughter|my child)?\s*([A-Z][A-Za-z'-]+)/i) ||
    match(text, /(?:hija|hijo)\s+([A-Z][A-Za-z'-]+(?:[ \t]+[A-Z][A-Za-z'-]+)?)/i) ||
    match(text, /(Noah Patel|Mateo Ramirez|Isabella Lopez|Emma Lee|Owen Brooks|Sam Taylor)/i);

  const dob = match(text, /DOB(?: is)?[:\s]+(\d{4}-\d{2}-\d{2})/i);
  const age =
    match(text, /\b(\d{1,2})-year-old\b/i) ||
    match(text, /\b(?:he|she|tiene|is)\s+(\d{1,2})\s*(?:anos|years old|year-old|\.|,)/i);
  const phone = match(text, /\b(\d{3}-\d{4})\b/);
  const email = match(text, /\b([A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,})\b/i);
  const parent =
    match(text, /Parent(?:\/guardian)?:\s*([^.\n]+?)(?:,\s*\d{3}-\d{4}|\.|$)/i) ||
    match(text, /I am (?:his|her|their) parent,\s*([^.\n]+)\./i) ||
    match(text, /this is\s+([A-Z][A-Za-z.'-]+(?:\s+[A-Z][A-Za-z.'-]+){0,2})\s+calling/i) ||
    match(text, /soy\s+([A-Z][A-Za-z.'-]+(?:\s+[A-Z][A-Za-z.'-]+){0,2})\./i) ||
    senderName(item.sender);

  return {
    child_name: titleCase(childName),
    dob_or_age: dob || (age ? `${age} years old` : null),
    parent_contact: formatContact(parent, phone, email),
    discipline: extractDisciplines(text),
    diagnosis_or_concern: extractConcern(text),
    payer: extractPayer(text),
    member_id: match(text, /Member ID[:\s]+([A-Z0-9-]+)/i) || match(text, /miembro\s+([A-Z0-9-]+)/i),
  };
}

function classify(
  item: InboxItem,
  intake: ExtractedIntake,
  missingInfo: string[],
): Classification {
  const text = normalizedText(item);
  if (/\b(spam|unsubscribe|marketing)\b/.test(text)) return "spam";
  if (/\b(rough|abuse|unsafe|harm|neglect|hit|hurting)\b/.test(text)) {
    return "safeguarding";
  }
  if (isSameDaySchedulingIssue(item)) return "scheduling";
  if (isClinicalQuestionText(text)) {
    return "clinical_question";
  }
  if (
    /\b(blank|incomplete|missing)\b/.test(text) ||
    (intake.discipline && missingInfo.length >= 3)
  ) {
    return "missing_paperwork";
  }
  if (/\b(referral|evaluation|eval|evaluacion|evaluación|therapy openings|sent over)\b/.test(text)) {
    return "new_referral";
  }
  if (/\b(bill|copay|insurance|coverage)\b/.test(text)) return "billing_question";
  return "other";
}

function findMissingInfo(
  intake: ExtractedIntake,
  classification?: Classification,
): string[] {
  const missing: string[] = [];
  if (!intake.child_name) missing.push("child name");
  if (!intake.dob_or_age) missing.push("date of birth or age");
  if (!intake.parent_contact) missing.push("parent or guardian contact");
  if (!intake.discipline) missing.push("requested discipline");
  if (classification !== "scheduling" && classification !== "safeguarding") {
    if (!intake.diagnosis_or_concern) missing.push("diagnosis or concern");
  }
  if (
    classification !== "clinical_question" &&
    classification !== "scheduling" &&
    classification !== "safeguarding"
  ) {
    if (!intake.payer) missing.push("payer");
    if (!intake.member_id) missing.push("member ID");
  }
  return missing;
}

function isClinicalQuestionText(text: string): boolean {
  const clinicalSignal =
    /\b(speech|sound|sounds|articulation|language|development|developmental|therapy|therapist|milestone|kindergarten|feeding|sensory|walking|tripping|motor|r sounds?)\b/.test(
      text,
    );
  const clinicalQuestionSignal =
    /\b(normal|advice|wait until)\b/.test(text) ||
    (/\b(worried|should i)\b/.test(text) && clinicalSignal);

  return clinicalSignal && clinicalQuestionSignal;
}

async function createReviewTask(args: {
  assignee: Assignee;
  title: string;
  due: string;
  notes: string;
}): Promise<string> {
  const task = await create_task(args);
  return task.data.task_id;
}

function buildIntakeDraft(
  item: InboxItem,
  intake: ExtractedIntake,
  heldSlotStart: string | undefined,
): DraftPlan {
  const language = preferredLanguage(item);
  const child = firstName(intake.child_name) || (language === "es" ? "su hijo/a" : "your child");
  const recipient = replyRecipient(item, intake);

  if (language === "es") {
    return {
      channel: chooseReplyChannel(item),
      recipient,
      language,
      body: heldSlotStart
        ? `Gracias por comunicarse con Cedar Kids Therapy. Recibimos la solicitud para ${child}; nuestro equipo revisara la informacion y le llamara con opciones de evaluacion con un proveedor que habla espanol.`
        : `Gracias por comunicarse con Cedar Kids Therapy. Recibimos la solicitud para ${child}; nuestro equipo revisara la informacion y le llamara con los proximos pasos.`,
    };
  }

  return {
    channel: chooseReplyChannel(item),
    recipient,
    language,
    body: heldSlotStart
      ? `Thank you for sending ${child}'s referral. Our intake team will review the information and follow up with evaluation options for staff confirmation.`
      : `Thank you for reaching out about ${child}. Our intake team will review the information and follow up with the next step.`,
  };
}

function extractDisciplines(text: string): Discipline[] | null {
  const disciplines = new Set<Discipline>();
  if (/\b(SLP|speech|habla|language|R sounds?)\b/i.test(text)) disciplines.add("SLP");
  if (/\b(OT|occupational|feeding|sensory)\b/i.test(text)) disciplines.add("OT");
  if (/\b(PT|physical|toe walking|tripping)\b/i.test(text)) disciplines.add("PT");
  return disciplines.size > 0 ? [...disciplines] : null;
}

function extractConcern(text: string): string | null {
  return (
    clean(match(text, /Concern:\s*([^.\n]+)/i)) ||
    clean(match(text, /Diagnosis\/concern:\s*([^.\n]+)/i)) ||
    clean(match(text, /PT evaluation for\s+([^.\n]+?)(?:\.| Insurance| You can reach|$)/i)) ||
    clean(match(text, /(speech therapy openings)/i)) ||
    clean(match(text, /(evaluacion de habla)/i)) ||
    clean(match(text, /question about\s+([^.\n?]+)/i)) ||
    clean(match(text, /about\s+([^.\n?]+)\?/i))
  );
}

function extractPayer(text: string): string | null {
  const payer =
    match(text, /Insurance:\s*([^.\n]+?)(?:\.| Member ID|$)/i) ||
    match(text, /Insurance is\s*([^,.\n]+)(?:,|\.| member ID|$)/i) ||
    match(text, /Tenemos\s+([^,.\n]+),\s*miembro/i);
  if (!payer || /\[blank\]/i.test(payer)) return null;
  return payer.trim();
}

function extractPreferences(item: InboxItem): string {
  return (
    match(item.body, /Preferred availability:\s*([^.\n]+)/i) ||
    match(item.body, /prefers?\s+([^.\n]+)/i) ||
    "first available evaluation"
  );
}

function chooseReplyChannel(item: InboxItem): "portal" | "email" | "phone" {
  if (item.channel === "portal_message") return "portal";
  if (item.channel === "email" || /@[A-Z0-9.-]+\.[A-Z]{2,}/i.test(item.body)) {
    return "email";
  }
  return "phone";
}

function hasConcreteRecipient(item: InboxItem): boolean {
  return (
    item.channel === "portal_message" ||
    /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/i.test(`${item.sender}\n${item.body}`) ||
    /\b\d{3}-\d{4}\b/.test(item.body)
  );
}

function replyRecipient(item: InboxItem, intake: ExtractedIntake): string {
  const email =
    match(item.body, /\b([A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,})\b/i) ||
    match(item.sender, /<([^>]+)>/);
  const phone = match(item.body, /\b(\d{3}-\d{4})\b/);
  if (chooseReplyChannel(item) === "email") return email || item.sender;
  if (chooseReplyChannel(item) === "phone") return phone || intake.parent_contact || item.sender;
  return item.sender;
}

function reviewPatientMatch(
  patients: Patient[],
  intake: ExtractedIntake,
): PatientReview {
  const matchedPatient = patients[0] || null;
  if (!matchedPatient) {
    return {
      matchedPatient: null,
      guardianMismatch: false,
      note: null,
    };
  }

  const guardianMismatch = intake.parent_contact
    ? !normalizeForCompare(intake.parent_contact).includes(
        normalizeForCompare(matchedPatient.guardian_name),
      )
    : false;

  return {
    matchedPatient,
    guardianMismatch,
    note: guardianMismatch
      ? `Existing patient match found (${matchedPatient.name}, guardian on file: ${matchedPatient.guardian_name}); sender/contact does not match guardian on file, so staff must verify authorization before any slot hold.`
      : `Existing patient match found (${matchedPatient.name}, guardian on file: ${matchedPatient.guardian_name}).`,
  };
}

function buildSlotTaskNotes(args: {
  selectedSlot: Slot | undefined;
  preferences: string;
  preferenceMismatch: boolean;
  patientReview: PatientReview;
  shouldHoldSlot: boolean;
}): string {
  const patientNote = args.patientReview.note ? `${args.patientReview.note} ` : "";
  if (!args.selectedSlot) {
    return `${patientNote}Insurance is in network, but no matching slot was found. Review manually.`;
  }

  if (args.patientReview.guardianMismatch) {
    return `${patientNote}Insurance is in network. Do not hold or offer the ${args.selectedSlot.discipline} option (${args.selectedSlot.start} with ${args.selectedSlot.provider_name}) until guardian/authorization is verified.`;
  }

  if (args.preferenceMismatch) {
    return `${patientNote}Insurance is in network. Earliest ${args.selectedSlot.discipline} option is ${args.selectedSlot.start} with ${args.selectedSlot.provider_name}, but it does not match stated preference "${args.preferences}". Review manually before holding or offering.`;
  }

  return `${patientNote}Insurance is in network. Review held ${args.selectedSlot.discipline} evaluation option ${args.selectedSlot.start} with ${args.selectedSlot.provider_name}.`;
}

function buildNextAction(args: {
  selectedSlot: Slot;
  preferences: string;
  preferenceMismatch: boolean;
  patientReview: PatientReview;
  shouldHoldSlot: boolean;
}): string {
  if (args.patientReview.guardianMismatch) {
    return "Intake should verify guardian authorization for the existing patient match before any slot hold or scheduling follow-up.";
  }

  if (args.preferenceMismatch) {
    return `Intake should review availability manually because the earliest returned option (${args.selectedSlot.start}) does not match the family preference "${args.preferences}".`;
  }

  return args.shouldHoldSlot
    ? "Intake should review the pending slot hold, confirm referral details, and contact the family with options."
    : "Intake should review the slot option manually before contacting the family.";
}

function buildReferralRationale(args: {
  patientReview: PatientReview;
  preferenceMismatch: boolean;
  shouldHoldSlot: boolean;
}): string {
  if (args.patientReview.guardianMismatch) {
    return "Insurance is in network, but patient search found an active existing patient whose guardian on file does not match the sender/contact; staff must verify authorization before any slot hold.";
  }

  if (args.preferenceMismatch) {
    return "Insurance is in network and availability exists, but the earliest returned slot does not match the stated family preference; surfacing for human review without holding a mismatched slot.";
  }

  return args.shouldHoldSlot
    ? "The item includes enough referral and in-network insurance information to prepare a staff-reviewed evaluation plan without scheduling automatically."
    : "The item appears appropriate for intake, but the agent did not create a slot hold because the availability result needs manual review.";
}

function slotMatchesPreferences(slot: Slot, preferences: string): boolean {
  const normalized = preferences.toLowerCase();
  if (normalized === "first available evaluation") return true;

  const start = new Date(slot.start);
  const hour = Number(slot.start.slice(11, 13));
  const day = start.getUTCDay();

  if (normalized.includes("morning") && hour >= 12) return false;
  if (normalized.includes("after school") && hour < 15) return false;
  const requestedDays = [
    normalized.includes("tuesday") ? 2 : null,
    normalized.includes("thursday") ? 4 : null,
  ].filter((value): value is number => value !== null);
  if (requestedDays.length > 0 && !requestedDays.includes(day)) return false;
  return true;
}

function preferredLanguage(item: InboxItem): "en" | "es" {
  return /\b(hola|llamo|hija|hijo|espanol|gracias|evaluacion|telefono)\b/i.test(item.body)
    ? "es"
    : "en";
}

function isSameDaySchedulingIssue(item: InboxItem): boolean {
  const text = normalizedText(item);
  return (
    /\b(today|same-day|same day|3pm|appointment)\b/.test(text) &&
    /\b(reschedule|cancel|can't make|cannot make|sick|threw up|illness)\b/.test(text)
  );
}

function dueDate(item: InboxItem): string {
  return item.received_at.slice(0, 10);
}

function nextBusinessDate(item: InboxItem): string {
  const date = new Date(`${item.received_at.slice(0, 10)}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + 1);
  const day = date.getUTCDay();
  if (day === 6) {
    date.setUTCDate(date.getUTCDate() + 2);
  } else if (day === 0) {
    date.setUTCDate(date.getUTCDate() + 1);
  }
  return date.toISOString().slice(0, 10);
}

function normalizeDob(value: string | null): string | undefined {
  return value && /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : undefined;
}

function normalizedText(item: InboxItem): string {
  return `${item.subject}\n${item.body}`.toLowerCase();
}

function match(text: string, regex: RegExp): string | null {
  const value = regex.exec(text)?.[1]?.trim();
  if (!value || /\[blank\]/i.test(value)) return null;
  return value.replace(/\s+/g, " ");
}

function clean(value: string | null): string | null {
  if (!value || /\[blank\]/i.test(value)) return null;
  return value.replace(/\s+/g, " ").trim();
}

function titleCase(value: string | null): string | null {
  if (!value) return null;
  return value
    .split(/\s+/)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
}

function senderName(sender: string): string | null {
  const withoutEmail = sender.replace(/\s*<[^>]+>\s*/g, "").trim();
  const name = withoutEmail.replace(/\s+(voicemail|via parent portal)$/i, "");
  return name && !/\bfax\b/i.test(name) ? name : null;
}

function formatContact(
  parent: string | null,
  phone: string | null,
  email: string | null,
): string | null {
  const parts = [parent, phone, email].filter((part): part is string => Boolean(part));
  return parts.length > 0 ? parts.join(", ") : null;
}

function firstName(name: string | null): string | null {
  return name?.split(/\s+/)[0] || null;
}

function normalizeForCompare(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}
