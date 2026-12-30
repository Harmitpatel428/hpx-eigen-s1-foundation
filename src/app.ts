import 'dotenv/config';
import express, { Request, Response, NextFunction } from 'express';
import cors from 'cors';
import { prisma } from './db';
import { AppException, DuplicateResourceError, RetryTag, ValidationError, TooManyTriesError } from './types/exceptions';
import { correlationMiddleware } from './middleware/correlation.middleware';
import { authMiddleware } from './middleware/auth.middleware';
import { logger } from './utils/logger';
import { getCorrelationId } from './utils/requestContext';
// ─── Route Factories (S1) ─────────────────────────────────────────────────────
import { createAuthRouter } from './routes/auth.router';
import { createUsersRouter } from './routes/users.router';
import { createRolesRouter } from './routes/roles.router';
import { createSessionsRouter } from './routes/sessions.router';
import { createAuditRouter } from './routes/audit.router';

import { createNotificationsRouter } from './routes/notifications.router';

// ─── Route Factories (S2 CRM Domain) ─────────────────────────────────────────
import { createLeadsRouter } from './routes/leads.router';
import { createOpportunitiesRouter } from './routes/opportunities.router';
import { createActivitiesRouter } from './routes/activities.router';
import { createPipelineRouter } from './routes/pipeline.router';

// ─── Route Factories (S3 Finance Domain) ───────────────────────────────────────
import { createInvoicesRouter } from './routes/invoices.router';
import { createPaymentsRouter } from './routes/payments.router';
import { createOpportunityTypesRouter } from './routes/opportunity-types.router';
import { createCrmSettingsRouter } from './routes/crm-settings.router';
import { createFirmRouter } from './routes/firm.router';

// ─── Route Factories (Org Hierarchy) ─────────────────────────────────────────
import { createDepartmentsRouter } from './routes/departments.router';
import { createTeamsRouter } from './routes/teams.router';

// ─── Route Factories (S4 Documentation Tracker) ───────────────────────────────
import { createDocumentationRouter } from './routes/documentation.router';
import { createProcessRouter } from './routes/process.router';

// ─── Route Factories (Phase 1-B: Handoff + Client Portal) ────────────────────
import {
  createCasesRouter,
  createLeadHandoffRouter,
  createContactChangeRouter,
} from './routes/handoff.router';
import { createPortalRouter, createPublishingRouter } from './routes/portal.router';

// ─── Route Factories (Lead Tags + Lead Contacts + Lead Fields + Lead Notes) ───
import { createLeadTagsRouter } from './routes/lead-tags.router';
import { createLeadContactsRouter } from './routes/lead-contacts.router';
import { createLeadFieldsRouter } from './routes/lead-fields.router';
import { createCaseFieldsRouter } from './routes/case-fields.router';
import { createCaseFieldRulesRouter } from './routes/case-field-rules.router';
import { createCaseFieldValuesRouter } from './routes/case-field-values.router';
import { createCaseTypesRouter, createCaseTypeAssignmentRouter } from './routes/case-types.router';
import { createCaseStageTemplatesRouter, createCaseTimelineRouter, createCaseStageActionsRouter } from './routes/case-timeline.router';
import { createCaseCalendarRouter } from './routes/case-calendar.router';
import { createStatusListsRouter } from './routes/status-lists.router';
import { createDeadlineSettingsRouter } from './routes/deadline-settings.router';
import { createLeadNotesRouter } from './routes/lead-notes.router';
import { createLeadActivitiesRouter } from './routes/lead-activities.router';
import { createGlobalLeadActivitiesRouter } from './routes/global-lead-activities.router';
import { createLeadWaChannelsRouter } from './routes/lead-wa-channels.router';
import { createWhatsAppRouter } from './routes/whatsapp.router';
import { createMandateRouter } from './routes/mandate.router';

import * as Sentry from '@sentry/node';

const app = express();
app.disable('x-powered-by');

// Trust only the real proxy hop count (req.ip / rate limiting key off it). Default false = socket address,
// correct for local dev. Production behind a load balancer MUST set TRUST_PROXY_HOPS to the hop count.
app.set('trust proxy', process.env.TRUST_PROXY_HOPS ? Number(process.env.TRUST_PROXY_HOPS) : false);

