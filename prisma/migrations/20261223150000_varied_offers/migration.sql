-- CreateTable
CREATE TABLE "sale_campaign_percents" (
    "campaignId" TEXT NOT NULL,
    "productId" TEXT NOT NULL,
    "percent" INTEGER NOT NULL,

    CONSTRAINT "sale_campaign_percents_pkey" PRIMARY KEY ("campaignId","productId")
);

-- CreateIndex
CREATE INDEX "sale_campaign_percents_productId_idx" ON "sale_campaign_percents"("productId");

-- AddForeignKey
ALTER TABLE "sale_campaign_percents" ADD CONSTRAINT "sale_campaign_percents_campaignId_fkey" FOREIGN KEY ("campaignId") REFERENCES "sale_campaigns"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sale_campaign_percents" ADD CONSTRAINT "sale_campaign_percents_productId_fkey" FOREIGN KEY ("productId") REFERENCES "products"("id") ON DELETE CASCADE ON UPDATE CASCADE;
