-- CreateEnum
CREATE TYPE "PosManualDiscountKind" AS ENUM ('discount', 'pr');

-- AlterEnum
ALTER TYPE "InventoryReason" ADD VALUE 'pr_giveaway';

-- AlterTable
ALTER TABLE "pos_sales" ADD COLUMN     "manualDiscountAmount" DECIMAL(12,2) NOT NULL DEFAULT 0,
ADD COLUMN     "manualDiscountKind" "PosManualDiscountKind",
ADD COLUMN     "manualDiscountPercent" DECIMAL(5,2) NOT NULL DEFAULT 0,
ADD COLUMN     "manualDiscountReason" TEXT,
ADD COLUMN     "prRecipient" TEXT;

-- CreateIndex
CREATE INDEX "pos_sales_manualDiscountKind_idx" ON "pos_sales"("manualDiscountKind");