Sentry.init({
  dsn: process.env.SENTRY_DSN,
  environment: process.env.NODE_ENV,
  tracesSampleRate: 0.2,
  beforeSend(event) {
    // Scrub Authorization and Department headers
    if (event.request && event.request.headers) {
      delete event.request.headers['authorization'];
      delete event.request.headers['x-department-id'];
      delete event.request.headers['x-department-context'];
    }
    return event;
  }
});

// ─── Correlation Context (MUST BE FIRST) ──────────────────────────────────────
app.use(correlationMiddleware);


// ─── CORS ─────────────────────────────────────────────────────────────────────
// Strict whitelist for allowed origins
const allowedOrigins = [
  'https://hpx-eigen-frontend.vercel.app', // Production frontend
  'http://localhost:5173',                  // Local Vite dev server
  'http://localhost:5174',                  // Local Vite dev server (alt port)
  'http://127.0.0.1:5173',                 // Local Vite dev server (IP)
  'http://127.0.0.1:5174',                 // Local Vite dev server (IP, alt port)
  'http://localhost:3000',                  // Local backend testing (if applicable)
  'https://hpxeigen.com',                   // Custom production domain
  'https://www.hpxeigen.com'                // Custom production domain (www)
];

// The client portal also runs at the firms' own web addresses, where the browser sends an Origin nobody listed here.
// It calls the server through its own address, so it needs no CORS header, and without one no other site can read the reply.
const AT_ANY_ADDRESS = /^\/api\/v1\/(portal\/(open|file|sign-out|firm|logo)|mandate\/(upload-url|confirm-upload))(\/|$)/;

const corsOptions = (req: Request, done: (err: Error | null, options?: cors.CorsOptions) => void) => done(null, {
  origin: (origin, callback) => {
    if (!origin || allowedOrigins.includes(origin) || /^https:\/\/hpx-eigen-frontend[^.]*\.vercel\.app$/.test(origin)) callback(null, true);
    else if (AT_ANY_ADDRESS.test(req.path)) callback(null, false);
    else callback(new AppException('ORIGIN_NOT_ALLOWED', 'This web address may not use the server.', RetryTag.NON_RETRYABLE, 403));
  },
  // HEAD: the document-content endpoint exposes it for a metadata-only read (cheaper than GET,
  // no R2 egress). Range: a ranged content GET carries Authorization, which forces a preflight,
  // and Fetch's CORS-safelisting of Range does not survive one.
  methods: ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization', 'Accept', 'Range', 'x-tenant-id', 'x-department-id', 'x-department-context', 'x-correlation-id'],
  credentials: true,
  optionsSuccessStatus: 204
});

app.use(cors(corsOptions));

// ─── Security headers (additive hardening; does not touch auth/tenant rules) ────────────────────
// CSP ships REPORT-ONLY first so it cannot break the UI — it only logs violations. NB: connect-src
// 'self' will REPORT the cross-origin API calls (frontend origin -> this API origin); widen
// connect-src to the API origin before switching the header to the enforcing `Content-Security-Policy`.
app.use((_req: Request, res: Response, next: NextFunction) => {
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains'); // honored only over HTTPS
  res.setHeader(
    'Content-Security-Policy-Report-Only',
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; object-src 'none'"
  );
  next();
});

// A lead import is every row of a file in one request (up to 5,000 rows with their custom fields), far past
// the limit below. The larger body is read only for a signed-in caller.
app.use('/api/v1/leads/import', authMiddleware, express.json({ limit: '16mb' }));

// Keep raw bytes for webhook HMAC verification (signature is computed over the
// exact request body, not the re-serialized parsed object).
app.use(express.json({
  limit: '512kb',
  verify: (req, _res, buf) => {
    (req as Request & { rawBody?: Buffer }).rawBody = buf;
  },
}));
// Express 5 leaves req.body undefined without a JSON body; routes destructure it and then validate.
app.use((req: Request, _res: Response, next: NextFunction) => { req.body ??= {}; next(); });
// Every list pages with ?page and ?pageSize; anything but a positive whole number crashed the query.
app.use((req: Request, _res: Response, next: NextFunction) => {
  const bad = ['page', 'pageSize'].find((k) => req.query[k] !== undefined && !/^([1-9]\d{0,6})?$/.test(String(req.query[k])));
  next(bad && new ValidationError(`${bad} must be a positive integer.`));
});

