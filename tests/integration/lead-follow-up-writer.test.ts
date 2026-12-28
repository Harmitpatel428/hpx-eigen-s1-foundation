/**
 * Lead.followUpDate has ONE locked writer (HTTP integration, real PostgreSQL).
 *
 * Contract under test:
 *  - Every write stores the canonical instant: UTC midnight of the input's IST (Asia/Kolkata) calendar day.
 *  - "Changed" means the IST calendar day changed; an edit that re-sends the same day (LeadModal sends
 *    the date on every save) never cancels the open follow-up task, and never rewrites a legacy instant.
 *  - The date exists only in FOLLOW_UP_REQUIRED_STAGES; leaving those stages clears it and cancels the
 *    open follow-up task — on every writer, import overwrite included (decided against the NEW stage).
 *  - Concurrent writers are serialized on the Lead row: exactly one open follow-up survives, on the
 *    lead's date.
 */
import { describe, it, beforeAll, afterAll, expect } from '@jest/globals';
import { LeadStage, LeadActivityState } from '@prisma/client';
import {
  prisma, startApp, stopApp, call, mkTenant, seedLead, seedTask, openFollowUps, leadRow, istDay, canonical, uid,
} from './follow-up.fixture';

let T: Awaited<ReturnType<typeof mkTenant>>;
beforeAll(async () => { await startApp(); T = await mkTenant(); }, 30_000);
afterAll(async () => { await stopApp(); }, 60_000);

const D = '2030-01-15';
const put = (id: string, body: unknown) => call('PUT', `/leads/${id}`, T.org.token, body);

/** A lead in FOLLOW_UP with its open follow-up task on `day` — the state updateLead produces. */
async function scheduled(day = D, stage: LeadStage = LeadStage.FOLLOW_UP) {
  const lead = await seedLead(T.tenantId, { stage, followUpDate: canonical(day), email: `w-${uid()}@test.invalid` });
  const task = await seedTask(T.tenantId, lead.id, canonical(day));
  return { lead, task };
}

describe('cancel only on change (amendment 2)', () => {
  it('priority-only PUT keeps the open follow-up task', async () => {
    const { lead, task } = await scheduled();
    expect((await put(lead.id, { priority: 'HIGH' })).status).toBe(200);
    expect((await openFollowUps(lead.id)).map(a => a.id)).toEqual([task.id]);
  });

  it('same-day PUT (LeadModal re-sends YYYY-MM-DD on every save) keeps the task and the stored instant', async () => {
    const { lead, task } = await scheduled();
    expect((await put(lead.id, { firstName: 'Renamed', stage: 'FOLLOW_UP', followUpDate: D })).status).toBe(200);
    expect((await openFollowUps(lead.id)).map(a => a.id)).toEqual([task.id]);
    expect((await leadRow(lead.id)).followUpDate).toEqual(canonical(D));
  });

  it('a new day cancels the old task and leaves exactly one open task on the new day', async () => {
    const { lead, task } = await scheduled();
    expect((await put(lead.id, { followUpDate: '2030-01-20' })).status).toBe(200);
    const open = await openFollowUps(lead.id);
    expect(open).toHaveLength(1);
    expect(open[0]!.id).not.toBe(task.id);
    expect(istDay(open[0]!.scheduledAt!)).toBe('2030-01-20');
    expect((await prisma.leadActivity.findUniqueOrThrow({ where: { id: task.id } })).state).toBe(LeadActivityState.CANCELLED);
  });
});

