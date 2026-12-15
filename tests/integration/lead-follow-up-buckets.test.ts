/**
 * Activities date buckets follow the LEAD's follow-up date on the IST business day (HTTP integration).
 *
 * Contract: DUE_TODAY / UPCOMING / OVERDUE contain one FOLLOW_UP row per in-scope lead whose
 * followUpDate falls in the bucket (stage in FOLLOW_UP_REQUIRED_STAGES) — carrying its open follow-up
 * task when it has one (openTask), else a task-less row — plus TASK rows: PENDING activities in the
 * bucket, minus follow-up tasks of leads that have a follow-up date. Completing a task never removes a
 * lead; only a new date does. Uses real "now"; day edges come from an independent +05:30 oracle.
 */
import { describe, it, beforeAll, afterAll, expect } from '@jest/globals';
import { LeadStage, LeadActivityState, LeadActivityType } from '@prisma/client';
import {
  prisma, startApp, stopApp, call, mkTenant, seedLead, seedTask, leadRow, istDay, istMidnight, addDays, canonical, uid,
} from './follow-up.fixture';

let T: Awaited<ReturnType<typeof mkTenant>>;
let today: string;
beforeAll(async () => { await startApp(); T = await mkTenant(); today = istDay(new Date()); }, 30_000);
afterAll(async () => { await stopApp(); }, 60_000);

type Bucket = 'OVERDUE' | 'DUE_TODAY' | 'UPCOMING';
const BUCKETS: Bucket[] = ['OVERDUE', 'DUE_TODAY', 'UPCOMING'];
const list = async (filter: string, token = T.org.token, extra = '') => {
  const r = await call('GET', `/lead-activities?filter=${filter}&pageSize=200${extra}`, token);
  expect(r.status).toBe(200);
  return r.body as { data: any[]; total: number };
};
/** Buckets in which `leadId` has a FOLLOW_UP row. */
async function followUpBucketsOf(leadId: string, token = T.org.token): Promise<Bucket[]> {
  const out: Bucket[] = [];
  for (const b of BUCKETS) if ((await list(b, token)).data.some(r => r.kind === 'FOLLOW_UP' && r.leadId === leadId)) out.push(b);
  return out;
}
const fuRow = async (b: Bucket, leadId: string) => (await list(b)).data.filter(r => r.kind === 'FOLLOW_UP' && r.leadId === leadId);
const complete = (id: string, body: unknown = {}) => call('PATCH', `/lead-activities/${id}/complete`, T.org.token, body);

async function scheduledOn(day: string) {
  const lead = await seedLead(T.tenantId, { stage: LeadStage.FOLLOW_UP, followUpDate: canonical(day) });
  const task = await seedTask(T.tenantId, lead.id, canonical(day));
  return { lead, task };
}

