const { db, getAllStores } = require('../db/database');

const SOURCE_META_BY_ADAPTER = {
  vtex: {
    method_label: 'API pública de catálogo VTEX (solo lectura)',
    endpoint_hint: '/api/catalog_system/pub/products/search?ft={consulta}',
    auth_policy: 'Solo endpoints públicos sin sesión ni evasión de credenciales.',
    risk_level: 'medio',
    notes:
      'Endpoint público expuesto por tiendas VTEX para su propio buscador web. Sujeto a Términos y Condiciones del comercio y límites de tasa (rate-limit).',
  },
  rosario_html: {
    method_label: 'HTML público SSR de góndola online (solo lectura)',
    endpoint_hint: '/productosnl.asp o /products?keywords={consulta}',
    auth_policy: 'Si el sitio redirige a Login.asp o exige cuenta (DAR / Arcoiris), se detiene inmediatamente sin evadir autenticación.',
    risk_level: 'medio',
    notes:
      'Lectura pasiva de precios exhibidos públicamente al consumidor en Rosario. Protegido con rate-limit por dominio, caché SWR y Circuit Breaker.',
  },
  tyna_api: {
    method_label: 'API pública JSON de catálogo mayorista (solo lectura)',
    endpoint_hint: 'https://tyna.estudiorocha.ar (catálogo público de tyna.com.ar)',
    auth_policy: 'Solo lectura de catálogo público mayorista sin credenciales.',
    risk_level: 'medio',
    notes:
      'Consulta puntual con caché de 4 horas y atribución directa a tyna.com.ar.',
  },
  woocommerce_api: {
    method_label: 'API pública WooCommerce Store v1 JSON (solo lectura)',
    endpoint_hint: '/wp-json/wc/store/v1/products?search={consulta}',
    auth_policy: 'Solo endpoints públicos Store API v1 expuestos para el catálogo web sin sesión.',
    risk_level: 'medio',
    notes:
      'Lectura puntual de precios minoristas públicos en comercios exclusivos de Rosario con rate-limit por dominio, caché SWR y enlace directo al producto.',
  },
  tiendanube_html: {
    method_label: 'Catálogo público SSR Tiendanube (solo lectura)',
    endpoint_hint: '/search/?q={consulta}',
    auth_policy: 'Solo páginas públicas de catálogo minorista sin inicio de sesión ni evasión de controles.',
    risk_level: 'medio',
    notes:
      'Lectura pasiva de precios exhibidos al público en tiendas online de Rosario sobre Tiendanube, con rate-limit por dominio, Circuit Breaker y enlace directo al producto.',
  },
  cafferata_html: {
    method_label: 'Catálogo web público prerenderizado (solo lectura)',
    endpoint_hint: '/ (catálogo público minorista/mayorista con caché 15m)',
    auth_policy: 'Solo lectura pasiva del catálogo público sin inicio de sesión ni evasión de controles.',
    risk_level: 'bajo',
    notes:
      'Consulta puntual con caché en memoria de 15 minutos, precios por unidad y descuentos por volumen de Golosinas Cafferata Rosario.',
  },
  padano_html: {
    method_label: 'Catálogo público SSR mayorista (solo lectura)',
    endpoint_hint: '/catalogo (catálogo público con caché 15m)',
    auth_policy: 'Solo lectura pasiva del catálogo público exhibido en web sin credenciales ni evasión.',
    risk_level: 'bajo',
    notes:
      'Consulta puntual con caché de 15 minutos sobre el catálogo público de Comercial Padano Rosario con enlace directo al producto.',
  },
  pedix_html: {
    method_label: 'Tienda pública Pedix SSR (solo lectura)',
    endpoint_hint: ' (catálogo público Pedix con caché 15m)',
    auth_policy: 'Solo lectura pasiva de precios exhibidos al público en la tienda Pedix sin sesión.',
    risk_level: 'bajo',
    notes:
      'Lectura puntual con caché en memoria de 15 minutos de precios mayoristas públicos en Villa Gobernador Gálvez.',
  },
  vintage_html: {
    method_label: 'Catálogo web público SSR (solo lectura)',
    endpoint_hint: '/ (catálogo público vinoteca con caché 15m)',
    auth_policy: 'Solo lectura pasiva de precios minoristas públicos sin sesión ni evasión de controles.',
    risk_level: 'bajo',
    notes:
      'Lectura puntual con caché en memoria de 15 minutos y atribución directa al sitio oficial.',
  },
  sepa_official: {
    method_label: 'Dataset Oficial SEPA / Precios Claros (Res. 12/2016)',
    endpoint_hint: 'https://datos.produccion.gob.ar/dataset/sepa-precios (filtrado AR-S / Rosario)',
    auth_policy: 'Datos públicos estatales oficiales (sin login ni evasión de bloqueos anti-bot).',
    risk_level: 'bajo',
    notes:
      'Comercio pre-registrado en Rosario que recibe precios diarios oficiales mediante el sincronizador SEPA / Precios Claros (AR-S) o carga manual de góndola en el escáner EAN.',
  },
  distributor_file: {
    method_label: 'Planilla CSV/Excel cargada voluntariamente por el usuario',
    endpoint_hint: 'Carga local (POST /api/distributors/upload o navegador)',
    auth_policy: 'No realiza scraping ni peticiones HTTP al comercio.',
    risk_level: 'bajo',
    notes:
      'Los datos provienen exclusivamente de listas provistas por el propio usuario o distribuidor autorizado.',
  },
};

