import express from 'express';
import request from 'supertest';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { createEmptyCart, addToCart, loadCart, saveCart, updateCartItemQuantity } from '@/lib/cart';
import type { CartItem } from '@/types/cart';

// Real server/stripe.ts and routes; only the network edges are faked.
const { sessionsCreate, sessionsRetrieve, constructEvent } = vi.hoisted(() => ({
  sessionsCreate: vi.fn(),
  sessionsRetrieve: vi.fn(),
  constructEvent: vi.fn(),
}));
vi.mock('stripe', () => ({
  default: class {
    checkout = { sessions: { create: sessionsCreate, retrieve: sessionsRetrieve } };
    webhooks = { constructEvent };
  },
}));
vi.mock('../server/order-service');
vi.mock('../server/notification-service');
vi.mock('../server/printful', () => ({
  getSyncVariantForCheckout: vi.fn(),
  getPrintfulShippingEstimate: vi.fn(),
  getCatalogVariantId: vi.fn(),
  getPrintfulSyncProducts: vi.fn(),
  getPrintfulProductDetails: vi.fn(),
  getSyncVariantFiles: vi.fn(),
}));

const CATALOG: Record<string, { productId: string; productName: string; variantName: string; retailPriceCents: number; image: string }> = {
  '11': { productId: '1', productName: 'Shirt', variantName: 'M', retailPriceCents: 2500, image: 'https://files.printful.com/shirt.jpg' },
  '22': { productId: '2', productName: 'Mug', variantName: '11oz: blue', retailPriceCents: 1200, image: 'https://files.printful.com/mug.jpg' },
};

const CART_BODY = {
  items: [
    { productId: '1', variantId: '11', quantity: 2, price: '0.01', productName: 'Spoofed' },
    { productId: '2', variantId: '22', quantity: 3, price: '0.01', productName: 'Spoofed' },
  ],
};

let app: express.Application;
let printful: typeof import('../server/printful');
let orderService: typeof import('../server/order-service');
let notifications: typeof import('../server/notification-service');
const fetchMock = vi.fn();

beforeAll(async () => {
  process.env.STRIPE_SECRET_KEY = 'sk_test_unit';
  process.env.STRIPE_WEBHOOK_SECRET = 'whsec_test_secret';
  process.env.PRINTFUL_API_KEY = 'test_printful_key';
  vi.resetModules();
  printful = await import('../server/printful');
  orderService = await import('../server/order-service');
  notifications = await import('../server/notification-service');
  const { registerRoutes } = await import('../server/routes');
  app = express();
  app.set('trust proxy', 1);
  app.use(express.json());
  await registerRoutes(app);
}, 60000);

beforeEach(() => {
  vi.clearAllMocks();
  for (const method of ['log', 'warn', 'error'] as const) {
    vi.spyOn(console, method).mockImplementation(() => {});
  }
  vi.stubGlobal('fetch', fetchMock);
  fetchMock.mockResolvedValue(new Response(JSON.stringify({ result: { id: 777 } })));
  sessionsCreate.mockResolvedValue({ id: 'cs_test_cart', url: 'https://checkout.stripe.com/x' });
  vi.mocked(printful.getSyncVariantForCheckout).mockImplementation((productId, variantId) => {
    const found = CATALOG[variantId];
    return Promise.resolve(found?.productId === productId ? found : null);
  });
  vi.mocked(printful.getPrintfulShippingEstimate).mockResolvedValue({ shipping: 8.5, tax: 1.25 } as never);
  vi.mocked(printful.getCatalogVariantId).mockResolvedValue(9876);
  vi.mocked(orderService.createOrder).mockResolvedValue({ id: 'order-1' } as never);
  vi.mocked(orderService.getOrderByStripeSessionId).mockResolvedValue({ id: 'order-1', customerEmail: 'buyer@example.com' } as never);
});

const checkout = (body: object) => request(app).post('/api/stripe/create-checkout').send(body);