describe('stage invariant (amendment 3)', () => {
  for (const stage of ['QUALIFIED', 'DISQUALIFIED'] as const) {
    it(`moving to ${stage} clears the date and cancels the open follow-up task`, async () => {
      const { lead } = await scheduled();
      expect((await put(lead.id, { stage })).status).toBe(200);
      expect((await leadRow(lead.id)).followUpDate).toBeNull();
      expect(await openFollowUps(lead.id)).toHaveLength(0);
    });
  }

  it('PUT {stage: NEW, followUpDate: null} clears the date and cancels the open task', async () => {
    const { lead } = await scheduled();
    expect((await put(lead.id, { stage: 'NEW', followUpDate: null })).status).toBe(200);
    expect((await leadRow(lead.id)).followUpDate).toBeNull();
    expect(await openFollowUps(lead.id)).toHaveLength(0);
  });

  it('PUT {followUpDate: null} on a follow-up-stage lead stays 400 (existing validation)', async () => {
    const { lead, task } = await scheduled();
    expect((await put(lead.id, { followUpDate: null })).status).toBe(400);
    expect((await openFollowUps(lead.id)).map(a => a.id)).toEqual([task.id]);
  });

  it('import overwrite FOLLOW_UP → QUALIFIED with a date: date cleared, open task cancelled', async () => {
    const email = `imp-${uid()}@test.invalid`;
    const lead = await seedLead(T.tenantId, { stage: LeadStage.FOLLOW_UP, followUpDate: canonical(D), email });
    await seedTask(T.tenantId, lead.id, canonical(D));
    const r = await call('POST', '/leads/import', T.org.token, {
      onDuplicates: 'overwrite', rows: [{ firstName: 'Imp', lastName: 'Ort', email, stage: 'QUALIFIED', followUpDate: '2030-02-01' }],
    });
    expect(r.status).toBe(200);
    const after = await leadRow(lead.id);
    expect(after.stage).toBe(LeadStage.QUALIFIED);
    expect(after.followUpDate).toBeNull();
    expect(await openFollowUps(lead.id)).toHaveLength(0);
  });

  it('import overwrite QUALIFIED → FOLLOW_UP with a date: date set (decided against the NEW stage)', async () => {
    const email = `imp-${uid()}@test.invalid`;
    const lead = await seedLead(T.tenantId, { stage: LeadStage.QUALIFIED, followUpDate: null, email });
    const r = await call('POST', '/leads/import', T.org.token, {
      onDuplicates: 'overwrite', rows: [{ firstName: 'Imp', lastName: 'Ort', email, stage: 'FOLLOW_UP', followUpDate: '2030-02-01T10:21:00+05:30' }],
    });
    expect(r.status).toBe(200);
    const after = await leadRow(lead.id);
    expect(after.stage).toBe(LeadStage.FOLLOW_UP);
    expect(after.followUpDate).toEqual(canonical('2030-02-01'));
  });
});

