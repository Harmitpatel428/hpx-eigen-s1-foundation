import type { BulkAssignRejection } from '../domain/bulk-assign';
import type { ComponentState } from '../domain/deadline';

export type OpenComponent = { selectionId: string; componentName: string; clientName: string; state: ComponentState; holderName: string | null };

/** Optional structured part of an error response. Sent only when an exception sets it. */
export type ErrorDetails = { items: BulkAssignRejection[] } | { fields: Record<string, string> } | { until: string } | { open: OpenComponent[] };

export enum RetryTag {
  RETRYABLE = 'RETRYABLE',
  NON_RETRYABLE = 'NON_RETRYABLE',
  USER_ACTION_REQUIRED = 'USER_ACTION_REQUIRED'
}

export class AppException extends Error {
  details?: ErrorDetails;

  constructor(
    public code: string,
    message: string,
    public retryTag: RetryTag,
    public httpStatus: number
  ) {
    super(message);
    this.name = 'AppException';
  }
}

export class ValidationError extends AppException {
  /** `fields`: what is wrong, by field, in words for the person who typed it. */
  constructor(message: string, fields?: Record<string, string>) {
    super('VALIDATION_ERROR', message, RetryTag.NON_RETRYABLE, 400);
    if (fields) this.details = { fields };
  }
}

export class AuthenticationFailedError extends AppException {
  constructor() {
    super('AUTHENTICATION_FAILED', 'Email or password is incorrect.', RetryTag.USER_ACTION_REQUIRED, 401);
  }
}

export class AuthorizationError extends AppException {
  constructor() {
    super('AUTHORIZATION_ERROR', "You don't have permission.", RetryTag.NON_RETRYABLE, 403);
  }
}

/** Correct credentials, but the account is suspended or terminated. */
export class AccountDisabledError extends AppException {
  constructor() {
    super('ACCOUNT_DISABLED', 'This account is disabled. Contact your administrator.', RetryTag.USER_ACTION_REQUIRED, 403);
  }
}

export class SessionExpiredError extends AppException {
  constructor() {
    super('SESSION_EXPIRED', 'Your session expired. Please sign in again.', RetryTag.USER_ACTION_REQUIRED, 401);
  }
}

export class SessionRevokedError extends AppException {
  constructor() {
    super('SESSION_REVOKED', 'Session is no longer valid.', RetryTag.USER_ACTION_REQUIRED, 401);
  }
}

export class TenantNotFoundError extends AppException {
  constructor() {
    super('TENANT_NOT_FOUND', 'Organization not found.', RetryTag.NON_RETRYABLE, 404);
  }
}

export class ResourceNotFoundError extends AppException {
  constructor() {
    super('RESOURCE_NOT_FOUND', 'Requested resource was not found.', RetryTag.NON_RETRYABLE, 404);
  }
}

export class DuplicateResourceError extends AppException {
  constructor(message = 'Resource already exists.', fields?: Record<string, string>) {
    super('DUPLICATE_RESOURCE', message, RetryTag.NON_RETRYABLE, 409);
    if (fields) this.details = { fields };
  }
}

export class OptimisticLockError extends AppException {
  constructor() {
    super('OPTIMISTIC_LOCK', 'Data changed. Retrying...', RetryTag.RETRYABLE, 409);
  }
}

export class DeadlockDetectedError extends AppException {
  constructor() {
    super('DEADLOCK_DETECTED', 'Temporary database conflict.', RetryTag.RETRYABLE, 503);
  }
}

export class DatabaseTimeoutError extends AppException {
  constructor() {
    super('DATABASE_TIMEOUT', 'Database temporarily busy.', RetryTag.RETRYABLE, 503);
  }
}

export class DatabaseConnectionError extends AppException {
  constructor() {
    super('DATABASE_CONNECTION', 'Service temporarily unavailable.', RetryTag.RETRYABLE, 503);
  }
}

export class RateLimitExceededError extends AppException {
  constructor() {
    super('RATE_LIMIT_EXCEEDED', 'Too many requests. Please wait.', RetryTag.RETRYABLE, 429);
  }
}

/** Too many wrong tries on a public form. The page shows `until` in the visitor's own time. */
export class TooManyTriesError extends AppException {
  constructor(readonly until: Date) {
    const minutes = Math.max(1, Math.ceil((+until - Date.now()) / 60_000));
    super('TOO_MANY_ATTEMPTS', `Too many tries. Try again in ${minutes} minute${minutes === 1 ? '' : 's'}.`, RetryTag.RETRYABLE, 429);
    this.details = { until: until.toISOString() };
  }
}

export class CaptchaRequiredError extends AppException {
  constructor() {
    super('CAPTCHA_REQUIRED', 'Please confirm that you are a person, then try again.', RetryTag.USER_ACTION_REQUIRED, 403);
  }
}

/** HPX Eigen closed the whole firm. Said only to someone who gave the right password or holds a session. */
export class FirmClosedError extends AppException {
  constructor() {
    super('FIRM_CLOSED', 'This firm’s account is closed. Ask your administrator to contact HPX Eigen.', RetryTag.USER_ACTION_REQUIRED, 403);
  }
}

