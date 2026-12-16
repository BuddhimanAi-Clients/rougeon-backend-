-- A removed variant is hidden from selling but keeps its orders, sales and stock history.
ALTER TABLE "product_variants" ADD COLUMN "archivedAt" TIMESTAMP(3);
