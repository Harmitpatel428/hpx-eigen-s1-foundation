/**
 * Deleting leads through the real app: real router and error handler, and the production Prisma client
 * (src/db.ts, with its tenant/soft-delete $extends; the other lead suites hand the router a bare client).
 * A delete and its audit row are all-or-nothing, and a trigger or rule made by hand is reported.
 */
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { describe, it, beforeAll, afterAll, expect } from '@jest/globals';
import { Prisma, ScopeType, Tenant } from '@prisma/client';
import { openWorld, World, Person } from '../helpers/world';
import { strayDatabaseRules } from '../../src/config/stray-db-rules';
import { prisma as appPrisma } from '../../src/db';

const NOTHING = 'Nothing was deleted. Some of these leads were already deleted or are not yours to delete. Refresh and try again.';

const RELEASE = path.join(__dirname, '../../prisma/migrations/20261226000000_switch_off_stray_lead_triggers/migration.sql');

let w: World;
let firm: Tenant;
let admin: Person;

beforeAll(async () => {
  w = await openWorld();
  firm = await w.firm('lead-delete');
  admin = await w.staff(firm, 'admin');
}, 30_000);

afterAll(async () => { await w.close(); }, 60_000);

const mkLead = (data: Partial<Prisma.LeadUncheckedCreateInput> = {}) =>
  w.prisma.lead.create({ data: { tenantId: firm.id, firstName: 'Del', lastName: 'Me', ownerId: admin.id, ...data } });
const row = async (id: string) => (await w.prisma.lead.findUnique({ where: { id } }))!;
const isDeleted = async (...ids: string[]) => Promise.all(ids.map(async (id) => (await row(id)).deletedAt !== null));
const del = (id: string, as: Person = admin) => w.call('DELETE', `/leads/${id}`, { as });
const bulk = (ids: string[], as: Person = admin) => w.call('POST', '/leads/bulk-delete', { as, body: { ids } });
const restore = (id: string) => w.call('POST', `/leads/${id}/restore`, { as: admin });
const deleteAudits = () =>
  w.prisma.auditLog.count({ where: { tenantId: firm.id, eventType: { in: ['LEAD_DELETED', 'LEADS_BULK_DELETED'] } } });

/** A trigger that exists only while `run` does, for this firm's rows only (the test database is shared). */
async function withTrigger(on: string, body: (probe: string) => string, run: (probe: string) => Promise<void>) {
  const probe = `zz_probe_${crypto.randomBytes(4).toString('hex')}`;
  const sql = (s: string) => w.prisma.$executeRawUnsafe(s);
  try {
    await sql(`CREATE TABLE "${probe}" (only_column text)`);
    await sql(`CREATE FUNCTION "${probe}_fn"() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN ${body(probe)}; RETURN NEW; END $$`);
    await sql(`CREATE TRIGGER "${probe}" ${on} EXECUTE FUNCTION "${probe}_fn"()`);
    await run(probe);
  } finally {
    await sql(`DROP FUNCTION IF EXISTS "${probe}_fn"() CASCADE`); // takes the trigger with it
    await sql(`DROP TABLE IF EXISTS "${probe}"`);
  }
}

