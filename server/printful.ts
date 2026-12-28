/* eslint-disable no-console */
import * as fs from 'fs';
import * as path from 'path';

interface PrintfulSyncProduct {
  id: number;
  external_id: string;
  name: string;
  variants: number;
  synced: number;
  thumbnail_url: string;
  is_ignored: boolean;
}

interface PrintfulSyncVariant {
  id: number;
  external_id: string;
  sync_product_id: number;
  name: string;
  synced: boolean;
  variant_id: number;
  retail_price: string;
  currency: string;
  is_ignored: boolean;
  sku: string | null;
  product: {
    variant_id: number;
    product_id: number;
    image: string;
    name: string;
  };
  files: Array<{
    id: number;
    type: string;
    hash: string | null;
    url: string;
    filename: string;
    mime_type: string;
    size: number;
    width: number;
    height: number;
    dpi: number | null;
    status: string;
    created: number;
    thumbnail_url: string;
    preview_url: string;
    visible: boolean;
  }>;
}

interface PrintfulShippingRate {
  id: string;
  name: string;
  rate: string;
  currency: string;
  min_delivery_days: number;
  max_delivery_days: number;
}

export interface PrintfulShippingEstimate {
  shipping: number;
  tax: number;
  retail_costs: {
    subtotal: number;
    discount: number;
    shipping: number;
    tax: number;
  };
  costs: {
    subtotal: string;
    discount: string;
    shipping: string;
    digitization: string;
    additional_fee: string;
    fulfillment_fee: string;
    tax: string;
    vat: string;
    total: string;
  };
  rates: PrintfulShippingRate[];
}

export interface PrintfulProductDisplay {
  id: string;
  name: string;
  price: string;
  image: string;
  url: string;
  inStock: boolean;
  description?: string;
  variants?: Array<{
    id: string;
    name: string;
    price: string;
    inStock: boolean;
  }>;
}

const CACHE_DIR = path.join(process.cwd(), 'server', 'cache');
const CACHE_FILE = path.join(CACHE_DIR, 'printful-products.json');
const CACHE_DURATION = 60 * 60 * 1000; // 1 hour in milliseconds

interface CachedPrintfulData {
  products: PrintfulProductDisplay[];
  timestamp: number;
}

function isCacheValid(cachedData: CachedPrintfulData): boolean {
  const now = Date.now();
  const age = now - cachedData.timestamp;
  return age < CACHE_DURATION;
}

function readCache(): PrintfulProductDisplay[] | null {
  try {
    if (!fs.existsSync(CACHE_FILE)) {
      return null;
    }

    const cacheContent = fs.readFileSync(CACHE_FILE, 'utf-8');
    const cachedData: CachedPrintfulData = JSON.parse(cacheContent);

    if (isCacheValid(cachedData)) {
      const ageMinutes = Math.floor((Date.now() - cachedData.timestamp) / (1000 * 60));
      console.log(`Using cached Printful data (age: ${ageMinutes}m)`);
      return cachedData.products;
    }

    console.log('Printful cache expired, fetching fresh data');
    return null;
  } catch (error) {
    console.error('Error reading Printful cache:', error);
    return null;
  }
}

function writeCache(products: PrintfulProductDisplay[]): void {
  try {
    if (!fs.existsSync(CACHE_DIR)) {
      fs.mkdirSync(CACHE_DIR, { recursive: true });
    }

    const cacheData: CachedPrintfulData = {
      products,
      timestamp: Date.now(),
    };

    fs.writeFileSync(CACHE_FILE, JSON.stringify(cacheData, null, 2), 'utf-8');
    console.log('Printful data cached successfully');
  } catch {
    console.error('Error writing Printful cache');
  }
}

/**
 * Fetch products from Printful Sync Products API
 * These are products you've already created and configured in your Printful store
 */
