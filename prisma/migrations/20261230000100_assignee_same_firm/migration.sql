-- "Assigned to", on a component and on a case, can only be a person of the same firm. No row changes.
-- It is refused as a whole if one existing row does not fit, so before a release somebody counts those rows, reading only:
--   SELECT count(*) FROM "DocCasePolicyComponent" c LEFT JOIN "User" u ON u.id = c."assignedTo" AND u."tenantId" = c."tenantId" WHERE c."assignedTo" IS NOT NULL AND u.id IS NULL;
--   SELECT count(*) FROM "DocCase" c LEFT JOIN "User" u ON u.id = c."processAssignedTo" AND u."tenantId" = c."tenantId" WHERE c."processAssignedTo" IS NOT NULL AND u.id IS NULL;

-- AddForeignKey
ALTER TABLE "DocCase" ADD CONSTRAINT "DocCase_tenantId_processAssignedTo_fkey" FOREIGN KEY ("tenantId", "processAssignedTo") REFERENCES "User"("tenantId", "id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "DocCasePolicyComponent" ADD CONSTRAINT "DocCasePolicyComponent_tenantId_assignedTo_fkey" FOREIGN KEY ("tenantId", "assignedTo") REFERENCES "User"("tenantId", "id") ON DELETE RESTRICT ON UPDATE RESTRICT;
