-- Orders taken in chat or by phone and typed in by an Admin. Existing orders become "website".
-- CreateEnum
CREATE TYPE "OrderSource" AS ENUM ('website', 'instagram', 'facebook', 'tiktok', 'whatsapp', 'phone', 'other');

-- AlterTable
ALTER TABLE "orders" ADD COLUMN     "createdByStaffId" TEXT,
ADD COLUMN     "requestId" TEXT,
ADD COLUMN     "source" "OrderSource" NOT NULL DEFAULT 'website',
ADD COLUMN     "sourceHandle" TEXT,
ADD COLUMN     "staffNote" TEXT;

-- CreateIndex
CREATE UNIQUE INDEX "orders_requestId_key" ON "orders"("requestId");

-- CreateIndex
CREATE INDEX "orders_source_idx" ON "orders"("source");

-- AddForeignKey
ALTER TABLE "orders" ADD CONSTRAINT "orders_createdByStaffId_fkey" FOREIGN KEY ("createdByStaffId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
