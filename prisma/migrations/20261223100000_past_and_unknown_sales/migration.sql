-- Sales without a customer profile, and sales an admin enters after the day they happened.
-- Additive only: every existing sale keeps its meaning.
ALTER TABLE "pos_sales"
  ADD COLUMN "walkInName" TEXT,
  ADD COLUMN "walkInPhone" TEXT,
  ADD COLUMN "customerAddedAt" TIMESTAMP(3),
  ADD COLUMN "customerAddedByName" TEXT,
  ADD COLUMN "recordedAt" TIMESTAMP(3),
  ADD COLUMN "recordedById" TEXT,
  ADD COLUMN "recordedByName" TEXT,
  ADD COLUMN "recordedNote" TEXT,
  ADD COLUMN "stockReduced" BOOLEAN NOT NULL DEFAULT true;
