require('dotenv').config();
const axios = require('axios');
const { S3Client, PutObjectCommand, HeadObjectCommand } = require('@aws-sdk/client-s3');
const Game = require('../models/Game');
const Product = require('../models/Product');
const GamePrincipal = require('../models/GamePrincipal');

// ==========================================
// CONFIGURACIÓN Y PROTECCIONES DE NEGOCIO
// ==========================================
const MARKUP_MULTIPLIER = 1.21; // 21% de margen sobre el costo en USD
const MIN_VALID_COST_USD = 0.05; // Nunca activar productos con costo <= $0.05 (evita ventas a $0)
const API_BASE_URL = 'https://shop2topup.com/api/endpoints/v1';
const BASE_IMAGE_URL = 'https://shop2topup.com/storage/images/';

// Si quieres sincronizar SOLO tus juegos activos, coloca aquí sus IDs de Categoría Principal (big_category_id).
// Déjalo vacío [] si prefieres sincronizar todo el catálogo (respetando el filtro de regiones bloqueadas).
// Ejemplo: [241, 243, 260, 307, 1042]
const ALLOWED_BIG_CATEGORY_IDS = [];

// Palabras clave de categorías/regiones que NO debes vender en LATAM (ej. MENA)
const BLOCKED_CATEGORY_REGEX = /\b(mena|china|cn|russia|ru|cis|turkey|tr|turquia|vietnam|vn|indonesia|id|malaysia|my|philippines|ph|thailand|th|taiwan|tw|korea|kr|japan|jp)\b/i;

// Evita que dos ejecuciones del CRON se solapen y corrompan datos
let isSyncing = false;

// Configurar cliente de Cloudflare R2 solo si existen credenciales válidas
const R2_BUCKET = (process.env.R2_BUCKET_NAME || '').trim();
const isR2Configured = Boolean(
  R2_BUCKET &&
  !R2_BUCKET.includes(' ') &&
  process.env.R2_ACCESS_KEY_ID &&
  process.env.R2_SECRET_ACCESS_KEY &&
  (process.env.R2_ENDPOINT || process.env.R2_ACCOUNT_ID)
);

