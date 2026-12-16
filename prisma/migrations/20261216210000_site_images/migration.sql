-- Photos an administrator has put in place of the storefront's built-in ones.
CREATE TABLE "site_images" (
    "slot" TEXT NOT NULL,
    "url" TEXT NOT NULL,
    "objectKey" TEXT NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "site_images_pkey" PRIMARY KEY ("slot")
);

CREATE UNIQUE INDEX "site_images_objectKey_key" ON "site_images"("objectKey");
