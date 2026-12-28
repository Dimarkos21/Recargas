import cron from "node-cron";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import sharp from "sharp";
import puppeteer from "puppeteer";
import { GoogleGenAI } from "@google/genai";
import {
  S3Client,
  PutObjectCommand,
  GetObjectCommand,
  DeleteObjectCommand,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";

if (fs.existsSync(".env")) {
  try {
    process.loadEnvFile(".env");
  } catch (err) {
    console.warn("[ENV] No se pudo cargar .env automáticamente:", err.message);
  }
}

// ======================================================
// 1. CONFIGURACIÓN PRINCIPAL
// ======================================================
const r2AccountId = (
  process.env.R2_ACCOUNT_ID ||
  process.env.CF_ACCOUNT_ID ||
  process.env.CLOUDFLARE_ACCOUNT_ID ||
  ""
).trim();

const igTokenRaw = (process.env.IG_ACCESS_TOKEN || "").trim();
const defaultIgHost = igTokenRaw.startsWith("EAA")
  ? "https://graph.facebook.com"
  : "https://graph.instagram.com";

const CONFIG = {
  // Instagram / Meta API
  igApiHost: (process.env.IG_API_HOST || defaultIgHost).trim().replace(/\/$/, ""),
  apiVersion: (process.env.META_API_VERSION || process.env.GRAPH_API_VERSION || "v27.0").trim(),
  igUserId: (process.env.IG_USER_ID || "").trim(),
  igAccessToken: igTokenRaw,

  // Cloudflare R2 (bucket privado con enlaces prefirmados de 15 min)
  r2AccountId,
  r2Endpoint: (
    process.env.R2_ENDPOINT ||
    (r2AccountId ? `https://${r2AccountId}.r2.cloudflarestorage.com` : "")
  ).trim().replace(/\/$/, ""),
  r2AccessKeyId: (process.env.R2_ACCESS_KEY_ID || "").trim(),
  r2SecretAccessKey: (process.env.R2_SECRET_ACCESS_KEY || "").trim(),
  r2Bucket: (process.env.R2_BUCKET_NAME || process.env.R2_BUCKET || "").trim(),
  r2Prefix: (process.env.R2_PREFIX || "instagram-bot").trim().replace(/^\/|\/$/g, ""),
  r2DeleteAfterPublish: (process.env.R2_DELETE_AFTER_PUBLISH || "true").trim().toLowerCase() !== "false",

  // Gemini (Texto gratis)
  geminiApiKey: (process.env.GEMINI_API_KEY || process.env.GeminiToken || "").trim(),
  textModel: (process.env.GEMINI_TEXT_MODEL || "gemini-3.5-flash-lite").trim(),
  imageModel: (process.env.GEMINI_IMAGE_MODEL || "gemini-3.1-flash-image").trim(),

  // Cloudflare Workers AI (Opcional gratis: 10,000 Neurons/día con FLUX.1 Schnell)
  cfAccountId: r2AccountId,
  cfApiToken: (process.env.CF_API_TOKEN || process.env.CLOUDFLARE_API_TOKEN || "").trim(),
  cfImageModel: (process.env.CF_IMAGE_MODEL || "@cf/black-forest-labs/flux-1-schnell").trim(),
  cfImageSteps: Math.min(8, Math.max(4, Number(process.env.CF_IMAGE_STEPS || 6))),

  // Motor de imagen: "auto" | "oficial" | "cloudflare" | "fondos" | "gemini"
  // "auto": usa CF AI si hay token, si no ./fondos/<juego>/, y si no descarga hasta 6 artes oficiales HD reales por juego
  imageProvider: (process.env.IMAGE_PROVIDER || "auto").trim().toLowerCase(),

  // Publicaciones diarias (por defecto 5 al día)
  postsPerDay: Math.min(20, Math.max(1, Number(process.env.POSTS_PER_DAY || 5))),
  startHour: Number(process.env.START_HOUR || 8),
  endHour: Number(process.env.END_HOUR || 22),
  timezone: (process.env.TIMEZONE || "America/Caracas").trim(),

  // Marca y web
  webUrl: (process.env.WEB_URL || "https://www.scorpiongaming.com.ve").trim(),
  brandName: (process.env.BRAND_NAME || "Scorpion Gaming").trim(),
};

// ======================================================
// 2. LOS 10 JUEGOS: ARTES OFICIALES + ÍTEMS + OFERTAS
// ======================================================
const PROMO_PROMPTS = [
  {
    id: "blood-strike",
    juego: "Blood Strike",
    marcaJuego: "BLOOD STRIKE",
    monedaCorta: "ORO GOLD",
    moneda: "Oro (Gold)",
    itemTipo: "gold-bars",
    itunesQuery: "Blood Strike NetEase",
    itunesMatch: "blood strike",
    acento: "#00ff88",
    acento2: "#facc15",
    paquetes: ["+100 ORO", "+500 ORO", "+1,000 ORO", "PASE STRIKE"],
    ofertas: [
      {
        h1: "RECARGA",
        h2: "DE ORO",
        sub: "ARMAS EVOLUTIVAS • PASE STRIKE",
        frase: "RECARGA TU ORO DIRECTO A TU ID EN SEGUNDOS",
        c1k: "ENTREGA", c1v: "EN SEGUNDOS",
        c2k: "MÉTODO", c2v: "SOLO TU ID",
        c3k: "TIENDA", c3v: "ONLINE 24/7",
      },
      {
        h1: "ORO GOLD",
        h2: "AL INSTANTE",
        sub: "TIENDA OFICIAL DE RECARGAS EN VENEZUELA",
        frase: "EQUIPA TUS SKINS SIN ESPERAR NI DAR CLAVES",
        c1k: "SISTEMA", c1v: "AUTOMÁTICO",
        c2k: "PAGOS", c2v: "BS Y BINANCE",
        c3k: "SOPORTE", c3v: "GARANTIZADO",
      },
      {
        h1: "DOMINA",
        h2: "LA ARENA",
        sub: "PACKS DE ORO Y PASES DISPONIBLES HOY",
        frase: "COMPRA EN NUESTRA WEB AL MEJOR PRECIO",
        c1k: "VELOCIDAD", c1v: "INMEDIATA",
        c2k: "CUENTA", c2v: "100% SEGURA",
        c3k: "HORARIO", c3v: "ACTIVOS 24/7",
      },
    ],
    escenas: [
      "Cinematic AAA sci-fi FPS video game action screenshot, futuristic armored cyber-warrior with glowing visor holding neon rifle in an intense dark battle arena with sparks and gold light flares, 8k game key art, strictly no text, no watermark",
      "Epic AAA shooter weapon showcase, crimson-and-gold evolutionary assault rifle in a dark high-tech armory surrounded by glowing golden embers and smoke, 8k game art, strictly no text, no watermark",
      "High-adrenaline sci-fi combat operator sprinting through neon smoke and sparks in a dark cyberpunk battlefield, 8k esports key art, strictly no text, no watermark",
      "Futuristic tactical helmet and glowing gold supply crate on a dark rainy rooftop with dramatic neon rim light, 8k render, strictly no text, no watermark",
    ],
    enfoqueCaption:
      "Domina cada partida en Blood Strike. Recarga Oro (Gold) al instante para tus armas evolutivas y pases de batalla directo a tu ID.",
    hashtags:
      "#BloodStrike #BloodStrikeLATAM #BloodStrikeVenezuela #RecargasBloodStrike #FPSMobile #ScorpionGaming",
  },
  {
    id: "free-fire",
    juego: "Free Fire",
    marcaJuego: "FREE FIRE",
    monedaCorta: "DIAMANTES",
    moneda: "Diamantes LATAM",
    itemTipo: "diamonds-blue",
    itunesQuery: "Free Fire Garena",
    itunesMatch: "free fire",
    acento: "#00ff88",
    acento2: "#38bdf8",
    paquetes: ["+100 DIAMANTES", "+310 DIAMANTES", "+520 DIAMANTES", "+1,060 DIAMANTES"],
    ofertas: [
      {
        h1: "DIAMANTES",
        h2: "AL INSTANTE",
        sub: "SERVIDOR LATAM • DIRECTO A TU ID",
        frase: "RECARGA EN NUESTRA WEB SIN CONTRASEÑAS",
        c1k: "SERVIDOR", c1v: "LATAM / VE",
        c2k: "ENTREGA", c2v: "EN SEGUNDOS",
        c3k: "PAGOS", c3v: "BS Y BINANCE",
      },
      {
        h1: "RECARGA",
        h2: "FREE FIRE",
        sub: "RULETAS • PASE BOOYAH • MEMBRESÍAS",
        frase: "ACREDITACIÓN AUTOMÁTICA SOLO CON TU ID",
        c1k: "MÉTODO", c1v: "SOLO TU ID",
        c2k: "TIEMPO", c2v: "INMEDIATO",
        c3k: "TIENDA", c3v: "ONLINE 24/7",
      },
      {
        h1: "ACTIVA TU",
        h2: "PASE BOOYAH",
        sub: "LOS MEJORES PRECIOS DE VENEZUELA",
        frase: "PAGA CON PAGO MÓVIL O BINANCE AL TOQUE",
        c1k: "SISTEMA", c1v: "AUTOMÁTICO",
        c2k: "CUENTA", c2v: "100% SEGURA",
        c3k: "PACKS", c3v: "TODOS ACTIVOS",
      },
    ],
    escenas: [
      "Cinematic battle royale key art, futuristic streetwear warriors with sleek weapons in a dark neon combat city with fiery sparks and blue crystal glow, 8k game art, strictly no text, no watermark",
      "Dynamic action shot of a stylized cyber-ninja survivor holding a glowing katana amidst glowing sparks in a nocturnal battleground, 8k esports key art, strictly no text, no watermark",
      "Explosive sci-fi supply drop crate cracking open in a dark arena releasing radiant blue energy beams and embers, 8k 3D game render, strictly no text, no watermark",
      "Squad of stylized futuristic survivors standing ready in a dramatic glowing battle royale lobby at night, 8k poster art, strictly no text, no watermark",
    ],
    enfoqueCaption:
      "Recarga tus Diamantes de Free Fire para servidor LATAM directo a tu ID en segundos. Sin contraseñas y pagando en Bolívares o divisas.",
    hashtags:
      "#FreeFire #FreeFireVenezuela #FreeFireLATAM #DiamantesFreeFire #RecargasFreeFire #ScorpionGaming #GamerVenezuela",
  },
  {
    id: "arena-breakout",
    juego: "Arena Breakout",
    marcaJuego: "ARENA BREAKOUT",
    monedaCorta: "BONDS",
    moneda: "Bonds y Pases de Batalla",
    itemTipo: "bonds-gold",
    itunesQuery: "Arena Breakout",
    itunesMatch: "arena breakout",
    acento: "#facc15",
    acento2: "#f97316",
    paquetes: ["+60 BONDS", "+310 BONDS", "+630 BONDS", "CAJA SEGURA"],
    ofertas: [
      {
        h1: "BONDS",
        h2: "AL INSTANTE",
        sub: "ZONA OSCURA • PACKS • PASE DE BATALLA",
        frase: "ENTRA EQUIPADO A KAMONA RECARGANDO EN SEGUNDOS",
        c1k: "ENTREGA", c1v: "EN SEGUNDOS",
        c2k: "DATOS", c2v: "SOLO TU ID",
        c3k: "PAGOS", c3v: "BS Y BINANCE",
      },
      {
        h1: "RECARGA",
        h2: "ARENA BREAKOUT",
        sub: "TIENDA ONLINE DE RECARGAS EN VENEZUELA",
        frase: "ASEGURA TU LOOT Y TU CAJA COMPUESTA HOY",
        c1k: "SISTEMA", c1v: "AUTOMÁTICO",
        c2k: "SEGURIDAD", c2v: "SIN CLAVES",
        c3k: "HORARIO", c3v: "24/7 ACTIVO",
      },
      {
        h1: "DOMINA",
        h2: "LA EXTRACCIÓN",
        sub: "BONDS Y PASES AL MEJOR PRECIO",
        frase: "PAGA EN BOLÍVARES (PAGO MÓVIL) O BINANCE",
        c1k: "TIEMPO", c1v: "INMEDIATO",
        c2k: "MÉTODO", c2v: "DIRECTO AL ID",
        c3k: "SOPORTE", c3v: "GARANTIZADO",
      },
    ],
    escenas: [
      "Cinematic photorealistic military extraction shooter scene, elite spec-ops operator with green quad night vision goggles and tactical rifle inside a dark rainy warzone compound with red flare smoke, 8k key art, strictly no text, no watermark",
      "Moody military armory close-up of a fully kitted matte-black tactical assault rifle with thermal optics and tactical gear under warm dramatic light, 8k render, strictly no text, no watermark",
      "Heavy armored extraction squad moving through a dark foggy airfield lit by searchlights and burning embers, 8k AAA game art, strictly no text, no watermark",
      "Tactical soldier opening a heavy steel military safe glowing with golden light inside a dark bunker, 8k key art, strictly no text, no watermark",
    ],
    enfoqueCaption:
      "Equípate antes de entrar a la zona oscura. Recarga Bonds, Pases de Batalla y Packs para Arena Breakout directo a tu ID en segundos.",
    hashtags:
      "#ArenaBreakout #ArenaBreakoutLATAM #ArenaBreakoutVenezuela #RecargasArenaBreakout #GamingVE #ScorpionGaming",
  },
  {
    id: "cod-mobile",
    juego: "Call of Duty Mobile",
    marcaJuego: "CALL OF DUTY MOBILE",
    monedaCorta: "COD POINTS",
    moneda: "CP (COD Points)",
    itemTipo: "cp-coins",
    itunesQuery: "Call of Duty Mobile",
    itunesMatch: "call of duty",
    acento: "#facc15",
    acento2: "#ff3358",
    paquetes: ["+80 CP", "+420 CP", "+880 CP", "+2,400 CP"],
    ofertas: [
      {
        h1: "COD POINTS",
        h2: "AL INSTANTE",
        sub: "RULETAS MÍTICAS • PASE DE BATALLA",
        frase: "RECARGA TUS CP EN NUESTRA WEB AL MEJOR PRECIO",
        c1k: "ENTREGA", c1v: "ULTRARRÁPIDA",
        c2k: "PAGOS", c2v: "BS Y BINANCE",
        c3k: "SEGURIDAD", c3v: "100% OFICIAL",
      },
      {
        h1: "RECARGA",
        h2: "COD MOBILE",
        sub: "TIENDA DE RECARGAS GAMER EN VENEZUELA",
        frase: "QUE NO SE TE ESCAPE TU ARMA MÍTICA HOY",
        c1k: "STOCK", c1v: "DISPONIBLE",
        c2k: "TIEMPO", c2v: "EN MINUTOS",
        c3k: "HORARIO", c3v: "ACTIVOS HOY",
      },
      {
        h1: "NUEVA",
        h2: "RULETA MÍTICA",
        sub: "TODOS LOS PACKS DE CP DISPONIBLES",
        frase: "PAGA FÁCIL POR PAGO MÓVIL O BINANCE",
        c1k: "VELOCIDAD", c1v: "INMEDIATA",
        c2k: "TIENDA", c2v: "VENEZUELA",
        c3k: "SOPORTE", c3v: "GARANTIZADO",
      },
    ],
    escenas: [
      "Cinematic AAA tactical shooter key art, skull-masked black-ops elite soldier in dark armored gear walking through battle smoke and orange sparks, 8k poster art, strictly no text, no watermark",
      "Mythic futuristic black-and-gold assault rifle glowing with energy arcs inside a dark tactical bunker, 8k game render, strictly no text, no watermark",
      "Nocturnal military helicopter extraction over a war-torn city with red flares and tactical squad silhouettes, 8k key art, strictly no text, no watermark",
      "Elite tactical sniper aiming through glowing golden holographic scope in a dark rainy combat zone, 8k illustration, strictly no text, no watermark",
    ],
    enfoqueCaption:
      "¿Listo para la nueva ruleta mítica o el Pase de Batalla? Consigue tus CP de Call of Duty Mobile al mejor precio y entra al combate equipado.",
    hashtags:
      "#CODMobile #CallOfDutyMobile #CODMobileVenezuela #CODPoints #RecargasCODM #GamerVE #ScorpionGaming",
  },
  {
    id: "mobile-legends",
    juego: "Mobile Legends: Bang Bang",
    marcaJuego: "MOBILE LEGENDS",
    monedaCorta: "DIAMANTES",
    moneda: "Diamantes y Pase Semanal",
    itemTipo: "diamonds-blue",
    itunesQuery: "Mobile Legends Bang Bang",
    itunesMatch: "mobile legends",
    acento: "#38bdf8",
    acento2: "#c084fc",
    paquetes: ["PASE SEMANAL", "+86 DIAMANTES", "+257 DIAMANTES", "+706 DIAMANTES"],
    ofertas: [
      {
        h1: "DIAMANTES",
        h2: "Y PASE SEMANAL",
        sub: "RECARGA SOLO CON TU ID Y ZONA",
        frase: "SUBE A MÍTICO ESTRENANDO TU SKIN FAVORITA",
        c1k: "ENTREGA", c1v: "EN SEGUNDOS",
        c2k: "DATOS", c2v: "ID + ZONA",
        c3k: "PAGOS", c3v: "BS Y BINANCE",
      },
      {
        h1: "RECARGA",
        h2: "MOBILE LEGENDS",
        sub: "TIENDA ONLINE DE RECARGAS EN VENEZUELA",
        frase: "ACREDITACIÓN AUTOMÁTICA SIN CONTRASEÑAS",
        c1k: "SISTEMA", c1v: "AUTOMÁTICO",
        c2k: "SEGURIDAD", c2v: "100% OFICIAL",
        c3k: "HORARIO", c3v: "24/7 ACTIVO",
      },
      {
        h1: "PASE",
        h2: "SEMANAL ACTIVO",
        sub: "DIAMANTES • CREPÚSCULO • EVENTOS",
        frase: "COMPRA EN NUESTRA WEB AL MEJOR PRECIO",
        c1k: "TIEMPO", c1v: "INSTANTÁNEO",
        c2k: "MÉTODO", c2v: "SOLO ID/ZONA",
        c3k: "SOPORTE", c3v: "GARANTIZADO",
      },
    ],
    escenas: [
      "Epic AAA fantasy MOBA hero key art, armored celestial assassin with glowing cyan energy blades in a dark magical arena with purple lightning, 8k illustration, strictly no text, no watermark",
      "Dark-armored dragon knight wielding a radiant crystal greatsword under a midnight storm with blue sparks, 8k fantasy art, strictly no text, no watermark",
      "Mystical arcane mage floating in a dark cosmic temple conjuring glowing sky-blue magic runes, 8k anime fantasy key art, strictly no text, no watermark",
      "Glowing royal fantasy treasure chest bursting open with radiant blue energy inside a dark stone sanctuary, 8k game art, strictly no text, no watermark",
    ],
    enfoqueCaption:
      "Sube a Mítico con tu skin favorita. Recarga Diamantes y Pase Semanal de Mobile Legends solo con tu ID y Zona, rápido y sin complicaciones.",
    hashtags:
      "#MobileLegends #MLBB #MLBBVenezuela #MLBBLATAM #DiamantesMLBB #RecargasMLBB #ScorpionGaming",
  },
  {
    id: "pubg-mobile",
    juego: "PUBG Mobile",
    marcaJuego: "PUBG MOBILE",
    monedaCorta: "UC CASH",
    moneda: "UC (Unknown Cash)",
    itemTipo: "uc-cash",
    itunesQuery: "PUBG MOBILE",
    itunesMatch: "pubg",
    acento: "#fb923c",
    acento2: "#facc15",
    paquetes: ["+60 UC", "+325 UC", "+660 UC", "+1,800 UC"],
    ofertas: [
      {
        h1: "RECARGA",
        h2: "TUS UC",
        sub: "ROYALE PASS • CAJAS • SKINS EXCLUSIVAS",
        frase: "ACREDITACIÓN DIRECTA A TU ID EN MINUTOS",
        c1k: "ENTREGA", c1v: "EN MINUTOS",
        c2k: "DATOS", c2v: "SOLO TU ID",
        c3k: "PAGOS", c3v: "BS Y BINANCE",
      },
      {
        h1: "ROYALE",
        h2: "PASS ACTIVO",
        sub: "TIENDA DE RECARGAS ONLINE EN VENEZUELA",
        frase: "DOMINA ERANGEL PAGANDO EN BS O BINANCE",
        c1k: "REGIÓN", c1v: "GLOBAL",
        c2k: "SEGURIDAD", c2v: "SIN CLAVES",
        c3k: "HORARIO", c3v: "ACTIVOS HOY",
      },
      {
        h1: "UC CASH",
        h2: "AL INSTANTE",
        sub: "TODOS LOS PAQUETES DISPONIBLES HOY",
        frase: "LOS MEJORES PRECIOS DE PUBG EN VENEZUELA",
        c1k: "MÉTODO", c1v: "POR ID",
        c2k: "TIEMPO", c2v: "RÁPIDO",
        c3k: "SOPORTE", c3v: "GARANTIZADO",
      },
    ],
    escenas: [
      "Cinematic battle royale key art, iconic warrior wearing matte-black level 3 steel helmet and trench coat next to a smoking airdrop crate at dusk, 8k poster art, strictly no text, no watermark",
      "Armored matte-black supercar parked beside a smoking parachute supply drop illuminated by golden headlights at night, 8k AAA key art, strictly no text, no watermark",
      "Tactical squad silhouette advancing through dusty dusk ruins toward a glowing flare airdrop, 8k game illustration, strictly no text, no watermark",
      "Iconic matte-black steel tactical helmet and sniper rifle resting on a military crate with rising red flare smoke, 8k photorealistic render, strictly no text, no watermark",
    ],
    enfoqueCaption:
      "Asegura tu Royale Pass y cajas exclusivas en PUBG Mobile. Recarga UC directo a tu cuenta en minutos desde Venezuela.",
    hashtags:
      "#PUBGMobile #PUBGMobileVenezuela #PUBGLATAM #RecargasUC #UCPUBG #GamingVenezuela #ScorpionGaming",
  },
  {
    id: "roblox",
    juego: "Roblox",
    marcaJuego: "ROBLOX",
    monedaCorta: "ROBUX",
    moneda: "Robux / Gift Cards",
    itemTipo: "robux-gold",
    itunesQuery: "Roblox",
    itunesMatch: "roblox",
    acento: "#38bdf8",
    acento2: "#00ff88",
    paquetes: ["+400 ROBUX", "+800 ROBUX", "+1,700 ROBUX", "GIFT CARD $10"],
    ofertas: [
      {
        h1: "ROBUX",
        h2: "AL INSTANTE",
        sub: "GIFT CARDS • GAMEPASSES • AVATARES",
        frase: "COMPRA TUS ROBUX EN VENEZUELA FÁCIL Y SEGURO",
        c1k: "ENTREGA", c1v: "RÁPIDA",
        c2k: "PAGOS", c2v: "BS Y BINANCE",
        c3k: "SEGURIDAD", c3v: "100% OFICIAL",
      },
      {
        h1: "RECARGA",
        h2: "ROBLOX HOY",
        sub: "TIENDA ONLINE DE RECARGAS GAMER",
        frase: "DESBLOQUEA TUS GAMEPASSES FAVORITOS YA",
        c1k: "STOCK", c1v: "DISPONIBLE",
        c2k: "TIEMPO", c2v: "EN MINUTOS",
        c3k: "TIENDA", c3v: "VENEZUELA",
      },
      {
        h1: "GIFT CARDS",
        h2: "DE ROBLOX",
        sub: "PAGA EN BOLÍVARES O DIVISAS SIN ENREDOS",
        frase: "EQUIPA TU AVATAR COMO UN VERDADERO PRO",
        c1k: "PRODUCTO", c1v: "ROBUX / CARDS",
        c2k: "PAGO", c2v: "PAGO MÓVIL / USD",
        c3k: "SOPORTE", c3v: "GARANTIZADO",
      },
    ],
    escenas: [
      "Vibrant 3D gaming key art of stylized blocky futuristic heroes in neon cyber armor exploring a glowing midnight metaverse city, 8k 3D render, strictly no text, no watermark",
      "Dynamic 3D stylized cyber-character wielding a glowing neon sword on a dark futuristic neon arena stage, 8k 3D artwork, strictly no text, no watermark",
      "Stylized 3D metaverse racer beside a glowing neon hypercar in a dark cyber cityscape with glowing sparks, 8k render, strictly no text, no watermark",
      "Glowing futuristic obsidian vault bursting with bright cyan and gold neon light beams in a 3D metaverse world, 8k game art, strictly no text, no watermark",
    ],
    enfoqueCaption:
      "Personaliza tu avatar o desbloquea Gamepasses hoy mismo. Consigue tus Robux de forma confiable, rápida y pagando en Bolívares.",
    hashtags:
      "#Roblox #RobloxVenezuela #RobloxLATAM #Robux #RobuxVenezuela #RecargasRoblox #ScorpionGaming",
  },
  {
    id: "genshin-impact",
    juego: "Genshin Impact",
    marcaJuego: "GENSHIN IMPACT",
    monedaCorta: "CRISTALES",
    moneda: "Cristales Génesis y Bendición Lunar",
    itemTipo: "genesis-crystal",
    itunesQuery: "Genshin Impact",
    itunesMatch: "genshin impact",
    acento: "#c084fc",
    acento2: "#facc15",
    paquetes: ["BENDICIÓN LUNAR", "+300 CRISTALES", "+980 CRISTALES", "+1,980 CRISTALES"],
    ofertas: [
      {
        h1: "CRISTALES",
        h2: "GÉNESIS YA",
        sub: "BENDICIÓN LUNAR • RECARGA SOLO POR UID",
        frase: "ASEGURA TU PERSONAJE 5 ESTRELLAS EN SEGUNDOS",
        c1k: "ENTREGA", c1v: "EN SEGUNDOS",
        c2k: "DATOS", c2v: "SOLO TU UID",
        c3k: "PAGOS", c3v: "BS Y BINANCE",
      },
      {
        h1: "BENDICIÓN",
        h2: "LUNAR ACTIVA",
        sub: "TIENDA ONLINE DE RECARGAS EN VENEZUELA",
        frase: "QUE NO SE TE ESCAPE EL BANNER ACTUAL",
        c1k: "SISTEMA", c1v: "AUTOMÁTICO",
        c2k: "SEGURIDAD", c2v: "SIN CLAVES",
        c3k: "HORARIO", c3v: "24/7 ACTIVO",
      },
      {
        h1: "RECARGA",
        h2: "GENSHIN IMPACT",
        sub: "DESEOS AL INSTANTE AL MEJOR PRECIO",
        frase: "PAGA CON PAGO MÓVIL O BINANCE AL TOQUE",
        c1k: "TIEMPO", c1v: "INSTANTÁNEO",
        c2k: "MÉTODO", c2v: "SOLO UID",
        c3k: "SOPORTE", c3v: "GARANTIZADO",
      },
    ],
    escenas: [
      "Breathtaking high-budget anime fantasy RPG art, mystical elemental swordsman under a starry midnight sky as a blazing golden 5-star meteor streaks across, 8k anime key art, strictly no text, no watermark",
      "Dramatic anime RPG landscape of a luminous celestial mountain shrine glowing with violet stardust and golden comets, 8k illustration, strictly no text, no watermark",
      "Ethereal anime fantasy adventurer standing on a crystal cliff summoning radiant golden starlight over a nocturnal valley, 8k artwork, strictly no text, no watermark",
      "Ornate glowing fantasy sword planted on a misty peak illuminated by golden shooting stars and translucent crystals, 8k anime poster, strictly no text, no watermark",
    ],
    enfoqueCaption:
      "Que no se te escape el próximo banner 5 estrellas. Recarga Cristales Génesis y Bendición Lunar directo por UID en minutos.",
    hashtags:
      "#GenshinImpact #GenshinImpactLATAM #GenshinVenezuela #CristalesGenesis #BendicionLunar #ScorpionGaming",
  },
  {
    id: "valorant",
    juego: "Valorant",
    marcaJuego: "VALORANT",
    monedaCorta: "VP POINTS",
    moneda: "VP (Valorant Points)",
    itemTipo: "vp-points",
    valorantApi: true,
    acento: "#ff4655",
    acento2: "#00ff88",
    paquetes: ["+475 VP", "+1,000 VP", "+2,050 VP", "+3,650 VP"],
    ofertas: [
      {
        h1: "VALORANT",
        h2: "POINTS YA",
        sub: "TIENDA DIARIA • MERCADO NOCTURNO • PASES",
        frase: "NO DEJES PASAR TU SKIN SOÑADA EN LA TIENDA",
        c1k: "ENTREGA", c1v: "AL INSTANTE",
        c2k: "REGIÓN", c2v: "LATAM",
        c3k: "PAGOS", c3v: "BS Y BINANCE",
      },
      {
        h1: "MERCADO",
        h2: "NOCTURNO",
        sub: "TIENDA DE RECARGAS ONLINE EN VENEZUELA",
        frase: "COMPRA TUS VP CON PAGO MÓVIL O BINANCE",
        c1k: "TIEMPO", c1v: "EN MINUTOS",
        c2k: "STOCK", c2v: "DISPONIBLE",
        c3k: "SEGURIDAD", c3v: "100% OFICIAL",
      },
      {
        h1: "RECARGA",
        h2: "TUS VP HOY",
        sub: "BUNDLES • SKINS • PASE DE BATALLA",
        frase: "LOS MEJORES PRECIOS DE VALORANT EN VENEZUELA",
        c1k: "ENTREGA", c1v: "CONFIABLE",
        c2k: "PAGOS", c2v: "BS Y DIVISAS",
        c3k: "SOPORTE", c3v: "GARANTIZADO",
      },
    ],
    escenas: [
      "Stylized sharp AAA tactical hero shooter key art, covert futuristic agent holding a glowing crimson sci-fi rifle in a dark obsidian arena with neon red geometric shards, 8k esports art, strictly no text, no watermark",
      "Bold stylized esports render of a futuristic crimson-and-gold tactical rifle hovering over red holographic light blades in a dark matte-navy vault, 8k art, strictly no text, no watermark",
      "Dynamic stylized tactical duelists leaping through glowing red and cyan energy portals in a concrete arena, 8k key art, strictly no text, no watermark",
      "Sleek futuristic tactical karambit knife illuminated by dramatic crimson spotlight in a dark obsidian chamber, 8k render, strictly no text, no watermark",
    ],
    enfoqueCaption:
      "¿Salió tu skin soñada en la tienda diaria? Recarga tus Valorant Points rápido y no pierdas el Mercado Nocturno.",
    hashtags:
      "#Valorant #ValorantLATAM #ValorantVenezuela #ValorantPoints #RecargasValorant #PCGamingVE #ScorpionGaming",
  },
  {
    id: "brawl-stars",
    juego: "Brawl Stars",
    marcaJuego: "BRAWL STARS",
    monedaCorta: "GEMAS",
    moneda: "Gemas y Brawl Pass",
    itemTipo: "gems-green",
    itunesQuery: "Brawl Stars Supercell",
    itunesMatch: "brawl stars",
    acento: "#00ff88",
    acento2: "#facc15",
    paquetes: ["BRAWL PASS PLUS", "+80 GEMAS", "+170 GEMAS", "+360 GEMAS"],
    ofertas: [
      {
        h1: "GEMAS",
        h2: "AL INSTANTE",
        sub: "BRAWL PASS PLUS • HIPERCARGAS • SKINS",
        frase: "DESBLOQUEA LOS NUEVOS BRAWLERS EN MINUTOS",
        c1k: "ENTREGA", c1v: "RÁPIDA",
        c2k: "SEGURIDAD", c2v: "100% OFICIAL",
        c3k: "PAGOS", c3v: "BS Y BINANCE",
      },
      {
        h1: "BRAWL PASS",
        h2: "PLUS HOY",
        sub: "TIENDA ONLINE DE RECARGAS EN VENEZUELA",
        frase: "PAGA EN BOLÍVARES POR PAGO MÓVIL O BINANCE",
        c1k: "TIEMPO", c1v: "EN MINUTOS",
        c2k: "PACKS", c2v: "GEMAS Y PASS",
        c3k: "TIENDA", c3v: "VENEZUELA",
      },
      {
        h1: "RECARGA",
        h2: "BRAWL STARS",
        sub: "TODAS LAS OFERTAS DISPONIBLES HOY",
        frase: "TUS GEMAS AL MEJOR PRECIO DE VENEZUELA",
        c1k: "ENTREGA", c1v: "INMEDIATA",
        c2k: "PAGO", c2v: "BS Y DIVISAS",
        c3k: "SOPORTE", c3v: "GARANTIZADO",
      },
    ],
    escenas: [
      "Vibrant 3D stylized sci-fi action arena battle with energetic cartoon brawlers amidst glowing emerald green and purple lightning sparks, 8k 3D key art, strictly no text, no watermark",
      "Glowing epic purple star drop treasure box bursting open on a dark arena stage with radiant green energy waves and golden stars, 8k 3D render, strictly no text, no watermark",
      "Dynamic 3D stylized cartoon futuristic stadium battle with vivid neon spotlights and electric sparks, 8k game poster, strictly no text, no watermark",
      "Energetic 3D stylized sci-fi arcade trophy surrounded by radiant green lightning on a dark obsidian podium, 8k render, strictly no text, no watermark",
    ],
    enfoqueCaption:
      "Desbloquea el Brawl Pass Plus y los nuevos brawlers sin esperar. Recarga Gemas de Brawl Stars de forma rápida y segura.",
    hashtags:
      "#BrawlStars #BrawlStarsLATAM #BrawlStarsVenezuela #GemasBrawlStars #Supercell #ScorpionGaming",
  },
];

// 5 plantillas póster comerciales centradas en:
// (1) Imagen real del juego en el centro + (2) Ítem recargable 3D + (3) Identidad clara de página web de recargas
const PLANTILLAS = [
  "vitrina-web",
  "poster-pack",
  "escena-recarga",
  "doble-impacto",
  "lanzamiento-store",
];

// ======================================================
// 3. RUTAS LOCALES Y CLIENTES (GEMINI + CLOUDFLARE R2)
// ======================================================
const BASE_DIR = path.dirname(fileURLToPath(import.meta.url));
const MEDIA_DIR = path.resolve(BASE_DIR, "public_media");
const FONDOS_DIR = path.resolve(BASE_DIR, "fondos");
const ITEMS_DIR = path.resolve(BASE_DIR, "items");
const WEB_CACHE_DIR = path.resolve(BASE_DIR, "cache_web");
const ESCENAS_CACHE_DIR = path.join(WEB_CACHE_DIR, "escenas");
const STATE_FILE = path.resolve(BASE_DIR, "estado_bot.json");

for (const dir of [MEDIA_DIR, FONDOS_DIR, ITEMS_DIR, WEB_CACHE_DIR, ESCENAS_CACHE_DIR]) {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
}

const ai = CONFIG.geminiApiKey ? new GoogleGenAI({ apiKey: CONFIG.geminiApiKey }) : null;

function crearClienteR2() {
  if (!CONFIG.r2Endpoint || !CONFIG.r2AccessKeyId || !CONFIG.r2SecretAccessKey || !CONFIG.r2Bucket) {
    throw new Error(
      "Faltan variables de Cloudflare R2 en tu .env (R2_ENDPOINT/R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, R2_BUCKET_NAME)."
    );
  }
  return new S3Client({
    region: "auto",
    endpoint: CONFIG.r2Endpoint,
    credentials: {
      accessKeyId: CONFIG.r2AccessKeyId,
      secretAccessKey: CONFIG.r2SecretAccessKey,
    },
  });
}

async function subirImagenAR2(localPath, filename) {
  const s3 = crearClienteR2();
  const key = CONFIG.r2Prefix ? `${CONFIG.r2Prefix}/${filename}` : filename;
  const body = fs.readFileSync(localPath);

  await s3.send(
    new PutObjectCommand({
      Bucket: CONFIG.r2Bucket,
      Key: key,
      Body: body,
      ContentType: "image/jpeg",
      CacheControl: "public, max-age=900",
    })
  );

  const signedUrl = await getSignedUrl(
    s3,
    new GetObjectCommand({ Bucket: CONFIG.r2Bucket, Key: key }),
    { expiresIn: 900 }
  );

  console.log(`[R2] Subido a bucket "${CONFIG.r2Bucket}" -> ${key}`);

  const check = await fetch(signedUrl);
  if (!check.ok) {
    throw new Error(`El enlace temporal de R2 devolvió HTTP ${check.status}.`);
  }

  return { key, publicUrl: signedUrl };
}

async function borrarImagenDeR2(key) {
  if (!key) return;
  try {
    const s3 = crearClienteR2();
    await s3.send(new DeleteObjectCommand({ Bucket: CONFIG.r2Bucket, Key: key }));
    console.log(`[R2] Imagen temporal eliminada del bucket: ${key}`);
  } catch (err) {
    console.warn(`[R2] No se pudo borrar ${key}: ${err.message}`);
  }
}

// ======================================================
// 4. ESTADO LOCAL (ROTA JUEGO + PLANTILLA + ESCENA + PAQUETE + OFERTA)
// ======================================================
function cargarEstado() {
  try {
    if (fs.existsSync(STATE_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));
      return {
        ultimoIndice: parsed.ultimoIndice ?? -1,
        ultimosDisenos: Array.isArray(parsed.ultimosDisenos) ? parsed.ultimosDisenos : [],
        escenaPorJuego: parsed.escenaPorJuego && typeof parsed.escenaPorJuego === "object" ? parsed.escenaPorJuego : {},
        ofertaPorJuego: parsed.ofertaPorJuego && typeof parsed.ofertaPorJuego === "object" ? parsed.ofertaPorJuego : {},
        paquetePorJuego: parsed.paquetePorJuego && typeof parsed.paquetePorJuego === "object" ? parsed.paquetePorJuego : {},
        fondoPorJuego: parsed.fondoPorJuego && typeof parsed.fondoPorJuego === "object" ? parsed.fondoPorJuego : {},
        totalPublicados: parsed.totalPublicados ?? 0,
        historial: Array.isArray(parsed.historial) ? parsed.historial : [],
      };
    }
  } catch (err) {
    console.error("[ESTADO] Error leyendo estado_bot.json:", err.message);
  }
  return {
    ultimoIndice: -1,
    ultimosDisenos: [],
    escenaPorJuego: {},
    ofertaPorJuego: {},
    paquetePorJuego: {},
    fondoPorJuego: {},
    totalPublicados: 0,
    historial: [],
  };
}

