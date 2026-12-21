-- A PR giveaway sent by courier has an order that carries the parcel.
-- AlterTable
ALTER TABLE "orders" ADD COLUMN     "posSaleId" TEXT;

-- CreateIndex
CREATE UNIQUE INDEX "orders_posSaleId_key" ON "orders"("posSaleId");

-- AddForeignKey
ALTER TABLE "orders" ADD CONSTRAINT "orders_posSaleId_fkey" FOREIGN KEY ("posSaleId") REFERENCES "pos_sales"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
