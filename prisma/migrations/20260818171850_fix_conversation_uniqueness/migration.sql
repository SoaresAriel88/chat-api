/*
  Warnings:

  - A unique constraint covering the columns `[tenantId,channelId,contactId]` on the table `Conversation` will be added. If there are existing duplicate values, this will fail.
  - A unique constraint covering the columns `[tenantId,channelId,groupId]` on the table `Conversation` will be added. If there are existing duplicate values, this will fail.

*/
-- DropIndex
DROP INDEX "Conversation_tenantId_name_key";

-- CreateIndex
CREATE UNIQUE INDEX "Conversation_tenantId_channelId_contactId_key" ON "Conversation"("tenantId", "channelId", "contactId");

-- CreateIndex
CREATE UNIQUE INDEX "Conversation_tenantId_channelId_groupId_key" ON "Conversation"("tenantId", "channelId", "groupId");