function guardarEstado(estado) {
  estado.historial = estado.historial.slice(-100);
  estado.ultimosDisenos = estado.ultimosDisenos.slice(-4);
  fs.writeFileSync(STATE_FILE, JSON.stringify(estado, null, 2), "utf8");
}

function seleccionarSiguientePost({ disenoForzado = null, juegoForzado = null } = {}) {
  const estado = cargarEstado();

  let indice = (estado.ultimoIndice + 1) % PROMO_PROMPTS.length;
  if (juegoForzado) {
    const norm = juegoForzado.toLowerCase().trim();
    const idxEncontrado = PROMO_PROMPTS.findIndex(
      (p) => p.id === norm || p.juego.toLowerCase().includes(norm)
    );
    if (idxEncontrado >= 0) indice = idxEncontrado;
  }

  const promo = PROMO_PROMPTS[indice];

  let diseno = disenoForzado;
  if (!diseno || !PLANTILLAS.includes(diseno)) {
    const ultimoDelJuego = [...estado.historial].reverse().find((h) => h.juego === promo.juego)?.diseno;
    const recientes = new Set(estado.ultimosDisenos.slice(-2));
    if (ultimoDelJuego) recientes.add(ultimoDelJuego);

    let candidatas = PLANTILLAS.filter((p) => !recientes.has(p));
    if (candidatas.length === 0) {
      candidatas = PLANTILLAS.filter((p) => p !== estado.ultimosDisenos[estado.ultimosDisenos.length - 1]);
    }
    diseno = candidatas[Math.floor(Math.random() * candidatas.length)];
  }

  const escenaIndex = ((estado.escenaPorJuego[promo.id] ?? -1) + 1) % promo.escenas.length;
  const ofertaIndex = ((estado.ofertaPorJuego[promo.id] ?? -1) + 1) % promo.ofertas.length;
  const paqueteIndex = ((estado.paquetePorJuego[promo.id] ?? -1) + 1) % promo.paquetes.length;

  return {
    indice,
    promo,
    diseno,
    escenaIndex,
    ofertaIndex,
    paqueteIndex,
    paquete: promo.paquetes[paqueteIndex],
    oferta: promo.ofertas[ofertaIndex],
    promptArte: promo.escenas[escenaIndex],
    estado,
  };
}