describe('lead-based buckets', () => {
  it('1 (reported) past date + task completed, no new date → Overdue, task-less row', async () => {
    const { lead, task } = await scheduledOn(addDays(today, -1));
    expect((await complete(task.id, { note: 'called, no answer' })).status).toBe(200);
    expect(await followUpBucketsOf(lead.id)).toEqual(['OVERDUE']);
    const [row] = await fuRow('OVERDUE', lead.id);
    expect(row.openTask).toBe(false);
    expect(row.overdue).toBe(true);
    expect(row.id).toBe(`followup:${lead.id}`);
  });

  it('2 past date + pending task → Overdue with the task attached; Quick complete keeps the lead in Overdue', async () => {
    const { lead, task } = await scheduledOn(addDays(today, -2));
    const [row] = await fuRow('OVERDUE', lead.id);
    expect(row).toMatchObject({ id: task.id, openTask: true, leadId: lead.id });
    expect((await complete(row.id)).status).toBe(200);
    expect(await followUpBucketsOf(lead.id)).toEqual(['OVERDUE']);
  });

  it('3 future date → Upcoming only', async () => {
    const { lead } = await scheduledOn(addDays(today, 2));
    expect(await followUpBucketsOf(lead.id)).toEqual(['UPCOMING']);
  });

  it('4 completed + new future date → Upcoming, not Overdue', async () => {
    const { lead, task } = await scheduledOn(addDays(today, -1));
    expect((await complete(task.id, { nextFollowUp: addDays(today, 3) })).status).toBe(200);
    expect(await followUpBucketsOf(lead.id)).toEqual(['UPCOMING']);
  });

  it('5 completed + new past date → Overdue with the NEW task attached', async () => {
    const { lead, task } = await scheduledOn(addDays(today, -5));
    expect((await complete(task.id, { nextFollowUp: addDays(today, -2) })).status).toBe(200);
    const rows = await fuRow('OVERDUE', lead.id);
    expect(rows).toHaveLength(1);
    expect(rows[0].openTask).toBe(true);
    expect(rows[0].id).not.toBe(task.id);
    expect(istDay(rows[0].scheduledAt)).toBe(addDays(today, -2));
  });

  it('6 null date → no bucket', async () => {
    const lead = await seedLead(T.tenantId, { stage: LeadStage.NEW, followUpDate: null });
    expect(await followUpBucketsOf(lead.id)).toEqual([]);
  });

  it('7 several follow-ups in history → one row, the latest date', async () => {
    const lead = await seedLead(T.tenantId, { stage: LeadStage.FOLLOW_UP, followUpDate: canonical(addDays(today, -3)) });
    await seedTask(T.tenantId, lead.id, canonical(addDays(today, -5)), { state: LeadActivityState.COMPLETED });
    await seedTask(T.tenantId, lead.id, canonical(addDays(today, -3)), { state: LeadActivityState.COMPLETED });
    const rows = await fuRow('OVERDUE', lead.id);
    expect(rows).toHaveLength(1);
    expect(istDay(rows[0].scheduledAt)).toBe(addDays(today, -3));
  });

  it('8 completed today → stays in Due Today', async () => {
    const { lead, task } = await scheduledOn(today);
    expect((await complete(task.id)).status).toBe(200);
    expect(await followUpBucketsOf(lead.id)).toEqual(['DUE_TODAY']);
  });

  it('9 a date set at create and at import → Upcoming', async () => {
    const day = addDays(today, 4);
    const created = await call('POST', '/leads', T.org.token, { firstName: 'Cre', lastName: 'Ated', email: `c-${uid()}@test.invalid`, stage: 'FOLLOW_UP', followUpDate: day });
    expect(created.status).toBe(201);
    const email = `i-${uid()}@test.invalid`;
    expect((await call('POST', '/leads/import', T.org.token, { rows: [{ firstName: 'Imp', lastName: 'Orted', email, stage: 'FOLLOW_UP', followUpDate: day }] })).status).toBe(200);
    const imported = await prisma.lead.findFirstOrThrow({ where: { tenantId: T.tenantId, email } });
    expect(await followUpBucketsOf(created.body.data.id)).toEqual(['UPCOMING']);
    expect(await followUpBucketsOf(imported.id)).toEqual(['UPCOMING']);
  });

  it('10 IST day edges (independent oracle): IST midnight → Due Today, one ms before → Overdue', async () => {
    const atStart = await seedLead(T.tenantId, { followUpDate: istMidnight(today) });
    const justBefore = await seedLead(T.tenantId, { followUpDate: new Date(istMidnight(today).getTime() - 1) });
    expect(await followUpBucketsOf(atStart.id)).toEqual(['DUE_TODAY']);
    expect(await followUpBucketsOf(justBefore.id)).toEqual(['OVERDUE']);
  });

  it('11 stage exit → no row; a legacy dated QUALIFIED lead → no FOLLOW_UP row, its pending task stays a TASK row', async () => {
    const { lead } = await scheduledOn(addDays(today, -1));
    expect((await call('PUT', `/leads/${lead.id}`, T.org.token, { stage: 'QUALIFIED' })).status).toBe(200);
    expect(await followUpBucketsOf(lead.id)).toEqual([]);

    const legacy = await seedLead(T.tenantId, { stage: LeadStage.QUALIFIED, followUpDate: canonical(addDays(today, -1)) });
    const legacyTask = await seedTask(T.tenantId, legacy.id, canonical(addDays(today, -1)));
    expect(await followUpBucketsOf(legacy.id)).toEqual([]);
    const taskRows = (await list('OVERDUE')).data.filter(r => r.leadId === legacy.id);
    expect(taskRows.map(r => [r.kind, r.id])).toEqual([['TASK', legacyTask.id]]);
  });

  it('12 a pending meeting in the past → a TASK row in Overdue', async () => {
    const lead = await seedLead(T.tenantId, { stage: LeadStage.NEW, followUpDate: null });
    const m = await seedTask(T.tenantId, lead.id, new Date(istMidnight(today).getTime() - 3_600_000), { type: LeadActivityType.MEETING_SCHEDULED });
    const rows = (await list('OVERDUE')).data.filter(r => r.leadId === lead.id);
    expect(rows.map(r => [r.kind, r.id, r.openTask])).toEqual([['TASK', m.id, true]]);
  });

  it('18 every row in every bucket carries leadId, kind, openTask, overdue', async () => {
    for (const b of BUCKETS) {
      const { data } = await list(b);
      expect(data.length).toBeGreaterThan(0);
      for (const r of data) {
        expect(typeof r.leadId).toBe('string');
        expect(['FOLLOW_UP', 'TASK']).toContain(r.kind);
        expect(typeof r.openTask).toBe('boolean');
        expect(r.overdue).toBe(b === 'OVERDUE');
      }
    }
  });
});

