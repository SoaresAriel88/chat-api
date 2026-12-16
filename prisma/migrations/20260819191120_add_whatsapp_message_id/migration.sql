-- AlterTable
ALTER TABLE "Message" ADD COLUMN     "whatsappMessageId" TEXT;

-- CreateIndex
CREATE INDEX "Message_whatsappMessageId_idx" ON "Message"("whatsappMessageId");