// ======================================================
// 5. CAPTION Y HASHTAGS CON GEMINI
// ======================================================
function captionRespaldo(promo, paquete) {
  return `🔥 ¡Recarga ${paquete} (${promo.moneda}) de ${promo.juego} en segundos! ⚡\n\n${promo.enfoqueCaption}\n\n💳 Pagas en Bolívares (Pago Móvil) o Binance.\n👉 Entra ya a ${CONFIG.webUrl} (link en nuestra bio).\n\n${promo.hashtags}`;
}

async function generarCaption(promo, oferta, paquete) {
  if (!ai) return captionRespaldo(promo, paquete);

  const estilos = [
    "urgencia amigable (disponible hoy)",
    "pregunta directa al gamer para generar comentarios",
    "beneficios rápidos en viñetas cortas",
    "tono épico competitivo de esports",
    "cercano y directo estilo comunidad gamer de Venezuela",
  ];
  const estiloElegido = estilos[Math.floor(Math.random() * estilos.length)];

  const promptTexto = `
Eres el community manager de ${CONFIG.brandName} (${CONFIG.webUrl}), tienda online de recargas de videojuegos en Venezuela.
Redacta un caption llamativo y único para un post de Instagram promocionando:
- Juego: ${promo.juego}
- Producto / Paquete destacado en el flyer: ${paquete} (${promo.moneda})
- Titular del flyer: ${oferta.h1} ${oferta.h2} (${oferta.frase})
- Enfoque base: ${promo.enfoqueCaption}
- Estilo de este post: ${estiloElegido}

Reglas estrictas:
1. Máximo 550 caracteres antes de los hashtags.
2. Invita a entrar a ${CONFIG.webUrl} o al enlace de la biografía.
3. Menciona entrega rápida y pagos en Bolívares (Pago Móvil) y Binance/divisas.
4. Usa entre 3 y 6 emojis.
5. Cierra con un salto de línea, los hashtags obligatorios y 3 hashtags extra relevantes.
6. Devuelve SOLO el texto final listo para publicar, sin comillas ni explicaciones.

Hashtags obligatorios:
${promo.hashtags}
`.trim();

  try {
    const resp = await ai.models.generateContent({
      model: CONFIG.textModel,
      contents: promptTexto,
    });
    const texto = (resp.text || "").trim();
    return texto || captionRespaldo(promo, paquete);
  } catch (err) {
    console.warn(`[GEMINI TEXTO] Usando caption de respaldo (${err.message})`);
    return captionRespaldo(promo, paquete);
  }
}

// ======================================================
// 6. NAVEGADOR, LOGO, FONDOS LOCALES Y DESCARGA DE ARTES OFICIALES
// ======================================================
let browserInstancia = null;

function encontrarNavegadorSistema() {
  const posibles = [
    process.env.CHROME_PATH,
    process.env.PUPPETEER_EXECUTABLE_PATH,
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/usr/bin/google-chrome",
  ].filter(Boolean);
  return posibles.find((p) => fs.existsSync(p)) || undefined;
}

async function obtenerBrowser() {
  if (browserInstancia && browserInstancia.connected) return browserInstancia;
  browserInstancia = await puppeteer.launch({
    headless: true,
    executablePath: encontrarNavegadorSistema(),
    args: ["--no-sandbox", "--disable-setuid-sandbox", "--disable-dev-shm-usage"],
  });
  return browserInstancia;
}

export async function cerrarBrowser() {
  if (browserInstancia) {
    await browserInstancia.close().catch(() => {});
    browserInstancia = null;
  }
}

function archivoADataUri(filePath) {
  const ext = path.extname(filePath).toLowerCase().replace(".", "");
  const mime = ext === "jpg" ? "image/jpeg" : `image/${ext}`;
  const b64 = fs.readFileSync(filePath).toString("base64");
  return `data:${mime};base64,${b64}`;
}

