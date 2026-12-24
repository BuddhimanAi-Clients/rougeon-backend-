-- CreateEnum
CREATE TYPE "SaleBannerStyle" AS ENUM ('products', 'photo');

-- AlterTable
ALTER TABLE "sale_campaigns" ADD COLUMN     "bannerAccent" TEXT,
ADD COLUMN     "bannerColor" TEXT,
ADD COLUMN     "bannerImageKey" TEXT,
ADD COLUMN     "bannerImageUrl" TEXT,
ADD COLUMN     "bannerStyle" "SaleBannerStyle" NOT NULL DEFAULT 'products';

-- CreateTable
CREATE TABLE "sale_campaign_variant_percents" (
    "campaignId" TEXT NOT NULL,
    "variantId" TEXT NOT NULL,
    "percent" INTEGER NOT NULL,

    CONSTRAINT "sale_campaign_variant_percents_pkey" PRIMARY KEY ("campaignId","variantId")
);

-- CreateIndex
CREATE INDEX "sale_campaign_variant_percents_variantId_idx" ON "sale_campaign_variant_percents"("variantId");

-- AddForeignKey
ALTER TABLE "sale_campaign_variant_percents" ADD CONSTRAINT "sale_campaign_variant_percents_campaignId_fkey" FOREIGN KEY ("campaignId") REFERENCES "sale_campaigns"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sale_campaign_variant_percents" ADD CONSTRAINT "sale_campaign_variant_percents_variantId_fkey" FOREIGN KEY ("variantId") REFERENCES "product_variants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