describe('canonical storage (amendment 4)', () => {
  const cases: Array<[string, string]> = [
    ['2030-01-15', '2030-01-15'],
    ['2030-01-15T10:21:00+05:30', '2030-01-15'],
    ['2030-01-14T18:30:00Z', '2030-01-15'],       // IST midnight instant
    ['2030-01-15T23:59:00+05:30', '2030-01-15'],  // 18:29Z — still the 15th in IST
  ];
  for (const [input, day] of cases) {
    it(`PUT ${input} stores ${day}T00:00:00.000Z`, async () => {
      const { lead } = await scheduled('2030-01-01');
      expect((await put(lead.id, { followUpDate: input })).status).toBe(200);
      expect((await leadRow(lead.id)).followUpDate).toEqual(canonical(day));
    });
  }

  it('an invalid date is a 400, not a 500', async () => {
    const { lead } = await scheduled();
    expect((await put(lead.id, { followUpDate: 'not-a-date' })).status).toBe(400);
  });

  it('POST /leads stores the canonical instant', async () => {
    const r = await call('POST', '/leads', T.org.token, {
      firstName: 'New', lastName: 'Lead', email: `new-${uid()}@test.invalid`, stage: 'FOLLOW_UP', followUpDate: '2030-01-15T23:59:00+05:30',
    });
    expect(r.status).toBe(201);
    expect((await leadRow(r.body.data.id)).followUpDate).toEqual(canonical(D));
  });

  it('import create stores the canonical instant', async () => {
    const email = `imp-${uid()}@test.invalid`;
    const r = await call('POST', '/leads/import', T.org.token, {
      rows: [{ firstName: 'Imp', lastName: 'New', email, stage: 'FOLLOW_UP', followUpDate: '2030-01-14T18:30:00Z' }],
    });
    expect(r.status).toBe(200);
    const lead = await prisma.lead.findFirstOrThrow({ where: { tenantId: T.tenantId, email } });
    expect(lead.followUpDate).toEqual(canonical(D));
  });

  it('round-trip (canonical row): payload → split("T")[0] → PUT back leaves the instant and the task untouched', async () => {
    const { lead, task } = await scheduled();
    const got = await call('GET', `/leads/${lead.id}`, T.org.token);
    const day = String(got.body.followUpDate).split('T')[0];
    expect((await put(lead.id, { stage: 'FOLLOW_UP', followUpDate: day })).status).toBe(200);
    expect((await leadRow(lead.id)).followUpDate).toEqual(canonical(D));
    expect((await openFollowUps(lead.id)).map(a => a.id)).toEqual([task.id]);
  });

  it('round-trip (legacy 04:51Z row): same day → instant kept as stored, task untouched', async () => {
    const legacy = new Date(`${D}T04:51:00.000Z`);
    const lead = await seedLead(T.tenantId, { stage: LeadStage.FOLLOW_UP, followUpDate: legacy });
    const task = await seedTask(T.tenantId, lead.id, legacy);
    const got = await call('GET', `/leads/${lead.id}`, T.org.token);
    const day = String(got.body.followUpDate).split('T')[0];
    expect((await put(lead.id, { stage: 'FOLLOW_UP', followUpDate: day })).status).toBe(200);
    expect((await leadRow(lead.id)).followUpDate).toEqual(legacy);
    expect((await openFollowUps(lead.id)).map(a => a.id)).toEqual([task.id]);
  });
});

describe('one locked writer: concurrent PUTs (amendment 1)', () => {
  it('PUT vs PUT on different days: no 500, exactly one open task, on the lead\'s day', async () => {
    for (let i = 0; i < 3; i++) {
      const { lead } = await scheduled('2030-03-01');
      const rs = await Promise.all([put(lead.id, { followUpDate: '2030-03-05' }), put(lead.id, { followUpDate: '2030-03-09' })]);
      expect(rs.map(r => r.status)).toEqual([200, 200]);
      const open = await openFollowUps(lead.id);
      expect(open).toHaveLength(1);
      expect(istDay(open[0]!.scheduledAt!)).toBe(istDay((await leadRow(lead.id)).followUpDate!));
    }
  });
});

