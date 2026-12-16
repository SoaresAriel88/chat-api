-- CreateTable
CREATE TABLE "MessageDelete" (
    "id" TEXT NOT NULL,
    "messageId" TEXT NOT NULL,
    "userId" TEXT,
    "contactId" TEXT,
    "tenantId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "MessageDelete_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "MessageDelete_messageId_idx" ON "MessageDelete"("messageId");

-- CreateIndex
CREATE INDEX "MessageDelete_tenantId_idx" ON "MessageDelete"("tenantId");

-- CreateIndex
CREATE UNIQUE INDEX "MessageDelete_messageId_userId_key" ON "MessageDelete"("messageId", "userId");

-- CreateIndex
CREATE UNIQUE INDEX "MessageDelete_messageId_contactId_key" ON "MessageDelete"("messageId", "contactId");

-- AddForeignKey
ALTER TABLE "MessageDelete" ADD CONSTRAINT "MessageDelete_messageId_fkey" FOREIGN KEY ("messageId") REFERENCES "Message"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MessageDelete" ADD CONSTRAINT "MessageDelete_userId_tenantId_fkey" FOREIGN KEY ("userId", "tenantId") REFERENCES "User"("id", "tenantId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MessageDelete" ADD CONSTRAINT "MessageDelete_contactId_fkey" FOREIGN KEY ("contactId") REFERENCES "Contact"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MessageDelete" ADD CONSTRAINT "MessageDelete_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