describe('merge contract: order, pagination, totals', () => {
  const sortKey = (r: any) => [new Date(r.scheduledAt).getTime(), r.kind === 'FOLLOW_UP' ? r.leadId : r.id] as const;
  const cmp = (a: any, b: any) => { const [da, ia] = sortKey(a); const [db, ib] = sortKey(b); return da - db || (ia < ib ? -1 : ia > ib ? 1 : 0); };
  let P: Awaited<ReturnType<typeof mkTenant>>;

  beforeAll(async () => {
    P = await mkTenant();
    for (let i = 1; i <= 7; i++) {
      const lead = await seedLead(P.tenantId, { followUpDate: canonical(addDays(today, -i)) });
      if (i % 2) await seedTask(P.tenantId, lead.id, canonical(addDays(today, -i)));
    }
    for (let i = 1; i <= 5; i++) {
      const lead = await seedLead(P.tenantId, { stage: LeadStage.NEW, followUpDate: null });
      await seedTask(P.tenantId, lead.id, new Date(istMidnight(addDays(today, -i)).getTime() + 3_600_000 * i), { type: LeadActivityType.MEETING_SCHEDULED });
    }
  }, 60_000);

  it('13 order parity: rows interleave FOLLOW_UP and TASK in ascending (date, id) order', async () => {
    const { data, total } = await list('OVERDUE', P.org.token);
    expect(total).toBe(12);
    expect(new Set(data.map(r => r.kind))).toEqual(new Set(['FOLLOW_UP', 'TASK']));
    expect(data).toEqual([...data].sort(cmp));
  });

  it('14 page walk: union = full set, no duplicates, total constant, order preserved', async () => {
    const full = (await list('OVERDUE', P.org.token)).data;
    const seen: any[] = [];
    for (let page = 1; page < 10; page++) {
      const r = await call('GET', `/lead-activities?filter=OVERDUE&page=${page}&pageSize=5`, P.org.token);
      expect(r.body.total).toBe(12);
      if (!r.body.data.length) break;
      seen.push(...r.body.data);
    }
    const key = (r: any) => `${r.kind}:${r.id}`;
    expect(seen.map(key)).toEqual(full.map(key));
    expect(new Set(seen.map(key)).size).toBe(12);
  });

  it('15 bulk-complete every open task → same leads remain (task-less), totals unchanged', async () => {
    const Q = await mkTenant();
    const leadIds: string[] = [];
    for (let i = 1; i <= 4; i++) {
      const lead = await seedLead(Q.tenantId, { followUpDate: canonical(addDays(today, -i)) });
      await seedTask(Q.tenantId, lead.id, canonical(addDays(today, -i)));
      leadIds.push(lead.id);
    }
    const before = await list('OVERDUE', Q.org.token);
    const taskIds = before.data.filter(r => r.openTask).map(r => r.id);
    expect(taskIds).toHaveLength(4);
    expect((await call('POST', '/lead-activities/bulk-complete', Q.org.token, { ids: taskIds })).body.count).toBe(4);
    const after = await list('OVERDUE', Q.org.token);
    expect(after.total).toBe(before.total);
    expect(after.data.map(r => r.leadId).sort()).toEqual([...leadIds].sort());
    expect(after.data.every(r => r.openTask === false)).toBe(true);
  });

  it('16 a task-less row id is never sent to Prisma: complete → 404, bulk → count 0', async () => {
    const lead = await seedLead(T.tenantId, { followUpDate: canonical(addDays(today, -1)) });
    expect((await complete(`followup:${lead.id}`)).status).toBe(404);
    const bulk = await call('POST', '/lead-activities/bulk-complete', T.org.token, { ids: [`followup:${lead.id}`] });
    expect(bulk.status).toBe(200);
    expect(bulk.body.count).toBe(0);
  });
});