export async function getPrintfulSyncProducts(limit: number = 20): Promise<PrintfulProductDisplay[]> {
  // Check cache first
  const cachedProducts = readCache();
  if (cachedProducts !== null) {
    return cachedProducts.slice(0, limit);
  }

  const apiKey = process.env.PRINTFUL_API_KEY;

  if (!apiKey) {
    console.log('Printful API key not configured - returning empty product list');
    return [];
  }

  try {
    // Fetch sync products (products you've created in Printful)
    const response = await fetch('https://api.printful.com/store/products', {
      headers: {
        'Authorization': `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
    });

    if (!response.ok) {
      const errorText = await response.text();
      console.error('Printful API error:', response.status);
      console.error('Error details:', errorText);
      if (process.env.NODE_ENV === 'development') {
        console.log('⚠️  Make sure you have created sync products in your Printful dashboard');
        console.log('⚠️  Visit: https://www.printful.com/dashboard/sync-products');
      }
      return [];
    }

    const data = await response.json();
    const syncProducts: PrintfulSyncProduct[] = data.result || [];

    // Fetch detailed info for each product (including variants with pricing)
    const productDetailsPromises = syncProducts.map(async (product) => {
      try {
        const detailResponse = await fetch(`https://api.printful.com/store/products/${product.id}`, {
          headers: {
            'Authorization': `Bearer ${apiKey}`,
            'Content-Type': 'application/json',
          },
        });

        if (!detailResponse.ok) {
          console.error(`Failed to fetch details for product ${product.id}`);
          return null;
        }

        const detailData = await detailResponse.json();
        const syncVariants: PrintfulSyncVariant[] = detailData.result?.sync_variants || [];

        // Get the lowest price variant
        const prices = syncVariants
          .filter(v => !v.is_ignored && v.synced)
          .map(v => parseFloat(v.retail_price));
        
        const minPrice = prices.length > 0 ? Math.min(...prices) : 0;
        const maxPrice = prices.length > 0 ? Math.max(...prices) : 0;
        
        const priceDisplay = minPrice === maxPrice
          ? `$${minPrice.toFixed(2)}`
          : `$${minPrice.toFixed(2)} - $${maxPrice.toFixed(2)}`;

        // Check if any variant is in stock
        const inStock = syncVariants.some(v => !v.is_ignored && v.synced);

        return {
          id: product.id.toString(),
          name: product.name,
          price: priceDisplay,
          image: product.thumbnail_url || 'https://images.unsplash.com/photo-1544947950-fa07a98d237f?w=500&auto=format&fit=crop',
          url: `/shop/product/${product.id}`, // Internal product page
          inStock: inStock && !product.is_ignored,
          variants: syncVariants
            .filter(v => !v.is_ignored && v.synced)
            .map(v => ({
              id: v.id.toString(),
              name: v.name,
              price: `$${parseFloat(v.retail_price).toFixed(2)}`,
              inStock: v.synced,
            })),
        };
      } catch {
        console.error(`Error fetching product details for ${product.id}`);
        return null;
      }
    });

    const productDetails = await Promise.all(productDetailsPromises);
    const products = productDetails.filter((p): p is NonNullable<typeof p> => p !== null);

    // Cache the products
    writeCache(products as PrintfulProductDisplay[]);

    return products.slice(0, limit) as PrintfulProductDisplay[];
  } catch (error) {
    console.error('Error fetching Printful products:', error);
    
    // Try to return stale cache as fallback
    try {
      if (fs.existsSync(CACHE_FILE)) {
        const cacheContent = fs.readFileSync(CACHE_FILE, 'utf-8');
        const cachedData: CachedPrintfulData = JSON.parse(cacheContent);
        console.log('Printful API failed, serving stale cache as fallback');
        return cachedData.products.slice(0, limit);
      }
    } catch (cacheError) {
      console.error('Failed to read stale Printful cache:', cacheError);
    }
    
    return [];
  }
}

/**
 * Get details for a single Printful product
 */
