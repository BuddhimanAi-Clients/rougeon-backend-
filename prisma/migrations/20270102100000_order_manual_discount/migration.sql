-- A discount an Admin gives by hand on a social order. Existing orders keep 0.
-- AlterTable
ALTER TABLE "orders" ADD COLUMN     "manualDiscountAmount" DECIMAL(12,2) NOT NULL DEFAULT 0,
ADD COLUMN     "manualDiscountPercent" DECIMAL(5,2) NOT NULL DEFAULT 0,
ADD COLUMN     "manualDiscountReason" TEXT;
