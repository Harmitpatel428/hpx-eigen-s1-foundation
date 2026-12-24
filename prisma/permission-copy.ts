/**
 * Plain-language tooltip copy for every catalog permission (prisma/seed-permissions.ts PERMISSIONS),
 * shown in the role editor. Display-only: nothing reads it for authorization.
 *
 * One entry per catalog slug. seed-permissions.ts refuses to run if a catalog slug is missing here,
 * and tests/unit/permission-copy.test.ts fails on gaps, strays, and reused sentences.
 */
export type PermissionCopy = { when_on: string; when_off: string; example: string };

export const PERMISSION_COPY: Record<string, PermissionCopy> = {
  // ── Leads ───────────────────────────────────────────────────────────────
  'lead:view': {
    when_on: 'Can open the Leads list, lead details, follow-ups and notes for the leads assigned to them (an Organization Admin sees leads across their role\'s scope, normally the whole organisation).',
    when_off: 'The Leads area and every lead page are closed to them.',
    example: 'A Sales Executive opens the leads assigned to them each morning to plan calls; they do not see a colleague\'s leads.',
  },
  'lead:create': {
    when_on: 'Can add new leads by hand or bring many in at once through a spreadsheet import.',
    when_off: 'They cannot add leads, either one at a time or by import.',
    example: 'After a trade fair, a rep imports a sheet of 200 visitor contacts as new leads.',
  },
  'lead:edit': {
    when_on: 'Can change the details of leads they can see, add and edit notes and follow-ups, convert a lead to an opportunity, flag it as waiting on a higher authority, restore deleted leads, and manage lead contacts, tags, custom fields and WhatsApp channels.',
    when_off: 'They can read leads, notes and follow-ups but cannot change any of them.',
    example: 'A rep updates a lead\'s phone number and moves its next follow-up to Friday.',
  },
  'lead:delete': {
    when_on: 'Can delete leads, one at a time or in bulk, including permanently clearing them from the Recycle Bin.',
    when_off: 'They cannot delete leads; leads stay until someone who holds this removes them.',
    example: 'A manager clears twenty duplicate leads left behind by a bad import.',
  },
  'lead:assign': {
    when_on: 'Can hand leads they can see to another team member, singly or in bulk, including to the Documentation team.',
    when_off: 'They cannot change who a lead is assigned to.',
    example: 'A Sales Manager spreads fifty fresh leads evenly across three executives.',
  },
  'lead:view:assigned-by-me': {
    when_on: 'Besides their own leads, they keep seeing the leads they have assigned to someone else.',
    when_off: 'Once they hand a lead to someone else, that lead disappears from their view.',
    example: 'A Sales Manager assigns a lead to an executive and can still follow its progress afterwards.',
  },

  // ── Contacts ────────────────────────────────────────────────────────────
  'contact:view': {
    when_on: 'Can see the contacts list and the contact people on leads they can see (an Organization Admin sees every contact).',
    when_off: 'The contacts list and contact pages are hidden from them.',
    example: 'Before a meeting, a rep looks up the finance head\'s email in Contacts.',
  },
  'contact:create': {
    when_on: 'Can add new contact people, usually linked to a lead.',
    when_off: 'They cannot add new contacts.',
    example: 'A rep adds the client\'s accountant as a second contact on a lead.',
  },
  'contact:edit': {
    when_on: 'Can correct or update the details of existing contacts.',
    when_off: 'Contact details are read-only for them.',
    example: 'A contact changes jobs and the rep updates their title and company.',
  },
  'contact:delete': {
    when_on: 'Can remove contacts from the CRM.',
    when_off: 'They cannot remove any contact.',
    example: 'A contact entered twice by mistake is removed so only one copy remains.',
  },

  // ── Opportunities ───────────────────────────────────────────────────────
  'opportunity:view': {
    when_on: 'Can see the opportunities on leads they can see, the sales pipeline, pipeline analytics and the list of opportunity types (an Organization Admin sees every opportunity).',
    when_off: 'Opportunities and the pipeline views are closed to them.',
    example: 'A manager checks the pipeline to see which deals are expected to close this month.',
  },
  'opportunity:create': {
    when_on: 'Can open a new opportunity (a potential deal) for a lead or contact.',
    when_off: 'They cannot start new opportunities.',
    example: 'A lead asks for a quote, so the rep opens an opportunity worth the quoted amount.',
  },
  'opportunity:edit': {
    when_on: 'Can change an opportunity\'s details and move it between pipeline stages.',
    when_off: 'Opportunities are read-only for them; they cannot move deals along the pipeline.',
    example: 'The client signs, so the rep moves the deal from Negotiation to Won.',
  },
  'opportunity:delete': {
    when_on: 'Can remove opportunities from the pipeline.',
    when_off: 'They cannot remove any opportunity.',
    example: 'A deal opened against the wrong client is removed from the pipeline.',
  },

  // ── Activities (logged against opportunities) ───────────────────────────
  'activity:view': {
    when_on: 'Can see the calls, meetings and tasks logged against opportunities on leads they can see (an Organization Admin sees all of them).',
    when_off: 'Opportunity activity history is hidden from them (lead follow-ups are governed by the Leads permissions).',
    example: 'A manager reviews the calls logged on a large deal before a pricing meeting.',
  },
  'activity:create': {
    when_on: 'Can log a new call, meeting or task against an opportunity.',
    when_off: 'They cannot log activities on opportunities.',
    example: 'After a demo, a rep logs the meeting and its outcome on the deal.',
  },
  'activity:edit': {
    when_on: 'Can change opportunity activities and mark them as done.',
    when_off: 'They cannot change or complete opportunity activities.',
    example: 'A rep marks the "send proposal" task on a deal as completed.',
  },
  'activity:delete': {
    when_on: 'Can remove activities logged against an opportunity.',
    when_off: 'Logged opportunity activities cannot be removed by them.',
    example: 'A meeting logged on the wrong deal is removed.',
  },

  // ── Invoices ────────────────────────────────────────────────────────────
  'invoice:view': {
    when_on: 'Can see the invoices raised on deals for leads they can see, with their amounts (an Organization Admin sees every invoice).',
    when_off: 'Invoices are hidden from them.',
    example: 'An account owner checks whether an invoice has gone out for a closed deal.',
  },
  'invoice:create': {
    when_on: 'Can raise a new invoice against an opportunity.',
    when_off: 'They cannot raise invoices.',
    example: 'A deal is won and the owner raises the first invoice with tax and discount.',
  },
  'invoice:edit': {
    when_on: 'Can change draft invoices, mark them sent or cancelled, and move the due date of sent ones.',
    when_off: 'Invoices are read-only for them.',
    example: 'A client asks for more time to pay, so the due date on their invoice is moved.',
  },
  'invoice:delete': {
    when_on: 'Can remove draft invoices.',
    when_off: 'They cannot remove any invoice.',
    example: 'A draft raised twice for the same deal is removed.',
  },

  // ── Payments ────────────────────────────────────────────────────────────
  'payment:view': {
    when_on: 'Can see the payments recorded against invoices for leads they can see (an Organization Admin sees every payment).',
    when_off: 'Payment records are hidden from them.',
    example: 'An account owner checks whether a client\'s bank transfer has been recorded.',
  },
  'payment:create': {
    when_on: 'Can record a payment received against an invoice.',
    when_off: 'They cannot record payments.',
    example: 'A cheque arrives and the payment is recorded against its invoice with the reference number.',
  },
  'payment:edit': {
    when_on: 'Can correct the details of a recorded payment.',
    when_off: 'Recorded payments are read-only for them.',
    example: 'A payment was entered with the wrong bank name and is corrected.',
  },
  'payment:delete': {
    when_on: 'Can remove a recorded payment.',
    when_off: 'They cannot remove payment records.',
    example: 'A payment recorded against the wrong invoice is removed so it can be entered again.',
  },

  // ── Admin ───────────────────────────────────────────────────────────────
  'role:view': {
    when_on: 'Can see the organisation\'s roles, which permissions each role holds and who is in each role.',
    when_off: 'Role and permission settings are hidden from them.',
    example: 'A team lead checks which permissions the Sales Executive role includes.',
  },
  'role:manage': {
    when_on: 'Can create, copy and delete roles, change their permissions, add or remove members, and change organisation CRM settings such as opportunity types and reminder templates.',
    when_off: 'They cannot change roles, who holds them, or organisation CRM settings.',
    example: 'An admin creates a "Collections" role and adds two people to it.',
  },
  'audit:view': {
    when_on: 'Can read the tamper-proof audit log of who did what and when.',
    when_off: 'The audit log is hidden from them.',
    example: 'An admin checks the audit log to see who deleted a lead last week.',
  },
  'firm:manage': {
    when_on: 'Can change the firm\'s name, logo, colour, contact details and Case ID letters, and choose what clients see on the portal.',
    when_off: 'They can see the firm\'s name and portal link but cannot change them.',
    example: 'After a rebrand, the owner uploads the new logo and clients see it on their portal within a minute.',
  },
  'firm:export': {
    when_on: 'Can download all clients, files, invoices and payments of the firm as spreadsheets.',
    when_off: 'The full export in Settings is hidden from them. Smaller exports on single pages keep their own rules.',
    example: 'At the end of each month the owner downloads a copy of the records for the accountant.',
  },
  'user:view': {
    when_on: 'Can see the list of people in the organisation, as used on the Members screen and when reassigning leads.',
    when_off: 'The member list is hidden, including the people picker used when reassigning leads.',
    example: 'A Sales Manager picks an executive from the member list when reassigning a lead.',
  },
  'user:manage': {
    when_on: 'Can invite new people, suspend them, and remove them from the organisation.',
    when_off: 'They cannot invite, suspend or remove anyone.',
    example: 'A new hire joins on Monday and is invited to the CRM by email.',
  },
  'user:password:reset': {
    when_on: 'Can set a new password for another member, which also signs that member out of every session (meant for Organization Admins only).',
    when_off: 'They cannot change anyone else\'s password; members must use "Forgot password" themselves.',
    example: 'A member is locked out before a client call and an admin sets a temporary password.',
  },
  'department:view': {
    when_on: 'Can see the list of departments.',
    when_off: 'The department list is hidden from them.',
    example: 'A manager checks which department a new colleague belongs to.',
  },
  'department:manage': {
    when_on: 'Can create, rename and delete departments.',
    when_off: 'They cannot change the department structure.',
    example: 'The firm opens a Compliance department and an admin adds it.',
  },
  'team:view': {
    when_on: 'Can see the list of teams and their members.',
    when_off: 'The team list is hidden from them.',
    example: 'A manager looks up who is on the North Region team.',
  },
  'team:manage': {
    when_on: 'Can create, rename and delete teams and add or remove team members.',
    when_off: 'They cannot change teams or who is on them.',
    example: 'An executive moves to another region and is switched to that region\'s team.',
  },

  // ── Documentation ───────────────────────────────────────────────────────
  'doc:view': {
    when_on: 'Can open the Documentation area, its cases, documents, files and dashboard (only their own or assigned cases unless they can see all cases).',
    when_off: 'The Documentation area is closed to them.',
    example: 'A Documentation Executive opens a case to see which client documents are still missing.',
  },
  'doc:create': {
    when_on: 'Can open a new documentation case for a lead.',
    when_off: 'They cannot start documentation cases.',
    example: 'A lead is ready for paperwork, so a documentation case is opened with the right checklist.',
  },
  'doc:edit': {
    when_on: 'Can work a documentation case: add notes, reminders, follow-ups and required documents, update document status and fill in case details.',
    when_off: 'Documentation cases are read-only for them.',
    example: 'An executive adds a reminder to chase the client for a missing bank statement.',
  },
  'doc:verify': {
    when_on: 'Can approve or reject a client\'s documents after reviewing them.',
    when_off: 'They can update documents but the final approve or reject decision waits for a reviewer.',
    example: 'A reviewer checks an uploaded PAN card, finds it blurred and rejects it with a reason.',
  },
  'doc:override': {
    when_on: 'Can let a case move on to Process even though some required documents are still outstanding, with a written reason.',
    when_off: 'A case stays in Documentation until every required document is approved.',
    example: 'A client will send one certificate late, so a manager overrides so Process can start now.',
  },
  'doc:transfer': {
    when_on: 'Can hand a documentation-ready case over to the Process department.',
    when_off: 'They cannot send cases on to Process.',
    example: 'All documents are approved, so the case is transferred to the Process queue.',
  },
  'doc:preset:view': {
    when_on: 'Can see the document checklists (presets) and suggestions used when opening cases.',
    when_off: 'Document checklists are hidden from them.',
    example: 'An executive checks which documents the "Home Loan" checklist asks for.',
  },
  'doc:preset:manage': {
    when_on: 'Can create, change and delete document checklists (presets).',
    when_off: 'They cannot change document checklists.',
    example: 'A new regulation adds a form, so a manager adds it to the checklist.',
  },
  'mandate:upload': {
    when_on: 'Can upload a client\'s signed mandate directly from the CRM.',
    when_off: 'They cannot upload mandates themselves; the client must upload through their link.',
    example: 'A client hands over a signed mandate in person and staff upload it to the case.',
  },
  'doc:upload': {
    when_on: 'Can upload client documents to a case from the CRM and replace an uploaded file with a newer one.',
    when_off: 'They cannot upload or replace files on a case.',
    example: 'A client emails a scanned passport and staff upload it to the case.',
  },
  'doc:file:manage': {
    when_on: 'Can change the status of an uploaded file or remove it from a case.',
    when_off: 'Uploaded files cannot be re-marked or removed by them.',
    example: 'A file was uploaded to the wrong case and is removed.',
  },
  'cases:generate-id': {
    when_on: 'Can create the official Case ID for a case by hand.',
    when_off: 'They cannot generate Case IDs.',
    example: 'A case was accepted before IDs were automatic, so a manager generates its Case ID now.',
  },
  'cases:close': {
    when_on: 'Can close a case without collecting documents, with a reason.',
    when_off: 'They cannot close a case that has no documentation.',
    example: 'A client withdraws before sending any papers, so the case is closed.',
  },
  'cases:reopen': {
    when_on: 'Can reopen a case that was closed without documents.',
    when_off: 'Cases closed without documents stay closed for them.',
    example: 'A client who withdrew comes back a month later and the case is reopened.',
  },
  'mandate:send': {
    when_on: 'Can send the client a mandate upload request and issue a fresh link if the old one expired.',
    when_off: 'They cannot send mandate requests or new links to clients.',
    example: 'A client lost the mandate link, so staff send a new one.',
  },
  'mandate:verify': {
    when_on: 'Can accept or reject an uploaded mandate after checking it.',
    when_off: 'Uploaded mandates wait for someone who can verify them.',
    example: 'A mandate arrives without a signature and is rejected so the client signs again.',
  },
  'mandate:view': {
    when_on: 'Can see a case\'s mandate requests and open the uploaded mandate files.',
    when_off: 'Mandate requests and files on a case are hidden from them.',
    example: 'An executive checks whether the client has uploaded the signed mandate yet.',
  },
  'lead:receive:documentation': {
    when_on: 'They appear in the list of people who can be assigned Documentation leads.',
    when_off: 'They cannot be picked as the assignee for a Documentation lead.',
    example: 'A new Documentation Executive is given this so managers can start assigning them Documentation leads.',
  },
  'doc:case:view-all': {
    when_on: 'Can see every Documentation case in the organisation, find any case by its number, and open a case on any lead.',
    when_off: 'They see only cases whose lead is assigned to them, cases handed to them in Process, or cases they accepted while the lead had no assignee, and can open cases only on their own leads.',
    example: 'A Documentation Manager scans the whole queue to rebalance work between executives.',
  },

  // ── Handoff ─────────────────────────────────────────────────────────────
  'handoff:submit': {
    when_on: 'Can confirm a qualified lead and hand it over to the Documentation team.',
    when_off: 'They cannot send leads on to Documentation.',
    example: 'A client agrees to proceed, so the rep hands the lead off to Documentation.',
  },
  'handoff:accept': {
    when_on: 'Can see incoming handoffs from Sales and accept them into Documentation.',
    when_off: 'They cannot see or accept handoffs waiting for Documentation.',
    example: 'A Documentation Executive accepts this morning\'s new handoff and starts the case.',
  },
  'handoff:reject': {
    when_on: 'Can turn back an incoming handoff before accepting it, with a reason.',
    when_off: 'They cannot reject incoming handoffs.',
    example: 'A handoff arrives with no client phone number and is rejected back to Sales.',
  },
  'handoff:return': {
    when_on: 'Can send an already-accepted case back to Sales with a reason.',
    when_off: 'Once accepted, a case cannot be sent back to Sales by them.',
    example: 'Mid-way through, Documentation finds the wrong product was sold and returns the case to Sales.',
  },
  'handoff:resend': {
    when_on: 'Can fix a rejected or returned handoff and send it to Documentation again.',
    when_off: 'They cannot resend handoffs that were rejected or returned.',
    example: 'A rep adds the missing phone number and resends the handoff.',
  },
  'handoff:manager_review': {
    when_on: 'Can clear the manager-review lock a case gets when it is sent back a second time, or straight away when it is sent back as a duplicate or for a compliance problem.',
    when_off: 'A case locked for manager review stays locked until someone who holds this clears it.',
    example: 'A case bounced back twice; a manager reviews it and clears the lock so work can continue.',
  },

  // ── Client Portal ───────────────────────────────────────────────────────
  'portal:view': {
    when_on: 'Can see the client portal session figures, such as how many clients are signed in right now.',
    when_off: 'The client portal session figures do not load for them; the rest of the portal settings are unaffected.',
    example: 'An admin checks how many clients are currently signed in to the portal.',
  },
  'portal:publish': {
    when_on: 'Can choose which case notes and documents the client sees in their portal.',
    when_off: 'They cannot show or hide notes and documents in the client portal.',
    example: 'An executive shares the approved checklist with the client through the portal.',
  },
  'portal:contact_request': {
    when_on: 'Can ask for the client\'s portal contact number to be changed.',
    when_off: 'They cannot request a change to the portal contact number.',
    example: 'A client gets a new mobile number and staff raise a change request.',
  },
  'portal:contact_approve': {
    when_on: 'Can approve or reject a portal contact-number change, which signs the client out of the portal on approval.',
    when_off: 'Contact-number change requests wait for someone who can approve them.',
    example: 'A manager approves a client\'s new number and the old number can no longer sign in.',
  },
  'portal:preview': {
    when_on: 'Can open a staff preview showing exactly what the client sees in their portal.',
    when_off: 'They cannot preview a client\'s portal.',
    example: 'Before calling a client, an executive previews the portal to see what has been shared.',
  },
  'portal:session_revoke': {
    when_on: 'Can sign a client out of all their open portal sessions.',
    when_off: 'They cannot force a client out of the portal.',
    example: 'A client reports a lost phone, so staff end all of that client\'s portal sessions.',
  },
  'portal:activate': {
    when_on: 'Can switch on client portal access for a case.',
    when_off: 'They cannot turn on portal access for a case.',
    example: 'A client cannot sign in because the portal was never activated; staff turn it on.',
  },

  // ── Process ─────────────────────────────────────────────────────────────
  'process:view': {
    when_on: 'Can open the Process department\'s queue, cases and their documents, activities, dashboard and summary report (only cases assigned to them unless they can see all cases).',
    when_off: 'The Process area is closed to them.',
    example: 'A Process Executive opens their queue to see which cases are due this week.',
  },
  'process:accept': {
    when_on: 'Can accept a case handed over from Documentation into Process. Works only for people who can also see the full Process queue.',
    when_off: 'They cannot accept incoming cases into Process.',
    example: 'A new case arrives from Documentation and the Process team accepts it.',
  },
  'process:return': {
    when_on: 'Can send a case from Process back to Documentation with a reason.',
    when_off: 'They cannot send cases back to Documentation.',
    example: 'Process finds an expired ID document and returns the case to Documentation.',
  },
  'process:case:view-all': {
    when_on: 'Can see every Process case, including its timeline and stages, and is alerted about unassigned Process cases and deadline breaches.',
    when_off: 'They see only the Process cases assigned to them; other cases\' timelines and stages stay hidden.',
    example: 'A Process Manager reviews the whole queue to spot cases nobody has picked up.',
  },
  'process:assign': {
    when_on: 'Can give a Process case to a member of the Process team.',
    when_off: 'They cannot assign or reassign Process cases.',
    example: 'An executive is on leave, so the manager reassigns their urgent case to a colleague.',
  },
  'process:assignable': {
    when_on: 'They can be assigned Process components, and, if they can also see the full Process queue, be picked as a case owner. Works only together with Process queue access.',
    when_off: 'They cannot be given Process components or cases, and work already assigned to them drops out of their view.',
    example: 'A new joiner gets this so the Process Manager can start assigning them cases.',
  },
  'process:activity:write': {
    when_on: 'Can add, change and complete follow-ups and notes on a Process case.',
    when_off: 'They can read Process activities but cannot add or update them.',
    example: 'An executive logs a call with the registrar and sets a follow-up for Thursday.',
  },
  'process:requirement:annotate': {
    when_on: 'Can mark a case requirement as Pending External, Blocked or Received during Process.',
    when_off: 'They cannot set the Process status of a case requirement.',
    example: 'A certificate is with a government office, so it is marked Pending External.',
  },
  'process:case:complete': {
    when_on: 'Can mark a Process case as finished once Process has done its work.',
    when_off: 'They cannot mark Process cases as complete; someone who holds this must mark them complete.',
    example: 'Registration is done, so the Process Manager marks the case complete.',
  },

  // ── Case Engine ─────────────────────────────────────────────────────────
  'case-engine:manage': {
    when_on: 'Can switch the Case Operations Engine (stages, timelines and deadlines) on or off for the whole organisation.',
    when_off: 'They cannot turn the Case Operations Engine on or off.',
    example: 'An admin turns the engine on once case types and stages are ready.',
  },
  'case-field:view': {
    when_on: 'Can see the custom case fields, their options and their rules.',
    when_off: 'Custom case field setup is hidden from them.',
    example: 'An admin checks which options the "Property type" field offers.',
  },
  'case-field:manage': {
    when_on: 'Can create, change, archive and delete custom case fields, their options and their rules.',
    when_off: 'They cannot change the custom case fields.',
    example: 'The firm starts tracking a loan amount, so an admin adds a "Loan amount" field.',
  },
  'case-type:view': {
    when_on: 'Can see the case types and the fields, components and documents each one includes.',
    when_off: 'Case type setup is hidden from them.',
    example: 'A manager checks which documents the "Company Registration" case type needs.',
  },
  'case-type:manage': {
    when_on: 'Can create and change case types, including their fields, components and required documents.',
    when_off: 'They cannot change case types.',
    example: 'A new service is launched and an admin drafts a case type for it.',
  },
  'case-type:publish': {
    when_on: 'Can publish a finished case type so it can be used on new cases.',
    when_off: 'Draft case types wait for someone who can publish them.',
    example: 'The new case type has been reviewed, so a manager publishes it for use.',
  },
  'case-timeline:view': {
    when_on: 'Can see a case\'s stage timeline, its history, forecast, the business calendar and the on-time and overdue reports.',
    when_off: 'Case timelines, forecasts and timeline reports are hidden from them.',
    example: 'A manager checks the overdue-by-stage report to see where cases are stuck.',
  },
  'case-timeline:manage': {
    when_on: 'Can set up the standard stages, start a case\'s timeline, set its target date and recalculate its schedule.',
    when_off: 'They cannot set up or restructure case timelines.',
    example: 'A Process Manager starts the timeline for a new case and sets a target date.',
  },
  'case-stage:start': {
    when_on: 'Can start work on a case stage.',
    when_off: 'They cannot start case stages.',
    example: 'An executive starts the "Draft application" stage after the kickoff call.',
  },
  'case-stage:complete': {
    when_on: 'Can mark a case stage as complete.',
    when_off: 'They cannot finish case stages.',
    example: 'The application has been filed, so the executive completes that stage.',
  },
  'case-stage:skip': {
    when_on: 'Can skip a stage that does not apply to a case, with a reason.',
    when_off: 'Every stage must be worked; they cannot skip any.',
    example: 'A client already has a valid certificate, so the "Obtain certificate" stage is skipped.',
  },
  'case-stage:reopen': {
    when_on: 'Can reopen a stage that was already completed or skipped.',
    when_off: 'Finished or skipped stages stay closed for them.',
    example: 'A filed form is sent back by the authority, so the filing stage is reopened.',
  },
  'case-stage:override': {
    when_on: 'Can change how long a stage has left, with a reason, and, together with Complete stage, force-complete a stage that is not yet ready.',
    when_off: 'Stages must follow the normal rules; they cannot bypass requirements or change stage durations.',
    example: 'A stage is waiting on a formality already handled offline, so a manager overrides it to complete.',
  },
  'case-stage:pause': {
    when_on: 'Can pause a stage while the case waits on an outside party.',
    when_off: 'They cannot put a stage on hold.',
    example: 'The case is waiting for a bank\'s reply, so the stage is paused.',
  },
  'case-stage:resume': {
    when_on: 'Can resume a paused stage once the outside party responds.',
    when_off: 'Paused stages stay paused until someone who holds this resumes them.',
    example: 'The bank replies, so the executive resumes the stage.',
  },
  'case-exception:approve': {
    when_on: 'Can approve, with a reason, a case that can no longer meet its target date, so its stages stop being flagged overdue or auto-locked.',
    when_off: 'Such cases keep showing as overdue and their stages can lock until someone who holds this approves the exception.',
    example: 'A case cannot finish by its promised date because of a court holiday; a manager approves the delay.',
  },
  'case-calendar:manage': {
    when_on: 'Can set the organisation\'s working days and holidays used to calculate case deadlines.',
    when_off: 'They cannot change the working-day calendar or holidays.',
    example: 'An admin adds Diwali as a holiday so deadlines skip it.',
  },
  'sla:unlock': {
    when_on: 'Can unlock a stage that was locked because it ran past its deadline, with a reason.',
    when_off: 'A hard-blocked stage stays blocked until someone who holds this unlocks it.',
    example: 'A filing stage locks two days overdue; a manager unlocks it so the team can finish the work.',
  },
};

/** Catalog slugs with no copy or with any of the three sentences blank. */
export function missingPermissionCopy(slugs: readonly string[]): string[] {
  return slugs.filter((s) => {
    const c = PERMISSION_COPY[s];
    return !c || !c.when_on?.trim() || !c.when_off?.trim() || !c.example?.trim();
  });
}

/** DB Permission rows whose slug is not in the catalog (legacy rows the seed never touches). */
export function permissionsOutsideCatalog<T extends { slug: string }>(
  rows: readonly T[],
  catalogSlugs: readonly string[],
): T[] {
  const known = new Set(catalogSlugs);
  return rows.filter((r) => !known.has(r.slug));
}
