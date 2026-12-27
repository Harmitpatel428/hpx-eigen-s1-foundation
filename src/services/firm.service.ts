/**
 * Who a firm is: the only place that reads or changes its name, mark, contact details, portal
 * address and what its clients may see. Every query names the tenant; the ID never comes from a body.
 */
import * as crypto from 'crypto';
import { Prisma, PrismaClient } from '@prisma/client';
import { logger } from '../utils/logger';
import { AuditService } from './audit.service';
import { mayWriteTo } from './auth/gate';
import { emailService } from './email.service';
import { isHeldName, parse, plainLine, SAY, slugsFrom } from '../domain/identity';
import { readImage } from '../domain/image';
import { BusinessRuleViolationError, DuplicateResourceError, ResourceNotFoundError, ValidationError } from '../types/exceptions';

type Db = PrismaClient | Prisma.TransactionClient;
export type Actor = { tenantId: string; userId: string; ip?: string; userAgent?: string };

const SELECT = {
  id: true, name: true, status: true, isActive: true, deletedAt: true, casePrefix: true, brandColor: true,
  contactEmail: true, contactPhone: true, contactAddress: true, nameHeldAt: true, pendingName: true,
  logo: { select: { sha256: true } },
  portalAddresses: { where: { isCurrent: true }, select: { value: true } },
  settings: { select: { portalOpen: true, portalShowExpected: true, portalShowDocuments: true, portalShowUpdates: true, portalWelcome: true, portalLanguage: true } },
} satisfies Prisma.TenantSelect;
type Row = Prisma.TenantGetPayload<{ select: typeof SELECT }>;

const describeFirm = (row: Row) => {
  const address = row.portalAddresses[0]?.value;
  return {
    id: row.id,
    name: row.name,
    color: row.brandColor,
    logoUrl: row.logo ? `/api/v1/portal/logo/${row.logo.sha256}` : null,
    casePrefix: row.casePrefix ?? 'HPX',
    portalUrl: !address ? null : address.includes('.') ? `https://${address}/` : `/p/${address}`,
    /** The name waits for a review: no portal, no invites, no mail to clients. */
    held: row.nameHeldAt !== null,
    pendingName: row.pendingName,
    /** Closed by HPX Eigen. PROVISIONING is not closed: such firms are in daily use. */
    closed: !row.isActive || row.deletedAt !== null || row.status === 'SUSPENDED' || row.status === 'ARCHIVED',
    contact: { email: row.contactEmail, phone: row.contactPhone, address: row.contactAddress },
    portal: {
      open: row.settings?.portalOpen ?? true,
      showExpected: row.settings?.portalShowExpected ?? false,
      showDocuments: row.settings?.portalShowDocuments ?? true,
      showUpdates: row.settings?.portalShowUpdates ?? true,
      welcome: row.settings?.portalWelcome ?? null,
      language: row.settings?.portalLanguage === 'hi' ? ('hi' as const) : ('en' as const),
    },
  };
};
export type Firm = ReturnType<typeof describeFirm>;

/** Tells HPX Eigen after the save, at most three times an hour for each firm. A letter that fails costs the firm nothing: the name stays on the list. */
export async function announceWaitingName(firmId: string, asked: string, now: string | null): Promise<void> {
  try {
    if ((await mayWriteTo(firmId, 'name')).allowed) await emailService.sendNameWaitsEmail({ firmId, asked, now });
  } catch (err) {
    logger.error({ err }, 'The letter about a waiting name was not delivered');
  }
}

/** A firm whose name waits for a review can use the CRM, but nobody outside it hears from it yet. */
export function assertNameApproved(firm: Firm): void {
  if (firm.held) throw new BusinessRuleViolationError('Your firm’s name is being reviewed. You can write to clients and invite people once it is approved.');
}

/** All that a stranger on the portal page may know. No IDs, no counts. */
export const publicFirm = (firm: Firm) => ({
  name: firm.name,
  color: firm.color,
  logoUrl: firm.logoUrl,
  casePrefix: firm.casePrefix, // printed on every Case ID; the empty field shows it as the example
  open: firm.portal.open && !firm.closed,
  language: firm.portal.language,
  welcome: firm.closed ? null : firm.portal.welcome,
  contact: firm.closed ? { email: null, phone: null, address: null } : firm.contact,
});

