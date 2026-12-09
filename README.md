# Precios Rosario · Comparador de Precios en Vivo

Aplicación web full-stack para comparar precios en vivo entre supermercados rosarinos, cadenas nacionales con sucursales en Rosario y distribuidoras mayoristas locales (Santa Fe, Argentina).

## Características principales

- **Comparación en vivo en paralelo (`Promise.allSettled`)** entre **17 comercios de Rosario y Gran Rosario** con **caché en SQLite de 4 horas**:
  - **Súper Rosarinos (`rosarioHtmlAdapter.js`)**: Consulta HTML directa con `axios` + `cheerio` en **La Gallega** (`lagallega.com.ar`) y **La Reina** (`lareinaonline.com.ar`), además de **Supermercados DAR** (`darentucasa.com.ar`) y **Supermercados Arcoiris** (`arcoirisencasa.com.ar`) con detección de redirección a `Login.asp`, logs detallados y respaldo transparente (o carga propia vía planilla).
  - **Cadenas Nacionales en Rosario (`vtexAdapter.js`)**: Consulta la API pública VTEX (`/api/catalog_system/pub/products/search?ft={query}`) en **Carrefour Rosario**, **Jumbo Rosario**, **Vea Rosario**, **ChangoMâs Rosario** y **Supermercados Día Rosario** (timeout 5s, headers de navegador, soporte `HTTP 206`, promociones, stock, imagen, URL y EAN), más **Hiper Libertad Rosario** con fallback transparente.
  - **Mayoristas de Rosario en vivo**:
    - **Imán Mayorista** (`mayoristaiman.com.ar`, Av. Perón 6623) en vivo vía HTML en `rosarioHtmlAdapter.js` (con precio final y `Sin IVA`).
    - **Tyna Mayorista** (`tyna.com.ar`, Av. Perón 6970) en vivo vía JSON API pública en `tynaAdapter.js` (con EAN, stock y bultos).
  - **Mayoristas y Distribuidoras por planilla (`distributorExcelAdapter.js`)**: Carga de listas `.xlsx`, `.xls` o `.csv` mediante `POST /api/distributors/upload` para **DR Distribuciones**, **Micro GO (Micropack)**, **Beco Distribuciones**, **Makro Rosario**, **Parodi Mayorista** o cualquier comercio local (incluso DAR/Arcoiris). Incluye `lista_distribuidora_rosario_demo.csv` precargada en DR Distribuciones.
- **Normalización inteligente (`normalizer.js`)**: Detecta automáticamente pesos, volúmenes y packs (`500g`, `1kg`, `2.25L`, `900ml`, `Pack x6`, `Bulto x12`) para calcular el precio comparable por unidad y el **precio por kg o litro**.
- **Cruce de productos (`matcher.js`)**: Agrupa primero por código de barras **EAN exacto** y, cuando un comercio o planilla no expone EAN, cruza por similitud de nombre + marca + gramaje con **Fuse.js**.
- **Changuito Comparador + Apartado «Armar Compra y Descuentos» + Promos Bancarias Actualizadas**:
  - Buscador integrado, ítems manuales, **descuentos de góndola automáticos** (`2da al 50%`, `3x2`, `2x1`, `6x5`, `Llevando N`), **promos bancarias de Rosario en SQLite** (`GET/POST/PATCH/DELETE /api/promos`) con **control de tope mensual acumulado por tarjeta** y **Planificador de Mejor Día para Comprar (`Lun` a `Dom`)**.
  - **Mis Listas Guardadas** (`GET/POST/DELETE /api/lists` y `POST /api/lists/:id/requote`) para guardar compras habituales y re-cotizarlas en vivo midiendo variación.
