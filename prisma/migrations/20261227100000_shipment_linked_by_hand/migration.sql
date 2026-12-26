-- A parcel booked by hand in the NCM portal and linked to its order afterwards.
-- AlterTable
ALTER TABLE "shipments" ADD COLUMN     "linkedByHand" BOOLEAN NOT NULL DEFAULT false;
