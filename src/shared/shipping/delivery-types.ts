// How the parcel reaches the customer. The values are the ones Nepal Can Move
// expects as delivery_type when a shipment is booked.
export const DELIVERY_TYPES = ['Door2Door', 'Door2Branch'] as const;
export type DeliveryType = (typeof DELIVERY_TYPES)[number];
export const DEFAULT_DELIVERY_TYPE: DeliveryType = 'Door2Door';
// Social orders only: the customer collects at the store or sends their own rider
// (Pathao, inDrive). No courier, no delivery fee. Never sent to Nepal Can Move.
export const SELF_PICKUP = 'SelfPickup';