describe('cart checkout request', () => {
  it('charges every cart item at its server-side price, with one shipping charge', async () => {
    await checkout({ ...CART_BODY, zipCode: '84015' }).expect(200);

    const params = sessionsCreate.mock.calls[0][0];
    expect(params.line_items.map((line: { quantity: number; price_data: { unit_amount: number; product_data: { name: string } } }) => [
      line.price_data.product_data.name, line.price_data.unit_amount, line.quantity,
    ])).toEqual([['Shirt - M', 2500, 2], ['Mug - 11oz: blue', 1200, 3]]);
    expect(params.shipping_options).toHaveLength(1);
    expect(params.shipping_options[0].shipping_rate_data.fixed_amount.amount).toBe(975);
    expect(printful.getPrintfulShippingEstimate).toHaveBeenCalledWith(expect.objectContaining({
      items: [{ sync_variant_id: 11, quantity: 2 }, { sync_variant_id: 22, quantity: 3 }],
    }));
  });

  it('bases the fallback tax on the whole cart', async () => {
    await checkout(CART_BODY).expect(200);
    const { fixed_amount } = sessionsCreate.mock.calls[0][0].shipping_options[0].shipping_rate_data;
    // $4.50 shipping + 7% of ($86.00 + $4.50)
    expect(fixed_amount.amount).toBe(450 + Math.ceil(9050 * 0.07));
  });

  it('refuses the whole cart when any item is unavailable', async () => {
    await checkout({ items: [CART_BODY.items[0], { productId: '2', variantId: '99', quantity: 1 }] }).expect(400);
    expect(sessionsCreate).not.toHaveBeenCalled();
  });

  it.each([
    ['an empty cart', []],
    ['a quantity over 10', [{ productId: '1', variantId: '11', quantity: 11 }]],
    ['a repeated variant', [CART_BODY.items[0], CART_BODY.items[0]]],
    ['more than 20 items', Array.from({ length: 21 }, (_, i) => ({ productId: '1', variantId: String(100 + i), quantity: 1 }))],
  ])('rejects %s', async (_label, items) => {
    await checkout({ items }).expect(400);
    expect(sessionsCreate).not.toHaveBeenCalled();
  });
});

