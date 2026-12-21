-- CreateEnum
CREATE TYPE "SiteVisitEventType" AS ENUM ('product_view', 'add_to_cart', 'checkout', 'order');

-- CreateTable
CREATE TABLE "site_visits" (
    "id" UUID NOT NULL,
    "source" VARCHAR(20) NOT NULL,
    "campaign" VARCHAR(120),
    "fromAd" BOOLEAN NOT NULL DEFAULT false,
    "landingPath" VARCHAR(200) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "site_visits_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "site_visit_events" (
    "id" TEXT NOT NULL,
    "visitId" UUID NOT NULL,
    "type" "SiteVisitEventType" NOT NULL,
    "productId" TEXT,
    "orderId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "site_visit_events_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "site_visits_createdAt_idx" ON "site_visits"("createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "site_visit_events_orderId_key" ON "site_visit_events"("orderId");

-- CreateIndex
CREATE INDEX "site_visit_events_productId_idx" ON "site_visit_events"("productId");

-- CreateIndex
CREATE UNIQUE INDEX "site_visit_events_visitId_type_productId_key" ON "site_visit_events"("visitId", "type", "productId");

-- AddForeignKey
ALTER TABLE "site_visit_events" ADD CONSTRAINT "site_visit_events_visitId_fkey" FOREIGN KEY ("visitId") REFERENCES "site_visits"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "site_visit_events" ADD CONSTRAINT "site_visit_events_productId_fkey" FOREIGN KEY ("productId") REFERENCES "products"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "site_visit_events" ADD CONSTRAINT "site_visit_events_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "orders"("id") ON DELETE CASCADE ON UPDATE CASCADE;

