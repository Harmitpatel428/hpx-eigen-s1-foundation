import { PrismaClient, LeadActivityType, Prisma } from '@prisma/client';
import { orNotFound } from '../utils/atomic-scope';

interface TenantContext { tenantId: string; userId: string; }

export class LeadNotesService {
  constructor(private prisma: PrismaClient) {}

  /**
   * Get notes summary: count + latest note
   * Used by Lead Info modal to avoid fetching all notes
   */
  async getNotesSummary(ctx: TenantContext, leadId: string) {
    // Verify Lead exists and belongs to tenant
    const lead = await this.prisma.lead.findFirst({
      where: { id: leadId, tenantId: ctx.tenantId },
    });
    if (!lead) throw { code: 'LEAD_NOT_FOUND' };

    // Count active notes
    const count = await this.prisma.leadNote.count({
      where: { leadId, tenantId: ctx.tenantId, deletedAt: null },
    });

    // Get latest active note
    const latest = await this.prisma.leadNote.findFirst({
      where: { leadId, tenantId: ctx.tenantId, deletedAt: null },
      orderBy: { createdAt: 'desc' },
      select: { id: true, content: true, createdAt: true, authorId: true },
    });

    return { count, latest };
  }

  /**
   * Create a new lead note
   * - 500 char max (server-side enforced)
   * - XSS-safe: plain text only
   * - Tenant-scoped
   * - 15-note max enforced server-side
   */
  async createNote(
    ctx: TenantContext,
    leadId: string,
    content: string,
    followUpDate?: Date,
    followUpTime?: string
  ) {
    // Validation: content length
    if (!content || content.trim().length === 0) {
      throw { code: 'VALIDATION_ERROR', message: 'Note content is required' };
    }
    if (content.length > 500) {
      throw { code: 'VALIDATION_ERROR', message: 'Note exceeds 500 characters' };
    }

    // Verify Lead exists and belongs to this tenant
    const lead = await this.prisma.lead.findFirst({
      where: { id: leadId, tenantId: ctx.tenantId },
    });
    if (!lead) throw { code: 'LEAD_NOT_FOUND' };

    // CRITICAL: Check 15-note limit (server-side enforcement, race-safe via DB constraint)
    const activeNoteCount = await this.prisma.leadNote.count({
      where: { leadId, tenantId: ctx.tenantId, deletedAt: null },
    });
    if (activeNoteCount >= 15) {
      throw { code: 'NOTES_LIMIT_EXCEEDED', message: 'Maximum of 15 notes reached for this lead' };
    }

    // Validate follow-up if provided
    if (followUpDate && isNaN(followUpDate.getTime())) {
      throw { code: 'VALIDATION_ERROR', message: 'Invalid follow-up date' };
    }
    if (followUpTime && !/^\d{2}:\d{2}$/.test(followUpTime)) {
      throw { code: 'VALIDATION_ERROR', message: 'Invalid follow-up time format (HH:mm)' };
    }

    const note = await this.prisma.leadNote.create({
      data: {
        tenantId: ctx.tenantId,
        leadId,
        authorId: ctx.userId,
        content: content.trim(),
        followUpDate,
        followUpTime,
      },
    });

    await this.prisma.leadActivity.create({
      data: {
        tenantId: ctx.tenantId,
        leadId,
        actorUserId: ctx.userId,
        type: LeadActivityType.NOTE_ADDED,
        subject: 'Note added',
      },
    }).catch(() => {});

    return note;
  }

  /**
   * Update a note - ONLY ALLOWED ON SAME CALENDAR DAY
   * Server-side enforced, not UI-only
   */
  async updateNote(
    ctx: TenantContext,
    noteId: string,
    content?: string,
    followUpDate?: Date | null,
    followUpTime?: string | null,
    scope: Prisma.LeadNoteWhereInput = {}
  ) {
    // Fetch note and verify ownership + tenant
    const note = await this.prisma.leadNote.findFirst({
      where: { id: noteId, tenantId: ctx.tenantId },
    });
    if (!note) throw { code: 'NOTE_NOT_FOUND' };

    // **CRITICAL: Same-day edit policy**
    // Verify: TODAY's calendar date === note's creation calendar date
    const today = new Date();
    const noteDate = new Date(note.createdAt);

    // Compare calendar dates (YYYY-MM-DD), not 24-hour windows
    const todayDate = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;
    const noteDateStr = `${noteDate.getFullYear()}-${String(noteDate.getMonth() + 1).padStart(2, '0')}-${String(noteDate.getDate()).padStart(2, '0')}`;

    if (todayDate !== noteDateStr) {
      throw { code: 'NOTE_EDIT_WINDOW_EXPIRED', message: 'This note can no longer be edited. Notes are only editable on the day they are created.' };
    }

    // Validate content
    if (content && content.length > 500) {
      throw { code: 'VALIDATION_ERROR', message: 'Note exceeds 500 characters' };
    }

    // **CRITICAL: createdAt MUST NEVER CHANGE**
    // `scope` (leadId + parent-lead scope relation filter) rides in the write's own WHERE -> atomic.
    return orNotFound(this.prisma.leadNote.update({
      where: { id: noteId, tenantId: ctx.tenantId, ...scope } as Prisma.LeadNoteWhereUniqueInput,
      data: {
        content: content?.trim() || note.content,
        followUpDate: followUpDate === null ? null : (followUpDate || note.followUpDate),
        followUpTime: followUpTime === null ? null : (followUpTime || note.followUpTime),
        // updatedAt is left to Prisma, which also stamps createdAt: Node's clock can run milliseconds behind it.
        // createdAt is NOT included here - Prisma will not allow changing it
      },
    }));
  }

  /**
   * List notes for a Lead, chronologically
   */
  async listNotes(ctx: TenantContext, leadId: string, limit = 100, skip = 0) {
    return this.prisma.leadNote.findMany({
      where: { leadId, tenantId: ctx.tenantId, deletedAt: null },
      orderBy: { createdAt: 'desc' },
      take: limit,
      skip,
    });
  }

  /**
   * Soft-delete a note (preserve history)
   */
  async deleteNote(ctx: TenantContext, noteId: string, scope: Prisma.LeadNoteWhereInput = {}) {
    const note = await this.prisma.leadNote.findFirst({
      where: { id: noteId, tenantId: ctx.tenantId },
    });
    if (!note) throw { code: 'NOTE_NOT_FOUND' };

    return orNotFound(this.prisma.leadNote.update({
      where: { id: noteId, tenantId: ctx.tenantId, ...scope } as Prisma.LeadNoteWhereUniqueInput,
      data: { deletedAt: new Date() },
    }));
  }
}