const LOGIN_PROTECTED_STORES = new Set([
  'supermercados dar',
  'supermercados arcoiris',
]);

const FALLBACK_ONLY_STORES = new Set(['hiper libertad rosario']);

function getLatestDbPriceTimestamp() {
  const row = db
    .prepare('SELECT MAX(updated_at) AS latest FROM prices WHERE is_fallback = 0')
    .get();
  return row && row.latest ? row.latest : null;
}

function getSourcesLegalReport() {
  const stores = getAllStores();
  const statsRows = db
    .prepare(
      `SELECT
         store_id,
         COUNT(*) AS items_count,
         SUM(CASE WHEN is_fallback = 0 THEN 1 ELSE 0 END) AS live_items_count,
         SUM(CASE WHEN source_type = 'sepa' THEN 1 ELSE 0 END) AS sepa_items_count,
         MAX(updated_at) AS last_updated_at
       FROM prices
       GROUP BY store_id`
    )
    .all();

  const statsMap = new Map(statsRows.map((r) => [r.store_id, r]));

  const sources = stores.map((s) => {
    const key = String(s.name || '').toLowerCase();
    const meta = SOURCE_META_BY_ADAPTER[s.adapter_type] || SOURCE_META_BY_ADAPTER.distributor_file;
    const st = statsMap.get(s.id) || { items_count: 0, live_items_count: 0, sepa_items_count: 0, last_updated_at: null };
    const isLoginProtected = LOGIN_PROTECTED_STORES.has(key);
    const isFallbackOnly = FALLBACK_ONLY_STORES.has(key);
    const hasSepaOfficial = Number(st.sepa_items_count || 0) > 0;

    let access_status = 'live_public';
    let access_status_label = 'En vivo (acceso público)';
    const isSepaOfficialAdapter = s.adapter_type === 'sepa_official';
    if (isSepaOfficialAdapter) {
      access_status = 'sepa_official';
      access_status_label = hasSepaOfficial
        ? 'SEPA Oficial (Datos Abiertos)'
        : 'SEPA Oficial (listo para sincronizar)';
    } else if (hasSepaOfficial && (isLoginProtected || isFallbackOnly || s.adapter_type === 'distributor_file')) {
      access_status = 'sepa_official';
      access_status_label = 'SEPA Oficial (Datos Abiertos)';
    } else if (s.adapter_type === 'distributor_file') {
      access_status = 'user_upload';
      access_status_label = 'Planilla del usuario (sin scraping)';
    } else if (isLoginProtected) {
      access_status = 'auth_respected';
      access_status_label = 'Requiere Login (respetado, sin evasión)';
    } else if (isFallbackOnly) {
      access_status = 'fallback_reference';
      access_status_label = 'Solo referencia / sin API pública activa';
    }

    const useSepaMeta = hasSepaOfficial || isSepaOfficialAdapter;

    return {
      id: s.id,
      name: s.name,
      type: s.type,
      zone: s.zone,
      base_url: s.base_url,
      adapter_type: s.adapter_type,
      access_status,
      access_status_label,
      method_label: useSepaMeta ? 'Dataset Oficial SEPA / Precios Claros (Res. 12/2016)' : meta.method_label,
      endpoint_hint: useSepaMeta
        ? 'https://datos.produccion.gob.ar/dataset/sepa-precios (filtrado AR-S / Rosario)'
        : isLoginProtected
        ? `${s.base_url} (redirige a Login.asp — bloqueado voluntariamente)`
        : s.adapter_type === 'distributor_file'
        ? meta.endpoint_hint
        : `${s.base_url.replace(/\/$/, '')}${meta.endpoint_hint.startsWith('/') ? meta.endpoint_hint : ''}`,
      auth_policy: useSepaMeta
        ? 'Datos públicos estatales oficiales (sin login ni evasión de bloqueos anti-bot).'
        : meta.auth_policy,
      risk_level: useSepaMeta || isLoginProtected || s.adapter_type === 'distributor_file' ? 'bajo' : meta.risk_level,
      items_count: Number(st.items_count || 0),
      live_items_count: Number(st.live_items_count || 0),
      sepa_items_count: Number(st.sepa_items_count || 0),
      last_updated_at: st.last_updated_at || null,
    };
  });

  return {
    generated_at: new Date().toISOString(),
    last_db_price_update: getLatestDbPriceTimestamp(),
    disclaimer_short:
      'Precios Rosario es una herramienta independiente de consulta informativa sin afiliación comercial con los comercios listados. Los precios y promociones son orientativos, corresponden al momento de la consulta y deben verificarse en el sitio oficial o sucursal de cada comercio.',
    legal_framework_ar: [
      {
        norm: 'Ley 24.240 (Defensa del Consumidor) y Ley 27.442 (Defensa de la Competencia)',
        summary:
          'Los precios minoristas exhibidos al público son información fáctica esencial para la transparencia del mercado y la elección informada del consumidor. El dato numérico de un precio en sí mismo no es obra creativa protegida.',
      },
      {
        norm: 'Resolución 12/2016 — SEPA / Precios Claros (Secretaría de Comercio)',
        summary:
          'Para escalar comercialmente en producción pública en Argentina, la vía oficial recomendada es consumir los datasets públicos de SEPA / Precios Claros o celebrar acuerdos de feeds directos / programas de afiliados con las cadenas.',
      },
      {
        norm: 'Términos y Condiciones (ToS) y robots.txt de cada comercio',
        summary:
          'Aunque una URL sea accesible sin contraseña, los ToS de muchos supermercados restringen la extracción automatizada masiva con fines comerciales. Por ello este software implementa rate-limiting por dominio, caché SWR, Circuit Breaker y uso de consulta puntual a demanda.',
      },
      {
        norm: 'Ley 11.723 (Propiedad Intelectual) y Ley 22.362 (Marcas)',
        summary:
          'Los nombres comerciales, logotipos, fotografías editoriales y textos de marca pertenecen exclusivamente a sus titulares. Aquí se citan solo de forma nominativa para identificar el origen del precio, enlazando siempre a la URL oficial del comercio.',
      },
      {
        norm: 'Art. 153 bis Código Penal Argentino y Ley 25.326 (Datos Personales)',
        summary:
          'Está terminantemente prohibido acceder sin autorización a sistemas restringidos, evadir pantallas de Login, CAPTCHAs o recolectar datos personales. Cuando un comercio exige inicio de sesión (ej. DAR o Arcoiris vía Login.asp), el adaptador se detiene automáticamente.',
      },
    ],
    technical_safeguards: [
      'Cero evasión de controles: no resuelve CAPTCHAs, no falsifica sesiones ni saltea muros de autenticación (Login.asp).',
      'Tráfico responsable: Rate Limiter por dominio + caché Stale-While-Revalidate + Circuit Breaker automático ante errores 429/5xx.',
      'Atribución directa y verificable: cada oferta muestra su comercio origen, marca si es precio "En vivo" o "Referencia", fecha/hora y enlace directo (rel="noopener noreferrer nofollow") al producto original.',
      'Derecho de exclusión (Opt-Out): cualquier comercio puede solicitar la baja inmediata de sus consultas en vivo o pasar a modalidad de feed/planilla oficial.',
    ],
    legal_notice:
      'Aviso: esta información constituye orientación técnico-legal de buenas prácticas de ingeniería de software y no reemplaza el asesoramiento jurídico profesional de un abogado matriculado antes de un lanzamiento comercial masivo.',
    sources,
  };
}

module.exports = {
  getSourcesLegalReport,
  getLatestDbPriceTimestamp,
};
