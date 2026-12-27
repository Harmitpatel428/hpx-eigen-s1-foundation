import { Prisma, PrismaClient } from '@prisma/client';
import { hashPassword } from './auth/passwords';
import { check, isHeldName, prefixFrom, splitName } from '../domain/identity';
import { validatePasswordStrength } from '../domain/password-policy';
import { AppException, RetryTag, TooManyTriesError, ValidationError } from '../types/exceptions';
import { logger } from '../utils/logger';
import { AuditService } from './audit.service';
import { mayWriteTo } from './auth/gate';
import { TokenService } from './auth/TokenService';
import { emailService } from './email.service';
import { announceWaitingName, claimAddress } from './firm.service';
import OrgInitService from './OrgInitService';

const DAY_MS = 24 * 60 * 60 * 1000;

type Db = PrismaClient | Prisma.TransactionClient;
/** Older accounts were stored with the capitals their owner typed. Confirmed ones first, or five strangers could hide the real one. Then newest first: one address can have an account in several firms, and a website that cannot ask which one opens the one joined last. */
export async function accountsOf(db: Db, email: string): Promise<string[]> {
  const rows = await db.$queryRaw<{ id: string }[]>`SELECT id FROM "User" WHERE lower(email) = ${email} AND "deletedAt" IS NULL ORDER BY "emailVerified" IS NULL, "createdAt" DESC, id LIMIT 5`;
  return rows.map((row) => row.id);
}

const linkGone = (code: 'LINK_EXPIRED' | 'LINK_USED') => code === 'LINK_USED'
  ? new AppException(code, 'This link was already used. Sign in instead.', RetryTag.USER_ACTION_REQUIRED, 409)
  : new AppException(code, 'This link no longer works. Please sign up again.', RetryTag.USER_ACTION_REQUIRED, 410);

type Typed = { companyName: string; name: string; phone: string; age: number; color?: string };

export function readSignupForm(body: unknown): Typed & { email: string } {
  const withColor = (body as { color?: unknown } | undefined)?.color;
  const { values, errors } = check(body, ['companyName', 'name', 'email', 'phone', 'age', ...(withColor === undefined || withColor === null || withColor === '' ? [] : ['color' as const])]);
  if (Object.keys(errors).length) throw new ValidationError('Some details are missing or not right.', errors as Record<string, string>);
  return values as Typed & { email: string };
}

/** A firm exists only from the moment its owner has opened the letter and chosen a password. */
export class SignupService {
  private readonly tokens: TokenService;
  private readonly audit: AuditService;
  private readonly orgInit: OrgInitService;

  constructor(private readonly prisma: PrismaClient) {
    this.tokens = new TokenService(prisma);
    this.audit = new AuditService(prisma);
    this.orgInit = new OrgInitService(prisma);
  }

  /** The answer is the same for an address that already has an account. Its owner reads the difference in the letter. */
  async request({ email, ...data }: Typed & { email: string }): Promise<{ emailSent: boolean }> {
    const { allowed, until } = await mayWriteTo(email, 'signup');
    if (!allowed) throw new TooManyTriesError(until);
    await this.prisma.signupRequest.deleteMany({ where: { expiresAt: { lt: new Date() } } });
    const known = (await accountsOf(this.prisma, email)).length > 0;
    const token = this.tokens.generateToken();
    if (!known) await this.prisma.signupRequest.create({ data: { email, data, tokenHash: this.tokens.hashToken(token), expiresAt: new Date(Date.now() + DAY_MS) } });
    try {
      await (known ? emailService.sendAccountExistsEmail(email) : emailService.sendSignupEmail(email, token));
      return { emailSent: true };
    } catch (err) {
      logger.error({ err }, 'The sign-up letter was not delivered');
      return { emailSent: false };
    }
  }

  /** What the link stands for. Reading it changes nothing: mail scanners open links too. */
  async waiting(token: unknown): Promise<Typed & { email: string; id: string }> {
    const found = typeof token === 'string' ? await this.prisma.signupRequest.findUnique({ where: { tokenHash: this.tokens.hashToken(token) } }) : null;
    if (!found || found.expiresAt <= new Date()) throw linkGone('LINK_EXPIRED');
    if (found.usedAt) throw linkGone('LINK_USED');
    return { ...(found.data as Typed), email: found.email, id: found.id };
  }

  async finish(token: unknown, password: unknown): Promise<{ userId: string; tenantId: string }> {
    const { id, email, companyName, name, phone, age, color } = await this.waiting(token);
    const who = splitName(name);
    const weak = validatePasswordStrength(password, { email, ...who });
    if (weak) throw new ValidationError(weak, { password: weak });
    const passwordHash = await hashPassword(password as string);

    const held = isHeldName(companyName);
    const opened = await this.prisma.$transaction(async (tx) => {
      // One address cannot open two firms at the same moment. The function returns nothing, which only $executeRaw can read.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${email}))`;
      const now = new Date();
      if (!(await tx.signupRequest.updateMany({ where: { id, usedAt: null }, data: { usedAt: now, data: {} } })).count) throw linkGone('LINK_USED');
      if ((await accountsOf(tx, email)).length) throw new AppException('USER_EXISTS', 'There is already an account with this email. Sign in instead.', RetryTag.USER_ACTION_REQUIRED, 409);

      const { id: tenantId } = await tx.tenant.create({
        data: {
          name: companyName, status: 'ACTIVE', brandColor: color, casePrefix: prefixFrom(companyName), nameHeldAt: held ? now : null,
          contactEmail: email, contactPhone: phone, settings: { create: { portalShowExpected: true } },
        },
      });
      const { id: userId } = await tx.user.create({ data: { tenantId, email, password: passwordHash, ...who, phone, age, status: 'ACTIVE', emailVerified: now, verifiedAt: now } });
      const entry = await this.audit.appendInTx(tx, {
        tenantId, eventType: 'FIRM_OPENED', entityType: 'Tenant', entityId: tenantId, actorUserId: userId, operation: 'CREATE', payload: { name: companyName, held },
      });
      await this.orgInit.initializeOrgRBACWithinTx(tx, tenantId, userId, { previousAuditHash: entry.currentHash });
      if (!held) await claimAddress(tx, tenantId, companyName);
      await tx.signupRequest.deleteMany({ where: { email, usedAt: null } });
      return { userId, tenantId };
    }, { maxWait: 5000, timeout: 20_000 });
    if (held) void announceWaitingName(opened.tenantId, companyName, null);
    return opened;
  }
}
