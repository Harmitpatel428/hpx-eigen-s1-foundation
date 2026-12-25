/**
 * GET /dashboard/journeys — where each client stood and since when. Only recorded dates, only the caller's clients,
 * and where everyone stands today must equal the Overview figures. Real app, real PostgreSQL.
 */
import 'dotenv/config';
import * as crypto from 'crypto';
import * as http from 'http';
import * as jwt from 'jsonwebtoken';
import { describe, it, beforeAll, afterAll, expect } from '@jest/globals';
import { PrismaClient, ScopeType, UserStatus, Prisma, DocCaseStatus, DocEventType, HandoffState, LeadStage } from '@prisma/client';
import app from '../../src/app';
import { prisma as appPrisma } from '../../src/db';

const prisma = new PrismaClient();
const uid = () => crypto.randomUUID();
const ago = (n: number) => new Date(Date.now() - n * 86_400_000);
type Actor = { id: string; token: string };

let server: http.Server; let base: string; let T: string; let other: string; let forged: string;
let admin: Actor; let sales: Actor; let docs: Actor; let proc: Actor; let nobody: Actor;

const call = async (path: string, a: Actor) => {
  const r = await fetch(`${base}/api/v1${path}`, { headers: { Authorization: `Bearer ${a.token}` } });
  return { status: r.status, body: await r.json() as any };
};
const journeys = async (a: Actor): Promise<any[]> => (await call('/dashboard/journeys', a)).body.data.journeys;
const paths = (js: any[]) => Object.fromEntries(js.map(j => [j.name, j.path]));

async function mkTenant() {
  const id = uid();
  await prisma.tenant.create({ data: { id, name: `JN-${id.slice(0, 8)}` } });
  return id;
}
async function mkActor(tenantId: string, slugs: string[], isSystem = false): Promise<Actor> {
  const user = await prisma.user.create({ data: { id: uid(), tenantId, email: `jn-${uid()}@test.invalid`, password: 'x', status: UserStatus.ACTIVE } });
  const role = await prisma.role.create({ data: { tenantId, name: `JN-${uid().slice(0, 8)}`, isSystem } });
  const perms = await prisma.permission.findMany({ where: { slug: { in: slugs } }, select: { id: true } });
  if (perms.length !== new Set(slugs).size) throw new Error('permission not seeded');
  await prisma.rolePermission.createMany({ data: perms.map(p => ({ roleId: role.id, permissionId: p.id })) });
  await prisma.userRole.create({ data: { userId: user.id, roleId: role.id, scopeType: ScopeType.ORGANIZATION } });
  const sid = uid();
  await prisma.session.create({ data: { id: sid, userId: user.id, tenantId, status: 'ACTIVE', expiresAt: new Date(Date.now() + 3_600_000), ipAddress: '127.0.0.1', refreshTokenHash: crypto.createHash('sha256').update(uid()).digest('hex') } });
  return { id: user.id, token: jwt.sign({ sessionId: sid, userId: user.id, tenantId }, process.env.JWT_SECRET ?? 'test-jwt-secret', { expiresIn: '1h' }) };
}
/** A lead added `created` days ago, with its stage moves as [days ago, from, to]. */
async function mkLead(company: string, created: number, stage: LeadStage, moves: [number, LeadStage, LeadStage][] = [], d: Partial<Prisma.LeadUncheckedCreateInput> = {}, tenantId = T) {
  const lead = await prisma.lead.create({ data: { tenantId, firstName: 'J', lastName: 'N', company, stage, createdAt: ago(created), ...d } });
  await prisma.leadActivity.createMany({ data: moves.map(([n, from, to]) => ({ tenantId, leadId: lead.id, type: 'STAGE_CHANGE' as const, subject: 'Stage changed', metadata: { from, to }, createdAt: ago(n) })) });
  return lead.id;
}
async function mkCase(leadId: string, status: DocCaseStatus, d: Partial<Prisma.DocCaseUncheckedCreateInput>, events: [number, DocEventType][] = []) {
  const c = await prisma.docCase.create({ data: { tenantId: T, leadId, createdBy: uid(), status, handoffState: HandoffState.ACCEPTED, ...d } });
  await prisma.docCaseEvent.createMany({ data: events.map(([n, eventType]) => ({ tenantId: T, caseId: c.id, eventType, createdAt: ago(n) })) });
  return c.id;
}

