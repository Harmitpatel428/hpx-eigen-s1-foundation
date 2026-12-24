import { Router, Request, Response, NextFunction } from 'express';
import { PrismaClient, Prisma } from '@prisma/client';
import { authMiddleware, AuthenticatedRequest, firmIsClosed } from '../middleware/auth.middleware';
import { AuthService, DISABLED_USER_STATUSES } from '../services/auth.service';
import { AppException, AuthenticationFailedError, FirmClosedError, ValidationError, InvitationAlreadyAcceptedError, RetryTag } from '../types/exceptions';
import bcrypt from 'bcryptjs';
import crypto from 'crypto';
import jwt from 'jsonwebtoken';
import { emailService } from '../services/email.service';
import { PermissionService } from '../services/permission.service';
import { TokenService } from '../services/auth/TokenService';
import { checkInviteTokenLookup, checkAcceptAttempts, tries } from '../services/auth/RateLimitService';
import { gate, mayWriteTo } from '../services/auth/gate';
import { accountsOf, readSignupForm, SignupService } from '../services/signup.service';
import { check, parse, splitName } from '../domain/identity';
import { validatePasswordStrength } from '../domain/password-policy';
import { InvitationService } from '../services/invitation.service';
import { NotificationService } from '../services/notification.service';
import { AuditService } from '../services/audit.service';
import OrgInitService from '../services/OrgInitService';
import { FirmService, publicFirm } from '../services/firm.service';
import { logger } from '../utils/logger';

const HOUR = 3600;
/** Compared against when there is no such account, so that the reply takes as long as for a wrong password. */
const NOBODY = '$2b$12$fzFmlSyH9wEDvjRU48J9tOzdkIp4QV1tpUw8cV8EBL.kGUiSxFEpq';
const invalidCredentials = { success: false, code: 'INVALID_CREDENTIALS', message: 'Invalid email or password.' };
const addressOf = (req: Request) => req.ip ?? 'unknown';

/** A visitor's address and password as text. An object here would reach the database as a search. */
function readCredentials(body: { email?: unknown; password?: unknown } | undefined): { email: string; password: string } | null {
  const email = typeof body?.email === 'string' && body.email.length <= 254 ? body.email.trim().toLowerCase() : '';
  const password = typeof body?.password === 'string' && body.password.length <= 200 ? body.password : '';
  return email && password ? { email, password } : null;
}

type Details = { name: string; phone: string; age: number };
const DETAILS = ['name', 'phone', 'age'] as const;
/** What sign-up asks today and an older account may lack. */
const missingDetails = (user: { firstName: string | null; lastName: string | null; phone: string | null; age: number | null }) =>
  DETAILS.filter((field) => (field === 'name' ? !user.firstName && !user.lastName : user[field] === null || user[field] === ''));
function readDetails(body: unknown, fields: readonly (keyof Details)[], more: Record<string, string> = {}): Partial<Details> {
  const { values, errors } = check(body, fields);
  if (Object.keys({ ...errors, ...more }).length) throw new ValidationError('Some details are missing or not right.', { ...errors, ...more } as Record<string, string>);
  return values;
}
const forUser = ({ name, ...rest }: Partial<Details>) => ({ ...rest, ...(name && splitName(name)) });