// ─── BE-2: rescheduling from Activities moves the lead's follow-up date ─────────
describe('reschedule from Activities (markComplete next / createActivity)', () => {
  const complete = (id: string, body: unknown) => call('PATCH', `/lead-activities/${id}/complete`, T.org.token, body);
  const schedule = (leadId: string, type: string, scheduledAt: string) =>
    call('POST', '/lead-activities', T.org.token, { leadId, type, subject: 'Follow-up call', scheduledAt });

  it('complete with a new future date moves the lead date; exactly one open task, audited', async () => {
    const { lead, task } = await scheduled('2030-04-01');
    const r = await complete(task.id, { note: 'called', nextFollowUp: '2030-04-10T10:00:00+05:30' });
    expect(r.status).toBe(200);
    expect((await leadRow(lead.id)).followUpDate).toEqual(canonical('2030-04-10'));
    const open = await openFollowUps(lead.id);
    expect(open).toHaveLength(1);
    expect(istDay(open[0]!.scheduledAt!)).toBe('2030-04-10');
    const audit = await prisma.auditLog.findFirst({ where: { tenantId: T.tenantId, entityId: lead.id, eventType: 'LEAD_UPDATED' } });
    expect(audit).not.toBeNull();
  });

  it('scheduling a follow-up from Activities moves the lead date and supersedes the old open task', async () => {
    const { lead, task } = await scheduled('2030-04-01');
    const r = await schedule(lead.id, 'FOLLOW_UP_SCHEDULED', '2030-04-12T11:00:00+05:30');
    expect(r.status).toBe(201);
    expect((await leadRow(lead.id)).followUpDate).toEqual(canonical('2030-04-12'));
    expect((await openFollowUps(lead.id)).map(a => a.id)).toEqual([r.body.data.id]);
    expect((await prisma.leadActivity.findUniqueOrThrow({ where: { id: task.id } })).state).toBe(LeadActivityState.CANCELLED);
  });

  it('on a NEW-stage lead: no lead date, existing task kept (follow-up tasks there are plain tasks)', async () => {
    const lead = await seedLead(T.tenantId, { stage: LeadStage.NEW, followUpDate: null });
    const first = await seedTask(T.tenantId, lead.id, canonical('2030-04-01'));
    const r = await schedule(lead.id, 'FOLLOW_UP_SCHEDULED', '2030-04-12T11:00:00+05:30');
    expect(r.status).toBe(201);
    expect((await leadRow(lead.id)).followUpDate).toBeNull();
    expect((await openFollowUps(lead.id)).map(a => a.id).sort()).toEqual([first.id, r.body.data.id].sort());
  });

  it('same-day reschedule: completing a meeting with next = the lead\'s date leaves exactly one open follow-up', async () => {
    const { lead } = await scheduled('2030-04-01');
    const meeting = await seedTask(T.tenantId, lead.id, canonical('2030-03-30'), { type: 'MEETING_SCHEDULED' as any });
    expect((await complete(meeting.id, { nextFollowUp: '2030-04-01' })).status).toBe(200);
    expect(await openFollowUps(lead.id)).toHaveLength(1);
    expect((await leadRow(lead.id)).followUpDate).toEqual(canonical('2030-04-01'));
  });

  it('same-day reschedule via createActivity leaves exactly one open follow-up', async () => {
    const { lead } = await scheduled('2030-04-01');
    const r = await schedule(lead.id, 'FOLLOW_UP_SCHEDULED', '2030-04-01T15:00:00+05:30');
    expect(r.status).toBe(201);
    expect((await openFollowUps(lead.id)).map(a => a.id)).toEqual([r.body.data.id]);
  });

  it('invalid nextFollowUp / scheduledAt are 400, not 500', async () => {
    const { lead, task } = await scheduled('2030-04-01');
    expect((await complete(task.id, { nextFollowUp: 'garbage' })).status).toBe(400);
    expect((await schedule(lead.id, 'FOLLOW_UP_SCHEDULED', 'garbage')).status).toBe(400);
    expect((await openFollowUps(lead.id)).map(a => a.id)).toEqual([task.id]);
  });

  it('race complete(next) vs PUT: no 500, exactly one open task on the lead\'s day', async () => {
    for (let i = 0; i < 3; i++) {
      const { lead, task } = await scheduled('2030-05-01');
      const rs = await Promise.all([complete(task.id, { nextFollowUp: '2030-05-07' }), put(lead.id, { followUpDate: '2030-05-09' })]);
      expect(rs.map(r => r.status)).toEqual([200, 200]);
      const open = await openFollowUps(lead.id);
      expect(open).toHaveLength(1);
      expect(istDay(open[0]!.scheduledAt!)).toBe(istDay((await leadRow(lead.id)).followUpDate!));
    }
  });

  it('race createActivity vs complete(next): no 500, exactly one open task on the lead\'s day', async () => {
    for (let i = 0; i < 3; i++) {
      const { lead, task } = await scheduled('2030-06-01');
      const rs = await Promise.all([schedule(lead.id, 'FOLLOW_UP_SCHEDULED', '2030-06-08'), complete(task.id, { nextFollowUp: '2030-06-11' })]);
      expect(rs.map(r => r.status).sort()).toEqual([200, 201]);
      const open = await openFollowUps(lead.id);
      expect(open).toHaveLength(1);
      expect(istDay(open[0]!.scheduledAt!)).toBe(istDay((await leadRow(lead.id)).followUpDate!));
    }
  });
});