beforeAll(async () => {
  server = http.createServer(app);
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  [T, other, forged] = await Promise.all([mkTenant(), mkTenant(), mkTenant()]);
  const ALL = ['lead:view', 'opportunity:view', 'doc:view', 'doc:case:view-all', 'process:view', 'process:case:view-all'];
  [admin, sales, docs, proc, nobody] = await Promise.all([
    mkActor(T, ALL, true), mkActor(T, ['lead:view']), mkActor(T, ['doc:view', 'doc:case:view-all']), mkActor(T, ['process:view', 'process:case:view-all']), mkActor(T, []),
  ]);

  await mkLead('Waiting', 134, 'FOLLOW_UP', [[120, 'NEW', 'FOLLOW_UP']], { ownerId: sales.id, expectedValue: 425_000 });
  await mkLead('Imported over', 50, 'QUALIFIED', [[40, 'NEW', 'FOLLOW_UP']]);
  await mkLead('Lost', 60, 'DISQUALIFIED', [[20, 'NEW', 'DISQUALIFIED']]);
  await mkLead('Lost long ago', 200, 'DISQUALIFIED', [[150, 'NEW', 'DISQUALIFIED']]);
  await mkLead('Other tenant', 5, 'NEW', [], {}, other);
  const Q: [number, LeadStage, LeadStage][] = [[30, 'NEW', 'QUALIFIED']];
  await mkCase(await mkLead('Won', 100, 'QUALIFIED', [[95, 'NEW', 'QUALIFIED']], { ownerId: sales.id }), 'ACTIVE', { caseNumber: `HPX-JN${uid().slice(0, 6)}`, acceptedAt: ago(80) }, [[82, 'HANDOFF_CREATED'], [80, 'HANDOFF_ACCEPTED']]);
  await mkCase(await mkLead('Handed over', 40, 'QUALIFIED', Q), 'INCOMING', { handoffState: 'HANDED_OFF', handoffAt: ago(3) }, [[3, 'HANDOFF_CREATED']]);
  await mkCase(await mkLead('Ready', 40, 'QUALIFIED', Q), 'DOCUMENTATION_READY', { isReady: true, acceptedAt: ago(25) }, [[26, 'HANDOFF_CREATED'], [25, 'HANDOFF_ACCEPTED']]);
  await mkCase(await mkLead('Turned back', 40, 'QUALIFIED', Q), 'RETURNED_TO_DOCUMENTATION', { processHandoffState: 'RETURNED', acceptedAt: ago(25), transferredAt: ago(10), processReturnedAt: ago(6) },
    [[26, 'HANDOFF_CREATED'], [25, 'HANDOFF_ACCEPTED'], [10, 'PROCESS_REVIEW_REQUESTED'], [6, 'PROCESS_HANDOFF_RETURNED']]);
  await mkCase(await mkLead('Back in Sales', 40, 'QUALIFIED', Q), 'RETURNED', { handoffState: 'RETURNED', acceptedAt: ago(25), returnedAt: ago(5) }, [[26, 'HANDOFF_CREATED'], [25, 'HANDOFF_ACCEPTED'], [5, 'CASE_RETURNED']]);
  await mkCase(await mkLead('Back after months', 150, 'QUALIFIED', [[130, 'NEW', 'QUALIFIED']]), 'RETURNED', { handoffState: 'RETURNED', acceptedAt: ago(120), returnedAt: ago(5) }, [[121, 'HANDOFF_CREATED'], [120, 'HANDOFF_ACCEPTED'], [5, 'CASE_RETURNED']]);
  // Closed after Documentation accepted it, and opened again: that leaves a date column and no event.
  await mkCase(await mkLead('Reopened', 60, 'QUALIFIED', Q), 'INCOMING', { acceptedAt: ago(25), reopenedAt: ago(4) }, [[26, 'HANDOFF_CREATED'], [25, 'HANDOFF_ACCEPTED']]);
  // Documentation opened the case itself: no handover, so nothing to accept.
  await mkCase(await mkLead('Opened directly', 50, 'QUALIFIED', Q, { ownerId: sales.id }), 'ACTIVE', { handoffState: 'NONE', createdAt: ago(15) });
  // No events at all: only the case's own date columns.
  await mkCase(await mkLead('Older case', 70, 'QUALIFIED'), 'TRANSFERRED_TO_PROCESS', { processHandoffState: 'ACCEPTED', acceptedAt: ago(60), transferredAt: ago(30), processAcceptedAt: ago(28) });
  await mkCase(await mkLead('Finished', 80, 'QUALIFIED'), 'TRANSFERRED_TO_PROCESS', { processHandoffState: 'COMPLETED', acceptedAt: ago(60), transferredAt: ago(30), processAcceptedAt: ago(28), processCompletedAt: ago(4) });
});