describe('deleting leads', () => {
  it('single: 204, soft-deleted, one audit row', async () => {
    const lead = await mkLead();
    const before = await deleteAudits();
    expect((await del(lead.id)).status).toBe(204);
    expect(await isDeleted(lead.id)).toEqual([true]);
    expect(await deleteAudits()).toBe(before + 1);
    expect(await w.prisma.auditLog.count({ where: { tenantId: firm.id, eventType: 'LEAD_DELETED', entityId: lead.id } })).toBe(1);
  });

  it('bulk: deletes every distinct id, and the audit row names them', async () => {
    const [a, b] = [await mkLead(), await mkLead()];
    const res = await bulk([a.id, b.id, a.id]);
    expect([res.status, res.body.data]).toEqual([200, { count: 2 }]);
    expect(await isDeleted(a.id, b.id)).toEqual([true, true]);
    const audit = await w.prisma.auditLog.findFirst({
      where: { tenantId: firm.id, eventType: 'LEADS_BULK_DELETED' }, orderBy: { createdAt: 'desc' },
    });
    expect([audit?.entityId, audit?.payload]).toEqual(['bulk:2', { count: 2, leadIds: [a.id, b.id] }]);
  });

  it('bulk with one already-deleted id: 409, nothing changes, no audit row', async () => {
    const deletedAt = new Date(Date.now() - 60_000);
    const [live, dead] = [await mkLead(), await mkLead({ deletedAt })];
    const before = await deleteAudits();
    const res = await bulk([live.id, dead.id]);
    expect([res.status, res.body.code, res.body.message, res.body.retryTag])
      .toEqual([409, 'NOTHING_DELETED', NOTHING, 'USER_ACTION_REQUIRED']);
    expect((await row(live.id)).deletedAt).toBeNull();
    expect((await row(dead.id)).deletedAt).toEqual(deletedAt);
    expect(await deleteAudits()).toBe(before);
  });

  it("bulk with another firm's id, or one out of view: the same 409, nothing changes", async () => {
    const other = await w.firm('lead-delete-other');
    const theirs = await w.prisma.lead.create({ data: { tenantId: other.id, firstName: 'Their', lastName: 'Lead' } });
    const rep = await w.staff(firm, ['lead:view', 'lead:delete'], {}, ScopeType.OWN);
    const mine = await mkLead({ ownerId: rep.id });
    const notMine = await mkLead();
    const before = await deleteAudits();
    expect((await del(theirs.id)).status).toBe(404); // single delete, even for the org-wide admin
    for (const id of [theirs.id, notMine.id]) {
      const res = await bulk([mine.id, id], rep);
      expect([res.status, res.body.code, res.body.message]).toEqual([409, 'NOTHING_DELETED', NOTHING]);
    }
    expect(await isDeleted(mine.id, theirs.id, notMine.id)).toEqual([false, false, false]);
    expect(await deleteAudits()).toBe(before);
  });

  it('two single deletes at once: one 204, one 404, exactly one audit row', async () => {
    const lead = await mkLead();
    const before = await deleteAudits();
    const res = await Promise.all([del(lead.id), del(lead.id)]);
    expect(res.map((r) => r.status).sort()).toEqual([204, 404]);
    expect(await deleteAudits()).toBe(before + 1);
  });

  it('two bulk deletes of the same ids at once: one 200, one 409', async () => {
    const ids = [(await mkLead()).id, (await mkLead()).id];
    const before = await deleteAudits();
    const res = await Promise.all([bulk(ids), bulk(ids)]);
    expect(res.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(await isDeleted(...ids)).toEqual([true, true]);
    expect(await deleteAudits()).toBe(before + 1);
  });

  it('without lead:delete: 403, nothing changes', async () => {
    const viewer = await w.staff(firm, ['lead:view'], {}, ScopeType.OWN);
    const lead = await mkLead({ ownerId: viewer.id });
    expect((await del(lead.id, viewer)).status).toBe(403);
    expect((await bulk([lead.id], viewer)).status).toBe(403);
    expect(await isDeleted(lead.id)).toEqual([false]);
  });

  it('already deleted: 404', async () => {
    const lead = await mkLead({ deletedAt: new Date() });
    expect((await del(lead.id)).status).toBe(404);
  });

  it('a lead with a documentation case and an activity is soft-deleted, and both rows remain', async () => {
    const lead = await mkLead();
    const docCase = await w.prisma.docCase.create({ data: { tenantId: firm.id, leadId: lead.id, createdBy: admin.id, status: 'CLOSED_NO_DOCS' } });
    const activity = await w.prisma.leadActivity.create({ data: { tenantId: firm.id, leadId: lead.id, actorUserId: admin.id, type: 'OTHER', subject: 'Rang' } });
    expect((await del(lead.id)).status).toBe(204);
    expect(await isDeleted(lead.id)).toEqual([true]);
    expect(await w.prisma.docCase.findUnique({ where: { id: docCase.id } })).toEqual(docCase);
    expect(await w.prisma.leadActivity.findUnique({ where: { id: activity.id } })).toEqual(activity);
  });

  it('OWN scope: a managerId counts only with lead:view:assigned-by-me', async () => {
    const plain = await w.staff(firm, ['lead:view', 'lead:delete'], {}, ScopeType.OWN);
    const assigner = await w.staff(firm, ['lead:view', 'lead:delete', 'lead:view:assigned-by-me'], {}, ScopeType.OWN);
    const [a, b] = [await mkLead({ managerId: plain.id }), await mkLead({ managerId: assigner.id })];
    expect((await del(a.id, plain)).status).toBe(404);
    expect((await del(b.id, assigner)).status).toBe(204);
    expect(await isDeleted(a.id, b.id)).toEqual([false, true]);
  });

  it('DEPARTMENT scope without Organization Admin deletes an own lead (the lead view is assigned-only)', async () => {
    const rep = await w.staff(firm, ['lead:view', 'lead:delete'], {}, ScopeType.DEPARTMENT);
    const lead = await mkLead({ ownerId: rep.id });
    expect((await del(lead.id, rep)).status).toBe(204);
  });

  it('restore brings the lead back with its data', async () => {
    const lead = await mkLead({ email: 'back@lead.test', phone: '+919811111111', company: 'Back Ltd' });
    expect((await del(lead.id)).status).toBe(204);
    expect((await restore(lead.id)).status).toBe(200);
    const { updatedAt: _updatedAt, ...was } = lead;
    expect(await row(lead.id)).toMatchObject(was);
  });

  it.each(['email', 'phone'] as const)('restore onto a %s meanwhile reused: an error, nothing changes', async (field) => {
    const value = field === 'email' ? 'reused@lead.test' : '+919822222222';
    const old = await mkLead({ [field]: value });
    expect((await del(old.id)).status).toBe(204);
    const taker = await mkLead({ [field]: value });
    const deleted = await row(old.id);
    const res = await restore(old.id);
    expect([res.status, res.body.code]).toEqual([409, 'DUPLICATE_RESOURCE']);
    expect(await row(old.id)).toEqual(deleted);
    expect(await row(taker.id)).toEqual(taker);
    expect(await w.prisma.auditLog.count({ where: { tenantId: firm.id, eventType: 'LEAD_RESTORED', entityId: old.id } })).toBe(0);
  });

  it('the audit row cannot be written: an error, and no lead is deleted', async () => {
    const [a, b] = [await mkLead(), await mkLead()];
    await withTrigger(
      `BEFORE INSERT ON "AuditLog" FOR EACH ROW WHEN (NEW."tenantId" = '${firm.id}')`,
      () => `RAISE EXCEPTION 'audit refused by a test'`,
      async () => {
        expect((await del(a.id)).status).toBeGreaterThanOrEqual(500);
        expect((await bulk([b.id])).status).toBeGreaterThanOrEqual(500);
      },
    );
    expect(await isDeleted(a.id, b.id)).toEqual([false, false]);
  });

  it('the production error (a stray trigger on Lead): 500, not deleted, no audit row', async () => {
    const [a, b] = [await mkLead(), await mkLead()];
    const before = await deleteAudits();
    expect(await strayDatabaseRules(appPrisma)).toEqual([]);
    await withTrigger(
      `AFTER UPDATE ON "Lead" FOR EACH ROW WHEN (NEW."tenantId" = '${firm.id}' AND OLD."deletedAt" IS NULL AND NEW."deletedAt" IS NOT NULL)`,
      (probe) => `INSERT INTO "${probe}" SELECT NEW.*`,
      async (probe) => {
        expect(await strayDatabaseRules(appPrisma)).toEqual([`trigger ${probe} on "Lead"`]);
        await w.prisma.$executeRawUnsafe(`CREATE RULE "${probe}_rule" AS ON INSERT TO "${probe}" DO ALSO NOTHING`); // goes with the table
        expect((await strayDatabaseRules(appPrisma)).sort()).toEqual([`rule ${probe}_rule on public.${probe}`, `trigger ${probe} on "Lead"`]);
        await expect(w.prisma.lead.update({ where: { id: a.id }, data: { deletedAt: new Date() } }))
          .rejects.toThrow('INSERT has more expressions than target columns');
        expect((await del(a.id)).status).toBe(500);
        expect((await bulk([a.id, b.id])).status).toBe(500);
      },
    );
    expect(await isDeleted(a.id, b.id)).toEqual([false, false]);
    expect(await deleteAudits()).toBe(before);
    expect(await strayDatabaseRules(appPrisma)).toEqual([]);
  });

  it('the release switches a stray update trigger on Lead off: deleting works again, and nothing is erased', async () => {
    const [a, b] = [await mkLead(), await mkLead()];
    const state = async (name: string) =>
      (await w.prisma.$queryRaw<{ state: string }[]>`SELECT tgenabled::text AS state FROM pg_trigger WHERE tgname = ${name}`)[0]?.state;
    // One that runs on delete only cannot cause this error (it may be guarding the Recycle Bin), so it stays on.
    await withTrigger(`BEFORE DELETE ON "Lead" FOR EACH ROW WHEN (OLD."tenantId" = '${firm.id}')`, () => `RAISE EXCEPTION 'kept'`, (guard) =>
      withTrigger(
        `AFTER UPDATE ON "Lead" FOR EACH ROW WHEN (NEW."tenantId" = '${firm.id}' AND OLD."deletedAt" IS NULL AND NEW."deletedAt" IS NOT NULL)`,
        (probe) => `INSERT INTO "${probe}" SELECT NEW.*`,
        async (probe) => {
          expect((await del(a.id)).status).toBe(500);
          await w.prisma.$executeRawUnsafe(fs.readFileSync(RELEASE, 'utf8')); // the real file the deploy runs
          expect((await del(a.id)).status).toBe(204);
          expect((await bulk([b.id])).status).toBe(200);
          expect(await isDeleted(a.id, b.id)).toEqual([true, true]);
          // Switched off, not erased: its text stays in the database. The delete-only one is untouched.
          expect([await state(probe), await state(guard)]).toEqual(['D', 'O']);
          expect(await strayDatabaseRules(appPrisma)).toEqual([`trigger ${guard} on "Lead"`]);
        },
      ));
  });
});
