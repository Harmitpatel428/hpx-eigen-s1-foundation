import { Router, Request, Response, NextFunction } from 'express';
import { PrismaClient, ActivityType } from '@prisma/client';
import { authMiddleware, permissionMiddleware, AuthenticatedRequest } from '../middleware/auth.middleware';
import { ActivityService } from '../services/activity.service';
import { ValidationError } from '../types/exceptions';
import { parentLeadScope } from '../utils/lead-scope.helper';

export function createActivitiesRouter(prisma: PrismaClient): Router {
  const router = Router();
  const activityService = new ActivityService(prisma);

  // ─── POST /api/activities ─────────────────────────────────────────
  /** Log a new activity against an opportunity */
  router.post('/', authMiddleware, permissionMiddleware('activity:create'), async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { userId, tenantId } = (req as AuthenticatedRequest).user;
      const leadScope = await parentLeadScope((req as AuthenticatedRequest).user, prisma);
      const { opportunityId, type, subject, notes, scheduledAt } = req.body as {
        opportunityId: string;
        type: ActivityType;
        subject: string;
        notes?: string;
        scheduledAt?: string;
      };

      if (!opportunityId || !type || !subject) {
        throw new ValidationError('opportunityId, type, and subject are required.');
      }

      const activity = await activityService.createActivity(
        { tenantId, userId },
        {
          opportunityId,
          type,
          subject,
          notes,
          scheduledAt: scheduledAt ? new Date(scheduledAt) : undefined
        },
        leadScope
      );

      res.status(201).json(activity);
    } catch (err) {
      next(err);
    }
  });

  // ─── GET /api/activities ──────────────────────────────────────────
  /** List activities filtered by opportunityId, type, or userId */
  router.get('/', authMiddleware, permissionMiddleware('activity:view'), async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { userId, tenantId } = (req as AuthenticatedRequest).user;
      const leadScope = await parentLeadScope((req as AuthenticatedRequest).user, prisma);
      const opportunityId = req.query.opportunityId as string | undefined;
      const type = req.query.type as ActivityType | undefined;
      const actorUserId = req.query.actorUserId as string | undefined;

      let activities;

      if (opportunityId) {
        activities = await activityService.listByOpportunity({ tenantId, userId }, opportunityId, leadScope);
      } else if (type) {
        if (!Object.values(ActivityType).includes(type)) {
          throw new ValidationError(`type must be one of: ${Object.values(ActivityType).join(', ')}`);
        }
        activities = await activityService.listByType({ tenantId, userId }, type, leadScope);
      } else if (actorUserId) {
        activities = await activityService.listByUser({ tenantId, userId }, actorUserId, leadScope);
      } else {
        // Default: activities for the current user
        activities = await activityService.listByUser({ tenantId, userId }, userId, leadScope);
      }

      res.json({ data: activities, total: activities.length });
    } catch (err) {
      next(err);
    }
  });

  // ─── GET /api/activities/:id ──────────────────────────────────────
  /** Get a single activity by ID */
  router.get('/:id', authMiddleware, permissionMiddleware('activity:view'), async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { userId, tenantId } = (req as AuthenticatedRequest).user;
      const leadScope = await parentLeadScope((req as AuthenticatedRequest).user, prisma);
      const activity = await activityService.getActivityById({ tenantId, userId }, req.params.id, leadScope);
      res.json(activity);
    } catch (err) {
      next(err);
    }
  });

  // ─── PUT /api/activities/:id ──────────────────────────────────────
  /** Update activity details */
  router.put('/:id', authMiddleware, permissionMiddleware('activity:edit'), async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { userId, tenantId } = (req as AuthenticatedRequest).user;
      const leadScope = await parentLeadScope((req as AuthenticatedRequest).user, prisma);
      const { subject, notes, scheduledAt, completedAt } = req.body as {
        subject?: string;
        notes?: string;
        scheduledAt?: string;
        completedAt?: string;
      };

      const activity = await activityService.updateActivity(
        { tenantId, userId },
        req.params.id,
        {
          subject,
          notes,
          scheduledAt: scheduledAt ? new Date(scheduledAt) : undefined,
          completedAt: completedAt ? new Date(completedAt) : undefined
        },
        leadScope
      );

      res.json(activity);
    } catch (err) {
      next(err);
    }
  });

  // ─── POST /api/activities/:id/complete ────────────────────────────
  /** Mark an activity as complete */
  router.post('/:id/complete', authMiddleware, permissionMiddleware('activity:edit'), async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { userId, tenantId } = (req as AuthenticatedRequest).user;
      const leadScope = await parentLeadScope((req as AuthenticatedRequest).user, prisma);
      const activity = await activityService.markActivityComplete({ tenantId, userId }, req.params.id, leadScope);
      res.json(activity);
    } catch (err) {
      next(err);
    }
  });

  // ─── DELETE /api/activities/:id ───────────────────────────────────
  /** Soft-delete an activity */
  router.delete('/:id', authMiddleware, permissionMiddleware('activity:delete'), async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { userId, tenantId } = (req as AuthenticatedRequest).user;
      const leadScope = await parentLeadScope((req as AuthenticatedRequest).user, prisma);
      await activityService.deleteActivity({ tenantId, userId }, req.params.id, leadScope);
      res.status(204).send();
    } catch (err) {
      next(err);
    }
  });

  return router;
}