export function createAuthRouter(prisma: PrismaClient): Router {
  const router = Router();
  const authService = new AuthService(prisma);
  const permissionService = new PermissionService(prisma);

  
  const tokenService = new TokenService(prisma);
  const invitationService = new InvitationService(prisma);
  const notificationService = new NotificationService(prisma);
  const auditService = new AuditService(prisma);
  const orgInitService = new OrgInitService(prisma);
  const firms = new FirmService(prisma);
  const signups = new SignupService(prisma);

  /** Opens a session and returns everything the website starts with. The caller has checked who it is. */
  async function openSession(req: Request, userId: string, tenantId: string, eventType: string, payload: Record<string, unknown> = {}) {
    const from = { ip: req.ip, userAgent: req.headers['user-agent'] };
    const [user, permissions] = await Promise.all([
      prisma.user.findUniqueOrThrow({ where: { id: userId }, select: { id: true, email: true, tenantId: true, tenant: { select: { id: true, name: true } } } }),
      permissionService.getPermissionManifest(userId, tenantId).catch(() => ({})),
    ]);
    const { sessionId, refreshToken } = await authService.createSession(userId, tenantId, from);
    await auditService.log({
      tenantId, eventType, entityType: 'Session', entityId: sessionId, actorUserId: userId, actorIp: from.ip, actorUserAgent: from.userAgent,
      operation: 'CREATE', payload: { ...payload, sessionId },
    });
    return {
      accessToken: authService.signAccessToken({ userId, tenantId, sessionId }),
      refreshToken, // opaque "<sessionId>.<secret>", validated by POST /auth/refresh
      user: { id: user.id, email: user.email, tenantId: user.tenantId },
      organization: { id: user.tenant!.id, name: user.tenant!.name },
      permissions,
      sessionId,
    };
  }

  /** The address on a "send me a letter" form, or null when it has had its three letters this hour. */
  async function askedFor(req: Request, letter: 'reset' | 'confirm'): Promise<string | null> {
    const email = parse.email(req.body.email);
    if (!email) throw new ValidationError('Enter an email address like name@company.com.', { email: 'Enter an email address like name@company.com.' });
    await gate(req, [{ key: `${letter}:${addressOf(req)}`, most: 20, seconds: HOUR }]);
    return (await mayWriteTo(email, letter)).allowed ? email : null;
  }
  const inBackground = (what: string, work: () => Promise<void>) => work().catch((err) => logger.error({ err }, `The ${what} letter was not delivered`));

  // ─── Opening a firm: the form, the link in the letter, the password ───────────
  router.post('/signup/link', async (req: Request, res: Response) => {
    const { companyName, name, email, color } = await signups.waiting(req.body.token);
    res.json({ companyName, name, email, color });
  });

  router.post('/signup/finish', async (req: Request, res: Response) => {
    const { userId, tenantId } = await signups.finish(req.body.token, req.body.password);
    res.status(201).json({ success: true, data: { ...await openSession(req, userId, tenantId, 'SIGNUP_SESSION_CREATED'), firm: await firms.get(tenantId) } });
  });

  // ─── POST /api/auth/signup ────────────────────────────────────────
  router.post('/signup', async (req: Request, res: Response, next: NextFunction) => {
    try {
      if (req.body.password === undefined) {
        const typed = readSignupForm(req.body);
        await gate(req, [{ key: `signup:${addressOf(req)}`, most: 5, seconds: HOUR }]);
        return void res.status(202).json({ email: typed.email, ...await signups.request(typed) });
      }
      // The form of the website before this release: three fields. Goes away once the new website is live.
      const { email, password, companyName } = req.body;
      if (!email || !password || !companyName || [email, password, companyName].some((v) => typeof v !== 'string')) throw new ValidationError('Email, password, and companyName are required.');
      if (password.length < 8) throw new ValidationError('Password must be at least 8 chars.');

      // Fast-path duplicate check outside the transaction (authoritative
      // check happens inside, under the advisory lock).
      const existingUser = await prisma.user.findFirst({ where: { email } });
      if (existingUser) return res.status(409).json({ code: 'USER_EXISTS', message: 'Email already registered' });

      const hashedPassword = await bcrypt.hash(password, 12);

      let verificationTokenValue = '';

      // Everything — Tenant, User, verification token, admin role assignment,
      // RBAC scaffolding, audit entries — commits atomically or not at all.
      // There is no intermediate state where the org exists without its admin.
      await prisma.$transaction(async (tx) => {
        // Serialize concurrent signups of the same email. The schema's user
        // uniqueness is composite (tenantId, email) by design — invitations
        // legitimately place one person in multiple tenants — so a global
        // unique index is not an option; this lock + re-check is the guard.
        // $executeRaw (not $queryRaw): the lock function returns VOID, which
        // $queryRaw cannot deserialize ("Failed to deserialize column of type 'void'").
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${email}))`;

        const duplicate = await tx.user.findFirst({ where: { email } });
        if (duplicate) {
          throw new AppException('USER_EXISTS', 'Email already registered', RetryTag.USER_ACTION_REQUIRED, 409);
        }

        const tenant = await tx.tenant.create({ data: { name: companyName } });

        const user = await tx.user.create({
          data: {
            email,
            password: hashedPassword,
            tenantId: tenant.id,
            emailVerified: null // CRITICAL: Start unverified
          }
        });

        // Verification token (row is data → belongs in the transaction; the
        // email itself is sent after commit below).
        const token = tokenService.generateToken();
        const tokenHash = tokenService.hashToken(token);
        verificationTokenValue = token;

        await tx.verificationToken.create({
          data: {
            userId: user.id,
            token,
            tokenHash,
            expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000)
          }
        });

        // Audit entry chained onto the global hash chain
        const auditRecord = await auditService.appendInTx(tx, {
          tenantId: tenant.id,
          eventType: 'USER_REGISTERED',
          entityType: 'User',
          entityId: user.id,
          actorUserId: user.id,
          operation: 'CREATE',
          payload: { email, emailVerified: false },
        });

        // Admin role + department/team + role assignment for THIS user,
        // inside the same transaction. Throws on failure → full rollback.
        await orgInitService.initializeOrgRBACWithinTx(tx, tenant.id, user.id, {
          previousAuditHash: auditRecord.currentHash,
        });

        // Org fully provisioned — leave PROVISIONING.
        await tx.tenant.update({ where: { id: tenant.id }, data: { status: 'ACTIVE' } });
      }).catch((err) => {
        if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
          throw new AppException('USER_EXISTS', 'Email already registered', RetryTag.USER_ACTION_REQUIRED, 409);
        }
        throw err;
      });

      // External side effect — strictly AFTER commit, never inside the
      // transaction. Failure to send is logged; the user can request a resend
      // via /resend-verification.
      emailService
        .sendVerificationEmail(email, verificationTokenValue)
        .catch((e) => console.error('Email send failed', e));

      res.status(201).json({ success: true, message: 'Account created. Please verify your email.', email });
    } catch (err) { next(err); }
  });

  // ─── POST /api/auth/login ─────────────────────────────────────────
  router.post('/login', async (req: Request, res: Response) => {
    const typed = readCredentials(req.body);
    if (!typed) return void res.status(400).json({ success: false, code: 'INVALID_INPUT', message: 'Email and password required' });
    const { email, password } = typed;

    // A stranger's wrong tries never lock the owner out: the account's own limit only makes each new address prove more.
    const account = `login:${email}`;
    const underAttack = (await tries.add(account, HOUR)).count > 20;
    const { undo } = await gate(req, [
      { key: `${account}:${addressOf(req)}`, most: underAttack ? 1 : 5, seconds: 15 * 60 },
      { key: `login-from:${addressOf(req)}`, most: 50, seconds: HOUR },
    ], { askFirst: underAttack });

    const [id] = await accountsOf(prisma, email);
    const user = id ? await prisma.user.findUnique({ where: { id }, include: { tenant: { select: { status: true, isActive: true, deletedAt: true } } } }) : null;
    const right = await bcrypt.compare(password, user?.password || NOBODY);
    if (!user || !right) return void res.status(401).json(invalidCredentials);
    await Promise.all([undo(), tries.undo(account)]);

    if (firmIsClosed(user.tenant)) throw new FirmClosedError();
    if (!user.emailVerified) {
      return void res.status(403).json({ success: false, code: 'EMAIL_NOT_VERIFIED', message: 'Email address not verified. Check your inbox or request resend.', email: user.email, resendAvailable: true });
    }
    const missing = missingDetails(user);
    if (missing.length && req.body.asks === true && !DISABLED_USER_STATUSES.includes(user.status)) {
      const token = jwt.sign({}, process.env.JWT_SECRET!, { subject: user.id, audience: 'details', expiresIn: 600 });
      return void res.json({ success: true, data: { missing, token, firm: publicFirm(await firms.get(user.tenantId)) } });
    }
    res.json({ success: true, data: await openSession(req, user.id, user.tenantId, 'USER_LOGIN') });
  });

  // ─── POST /api/auth/complete-details ──────────────────────────────
  // The second half of a sign-in for an account that lacks a detail. Its token comes from /login and opens nothing else.
  router.post('/complete-details', async (req: Request, res: Response) => {
    let userId: string;
    try { userId = String((jwt.verify(req.body.token, process.env.JWT_SECRET!, { audience: 'details' }) as jwt.JwtPayload).sub); } catch { throw new AuthenticationFailedError(); }
    const user = await prisma.user.findFirst({ where: { id: userId, deletedAt: null }, select: { id: true, tenantId: true, firstName: true, lastName: true, phone: true, age: true } });
    const missing = user ? missingDetails(user) : [];
    if (!user || !missing.length) throw new AuthenticationFailedError();
    const details = readDetails(req.body, missing);
    await prisma.$transaction(async (tx) => {
      await tx.user.update({ where: { id: user.id }, data: forUser(details) });
      await auditService.appendInTx(tx, {
        tenantId: user.tenantId, eventType: 'USER_DETAILS_COMPLETED', entityType: 'User', entityId: user.id, actorUserId: user.id,
        actorIp: req.ip, actorUserAgent: req.headers['user-agent'], operation: 'UPDATE', payload: { fields: missing },
      });
    });
    res.json({ success: true, data: await openSession(req, user.id, user.tenantId, 'USER_LOGIN') });
  });

  // ─── POST /api/auth/verify-email ──────────────────────────────────
  router.post('/verify-email', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { token } = req.body;
      
      
      if (!token || typeof token !== 'string') {
        return res.status(400).json({
          success: false,
          code: 'INVALID_TOKEN',
          message: 'Verification link invalid or expired.'
        });
      }
      
      // Hash token for DB lookup
      // Using tokenService for hashing if crypto is unavailable or to maintain standard.
      // But we will use the raw crypto as specified for explicit tracing.
      const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
      
      // Find verification token
      const verificationToken = await prisma.verificationToken.findFirst({
        where: {
          tokenHash,
          status: 'PENDING',
          expiresAt: { gt: new Date() },
          deletedAt: null
        },
        include: { user: true }
      });
      
      if (!verificationToken) {
        return res.status(400).json({
          success: false,
          code: 'INVALID_TOKEN',
          message: 'Verification link invalid or expired. Request a new one.'
        });
      }
      
      
      // Atomic transaction: update user + invalidate token
      const result = await prisma.$transaction(async (tx) => {
        // Update user
        const user = await tx.user.update({
          where: { id: verificationToken.userId },
          data: {
            emailVerified: new Date(),
            verifiedAt: new Date(),
            // Without this the session could not be renewed, and the person stays out of every list of colleagues.
            ...(verificationToken.user.status === 'NEW' && { status: 'ACTIVE' as const })
          }
        });
        
        
        // Mark token as used
        await tx.verificationToken.update({
          where: { id: verificationToken.id },
          data: {
            status: 'USED',
            usedAt: new Date(),
            deletedAt: new Date()
          }
        });
        
        // Invalidate all other tokens for this user
        await tx.verificationToken.updateMany({
          where: {
            userId: verificationToken.userId,
            id: { not: verificationToken.id },
            deletedAt: null
          },
          data: {
            status: 'REVOKED',
            revokedAt: new Date(),
            deletedAt: new Date()
          }
        });
        
        // Audit
        await auditService.appendInTx(tx, {
          tenantId: user.tenantId,
          eventType: 'EMAIL_VERIFIED',
          entityType: 'User',
          entityId: user.id,
          actorUserId: user.id,
          operation: 'UPDATE',
          payload: { email: user.email },
        });
        
        return user;
      });
      

      return res.status(200).json({
        success: true,
        data: {
          message: 'Email verified successfully. You can now login.',
          email: result.email
        }
      });
      
    } catch (error) {
      next(error);
    }
  });

  // ─── POST /api/auth/resend-verification ───────────────────────────
  // One answer for every address, sent before the work starts, so neither words nor time tell who has an account.
  router.post('/resend-verification', async (req: Request, res: Response) => {
    const email = await askedFor(req, 'confirm');
    res.json({ success: true, message: 'If this address waits to be confirmed, a new letter is on its way.' });
    if (!email) return;
    void inBackground('confirm', async () => {
      const user = await prisma.user.findFirst({ where: { id: { in: await accountsOf(prisma, email) }, emailVerified: null } });
      if (!user) return;
      await tokenService.revokeOldTokens(user.id);
      const token = tokenService.generateToken();
      await prisma.verificationToken.create({ data: { userId: user.id, token, tokenHash: tokenService.hashToken(token), expiresAt: new Date(Date.now() + 24 * HOUR * 1000) } });
      await emailService.sendVerificationEmail(user.email, token);
    });
  });

  // ─── POST /api/auth/forgot-password ───────────────────────────────
  router.post('/forgot-password', async (req: Request, res: Response) => {
    const email = await askedFor(req, 'reset');
    res.json({ message: 'If email exists, reset link sent' });
    if (!email) return;
    void inBackground('reset', async () => {
      const [id] = await accountsOf(prisma, email);
      if (!id) return;
      const user = await prisma.user.findUniqueOrThrow({ where: { id }, select: { id: true, email: true, tenantId: true } });
      await prisma.passwordResetToken.updateMany({ where: { userId: id, status: 'PENDING' }, data: { status: 'REVOKED', revokedAt: new Date() } });
      const token = tokenService.generateToken();
      await prisma.passwordResetToken.create({ data: { userId: id, tokenHash: tokenService.hashToken(token), expiresAt: new Date(Date.now() + 15 * 60 * 1000), status: 'PENDING' } });
      await emailService.sendPasswordResetEmail(user.email, token, await firms.get(user.tenantId));
    });
  });

  // ─── POST /api/auth/reset-password ────────────────────────────────
  router.post('/reset-password', async (req: Request, res: Response) => {
    const { token, newPassword } = req.body;
    const gone = () => new AppException('INVALID_TOKEN', 'This link no longer works. Ask for a new one.', RetryTag.USER_ACTION_REQUIRED, 400);
    const resetToken = typeof token === 'string' ? await prisma.passwordResetToken.findFirst({
      where: { tokenHash: tokenService.hashToken(token), status: 'PENDING', expiresAt: { gt: new Date() }, deletedAt: null },
      include: { user: { select: { email: true, firstName: true, lastName: true, tenantId: true } } },
    }) : null;
    if (!resetToken) throw gone();
    const { userId, user } = resetToken;
    const weak = validatePasswordStrength(newPassword, user);
    if (weak) throw new ValidationError(weak, { password: weak });
    const hashedPassword = await bcrypt.hash(newPassword, 12);

    // Every open session ends in the same step as the new password, or neither happens.
    const sessionsInvalidated = await prisma.$transaction(async (tx) => {
      const { count } = await tx.passwordResetToken.updateMany({ where: { id: resetToken.id, status: 'PENDING' }, data: { status: 'USED', usedAt: new Date() } });
      if (!count) throw gone(); // the same link, pressed twice at once
      await tx.user.update({ where: { id: userId }, data: { password: hashedPassword } });
      return authService.invalidateAllSessionsInTx(tx, userId, user.tenantId);
    });

    // Best-effort, after commit
    await firms.get(user.tenantId).then((firm) => emailService.sendPasswordChangedEmail(user.email, firm)).catch((err) => logger.error({ err }, 'The notice about a changed password was not delivered'));
    await notificationService.create({
      tenantId: user.tenantId,
      recipientUserId: userId,
      type: 'PASSWORD_RESET_COMPLETED',
      title: 'Password reset completed',
      message: 'Your password was reset successfully. All active sessions have been revoked.',
    }).catch((err) => logger.error({ err }, 'The password reset notification failed'));
    await auditService.log({
      tenantId: user.tenantId, eventType: 'PASSWORD_RESET_COMPLETED', entityType: 'User', entityId: userId,
      actorIp: req.ip, actorUserAgent: req.headers['user-agent'], operation: 'PASSWORD_RESET', payload: { tokenId: resetToken.id, sessionsInvalidated },
    }).catch((err) => logger.error({ err }, '[AUDIT_DELIVERY_FAILURE]'));

    res.json({ message: 'Password reset successfully. Please login.' });
  });

  // ─── POST /api/auth/change-password ────────────────────────────────
  router.post('/change-password', authMiddleware, async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { userId, tenantId } = (req as AuthenticatedRequest).user;
      const { currentPassword, newPassword } = req.body as { currentPassword?: string; newPassword?: string };

      if (!currentPassword || !newPassword) {
        return res.status(400).json({ success: false, code: 'INVALID_INPUT', message: 'currentPassword and newPassword are required.' });
      }
      const user = await prisma.user.findFirst({
        where: { id: userId, tenantId, deletedAt: null },
        select: { id: true, email: true, tenantId: true, password: true, firstName: true, lastName: true },
      });
      if (!user) return res.status(404).json({ success: false, code: 'USER_NOT_FOUND' });
      const weak = typeof currentPassword === 'string' ? validatePasswordStrength(newPassword, user) : 'currentPassword must be text.';
      if (weak) return res.status(400).json({ success: false, code: 'INVALID_INPUT', message: weak });

      const valid = await bcrypt.compare(currentPassword, user.password);
      if (!valid) {
        return res.status(401).json({ success: false, code: 'INVALID_CREDENTIALS', message: 'Current password is incorrect.' });
      }

      const hashed = await bcrypt.hash(newPassword, 12);

      // A password change revokes every session, this one included — the whole point is that
      // a leaked password stops working everywhere, so the caller re-authenticates too. The
      // session row is the gate, so old access tokens die on their next request and old
      // refresh tokens die on their next /refresh (authMiddleware and AuthService.refresh
      // both require ACTIVE|CREATED).
      //
      // FAIL CLOSED: the revocation shares the password write's transaction. If it cannot be
      // written, the new password is not written either. The alternative — a 500 after the
      // hash has already changed — leaves a changed password with live sessions still holding
      // usable tokens, which is the worse failure for a security operation.
      let invalidatedCount = 0;
      await prisma.$transaction(async (tx) => {
        await tx.user.update({ where: { id: userId }, data: { password: hashed } });
        invalidatedCount = await authService.invalidateAllSessionsInTx(tx, userId, tenantId);
      });

      // Security email + notification (best-effort)
      await firms.get(user.tenantId).then((firm) => emailService.sendPasswordChangedEmail(user.email, firm)).catch(e =>
        console.error('[CHANGE-PASSWORD] Security email failed:', e)
      );
      await notificationService.create({
        tenantId,
        recipientUserId: userId,
        type: 'PASSWORD_CHANGED',
        title: 'Password changed',
        message: 'Your password was changed successfully. If you did not do this, contact your administrator immediately.',
      }).catch(e => console.error('[CHANGE-PASSWORD] Notification failed:', e));

      try {
        await auditService.log({
          tenantId,
          eventType: 'PASSWORD_CHANGED',
          entityType: 'User',
          entityId: userId,
          actorUserId: userId,
          actorIp: req.ip,
          actorUserAgent: req.headers['user-agent'],
          operation: 'PASSWORD_CHANGE',
          payload: { sessionsInvalidated: invalidatedCount },
        });
      } catch (e) {
        console.error('[AUDIT_DELIVERY_FAILURE]', e);
      }

      res.json({
        success: true,
        message: 'Password changed successfully. Please sign in again.',
        sessionsInvalidated: invalidatedCount,
      });
    } catch (err) {
      next(err);
    }
  });

  // ─── POST /api/auth/logout ────────────────────────────────────────
  /** Protected — revokes the current session */
  router.post('/logout', authMiddleware, async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { userId, tenantId, sessionId } = (req as AuthenticatedRequest).user;
      await authService.logout(sessionId, tenantId, userId);
      res.json({ message: 'Logged out successfully.' });
    } catch (err) {
      next(err);
    }
  });

  // ─── POST /api/v1/auth/logout-all ─────────────────────────────────
  /**
   * Protected — invalidates EVERY active session of the caller, including the one making
   * this request (its token is dead on the next call). No epoch/denylist is needed:
   * authMiddleware re-reads the Session row on each request and refresh() requires
   * CREATED|ACTIVE, so INVALIDATED rows kill all access and refresh tokens at once.
   */
  router.post('/logout-all', authMiddleware, async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { userId, tenantId } = (req as AuthenticatedRequest).user;
      const count = await authService.invalidateAllSessions(userId, tenantId, 'USER_INITIATED_LOGOUT_ALL', userId);
      res.json({ success: true, message: 'Signed out of all devices.', count });
    } catch (err) {
      next(err);
    }
  });

  // ─── GET /api/auth/me ─────────────────────────────────────────────
  /** Protected — returns the authenticated user's profile */
  router.get('/me', authMiddleware, async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { userId, tenantId } = (req as AuthenticatedRequest).user;

      const user = await prisma.user.findFirst({
        where: { id: userId, tenantId, deletedAt: { equals: null } },
        select: {
          id: true,
          email: true,
          status: true,
          createdAt: true,
          updatedAt: true,
          userRoles: {
            select: {
              role: { select: { id: true, name: true } }
            }
          }
        }
      });

      if (!user) {
        res.status(404).json({ code: 'RESOURCE_NOT_FOUND', message: 'User not found.' });
        return;
      }

      res.json(user);
    } catch (err) {
      next(err);
    }
  });

  // ─── GET /api/auth/me/departments ─────────────────────────────────
  /** Protected — returns the authenticated user's departments */
  router.get('/me/departments', authMiddleware, async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { userId, tenantId } = (req as AuthenticatedRequest).user;

      if (!userId || !tenantId) {
        return res.status(401).json({
          success: false,
          error: { code: 'UNAUTHORIZED', message: 'Valid authentication required.' }
        });
      }

      // Fetch user's department (V1 schema — single departmentId)
      const user = await prisma.user.findUnique({
        where: { id: userId },
        include: { department: true }
      });

      let departments: Array<{ id: string; type: string; name: string }> = [];

      if (user?.department) {
        // Map name to type for frontend compatibility
        const nameToType = (name: string): string => {
          const normalized = name.toLowerCase().trim();
          if (normalized.includes('sales')) return 'SALES';
          if (normalized.includes('process')) return 'PROCESS';
          if (normalized.includes('documentation') || normalized.includes('doc')) return 'DOCUMENTATION';
          return 'SALES'; // Default fallback
        };

        departments.push({
          id: user.department.id,
          type: nameToType(user.department.name),
          name: user.department.name,
        });
      }

      // Safety net: If user has no department, auto-assign to first available
      if (departments.length === 0) {
        const firstDept = await prisma.department.findFirst({
          where: { tenantId },
          orderBy: { createdAt: 'asc' }
        });

        if (firstDept) {
          // Update user with this department
          await prisma.user.update({
            where: { id: userId },
            data: { departmentId: firstDept.id }
          });

          const nameToType = (name: string): string => {
            const normalized = name.toLowerCase().trim();
            if (normalized.includes('sales')) return 'SALES';
            if (normalized.includes('process')) return 'PROCESS';
            if (normalized.includes('documentation') || normalized.includes('doc')) return 'DOCUMENTATION';
            return 'SALES';
          };

          departments.push({
            id: firstDept.id,
            type: nameToType(firstDept.name),
            name: firstDept.name,
          });
        }
      }

      return res.json({
        success: true,
        data: departments,
        meta: { count: departments.length }
      });

    } catch (error) {
      console.error('[AuthRouter] GET /me/departments failed:', error);
      return res.status(500).json({
        success: false,
        error: { code: 'INTERNAL_ERROR', message: 'Failed to fetch user departments.' }
      });
    }
  });

  // ─── POST /api/auth/refresh ───────────────────────────────────────
  /**
   * Public — issues a NEW accessToken from a valid opaque refresh token.
   * NOT behind authMiddleware by design: the caller's access token is typically expired or
   * absent, which is exactly when a refresh is needed. The opaque refresh token in the body
   * ("<sessionId>.<secret>") is the sole credential.
   * Body: { refreshToken: string }
   * Success: flat { accessToken }. Any invalid token → uniform 401 AUTHENTICATION_FAILED.
   */
  router.post('/refresh', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { refreshToken } = req.body as { refreshToken?: unknown };
      if (!refreshToken || typeof refreshToken !== 'string') {
        throw new ValidationError('refreshToken is required.');
      }

      const ip = req.ip ?? req.socket.remoteAddress ?? 'unknown';
      const result = await authService.refresh(refreshToken, ip);
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  // ─── GET /api/v1/auth/manifest ────────────────────────────────────
  /**
   * Protected — returns the authenticated user's compiled permission manifest.
   * Frontend uses this to populate the AuthContext and gate UI elements.
   *
   * Response shape: { "lead:create": "TEAM", "contact:view": "DEPARTMENT", ... }
   * The ScopeType value tells the frontend which scope the user has for each action.
   */
  router.get('/manifest', authMiddleware, (req: Request, res: Response) => {
    // permissions are already loaded by authMiddleware via Redis/DB
    const { permissions } = (req as AuthenticatedRequest).user;
    res.json(permissions);
  });

  // ─── GET /api/v1/auth/invite/:token ──────────────────────────────
  // Public, read-only — no DB mutation under any circumstance.
  // Rate limited to prevent token enumeration.
  router.get('/invite/:token', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const ip = req.ip ?? req.socket.remoteAddress ?? 'unknown';
      await checkInviteTokenLookup(ip);

      const rawToken = req.params['token'];
      if (!rawToken || typeof rawToken !== 'string') {
        return res.status(404).json({ code: 'INVITATION_NOT_FOUND', message: 'Invitation not found.' });
      }

      const tokenHash = tokenService.hashToken(rawToken);
      const invitation = await prisma.userInvitation.findFirst({
        where: { token: tokenHash, deletedAt: null },
        include: { role: { select: { name: true } } }
      });

      if (!invitation) {
        return res.status(404).json({ code: 'INVITATION_NOT_FOUND', message: 'Invitation not found.' });
      }

      if (invitation.status === 'REVOKED') {
        return res.status(410).json({ code: 'INVITATION_REVOKED', message: 'This invitation has been revoked.' });
      }

      if (invitation.status === 'ACCEPTED') {
        return res.status(410).json({ code: 'INVITATION_ALREADY_ACCEPTED', message: 'This invitation has already been accepted.' });
      }

      if (invitation.status === 'EXPIRED' || invitation.expiresAt < new Date()) {
        return res.status(410).json({ code: 'INVITATION_EXPIRED', message: 'This invitation has expired.' });
      }

      // Mask email: first char + *** + @domain
      const atIdx = invitation.email.indexOf('@');
      const maskedEmail = invitation.email[0] + '***' + invitation.email.slice(atIdx);

      // Check if an ACTIVE user with this email already exists in the tenant
      const existingUser = await prisma.user.findFirst({
        where: { email: invitation.email, tenantId: invitation.tenantId, status: 'ACTIVE', deletedAt: null }
      });

      return res.json({
        firm: publicFirm(await firms.get(invitation.tenantId)),
        email: maskedEmail,
        roleName: invitation.role.name,
        expiresAt: invitation.expiresAt.toISOString(),
        userExists: existingUser !== null
      });
    } catch (err) {
      next(err);
    }
  });

  // ─── POST /api/v1/auth/accept-invite ─────────────────────────────
  // Public — accepts invitation, creates user if new, creates session.
  router.post('/accept-invite', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const ip = req.ip ?? req.socket.remoteAddress ?? 'unknown';
      await checkAcceptAttempts(ip);

      const { token, password } = req.body as { token?: string; password?: string };
      if (!token || typeof token !== 'string') throw new ValidationError('token is required.');
      const { userId, tenantId, invitationId } = await invitationService.acceptInvitation(tokenService.hashToken(token), password, (email) => {
        // The website before this release sends no details. Such a person is asked at the next sign-in.
        const given = DETAILS.some((field) => req.body[field] !== undefined);
        const who = given ? splitName(parse.name(req.body.name) ?? '') : {};
        const weak = validatePasswordStrength(password, { email, ...who });
        return forUser(readDetails(req.body, given ? DETAILS : [], weak ? { password: weak } : {}));
      });
      return res.status(200).json({ success: true, data: await openSession(req, userId, tenantId, 'INVITATION_SESSION_CREATED', { invitationId }) });
    } catch (err) {
      if (err instanceof InvitationAlreadyAcceptedError) {
        return res.status(409).json({ code: err.code, message: err.message });
      }
      next(err);
    }
  });

  return router;
}
