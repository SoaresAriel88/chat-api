-- AlterTable
ALTER TABLE "ContactIdentity" ADD COLUMN "tenantId" TEXT;

-- Backfill existing identities from their contacts
UPDATE "ContactIdentity" AS identity
SET "tenantId" = contact."tenantId"
FROM "Contact" AS contact
WHERE contact."id" = identity."contactId";

-- Preserve referential integrity for all existing rows
ALTER TABLE "ContactIdentity" ALTER COLUMN "tenantId" SET NOT NULL;

-- Replace the global identity constraint with a tenant-scoped one
DROP INDEX "ContactIdentity_channel_externalId_key";
CREATE UNIQUE INDEX "ContactIdentity_tenantId_channel_externalId_key"
  ON "ContactIdentity"("tenantId", "channel", "externalId");
CREATE INDEX "ContactIdentity_tenantId_idx"
  ON "ContactIdentity"("tenantId");

ALTER TABLE "ContactIdentity"
  ADD CONSTRAINT "ContactIdentity_tenantId_fkey"
  FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id")
  ON DELETE RESTRICT ON UPDATE CASCADE;