/** Read on every portal visit and every sign-in, so kept for a minute. Another server process sees a change within that minute. */
const KEEP_MS = 60_000;
const kept = new Map<string, { firm: Firm; until: number }>();
/** Whose an address is. It never moves to another firm (moveTo below), so only a deleted firm makes this wrong, for a minute. */
const owners = new Map<string, { tenantId: string; until: number }>();
export const forgetFirm = (tenantId: string) => { kept.delete(tenantId); };

const UNMISTAKABLE = 'abcdefghjkmnpqrstuvwxyz23456789';
const randomTail = () => Array.from({ length: 6 }, () => UNMISTAKABLE[crypto.randomInt(UNMISTAKABLE.length)]).join('');
const ADDRESSES_PER_FIRM = 5;

/** The first free address for this name. ON CONFLICT DO NOTHING decides, so two firms asking at once cannot get the same one. */
export async function claimAddress(db: Db, tenantId: string, name: string): Promise<void> {
  const best = slugsFrom(name);
  const stem = (best[0] ?? 'firm').slice(0, 33).replace(/-+$/, '');
  const numbered = best.length ? [2, 3, 4, 5, 6, 7, 8, 9].map((n) => `${stem}-${n}`) : [];
  for (const value of [...best, ...numbered, ...[1, 2, 3].map(() => `${stem}-${randomTail()}`)]) {
    const { count } = await db.portalAddress.createMany({ data: [{ value, tenantId }], skipDuplicates: true });
    if (count || await db.portalAddress.findFirst({ where: { tenantId, isCurrent: true }, select: { value: true } })) return;
  }
  throw new Error('no free portal address');
}

/** IDs of the usual form that start with other letters. A few old test files have IDs of another form; those are left alone. */
const withOtherLetters = (tenantId: string, casePrefix: string) => Prisma.sql`
  "tenantId" = ${tenantId}::uuid AND "caseNumber" ~ '^[A-Z0-9]{2,6}-[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$' AND split_part("caseNumber", '-', 1) <> ${casePrefix}`;

export class FirmService {
  private readonly audit: AuditService;

  constructor(private readonly prisma: PrismaClient) {
    this.audit = new AuditService(prisma);
  }

  async get(tenantId: string): Promise<Firm> {
    const known = kept.get(tenantId);
    return known && known.until > Date.now() ? known.firm : this.read(tenantId);
  }

  private async read(tenantId: string): Promise<Firm> {
    const find = () => this.prisma.tenant.findUnique({ where: { id: tenantId }, select: SELECT });
    let row = await find();
    if (!row) throw new ResourceNotFoundError();
    if (!row.portalAddresses.length && !row.nameHeldAt) { // a firm from before firms had an address
      await claimAddress(this.prisma, row.id, row.name);
      row = (await find())!;
    }
    const firm = describeFirm(row);
    kept.set(tenantId, { firm, until: Date.now() + KEEP_MS });
    return firm;
  }

  /** The firm behind a portal address ("v4ub", or "track.v4ub.com"). Unknown and held are the same "not found". */
  async atAddress(address: unknown): Promise<Firm> {
    const value = typeof address === 'string' && /^[a-z0-9.-]{1,253}$/i.test(address) ? address.toLowerCase() : null;
    const known = value ? owners.get(value) : undefined;
    const found = known && known.until > Date.now() ? known
      : value && await this.prisma.portalAddress.findUnique({ where: { value }, select: { tenantId: true } });
    if (value && found && found !== known) owners.set(value, { tenantId: found.tenantId, until: Date.now() + KEEP_MS });
    const firm = found ? await this.get(found.tenantId) : null;
    if (!firm || firm.held) throw new ResourceNotFoundError();
    return firm;
  }