- **Escáner de código de barras EAN** desde la cámara del celular (`html5-qrcode` con carga diferida) + búsqueda directa por EAN en VTEX (`alternateIds_Ean`) y SQLite.
- **Canasta Básica Rosarina (Job diario automático)** (`GET /api/basket/rosario`, `POST /api/basket/run`): releva automáticamente 12 productos básicos de Rosario para construir historial e índice de variación propio.
- **Sector Carnicería en Vivo (`GET /api/butchery`, `POST /api/butchery/import`)**: importa directamente los departamentos de Carnicería (Vacuno · Parrilla, Milanesas y Cocina, Carne Picada, Pollo y Aves, Cerdo, Chorizos y Achuras) de **La Gallega, La Reina, Carrefour, Jumbo, Vea, ChangoMâs y Día**, normalizando cortes pesables (`measurementUnit: "kg"`, `"x kg"`, `"x kilo"`) a precio comparable por kilo (`$/kg`) con suma directa al changuito/calculadora.
- **Versión HTML5 Autocontenida (`precios-rosario.html`)**: Un único archivo `.html` responsive (barra inferior en celular, rail lateral en tablet, barra superior en PC) con snapshot real embebido (almacén, 637 precios de carnicería, canasta básica y 14 promos bancarias) que funciona **100% offline** con doble clic (`file:///`) o **en vivo** conectado al backend (`GET /app.html` y `GET /app.html?download=1`). Regenerable con `npm run build:html`.
- **Historial y Brecha de Precios en SQLite**, **detección de precios atípicos (outliers)**, **caché Stale-While-Revalidate (SWR) con rate limiter por dominio** y **PWA instalable** (`manifest.webmanifest` + Service Worker `sw.js`).
- **Arquitectura hardened lista para producción**:
  - **Circuit Breaker por comercio + HTTP Keep-Alive** (`circuitBreaker.js`, `httpClient.js`) + panel de telemetría p50/p95 y alertas de selectores rotos (`GET /api/metrics`, `POST /api/metrics/reset-circuits`).
  - **Streaming progresivo por SSE (`GET /api/search/stream`)**: muestra resultados a medida que cada tienda responde sin esperar a las más lentas.
  - **Migraciones SQLite versionadas (`migrations.js`) + Autocompletado FTS5 (`GET /api/autocomplete`)** con expansión de sinónimos argentinos (`birra`, `asucar`, `gaseosa`, `lavandina`).
  - **Motor financiero avanzado (`promoRules.js`)**: topes semanales/mensuales/compartidos (`cap_period`, `cap_group_id`), alerta de compra mínima (`min_purchase`), **tip de pago dividido en caja**, **umbral mínimo por parada extra (`minStopSavings`)** y **links compartibles de listas (`/?lista=<id>`)**.
  - **Seguridad y compresión HTTP** (`middleware/security.js`: headers de seguridad estilo Helmet, gzip sin buffering para SSE, rate-limit en rutas costosas, sanitización contra CSV formula injection) + `ErrorBoundary` en React.
  - **Suite de tests automatizados offline (`node:test`)** con fixtures reales congelados + **backup online de SQLite (`backupDb.js`)** + **Docker multi-stage (`Dockerfile` + `docker-compose.yml`)**.

---

## Estructura del proyecto

```text
precios-rosario/
├── lista_distribuidora_rosario_demo.csv
├── package.json
├── README.md
├── backend/
│   ├── package.json
│   ├── server.js
│   ├── db/
│   │   └── database.js
│   ├── adapters/
│   │   ├── vtexAdapter.js
│   │   ├── rosarioHtmlAdapter.js
│   │   └── distributorExcelAdapter.js
│   ├── services/
│   │   ├── normalizer.js
│   │   ├── matcher.js
│   │   └── cacheService.js
│   ├── data/
│   │   └── fallbackCatalog.js
│   └── scripts/
│       └── testAdapters.js
└── frontend/
    ├── index.html
    ├── package.json
    ├── vite.config.js
    ├── tailwind.config.js
    └── src/
        ├── App.jsx
        ├── api/client.js
        ├── utils/formatters.js
        └── components/
            ├── Header.jsx
            ├── SearchHero.jsx
            ├── FilterBar.jsx
            ├── AdapterStatusBar.jsx
            ├── ProductComparisonCard.jsx
            ├── CartDrawer.jsx
            └── UploadDistributorModal.jsx
```

---

## Cómo correrlo en local

### Requisitos previos
- **Node.js** 18+ (probado en Node.js v24) y **npm**.

### 1. Instalar dependencias

Desde la raíz del proyecto (`precios-rosario`):

```bash
cd backend
npm install
cd ../frontend
npm install
```

*(En Windows PowerShell con ExecutionPolicy restringida, usar `npm.cmd install` en lugar de `npm install`.)*

### 2. Probar los adaptadores en vivo (opcional)

Podés ejecutar el script de diagnóstico para verificar respuestas en vivo, tiempos, EAN y cruces con Fuse.js desde la terminal:

```bash
cd backend
node scripts/testAdapters.js playadito
node scripts/testAdapters.js "coca cola"
node scripts/testAdapters.js amanda
```

### 3. Iniciar Backend y Frontend

Abrí **dos terminales**:

**Terminal 1 — Backend (puerto `3001`):**
```bash
cd backend
npm run dev
```
> Al iniciar por primera vez, se crea automáticamente `backend/db/precios_rosario.sqlite`, se precargan los 8 comercios de Rosario y se importa `lista_distribuidora_rosario_demo.csv` en **DR Distribuciones**.

**Terminal 2 — Frontend (puerto `5173`):**
```bash
cd frontend
npm run dev
```