// ─── Health Check ─────────────────────────────────────────────────────────────
app.get('/health', (_req: Request, res: Response) => {
  res.json({
    status: 'ok',
    timestamp: new Date().toISOString(),
    commit: process.env.RENDER_GIT_COMMIT || process.env.COMMIT_SHA || 'local',
    version: process.env.npm_package_version || 'unknown',
  });
});

// ─── Domain Routers ───────────────────────────────────────────────────────────
app.use('/api/v1/auth', createAuthRouter(prisma));
app.use('/api/v1/users', createUsersRouter(prisma));
app.use('/api/v1/roles', createRolesRouter(prisma));
app.use('/api/v1/sessions', createSessionsRouter(prisma));
app.use('/api/v1/audit-logs', createAuditRouter(prisma));
app.use('/api/v1/notifications', createNotificationsRouter(prisma));

// ─── S2 CRM Domain Routers ────────────────────────────────────────────────────
app.use('/api/v1/leads', createLeadsRouter(prisma));
app.use('/api/v1/opportunities', createOpportunitiesRouter(prisma));
app.use('/api/v1/activities', createActivitiesRouter(prisma));
app.use('/api/v1/analytics/pipeline', createPipelineRouter(prisma));

// ─── S3 Finance Domain Routers ────────────────────────────────────────────────
app.use('/api/v1/invoices', createInvoicesRouter(prisma));
app.use('/api/v1/payments', createPaymentsRouter(prisma));

// ─── Settings Domain Routers ──────────────────────────────────────────────────
app.use('/api/v1/settings/opportunity-types', createOpportunityTypesRouter(prisma));
app.use('/api/v1/settings/crm', createCrmSettingsRouter(prisma));
app.use('/api/v1/firm', createFirmRouter(prisma));

// ─── Org Hierarchy Routers ────────────────────────────────────────────────────
app.use('/api/v1/departments', createDepartmentsRouter(prisma));
app.use('/api/v1/teams', createTeamsRouter(prisma));

// ─── S4 Documentation Tracker ─────────────────────────────────────────────────
app.use('/api/v1/documentation', createDocumentationRouter(prisma));
app.use('/api/v1/process', createProcessRouter(prisma));

// ─── Phase 1-B: Handoff + Client Portal ───────────────────────────────────────
// /portal is deliberately PUBLIC (its own token scheme) — do not add authMiddleware.
app.use('/api/v1/portal', createPortalRouter(prisma));
app.use('/api/v1/cases', createCasesRouter(prisma));
app.use('/api/v1/leads/:leadId/handoff', createLeadHandoffRouter(prisma));
app.use('/api/v1/portal-contact-change-requests', createContactChangeRouter(prisma));
app.use('/api/v1/publishing', createPublishingRouter(prisma));

