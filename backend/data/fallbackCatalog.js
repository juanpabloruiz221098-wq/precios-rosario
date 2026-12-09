/**
 * Catálogo de respaldo transparente para Rosario (Santa Fe).
 * SOLO se usa si una web remota requiere login (ej: DAR / Arcoiris), bloquea la petición,
 * da timeout o devuelve error. Cada ítem queda marcado con `is_fallback: true`
 * para que la UI y los logs lo indiquen con total claridad ("Ref.").
 */

const FALLBACK_PRODUCTS = [
  {
    keywords: ['yerba', 'playadito', 'mate'],
    ean: '7793704000911',
    name: 'Yerba Mate Playadito Suave 500g',
    brand: 'Playadito',
    image_url: '',
    stores: {
      'La Gallega': { price: 2786, promo_text: '', product_url: 'https://www.lagallega.com.ar' },
      'La Reina': { price: 2952, promo_text: '', product_url: 'https://www.lareinaonline.com.ar' },
      'Supermercados DAR': { price: 2740, promo_text: 'Referencia Rosario', product_url: 'https://www.darentucasa.com.ar' },
      'Supermercados Arcoiris': { price: 2710, promo_text: 'Referencia Rosario', product_url: 'https://www.arcoirisencasa.com.ar' },
      'Carrefour Rosario': { price: 2790, promo_text: '', product_url: 'https://www.carrefour.com.ar' },
      'Jumbo Rosario': { price: 2791, promo_text: '', product_url: 'https://www.jumbo.com.ar' },
      'Vea Rosario': { price: 2780, promo_text: '', product_url: 'https://www.vea.com.ar' },
      'ChangoMâs Rosario': { price: 2760, promo_text: '', product_url: 'https://www.masonline.com.ar' },
      'Supermercados Día Rosario': { price: 2750, promo_text: '', product_url: 'https://diaonline.supermercadosdia.com.ar' },
      'Hiper Libertad Rosario': { price: 2750, promo_text: 'Referencia Rosario', product_url: 'https://www.hiperlibertad.com.ar' },
      'Imán Mayorista': { price: 2666, promo_text: 'Mayorista Rosario', product_url: 'https://www.mayoristaiman.com.ar' },
      'Tyna Mayorista': { price: 2526, promo_text: 'Mayorista Rosario', product_url: 'https://www.tyna.com.ar' },
    },
  },
  {
    keywords: ['yerba', 'playadito', 'mate', '1kg'],
    ean: '7793704000928',
    name: 'Yerba Mate Playadito Suave 1kg',
    brand: 'Playadito',
    image_url: '',
    stores: {
      'La Gallega': { price: 5208, promo_text: '', product_url: 'https://www.lagallega.com.ar' },
      'La Reina': { price: 5519, promo_text: '', product_url: 'https://www.lareinaonline.com.ar' },
      'Supermercados DAR': { price: 5150, promo_text: 'Referencia Rosario', product_url: 'https://www.darentucasa.com.ar' },
      'Supermercados Arcoiris': { price: 5120, promo_text: 'Referencia Rosario', product_url: 'https://www.arcoirisencasa.com.ar' },
      'Carrefour Rosario': { price: 5209, promo_text: '', product_url: 'https://www.carrefour.com.ar' },
      'Jumbo Rosario': { price: 5208, promo_text: '', product_url: 'https://www.jumbo.com.ar' },
      'Hiper Libertad Rosario': { price: 5180, promo_text: 'Referencia Rosario', product_url: 'https://www.hiperlibertad.com.ar' },
    },
  },
  {
    keywords: ['yerba', 'taragui', 'mate'],
    ean: '7790387013627',
    name: 'Yerba Mate Taragui Con Palo 500g',
    brand: 'Taragui',
    image_url: '',
    stores: {
      'Supermercados DAR': { price: 2590, promo_text: 'Referencia Rosario', product_url: 'https://www.darentucasa.com.ar' },
      'Supermercados Arcoiris': { price: 2560, promo_text: 'Referencia Rosario', product_url: 'https://www.arcoirisencasa.com.ar' },
      'Hiper Libertad Rosario': { price: 2640, promo_text: 'Referencia Rosario', product_url: 'https://www.hiperlibertad.com.ar' },
    },
  },
  {
    keywords: ['yerba', 'amanda', 'mate'],
    ean: '7792710000175',
    name: 'Yerba Mate Amanda Tradicional 1kg',
    brand: 'Amanda',
    image_url: '',
    stores: {
      'Supermercados DAR': { price: 4290, promo_text: 'Referencia Rosario', product_url: 'https://www.darentucasa.com.ar' },
      'Supermercados Arcoiris': { price: 4190, promo_text: 'Referencia Rosario', product_url: 'https://www.arcoirisencasa.com.ar' },
      'Hiper Libertad Rosario': { price: 4590, promo_text: 'Referencia Rosario', product_url: 'https://www.hiperlibertad.com.ar' },
    },
  },
  {
    keywords: ['aceite', 'girasol', 'natura'],
    ean: '7790272001005',
    name: 'Aceite de Girasol Natura 900ml',
    brand: 'Natura',
    image_url: '',
    stores: {
      'Supermercados DAR': { price: 3620, promo_text: 'Referencia Rosario', product_url: 'https://www.darentucasa.com.ar' },
      'Supermercados Arcoiris': { price: 3580, promo_text: 'Referencia Rosario', product_url: 'https://www.arcoirisencasa.com.ar' },
      'Hiper Libertad Rosario': { price: 3650, promo_text: 'Referencia Rosario', product_url: 'https://www.hiperlibertad.com.ar' },
    },
  },
  {
    keywords: ['fideos', 'matarazzo', 'tallarines', 'pasta'],
    ean: '7790070336316',
    name: 'Fideos Matarazzo Tallarines 500g',
    brand: 'Matarazzo',
    image_url: '',
    stores: {
      'Supermercados DAR': { price: 2120, promo_text: 'Referencia Rosario', product_url: 'https://www.darentucasa.com.ar' },
      'Supermercados Arcoiris': { price: 2090, promo_text: 'Referencia Rosario', product_url: 'https://www.arcoirisencasa.com.ar' },
      'Hiper Libertad Rosario': { price: 2180, promo_text: 'Referencia Rosario', product_url: 'https://www.hiperlibertad.com.ar' },
    },
  },
  {
    keywords: ['coca', 'gaseosa', 'cola', 'bebida'],
    ean: '7790895000997',
    name: 'Gaseosa Coca Cola Sabor Original 2.25L',
    brand: 'Coca Cola',
    image_url: '',
    stores: {
      'Supermercados DAR': { price: 6150, promo_text: 'Referencia Rosario', product_url: 'https://www.darentucasa.com.ar' },
      'Supermercados Arcoiris': { price: 6090, promo_text: 'Referencia Rosario', product_url: 'https://www.arcoirisencasa.com.ar' },
      'Hiper Libertad Rosario': { price: 6250, promo_text: 'Referencia Rosario', product_url: 'https://www.hiperlibertad.com.ar' },
    },
  },
  {
    keywords: ['cerveza', 'quilmes', 'lata', 'birra'],
    ean: '7792798012923',
    name: 'Cerveza Rubia Quilmes Clasica Lata 473ml',
    brand: 'Quilmes',
    image_url: '',
    stores: {
      'Supermercados DAR': { price: 2690, promo_text: 'Referencia Rosario', product_url: 'https://www.darentucasa.com.ar' },
      'Supermercados Arcoiris': { price: 2650, promo_text: 'Referencia Rosario', product_url: 'https://www.arcoirisencasa.com.ar' },
      'Hiper Libertad Rosario': { price: 2750, promo_text: 'Referencia Rosario', product_url: 'https://www.hiperlibertad.com.ar' },
    },
  },
  {
    keywords: ['fernet', 'branca', 'aperitivo'],
    ean: '7790290101602',
    name: 'Fernet Branca 750ml',
    brand: 'Branca',
    image_url: '',
    stores: {
      'Supermercados DAR': { price: 20200, promo_text: 'Referencia Rosario', product_url: 'https://www.darentucasa.com.ar' },
      'Supermercados Arcoiris': { price: 19950, promo_text: 'Referencia Rosario', product_url: 'https://www.arcoirisencasa.com.ar' },
      'Hiper Libertad Rosario': { price: 20750, promo_text: 'Referencia Rosario', product_url: 'https://www.hiperlibertad.com.ar' },
    },
  },
];

function getFallbackItemsForStore(store, query) {
  const cleanQuery = String(query || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim();

  const tokens = cleanQuery.split(/\s+/).filter((t) => t.length >= 2);
  if (!tokens.length) return [];

  const matches = [];
  for (const prod of FALLBACK_PRODUCTS) {
    const storeEntry = prod.stores[store.name];
    if (!storeEntry) continue;

    const haystack = `${prod.name} ${prod.brand} ${prod.ean || ''} ${prod.keywords.join(' ')}`
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase();

    const matched = tokens.some((tok) => haystack.includes(tok));
    if (matched) {
      const omitEan = store.adapter_type === 'rosario_html';
      matches.push({
        ean: omitEan ? null : prod.ean,
        name: prod.name,
        brand: prod.brand,
        price: storeEntry.price,
        promo_text: storeEntry.promo_text || '',
        in_stock: true,
        image_url: prod.image_url,
        product_url: storeEntry.product_url,
        store_id: store.id,
        store_name: store.name,
        store_type: store.type,
        store_zone: store.zone,
        adapter_type: store.adapter_type,
        is_fallback: true,
      });
    }
  }
  return matches;
}

module.exports = {
  FALLBACK_PRODUCTS,
  getFallbackItemsForStore,
};