export async function getPrintfulProductDetails(productId: string): Promise<PrintfulProductDisplay | null> {
  const apiKey = process.env.PRINTFUL_API_KEY;

  if (!apiKey) {
    console.log('Printful API key not configured');
    return null;
  }

  try {
    const response = await fetch(`https://api.printful.com/store/products/${productId}`, {
      headers: {
        'Authorization': `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
    });

    if (!response.ok) {
      console.error(`Failed to fetch product ${productId}`);
      return null;
    }

    const data = await response.json();
    const product = data.result?.sync_product;
    const syncVariants: PrintfulSyncVariant[] = data.result?.sync_variants || [];

    if (!product) {
      return null;
    }

    const prices = syncVariants
      .filter(v => !v.is_ignored && v.synced)
      .map(v => parseFloat(v.retail_price));
    
    const minPrice = prices.length > 0 ? Math.min(...prices) : 0;
    const maxPrice = prices.length > 0 ? Math.max(...prices) : 0;
    
    const priceDisplay = minPrice === maxPrice
      ? `$${minPrice.toFixed(2)}`
      : `$${minPrice.toFixed(2)} - $${maxPrice.toFixed(2)}`;

    return {
      id: product.id.toString(),
      name: product.name,
      price: priceDisplay,
      image: product.thumbnail_url || 'https://images.unsplash.com/photo-1544947950-fa07a98d237f?w=500&auto=format&fit=crop',
      url: `/shop/product/${product.id}`,
      inStock: syncVariants.some(v => !v.is_ignored && v.synced),
      variants: syncVariants
        .filter(v => !v.is_ignored && v.synced)
        .map(v => ({
          id: v.id.toString(),
          name: v.name,
          price: `$${parseFloat(v.retail_price).toFixed(2)}`,
          inStock: v.synced,
        })),
    };
  } catch {
    console.error(`Error fetching product ${productId}`);
    return null;
  }
}

export interface CheckoutVariant {
  productName: string;
  variantName: string;
  retailPriceCents: number;
  image: string;
}

/**
 * Look up the authoritative retail price for a sync variant at checkout.
 * Returns null unless the variant belongs to the product and is purchasable,
 * so the client can never dictate what a customer is charged.
 */
export async function getSyncVariantForCheckout(
  productId: string,
  variantId: string
): Promise<CheckoutVariant | null> {
  const apiKey = process.env.PRINTFUL_API_KEY;

  if (!apiKey) {
    console.log('Printful API key not configured');
    return null;
  }

  try {
    const response = await fetch(`https://api.printful.com/store/products/${encodeURIComponent(productId)}`, {
      headers: {
        'Authorization': `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
    });

    if (!response.ok) {
      console.error(`Failed to fetch product ${productId} for checkout`);
      return null;
    }

    const data = await response.json();
    const product: PrintfulSyncProduct | undefined = data.result?.sync_product;
    const syncVariants: PrintfulSyncVariant[] = data.result?.sync_variants || [];
    const variant = syncVariants.find(v => v.id.toString() === variantId);

    if (!product || !variant || variant.is_ignored || !variant.synced) {
      return null;
    }

    const retailPriceCents = Math.round(parseFloat(variant.retail_price) * 100);
    if (!Number.isFinite(retailPriceCents) || retailPriceCents <= 0) {
      return null;
    }

    return {
      productName: product.name,
      variantName: variant.name,
      retailPriceCents,
      image: product.thumbnail_url,
    };
  } catch {
    console.error(`Error fetching product ${productId} for checkout`);
    return null;
  }
}

/**
 * Get files (mockup images) for a sync variant
 */
export async function getSyncVariantFiles(syncVariantId: string): Promise<Array<{ url: string }> | null> {
  const apiKey = process.env.PRINTFUL_API_KEY;

  if (!apiKey) {
    console.error('[getSyncVariantFiles] Printful API key not configured');
    return null;
  }

  try {
    console.log(`📸 Fetching files for sync variant: ${syncVariantId}`);
    const url = `https://api.printful.com/store/variants/${syncVariantId}`;
    
    const response = await fetch(url, {
      headers: {
        'Authorization': `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
    });

    if (!response.ok) {
      const errorText = await response.text();
      console.error(`Failed to fetch sync variant ${syncVariantId}: ${response.status}`);
      console.error(`Response body: ${errorText}`);
      return null;
    }

    const data = await response.json();
    const variant: PrintfulSyncVariant = data.result;
    
    if (!variant || !variant.files || variant.files.length === 0) {
      console.error(`No files found for sync variant ${syncVariantId}`);
      console.error(`This variant may not have mockup images configured in Printful`);
      return null;
    }

    // Convert files to the format Printful expects for orders
    const files = variant.files
      .filter(f => f.visible && f.status === 'ok') // Only use visible, ready files
      .map(f => ({ url: f.url }));
    
    console.log(`✅ Found ${files.length} file(s) for sync variant ${syncVariantId}`);
    return files;

  } catch (error) {
    console.error(`Error fetching files for sync variant ${syncVariantId}:`, error);
    return null;
  }
}
export async function getCatalogVariantId(syncVariantId: string): Promise<number | null> {
  console.log(`[getCatalogVariantId] Called with syncVariantId: ${syncVariantId}`);
  
  const apiKey = process.env.PRINTFUL_API_KEY;

  if (!apiKey) {
    console.error('[getCatalogVariantId] Printful API key not configured');
    return null;
  }

  console.log('[getCatalogVariantId] API key is configured, proceeding with fetch...');

  try {
    console.log(`🔍 Fetching catalog variant for sync variant: ${syncVariantId}`);
    const url = `https://api.printful.com/store/variants/${syncVariantId}`;
    console.log(`[getCatalogVariantId] Fetching URL: ${url}`);
    
    const response = await fetch(url, {
      headers: {
        'Authorization': `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
    });

    console.log(`[getCatalogVariantId] Response status: ${response.status}, ok: ${response.ok}`);

    if (!response.ok) {
      const errorText = await response.text();
      console.error(`Failed to fetch sync variant ${syncVariantId}: ${response.status}`);
      console.error(`Response body: ${errorText}`);
      return null;
    }

    const data = await response.json();
    console.log(`[getCatalogVariantId] Full API response:`, JSON.stringify(data, null, 2).substring(0, 2000));
    
    // The API returns the variant directly at data.result, not data.result.sync_variant
    const variant: PrintfulSyncVariant = data.result;
    
    if (!variant) {
      console.error(`No result found in response for ${syncVariantId}`);
      console.error(`Response structure:`, JSON.stringify(data, null, 2));
      return null;
    }
    
    console.log(`[getCatalogVariantId] Found variant, checking for variant_id...`);
    console.log(`[getCatalogVariantId] Variant keys:`, Object.keys(variant).join(', '));
    console.log(`[getCatalogVariantId] variant.variant_id:`, variant?.variant_id);
    console.log(`[getCatalogVariantId] variant.product?.variant_id:`, variant?.product?.variant_id);
    
    // The catalog variant ID is at variant.variant_id or variant.product.variant_id
    const catalogId = variant?.variant_id 
      || variant?.product?.variant_id;
    
    if (!catalogId) {
      console.error(`No variant_id found in sync variant ${syncVariantId}`);
      console.error(`Variant data:`, JSON.stringify(variant, null, 2));
      return null;
    }
    
    console.log(`✅ Resolved: sync variant ${syncVariantId} → catalog variant ${catalogId}`);
    return catalogId;
  } catch (error) {
    console.error(`[getCatalogVariantId] Exception caught:`, error);
    console.error(`Error fetching sync variant ${syncVariantId}:`, error);
    return null;
  }
}

/**
 * Get exact shipping rates and tax from Printful for a specific order
 * This gives us ACTUAL costs before creating the Stripe checkout
 */
interface PrintfulApiShippingRate {
  id: string;
  name: string;
  rate: string;
  currency: string;
  vat?: string;
  minDeliveryDays?: number;
  maxDeliveryDays?: number;
  min_delivery_days?: number;
  max_delivery_days?: number;
  costs?: {
    subtotal?: string;
    discount?: string;
    digitization?: string;
    additional_fee?: string;
    fulfillment_fee?: string;
    tax?: string;
    total?: string;
  };
}

export async function getPrintfulShippingEstimate(params: {
  recipient: {
    address1: string;
    address2?: string | null;
    city: string;
    state_code: string;
    country_code: string;
    zip: string;
  };
  items: Array<{
    sync_variant_id: number;
    quantity: number;
  }>;
  retail_costs?: {
    currency: string;
    subtotal: number;
    discount?: number;
    shipping?: number;
    tax?: number;
  };
}): Promise<PrintfulShippingEstimate | null> {
  const apiKey = process.env.PRINTFUL_API_KEY;

  if (!apiKey) {
    console.error('Printful API key not configured');
    return null;
  }

  try {
    console.log('📦 Calculating shipping rates from Printful...');
    console.log('Recipient:', params.recipient.city, params.recipient.state_code);
    console.log('Items:', params.items);

    // Convert sync_variant_id to variant_id (catalog variant)
    const itemsWithVariantIds = await Promise.all(
      params.items.map(async (item) => {
        const catalogVariantId = await getCatalogVariantId(item.sync_variant_id.toString());
        if (!catalogVariantId) {
          throw new Error(`Could not resolve catalog variant for sync variant ${item.sync_variant_id}`);
        }
        return {
          variant_id: catalogVariantId,
          quantity: item.quantity,
        };
      })
    );

    console.log('📦 Resolved catalog variants:', itemsWithVariantIds);

    const response = await fetch('https://api.printful.com/shipping/rates', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        recipient: params.recipient,
        items: itemsWithVariantIds,
        currency: 'USD',
        locale: 'en_US',
      }),
    });

    if (!response.ok) {
      const errorText = await response.text();
      console.error('Printful shipping API error:', response.status, errorText);
      return null;
    }

    const data = await response.json() as { result?: PrintfulApiShippingRate[] };
    console.log('✅ Printful shipping response received');
    console.log('📦 First rate object:', JSON.stringify(data.result?.[0], null, 2));

    if (!data.result || !data.result.length) {
      console.error('No shipping rates returned from Printful');
      return null;
    }

    // Get the cheapest shipping option (usually first one)
    const cheapestRate = data.result[0];
    
    console.log(`💰 Shipping Breakdown from Printful:
      Shipping Method: ${cheapestRate.name}
      Shipping Cost: $${cheapestRate.rate}
      Tax/VAT: $${cheapestRate.vat || 0}
      Delivery: ${cheapestRate.minDeliveryDays || 'N/A'}-${cheapestRate.maxDeliveryDays || 'N/A'} business days
    `);

    return {
      shipping: parseFloat(cheapestRate.rate),
      tax: parseFloat(cheapestRate.vat || '0'),
      retail_costs: {
        subtotal: params.retail_costs?.subtotal || 0,
        discount: params.retail_costs?.discount || 0,
        shipping: parseFloat(cheapestRate.rate),
        tax: parseFloat(cheapestRate.vat || '0'),
      },
      costs: {
        subtotal: cheapestRate.costs?.subtotal || '0',
        discount: cheapestRate.costs?.discount || '0',
        shipping: cheapestRate.rate,
        digitization: cheapestRate.costs?.digitization || '0',
        additional_fee: cheapestRate.costs?.additional_fee || '0',
        fulfillment_fee: cheapestRate.costs?.fulfillment_fee || '0',
        tax: cheapestRate.costs?.tax || '0',
        vat: cheapestRate.vat || '0',
        total: cheapestRate.costs?.total || '0',
      },
      rates: data.result.map((rate: PrintfulApiShippingRate) => ({
        id: rate.id,
        name: rate.name,
        rate: rate.rate,
        currency: rate.currency,
        min_delivery_days: rate.minDeliveryDays || rate.min_delivery_days || 0,
        max_delivery_days: rate.maxDeliveryDays || rate.max_delivery_days || 0,
      })),
    };

  } catch (error) {
    console.error('Error calculating Printful shipping:', error);
    return null;
  }
}