describe('done without a next date', () => {
  const complete = (id: string, body: unknown = {}, who = T.org) => call('PATCH', `/lead-activities/${id}/complete`, who.token, body);
  const datedLead = (ownerId?: string) => seedLead(T.tenantId, { followUpDate: canonical(D), ownerId });

  it('a follow-up with no open task is done by its own row id: date cleared, stage kept, who and when in the history, audited', async () => {
    const lead = await datedLead();
    const r = await complete(`followup:${lead.id}`, { note: 'spoke to them' });
    expect(r.status).toBe(200);
    expect(await leadRow(lead.id)).toMatchObject({ followUpDate: null, stage: lead.stage });
    const history = await prisma.leadActivity.findMany({ where: { leadId: lead.id } });
    expect(history).toHaveLength(1);
    expect(history[0]).toMatchObject({ id: r.body.data.id, state: 'COMPLETED', actorUserId: T.org.id, scheduledAt: canonical(D), completedAt: expect.any(Date) });
    expect((await prisma.leadNote.findMany({ where: { leadId: lead.id } })).map(n => n.content)).toEqual(['spoke to them']);
    expect(await prisma.auditLog.count({ where: { tenantId: T.tenantId, entityId: lead.id, eventType: 'LEAD_UPDATED' } })).toBe(1);
  });

  it('with a next date, the same row id plans it', async () => {
    const lead = await datedLead();
    expect((await complete(`followup:${lead.id}`, { nextFollowUp: '2030-02-01' })).status).toBe(200);
    expect((await leadRow(lead.id)).followUpDate).toEqual(canonical('2030-02-01'));
    expect(await openFollowUps(lead.id)).toHaveLength(1);
  });

  it('pressed twice at once it is done once', async () => {
    const lead = await datedLead();
    const rs = await Promise.all([complete(`followup:${lead.id}`), complete(`followup:${lead.id}`)]);
    expect(rs.map(r => r.status).sort()).toEqual([200, 404]);
    expect(await prisma.leadActivity.count({ where: { leadId: lead.id } })).toBe(1);
  });

  it('never wipes a newer plan: an old row, or a task already done, leaves the date alone', async () => {
    const { lead, task } = await scheduled();
    expect((await complete(`followup:${lead.id}`)).status).toBe(404); // planned again since the list was read
    expect((await complete(task.id, { nextFollowUp: '2030-02-01' })).status).toBe(200);
    await complete(task.id);
    expect((await leadRow(lead.id)).followUpDate).toEqual(canonical('2030-02-01'));
    expect(await openFollowUps(lead.id)).toHaveLength(1);
  });

  it('finishing a meeting leaves the follow-up date alone', async () => {
    const { lead } = await scheduled();
    const meeting = await seedTask(T.tenantId, lead.id, canonical(D), { type: 'MEETING_SCHEDULED' as any });
    expect((await complete(meeting.id)).status).toBe(200);
    expect((await leadRow(lead.id)).followUpDate).toEqual(canonical(D));
  });

  it("is refused on a colleague's lead, another firm's lead and an unknown one", async () => {
    const theirs = await datedLead(T.org.id), other = await mkTenant();
    expect((await complete(`followup:${theirs.id}`, {}, T.own)).status).toBe(404);
    expect((await complete(`followup:${theirs.id}`, {}, other.org)).status).toBe(404);
    expect((await complete(`followup:${uid()}`)).status).toBe(404);
    expect((await complete('followup:nonsense')).status).toBe(404);
    expect((await leadRow(theirs.id)).followUpDate).toEqual(canonical(D));
    expect((await complete(`followup:${(await datedLead(T.own.id)).id}`, {}, T.own)).status).toBe(200);
  });
});
