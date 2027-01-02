-- CreateEnum
CREATE TYPE "ReturnReason" AS ENUM ('wrong_size', 'other_product', 'not_wanted', 'damaged', 'wrong_item', 'missing_item', 'other');

-- CreateEnum
CREATE TYPE "ReturnFault" AS ENUM ('customer', 'store');

-- CreateEnum
CREATE TYPE "ReturnMoneyMethod" AS ENUM ('cash', 'qr');

-- CreateTable
CREATE TABLE "order_returns" (
    "id" TEXT NOT NULL,
    "returnNumber" TEXT NOT NULL,
    "requestId" TEXT NOT NULL,
    "orderId" TEXT,
    "posSaleId" TEXT,
    "rootOrderId" TEXT,
    "rootPosSaleId" TEXT,
    "replacementOrderId" TEXT,
    "reason" "ReturnReason" NOT NULL,
    "fault" "ReturnFault" NOT NULL,
    "note" TEXT,
    "creditAmount" DECIMAL(12,2) NOT NULL,
    "goodsAmount" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "deliveryCost" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "deliveryCharge" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "courierRefund" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "balance" DECIMAL(12,2) NOT NULL,
    "collectByCourier" BOOLEAN NOT NULL DEFAULT false,
    "settledAt" TIMESTAMP(3),
    "settledMethod" "ReturnMoneyMethod",
    "settledNote" TEXT,
    "settledByName" TEXT,
    "createdById" TEXT,
    "createdByName" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "cancelledAt" TIMESTAMP(3),
    "cancelledByName" TEXT,

    CONSTRAINT "order_returns_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "order_return_items" (
    "id" TEXT NOT NULL,
    "returnId" TEXT NOT NULL,
    "sourceItemId" TEXT NOT NULL,
    "variantId" TEXT NOT NULL,
    "productName" TEXT NOT NULL,
    "productImageUrl" TEXT,
    "variantSku" TEXT NOT NULL,
    "variantSize" TEXT NOT NULL,
    "variantColor" TEXT NOT NULL,
    "qty" INTEGER NOT NULL,
    "price" DECIMAL(12,2) NOT NULL,
    "unitValue" DECIMAL(12,2) NOT NULL,
    "awaitingQty" INTEGER NOT NULL DEFAULT 0,
    "goodQty" INTEGER NOT NULL DEFAULT 0,
    "damagedQty" INTEGER NOT NULL DEFAULT 0,
    "missingQty" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "order_return_items_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "order_returns_returnNumber_key" ON "order_returns"("returnNumber");

-- CreateIndex
CREATE UNIQUE INDEX "order_returns_requestId_key" ON "order_returns"("requestId");

-- CreateIndex
CREATE UNIQUE INDEX "order_returns_replacementOrderId_key" ON "order_returns"("replacementOrderId");

-- CreateIndex
CREATE INDEX "order_returns_orderId_idx" ON "order_returns"("orderId");

-- CreateIndex
CREATE INDEX "order_returns_posSaleId_idx" ON "order_returns"("posSaleId");

-- CreateIndex
CREATE INDEX "order_returns_rootOrderId_idx" ON "order_returns"("rootOrderId");

-- CreateIndex
CREATE INDEX "order_returns_rootPosSaleId_idx" ON "order_returns"("rootPosSaleId");

-- CreateIndex
CREATE INDEX "order_returns_createdAt_idx" ON "order_returns"("createdAt");

-- CreateIndex
CREATE INDEX "order_return_items_sourceItemId_idx" ON "order_return_items"("sourceItemId");

-- CreateIndex
CREATE INDEX "order_return_items_variantId_idx" ON "order_return_items"("variantId");

-- CreateIndex
CREATE UNIQUE INDEX "order_return_items_returnId_sourceItemId_key" ON "order_return_items"("returnId", "sourceItemId");

-- AddForeignKey
ALTER TABLE "order_returns" ADD CONSTRAINT "order_returns_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "orders"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "order_returns" ADD CONSTRAINT "order_returns_posSaleId_fkey" FOREIGN KEY ("posSaleId") REFERENCES "pos_sales"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "order_returns" ADD CONSTRAINT "order_returns_replacementOrderId_fkey" FOREIGN KEY ("replacementOrderId") REFERENCES "orders"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "order_return_items" ADD CONSTRAINT "order_return_items_returnId_fkey" FOREIGN KEY ("returnId") REFERENCES "order_returns"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "order_return_items" ADD CONSTRAINT "order_return_items_variantId_fkey" FOREIGN KEY ("variantId") REFERENCES "product_variants"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