describe('scope (Issue 1 guard)', () => {
  it('17 OWN sees only its own leads; search cannot widen; another tenant never appears', async () => {
    const mine = await seedLead(T.tenantId, { followUpDate: canonical(addDays(today, -1)), ownerId: T.own.id, firstName: 'Scopeown' });
    const theirs = await seedLead(T.tenantId, { followUpDate: canonical(addDays(today, -1)), ownerId: T.org.id, firstName: 'Scopeown' });
    await seedTask(T.tenantId, theirs.id, new Date(istMidnight(today).getTime() - 60_000), { type: LeadActivityType.MEETING_SCHEDULED });
    const other = await mkTenant();
    const foreign = await seedLead(other.tenantId, { followUpDate: canonical(addDays(today, -1)), firstName: 'Scopeown' });

    const own = await list('OVERDUE', T.own.token);
    const ownIds = own.data.map(r => r.leadId);
    expect(ownIds).toContain(mine.id);
    expect(ownIds).not.toContain(theirs.id);
    const searched = await list('OVERDUE', T.own.token, '&search=Scopeown');
    expect(searched.data.map(r => r.leadId)).toEqual([mine.id]);
    expect(searched.total).toBeLessThanOrEqual(own.total);

    for (const b of BUCKETS) {
      expect((await list(b)).data.map(r => r.leadId)).not.toContain(foreign.id);
      expect((await list(b, T.org.token, '&search=Scopeown')).data.map(r => r.leadId)).not.toContain(foreign.id);
    }
  });
});

// ─── BE-4: followUpBucket on every lead payload == the tab the lead is in ───────
describe('payload parity: followUpBucket on every lead surface', () => {
  const dayFor: Record<Bucket, number> = { OVERDUE: -2, DUE_TODAY: 0, UPCOMING: 3 };

  for (const b of BUCKETS) {
    it(`${b}: list, GET /:id, GET /:id?caseId=, PUT, POST, export, waiting-higher-authority all say ${b}`, async () => {
      const tag = `Par${uid().slice(0, 8)}`;
      const created = await call('POST', '/leads', T.org.token, {
        firstName: tag, lastName: 'Parity', email: `${tag}@test.invalid`, stage: 'FOLLOW_UP', followUpDate: addDays(today, dayFor[b]),
      });
      expect(created.status).toBe(201);
      const id = created.body.data.id as string;
      expect(await followUpBucketsOf(id)).toEqual([b]);           // the tab the lead is in

      const surfaces: Record<string, unknown> = {
        'POST /leads': created.body.data.followUpBucket,
        'GET /leads': (await call('GET', `/leads?search=${tag}`, T.org.token)).body.data.find((l: any) => l.id === id)?.followUpBucket,
        'GET /leads/:id': (await call('GET', `/leads/${id}`, T.org.token)).body.followUpBucket,
        'GET /leads/:id?caseId=': (await call('GET', `/leads/${id}?caseId=${uid()}`, T.org.token)).body.followUpBucket,
        'PUT /leads/:id': (await call('PUT', `/leads/${id}`, T.org.token, { priority: 'HIGH' })).body.data.followUpBucket,
        'GET /leads/export': (await call('GET', `/leads/export?search=${tag}`, T.org.token)).body.data.find((l: any) => l.id === id)?.followUpBucket,
        'POST waiting-higher-authority': (await call('POST', `/leads/${id}/waiting-higher-authority`, T.org.token, { value: true })).body.data.followUpBucket,
      };
      expect(surfaces).toEqual(Object.fromEntries(Object.keys(surfaces).map(k => [k, b])));
    });
  }

  it('no date / stage exited: every surface says null and the lead is in no tab', async () => {
    const tag = `Par${uid().slice(0, 8)}`;
    const created = await call('POST', '/leads', T.org.token, { firstName: tag, lastName: 'Parity', email: `${tag}@test.invalid`, stage: 'FOLLOW_UP', followUpDate: addDays(today, -1) });
    const id = created.body.data.id as string;
    const put = await call('PUT', `/leads/${id}`, T.org.token, { stage: 'QUALIFIED' });
    expect(put.body.data.followUpBucket).toBeNull();
    expect((await call('GET', `/leads/${id}`, T.org.token)).body.followUpBucket).toBeNull();
    expect((await call('GET', `/leads?search=${tag}`, T.org.token)).body.data[0].followUpBucket).toBeNull();
    expect(await followUpBucketsOf(id)).toEqual([]);
  });
});