afterAll(async () => {
  await new Promise<void>(r => server.close(() => r()));
  for (const tenantId of [T, other, forged]) {
    await prisma.docCase.deleteMany({ where: { tenantId } });
    await prisma.lead.deleteMany({ where: { tenantId } });
    await prisma.session.deleteMany({ where: { tenantId } });
    await prisma.userRole.deleteMany({ where: { user: { tenantId } } });
    await prisma.role.deleteMany({ where: { tenantId } });
    await prisma.user.deleteMany({ where: { tenantId } });
    await prisma.tenant.delete({ where: { id: tenantId } }).catch(() => {});
  }
  await prisma.$disconnect();
  await appPrisma.$disconnect();
});

describe('where each client stood, and since when', () => {
  it('follows the recorded moves, back and forth', async () => {
    const p = paths(await journeys(admin));
    expect(p.Waiting).toEqual([[120, 'FOLLOW_UP']]); // what came before the window is where the client stood when it began
    expect(p.Won).toEqual([[100, 'NEW'], [95, 'QUALIFIED'], [80, 'ACTIVE']]); // a win keeps its start
    expect(p['Turned back']).toEqual([[40, 'NEW'], [30, 'QUALIFIED'], [25, 'ACTIVE'], [10, 'PENDING_PROCESS_REVIEW'], [6, 'RETURNED_TO_DOCUMENTATION']]);
    expect(p['Back in Sales']).toEqual([[40, 'NEW'], [30, 'QUALIFIED'], [25, 'ACTIVE'], [5, 'QUALIFIED']]);
    expect(p.Lost).toEqual([[60, 'NEW'], [20, 'DISQUALIFIED']]);
    expect(p['Handed over']).toEqual([[40, 'NEW'], [30, 'QUALIFIED']]); // an open deal until Documentation accepts it
    expect(p.Reopened).toEqual([[60, 'NEW'], [30, 'QUALIFIED'], [25, 'ACTIVE'], [4, 'INCOMING']]);
    expect(p['Opened directly']).toEqual([[50, 'NEW'], [30, 'QUALIFIED'], [15, 'ACTIVE']]);
  });

  it('uses the case dates when there are no events', async () => {
    const p = paths(await journeys(admin));
    expect(p['Older case']).toEqual([[70, 'QUALIFIED'], [60, 'ACTIVE'], [30, 'PENDING_PROCESS_REVIEW'], [28, 'TRANSFERRED_TO_PROCESS']]);
    expect(p.Finished.at(-1)).toEqual([4, 'COMPLETED']);
  });

  it('marks a move nobody dated instead of inventing a date', async () => {
    const p = paths(await journeys(admin));
    expect(p['Imported over']).toEqual([[50, 'NEW'], [40, 'FOLLOW_UP'], [0, 'QUALIFIED', 1]]);
    expect(p.Ready.at(-1)).toEqual([0, 'DOCUMENTATION_READY', 1]);
  });

  it('leaves out what ended before the window, and other organisations', async () => {
    const names = (await journeys(admin)).map(j => j.name);
    expect(names).toHaveLength(13);
    expect(names).not.toContain('Lost long ago');
    expect(names).not.toContain('Other tenant');
  });

  it('puts as many clients at each station today as the Overview figures count', async () => {
    const js = await journeys(admin);
    const at = (s: string) => js.filter(j => j.path.at(-1)[1] === s).length;
    const [m, k, p] = await Promise.all(['/dashboard/metrics', '/documentation/dashboard', '/process/dashboard'].map(async u => (await call(u, admin)).body.data));
    m.pipelineByStage.forEach((s: any) => expect([s.stage, at(s.stage)]).toEqual([s.stage, s.count]));
    expect(js.reduce((n, j) => n + (j.value ?? 0), 0)).toBe(m.pipelineValue);
    expect([at('ACTIVE'), at('DOCUMENTATION_READY'), at('PENDING_PROCESS_REVIEW'), at('RETURNED_TO_DOCUMENTATION')]).toEqual([k.activeCases, k.readyCases, k.pendingProcessReview, k.returnedToDocumentation]);
    expect([at('PENDING_PROCESS_REVIEW'), at('TRANSFERRED_TO_PROCESS'), at('RETURNED_TO_DOCUMENTATION'), at('COMPLETED')]).toEqual([p.incoming, p.processing, p.returned, p.completed]);
    const won = js.filter(j => j.won !== undefined);
    expect([won.length, js.filter(j => j.lost).length]).toEqual([m.wonCount, m.lostCount]);
    expect(won.reduce((n, j) => n + j.created - j.won, 0) / won.length).toBeCloseTo(m.avgVelocityDays, 0);
  });

  it('a made-up stage move can neither change another client nor break the page', async () => {
    const boss = await mkActor(forged, ['lead:view', 'lead:edit'], true);
    const mine = await mkLead('Mine', 30, LeadStage.NEW, [], {}, forged), theirs = await mkLead('Other', 50, LeadStage.QUALIFIED, [], {}, forged);
    const row = (id: string) => `NEW\x1e${id}\x1fDISQUALIFIED\x1f0\x1f999\x1f`; // each forges the other, whichever is read last
    for (const [leadId, to] of [[mine, row(theirs)], [theirs, row(mine)], [mine, 'NEW\x1d\x1c\x1d'], [mine, 'NEW\x1e\x1e\x1f'], [mine, '']]) {
      const made = await fetch(`${base}/api/v1/lead-activities`, { method: 'POST', headers: { Authorization: `Bearer ${boss.token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ leadId, type: 'STAGE_CHANGE', subject: 'Forged', metadata: { from: to, to } }) });
      expect(made.status).toBe(201);
    }
    const js = await journeys(boss);
    expect(js.map(j => j.name).sort()).toEqual(['Mine', 'Other']);
    expect(js.map(j => [j.name, j.created, j.path.at(-1)[1], j.lost]).sort()).toEqual([['Mine', 30, 'NEW', undefined], ['Other', 50, 'QUALIFIED', undefined]]);
  });
});

describe('each role sees its own departments and clients', () => {
  it('Sales sees its own leads up to the win, without values or case numbers', async () => {
    const js = await journeys(sales);
    expect(paths(js)).toEqual({ Waiting: [[120, 'FOLLOW_UP']], Won: [[100, 'NEW'], [95, 'QUALIFIED'], [80, 'WON']], 'Opened directly': [[50, 'NEW'], [30, 'QUALIFIED'], [15, 'WON']] });
    expect(js.map(j => [j.name, j.won]).sort()).toEqual([['Opened directly', 15], ['Waiting', undefined], ['Won', 80]]);
    expect(js.every(j => !('value' in j) && !('caseNumber' in j) && !('caseId' in j))).toBe(true);
  });

  it('Documentation sees cases from the handover on, not the Sales history', async () => {
    const js = await journeys(docs), p = paths(js);
    expect(p.Won).toEqual([[82, 'INCOMING'], [80, 'ACTIVE']]);
    expect(p['Handed over']).toEqual([[3, 'INCOMING']]);
    expect(p['Back in Sales'].at(-1)).toEqual([5, 'LEFT']);
    expect(p['Back after months']).toEqual([[120, 'ACTIVE'], [5, 'LEFT']]); // accepted before the window, sent back inside it
    expect(p['Older case'].at(-1)).toEqual([28, 'WITH_PROCESS']);
    expect(js.every(j => !('value' in j) && !('created' in j) && !('won' in j))).toBe(true);
    expect(js.some(j => j.name === 'Waiting')).toBe(false);
  });

  it('Process sees only what was handed to it', async () => {
    expect(paths(await journeys(proc))).toEqual({
      'Turned back': [[10, 'PENDING_PROCESS_REVIEW'], [6, 'RETURNED_TO_DOCUMENTATION']],
      'Older case': [[30, 'PENDING_PROCESS_REVIEW'], [28, 'TRANSFERRED_TO_PROCESS']],
      Finished: [[30, 'PENDING_PROCESS_REVIEW'], [28, 'TRANSFERRED_TO_PROCESS'], [4, 'COMPLETED']],
    });
  });

  it('answers 403 to a role without any department', async () => {
    expect((await call('/dashboard/journeys', nobody)).status).toBe(403);
  });
});
