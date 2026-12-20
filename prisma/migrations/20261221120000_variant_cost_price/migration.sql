-- What one unit costs the brand, typed by an admin (reports fall back to it).
ALTER TABLE "product_variants" ADD COLUMN "costPrice" DECIMAL(12,2);
