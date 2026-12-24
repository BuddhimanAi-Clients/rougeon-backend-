-- Alerts for what the courier did with a parcel.
-- AlterEnum
ALTER TYPE "AdminNotificationKind" ADD VALUE 'parcel_delivered';
ALTER TYPE "AdminNotificationKind" ADD VALUE 'parcel_returned';
ALTER TYPE "AdminNotificationKind" ADD VALUE 'booking_cancelled';

-- When the courier's cash for a delivered order reached the store. Empty: the courier still has it.
-- AlterTable
ALTER TABLE "orders" ADD COLUMN     "codReceivedAt" TIMESTAMP(3),
ADD COLUMN     "codReceivedByStaffId" TEXT;

-- AddForeignKey
ALTER TABLE "orders" ADD CONSTRAINT "orders_codReceivedByStaffId_fkey" FOREIGN KEY ("codReceivedByStaffId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