  /** Changes only the fields that were sent, so two people editing different fields cannot undo each other. */
  async update(who: Actor, body: unknown): Promise<Firm> {
    const sent = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
    const wrong: Record<string, string> = {};
    const read = <T>(field: string, rule: (value: unknown) => T | null, say: string, mayBeEmpty = false): T | null | undefined => {
      if (sent[field] === undefined) return undefined;
      if (mayBeEmpty && (sent[field] === null || sent[field] === '')) return null;
      const value = rule(sent[field]);
      if (value === null) wrong[field] = say;
      return value;
    };
    const yesOrNo = (field: string) => read(field, (v) => (typeof v === 'boolean' ? v : null), 'Choose on or off.') ?? undefined;

    const name = read('name', parse.companyName, SAY.companyName) ?? undefined;
    const address = read('address', parse.slug, SAY.slug) ?? undefined;
    const firm = {
      brandColor: read('color', parse.color, SAY.color, true),
      casePrefix: read('casePrefix', parse.casePrefix, SAY.casePrefix) ?? undefined,
      contactEmail: read('contactEmail', parse.email, SAY.email, true),
      contactPhone: read('contactPhone', parse.phone, SAY.phone, true),
      contactAddress: read('contactAddress', (v) => plainLine(v, 200), 'Use up to 200 characters, without < or >.', true),
    };
    const settings = {
      portalOpen: yesOrNo('open'),
      portalShowExpected: yesOrNo('showExpected'),
      portalShowDocuments: yesOrNo('showDocuments'),
      portalShowUpdates: yesOrNo('showUpdates'),
      portalWelcome: read('welcome', (v) => plainLine(v, 160), 'Use up to 160 characters, without < or >.', true),
      portalLanguage: read('language', (v) => (v === 'en' || v === 'hi' ? v : null), 'Choose English or Hindi.') ?? undefined,
    };
    if (Object.keys(wrong).length) throw new ValidationError('Please check the marked fields.', wrong);

    const waits = await this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT 1 FROM "Tenant" WHERE "id" = ${who.tenantId}::uuid FOR UPDATE`;
      const before = await tx.tenant.findUniqueOrThrow({ where: { id: who.tenantId }, select: SELECT });

      const rename: Prisma.TenantUpdateInput = {};
      if (name !== undefined && name === before.name) rename.pendingName = null;
      else if (name !== undefined && isHeldName(name) && !before.nameHeldAt) rename.pendingName = name;
      else if (name !== undefined) Object.assign(rename, { name, pendingName: null, nameHeldAt: isHeldName(name) ? before.nameHeldAt : null });

      const was = { ...before, ...before.settings } as Record<string, unknown>;
      const changed = (next: object) => Object.fromEntries(Object.entries(next).filter(([key, value]) => value !== undefined && value !== (was[key] ?? null)));
      const [newName, newFirm, newSettings] = [changed(rename), changed(firm), changed(settings)];

      if (Object.keys({ ...newName, ...newFirm }).length) await tx.tenant.update({ where: { id: who.tenantId }, data: { ...newName, ...newFirm } });
      if (Object.keys(newSettings).length) await tx.tenantSettings.upsert({ where: { tenantId: who.tenantId }, create: { tenantId: who.tenantId, ...newSettings }, update: newSettings });
      if (newName.name) {
        await this.takeSignature(tx, who.tenantId, before.name, name!);
        if (before.nameHeldAt && !isHeldName(name!)) await claimAddress(tx, who.tenantId, name!);
      }
      const moved = address !== undefined && address !== before.portalAddresses[0]?.value;
      if (moved) await this.moveTo(tx, who.tenantId, address);

      if (newName.name || newName.pendingName) {
        await this.log(tx, who, newName.name ? 'FIRM_RENAMED' : 'FIRM_RENAME_HELD', { from: before.name, to: name! });
      }
      const rest = { ...newFirm, ...newSettings, ...(moved && { portalAddress: address }) };
      if (Object.keys(rest).length) {
        await this.log(tx, who, 'FIRM_UPDATED', rest, Object.fromEntries(Object.keys(rest).map((key) => [key, key === 'portalAddress' ? before.portalAddresses[0]?.value ?? null : was[key] ?? null])));
      }
      return (newName.name || newName.pendingName) && isHeldName(name!) ? { asked: name!, now: newName.pendingName ? before.name : null } : null;
    }, { maxWait: 5000, timeout: 15_000 });
    if (waits) void announceWaitingName(who.tenantId, waits.asked, waits.now);
    return this.read(who.tenantId);
  }

  /** Names that wait for HPX Eigen, across all firms: for scripts/review-firm-names.ts, never for a route. `now` is what clients see meanwhile, null for a closed portal. */
  async waitingNames() {
    const firms = await this.prisma.tenant.findMany({
      where: { deletedAt: null, OR: [{ nameHeldAt: { not: null } }, { pendingName: { not: null } }] }, orderBy: { createdAt: 'asc' },
      select: { id: true, name: true, nameHeldAt: true, pendingName: true, contactEmail: true, contactPhone: true },
    });
    return firms.map(({ name, nameHeldAt, pendingName, ...firm }) => ({ ...firm, asked: nameHeldAt ? name : pendingName!, now: nameHeldAt ? null : name }));
  }

  /** HPX Eigen's answer to a waiting name. It holds for exactly the name that was read, not for one typed meanwhile. */
  async review(tenantId: string, asked: string, approve: boolean): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT 1 FROM "Tenant" WHERE "id" = ${tenantId}::uuid FOR UPDATE`;
      const before = await tx.tenant.findFirst({ where: { id: tenantId, deletedAt: null }, select: SELECT });
      if (!before || asked !== (before.nameHeldAt ? before.name : before.pendingName)) throw new BusinessRuleViolationError(`"${asked}" does not wait for a review at this firm. List the waiting names again.`);
      if (!approve && before.nameHeldAt) throw new BusinessRuleViolationError('This firm stays closed to clients until its admin chooses another name. There is nothing to refuse.');

      await tx.tenant.update({ where: { id: tenantId }, data: { pendingName: null, ...(approve && { name: asked, nameHeldAt: null }) } });
      if (approve && before.nameHeldAt) await claimAddress(tx, tenantId, asked);
      else if (approve) await this.takeSignature(tx, tenantId, before.name, asked);
      // The activity log reads an event as a sentence: "The system approved the firm name".
      const event = !approve ? 'REFUSED_THE_FIRM_NAME' : before.nameHeldAt ? 'APPROVED_THE_FIRM_NAME' : 'FIRM_RENAMED';
      await this.log(tx, { tenantId }, event, { from: before.name, to: asked, reviewed: true });
    }, { maxWait: 5000, timeout: 15_000 });
    forgetFirm(tenantId);
  }

  /** Reminders to clients are signed with the firm's name, unless it typed something else. */
  private takeSignature = (tx: Prisma.TransactionClient, tenantId: string, from: string, to: string) =>
    tx.tenantSettings.updateMany({ where: { tenantId, pendingReminderOrgName: from }, data: { pendingReminderOrgName: to } });

  /** The old address keeps working. Nobody else can take it, because its row stays. */
  private async moveTo(tx: Prisma.TransactionClient, tenantId: string, value: string): Promise<void> {
    const taken = new DuplicateResourceError('Another firm uses that address.', { address: 'Another firm uses that address.' });
    const existing = await tx.portalAddress.findUnique({ where: { value } });
    if (existing && existing.tenantId !== tenantId) throw taken;
    if (!existing && await tx.portalAddress.count({ where: { tenantId } }) >= ADDRESSES_PER_FIRM) {
      throw new BusinessRuleViolationError(`A firm can have ${ADDRESSES_PER_FIRM} portal addresses. You can go back to one you used before.`);
    }
    await tx.portalAddress.updateMany({ where: { tenantId, isCurrent: true }, data: { isCurrent: false } });
    if (existing) await tx.portalAddress.update({ where: { value }, data: { isCurrent: true } });
    else if (!(await tx.portalAddress.createMany({ data: [{ value, tenantId }], skipDuplicates: true })).count) throw taken;
  }

  /** PNG or JPEG up to 256 KB. The size is read from the bytes, so a small file cannot unfold into a huge picture. */
  async setLogo(who: Actor, image: unknown): Promise<Firm> {
    const text = typeof image === 'string' && image.length <= 350_000 && /^[A-Za-z0-9+/]+={0,2}$/.test(image) ? image : '';
    const bytes = Buffer.from(text, 'base64');
    const read = readImage(bytes);
    if (!read || bytes.length > 256 * 1024 || Math.min(read.width, read.height) < 16 || Math.max(read.width, read.height) > 2000) {
      const say = 'Use a PNG or JPEG picture, 16 to 2000 pixels wide and up to 256 KB.';
      throw new ValidationError(say, { image: say });
    }
    const logo = { bytes, contentType: read.contentType, sha256: crypto.createHash('sha256').update(bytes).digest('hex') };
    await this.prisma.$transaction(async (tx) => {
      const before = await tx.tenantLogo.findUnique({ where: { tenantId: who.tenantId }, select: { sha256: true } });
      if (before?.sha256 === logo.sha256) return;
      await tx.tenantLogo.upsert({ where: { tenantId: who.tenantId }, create: { tenantId: who.tenantId, ...logo }, update: logo });
      await this.log(tx, who, 'FIRM_LOGO_CHANGED', { sha256: logo.sha256, bytes: bytes.length }, { sha256: before?.sha256 ?? null });
    });
    return this.read(who.tenantId);
  }

  async removeLogo(who: Actor): Promise<Firm> {
    await this.prisma.$transaction(async (tx) => {
      const { count } = await tx.tenantLogo.deleteMany({ where: { tenantId: who.tenantId } });
      if (count) await this.log(tx, who, 'FIRM_LOGO_REMOVED', {});
    });
    return this.read(who.tenantId);
  }

  /** How many of the firm's files still carry other letters than the ones it uses now. */
  async otherLetters(tenantId: string): Promise<{ casePrefix: string; others: number }> {
    const { casePrefix } = await this.get(tenantId);
    const [{ others }] = await this.prisma.$queryRaw<[{ others: number }]>`SELECT count(*)::int AS others FROM "DocCase" WHERE ${withOtherLetters(tenantId, casePrefix)}`;
    return { casePrefix, others };
  }

  /** Puts the firm's letters on all its files. IDs already handed out keep working: the 8 characters after the letters never change. */
  async applyLetters(who: Actor): Promise<{ casePrefix: string; changed: number }> {
    return this.prisma.$transaction(async (tx) => {
      const { casePrefix } = describeFirm(await tx.tenant.findUniqueOrThrow({ where: { id: who.tenantId }, select: SELECT }));
      const changed = await tx.$executeRaw`
        UPDATE "DocCase" SET "caseNumber" = ${casePrefix} || '-' || right("caseNumber", 9), "caseCode" = replace(right("caseNumber", 9), '-', '')
        WHERE ${withOtherLetters(who.tenantId, casePrefix)}`;
      if (changed) await this.log(tx, who, 'CASE_PREFIX_APPLIED', { casePrefix, changed });
      return { casePrefix, changed };
    }, { maxWait: 5000, timeout: 30_000 });
  }

  async logo(sha256: string): Promise<{ bytes: Buffer; contentType: string }> {
    const found = /^[a-f0-9]{64}$/.test(sha256) ? await this.prisma.tenantLogo.findFirst({ where: { sha256 }, select: { bytes: true, contentType: true } }) : null;
    if (!found) throw new ResourceNotFoundError();
    return found;
  }

  private log(tx: Prisma.TransactionClient, who: Partial<Actor> & { tenantId: string }, eventType: string, payload: Record<string, unknown>, beforeState?: Record<string, unknown>) {
    return this.audit.appendInTx(tx, {
      tenantId: who.tenantId, eventType, entityType: 'Tenant', entityId: who.tenantId, operation: 'UPDATE',
      actorUserId: who.userId, actorIp: who.ip, actorUserAgent: who.userAgent, payload, beforeState,
    });
  }
}
