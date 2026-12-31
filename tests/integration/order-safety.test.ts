import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import { after, before, beforeEach, test } from 'node:test';
import {
  OrderPaymentStatus,
  OrderStatus,
  PaymentStatus,
  ProductStatus,
  ShipmentBookingStatus,
  UserRole,
  WebPaymentMethod,
  type Prisma,
} from '@prisma/client';
import { app } from '../../src/app.js';
import { updateOrderStatus } from '../../src/admin/orders/orders-admin.service.js';
import { prisma } from '../../src/configs/database.config.js';
import { auth } from '../../src/shared/auth/auth.config.js';
import {
  createGuestToken,
  hashGuestToken,
} from '../../src/shared/guest-session/guest-session.service.js';
import { createOfflineSale } from '../../src/pos/sales/sales.service.js';

const PASSWORD = 'StrongPassword123!';
const SHOP_ORIGIN = 'http://localhost:5173';
let server: Server;
let baseUrl: string;
let sequence = 0;

async function clean() {
  await prisma.$executeRawUnsafe(
    'TRUNCATE TABLE "pos_sales", "payments", "payment_qr_configurations", "order_items", "orders", "inventory_logs", "product_variants", "products", "categories", "verifications", "users" RESTART IDENTITY CASCADE',
  );
}

before(async () => {
  await new Promise<void>((resolve) => {
    server = app.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Test server has no TCP address');
  baseUrl = `http://127.0.0.1:${address.port}`;
});
beforeEach(clean);
after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await clean();
  await prisma.$disconnect();
});

async function createUser(role: UserRole) {
  sequence += 1;
  const email = `safety-${sequence}@example.com`;
  const { user } = await auth.api.signUpEmail({
    body: { name: 'Test', email, password: PASSWORD },
  });
  await prisma.user.update({ where: { id: user.id }, data: { role, emailVerified: true } });
  const response = await fetch(`${baseUrl}/api/v1/auth/sign-in/email`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: SHOP_ORIGIN },
    body: JSON.stringify({ email, password: PASSWORD }),
  });
  assert.equal(response.status, 200);
  return { id: user.id, email, cookie: response.headers.get('set-cookie')!.split(';', 1)[0]! };
}

async function createVariant() {
  sequence += 1;
  const category = await prisma.category.create({
    data: { name: `Safety ${sequence}`, slug: `safety-${sequence}` },
  });
  const product = await prisma.product.create({
    data: {
      categoryId: category.id,
      name: 'Tee',
      slug: `safety-tee-${sequence}`,
      description: 'Tee',
      images: [],
      status: ProductStatus.active,
      variants: {
        create: { sku: `SAFE-${sequence}`, size: 'M', color: 'Black', price: '1000', stockQty: 5 },
      },
    },
    include: { variants: true },
  });
  return product.variants[0]!;
}

async function createOrder(data: Partial<Prisma.OrderUncheckedCreateInput>) {
  sequence += 1;
  return prisma.order.create({
    data: {
      orderNumber: `WEB-SAFE-${sequence}`,
      status: OrderStatus.pending,
      paymentStatus: OrderPaymentStatus.unpaid,
      paymentMethod: WebPaymentMethod.cod,
      subtotal: '2000.00',
      shippingFee: '150.00',
      total: '2150.00',
      advancePaymentAmount: '350.00',
      codCollectionAmount: '1800.00',
      ...data,
    },
  });
}

test('a cash-on-delivery customer who comes back is asked for the advance, not the whole order', async () => {
  const admin = await createUser(UserRole.admin);
  const token = createGuestToken();
  const qr = await prisma.paymentQrConfiguration.create({
    data: {
      objectKey: 'qr.png',
      publicUrl: 'https://cdn.example.com/qr.png',
      detectedMimeType: 'image/png',
      byteSize: 1,
      providerName: 'Bank',
      accountName: 'Shop',
      accountIdentifier: '1',
      instructions: 'Pay',
      uploadedById: admin.id,
    },
  });
  const order = await createOrder({
    guestSessionId: hashGuestToken(token),
    payments: {
      create: {
        method: WebPaymentMethod.qr,
        status: PaymentStatus.awaiting_proof,
        amount: '350.00',
        qrConfigurationId: qr.id,
      },
    },
  });
  const response = await fetch(`${baseUrl}/api/v1/orders/${order.id}/payment-instructions`, {
    headers: { Cookie: `guest_session_id=${token}` },
  });
  const body = (await response.json()) as { data: { amount: string } };
  assert.equal(body.data.amount, '350.00');
});

test('an order cannot be cancelled while a payment screenshot waits for review', async () => {
  const order = await createOrder({
    payments: {
      create: {
        method: WebPaymentMethod.qr,
        status: PaymentStatus.pending_verification,
        amount: '350.00',
      },
    },
  });
  await assert.rejects(updateOrderStatus(order.id, { status: OrderStatus.cancelled }), {
    code: 'PAYMENT_AWAITING_REVIEW',
  });
});

test('a parcel booked with the courier is only delivered when the courier says so', async () => {
  const order = await createOrder({
    status: OrderStatus.shipped,
    paymentStatus: OrderPaymentStatus.paid,
    shipment: {
      create: {
        carrierOrderId: '9001',
        bookingStatus: ShipmentBookingStatus.booked,
        pickupBranch: 'CHABAHIL',
        destinationBranch: 'ITAHARI',
      },
    },
  });
  await assert.rejects(updateOrderStatus(order.id, { status: OrderStatus.delivered }), {
    code: 'COURIER_CONFIRMS_DELIVERY',
  });
});

test('another website cannot act with a signed-in admin’s cookie', async () => {
  const admin = await createUser(UserRole.admin);
  const cashier = await createUser(UserRole.cashier);
  const deactivate = (origin: string) =>
    fetch(`${baseUrl}/api/v1/admin/staffs/${cashier.id}/deactivate`, {
      method: 'PATCH',
      headers: { Cookie: admin.cookie, Origin: origin },
    });
  const attack = await fetch(`${baseUrl}/api/v1/admin/notifications/read`, {
    method: 'POST',
    headers: { Cookie: admin.cookie, Origin: 'https://another-shop.example.com' },
  });
  assert.equal(attack.status, 403);
  assert.equal(
    ((await attack.json()) as { error: { code: string } }).error.code,
    'ORIGIN_NOT_ALLOWED',
  );
  assert.equal((await deactivate('https://another-shop.example.com')).status, 403);
});

test('a password reset signs out every other device', async () => {
  const admin = await createUser(UserRole.admin);
  const token = 'reset-token-for-test-0123456789';
  await prisma.verification.create({
    data: {
      identifier: `reset-password:${token}`,
      value: admin.id,
      expiresAt: new Date(Date.now() + 60_000),
    },
  });
  await auth.api.resetPassword({ body: { newPassword: 'AnotherPassword123!', token } });
  assert.equal(await prisma.session.count({ where: { userId: admin.id } }), 0);
});

test('an offline sale with an impossible date is saved but flagged for review', async () => {
  const cashier = await createUser(UserRole.cashier);
  const variant = await createVariant();
  const { sale } = await createOfflineSale(cashier.id, {
    clientSaleId: crypto.randomUUID(),
    occurredAt: new Date(Date.now() + 3 * 24 * 60 * 60 * 1000),
    items: [{ variantId: variant.id, qty: 1 }],
    paymentMethod: 'cash',
  });
  assert.equal(sale.needsReview, true);
});
