-- The factory price can be left out and added later.
ALTER TABLE "purchase_order_items" ALTER COLUMN "unitCost" DROP NOT NULL;
ALTER TABLE "supplier_return_items" ALTER COLUMN "unitCost" DROP NOT NULL;