const s3Client = isR2Configured
  ? new S3Client({
      region: 'auto',
      endpoint: process.env.R2_ENDPOINT || `https://${process.env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
      credentials: {
        accessKeyId: process.env.R2_ACCESS_KEY_ID,
        secretAccessKey: process.env.R2_SECRET_ACCESS_KEY,
      },
    })
  : null;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Calcula precio de venta redondeando SIEMPRE hacia arriba al centavo
 * para nunca perder margen en paquetes pequeños.
 */
function calculateSellingPriceUSD(rawCost) {
  const costUSD = Number(rawCost);
  if (!Number.isFinite(costUSD) || costUSD < MIN_VALID_COST_USD) {
    return null; // Costo inválido o en 0: rechazar producto
  }

  const sellPriceUSD = Math.ceil(costUSD * MARKUP_MULTIPLIER * 100) / 100;

  if (!Number.isFinite(sellPriceUSD) || sellPriceUSD <= costUSD) {
    return null;
  }

  return {
    cost_price_usd: Number(costUSD.toFixed(6)),
    sell_price_usd: sellPriceUSD,
  };
}

function slugify(text) {
  return (text || 'general')
    .toString()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '') || 'general';
}

/**
 * Extrae regiones válidas de un texto (filtra monedas y palabras no geográficas)
 */
function extractRegionFromText(text) {
  if (!text) return [];

  const validRegions = [
    'Global', 'USA', 'US', 'Latam', 'Europe', 'EU', 'Asia', 'Brazil', 'Brasil',
    'Mexico', 'México', 'Australia', 'Turkey', 'Turquía', 'Argentina', 'Chile',
    'Colombia', 'Peru', 'Perú', 'Southeast Asia', 'MENA', 'CIS',
  ];

  const found = validRegions.filter((reg) => new RegExp(`\\b${reg}\\b`, 'i').test(text));
  if (found.length > 0) return [...new Set(found)];

  const parenthesisMatch = text.match(/\(([^)]+)\)/);
  if (parenthesisMatch) {
    const cleaned = parenthesisMatch[1].trim();
    const invalidWords = ['cash', 'points', 'diamonds', 'uc', 'topup', 'vp', 'rp', 'gcoins', 'gold', 'bonus'];
    const isInvalid = invalidWords.some((w) => cleaned.toLowerCase().includes(w));

    if (cleaned.length > 2 && !isInvalid) {
      return [cleaned];
    }
  }

  return [];
}

/**
 * Verifica si un archivo ya existe en R2 para no re-subirlo en cada CRON
 */
async function existsInR2(r2Key) {
  if (!s3Client) return false;
  try {
    await s3Client.send(new HeadObjectCommand({ Bucket: R2_BUCKET, Key: r2Key }));
    return true;
  } catch (err) {
    return false;
  }
}

/**
 * Descarga la imagen de Shop2TopUp y la sube a R2 solo si no existe aún
 */
async function downloadAndUploadImageToR2(folderPath, imageSource) {
  if (!imageSource || !s3Client) return null;

  try {
    const isFullUrl = /^https?:\/\//i.test(imageSource);
    const fetchUrl = isFullUrl ? imageSource : `${BASE_IMAGE_URL}${imageSource.replace(/^\/+/, '')}`;

    // Extrae solo el nombre limpio del archivo
    const cleanFilename = decodeURIComponent(fetchUrl.split('?')[0].split('/').pop() || '');
    if (!cleanFilename) return null;

    const r2Key = `${folderPath}/${cleanFilename}`;

    // Si ya existe en R2, evitamos descargar y resubir
    if (await existsInR2(r2Key)) {
      return r2Key;
    }

    const imageResponse = await axios.get(fetchUrl, {
      responseType: 'arraybuffer',
      timeout: 15000,
    });

    const contentType = imageResponse.headers['content-type'] || 'image/webp';

    await s3Client.send(
      new PutObjectCommand({
        Bucket: R2_BUCKET,
        Key: r2Key,
        Body: Buffer.from(imageResponse.data),
        ContentType: contentType,
      })
    );

    return r2Key;
  } catch (error) {
    console.warn(`⚠️ No se pudo procesar la imagen (${imageSource}): ${error.message}`);
    return null;
  }
}

/**
 * Crea cliente Axios validando que exista la API Key
 */
function createApiClient() {
  const apiKey = (process.env.SHOP2TOPUP_API_KEY || '').trim();
  if (!apiKey) {
    throw new Error('SHOP2TOPUP_API_KEY no está definida en el archivo .env');
  }

  return axios.create({
    baseURL: API_BASE_URL,
    timeout: 25000,
    headers: {
      Authorization: `Bearer ${apiKey}`,
      Accept: 'application/json',
    },
  });
}

/**
 * Consulta los requisitos oficiales de la API para una categoría específica.
 * Devuelve { regions, fatalAuthError } para frenar el bucle si la API Key falla.
 */
async function fetchCategoryRegionsFromAPI(apiClient, categoryId) {
  try {
    const response = await apiClient.get(`/catalog/category/${categoryId}/requirements`);
    const requirements = response.data?.requirements || [];

    const regionField = requirements.find((req) =>
      /(server|region|zone|country)/i.test(req.field_name || '')
    );

    if (regionField && Array.isArray(regionField.select_options)) {
      return { regions: regionField.select_options, fatalError: false };
    }

    return { regions: [], fatalError: false };
  } catch (error) {
    const code = error.response?.data?.code;
    const status = error.response?.status;

    if (code === 'INVALID_API_KEY' || status === 401 || status === 403) {
      console.error(`🛑 Error de autenticación en requisitos (cat ${categoryId}):`, error.response?.data || error.message);
      return { regions: [], fatalError: true };
    }

    if (status === 429) {
      console.warn(`⏳ Rate limit alcanzado consultando categoría ${categoryId}. Pausando 3s...`);
      await sleep(3000);
    }

    return { regions: [], fatalError: false };
  }
}

const syncCatalogWithShop2TopUp = async () => {
  if (isSyncing) {
    console.log('⏭️ [CRON] Ya hay una sincronización en curso. Se omite esta ejecución.');
    return;
  }

  isSyncing = true;

  try {
    const apiClient = createApiClient();

    if (!isR2Configured) {
      console.warn('⚠️ [CRON] R2 no configurado correctamente (revisa R2_BUCKET_NAME sin espacios y credenciales). Se omitirá la subida de imágenes.');
    }

    console.log('🔄 [CRON] Fase 1: Descargando catálogo de Shop2TopUp...');

    const [subcategoriesRes, categoriesRes, bigCategoriesRes] = await Promise.all([
      apiClient.get('/catalog/subcategories'),
      apiClient.get('/catalog/categories?for_ui=true'),
      apiClient.get('/catalog/big-categories?for_ui=true'),
    ]);

    const apiProducts = subcategoriesRes.data?.subcategories || subcategoriesRes.data?.data || [];
    const apiCategories = categoriesRes.data?.categories || categoriesRes.data?.data || [];
    const apiBigCategories = bigCategoriesRes.data?.big_categories || bigCategoriesRes.data?.data || [];

    if (!Array.isArray(apiProducts) || apiProducts.length === 0) {
      console.warn('⚠️ [CRON] La API no devolvió productos. Abortando para no alterar el catálogo actual.');
      return;
    }

    let bigCatProcessedCount = 0;
    let gamesProcessedCount = 0;
    let productsProcessedCount = 0;
    let skippedBlockedCount = 0;
    let skippedInvalidPriceCount = 0;

    // Mapas de referencia rápida
    const bigCatMap = new Map(); // bigCatId -> { _id, name, slug }
    const gameMap = new Map();   // catId -> { _id, name, folderSlug }
    const blockedCategoryIds = new Set();
    const syncedProductExternalIds = new Set();
    const syncedGameDocs = [];

    const hasWhitelist = ALLOWED_BIG_CATEGORY_IDS.length > 0;

    // 0. Guardar Categorías Principales (GamePrincipal)
    for (const bigCat of apiBigCategories) {
      const bigCatId = Number(bigCat.id || bigCat.external_id);
      const bigCatName = (bigCat.name || 'General').trim();

      if (!bigCatId || Number.isNaN(bigCatId)) continue;
      if (hasWhitelist && !ALLOWED_BIG_CATEGORY_IDS.includes(bigCatId)) continue;

      const bigCatDoc = await GamePrincipal.findOneAndUpdate(
        { external_id: bigCatId },
        {
          $set: {
            name: bigCatName,
            description: bigCat.description || '',
            image_url: bigCat.image_url || bigCat.imageUrl || '',
          },
          $setOnInsert: { external_id: bigCatId },
        },
        { upsert: true, new: true, setDefaultsOnInsert: true }
      );

      if (bigCatDoc) {
        bigCatMap.set(bigCatId, {
          _id: bigCatDoc._id,
          name: bigCatName,
          slug: slugify(bigCatName),
        });
        bigCatProcessedCount++;
      }
    }

    // 1. Guardar Juegos (Categorías) filtrando regiones bloqueadas (como MENA)
    for (const cat of apiCategories) {
      const catId = Number(cat.id);
      const catName = (cat.name || 'General').trim();
      const catImage = cat.image_url || cat.imageUrl || '';
      const catDesc = cat.description || '';
      const bigCatId = Number(cat.big_category_id);

      if (!catId || Number.isNaN(catId)) continue;

      // Si hay whitelist y esta categoría no pertenece a un juego permitido, saltar
      if (hasWhitelist && !bigCatMap.has(bigCatId)) {
        blockedCategoryIds.add(catId);
        continue;
      }

      // Bloquear categorías de regiones incompatibles (ej. Direct Topup Mena)
      if (BLOCKED_CATEGORY_REGEX.test(catName)) {
        blockedCategoryIds.add(catId);
        skippedBlockedCount++;
        continue;
      }

      const principalInfo = bigCatMap.get(bigCatId) || null;
      // Ruta única por juego + categoría + ID (evita que "Direct Topup" sobrescriba otros juegos en R2)
      const folderSlug = principalInfo
        ? `${principalInfo.slug}/${slugify(catName)}_${catId}`
        : `${slugify(catName)}_${catId}`;

      let finalImageUrl = catImage;
      if (catImage && isR2Configured) {
        const uploadedKey = await downloadAndUploadImageToR2(`juegos/${folderSlug}/logo`, catImage);
        if (uploadedKey) finalImageUrl = uploadedKey;
      }

      const gameDoc = await Game.findOneAndUpdate(
        { external_id: catId },
        {
          $set: {
            name: catName,
            description: catDesc,
            image_url: finalImageUrl,
            game_principal: principalInfo ? principalInfo._id : null,
          },
          $setOnInsert: { external_id: catId },
        },
        { upsert: true, new: true, setDefaultsOnInsert: true }
      );

      if (gameDoc) {
        gameMap.set(catId, {
          _id: gameDoc._id,
          name: catName,
          folderSlug,
        });
        syncedGameDocs.push(gameDoc);
        gamesProcessedCount++;
      }
    }

    // 2. Guardar Productos (Subcategorías) con validación estricta de precio y disponibilidad
    for (const item of apiProducts) {
      const apiProductId = item.item_id ?? item.id;
      if (!apiProductId) continue;

      const categoryId = Number(item.category_id);
      const categoryName = (item.category_name || 'General').trim();
      const itemName = (item.name || '').trim();

      if (!categoryId || Number.isNaN(categoryId)) continue;

      // Ignorar productos de categorías bloqueadas (MENA, etc.) o fuera de whitelist
      if (blockedCategoryIds.has(categoryId) || BLOCKED_CATEGORY_REGEX.test(categoryName) || BLOCKED_CATEGORY_REGEX.test(itemName)) {
        continue;
      }

      if (hasWhitelist && !gameMap.has(categoryId)) {
        continue;
      }

      // Validar que el costo sea válido para evitar ventas a $0 o con pérdida
      const pricing = calculateSellingPriceUSD(item.price);
      if (!pricing) {
        skippedInvalidPriceCount++;
        console.warn(`⚠️ Producto omitido por precio inválido (${item.price}): [${apiProductId}] ${itemName}`);
        continue;
      }

      // Verificar si la API indica explícitamente que el producto está sin stock o deshabilitado
      const isActiveInProvider =
        item.in_stock !== false &&
        item.is_active !== false &&
        item.enabled !== false &&
        item.status !== 'inactive' &&
        item.status !== 'out_of_stock';

      let gameInfo = gameMap.get(categoryId);

      if (!gameInfo) {
        const fallbackSlug = `${slugify(categoryName)}_${categoryId}`;
        const fallbackGame = await Game.findOneAndUpdate(
          { external_id: categoryId },
          {
            $set: {
              name: categoryName,
            },
            $setOnInsert: {
              external_id: categoryId,
              description: '',
              image_url: '',
            },
          },
          { upsert: true, new: true, setDefaultsOnInsert: true }
        );
        gameInfo = { _id: fallbackGame._id, name: categoryName, folderSlug: fallbackSlug };
        gameMap.set(categoryId, gameInfo);
        syncedGameDocs.push(fallbackGame);
      }

      const rawProductImage = item.image_url || item.imageUrl || '';
      let finalProductImage = rawProductImage;
      if (rawProductImage && isR2Configured) {
        const uploadedKey = await downloadAndUploadImageToR2(`juegos/${gameInfo.folderSlug}/productos`, rawProductImage);
        if (uploadedKey) finalProductImage = uploadedKey;
      }

      await Product.findOneAndUpdate(
        { external_id: apiProductId },
        {
          $set: {
            name: itemName,
            cost_price_usd: pricing.cost_price_usd,
            sell_price_usd: pricing.sell_price_usd,
            game: gameInfo._id,
            category_id: categoryId,
            product_type: item.product_type || 'topup',
            image_url: finalProductImage,
            is_available: isActiveInProvider,
            lastSyncedAt: new Date(),
          },
          $setOnInsert: { external_id: apiProductId },
        },
        { upsert: true, new: true, setDefaultsOnInsert: true }
      );

      if (isActiveInProvider) {
        syncedProductExternalIds.add(apiProductId);
      }
      productsProcessedCount++;
    }

    // 3. CRÍTICO: Desactivar en MongoDB cualquier producto que el proveedor quitó, bloqueó (MENA) o dejó sin precio válido
    if (syncedProductExternalIds.size > 0) {
      const deactivated = await Product.updateMany(
        {
          external_id: { $nin: Array.from(syncedProductExternalIds) },
          is_available: true,
        },
        { $set: { is_available: false } }
      );

      if (deactivated.modifiedCount > 0) {
        console.log(`🛡️ [CRON] Se desactivaron ${deactivated.modifiedCount} productos obsoletos, sin stock o de regiones bloqueadas.`);
      }
    }

    console.log(
      `✅ [CRON] Fase 1 lista: ${bigCatProcessedCount} principales | ${gamesProcessedCount} juegos | ${productsProcessedCount} productos | ${skippedBlockedCount} categorías bloqueadas | ${skippedInvalidPriceCount} precios inválidos.`
    );

    // ==========================================
    // FASE 2: CONSULTAR Y ACTUALIZAR REGIONES (solo juegos sincronizados)
    // ==========================================
    console.log(`🔄 [CRON] Fase 2: Consultando regiones para ${syncedGameDocs.length} juegos...`);

    for (const game of syncedGameDocs) {
      const { regions: apiRegions, fatalError } = await fetchCategoryRegionsFromAPI(apiClient, game.external_id);

      if (fatalError) {
        console.error('🛑 [CRON] Fase 2 detenida por error de API Key.');
        break;
      }

      let regions = apiRegions.length > 0 ? apiRegions : extractRegionFromText(game.name);

      await Game.updateOne({ _id: game._id }, { $set: { regions } });

      if (regions.length > 0) {
        // Actualización masiva en 1 sola consulta en vez de producto por producto
        await Product.updateMany({ game: game._id }, { $set: { regions } });
      } else {
        const associatedProducts = await Product.find({ game: game._id }, { _id: 1, name: 1 }).lean();
        for (const prod of associatedProducts) {
          const prodRegions = extractRegionFromText(prod.name);
          if (prodRegions.length > 0) {
            await Product.updateOne({ _id: prod._id }, { $set: { regions: prodRegions } });
          }
        }
      }

      // Pausa corta para evitar bloqueos por rate-limit de Shop2TopUp
      await sleep(200);
    }

    console.log('🏁 [CRON] Sincronización total finalizada con éxito.');
  } catch (error) {
    console.error('❌ [CRON] Error crítico en la sincronización:', error.response?.data || error.message);
  } finally {
    isSyncing = false;
  }
};

module.exports = { syncCatalogWithShop2TopUp };