Abrí **http://localhost:5173** en tu navegador (Vite reenvía automáticamente las llamadas `/api/*` a `http://localhost:3001`).

---

## Endpoints principales del Backend

| Método | Ruta | Descripción |
| :--- | :--- | :--- |
| `GET` | `/api/health` | Estado del servidor, comercios y migraciones aplicadas |
| `GET` | `/api/metrics` | Telemetría p50/p95 por adaptador, hit-rate de caché SWR, circuitos y alertas de selectores |
| `POST` | `/api/metrics/reset-circuits` | Resetea todos los Circuit Breakers a `CLOSED` |
| `GET` | `/api/autocomplete?q=birra` | Sugerencias instantáneas SQLite FTS5 con sinónimos argentinos |
| `GET` | `/api/stores` | Listado de comercios de Rosario + estadísticas de listas mayoristas |
| `GET` | `/api/search?q=yerba` | Búsqueda paralela en vivo + cruce EAN/Fuse.js + caché SWR (`&refresh=true` fuerza consulta en vivo) |
| `GET` | `/api/search/stream?q=yerba` | Búsqueda progresiva en vivo por Server-Sent Events (SSE) |
| `GET` | `/api/butchery` | Catálogo importado de Carnicería de Rosario agrupado por corte y `$/kg` |
| `POST` | `/api/butchery/import` | Importa en vivo el sector Carnicería de los 7 supermercados de Rosario con venta online de carnes |
| `POST` | `/api/cart/requote` | Re-cotiza en vivo todos los ítems del changuito (almacén + carnicería) devolviendo variación de precios |
| `GET` | `/api/sepa/status` | Consulta datasets diarios oficiales de SEPA / Precios Claros (`datos.produccion.gob.ar`) y estado de sincronización Rosario |
| `POST` | `/api/sepa/sync` | Inicia descarga/sincronización oficial SEPA en segundo plano filtrada exclusivamente a sucursales de Rosario (`AR-S`) |
| `POST` | `/api/sepa/upload` | Importa un archivo oficial SEPA (`.zip` diario/cadena hasta 450 MB o `productos.csv`) filtrado a Rosario |
| `GET` | `/api/sources/legal` | Inventario auditable de las 17 URLs fuente, políticas de acceso y marco legal aplicable en Argentina |
| `GET` | `/app.html` | Sirve la app HTML5 responsive autocontenida con auto-regeneración ante nuevos precios (`?download=1`, `?rebuild=1`) |
| `GET` | `/api/lists/:id` | Obtiene una lista guardada compartible por link (`/?lista=<id>`) |
| `POST` | `/api/distributors/upload` | Sube `.xlsx`, `.xls` o `.csv` (`multipart/form-data`, campo `file`, `storeName`, `storeType`) |
| `POST` | `/api/distributors/load-demo` | Carga `lista_distribuidora_rosario_demo.csv` en la distribuidora seleccionada |
| `GET` | `/api/distributors/demo-csv` | Descarga el CSV de ejemplo para editar y volver a subir |
| `DELETE` | `/api/cache` | Limpia manualmente el caché de búsquedas de 4 horas |

---

## Tests automatizados, Backup y Despliegue con Docker

### Correr tests offline (`node:test` + fixtures congelados)
```bash
cd backend
npm test
```

### Regenerar la versión HTML5 autocontenida (`precios-rosario.html`)
```bash
npm run build:html
```
*(Embeberá los últimos precios de SQLite, Carnicería, Canasta Básica y promos bancarias en un único archivo portable `precios-rosario.html` listo para abrir en móvil, tablet o PC sin instalar nada.)*

### Respaldo en caliente de SQLite
```bash
cd backend
npm run backup:db
```
*(Crea un snapshot consistente con `better-sqlite3` `.backup()` en `backend/db/backups/` y rota automáticamente manteniendo los últimos 14.)*

### Correr todo en un solo contenedor Docker (producción unificada)
```bash
docker compose up -d --build
```
Abrí **http://localhost:3001** (Express sirve tanto `/api/*` como `frontend/dist` compilado con fallback SPA para `/lista/:id`).

---

## Formato de planilla para Distribuidoras (.xlsx / .csv)

Columnas reconocidas automáticamente (sin distinguir mayúsculas ni acentos):

| Columna | Requerida | Ejemplo |
| :--- | :---: | :--- |
| `Nombre` | Sí | `Gaseosa Coca Cola Sabor Original 2.25L (Pack x6)` |
| `Precio` | Sí | `31800` *(si `Cantidad/Bulto > 1`, se calcula el unitario automáticamente)* |
| `Cantidad/Bulto` | No (default `1`) | `6` |
| `EAN` | No | `7790895000997` *(si falta, se cruza automáticamente con Fuse.js)* |