// ─── Lead Tags + Lead Contacts + Lead Notes ────────────────────────────────────
app.use('/api/v1/lead-tags', createLeadTagsRouter(prisma));
app.use('/api/v1/lead-fields', createLeadFieldsRouter(prisma));
app.use('/api/v1/case-fields', createCaseFieldsRouter(prisma));
app.use('/api/v1/case-field-rules', createCaseFieldRulesRouter(prisma));
app.use('/api/v1/cases/:caseId/field-values', createCaseFieldValuesRouter(prisma));
app.use('/api/v1/case-types', createCaseTypesRouter(prisma));
app.use('/api/v1/cases/:caseId/case-type', createCaseTypeAssignmentRouter(prisma));
app.use('/api/v1/case-types/:caseTypeId/stages', createCaseStageTemplatesRouter(prisma));
app.use('/api/v1/cases/:caseId/timeline', createCaseTimelineRouter(prisma));
app.use('/api/v1/cases/:caseId/stages', createCaseStageActionsRouter(prisma));
app.use('/api/v1/case-calendar', createCaseCalendarRouter(prisma));
app.use('/api/v1/component-statuses', createStatusListsRouter(prisma));
app.use('/api/v1/settings/deadlines', createDeadlineSettingsRouter(prisma));
app.use('/api/v1/leads/:leadId/contacts', createLeadContactsRouter(prisma));
app.use('/api/v1/leads/:leadId/notes', createLeadNotesRouter(prisma));
app.use('/api/v1/leads/:leadId/activities', createLeadActivitiesRouter(prisma));
app.use('/api/v1/lead-activities', createGlobalLeadActivitiesRouter(prisma));
app.use('/api/v1/leads/:leadId/wa-channels', createLeadWaChannelsRouter(prisma));
app.use('/api/v1/whatsapp', createWhatsAppRouter(prisma));
// --- Mandate Lifecycle -----------------------------------------------------------------------
// Public endpoints (upload-url, confirm-upload) deliberately have NO authMiddleware.
app.use('/api/v1', createMandateRouter(prisma));

// ─── Dashboard Router ─────────────────────────────────────────────────────────
import { createDashboardRouter } from './routes/dashboard.router';
app.use('/api/v1/dashboard', authMiddleware, createDashboardRouter(prisma));

// POST /api/invitations and POST /api/invitations/accept removed —
// superseded by POST /api/v1/users/invite and POST /api/v1/auth/accept-invite.
// The legacy paths had no permission gate (any authenticated user could invite)
// and no rate limiting — removed during invitation hardening audit.

// ─── 404 for unmatched routes ─────────────────────────────────────────────────
// Any path that reached here matched no router. Return a clean 404 instead of
// letting the request fall through to the error handler as a generic 500
// (audit S-11). Route-level malformed-id 404s are handled in each router.
app.use((req: Request, res: Response) => {
  res.status(404).json({
    code: 'NOT_FOUND',
    message: `Route ${req.method} ${req.path} not found.`,
    correlationId: getCorrelationId() ?? 'unknown',
  });
});

// ─── Global Error Handler ─────────────────────────────────────────────────────
Sentry.setupExpressErrorHandler(app);

app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
  const correlationId = getCorrelationId() ?? 'unknown';
  // Two people, or one double click, saved the same thing at the same moment: the database kept one of them.
  if ((err as { code?: unknown } | null)?.code === 'P2002') err = new DuplicateResourceError('This was already saved. Reload the page to see it.');

  if (err instanceof AppException) {
    // Use logger.warn for expected business errors, not logger.error
    logger.warn({ err, correlationId, path: _req.path }, 'Application exception thrown');
    if (err instanceof TooManyTriesError) res.setHeader('Retry-After', Math.max(1, Math.ceil((+err.until - Date.now()) / 1000)));
    res.status(err.httpStatus).json({
      code: err.code,
      message: err.message,
      retryTag: err.retryTag,
      correlationId,
      ...(err.details ? { details: err.details } : {}),
    });
    return;
  }

  // The request itself is bad: an unreadable body or address (both come with a 4xx status), or a value the
  // database cannot take as an id or as text (22021 = null character).
  const { status, expose, message = '' } = err as { status?: number; expose?: boolean; message?: string };
  const badValue = /Error creating UUID|invalid input syntax for type uuid|[Cc]ode: ["`]22021["`]/.test(message);
  if (badValue || ((expose || err instanceof URIError) && status && status >= 400 && status < 500)) {
    logger.warn({ err, correlationId, path: _req.path }, 'Malformed request');
    res.status(badValue ? 400 : status!).json({
      code: 'INVALID_REQUEST',
      message: status === 413 ? 'The request is too large.' : 'The request contains invalid data.',
      correlationId,
    });
    return;
  }

  // logger.error for unexpected system failures
  logger.error({ err, correlationId, path: _req.path }, 'Unhandled application error');
  
  res.status(500).json({ 
    code: 'INTERNAL_ERROR', 
    message: 'An unexpected error occurred.',
    correlationId
  });
});

export default app;
