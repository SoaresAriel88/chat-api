-- AlterTable
ALTER TABLE "Message" ADD COLUMN "telegramMessageId" TEXT;

-- CreateIndex
CREATE INDEX "Message_telegramMessageId_idx" ON "Message"("telegramMessageId");