function buscarArchivoLocal(baseDir, nombres) {
  for (const nombre of nombres) {
    for (const ext of [".png", ".jpg", ".jpeg", ".webp"]) {
      const ruta = path.join(baseDir, `${nombre}${ext}`);
      if (fs.existsSync(ruta)) return ruta;
    }
  }
  return null;
}

function obtenerLogoPath() {
  const logoLocal = buscarArchivoLocal(BASE_DIR, ["logo", "logo_scorpion"]);
  if (logoLocal) return logoLocal;
  const logoCache = path.join(WEB_CACHE_DIR, "logo_web.png");
  if (fs.existsSync(logoCache)) return logoCache;
  return null;
}

function obtenerItemPersonalizadoPath(gameId) {
  return buscarArchivoLocal(ITEMS_DIR, [gameId]);
}

function listarFondosLocales(gameId) {
  const extensiones = new Set([".jpg", ".jpeg", ".png", ".webp"]);
  const candidatos = [];

  const subDir = path.join(FONDOS_DIR, gameId);
  if (fs.existsSync(subDir) && fs.statSync(subDir).isDirectory()) {
    for (const f of fs.readdirSync(subDir)) {
      if (extensiones.has(path.extname(f).toLowerCase())) {
        candidatos.push(path.join(subDir, f));
      }
    }
  }

  for (const f of fs.readdirSync(FONDOS_DIR)) {
    const full = path.join(FONDOS_DIR, f);
    if (!fs.statSync(full).isFile()) continue;
    const ext = path.extname(f).toLowerCase();
    const base = path.basename(f, ext).toLowerCase();
    if (
      extensiones.has(ext) &&
      (base === gameId ||
        base.startsWith(`${gameId}-`) ||
        base.startsWith(`${gameId}_`) ||
        base.startsWith(`${gameId} `))
    ) {
      candidatos.push(full);
    }
  }

  candidatos.sort();
  return candidatos;
}

// Descarga automáticamente hasta 6 artes/capturas oficiales HD del juego (gratis, sin API keys)
// desde App Store (iTunes Search API) o Valorant-API y los guarda en ./cache_web/escenas/<id>/
async function descargarEscenasOficialesJuego(promo) {
  const dirJuego = path.join(ESCENAS_CACHE_DIR, promo.id);
  if (!fs.existsSync(dirJuego)) fs.mkdirSync(dirJuego, { recursive: true });

  const existentes = fs
    .readdirSync(dirJuego)
    .filter((f) => /\.(jpg|jpeg|png|webp)$/i.test(f))
    .sort()
    .map((f) => path.join(dirJuego, f));

  if (existentes.length >= 3) return existentes;

  console.log(`[ARTE OFICIAL] Descargando imágenes oficiales de ${promo.juego}...`);
  const urlsCandidatas = [];

  try {
    if (promo.valorantApi) {
      const res = await fetch("https://valorant-api.com/v1/bundles", {
        headers: { "User-Agent": "ScorpionGamingBot/2.0" },
      });
      if (res.ok) {
        const json = await res.json();
        const bundles = (json?.data || []).filter((b) => b.displayIcon && b.displayName);
        const paso = Math.max(1, Math.floor(bundles.length / 8));
        for (let i = 0; i < bundles.length && urlsCandidatas.length < 8; i += paso) {
          urlsCandidatas.push(bundles[i].displayIcon);
        }
      }
    } else if (promo.itunesQuery) {
      const q = encodeURIComponent(promo.itunesQuery);
      const res = await fetch(`https://itunes.apple.com/search?term=${q}&entity=software&country=us&limit=6`, {
        headers: { "User-Agent": "ScorpionGamingBot/2.0" },
      });
      if (res.ok) {
        const json = await res.json();
        const results = json?.results || [];
        const matchKey = (promo.itunesMatch || promo.juego).toLowerCase();
        const app =
          results.find((r) => (r.trackName || "").toLowerCase().includes(matchKey)) || results[0];

        if (app) {
          const rawShots = [
            ...(app.ipadScreenshotUrls || []),
            ...(app.screenshotUrls || []),
          ];
          for (const rawUrl of rawShots) {
            if (urlsCandidatas.length >= 8) break;
            const hdUrl = rawUrl.replace(/\/\d+x\d+bb\./, "/1280x1280bb.");
            urlsCandidatas.push(hdUrl);
          }
        }
      }
    }
  } catch (err) {
    console.warn(`[ARTE OFICIAL] No se pudo consultar catálogo oficial de ${promo.juego}: ${err.message}`);
  }

  let guardadas = existentes.length;
  for (let i = 0; i < urlsCandidatas.length && guardadas < 6; i++) {
    try {
      const r = await fetch(urlsCandidatas[i], {
        headers: { "User-Agent": "Mozilla/5.0 ScorpionGamingBot/2.0" },
      });
      if (!r.ok) continue;
      const buf = Buffer.from(await r.arrayBuffer());
      if (buf.length < 15000) continue;

      const meta = await sharp(buf).metadata();
      if (!meta.width || !meta.height || Math.max(meta.width, meta.height) < 500) continue;

      const dest = path.join(dirJuego, `oficial_${String(guardadas + 1).padStart(2, "0")}.jpg`);
      await sharp(buf).toColorspace("srgb").jpeg({ quality: 92 }).toFile(dest);
      guardadas++;
    } catch {
      // Sigue con la siguiente URL
    }
  }

  const finales = fs
    .readdirSync(dirJuego)
    .filter((f) => /\.(jpg|jpeg|png|webp)$/i.test(f))
    .sort()
    .map((f) => path.join(dirJuego, f));

  if (finales.length > 0) {
    console.log(`[ARTE OFICIAL] ${promo.juego}: ${finales.length} imágenes oficiales listas para rotar.`);
  }
  return finales;
}

function elegirSiguienteDeLista(lista, gameId, estado) {
  if (!lista || lista.length === 0) return null;
  const ultimoUsado = estado.fondoPorJuego?.[gameId];
  const idxActual = lista.indexOf(ultimoUsado);
  const siguienteIdx = idxActual >= 0 ? (idxActual + 1) % lista.length : 0;
  const elegido = lista[siguienteIdx];
  estado.fondoPorJuego[gameId] = elegido;
  return elegido;
}

