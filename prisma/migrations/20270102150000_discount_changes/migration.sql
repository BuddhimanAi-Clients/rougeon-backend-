-- History of discounts added, changed or removed after an order or counter sale was saved.
-- CreateTable
CREATE TABLE "discount_changes" (
    "id" TEXT NOT NULL,
    "orderId" TEXT,
    "posSaleId" TEXT,
    "changedById" TEXT,
    "changedByName" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "beforePercent" DECIMAL(5,2) NOT NULL,
    "beforeAmount" DECIMAL(12,2) NOT NULL,
    "beforeReason" TEXT,
    "afterPercent" DECIMAL(5,2) NOT NULL,
    "afterAmount" DECIMAL(12,2) NOT NULL,
    "totalBefore" DECIMAL(12,2) NOT NULL,
    "totalAfter" DECIMAL(12,2) NOT NULL,
    "paidBefore" DECIMAL(12,2) NOT NULL,
    "paidAfter" DECIMAL(12,2) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "discount_changes_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "discount_changes_orderId_createdAt_idx" ON "discount_changes"("orderId", "createdAt");

-- CreateIndex
CREATE INDEX "discount_changes_posSaleId_createdAt_idx" ON "discount_changes"("posSaleId", "createdAt");

-- AddForeignKey
ALTER TABLE "discount_changes" ADD CONSTRAINT "discount_changes_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "orders"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "discount_changes" ADD CONSTRAINT "discount_changes_posSaleId_fkey" FOREIGN KEY ("posSaleId") REFERENCES "pos_sales"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "discount_changes" ADD CONSTRAINT "discount_changes_changedById_fkey" FOREIGN KEY ("changedById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

