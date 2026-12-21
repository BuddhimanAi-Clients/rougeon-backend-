-- The Admin's own order of products on the Website. Empty means "not placed
-- yet": those come first, newest first, so a new product is never buried.
ALTER TABLE "products" ADD COLUMN "position" INTEGER;