export class ExternalServiceTimeoutError extends AppException {
  constructor() {
    super('EXTERNAL_SERVICE_TIMEOUT', 'External service unavailable.', RetryTag.RETRYABLE, 504);
  }
}

export class ExternalServiceUnavailableError extends AppException {
  constructor() {
    super('EXTERNAL_SERVICE_UNAVAILABLE', 'Service temporarily unavailable.', RetryTag.RETRYABLE, 503);
  }
}

export class QueueUnavailableError extends AppException {
  constructor() {
    super('QUEUE_UNAVAILABLE', 'Background processing unavailable.', RetryTag.RETRYABLE, 503);
  }
}

export class TemporaryServiceError extends AppException {
  constructor() {
    super('TEMPORARY_SERVICE_ERROR', 'Temporary problem. Retrying.', RetryTag.RETRYABLE, 503);
  }
}

export class ConflictError extends AppException {
  constructor() {
    super('CONFLICT', 'Refresh and try again.', RetryTag.USER_ACTION_REQUIRED, 409);
  }
}

export class BusinessRuleViolationError extends AppException {
  constructor(message = 'Operation is not allowed.') {
    super('BUSINESS_RULE_VIOLATION', message, RetryTag.NON_RETRYABLE, 422);
  }
}

const BULK_ASSIGN_MESSAGES = {
  CASE_FROZEN: 'This case is complete, so its components are read-only. Nothing was assigned.',
  OUT_OF_WINDOW: 'Components can only be changed while the case is being processed. Nothing was assigned.',
  NOT_ON_CASE: 'Some selected components are no longer on this case. Nothing was assigned.',
};

/** A bulk assign is all-or-nothing; `details.items` says why each offending component was refused. */
export class BulkAssignRejectedError extends AppException {
  constructor(items: BulkAssignRejection[]) {
    const caseWide = items.find(i => i.reason !== 'NOT_ON_CASE');
    super('BULK_ASSIGN_REJECTED', BULK_ASSIGN_MESSAGES[(caseWide ?? items[0]).reason], RetryTag.USER_ACTION_REQUIRED, 422);
    this.details = { items };
  }
}

/** Something would end a component that still has to be filed. It says which, who holds each, and the two ways to finish. */
export class OpenComponentsError extends AppException {
  constructor(open: OpenComponent[]) {
    const clients = new Set(open.map(o => o.clientName)), one = clients.size === 1, n = `${open.length} ${one ? 'open ' : ''}component${open.length === 1 ? '' : 's'}`;
    const names = open.slice(0, 3).map(o => `${o.componentName}${one ? '' : ` for ${o.clientName}`} (${o.holderName ? `held by ${o.holderName}` : 'held by nobody'})`);
    const list = `${names.join(', ')}${open.length > 3 ? ` and ${open.length - 3} more` : ''}. File each one and have it checked, or stop it with a reason.`;
    super('COMPONENTS_OPEN', one ? `${open[0]!.clientName} still has ${n}: ${list}` : `${n} of ${clients.size} clients are still open: ${list}`, RetryTag.USER_ACTION_REQUIRED, 422);
    this.details = { open };
  }
}

export class CaseClosedError extends AppException {
  constructor(message = 'This case is closed and no longer accepts uploads.') {
    super('CASE_CLOSED', message, RetryTag.NON_RETRYABLE, 410);
  }
}

export class InvitationAlreadyAcceptedError extends AppException {
  constructor() {
    super('INVITATION_ALREADY_ACCEPTED', 'This invitation has already been accepted.', RetryTag.NON_RETRYABLE, 409);
  }
}

export class DataIntegrityError extends AppException {
  constructor() {
    super('DATA_INTEGRITY', 'Data consistency error.', RetryTag.NON_RETRYABLE, 500);
  }
}

export class ConfigurationError extends AppException {
  constructor(message = 'A required service is not configured.') {
    super('STORAGE_NOT_CONFIGURED', message, RetryTag.USER_ACTION_REQUIRED, 503);
  }
}

export class ScannerUnavailableError extends AppException {
  constructor() {
    super('SCANNER_UNAVAILABLE', 'Security scanning is temporarily unavailable. Please try again shortly.', RetryTag.RETRYABLE, 503);
  }
}

export class InfectedFileError extends AppException {
  // Deliberately generic: never leak the signature name or that malware was detected
  // beyond "could not be accepted".
  constructor() {
    super('FILE_REJECTED', 'The uploaded file could not be accepted. Please contact your advisor.', RetryTag.NON_RETRYABLE, 422);
  }
}

export class AuditWriteFailureError extends AppException {
  constructor() {
    super('AUDIT_WRITE_FAILURE', 'Operation temporarily unavailable.', RetryTag.RETRYABLE, 503);
  }
}

export class AuditChainBranchError extends AppException {
  constructor() {
    super('AUDIT_CHAIN_BRANCH', 'Audit chain has multiple leaves — integrity compromised.', RetryTag.NON_RETRYABLE, 500);
  }
}

export class CaseOperationsEngineDisabledError extends AppException {
  constructor() {
    super('CASE_OPERATIONS_ENGINE_DISABLED', 'The Case Operations Engine is disabled for this organization.', RetryTag.NON_RETRYABLE, 403);
  }
}
