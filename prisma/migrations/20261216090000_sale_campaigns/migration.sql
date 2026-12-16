-- CreateEnum
CREATE TYPE "SaleScope" AS ENUM ('all', 'categories', 'products');

-- CreateEnum
CREATE TYPE "SaleTheme" AS ENUM ('classic', 'midnight', 'festive', 'dashain');

-- AlterTable
ALTER TABLE "order_items" ADD COLUMN     "originalPrice" DECIMAL(12,2),
ADD COLUMN     "saleName" TEXT;

-- AlterTable
ALTER TABLE "pos_sale_items" ADD COLUMN     "originalPrice" DECIMAL(12,2),
ADD COLUMN     "saleName" TEXT;

-- CreateTable
CREATE TABLE "sale_campaigns" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "headline" TEXT,
    "percent" INTEGER NOT NULL,
    "scope" "SaleScope" NOT NULL,
    "startsAt" TIMESTAMP(3) NOT NULL,
    "endsAt" TIMESTAMP(3),
    "isPaused" BOOLEAN NOT NULL DEFAULT false,
    "appliesInStore" BOOLEAN NOT NULL DEFAULT true,
    "stackWithMembership" BOOLEAN NOT NULL DEFAULT false,
    "showCountdown" BOOLEAN NOT NULL DEFAULT true,
    "theme" "SaleTheme" NOT NULL DEFAULT 'classic',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "sale_campaigns_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "_CategoryToSaleCampaign" (
    "A" TEXT NOT NULL,
    "B" TEXT NOT NULL,

    CONSTRAINT "_CategoryToSaleCampaign_AB_pkey" PRIMARY KEY ("A","B")
);

-- CreateTable
CREATE TABLE "_ProductToSaleCampaign" (
    "A" TEXT NOT NULL,
    "B" TEXT NOT NULL,

    CONSTRAINT "_ProductToSaleCampaign_AB_pkey" PRIMARY KEY ("A","B")
);

-- CreateIndex
CREATE INDEX "sale_campaigns_startsAt_endsAt_idx" ON "sale_campaigns"("startsAt", "endsAt");

-- CreateIndex
CREATE INDEX "_CategoryToSaleCampaign_B_index" ON "_CategoryToSaleCampaign"("B");

-- CreateIndex
CREATE INDEX "_ProductToSaleCampaign_B_index" ON "_ProductToSaleCampaign"("B");

-- AddForeignKey
ALTER TABLE "_CategoryToSaleCampaign" ADD CONSTRAINT "_CategoryToSaleCampaign_A_fkey" FOREIGN KEY ("A") REFERENCES "categories"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "_CategoryToSaleCampaign" ADD CONSTRAINT "_CategoryToSaleCampaign_B_fkey" FOREIGN KEY ("B") REFERENCES "sale_campaigns"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "_ProductToSaleCampaign" ADD CONSTRAINT "_ProductToSaleCampaign_A_fkey" FOREIGN KEY ("A") REFERENCES "products"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "_ProductToSaleCampaign" ADD CONSTRAINT "_ProductToSaleCampaign_B_fkey" FOREIGN KEY ("B") REFERENCES "sale_campaigns"("id") ON DELETE CASCADE ON UPDATE CASCADE;