describe('paid cart order', () => {
  // Pays for whatever session the checkout route really created.
  async function payFor(
    body: object,
    sessionId: string,
    changeMetadata: (m: Record<string, string>) => void = () => {},
    type = 'checkout.session.completed',
  ) {
    await checkout(body).expect(200);
    const created = sessionsCreate.mock.calls[0][0];
    const metadata = { ...created.metadata };
    changeMetadata(metadata);
    const session = {
      id: sessionId,
      payment_status: 'paid',
      amount_total: 9584,
      currency: 'usd',
      metadata,
      customer_details: { email: 'buyer@example.com', name: 'Buyer' },
      shipping_details: { name: 'Buyer', address: { line1: '1 Main St', city: 'Layton', state: 'UT', postal_code: '84015', country: 'US' } },
      line_items: { data: created.line_items.map((line: { quantity: number; price_data: { unit_amount: number; product_data: { name: string } } }) => ({
        description: line.price_data.product_data.name,
        quantity: line.quantity,
        amount_total: line.quantity * line.price_data.unit_amount,
      })) },
    };
    constructEvent.mockReturnValue({ type, data: { object: session } });
    sessionsRetrieve.mockResolvedValue(session);
    await request(app).post('/api/stripe/webhook').set('stripe-signature', 'sig').send({}).expect(200);
  }
  const printfulOrders = () => fetchMock.mock.calls
    .filter(([url]) => url === 'https://api.printful.com/orders')
    .map(([, init]) => JSON.parse(init.body));

  it('sends every paid item to Printful, records them and lists them in the email', async () => {
    await payFor(CART_BODY, 'cs_test_cart_paid');

    expect(printfulOrders()).toHaveLength(1);
    expect(printfulOrders()[0].items).toEqual([
      { sync_variant_id: 11, quantity: 2 },
      { sync_variant_id: 22, quantity: 3 },
    ]);
    expect(orderService.createOrder).toHaveBeenCalledWith(expect.objectContaining({
      items: [
        expect.objectContaining({ printfulProductId: '1', printfulVariantId: '11', name: 'Shirt - M', quantity: 2, price: '50.00' }),
        expect.objectContaining({ printfulProductId: '2', printfulVariantId: '22', name: 'Mug - 11oz: blue', quantity: 3, price: '36.00' }),
      ],
    }));
    expect(notifications.sendOrderConfirmation).toHaveBeenCalledWith(expect.anything(), [
      { name: 'Shirt - M', quantity: 2, price: '25.00' },
      { name: 'Mug - 11oz: blue', quantity: 3, price: '12.00' },
    ]);
  });

  it.each(['checkout.session.completed', 'checkout.session.async_payment_succeeded'].flatMap(type => [
    [type, 'missing', undefined],
    [type, 'over the quantity limit', '2:22:99:1200:Mug'],
    [type, 'zero quantity', '2:22:0:1200:Mug'],
    [type, 'free', '2:22:3:0:Mug'],
  ] as const))('%s: alerts and ships nothing when an item record is %s', async (type, label, record) => {
    await payFor(CART_BODY, `cs_test_${type}_${label}`, (metadata) => {
      delete metadata.item_2;
      if (record) { metadata.item_2 = record; }
    }, type);
    expect(printfulOrders()).toHaveLength(0);
    expect(notifications.sendAdminAlert).toHaveBeenCalled();
  });

  it('sends every item when the payment arrives later', async () => {
    vi.mocked(orderService.getOrderByStripeSessionId).mockResolvedValueOnce(undefined);
    await payFor(CART_BODY, 'cs_test_cart_async', undefined, 'checkout.session.async_payment_succeeded');
    expect(printfulOrders()[0].items).toHaveLength(2);
  });

  it('alerts and lets Stripe retry when a delayed payment cannot be looked up', async () => {
    const type = 'checkout.session.async_payment_succeeded';
    const sessionId = 'cs_test_async_lookup';
    constructEvent.mockReturnValue({ type, data: { object: { id: sessionId } } });
    sessionsRetrieve.mockRejectedValueOnce(new Error('Stripe is down'));
    await request(app).post('/api/stripe/webhook').set('stripe-signature', 'sig').send({}).expect(500);
    expect(printfulOrders()).toHaveLength(0);
    expect(orderService.logFailedOrder).toHaveBeenCalledWith(sessionId, 'stripe_session_retrieval_failed', expect.any(String), { sessionId });
    expect(notifications.sendAdminAlert).toHaveBeenCalledTimes(1);

    // Stripe's retry ships the order once; a further repeat is a duplicate.
    await payFor(CART_BODY, sessionId, undefined, type);
    await request(app).post('/api/stripe/webhook').set('stripe-signature', 'sig').send({}).expect(200);
    expect(printfulOrders()).toHaveLength(1);
  });

  it('alerts instead of shipping part of an order when one variant cannot be resolved', async () => {
    vi.mocked(printful.getCatalogVariantId).mockImplementation((id) => Promise.resolve(id === '22' ? null : 9876));
    await payFor(CART_BODY, 'cs_test_cart_unresolved');
    expect(printfulOrders()).toHaveLength(0);
    expect(notifications.sendAdminAlert).toHaveBeenCalled();
  });

  it('still fulfils a single "Buy now" item', async () => {
    await payFor({ productId: '1', variantId: '11', quantity: 2 }, 'cs_test_buy_now');
    expect(printfulOrders()[0].items).toEqual([{ sync_variant_id: 11, quantity: 2 }]);
  });
});

describe('cart quantities stay within what checkout accepts', () => {
  const item: CartItem = {
    id: 'a', productId: '1', variantId: '11', productName: 'Shirt', variantName: 'M',
    price: 25, quantity: 6, imageUrl: '', inStock: true, addedAt: 0,
  };

  it('caps a line at 10 when adding, updating and loading', () => {
    const twice = addToCart(addToCart(createEmptyCart(), item), item);
    expect(twice.items[0].quantity).toBe(10);
    expect(updateCartItemQuantity(twice, 'a', 50).items[0].quantity).toBe(10);
    saveCart({ ...twice, items: [{ ...item, quantity: 12 }] });
    expect(loadCart().items[0].quantity).toBe(10);
  });
});