// ======================================================
// 7. MOTORES DE ARTE IA (OPCIONAL: CLOUDFLARE AI / GEMINI)
// ======================================================
async function generarArteCloudflareAI(promptArte) {
  const atmosferas = [
    "dramatic low-angle cinematic shot, volumetric smoke, glowing embers",
    "intense rim lighting, moody dark atmosphere, vibrant neon reflections",
    "epic dynamic perspective, dramatic spotlight from above, flying glowing particles",
    "cinematic dark fog, high-contrast studio lighting, razor-sharp 3D details",
  ];
  const extra = atmosferas[Math.floor(Math.random() * atmosferas.length)];
  const seed = Math.floor(Math.random() * 2147483640);
  const prompt = `${promptArte}, ${extra}`;

  const url = `https://api.cloudflare.com/client/v4/accounts/${CONFIG.cfAccountId}/ai/run/${CONFIG.cfImageModel}`;
  const res = await fetch(url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${CONFIG.cfApiToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ prompt, steps: CONFIG.cfImageSteps, seed }),
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Cloudflare AI (${res.status}): ${errText}`);
  }

  const contentType = res.headers.get("content-type") || "";
  if (contentType.includes("application/json")) {
    const json = await res.json();
    const b64 = json?.result?.image;
    if (!b64) throw new Error("Cloudflare AI no devolvió result.image.");
    return Buffer.from(b64, "base64");
  }
  return Buffer.from(await res.arrayBuffer());
}

async function generarArteGemini(promptArte) {
  if (!ai) throw new Error("Falta GeminiToken / GEMINI_API_KEY.");
  const response = await ai.models.generateContent({
    model: CONFIG.imageModel,
    contents: promptArte,
    config: { responseModalities: ["TEXT", "IMAGE"] },
  });
  const parts = response?.candidates?.[0]?.content?.parts || [];
  const imagePart = parts.find((p) => p.inlineData?.data);
  if (!imagePart) throw new Error("Gemini no devolvió imagen base64.");
  return Buffer.from(imagePart.inlineData.data, "base64");
}

// ======================================================
// 8. ÍTEMS 3D RECARGABLES DEL JUEGO + WIDGET DE RECARGA WEB
// ======================================================
function escHtml(str = "") {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function sizePorLargo(txt, maxPx = 104) {
  const len = String(txt || "").length;
  if (len <= 7) return maxPx;
  if (len <= 10) return Math.round(maxPx * 0.86);
  if (len <= 13) return Math.round(maxPx * 0.74);
  return Math.round(maxPx * 0.64);
}

// Ilustraciones 3D con brillo y volumen de los ítems reales que se recargan en cada juego
function svgItemRecargable(itemTipo, itemCustomDataUri = null) {
  if (itemCustomDataUri) {
    return `<img src="${itemCustomDataUri}" class="item-custom-img" />`;
  }

  if (itemTipo === "diamonds-blue") {
    return `<svg viewBox="0 0 220 190" class="item-svg" xmlns="http://www.w3.org/2000/svg">
      <defs>
        <linearGradient id="dTop" x1="0%" y1="0%" x2="100%" y2="100%">
          <stop offset="0%" stop-color="#e0f7ff"/>
          <stop offset="45%" stop-color="#38bdf8"/>
          <stop offset="100%" stop-color="#0284c7"/>
        </linearGradient>
        <linearGradient id="dSide" x1="0%" y1="0%" x2="0%" y2="100%">
          <stop offset="0%" stop-color="#7dd3fc"/>
          <stop offset="55%" stop-color="#0ea5e9"/>
          <stop offset="100%" stop-color="#0369a1"/>
        </linearGradient>
        <linearGradient id="dDark" x1="0%" y1="0%" x2="100%" y2="100%">
          <stop offset="0%" stop-color="#0284c7"/>
          <stop offset="100%" stop-color="#1e3a8a"/>
        </linearGradient>
        <filter id="dGlow"><feDropShadow dx="0" dy="8" stdDeviation="10" flood-color="#38bdf8" flood-opacity="0.75"/></filter>
      </defs>
      <g filter="url(#dGlow)">
        <g transform="translate(8,44) scale(0.55) rotate(-14 60 60)">
          <polygon points="24,18 96,18 118,48 60,114 2,48" fill="url(#dSide)" stroke="#bae6fd" stroke-width="3"/>
          <polygon points="24,18 96,18 78,48 42,48" fill="#e0f7ff" opacity="0.85"/>
          <polygon points="60,114 42,48 78,48" fill="url(#dTop)"/>
        </g>
        <g transform="translate(132,52) scale(0.54) rotate(16 60 60)">
          <polygon points="24,18 96,18 118,48 60,114 2,48" fill="url(#dDark)" stroke="#7dd3fc" stroke-width="3"/>
          <polygon points="24,18 96,18 78,48 42,48" fill="#bae6fd" opacity="0.8"/>
          <polygon points="60,114 42,48 78,48" fill="url(#dSide)"/>
        </g>
        <g transform="translate(38,14) scale(1.22)">
          <polygon points="26,16 94,16 116,48 60,118 4,48" fill="url(#dSide)" stroke="#ffffff" stroke-width="2.5"/>
          <polygon points="26,16 94,16 78,48 42,48" fill="#ffffff" opacity="0.78"/>
          <polygon points="4,48 26,16 42,48" fill="#7dd3fc"/>
          <polygon points="116,48 94,16 78,48" fill="#0284c7"/>
          <polygon points="4,48 42,48 60,118" fill="#0ea5e9"/>
          <polygon points="116,48 78,48 60,118" fill="url(#dDark)"/>
          <polygon points="42,48 78,48 60,118" fill="url(#dTop)"/>
        </g>
      </g>
      <path d="M44 26 L48 38 L60 42 L48 46 L44 58 L40 46 L28 42 L40 38 Z" fill="#ffffff"/>
      <path d="M174 34 L177 42 L185 45 L177 48 L174 56 L171 48 L163 45 L171 42 Z" fill="#e0f7ff"/>
    </svg>`;
  }

  if (itemTipo === "gold-bars" || itemTipo === "bonds-gold") {
    const label = itemTipo === "bonds-gold" ? "BONDS" : "GOLD";
    return `<svg viewBox="0 0 220 190" class="item-svg" xmlns="http://www.w3.org/2000/svg">
      <defs>
        <linearGradient id="gBarTop" x1="0%" y1="0%" x2="100%" y2="100%">
          <stop offset="0%" stop-color="#fef9c3"/>
          <stop offset="45%" stop-color="#facc15"/>
          <stop offset="100%" stop-color="#ca8a04"/>
        </linearGradient>
        <linearGradient id="gBarFront" x1="0%" y1="0%" x2="100%" y2="0%">
          <stop offset="0%" stop-color="#b45309"/>
          <stop offset="50%" stop-color="#f59e0b"/>
          <stop offset="100%" stop-color="#78350f"/>
        </linearGradient>
        <linearGradient id="gBarSide" x1="0%" y1="0%" x2="0%" y2="100%">
          <stop offset="0%" stop-color="#fde047"/>
          <stop offset="100%" stop-color="#92400e"/>
        </linearGradient>
        <filter id="gGlow"><feDropShadow dx="0" dy="8" stdDeviation="10" flood-color="#facc15" flood-opacity="0.72"/></filter>
      </defs>
      <g filter="url(#gGlow)">
        <polygon points="18,128 76,96 146,112 88,150" fill="url(#gBarTop)" stroke="#fef08a" stroke-width="2"/>
        <polygon points="18,128 88,150 84,174 14,150" fill="url(#gBarFront)"/>
        <polygon points="88,150 146,112 142,136 84,174" fill="url(#gBarSide)"/>
        <polygon points="86,120 144,88 206,104 148,142" fill="url(#gBarTop)" stroke="#fef08a" stroke-width="2"/>
        <polygon points="86,120 148,142 144,166 82,144" fill="url(#gBarFront)"/>
        <polygon points="148,142 206,104 202,128 144,166" fill="url(#gBarSide)"/>
        <polygon points="52,78 112,46 178,62 118,100" fill="url(#gBarTop)" stroke="#ffffff" stroke-width="2.2"/>
        <polygon points="52,78 118,100 114,126 48,104" fill="url(#gBarFront)"/>
        <polygon points="118,100 178,62 174,88 114,126" fill="url(#gBarSide)"/>
        <circle cx="164" cy="48" r="28" fill="url(#gBarTop)" stroke="#ffffff" stroke-width="3"/>
        <circle cx="164" cy="48" r="21" fill="none" stroke="#92400e" stroke-width="2.5"/>
        <text x="164" y="54" text-anchor="middle" fill="#78350f" font-family="Montserrat, Arial Black, sans-serif" font-weight="900" font-size="13">${label}</text>
      </g>
      <path d="M56 36 L60 48 L72 52 L60 56 L56 68 L52 56 L40 52 L52 48 Z" fill="#fef9c3"/>
      <path d="M196 74 L199 82 L207 85 L199 88 L196 96 L193 88 L185 85 L193 82 Z" fill="#ffffff"/>
    </svg>`;
  }

  if (itemTipo === "cp-coins" || itemTipo === "uc-cash") {
    const label = itemTipo === "uc-cash" ? "UC" : "CP";
    return `<svg viewBox="0 0 220 190" class="item-svg" xmlns="http://www.w3.org/2000/svg">
      <defs>
        <linearGradient id="cGold" x1="0%" y1="0%" x2="100%" y2="100%">
          <stop offset="0%" stop-color="#fef9c3"/>
          <stop offset="45%" stop-color="#facc15"/>
          <stop offset="100%" stop-color="#b45309"/>
        </linearGradient>
        <linearGradient id="cRim" x1="0%" y1="0%" x2="0%" y2="100%">
          <stop offset="0%" stop-color="#fde047"/>
          <stop offset="100%" stop-color="#78350f"/>
        </linearGradient>
        <filter id="cGlow"><feDropShadow dx="0" dy="8" stdDeviation="10" flood-color="#facc15" flood-opacity="0.75"/></filter>
      </defs>
      <g filter="url(#cGlow)">
        <g transform="translate(-14,24) scale(0.74)">
          <circle cx="90" cy="105" r="56" fill="url(#cRim)" stroke="#fef08a" stroke-width="3"/>
          <circle cx="84" cy="100" r="52" fill="url(#cGold)"/>
          <circle cx="84" cy="100" r="40" fill="#181208" stroke="#fde047" stroke-width="3"/>
          <text x="84" y="113" text-anchor="middle" fill="#facc15" font-family="Russo One, Arial Black, sans-serif" font-size="34">${label}</text>
        </g>
        <g transform="translate(84,36) scale(0.72)">
          <circle cx="90" cy="105" r="56" fill="url(#cRim)" stroke="#fef08a" stroke-width="3"/>
          <circle cx="84" cy="100" r="52" fill="url(#cGold)"/>
          <circle cx="84" cy="100" r="40" fill="#181208" stroke="#fde047" stroke-width="3"/>
          <text x="84" y="113" text-anchor="middle" fill="#facc15" font-family="Russo One, Arial Black, sans-serif" font-size="34">${label}</text>
        </g>
        <g transform="translate(22,-8)">
          <circle cx="94" cy="104" r="64" fill="url(#cRim)" stroke="#ffffff" stroke-width="3"/>
          <circle cx="88" cy="98" r="60" fill="url(#cGold)"/>
          <circle cx="88" cy="98" r="47" fill="#141008" stroke="#fef08a" stroke-width="3.5"/>
          <text x="88" y="115" text-anchor="middle" fill="#fde047" font-family="Russo One, Arial Black, sans-serif" font-size="44" letter-spacing="2">${label}</text>
        </g>
      </g>
      <path d="M40 24 L44 36 L56 40 L44 44 L40 56 L36 44 L24 40 L36 36 Z" fill="#ffffff"/>
      <path d="M180 28 L183 36 L191 39 L183 42 L180 50 L177 42 L169 39 L177 36 Z" fill="#fef08a"/>
    </svg>`;
  }

  if (itemTipo === "robux-gold") {
    return `<svg viewBox="0 0 220 190" class="item-svg" xmlns="http://www.w3.org/2000/svg">
      <defs>
        <linearGradient id="rGold" x1="0%" y1="0%" x2="100%" y2="100%">
          <stop offset="0%" stop-color="#fef9c3"/>
          <stop offset="45%" stop-color="#facc15"/>
          <stop offset="100%" stop-color="#d97706"/>
        </linearGradient>
        <filter id="rGlow"><feDropShadow dx="0" dy="8" stdDeviation="10" flood-color="#facc15" flood-opacity="0.72"/></filter>
      </defs>
      <g filter="url(#rGlow)">
        <g transform="translate(12,48) scale(0.62) rotate(-14 60 60)">
          <polygon points="60,6 108,34 108,90 60,118 12,90 12,34" fill="url(#rGold)" stroke="#fff" stroke-width="4"/>
          <polygon points="60,24 92,43 92,81 60,100 28,81 28,43" fill="#0f172a" stroke="#fde047" stroke-width="3.5"/>
          <rect x="47" y="49" width="26" height="26" rx="4" fill="url(#rGold)"/>
        </g>
        <g transform="translate(132,52) scale(0.62) rotate(14 60 60)">
          <polygon points="60,6 108,34 108,90 60,118 12,90 12,34" fill="url(#rGold)" stroke="#fff" stroke-width="4"/>
          <polygon points="60,24 92,43 92,81 60,100 28,81 28,43" fill="#0f172a" stroke="#fde047" stroke-width="3.5"/>
          <rect x="47" y="49" width="26" height="26" rx="4" fill="url(#rGold)"/>
        </g>
        <g transform="translate(46,16) scale(1.12)">
          <polygon points="60,6 108,34 108,90 60,118 12,90 12,34" fill="url(#rGold)" stroke="#ffffff" stroke-width="4"/>
          <polygon points="60,22 93,42 93,82 60,102 27,82 27,42" fill="#0b1120" stroke="#fef08a" stroke-width="3.5"/>
          <rect x="46" y="48" width="28" height="28" rx="5" fill="url(#rGold)"/>
        </g>
      </g>
      <path d="M44 26 L48 38 L60 42 L48 46 L44 58 L40 46 L28 42 L40 38 Z" fill="#ffffff"/>
    </svg>`;
  }

  if (itemTipo === "genesis-crystal") {
    return `<svg viewBox="0 0 220 190" class="item-svg" xmlns="http://www.w3.org/2000/svg">
      <defs>
        <linearGradient id="genMain" x1="0%" y1="0%" x2="100%" y2="100%">
          <stop offset="0%" stop-color="#f5d0fe"/>
          <stop offset="45%" stop-color="#c084fc"/>
          <stop offset="100%" stop-color="#38bdf8"/>
        </linearGradient>
        <filter id="genGlow"><feDropShadow dx="0" dy="8" stdDeviation="11" flood-color="#c084fc" flood-opacity="0.82"/></filter>
      </defs>
      <g filter="url(#genGlow)">
        <polygon points="110,12 152,66 110,174 68,66" fill="url(#genMain)" stroke="#ffffff" stroke-width="3"/>
        <polygon points="110,12 152,66 110,94" fill="#ffffff" opacity="0.55"/>
        <polygon points="110,12 68,66 110,94" fill="#e9d5ff" opacity="0.75"/>
        <polygon points="54,54 78,94 54,154 30,94" fill="#38bdf8" stroke="#e0f2fe" stroke-width="2.5" opacity="0.92"/>
        <polygon points="166,58 190,98 166,154 142,98" fill="#a855f7" stroke="#f3e8ff" stroke-width="2.5" opacity="0.92"/>
        <path d="M168 22 L174 38 L190 44 L174 50 L168 66 L162 50 L146 44 L162 38 Z" fill="#fde047"/>
      </g>
      <path d="M46 28 L50 38 L60 42 L50 46 L46 56 L42 46 L32 42 L42 38 Z" fill="#ffffff"/>
    </svg>`;
  }

  if (itemTipo === "vp-points") {
    return `<svg viewBox="0 0 220 190" class="item-svg" xmlns="http://www.w3.org/2000/svg">
      <defs>
        <linearGradient id="vpRed" x1="0%" y1="0%" x2="100%" y2="100%">
          <stop offset="0%" stop-color="#ff6b7a"/>
          <stop offset="50%" stop-color="#ff4655"/>
          <stop offset="100%" stop-color="#9f1239"/>
        </linearGradient>
        <filter id="vpGlow"><feDropShadow dx="0" dy="8" stdDeviation="10" flood-color="#ff4655" flood-opacity="0.8"/></filter>
      </defs>
      <g filter="url(#vpGlow)">
        <circle cx="110" cy="95" r="68" fill="#0f172a" stroke="url(#vpRed)" stroke-width="8"/>
        <circle cx="110" cy="95" r="54" fill="url(#vpRed)" opacity="0.22"/>
        <polygon points="72,62 94,62 110,104 126,62 148,62 120,132 100,132" fill="#ffffff"/>
        <rect x="64" y="138" width="92" height="24" rx="6" fill="#ff4655"/>
        <text x="110" y="155" text-anchor="middle" fill="#fff" font-family="Montserrat, Arial Black, sans-serif" font-weight="900" font-size="14" letter-spacing="2">VP POINTS</text>
      </g>
      <path d="M42 32 L46 42 L56 46 L46 50 L42 60 L38 50 L28 46 L38 42 Z" fill="#ffffff"/>
    </svg>`;
  }

  return `<svg viewBox="0 0 220 190" class="item-svg" xmlns="http://www.w3.org/2000/svg">
    <defs>
      <linearGradient id="emTop" x1="0%" y1="0%" x2="100%" y2="100%">
        <stop offset="0%" stop-color="#dcfce7"/>
        <stop offset="45%" stop-color="#22c55e"/>
        <stop offset="100%" stop-color="#15803d"/>
      </linearGradient>
      <linearGradient id="emSide" x1="0%" y1="0%" x2="0%" y2="100%">
        <stop offset="0%" stop-color="#4ade80"/>
        <stop offset="100%" stop-color="#166534"/>
      </linearGradient>
      <filter id="emGlow"><feDropShadow dx="0" dy="8" stdDeviation="10" flood-color="#22c55e" flood-opacity="0.8"/></filter>
    </defs>
    <g filter="url(#emGlow)">
      <g transform="translate(10,46) scale(0.58) rotate(-18 60 60)">
        <polygon points="36,10 84,10 112,46 84,116 36,116 8,46" fill="url(#emSide)" stroke="#bbf7d0" stroke-width="3.5"/>
        <polygon points="44,28 76,28 92,50 76,96 44,96 28,50" fill="url(#emTop)"/>
      </g>
      <g transform="translate(132,52) scale(0.56) rotate(18 60 60)">
        <polygon points="36,10 84,10 112,46 84,116 36,116 8,46" fill="url(#emSide)" stroke="#bbf7d0" stroke-width="3.5"/>
        <polygon points="44,28 76,28 92,50 76,96 44,96 28,50" fill="url(#emTop)"/>
      </g>
      <g transform="translate(46,12) scale(1.16)">
        <polygon points="36,10 84,10 112,48 84,118 36,118 8,48" fill="url(#emSide)" stroke="#ffffff" stroke-width="3"/>
        <polygon points="45,28 75,28 92,52 75,98 45,98 28,52" fill="url(#emTop)"/>
        <polygon points="36,10 84,10 75,28 45,28" fill="#ffffff" opacity="0.72"/>
      </g>
    </g>
    <path d="M44 26 L48 38 L60 42 L48 46 L44 58 L40 46 L28 42 L40 38 Z" fill="#ffffff"/>
    <path d="M174 34 L177 42 L185 45 L177 48 L174 56 L171 48 L163 45 L171 42 Z" fill="#bbf7d0"/>
  </svg>`;
}

function barraWebRecargas(dominio, promo, paquete) {
  return `
  <div class="web-recharge-bar">
    <div class="wrb-left">
      <span class="wrb-dots"><i></i><i></i><i></i></span>
      <span class="wrb-url">🔒 https://${escHtml(dominio.toLowerCase())}</span>
    </div>
    <div class="wrb-right">
      <span class="wrb-tag">⚡ RECARGA ONLINE: ${escHtml(paquete)}</span>
    </div>
  </div>`;
}

function widgetItemRecarga(promo, paquete, itemCustomDataUri, estilo = "badge") {
  return `
  <div class="item-widget item-widget-${estilo}">
    <div class="iw-glow"></div>
    <div class="iw-art">${svgItemRecargable(promo.itemTipo, itemCustomDataUri)}</div>
    <div class="iw-info">
      <div class="iw-kicker">RECARGA DIRECTA POR ID</div>
      <div class="iw-pack">${escHtml(paquete)}</div>
      <div class="iw-status"><span class="iw-dot"></span>ACREDITACIÓN INMEDIATA</div>
    </div>
  </div>`;
}

function headerLimpio(promo, logoDataUri) {
  return `
  <div class="pro-header">
    <div class="ph-game">
      <span class="ph-store-pill">TIENDA DE RECARGAS</span>
      <span class="ph-game-name">${escHtml(promo.marcaJuego)}</span>
    </div>
    <div class="ph-brand">
      ${logoDataUri ? `<img src="${logoDataUri}" class="ph-logo" />` : ""}
      <div class="ph-brand-txt"><span>SCORPION</span>GAMING</div>
    </div>
  </div>`;
}

function footerMinimalista(dominio) {
  return `
  <div class="pro-footer">
    <div class="pf-domain">🌐 ${escHtml(dominio)}</div>
    <div class="pf-payments">
      <span class="pf-binance">
        <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
          <path d="M12 2L7.5 6.5L9.3 8.3L12 5.6L14.7 8.3L16.5 6.5L12 2ZM4.5 9.5L2.7 11.3L4.5 13.1L6.3 11.3L4.5 9.5ZM12 8.4L8.4 12L12 15.6L15.6 12L12 8.4ZM19.5 9.5L17.7 11.3L19.5 13.1L21.3 11.3L19.5 9.5ZM12 18.4L9.3 15.7L7.5 17.5L12 22L16.5 17.5L14.7 15.7L12 18.4Z"/>
        </svg>
        BINANCE
      </span>
      <span class="pf-sep">|</span>
      <span class="pf-pm">pago móvil</span>
    </div>
  </div>`;
}

// ======================================================
// 9. LAS 5 PLANTILLAS (IMAGEN DEL JUEGO + ÍTEM 3D + WEB RECARGAS)
// ======================================================
function construirHtmlFlyer(
  promo,
  diseno,
  oferta,
  paquete,
  gameArtDataUri,
  logoDataUri,
  itemCustomDataUri,
  esVertical = false
) {
  const dominio = CONFIG.webUrl
    .replace(/^https?:\/\//, "")
    .replace(/\/$/, "")
    .replace(/^www\./i, "")
    .toUpperCase();
  const acento = promo.acento || "#00ff88";
  const acento2 = promo.acento2 || "#facc15";

  const bgAmbient = gameArtDataUri
    ? `<div class="bg-ambient" style="background-image:url('${gameArtDataUri}');"></div>`
    : `<div class="bg-ambient bg-fallback"></div>`;

  const imgPos = esVertical ? "center 22%" : "center center";

  const cssBase = `
    @import url('https://fonts.googleapis.com/css2?family=Anton&family=Montserrat:ital,wght@0,700;0,800;0,900;1,900&family=Russo+One&display=swap');
    * { box-sizing: border-box; margin: 0; padding: 0; }
    :root {
      --acento: ${acento};
      --acento2: ${acento2};
      --red: #f43f5e;
      --dark: #070a10;
    }
    body {
      width: 1080px; height: 1080px; overflow: hidden;
      background: var(--dark); color: #ffffff;
      font-family: 'Montserrat', Arial, sans-serif;
    }
    .canvas {
      position: relative; width: 1080px; height: 1080px; overflow: hidden;
      background: var(--dark);
    }
    .bg-ambient {
      position: absolute; inset: 0; z-index: 0;
      background-size: cover; background-position: center;
      transform: scale(1.18);
      filter: blur(26px) brightness(0.26) saturate(1.65);
    }
    .bg-ambient.bg-fallback {
      background:
        radial-gradient(circle at 25% 30%, rgba(244,63,94,0.32), transparent 52%),
        radial-gradient(circle at 75% 70%, rgba(0,255,136,0.22), transparent 52%),
        #070a10;
      filter: none; transform: none;
    }
    .bg-grid {
      position: absolute; inset: 0; z-index: 1; pointer-events: none;
      background-image:
        linear-gradient(rgba(255,255,255,0.035) 1px, transparent 1px),
        linear-gradient(90deg, rgba(255,255,255,0.035) 1px, transparent 1px);
      background-size: 46px 46px;
    }
    .bg-vignette {
      position: absolute; inset: 0; z-index: 2; pointer-events: none;
      background: linear-gradient(180deg, rgba(7,10,16,0.90) 0%, rgba(7,10,16,0.35) 35%, rgba(7,10,16,0.42) 65%, rgba(7,10,16,0.96) 100%);
    }
    .pro-header {
      position: relative; z-index: 5;
      display: flex; justify-content: space-between; align-items: center; width: 100%;
    }
    .ph-game { display: flex; align-items: center; gap: 12px; }
    .ph-store-pill {
      background: rgba(244,63,94,0.2); border: 1.5px solid #f43f5e;
      color: #fda4af; font-size: 12px; font-weight: 900; letter-spacing: 2px;
      padding: 5px 12px; border-radius: 999px;
    }
    .ph-game-name {
      font-family: 'Russo One', sans-serif;
      font-size: 23px; letter-spacing: 2.5px; font-style: italic; color: #fff;
      text-shadow: 0 3px 14px rgba(0,0,0,0.9);
    }
    .ph-brand { display: flex; align-items: center; gap: 9px; }
    .ph-logo {
      width: 42px; height: 42px; object-fit: cover; border-radius: 10px;
      mix-blend-mode: lighten; filter: drop-shadow(0 0 10px rgba(244,63,94,0.65));
    }
    .ph-brand-txt {
      font-family: 'Russo One', sans-serif;
      font-size: 19px; letter-spacing: 1.5px; color: #fff;
    }
    .ph-brand-txt span { color: var(--acento); margin-right: 4px; }
    .web-recharge-bar {
      width: 100%; display: flex; justify-content: space-between; align-items: center;
      background: rgba(11, 16, 29, 0.92);
      border: 1.5px solid rgba(255,255,255,0.16);
      border-radius: 14px; padding: 10px 18px;
      box-shadow: 0 10px 28px rgba(0,0,0,0.65);
    }
    .wrb-left { display: flex; align-items: center; gap: 12px; }
    .wrb-dots { display: inline-flex; gap: 6px; }
    .wrb-dots i { width: 10px; height: 10px; border-radius: 50%; display: block; background: #ef4444; }
    .wrb-dots i:nth-child(2) { background: #facc15; }
    .wrb-dots i:nth-child(3) { background: #22c55e; }
    .wrb-url {
      font-size: 16px; font-weight: 800; letter-spacing: 0.6px; color: #e2e8f0;
      background: rgba(255,255,255,0.06); padding: 4px 14px; border-radius: 999px;
    }
    .wrb-tag {
      background: var(--acento); color: #05090e;
      font-size: 14px; font-weight: 900; letter-spacing: 1px;
      padding: 6px 14px; border-radius: 8px;
    }
    .item-widget {
      position: relative; display: inline-flex; align-items: center; gap: 14px;
      background: rgba(9, 13, 24, 0.92);
      border: 2px solid var(--acento);
      border-radius: 22px; padding: 12px 24px 12px 16px;
      box-shadow: 0 18px 46px rgba(0,0,0,0.88), 0 0 32px rgba(0,255,136,0.22);
      backdrop-filter: blur(10px);
    }
    .iw-glow {
      position: absolute; left: 16px; top: 50%; transform: translateY(-50%);
      width: 110px; height: 110px; border-radius: 50%;
      background: radial-gradient(circle, var(--acento) 0%, transparent 70%);
      opacity: 0.28; pointer-events: none;
    }
    .iw-art { position: relative; z-index: 2; width: 124px; height: 108px; flex-shrink: 0; display: flex; align-items: center; justify-content: center; }
    .item-svg { width: 124px; height: 108px; overflow: visible; }
    .item-custom-img { max-width: 118px; max-height: 104px; object-fit: contain; filter: drop-shadow(0 8px 18px rgba(0,0,0,0.8)); }
    .iw-info { position: relative; z-index: 2; text-align: left; }
    .iw-kicker { font-size: 12px; font-weight: 900; letter-spacing: 2px; color: #94a3b8; }
    .iw-pack {
      font-family: 'Russo One', sans-serif;
      font-size: 34px; line-height: 1.05; letter-spacing: 1px; color: var(--acento);
      text-shadow: 0 4px 16px rgba(0,0,0,0.9); margin-top: 2px;
    }
    .iw-status {
      display: inline-flex; align-items: center; gap: 7px;
      font-size: 13px; font-weight: 900; letter-spacing: 1.2px; color: #f8fafc; margin-top: 5px;
    }
    .iw-dot { width: 8px; height: 8px; border-radius: 50%; background: #4ade80; box-shadow: 0 0 10px #4ade80; }
    .pro-footer {
      position: relative; z-index: 5; width: 100%;
      display: flex; justify-content: space-between; align-items: center;
      padding-top: 10px; border-top: 1px solid rgba(255,255,255,0.12);
    }
    .pf-domain {
      font-weight: 900; font-size: 22px; letter-spacing: 2px; color: #ffffff;
      text-shadow: 0 3px 14px rgba(0,0,0,0.95);
    }
    .pf-payments {
      display: flex; align-items: center; gap: 12px;
      color: #ffffff; font-weight: 800; font-size: 19px;
    }
    .pf-binance { display: inline-flex; align-items: center; gap: 6px; font-size: 17px; letter-spacing: 1.5px; }
    .pf-sep { opacity: 0.4; font-weight: 400; font-size: 24px; }
    .pf-pm { font-weight: 800; text-transform: lowercase; font-size: 21px; }
    .f-wide { font-family: 'Russo One', 'Montserrat', sans-serif; }
    .f-tall { font-family: 'Anton', 'Impact', sans-serif; }
  `;

  // 1. VITRINA-WEB
  if (diseno === "vitrina-web") {
    const s1 = sizePorLargo(`${oferta.h1} ${oferta.h2}`, 86);
    return `<!DOCTYPE html><html lang="es"><head><meta charset="UTF-8" /><style>
      ${cssBase}
      .wrap {
        position: relative; z-index: 4; width: 100%; height: 100%;
        padding: 30px 44px 28px;
        display: flex; flex-direction: column; justify-content: space-between; gap: 16px;
      }
      .hero-head { text-align: center; }
      .hh-title {
        font-size: ${s1}px; line-height: 0.96; letter-spacing: 2px; color: #fff;
        text-shadow: 0 8px 28px rgba(0,0,0,0.92);
      }
      .hh-title span { color: var(--acento); }
      .hh-sub { font-size: 18px; font-weight: 800; letter-spacing: 2.5px; color: #cbd5e1; margin-top: 6px; }
      .browser-stage {
        position: relative; flex: 1; display: flex; flex-direction: column;
        background: #0b1120; border: 2px solid rgba(255,255,255,0.2);
        border-radius: 22px; overflow: hidden;
        box-shadow: 0 26px 65px rgba(0,0,0,0.9), 0 0 42px rgba(0,255,136,0.18);
      }
      .browser-top {
        display: flex; justify-content: space-between; align-items: center;
        background: #111827; padding: 10px 18px; border-bottom: 1px solid rgba(255,255,255,0.1);
      }
      .game-viewport { position: relative; flex: 1; overflow: hidden; background: #090d16; }
      .game-photo {
        width: 100%; height: 100%; object-fit: cover; object-position: ${imgPos};
        filter: contrast(1.06) saturate(1.12);
      }
      .game-fade {
        position: absolute; inset: 0;
        background: linear-gradient(180deg, rgba(7,10,16,0.08) 0%, rgba(7,10,16,0.04) 48%, rgba(7,10,16,0.88) 100%);
      }
      .game-badge-tl {
        position: absolute; top: 16px; left: 18px; z-index: 3;
        background: rgba(7,10,16,0.85); border: 1.5px solid var(--acento);
        color: var(--acento); font-size: 14px; font-weight: 900; letter-spacing: 2px;
        padding: 6px 14px; border-radius: 999px;
      }
      .item-anchor {
        position: absolute; left: 22px; right: 22px; bottom: 18px; z-index: 4;
        display: flex; justify-content: space-between; align-items: flex-end; gap: 14px;
      }
      .buy-cta-btn {
        background: linear-gradient(90deg, #e11d48, #f43f5e);
        color: #fff; font-weight: 900; font-size: 18px; letter-spacing: 1.5px;
        padding: 16px 24px; border-radius: 14px; white-space: nowrap;
        box-shadow: 0 10px 28px rgba(244,63,94,0.55);
      }
      .meta-strip { display: flex; justify-content: center; align-items: center; gap: 36px; }
      .mc { text-align: center; }
      .mk { font-size: 13px; font-weight: 800; letter-spacing: 2px; color: #94a3b8; }
      .mv { font-size: 20px; font-weight: 900; color: var(--acento); margin-top: 2px; }
      .md { width: 2px; height: 34px; background: rgba(255,255,255,0.2); }
    </style></head><body>
      <div class="canvas">
        ${bgAmbient}
        <div class="bg-grid"></div>
        <div class="bg-vignette"></div>
        <div class="wrap">
          ${headerLimpio(promo, logoDataUri)}
          <div class="hero-head">
            <div class="hh-title f-wide">${escHtml(oferta.h1)} <span>${escHtml(oferta.h2)}</span></div>
            <div class="hh-sub">${escHtml(oferta.sub)}</div>
          </div>

          <div class="browser-stage">
            <div class="browser-top">
              <div class="wrb-left">
                <span class="wrb-dots"><i></i><i></i><i></i></span>
                <span class="wrb-url">🔒 https://${escHtml(dominio.toLowerCase())}/${escHtml(promo.id)}</span>
              </div>
              <span class="wrb-tag">⚡ RECARGA ONLINE</span>
            </div>
            <div class="game-viewport">
              ${gameArtDataUri ? `<img src="${gameArtDataUri}" class="game-photo" />` : ""}
              <div class="game-fade"></div>
              <div class="game-badge-tl">🎮 ${escHtml(promo.marcaJuego)}</div>
              <div class="item-anchor">
                ${widgetItemRecarga(promo, paquete, itemCustomDataUri, "vitrina")}
                <div class="buy-cta-btn">RECARGAR YA ↗</div>
              </div>
            </div>
          </div>

          <div class="meta-strip">
            <div class="mc"><div class="mk">${escHtml(oferta.c1k)}</div><div class="mv">${escHtml(oferta.c1v)}</div></div>
            <div class="md"></div>
            <div class="mc"><div class="mk">${escHtml(oferta.c2k)}</div><div class="mv">${escHtml(oferta.c2v)}</div></div>
            <div class="md"></div>
            <div class="mc"><div class="mk">${escHtml(oferta.c3k)}</div><div class="mv">${escHtml(oferta.c3v)}</div></div>
          </div>

          ${footerMinimalista(dominio)}
        </div>
      </div>
    </body></html>`;
  }

  // 2. POSTER-PACK
  if (diseno === "poster-pack") {
    const s1 = sizePorLargo(oferta.h1, 118);
    const s2 = sizePorLargo(oferta.h2, 68);
    return `<!DOCTYPE html><html lang="es"><head><meta charset="UTF-8" /><style>
      ${cssBase}
      .full-game {
        position: absolute; inset: 0; z-index: 0;
        background-size: cover; background-position: ${imgPos};
        ${gameArtDataUri ? `background-image:url('${gameArtDataUri}');` : ""}
        filter: contrast(1.06) saturate(1.14);
      }
      .fade-tb {
        position: absolute; inset: 0; z-index: 2;
        background: linear-gradient(180deg,
          rgba(7,10,16,0.92) 0%, rgba(7,10,16,0.48) 25%,
          rgba(7,10,16,0.06) 44%, rgba(7,10,16,0.16) 58%,
          rgba(7,10,16,0.90) 78%, rgba(7,10,16,0.98) 100%);
      }
      .wrap {
        position: relative; z-index: 4; width: 100%; height: 100%;
        padding: 32px 46px 28px;
        display: flex; flex-direction: column; justify-content: space-between;
      }
      .top-hero { text-align: center; margin-top: 8px; }
      .h-big {
        font-size: ${s1}px; line-height: 0.9; letter-spacing: 2px;
        color: var(--acento); text-shadow: 0 8px 28px rgba(0,0,0,0.95);
      }
      .h-sub {
        font-size: ${s2}px; line-height: 1.02; letter-spacing: 3px; color: #ffffff;
        text-shadow: 0 6px 22px rgba(0,0,0,0.95); margin-top: 4px;
      }
      .bot-pack { display: flex; flex-direction: column; align-items: center; gap: 16px; }
      .bp-row { width: 100%; display: flex; justify-content: center; }
      .bp-frase {
        font-size: 20px; font-weight: 900; letter-spacing: 1.8px; color: #f8fafc;
        text-align: center; text-shadow: 0 4px 16px rgba(0,0,0,0.95);
      }
    </style></head><body>
      <div class="canvas">
        <div class="full-game"></div>
        <div class="fade-tb"></div>
        <div class="wrap">
          <div>
            ${headerLimpio(promo, logoDataUri)}
            <div class="top-hero">
              <div class="h-big f-wide">${escHtml(oferta.h1)}</div>
              <div class="h-sub f-wide">${escHtml(oferta.h2)}</div>
            </div>
          </div>

          <div class="bot-pack">
            <div class="bp-row">
              ${widgetItemRecarga(promo, paquete, itemCustomDataUri, "hero")}
            </div>
            <div class="bp-frase">${escHtml(oferta.frase)}</div>
            ${barraWebRecargas(dominio, promo, paquete)}
            ${footerMinimalista(dominio)}
          </div>
        </div>
      </div>
    </body></html>`;
  }

  // 3. ESCENA-RECARGA
  if (diseno === "escena-recarga") {
    const s1 = sizePorLargo(promo.marcaJuego, 88);
    return `<!DOCTYPE html><html lang="es"><head><meta charset="UTF-8" /><style>
      ${cssBase}
      .wrap {
        position: relative; z-index: 4; width: 100%; height: 100%;
        padding: 30px 44px 28px;
        display: flex; flex-direction: column; justify-content: space-between; gap: 16px;
      }
      .title-row { display: flex; justify-content: space-between; align-items: flex-end; gap: 16px; }
      .tr-kicker { font-size: 16px; font-weight: 900; letter-spacing: 3px; color: var(--acento); }
      .tr-main {
        font-size: ${s1}px; line-height: 0.92; letter-spacing: 2px; color: #fff;
        text-shadow: 0 8px 26px rgba(0,0,0,0.92);
      }
      .tr-badge {
        background: var(--acento); color: #05090e;
        font-family: 'Russo One', sans-serif; font-size: 24px; letter-spacing: 1px;
        padding: 12px 22px; border-radius: 14px; white-space: nowrap;
        box-shadow: 0 10px 28px rgba(0,0,0,0.65);
      }
      .center-showcase { position: relative; flex: 1; display: flex; align-items: center; }
      .game-card-main {
        width: 74%; height: 100%; border-radius: 26px; overflow: hidden;
        border: 3px solid rgba(255,255,255,0.22); position: relative;
        box-shadow: 0 24px 60px rgba(0,0,0,0.88);
      }
      .game-card-main img { width: 100%; height: 100%; object-fit: cover; object-position: ${imgPos}; }
      .game-card-main::after {
        content: ""; position: absolute; inset: 0;
        background: linear-gradient(90deg, transparent 55%, rgba(7,10,16,0.72) 100%);
      }
      .item-side-card {
        position: absolute; right: 0; width: 340px;
        background: linear-gradient(160deg, rgba(16,24,43,0.97), rgba(7,10,16,0.98));
        border: 2.5px solid var(--acento); border-radius: 26px;
        padding: 24px 22px; text-align: center;
        box-shadow: 0 24px 60px rgba(0,0,0,0.92), 0 0 38px rgba(0,255,136,0.24);
        display: flex; flex-direction: column; align-items: center; gap: 10px;
      }
      .isc-art { width: 185px; height: 155px; display: flex; align-items: center; justify-content: center; }
      .isc-art .item-svg { width: 185px; height: 155px; }
      .isc-art .item-custom-img { max-width: 175px; max-height: 150px; }
      .isc-label { font-size: 13px; font-weight: 900; letter-spacing: 2.5px; color: #94a3b8; }
      .isc-pack { font-family: 'Russo One', sans-serif; font-size: 34px; line-height: 1.04; color: var(--acento); }
      .isc-id {
        width: 100%; background: rgba(255,255,255,0.06); border: 1px solid rgba(255,255,255,0.15);
        border-radius: 10px; padding: 8px 12px; font-size: 14px; font-weight: 800; color: #e2e8f0;
      }
      .isc-btn {
        width: 100%; background: linear-gradient(90deg, #e11d48, #f43f5e);
        border-radius: 12px; padding: 12px; font-weight: 900; font-size: 16px; letter-spacing: 1.5px; color: #fff;
      }
    </style></head><body>
      <div class="canvas">
        ${bgAmbient}
        <div class="bg-grid"></div>
        <div class="bg-vignette"></div>
        <div class="wrap">
          ${headerLimpio(promo, logoDataUri)}
          <div class="title-row">
            <div>
              <div class="tr-kicker">⚡ PÁGINA OFICIAL DE RECARGAS</div>
              <div class="tr-main f-tall">${escHtml(promo.marcaJuego)}</div>
            </div>
            <div class="tr-badge">${escHtml(oferta.h1)} ${escHtml(oferta.h2)}</div>
          </div>

          <div class="center-showcase">
            <div class="game-card-main">
              ${gameArtDataUri ? `<img src="${gameArtDataUri}" />` : ""}
            </div>
            <div class="item-side-card">
              <div class="isc-label">ÍTEM EN STOCK HOY</div>
              <div class="isc-art">${svgItemRecargable(promo.itemTipo, itemCustomDataUri)}</div>
              <div class="isc-pack">${escHtml(paquete)}</div>
              <div class="isc-id">🎮 ID de Jugador • Entrega en Segundos</div>
              <div class="isc-btn">RECARGAR EN LA WEB ↗</div>
            </div>
          </div>

          ${barraWebRecargas(dominio, promo, paquete)}
          ${footerMinimalista(dominio)}
        </div>
      </div>
    </body></html>`;
  }

  // 4. DOBLE-IMPACTO
  if (diseno === "doble-impacto") {
    const s1 = sizePorLargo(oferta.h1, 124);
    const s2 = sizePorLargo(oferta.h2, 92);
    return `<!DOCTYPE html><html lang="es"><head><meta charset="UTF-8" /><style>
      ${cssBase}
      .full-game {
        position: absolute; inset: 0; z-index: 0;
        background-size: cover; background-position: ${imgPos};
        ${gameArtDataUri ? `background-image:url('${gameArtDataUri}');` : ""}
        filter: contrast(1.08) saturate(1.15);
      }
      .fade-tb {
        position: absolute; inset: 0; z-index: 2;
        background: linear-gradient(180deg,
          rgba(7,10,16,0.90) 0%, rgba(7,10,16,0.36) 27%,
          rgba(7,10,16,0.04) 48%, rgba(7,10,16,0.16) 62%,
          rgba(7,10,16,0.90) 82%, rgba(7,10,16,0.98) 100%);
      }
      .wrap {
        position: relative; z-index: 4; width: 100%; height: 100%;
        padding: 32px 46px 28px;
        display: flex; flex-direction: column; justify-content: space-between;
      }
      .top-left-hero { margin-top: 6px; }
      .hl-1 {
        font-size: ${s1}px; line-height: 0.88; letter-spacing: 1px; color: var(--acento);
        text-shadow: 0 10px 30px rgba(0,0,0,0.92);
      }
      .hl-2 {
        font-size: ${s2}px; line-height: 0.92; letter-spacing: 1px; color: #fff;
        text-shadow: 0 10px 30px rgba(0,0,0,0.95);
      }
      .floating-item-corner {
        position: absolute; right: 44px; top: 380px; z-index: 5;
        display: flex; flex-direction: column; align-items: center;
        background: rgba(7,10,16,0.88); border: 2px solid var(--acento);
        border-radius: 24px; padding: 14px 18px;
        box-shadow: 0 20px 50px rgba(0,0,0,0.9), 0 0 32px rgba(0,255,136,0.22);
      }
      .fic-svg { width: 146px; height: 124px; display: flex; align-items: center; justify-content: center; }
      .fic-svg .item-svg { width: 146px; height: 124px; }
      .fic-svg .item-custom-img { max-width: 140px; max-height: 120px; }
      .fic-pack { font-family: 'Russo One', sans-serif; font-size: 24px; color: var(--acento); margin-top: 4px; }
      .fic-sub { font-size: 12px; font-weight: 900; letter-spacing: 1.5px; color: #e2e8f0; margin-top: 2px; }
      .bot-zone { display: flex; flex-direction: column; gap: 14px; }
      .bot-quote {
        font-size: 30px; font-weight: 900; line-height: 1.15; letter-spacing: 1.2px;
        color: #fff; text-shadow: 0 4px 20px rgba(0,0,0,0.98); max-width: 720px;
      }
      .bot-quote span { color: var(--acento); }
    </style></head><body>
      <div class="canvas">
        <div class="full-game"></div>
        <div class="fade-tb"></div>
        <div class="floating-item-corner">
          <div class="fic-svg">${svgItemRecargable(promo.itemTipo, itemCustomDataUri)}</div>
          <div class="fic-pack">${escHtml(paquete)}</div>
          <div class="fic-sub">⚡ RECARGA POR ID</div>
        </div>
        <div class="wrap">
          <div>
            ${headerLimpio(promo, logoDataUri)}
            <div class="top-left-hero">
              <div class="hl-1 f-wide">${escHtml(oferta.h1)}</div>
              <div class="hl-2 f-wide">${escHtml(oferta.h2)}</div>
            </div>
          </div>

          <div class="bot-zone">
            <div class="bot-quote f-wide">
              <span>${escHtml(promo.marcaJuego)}:</span> ${escHtml(oferta.frase)}
            </div>
            ${barraWebRecargas(dominio, promo, paquete)}
            ${footerMinimalista(dominio)}
          </div>
        </div>
      </div>
    </body></html>`;
  }

  // 5. LANZAMIENTO-STORE
  const s1 = sizePorLargo(promo.marcaJuego, 96);
  return `<!DOCTYPE html><html lang="es"><head><meta charset="UTF-8" /><style>
    ${cssBase}
    .wrap {
      position: relative; z-index: 4; width: 100%; height: 100%;
      padding: 30px 44px 28px;
      display: flex; flex-direction: column; justify-content: space-between; gap: 16px;
    }
    .drop-head { text-align: center; }
    .dh-tag { font-size: 16px; font-weight: 900; letter-spacing: 4px; color: var(--acento); }
    .dh-title {
      font-size: ${s1}px; line-height: 0.92; letter-spacing: 3px; color: #fff;
      text-shadow: 0 10px 30px rgba(0,0,0,0.95); margin-top: 4px;
    }
    .pano-frame {
      position: relative; flex: 1; border-radius: 26px; overflow: hidden;
      border: 3px solid var(--acento);
      box-shadow: 0 24px 60px rgba(0,0,0,0.9), 0 0 40px rgba(0,255,136,0.2);
      background: #090d16;
    }
    .pano-frame img { width: 100%; height: 100%; object-fit: cover; object-position: ${imgPos}; }
    .pano-grad {
      position: absolute; inset: 0;
      background: linear-gradient(180deg, rgba(7,10,16,0.12) 0%, transparent 40%, rgba(7,10,16,0.92) 100%);
    }
    .pano-bottom {
      position: absolute; left: 22px; right: 22px; bottom: 18px; z-index: 4;
      display: flex; justify-content: space-between; align-items: center; gap: 16px;
    }
    .pb-h { font-size: 40px; line-height: 1; color: #fff; text-shadow: 0 4px 16px rgba(0,0,0,0.95); }
    .pb-h span { color: var(--acento); }
    .pb-s { font-size: 16px; font-weight: 800; color: #cbd5e1; margin-top: 4px; }
    .pano-item {
      display: flex; align-items: center; gap: 12px;
      background: rgba(7,10,16,0.92); border: 2px solid var(--acento);
      border-radius: 18px; padding: 10px 20px 10px 12px;
    }
    .pi-art { width: 104px; height: 90px; display: flex; align-items: center; justify-content: center; }
    .pi-art .item-svg { width: 104px; height: 90px; }
    .pi-art .item-custom-img { max-width: 98px; max-height: 86px; }
    .pi-pack { font-family: 'Russo One', sans-serif; font-size: 28px; color: var(--acento); }
    .pi-tag { font-size: 12px; font-weight: 900; letter-spacing: 1.5px; color: #fff; }
  </style></head><body>
    <div class="canvas">
      ${bgAmbient}
      <div class="bg-grid"></div>
      <div class="bg-vignette"></div>
      <div class="wrap">
        ${headerLimpio(promo, logoDataUri)}
        <div class="drop-head">
          <div class="dh-tag">⚡ RECARGAS DIRECTAS POR ID • VENEZUELA</div>
          <div class="dh-title f-tall">${escHtml(promo.marcaJuego)}</div>
        </div>

        <div class="pano-frame">
          ${gameArtDataUri ? `<img src="${gameArtDataUri}" />` : ""}
          <div class="pano-grad"></div>
          <div class="pano-bottom">
            <div>
              <div class="pb-h f-wide">${escHtml(oferta.h1)} <span>${escHtml(oferta.h2)}</span></div>
              <div class="pb-s">${escHtml(oferta.frase)}</div>
            </div>
            <div class="pano-item">
              <div class="pi-art">${svgItemRecargable(promo.itemTipo, itemCustomDataUri)}</div>
              <div>
                <div class="pi-pack">${escHtml(paquete)}</div>
                <div class="pi-tag">⚡ ENTREGA EN SEGUNDOS</div>
              </div>
            </div>
          </div>
        </div>

        ${barraWebRecargas(dominio, promo, paquete)}
        ${footerMinimalista(dominio)}
      </div>
    </div>
  </body></html>`;
}

async function renderizarFlyerConPuppeteer(html, outputPath) {
  const browser = await obtenerBrowser();
  const page = await browser.newPage();
  try {
    await page.setViewport({ width: 1080, height: 1080, deviceScaleFactor: 1 });
    await page.setContent(html, { waitUntil: "networkidle0", timeout: 22000 }).catch(() => {});
    await page.evaluate(() => document.fonts?.ready).catch(() => {});
    const pngBuffer = await page.screenshot({ type: "png" });

    await sharp(pngBuffer)
      .resize(1080, 1080)
      .toColorspace("srgb")
      .jpeg({ quality: 93, mozjpeg: true })
      .toFile(outputPath);
  } finally {
    await page.close();
  }
}

async function generarImagenJpeg(promo, diseno, oferta, paquete, promptArte, estado) {
  const filename = `${promo.id}_${diseno}_${Date.now()}.jpg`;
  const outputPath = path.join(MEDIA_DIR, filename);

  let gameArtDataUri = null;
  let esVertical = false;
  let motorUsado = `sin-arte + ${diseno}`;

  const quiereCloudflare =
    CONFIG.imageProvider === "cloudflare" ||
    (CONFIG.imageProvider === "auto" && CONFIG.cfAccountId && CONFIG.cfApiToken);

  if (quiereCloudflare) {
    try {
      const artBuffer = await generarArteCloudflareAI(promptArte);
      gameArtDataUri = `data:image/jpeg;base64,${artBuffer.toString("base64")}`;
      motorUsado = `cloudflare-ai + ${diseno}`;
    } catch (err) {
      console.warn(`[CLOUDFLARE AI] Falló, buscando fondos/artes oficiales: ${err.message}`);
    }
  } else if (CONFIG.imageProvider === "gemini") {
    try {
      const artBuffer = await generarArteGemini(promptArte);
      gameArtDataUri = `data:image/png;base64,${artBuffer.toString("base64")}`;
      motorUsado = `gemini-image + ${diseno}`;
    } catch (err) {
      console.warn(`[GEMINI IMAGE] Falló, buscando fondos/artes oficiales: ${err.message}`);
    }
  }

  // 2) Fondos locales personalizados en ./fondos/<id>/ (rotativos)
  if (!gameArtDataUri) {
    const fondosLocales = listarFondosLocales(promo.id);
    if (fondosLocales.length > 0) {
      const elegido = elegirSiguienteDeLista(fondosLocales, promo.id, estado);
      const meta = await sharp(elegido).metadata().catch(() => ({}));
      esVertical = (meta.height || 0) > (meta.width || 0);
      gameArtDataUri = archivoADataUri(elegido);
      motorUsado = `fondo-local(${path.basename(elegido)}) + ${diseno}`;
    }
  }

  // 3) Auto-descarga de 4 a 6 artes/capturas oficiales HD del juego (rotativos, gratis, sin API key)
  if (!gameArtDataUri) {
    const oficiales = await descargarEscenasOficialesJuego(promo);
    if (oficiales.length > 0) {
      const elegido = elegirSiguienteDeLista(oficiales, promo.id, estado);
      const meta = await sharp(elegido).metadata().catch(() => ({}));
      esVertical = (meta.height || 0) > (meta.width || 0);
      gameArtDataUri = archivoADataUri(elegido);
      motorUsado = `arte-oficial(${path.basename(elegido)}) + ${diseno}`;
    }
  }

  // 4) Último respaldo: portada en caché web si existiera
  if (!gameArtDataUri) {
    const cached = path.join(WEB_CACHE_DIR, `${promo.id}.png`);
    if (fs.existsSync(cached)) {
      gameArtDataUri = archivoADataUri(cached);
      motorUsado = `portada-cache + ${diseno}`;
    }
  }

  const logoPath = obtenerLogoPath();
  const logoDataUri = logoPath ? archivoADataUri(logoPath) : null;

  const itemCustomPath = obtenerItemPersonalizadoPath(promo.id);
  const itemCustomDataUri = itemCustomPath ? archivoADataUri(itemCustomPath) : null;

  const html = construirHtmlFlyer(
    promo,
    diseno,
    oferta,
    paquete,
    gameArtDataUri,
    logoDataUri,
    itemCustomDataUri,
    esVertical
  );
  await renderizarFlyerConPuppeteer(html, outputPath);

  return { filename, localPath: outputPath, motorUsado };
}

// ======================================================
// 10. PUBLICACIÓN OFICIAL EN INSTAGRAM (META API v27.0)
// ======================================================
const esperar = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function metaRequest(endpoint, options = {}) {
  const url = `${CONFIG.igApiHost}/${CONFIG.apiVersion}${endpoint}`;
  const res = await fetch(url, options);
  const data = await res.json().catch(() => ({}));

  if (!res.ok || data.error) {
    const detalle = data?.error?.message || JSON.stringify(data);
    throw new Error(`Meta API (${res.status}): ${detalle}`);
  }
  return data;
}

async function resolverIgUserId() {
  if (CONFIG.igUserId) return CONFIG.igUserId;

  const params = new URLSearchParams({
    fields: "id,username",
    access_token: CONFIG.igAccessToken,
  });
  const me = await metaRequest(`/me?${params}`);
  if (!me?.id) {
    throw new Error("No se pudo obtener IG_USER_ID automáticamente. Agrégalo a tu .env.");
  }
  CONFIG.igUserId = String(me.id);
  console.log(`[META] Cuenta detectada: @${me.username || "N/A"} (ID: ${CONFIG.igUserId})`);
  return CONFIG.igUserId;
}

async function verificarCuotaDiaria(userId) {
  const params = new URLSearchParams({
    fields: "quota_usage,config",
    access_token: CONFIG.igAccessToken,
  });

  const res = await metaRequest(`/${userId}/content_publishing_limit?${params}`);
  const info = res.data?.[0];
  const usada = info?.quota_usage ?? 0;
  const total = info?.config?.quota_total ?? 100;
  console.log(`[CUOTA] Uso actual en últimas 24h: ${usada}/${total}`);

  if (usada >= total) {
    throw new Error(`Cuota diaria alcanzada (${usada}/${total}).`);
  }
}

async function esperarContenedorListo(creationId) {
  for (let intento = 1; intento <= 12; intento++) {
    const params = new URLSearchParams({
      fields: "status_code,status",
      access_token: CONFIG.igAccessToken,
    });
    const res = await metaRequest(`/${creationId}?${params}`);
    const status = res.status_code;

    console.log(`[CONTENEDOR ${creationId}] Estado (${intento}/12): ${status}`);

    if (status === "FINISHED" || status === "PUBLISHED") return status;
    if (status === "ERROR" || status === "EXPIRED") {
      throw new Error(`Contenedor falló con estado ${status}: ${res.status || ""}`);
    }
    await esperar(5000);
  }
  throw new Error("Tiempo de espera agotado esperando que Meta procese el contenedor.");
}

async function publicarEnInstagram(imageUrl, caption) {
  const userId = await resolverIgUserId();
  await verificarCuotaDiaria(userId);

  const contenedor = await metaRequest(`/${userId}/media`, {
    method: "POST",
    body: new URLSearchParams({
      image_url: imageUrl,
      caption,
      access_token: CONFIG.igAccessToken,
    }),
  });

  const creationId = contenedor.id;
  console.log(`[META] Contenedor creado: ${creationId}`);

  const estadoContenedor = await esperarContenedorListo(creationId);
  if (estadoContenedor === "PUBLISHED") return creationId;

  const publicado = await metaRequest(`/${userId}/media_publish`, {
    method: "POST",
    body: new URLSearchParams({
      creation_id: creationId,
      access_token: CONFIG.igAccessToken,
    }),
  });

  return publicado.id;
}

// ======================================================
// 11. EJECUCIÓN DE UNA PUBLICACIÓN
// ======================================================
function limpiarImagenesLocalesAntiguas() {
  const limiteMs = 2 * 60 * 60 * 1000;
  const ahora = Date.now();
  for (const file of fs.readdirSync(MEDIA_DIR)) {
    const fullPath = path.join(MEDIA_DIR, file);
    if (ahora - fs.statSync(fullPath).mtimeMs > limiteMs) {
      fs.unlinkSync(fullPath);
    }
  }
}

export async function ejecutarPublicacion({
  dryRun = false,
  soloSubirR2 = false,
  disenoForzado = null,
  juegoForzado = null,
} = {}) {
  const { indice, promo, diseno, escenaIndex, ofertaIndex, paqueteIndex, paquete, oferta, promptArte, estado } =
    seleccionarSiguientePost({ disenoForzado, juegoForzado });

  console.log(`\n==================================================`);
  console.log(
    `[BOT] Post #${estado.totalPublicados + 1} | Juego: ${promo.juego} | Plantilla: ${diseno} | Pack: ${paquete}`
  );

  let r2KeySubida = null;

  try {
    const [caption, imagen] = await Promise.all([
      generarCaption(promo, oferta, paquete),
      generarImagenJpeg(promo, diseno, oferta, paquete, promptArte, estado),
    ]);

    console.log(`[IMAGEN] Motor: ${imagen.motorUsado}`);
    console.log(`[IMAGEN] Archivo local: ${imagen.localPath}`);
    console.log(`[CAPTION]\n${caption}\n`);

    let postId = "DRY_RUN";

    if (soloSubirR2) {
      const subido = await subirImagenAR2(imagen.localPath, imagen.filename);
      r2KeySubida = subido.key;
      postId = "TEST_R2_OK";
      console.log(`[TEST R2] ¡Subida y enlace temporal (15 min) verificados con éxito!`);
    } else if (!dryRun) {
      if (!CONFIG.igAccessToken) {
        throw new Error("Falta IG_ACCESS_TOKEN en tu .env.");
      }
      const subido = await subirImagenAR2(imagen.localPath, imagen.filename);
      r2KeySubida = subido.key;

      postId = await publicarEnInstagram(subido.publicUrl, caption);
      console.log(`[ÉXITO] Publicado en Instagram con ID: ${postId}`);

      if (CONFIG.r2DeleteAfterPublish) {
        await borrarImagenDeR2(r2KeySubida);
      }
    } else {
      console.log(`[DRY-RUN] Listo -> ./public_media/${imagen.filename}`);
    }

    if (!juegoForzado) estado.ultimoIndice = indice;
    estado.ultimosDisenos.push(diseno);
    estado.escenaPorJuego[promo.id] = escenaIndex;
    estado.ofertaPorJuego[promo.id] = ofertaIndex;
    estado.paquetePorJuego[promo.id] = paqueteIndex;
    if (!dryRun && !soloSubirR2) estado.totalPublicados += 1;
    estado.historial.push({
      fecha: new Date().toISOString(),
      juego: promo.juego,
      diseno,
      paquete,
      motorImagen: imagen.motorUsado,
      postId,
      archivo: imagen.filename,
    });
    guardarEstado(estado);
    limpiarImagenesLocalesAntiguas();

    return { ok: true, postId, juego: promo.juego, diseno, paquete };
  } catch (err) {
    console.error(`[ERROR] Falló publicación de ${promo.juego}:`, err.message);
    if (r2KeySubida && CONFIG.r2DeleteAfterPublish && !soloSubirR2) {
      await borrarImagenDeR2(r2KeySubida);
    }
    return { ok: false, error: err.message };
  }
}

// ======================================================
// 12. PLANIFICADOR DIARIO AUTOMÁTICO (5 POSTS POR DÍA)
// ======================================================
let tareasActivas = [];
let tareaReprogramacionDiaria = null;
let botIniciado = false;

function calcularHorariosDelDia(cantidad, horaInicio, horaFin) {
  const inicioMin = horaInicio * 60;
  const finMin = horaFin * 60;
  const paso = (finMin - inicioMin) / cantidad;

  const horarios = [];
  for (let i = 0; i < cantidad; i++) {
    const jitter = Math.floor(Math.random() * 15) - 7;
    let minutoDelDia = Math.round(inicioMin + paso * i + paso / 2 + jitter);
    minutoDelDia = Math.max(inicioMin, Math.min(finMin - 1, minutoDelDia));
    horarios.push({
      hora: Math.floor(minutoDelDia / 60),
      minuto: minutoDelDia % 60,
    });
  }
  return horarios;
}

export function programarDia() {
  for (const t of tareasActivas) t.stop();
  tareasActivas = [];

  const horarios = calcularHorariosDelDia(
    CONFIG.postsPerDay,
    CONFIG.startHour,
    CONFIG.endHour
  );

  console.log(`\n[CRON IG] Programadas ${horarios.length} publicaciones diarias (${CONFIG.timezone}):`);

  horarios.forEach(({ hora, minuto }, i) => {
    const hh = String(hora).padStart(2, "0");
    const mm = String(minuto).padStart(2, "0");
    console.log(`  ${String(i + 1).padStart(2, "0")}. ${hh}:${mm}`);

    const tarea = cron.schedule(
      `${minuto} ${hora} * * *`,
      () => {
        ejecutarPublicacion({ dryRun: false }).catch((err) => {
          console.error("[CRON IG] Error inesperado en publicación:", err.message);
        });
      },
      { timezone: CONFIG.timezone }
    );
    tareasActivas.push(tarea);
  });
}

// ======================================================
// 13. FUNCIÓN PARA ACTIVARLO DESDE TU index.js (SEGURO)
// ======================================================
export function iniciarBotInstagram() {
  if (botIniciado) {
    console.log("[BOT INSTAGRAM] Ya estaba activo, evitando duplicar cron.");
    return;
  }

  if ((process.env.ENABLE_IG_BOT || "true").trim().toLowerCase() === "false") {
    console.log("[BOT INSTAGRAM] Desactivado por ENABLE_IG_BOT=false en .env.");
    return;
  }

  if (!CONFIG.igAccessToken) {
    console.warn("[BOT INSTAGRAM] No iniciado: falta IG_ACCESS_TOKEN en .env.");
    return;
  }

  botIniciado = true;

  const motorActivo =
    CONFIG.cfAccountId && CONFIG.cfApiToken
      ? `Cloudflare Workers AI + Ítems 3D + Barra Web de Recargas`
      : `Artes Oficiales HD por Juego (auto-rotativos) + Ítems 3D + Barra Web de Recargas`;

  console.log(`[BOT INSTAGRAM] Host API: ${CONFIG.igApiHost} | R2 Bucket: ${CONFIG.r2Bucket || "(sin R2_BUCKET_NAME)"}`);
  console.log(`[BOT INSTAGRAM] Modelo Gemini: ${CONFIG.textModel} | Posts/día: ${CONFIG.postsPerDay}`);
  console.log(`[BOT INSTAGRAM] Motor activo: ${motorActivo}`);

  programarDia();
  tareaReprogramacionDiaria = cron.schedule("5 0 * * *", programarDia, {
    timezone: CONFIG.timezone,
  });
  console.log("[BOT INSTAGRAM] Activo en segundo plano junto a tu servidor.");
}

export function detenerBotInstagram() {
  for (const t of tareasActivas) t.stop();
  tareasActivas = [];
  if (tareaReprogramacionDiaria) {
    tareaReprogramacionDiaria.stop();
    tareaReprogramacionDiaria = null;
  }
  botIniciado = false;
  return cerrarBrowser();
}

// ======================================================
// 14. EJECUCIÓN DIRECTA POR TERMINAL (node botinstagram.mjs)
// ======================================================
function obtenerArgValor(args, flag) {
  const idx = args.indexOf(flag);
  return idx >= 0 && args[idx + 1] && !args[idx + 1].startsWith("--") ? args[idx + 1] : null;
}

const esEjecucionDirecta =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

async function mainCLI() {
  const motorActivo =
    CONFIG.cfAccountId && CONFIG.cfApiToken
      ? `Cloudflare Workers AI + Ítems 3D + Barra Web de Recargas`
      : `Artes Oficiales HD por Juego (auto-rotativos) + Ítems 3D + Barra Web de Recargas`;

  console.log(`[BOT INSTAGRAM] Host API: ${CONFIG.igApiHost} | R2 Bucket: ${CONFIG.r2Bucket || "(sin R2_BUCKET_NAME)"}`);
  console.log(`[TEXTO] Modelo Gemini: ${CONFIG.textModel} | Posts/día: ${CONFIG.postsPerDay}`);
  console.log(`[IMAGEN] Motor activo: ${motorActivo}`);

  const args = process.argv.slice(2);
  const juegoForzado = obtenerArgValor(args, "--juego");

  if (args.includes("--test-juego")) {
    const idJuego = obtenerArgValor(args, "--test-juego") || "blood-strike";
    console.log(`\n[TEST] Generando 3 flyers distintos para "${idJuego}" en ./public_media/...`);
    for (let i = 0; i < 3; i++) {
      await ejecutarPublicacion({ dryRun: true, juegoForzado: idJuego });
    }
    await cerrarBrowser();
    process.exit(0);
  }

  if (args.includes("--test-disenos")) {
    console.log("\n[TEST] Generando las 5 plantillas en ./public_media/...");
    for (const diseno of PLANTILLAS) {
      await ejecutarPublicacion({ dryRun: true, disenoForzado: diseno, juegoForzado });
    }
    await cerrarBrowser();
    process.exit(0);
  }

  if (args.includes("--test-r2")) {
    await ejecutarPublicacion({ soloSubirR2: true, juegoForzado });
    await cerrarBrowser();
    process.exit(0);
  }

  if (args.includes("--dry-run")) {
    await ejecutarPublicacion({ dryRun: true, juegoForzado });
    await cerrarBrowser();
    process.exit(0);
  }

  if (args.includes("--ahora")) {
    await ejecutarPublicacion({ dryRun: false, juegoForzado });
    await cerrarBrowser();
    process.exit(0);
  }

  iniciarBotInstagram();
  console.log("\n[ACTIVO] Bot en espera de sus horarios programados (Ctrl+C para detener).");
}

if (esEjecucionDirecta) {
  process.on("SIGINT", async () => {
    await detenerBotInstagram();
    process.exit(0);
  });

  mainCLI().catch(async (err) => {
    console.error("[FATAL]", err.message);
    await cerrarBrowser();
    process.exit(1);
  });
}
