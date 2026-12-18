/**
 * facebook-processor.js
 * Pipeline de traitement des posts Facebook (Apify JSON)
 * Logique similaire au bot WhatsApp, adaptée pour les posts Facebook.
 */

'use strict';

const axios = require('axios');
const fs = require('fs');
const path = require('path');
const nodemailer = require('nodemailer');
const { execFile } = require('child_process');
const { promisify } = require('util');
const execFileAsync = promisify(execFile);

// ─── CONFIGURATION BUNNY STREAM (Vidéos) ────────────────────────────────────
const BUNNY_STREAM_LIBRARY_ID = process.env.BUNNY_STREAM_LIBRARY_ID;
const BUNNY_STREAM_API_KEY = process.env.BUNNY_STREAM_API_KEY;
const BUNNY_STREAM_PULL_ZONE = process.env.BUNNY_STREAM_PULL_ZONE;

// --- CONFIGURATION ALERTE MAIL FACEBOOK ---
const transporter = nodemailer.createTransport({
  host: process.env.MAIL_HOST || 'smtp.gmail.com',
  port: parseInt(process.env.MAIL_PORT) || 465,
  secure: true,
  auth: {
    user: process.env.MAIL_USERNAME,
    pass: process.env.MAIL_PASSWORD,
  },
});

let lastAiAlertTime = 0; // Anti-spam 1h

// ─── MOTS INTERDITS (même liste que WhatsApp) ───────────────────────────────
const FORBIDDEN_KEYWORDS = [
  'vendre', 'vente', 'parcelle', 'terrain', 'titre foncier',
  ' tf ', '\ntf\n', 'domaine',
  // Faux positifs ajoutés
  'pièces à jour', 'pieces a jour', 'état boutique', 'etat boutique',
  'guéridon', 'gueridon', 'matelas', 'galet', 'toyota', 'honda', 'ford', '$'
];

// Mots-clés indiquant qu'un client recherche un bien
const CLIENT_SEARCH_KEYWORDS = [
  'recherche', 'cherche', 'besoin'
];


/**
 * Normalise le texte (unicode stylisé → ASCII, accents → base, minuscules)
 */
function normalizeText(text) {
  if (!text) return '';
  const result = Array.from(text).map(char => {
    const cp = char.codePointAt(0);
    if (cp >= 0x1D400 && cp <= 0x1D7FF) {
      if (cp >= 0x1D400 && cp <= 0x1D419) return String.fromCodePoint(cp - 0x1D400 + 0x41);
      if (cp >= 0x1D41A && cp <= 0x1D433) return String.fromCodePoint(cp - 0x1D41A + 0x61);
      if (cp >= 0x1D434 && cp <= 0x1D44D) return String.fromCodePoint(cp - 0x1D434 + 0x41);
      if (cp >= 0x1D44E && cp <= 0x1D467) return String.fromCodePoint(cp - 0x1D44E + 0x61);
      if (cp >= 0x1D7CE && cp <= 0x1D7D7) return String.fromCodePoint(cp - 0x1D7CE + 0x30);
    }
    return char;
  }).join('');
  return result.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// Les annonceurs écrivent fréquemment les quartiers selon la prononciation.
// Chaque valeur est le nom canonique transmis à NestJS, qui le résout ensuite
// avec son référentiel géographique complet. Cette liste est volontairement
// courte et explicite : elle évite de créer un bien dans un mauvais quartier.
const LOCATION_ALIASES = Object.freeze({
  avotourou: 'akpakpa avotrou',
  avotouro: 'akpakpa avotrou',
  avotrou: 'akpakpa avotrou',
});

function levenshteinDistance(left, right) {
  const source = String(left || '');
  const target = String(right || '');
  if (source === target) return 0;
  if (!source.length) return target.length;
  if (!target.length) return source.length;

  let previous = Array.from({ length: target.length + 1 }, (_, index) => index);
  for (let sourceIndex = 1; sourceIndex <= source.length; sourceIndex++) {
    const current = [sourceIndex];
    for (let targetIndex = 1; targetIndex <= target.length; targetIndex++) {
      current[targetIndex] = Math.min(
        current[targetIndex - 1] + 1,
        previous[targetIndex] + 1,
        previous[targetIndex - 1] + (source[sourceIndex - 1] === target[targetIndex - 1] ? 0 : 1),
      );
    }
    previous = current;
  }
  return previous[target.length];
}

/**
 * Retourne une localisation exploitable sans deviner : d'abord une occurrence
 * exacte, puis un alias connu, enfin une faute de frappe proche d'un mot de
 * quartier long. NestJS garde le dernier mot et valide avec son référentiel.
 */
function extractLocationHint(text) {
  const normalizedText = normalizeText(text).replace(/\s+/g, ' ').trim();
  if (!normalizedText) return null;

  try {
    const locations = require('./locations_dict.json');
    for (const location of locations) {
      const normalizedLocation = normalizeText(location).replace(/\s+/g, ' ').trim();
      if (normalizedLocation && new RegExp(`\\b${escapeRegExp(normalizedLocation)}\\b`, 'i').test(normalizedText)) {
        return location;
      }
    }

    for (const [alias, canonicalLocation] of Object.entries(LOCATION_ALIASES)) {
      if (new RegExp(`\\b${escapeRegExp(alias)}\\b`, 'i').test(normalizedText)) {
        return canonicalLocation;
      }
    }

    // Dernier filet de sécurité pour "avotourou"/"avotrou" et les fautes
    // comparables. Le seuil est volontairement strict et ne s'applique qu'aux
    // mots d'au moins 7 lettres, afin de ne pas confondre deux quartiers courts.
    const messageWords = [...new Set(normalizedText.match(/[a-z]{7,}/g) || [])];
    const knownWords = [...new Set(locations
      .flatMap(location => normalizeText(location).match(/[a-z]{7,}/g) || []))];
    for (const messageWord of messageWords) {
      const candidates = knownWords.filter((knownWord) => {
        const maxDistance = messageWord.length >= 9 && knownWord.length >= 7 ? 2 : 1;
        return levenshteinDistance(messageWord, knownWord) <= maxDistance;
      });
      if (candidates.length === 1) return candidates[0];
    }
  } catch (error) {
    console.warn(`⚠️ [Localisation] Dictionnaire indisponible: ${error.message}`);
  }

  return null;
}

/**
 * Vérifie si le texte est du bruit en s'assurant qu'il contient
 * au moins un mot-clé du vocabulaire immobilier.
 */
function isNoiseBeforeAI(text) {
  if (!text || text.trim() === '') return true;
  const normalizedText = normalizeText(text);
  const realEstateRegex = /(chambre|salon|appartement|villa|loyer|louer|location|caution|avance|boutique|bureau|magasin|studio|piece|sanitaire|wcd|entree coucher)/;
  return !realEstateRegex.test(normalizedText);
}

/**
 * Vérifie si le texte est une location journalière (Nuitée)
 */
function isDailyRentalBeforeAI(text) {
  if (!text) return false;
  const normalizedText = normalizeText(text);
  const dailyRegex = /(nuitée|nuitee|par nuit|\/nuit|journalière|journaliere|par jour|\/jour)/;
  return dailyRegex.test(normalizedText);
}

/**
 * Vérifie si le texte contient un mot interdit
 */
function containsForbiddenKeyword(text) {
  const normalized = normalizeText(text);
  return FORBIDDEN_KEYWORDS.find(kw => normalized.includes(kw)) || null;
}

// Même lecture que l'API (LOCAPAY-NEST-JS, import-manager-phone.util.ts) : un numéro béninois
// devient 01XXXXXXXX, l'ancien format à 8 chiffres reçoit le préfixe 01.
function normalizePhone(value) {
  if (typeof value !== 'string') return null;
  const input = value.normalize('NFKC').trim();
  if (!/^\+?\d[\d\s().-]*$/.test(input)) return null;
  let digits = input.replace(/\D/g, '');
  const international = input.startsWith('+') || digits.startsWith('00');
  if (digits.startsWith('00')) digits = digits.slice(2);
  if (digits.startsWith('229') && (international || [11, 13].includes(digits.length))) {
    digits = digits.slice(3);
  } else if (international) {
    return /^[1-9]\d{7,14}$/.test(digits) ? digits : null;
  }
  if (/^01[4-9]\d{7}$/.test(digits)) return digits;
  if (/^[4-9]\d{7}$/.test(digits)) return `01${digits}`;
  return null;
}

// "01 95 14 86 53 01 65 12 79 92" : deux numéros collés par des espaces.
function splitPhoneRun(run) {
  const parts = run.trim().split(/\s+/);
  if (parts.length < 2 || parts.length > 30) return [];
  const memo = new Map();
  function read(start) {
    if (start === parts.length) return [];
    if (memo.has(start)) return memo.get(start);
    let result = null;
    for (let end = start + 1; end <= parts.length; end++) {
      const value = parts.slice(start, end).join(' ');
      if (value.replace(/\D/g, '').length > 17) break;
      const phone = normalizePhone(value);
      if (!phone) continue;
      const rest = read(end);
      if (!rest) continue;
      result = [phone, ...rest];
      break;
    }
    memo.set(start, result);
    return result;
  }
  return read(0) || [];
}

/** Tous les numéros du texte, normalisés (01XXXXXXXX pour le Bénin), sans doublon. */
function extractPhones(text) {
  if (!text || typeof text !== 'string') return [];
  // NFKC : chiffres stylisés (𝟎𝟏 𝟗𝟓…) → chiffres ASCII. Un "+" entre deux chiffres est un
  // espace encodé (texte copié depuis une URL : "00229+01+97+73+73+30"), tout comme un "+"
  // devant un numéro local ("Appel+0196778187") : seul "+229…" / "+33…" est un indicatif.
  const normalized = text.normalize('NFKC')
    .replace(/(\d)\+(?=\d)/g, '$1 ')
    .replace(/\+(?=0[1-9])/g, ' ');
  const phones = [];
  for (const match of normalized.matchAll(/\+?\d(?:[\d\t .()-]*\d)?/g)) {
    const run = match[0];
    const before = normalized.slice(0, match.index).split('\n').pop() || '';
    const after = normalized.slice(match.index + run.length);
    // Montants : "65 000 000 F", "loyer : 90 000 000"
    if (/^\s*(?:FCFA|CFA|F\b|francs?\b|mille\b|millions?\b|€|\$)/i.test(after)) continue;
    if (/(?:loyer|prix|montant|caution|visite|visiter|compteurs?|conteurs?)\s*[:=]?\s*$/i.test(before)) continue;
    const phone = normalizePhone(run);
    const found = phone ? [phone] : splitPhoneRun(run);
    for (const p of found) if (!phones.includes(p)) phones.push(p);
  }
  return phones;
}

/**
 * Extrait le premier numéro de téléphone du texte, normalisé (01XXXXXXXX pour le Bénin), ou null.
 * Lit aussi "90 63 39 69" (ancien format espacé) et les chiffres stylisés.
 */
function extractPhone(text) {
  return extractPhones(text)[0] || null;
}

/**
 * Parse le timestamp relatif Facebook ("1m", "13m", "1h", "2h", "1d")
 * et retourne une date absolue à partir de scrapedAt
 */
function parseRelativeTimestamp(scrapedAt, timestamp) {
  const base = new Date(scrapedAt);
  const fallback = Number.isNaN(base.getTime()) ? new Date() : base;
  if (!timestamp || typeof timestamp !== 'string') return fallback;

  const value = timestamp.trim();
  const absolute = new Date(value);
  // L'extension CRACKED renvoie souvent une date ISO/SQL, pas seulement \"2h\".
  if (/^\d{4}-\d{2}-\d{2}/.test(value) && !Number.isNaN(absolute.getTime())) return absolute;

  const match = value.match(/^(\d+)\s*(m|h|d|s)$/i);
  if (!match) return fallback;

  const val = parseInt(match[1], 10);
  const unit = match[2].toLowerCase();
  const msMap = { s: 1000, m: 60000, h: 3600000, d: 86400000 };
  return new Date(fallback.getTime() - val * (msMap[unit] || 0));
}

/**
 * Extrait l'ID du groupe Facebook depuis postUrl ou postId
 * ex: /groups/450499635714727/posts/... → "450499635714727"
 */
function extractGroupId(post) {
  const url = post.postUrl || post.postId || '';
  const match = url.match(/\/groups\/(\d+)/);
  return match ? match[1] : null;
}

/**
 * Télécharge une image depuis une URL et retourne le buffer base64
 * Retourne null si échec (URL expirée, erreur réseau, etc.)
 */
async function downloadImageAsBase64(url, timeoutMs = 15000) {
  try {
    const response = await axios.get(url, {
      responseType: 'arraybuffer',
      timeout: timeoutMs,
      headers: {
        'User-Agent': 'Mozilla/5.0 (compatible; Locapay-Bot/1.0)',
      },
    });

    const mimeType = response.headers['content-type'] || 'image/jpeg';
    const extension = mimeType.split('/')[1]?.split(';')[0] || 'jpg';
    const data = Buffer.from(response.data).toString('base64');

    return { data, mimeType, extension };
  } catch (err) {
    console.warn(`⚠️ [Facebook] Échec téléchargement image: ${url.substring(0, 80)}... — ${err.message}`);
    return null;
  }
}

/**
 * Date d'expiration d'un lien fbcdn signé : le paramètre oe= est un timestamp Unix en hexadécimal.
 * @returns {Date|null}
 */
function fbcdnExpiresAt(url) {
  try {
    const oe = new URL(url).searchParams.get('oe');
    if (!oe || !/^[0-9a-f]+$/i.test(oe)) return null;
    return new Date(parseInt(oe, 16) * 1000);
  } catch {
    return null;
  }
}

/**
 * Récupère le lien MP4 direct (fbcdn) d'une vidéo/reel Facebook, sans rien télécharger ni
 * stocker : l'appli lit la vidéo chez Facebook. Le lien expire au bout de ~4 jours (oe=),
 * soit la durée de vie d'un bien Facebook. Remplace l'ancien téléchargement + Bunny Stream.
 * @param {string} videoUrl - URL Facebook de la vidéo/reel (video_url de facebook_posts)
 * @returns {Promise<{url: string, mimeType: string, expiresAt: string|null}|null>}
 */
async function resolveFacebookVideo(videoUrl) {
  if (!videoUrl || !videoUrl.includes('facebook.com')) {
    console.warn(`⚠️ [Facebook Video] URL invalide: ${videoUrl}`);
    return null;
  }

  try {
    // execFile (pas de shell) : l'URL ne peut pas injecter de commande. Formats progressifs Facebook (hd/sd :
    // image ET son dans un seul MP4), sinon -g renverrait deux liens DASH séparés (vidéo muette).
    const { stdout } = await execFileAsync('yt-dlp', [
      '-g', '-f', 'hd/sd/best[vcodec!=none][acodec!=none]', '--no-warnings', '--no-update', '--socket-timeout', '30', videoUrl,
    ], { timeout: 90000 });
    const url = stdout.split('\n').map(line => line.trim()).find(line => /^https:\/\//.test(line));
    if (!url) {
      console.warn(`⚠️ [Facebook Video] Aucun lien direct pour ${videoUrl.substring(0, 60)}`);
      return null;
    }
    const expires = fbcdnExpiresAt(url);
    if (expires && expires.getTime() < Date.now() + 60 * 60 * 1000) {
      console.warn(`⚠️ [Facebook Video] Lien déjà (presque) expiré pour ${videoUrl.substring(0, 60)}`);
      return null;
    }
    console.log(`✅ [Facebook Video] Lien direct obtenu (expire ${expires ? expires.toISOString() : 'inconnu'})`);
    return { url, mimeType: 'video/mp4', expiresAt: expires ? expires.toISOString() : null };
  } catch (err) {
    console.error(`❌ [Facebook Video] Erreur yt-dlp: ${err.message.split('\n')[0]}`);
    return null;
  }
}

/**
 * Upload une vidéo sur Bunny Stream
 * @param {Buffer} buffer - Contenu de la vidéo
 * @param {string} title - Titre de la vidéo
 * @returns {Promise<{videoId: string, videoUrl: string}|null>} - ID et URL de la vidéo ou null si échec
 */
async function uploadToBunnyStream(buffer, title) {
  if (!BUNNY_STREAM_LIBRARY_ID || !BUNNY_STREAM_API_KEY) {
    console.error('❌ [Bunny Stream] Credentials manquants dans .env');
    return null;
  }

  let videoId = null;
  try {
    console.log(`📤 [Bunny Stream] Création de la vidéo "${title}"...`);

    // 1. Créer la vidéo dans Bunny Stream
    const createResponse = await axios.post(
      `https://video.bunnycdn.com/library/${BUNNY_STREAM_LIBRARY_ID}/videos`,
      { title },
      {
        headers: {
          'AccessKey': BUNNY_STREAM_API_KEY,
          'Content-Type': 'application/json',
          'Accept': 'application/json',
        },
        timeout: 30000,
      }
    );

    videoId = createResponse.data.guid;
    console.log(`✅ [Bunny Stream] Vidéo créée avec ID: ${videoId}`);

    // 2. Upload le contenu de la vidéo
    console.log(`📤 [Bunny Stream] Upload du contenu (${(buffer.length / (1024 * 1024)).toFixed(2)} MB)...`);

    await axios.put(
      `https://video.bunnycdn.com/library/${BUNNY_STREAM_LIBRARY_ID}/videos/${videoId}`,
      buffer,
      {
        headers: {
          'AccessKey': BUNNY_STREAM_API_KEY,
          'Content-Type': 'application/octet-stream',
        },
        timeout: 300000, // 5 minutes pour l'upload
        maxContentLength: Infinity,
        maxBodyLength: Infinity,
      }
    );

    console.log(`✅ [Bunny Stream] Upload terminé pour ${videoId}`);

    // 3. Construire l'URL de lecture
    // Format: https://video.bunnycdn.com/play/{libraryId}/{videoId}
    const videoUrl = `https://video.bunnycdn.com/play/${BUNNY_STREAM_LIBRARY_ID}/${videoId}`;

    return { videoId, videoUrl };
  } catch (err) {
    console.error(`❌ [Bunny Stream] Erreur upload: ${err.response?.data?.message || err.message}`);
    // Une vidéo créée mais non envoyée ne doit pas rester orpheline dans Bunny.
    // L'appel est volontairement sans échec bloquant : le fichier local est gardé
    // afin que le worker puisse reprendre l'annonce plus tard.
    if (videoId) {
      await deleteBunnyStreamVideo(videoId);
    }
    return null;
  }
}

/**
 * Supprime une vidéo qui n'est référencée par aucun bien (échec d'upload ou
 * annonce expirée). Ne jamais appeler ceci pour une vidéo d'un bien créé.
 */
async function deleteBunnyStreamVideo(videoId) {
  if (!videoId || !BUNNY_STREAM_LIBRARY_ID || !BUNNY_STREAM_API_KEY) return false;

  try {
    await axios.delete(
      `https://video.bunnycdn.com/library/${BUNNY_STREAM_LIBRARY_ID}/videos/${videoId}`,
      {
        headers: { 'AccessKey': BUNNY_STREAM_API_KEY },
        timeout: 30000,
      }
    );
    console.log(`🗑️ [Bunny Stream] Vidéo orpheline supprimée : ${videoId}`);
    return true;
  } catch (err) {
    console.error(`⚠️ [Bunny Stream] Suppression impossible pour ${videoId}: ${err.response?.data?.message || err.message}`);
    return false;
  }
}


/**
 * Appel OpenRouter (DeepSeek) pour extraction des données du post
 * (même prompt que le bot WhatsApp, adapté Facebook)
 */
async function extractPropertyDataWithAI(description) {
  const OPENROUTER_API_KEY = process.env.OPENROUTER_API_KEY;
  const AI_MODEL = process.env.AI_MODEL || 'deepseek/deepseek-v4-flash';

  if (!OPENROUTER_API_KEY) {
    console.error('❌ [Facebook] OPENROUTER_API_KEY manquante');
    return null;
  }

  // Normalisation des prix avant envoi (gestion de "mille", "milles", "mil", "k")
  const normalized = (description || '').replace(/(\d+)[.,]?(\d*)\s*(milles?|mil|k)\b/gi, (_, int, dec, unit) => {
    return String(Math.round(parseFloat(int + (dec ? '.' + dec : '')) * 1000));
  });

  const prompt = `
Tu es un expert en analyse immobilière. Analyse la description suivante et extrait les informations selon les champs spécifiés (JSON uniquement).

⚠️ RÈGLES CRITIQUES :
1. NE JAMAIS INVENTER d'informations. Si une info n'est pas mentionnée, retourne null.
2. PRIORITÉ TYPE : Si un texte mentionne un usage commercial (boutique, magasin, ou bureau), ce type est PRIORITAIRE.
3. TYPES : "Magasin" -> STORE, "Boutique" -> SHOP, "Bureau" -> OFFICE.
4. TÉLÉPHONE : Extrait le numéro de téléphone du propriétaire/agent du texte dans "manager_phone". Format: chiffres uniquement.
5. to_sell : true uniquement si c'est une VENTE (parcelle, terrain, titre foncier). Sinon false.
6. CLASSIFICATION DE L'INTENTION ("intent") :
   - "CLIENT_DEMAND" : L'auteur du message recherche activement un bien immobilier (ex: "Je cherche une chambre salon...", "Besoin d'un appartement...").
   - "OFFER" : Le message propose/offre un bien immobilier (ex: "Chambre disponible...", "Si vous cherchez une chambre à louer écrivez-moi...").
   - "NOISE" : Le message est du bruit, hors-sujet, ou n'a aucun rapport avec l'immobilier.
7. TARIFICATION JOURNALIÈRE (PRIORITÉ ABSOLUE) : Si l'annonce mentionne une location à la nuitée, par nuit, par jour, "court séjour", "meublé courte durée", "location journalière", ou tout prix exprimé par nuit/jour (ex: "25000/nuit", "15000 la nuit", "35000/j"), alors :
   - Retourne "tarification": "DAILY"
   - Retourne "intent": "NOISE"
   Ces biens sont STRICTEMENT REFUSÉS sur la plateforme. Ne les traite pas comme des offres valides.

🎯 CHAMPS À EXTRAIRE :
- "intent": "CLIENT_DEMAND|OFFER|NOISE"
- "type": "HOUSE|APARTMENT|STUDIO|VILLA|SHOP|STORE|BUILDING|OFFICE"
- "to_sell": false (location uniquement)
- "rent_price": nombre (prix en FCFA) ou null
- "localisation": quartier et points de repère exacts
- "number_living_rooms": nombre de salons
- "number_rooms": nombre de chambres
- "tarification": "MONTHLY|DAILY"
- "sanitary": "YES" ou "NO"
- "manager_phone": numéro extrait du texte ou null
- "description": la description originale

Texte à analyser : "${normalized}"
`;

  // Fonction interne pour faire un appel API
  const doApiCall = () => axios.post('https://openrouter.ai/api/v1/chat/completions', {
    model: AI_MODEL,
    messages: [
      { role: 'system', content: 'Tu es un expert en analyse immobilière. Réponds uniquement en JSON valide sans bloc markdown.' },
      { role: 'user', content: prompt },
    ],
    response_format: { type: 'json_object' },
  }, {
    headers: {
      'Authorization': `Bearer ${OPENROUTER_API_KEY}`,
      'Content-Type': 'application/json',
      'HTTP-Referer': 'http://localhost:3000',
      'X-Title': 'LocaPay Scraper'
    },
    timeout: 45000,
  });

  try {
    let response;
    try {
      response = await doApiCall();
    } catch (firstErr) {
      // Si c'est une erreur 429 (rate limit), on attend 10s et on réessaie UNE fois
      if (firstErr.response?.status === 429) {
        console.warn(`⚠️ [Facebook] Erreur 429 détectée. Pause de 10s avant retry...`);
        await new Promise(r => setTimeout(r, 10000));
        response = await doApiCall(); // 2ème tentative
      } else {
        throw firstErr; // Autre erreur → on laisse le catch principal gérer
      }
    }

    const content = response.data.choices[0].message.content.trim();
    return JSON.parse(content);
  } catch (err) {
    const status = err.response?.status;
    if (status === 401 || status === 429 || status === 402) {
      console.error(`❌ [Facebook] Erreur OpenRouter AI FATALE (${status}):`, err.message);

      const now = Date.now();
      if (now - lastAiAlertTime > 3600000) { // 1h
        let reason = "L'API OpenRouter est bloquée. Raison inconnue.";
        if (status === 429) {
          reason = "Blocage temporaire : Trop de requêtes envoyées en même temps (Erreur 429 - Rate Limit). Le système a juste besoin de ralentir un peu.";
        } else if (status === 402 || (err.response?.data?.error?.message && err.response.data.error.message.toLowerCase().includes('credit'))) {
          reason = "Blocage financier : Vous n'avez plus d'argent / de crédits sur votre compte OpenRouter (Erreur 402). Vous devez recharger votre compte.";
        } else if (status === 401) {
          reason = "Blocage d'accès : La clé API OpenRouter est invalide (Erreur 401).";
        }

        try {
          transporter.sendMail({
            from: `"WhatsApp Bot Alert" <${process.env.MAIL_USERNAME}>`,
            to: 'adjilan2403@gmail.com, agossadourin@gmail.com',
            subject: `⚠️ ALERTE BOT : OpenRouter AI bloqué (Facebook)`,
            text: `Une erreur est survenue sur le traitement Facebook.\n\n${reason}\n\nDate : ${new Date().toLocaleString()}`,
          }).catch(e => console.error("Échec mail:", e.message));
          console.log(`✅ [Facebook] Alerte mail envoyée avec succès.`);
          lastAiAlertTime = now;
        } catch (e) { }
      }
      throw new Error('OPENROUTER_QUOTA_EXCEEDED');
    }
    console.error('❌ [Facebook] Erreur OpenRouter AI:', err.message);
    return null;
  }
}

/**
 * Extraction déterministe (Regex) locale pour remplacer l'IA
 */
function extractPropertyDataDeterministic(text) {
    const textLower = normalizeText(text).replace(/\s+/g, ' ');

    const result = {
        intent: 'OFFER', // par défaut
        type: 'APARTMENT',
        to_sell: false,
        rent_price: null,
        number_living_rooms: 0,
        number_rooms: 0,
        tarification: 'MONTHLY',
        sanitary: 'YES',
        localisation: null,
        description: text
    };

    if (CLIENT_SEARCH_KEYWORDS.some(kw => textLower.includes(kw))) {
        result.intent = 'CLIENT_DEMAND';
    }

    // LOYER
    const rentPatterns = [
        /(?:loyer|prix).*?(?::|\.|est de|=|-|\s)*(\d{1,2})\s*millions?\s*(\d{1,3})?(?:\s*mille)?/i,
        /(?:loyer|prix|mensualite)[a-z\s]*(?::|\.|est de|=|-|\s)+(?:(?:~.*?~\s*)?|(?:\d{2,7}[f\s~]*\s*)*)(\d{1,3}(?:[.\s]\d{3})+|\d{4,7})\s*(?:f\b|fr|fcfa|cfa|francs|mille|k\b|mil|(?=\s|$|conditions|avance))/i,
        /(\d{1,3}(?:[.\s]\d{3})+|\d{4,7})\s*(?:f\b|fr|fcfa|cfa|francs|mille|k\b|mil)?\s*(?:\/|par\s+)mois/i,
        /(?:à|de)\s+(\d{1,3}(?:[.\s]\d{3})+|\d{4,7})\s*(?:f\b|fr|fcfa|cfa|francs|mille|k\b|mil)/i,
        /(\d{2,3}(?:[.\s]\d{3})*|\d+)\s*(?:mille|milles|k\b|mil)\s*(?:f\b|fr|fcfa|cfa|francs)?/i,
        /(\d{1,3}(?:[.\s]\d{3})+|\d{4,7})\s*(?:f\b|fr|fcfa|cfa|francs)/i,
        /(?:loyer)\s*(?::|\.|est de|=|-|\s)*(\d{1,3}(?:[.\s]\d{3})+|\d{4,7})/i,
        /(?:de)\s+(\d{1,3}(?:[.\s]\d{3})+)\b/i,
        /(\d{2,4}(?:[.\s]\d{3})+)\b/i
    ];
    for (const pat of rentPatterns) {
        const match = textLower.match(pat);
        if (match) {
            let val;
            if (pat.toString().includes('million')) {
                let m = parseInt(match[1]);
                let k = match[2] ? parseInt(match[2].padEnd(3, '0')) : 0;
                val = m * 1000000 + k * 1000;
            } else {
                let valStr = match[1].replace(/[.\s]/g, '');
                val = parseInt(valStr, 10);
                if (val < 1000 && val >= 10 && /(?:mille|milles|k|mil)/i.test(match[0])) val *= 1000;
                if (val < 1000 && val >= 10 && !/(?:mille|milles|k|mil)/i.test(match[0])) val *= 1000; 
            }
            if (val >= 5000 && val <= 5000000) { result.rent_price = val; break; }
        }
    }

    if (/(?:boutique|magasin)/i.test(textLower)) {
        result.type = 'STORE'; result.number_rooms = 1; result.number_living_rooms = 0;
    } else if (/(?:bureau)/i.test(textLower)) {
        result.type = 'OFFICE'; result.number_rooms = 1; result.number_living_rooms = 0;
    } else if (/(?:villa|maison basse)/i.test(textLower)) {
        result.type = 'VILLA';
    } else if (/(?:studio|entree\s*couche)/i.test(textLower)) {
        result.type = 'STUDIO'; result.number_rooms = 1; result.number_living_rooms = 0;
    } else {
        const roomMatch = textLower.match(/(?:(0?\d+|un|une|deux|trois|quatre|cinq|six|sept|huit)\s*)?(?:chambres?|pieces?)\s*(?:sanitaires?\s*)?(?:ordinaires?\s*)?(?:et\s*|\+?\s*|,?\s*)?(?:(0?\d+|un|une|deux|trois|quatre|cinq|six)\s*)?salons?/i);
        if (roomMatch) {
            const wordToNum = { 'un': 1, 'une': 1, 'deux': 2, 'trois': 3, 'quatre': 4, 'cinq': 5, 'six': 6, 'sept': 7, 'huit': 8 };
            result.number_rooms = parseInt(roomMatch[1], 10) || wordToNum[roomMatch[1]?.trim()] || 1;
            result.number_living_rooms = parseInt(roomMatch[2], 10) || wordToNum[roomMatch[2]?.trim()] || 1;
        } else if (/(?:chambre)/i.test(textLower)) {
            result.number_rooms = 1; result.number_living_rooms = 0;
        } else if (/(?:appartement)/i.test(textLower)) {
             result.number_rooms = 1; result.number_living_rooms = 1;
        }
    }

    // fallback pieces si pas trouvé
    if (result.number_rooms === 0 && result.number_living_rooms === 0 && /(?:(un|une|deux|trois|quatre|cinq|six|0?\d+)\s*)pieces?/i.test(textLower)) {
        const pMatch = textLower.match(/(?:(un|une|deux|trois|quatre|cinq|six|0?\d+)\s*)pieces?/i);
        const wordToNum = { 'un': 1, 'une': 1, 'deux': 2, 'trois': 3, 'quatre': 4, 'cinq': 5, 'six': 6 };
        let num = parseInt(pMatch[1]) || wordToNum[pMatch[1]] || 1;
        result.number_rooms = num; result.number_living_rooms = 0;
    }

    if (/(?:sanitaire|douche|wc|toilette|wcd)/i.test(textLower)) result.sanitary = 'YES';
    else result.sanitary = 'NO';

    result.localisation = extractLocationHint(textLower);

    return result;
}

/**
 * Traite un post Facebook unique :
 * 1. Filtre (mots interdits, pas de média)
 * 2. Télécharge les images
 * 3. Extrait le téléphone (regex → IA)
 * 4. Appelle NestJS /create-from-facebook
 * 5. Met à jour la DB
 *
 * @param {object} post       - Ligne de la table facebook_posts
 * @param {object} db         - Pool PostgreSQL
 * @param {object} groupInfo  - { group_url, group_name }
 * @returns {{ success: boolean, propertyId?: number, error?: string }}
 */
async function processFacebookPost(post, db, groupInfo) {
  const postId = post.post_id;

  try {
    // Règle métier : une annonce Facebook de plus de 24 h ne doit jamais
    // devenir un bien, y compris lorsqu'elle attendait dans la file.
    const postTime = post.estimated_post_at || post.scraped_at;
    if (postTime && Date.now() - new Date(postTime).getTime() > 24 * 60 * 60 * 1000) {
      await db.query(
        `UPDATE facebook_posts
         SET is_noise = TRUE,
             analysis_error = 'Bien de plus de 24h',
             updated_at = NOW()
         WHERE post_id = $1`,
        [postId],
      );
      console.log(`🚫 [Facebook] Post ${postId} → noise (plus de 24h d'ancienneté)`);
      return { success: false, error: 'Bien de plus de 24h' };
    }

    // ── 1. Filtre mots interdits ────────────────────────────────────────────
    const forbiddenKw = containsForbiddenKeyword(post.text);
    if (forbiddenKw) {
      await db.query(
        `UPDATE facebook_posts SET is_noise = TRUE, analysis_error = $1, updated_at = NOW() WHERE post_id = $2`,
        [`Mot interdit: "${forbiddenKw}"`, postId]
      );
      console.log(`🚫 [Facebook] Post ${postId} → noise (mot interdit: "${forbiddenKw}")`);
      return { success: false, error: `Mot interdit: "${forbiddenKw}"` };
    }

    // ── 1.5 Filtre Heuristique Immobilier (Absence de mots-clés) ────────────
    if (isNoiseBeforeAI(post.text)) {
      await db.query(
        `UPDATE facebook_posts SET is_noise = TRUE, analysis_error = 'Classé comme bruit avant IA (Vocabulaire manquant)', updated_at = NOW() WHERE post_id = $1`,
        [postId]
      );
      console.log(`🚫 [Facebook] Post ${postId} → noise (Classé comme bruit avant IA - Vocabulaire manquant)`);
      return { success: false, error: 'Classé comme bruit avant IA (Vocabulaire manquant)' };
    }

    // ── 1.6 Filtre Location Journalière (Nuitée) ────────────
    if (isDailyRentalBeforeAI(post.text)) {
      await db.query(
        `UPDATE facebook_posts SET is_noise = TRUE, analysis_error = 'Location journalière (DAILY) non acceptée', updated_at = NOW() WHERE post_id = $1`,
        [postId]
      );
      console.log(`🚫 [Facebook] Post ${postId} → noise (Location journalière détectée avant IA)`);
      return { success: false, error: 'Location journalière (DAILY) non acceptée' };
    }

    // ── 2. Filtre absence de média ──────────────────────────────────────────
    const imageUrls = Array.isArray(post.image_urls) ? post.image_urls : JSON.parse(post.image_urls || '[]');
    const hasVideo = post.video_url && post.video_url.trim() !== '';
    const hasSearchKeywords = CLIENT_SEARCH_KEYWORDS.some(kw => normalizeText(post.text).includes(kw));


    // ── 3. Extraction du téléphone (regex d'abord) ─────────────────────────
    let managerPhone = extractPhone(post.text);
    console.log(`📞 [Facebook] Post ${postId} — téléphone regex: ${managerPhone || 'non trouvé'}`);

    // ── 3.5 Détection de doublons via NestJS (Anti-coûts IA & Bande passante) ──
    if (managerPhone) {
      const nestUrl = process.env.NESTJS_FACEBOOK_URL
        || process.env.NESTJS_API_URL?.replace('create-from-whatsapp', 'create-from-facebook')
        || 'http://nestjs_app:8000/properties/create-from-facebook';
      const checkUrl = nestUrl.replace('/create-from-facebook', '/check-duplicate');

      try {
        console.log(`🔍 [Facebook] Vérification des doublons pour post ${postId}...`);
        const dupResponse = await axios.post(checkUrl, {
          description_original: post.text,
          manager_phone: managerPhone
        }, { timeout: 15000 });

        if (dupResponse.data && dupResponse.data.exists) {
          const existingId = dupResponse.data.propertyId;
          console.log(`⏭️ [Facebook] Doublon détecté (Bien #${existingId}) ! On ignore le téléchargement et l'IA.`);

          await db.query(
            `UPDATE facebook_posts 
             SET is_processed = TRUE, real_property_id = $1, analysis_error = 'Doublon ignoré avant IA', updated_at = NOW()
             WHERE post_id = $2`,
            [existingId, postId]
          );

          return { success: true, propertyId: existingId };
        }
      } catch (err) {
        console.warn(`⚠️ [Facebook] Erreur vérification doublon: ${err.message}. On continue le processus normal...`);
      }
    }

    // ── 4. Images ─────────────────────────────────────────────────────────
    // Par défaut, les photos restent chez Facebook : on envoie leurs liens fbcdn (valables
    // ~4,4 jours, la durée de vie d'un bien Facebook) et rien n'est stocké sur Bunny.
    // FACEBOOK_STORE_IMAGES=true rétablit l'ancien comportement (téléchargement + Bunny).
    const storeImages = process.env.FACEBOOK_STORE_IMAGES === 'true';
    const directImageUrls = storeImages ? [] : imageUrls.filter(url => /^https:\/\/[^/]*fbcdn\.net\//.test(url));
    const imagesBase64 = [];
    if (storeImages && imageUrls.length > 0) {
      console.log(`📸 [Facebook] Téléchargement de ${imageUrls.length} image(s) pour post ${postId}...`);
      for (const url of imageUrls) { // Toutes les images par post
        const img = await downloadImageAsBase64(url);
        if (img) imagesBase64.push(img);
      }



      console.log(`✅ [Facebook] ${imagesBase64.length}/${imageUrls.length} images téléchargées pour post ${postId}`);
    }

    // ── 4.5 Vidéo : lien MP4 direct chez Facebook (plus de stockage Bunny) ───
    const mediaUrls = [];
    if (hasVideo) {
      console.log(`🎬 [Facebook] Vidéo détectée pour post ${postId}: ${post.video_url.substring(0, 60)}...`);
      const videoResult = await resolveFacebookVideo(post.video_url);
      if (videoResult) {
        mediaUrls.push(videoResult);
      } else {
        console.warn(`⚠️ [Facebook] Pas de lien vidéo pour post ${postId} — on continue sans la vidéo`);
      }
    }

    // ── 5. Analyse : IA (OpenRouter) ou Algorithme Déterministe (Regex) ───────
    const useAI = process.env.USE_AI_FACEBOOK_EXTRACTION === 'true';
    let extractedData;

    if (useAI) {
      console.log(`🤖 [Facebook] Analyse OpenRouter pour post ${postId}...`);
      extractedData = await extractPropertyDataWithAI(post.text);
    } else {
      console.log(`⚡ [Facebook] Analyse Regex (Déterministe) pour post ${postId}...`);
      extractedData = extractPropertyDataDeterministic(post.text);
    }

    if (!extractedData) {
      await db.query(
        `UPDATE facebook_posts SET analysis_error = $1, updated_at = NOW() WHERE post_id = $2`,
        [useAI ? 'Échec analyse IA' : 'Échec analyse locale', postId]
      );
      return { success: false, error: useAI ? 'Échec analyse IA' : 'Échec analyse locale' };
    }

    const intent = extractedData.intent || 'OFFER';
    console.log(`🧠 [Facebook] Post ${postId} — intention: ${intent}`);

    if (intent === 'NOISE') {
      await db.query(
        `UPDATE facebook_posts SET is_noise = TRUE, analysis_error = 'Classé comme bruit par l''IA', updated_at = NOW() WHERE post_id = $1`,
        [postId]
      );
      return { success: false, error: 'Classé comme bruit par l\'IA' };
    }

    // Si l'IA a détecté une vente
    if (extractedData.to_sell === true) {
      await db.query(
        `UPDATE facebook_posts SET is_noise = TRUE, analysis_error = 'Bien à vendre détecté', updated_at = NOW() WHERE post_id = $1`,
        [postId]
      );
      return { success: false, error: 'Bien à vendre détecté' };
    }

    // Si le regex n'a pas trouvé le téléphone, tenter avec l'IA
    if (!managerPhone && extractedData.manager_phone) {
      const aiPhone = extractPhone(String(extractedData.manager_phone));
      if (aiPhone) {
        managerPhone = aiPhone;
        console.log(`📞 [Facebook] Post ${postId} — téléphone IA: ${managerPhone}`);
      }
    }

    // Pas de téléphone du tout → invalide
    if (!managerPhone) {
      await db.query(
        `UPDATE facebook_posts SET analysis_error = 'Numéro de téléphone introuvable', updated_at = NOW() WHERE post_id = $1`,
        [postId]
      );
      console.warn(`⚠️ [Facebook] Post ${postId} → invalide (pas de téléphone)`);
      return { success: false, error: 'Numéro de téléphone introuvable' };
    }

    // Filtrer les locations journalières (à la nuitée / par jour)
    if (extractedData.tarification === 'DAILY') {
      await db.query(
        `UPDATE facebook_posts
         SET is_noise = TRUE,
             analysis_error = 'Location journalière (DAILY) non acceptée',
             updated_at = NOW()
         WHERE post_id = $1`,
        [postId]
      );
      console.log(`🚫 [Facebook] Post ${postId} → noise (location journalière DAILY détectée)`);
      return { success: false, error: 'Location journalière (DAILY) non acceptée' };
    }

    // Si l'IA confirme que c'est une demande client
    if (intent === 'CLIENT_DEMAND') {
      await db.query(
        `UPDATE facebook_posts 
         SET is_processed = TRUE, 
             is_noise = FALSE, 
             is_client_demand = TRUE, 
             phone_extracted = $1, 
             analysis_error = NULL, 
             updated_at = NOW() 
         WHERE post_id = $2`,
        [managerPhone, postId]
      );
      console.log(`🎯 [Facebook] Post ${postId} → classé comme Demande Client par l'IA`);
      return { success: true };
    }



    // Sauvegarder le téléphone extrait
    await db.query(
      `UPDATE facebook_posts SET phone_extracted = $1, updated_at = NOW() WHERE post_id = $2`,
      [managerPhone, postId]
    );

    // --- ASSOUPLISSEMENT (Eviter les crashs NestJS pour les champs manquants) ---
    if (extractedData && extractedData.type) {
      const t = extractedData.type.toUpperCase();
      // Commerciaux / 1-pièce
      if (['STORE', 'SHOP', 'OFFICE', 'BOUTIQUE', 'MAGASIN', 'STUDIO', 'ROOM'].includes(t)) {
        if (extractedData.number_rooms === undefined || extractedData.number_rooms === null || extractedData.number_rooms === '') {
          extractedData.number_rooms = 1;
        }
        if (extractedData.number_living_rooms === undefined || extractedData.number_living_rooms === null || extractedData.number_living_rooms === '') {
          extractedData.number_living_rooms = 0;
        }
      }
      // Habitations classiques
      if (['APARTMENT', 'HOUSE', 'VILLA'].includes(t)) {
        if (extractedData.number_rooms === undefined || extractedData.number_rooms === null || extractedData.number_rooms === '') {
          extractedData.number_rooms = 1;
        }
        if (extractedData.number_living_rooms === undefined || extractedData.number_living_rooms === null || extractedData.number_living_rooms === '') {
          extractedData.number_living_rooms = 1;
        }
      }
    }

    // ── 6. Envoi à NestJS /create-from-facebook ────────────────────────────
    const nestUrl = process.env.NESTJS_FACEBOOK_URL
      || process.env.NESTJS_API_URL?.replace('create-from-whatsapp', 'create-from-facebook')
      || 'http://nestjs_app:8000/properties/create-from-facebook';

    console.log(`📤 [Facebook] Envoi à NestJS: ${imagesBase64.length + directImageUrls.length} images, ${mediaUrls.length} vidéo(s), post ${postId}...`);

    const nestResponse = await axios.post(nestUrl, {
      description: post.text,
      manager_phone: managerPhone,
      images_base64: imagesBase64,
      image_urls: directImageUrls, // Liens fbcdn directs (non stockés)
      media_urls: mediaUrls, // Liens MP4 directs fbcdn (vidéos), avec expiresAt
      user_id: process.env.LOCAPAY_BOT_USER_ID || 1,
      extracted_data: extractedData,
      // Traçabilité Facebook
      facebook_group_url: groupInfo.group_url,
      facebook_group_name: groupInfo.group_name,
      facebook_post_at: post.estimated_post_at || post.scraped_at,
      description_original: post.text,
    }, {
      timeout: 90000, // 90s (images + IA NestJS)
      maxContentLength: 100 * 1024 * 1024,
      maxBodyLength: 100 * 1024 * 1024,
    });

    const nestData = nestResponse.data?.data || nestResponse.data;

    if (nestData.success) {
      const propertyId = nestData.property_id || nestData.propertyId;
      await db.query(
        `UPDATE facebook_posts 
         SET is_processed = TRUE, real_property_id = $1, analysis_error = NULL, updated_at = NOW()
         WHERE post_id = $2`,
        [propertyId, postId]
      );
      console.log(`✅ [Facebook] Post ${postId} → Bien #${propertyId} créé avec succès`);
      return { success: true, propertyId };
    } else {
      let errMsg = nestData.error || nestData.message || 'Erreur NestJS inconnue';
      if (nestData.missingFields && Array.isArray(nestData.missingFields)) {
        const missingFieldsStr = nestData.missingFields.map(f => f.field).join(', ');
        errMsg += ` (${missingFieldsStr})`;
      }

      await db.query(
        `UPDATE facebook_posts SET analysis_error = $1, updated_at = NOW() WHERE post_id = $2`,
        [errMsg, postId]
      );
      console.warn(`❌ [Facebook] Refus NestJS pour post ${postId}: ${errMsg}`);
      return { success: false, error: errMsg };
    }

  } catch (err) {
    if (err.message === 'OPENROUTER_QUOTA_EXCEEDED') {
      console.log(`⚠️ [Facebook] Post ${postId} laissé en attente suite à erreur OpenRouter.`);
      return { success: false, fatal: true, error: 'OPENROUTER_QUOTA_EXCEEDED' };
    }

    const errMsg = err.response
      ? (err.response.data?.error || err.response.data?.message || `HTTP ${err.response.status}`)
      : err.message;

    await db.query(
      `UPDATE facebook_posts SET analysis_error = $1, updated_at = NOW() WHERE post_id = $2`,
      [errMsg, postId]
    );
    console.error(`❌ [Facebook] Erreur traitement post ${postId}:`, errMsg);
    return { success: false, error: errMsg };
  }
}

/**
 * Traite un lot borné de posts Facebook non traités.
 * Un lot court évite qu'un gros backlog conserve le verrou du cron pendant
 * des heures. Le prochain tick prendra naturellement le lot suivant.
 *
 * @param {object} db          - Pool PostgreSQL
 * @param {function} onProgress - Callback de progression optionnel
 * @returns {{ success: number, errors: number, noise: number, total: number }}
 */
async function processFacebookBatch(db, onProgress = null) {
  const batchSize = Math.max(
    1,
    Number.parseInt(process.env.FACEBOOK_PROCESSING_BATCH_SIZE || '50', 10) || 50,
  );
  const useAi = process.env.USE_AI_FACEBOOK_EXTRACTION === 'true';
  const delayMs = Math.max(
    0,
    Number.parseInt(
      process.env.FACEBOOK_PROCESSING_DELAY_MS || (useAi ? '5000' : '100'),
      10,
    ) || 0,
  );
  const { rows: posts } = await db.query(`
    SELECT fp.*, fg.group_url, fg.group_name
    FROM facebook_posts fp
    LEFT JOIN facebook_groups fg ON fp.group_id = fg.group_id
    WHERE fp.is_processed = FALSE
      AND fp.is_noise = FALSE
      AND fp.analysis_error IS NULL
      -- Ne sélectionne jamais l'historique : seuls les posts encore valides
      -- au moment du traitement peuvent créer un bien.
      AND COALESCE(fp.estimated_post_at, fp.scraped_at) >= NOW() - INTERVAL '24 hours'
    ORDER BY fp.scraped_at ASC
    LIMIT $1
  `, [batchSize]);

  if (posts.length === 0) {
    return { success: 0, errors: 0, noise: 0, total: 0 };
  }

  console.log(`🚀 [Facebook] Début du batch : ${posts.length} posts à traiter`);
  let success = 0, errors = 0, noise = 0;

  for (let i = 0; i < posts.length; i++) {
    const post = posts[i];
    const groupInfo = { group_url: post.group_url, group_name: post.group_name };

    const result = await processFacebookPost(post, db, groupInfo);

    if (result.fatal) {
      console.log('🛑 [Facebook] Arrêt immédiat du batch suite à une erreur fatale OpenRouter.');
      break;
    }

    if (result.success) success++;
    else if (post.is_noise) noise++;
    else errors++;

    if (onProgress) {
      onProgress({ type: 'progress', current: i + 1, total: posts.length, success, errors, noise });
    }

    // L'IA requiert une cadence prudente. L'extracteur déterministe local n'a
    // pas cette contrainte et doit pouvoir résorber un backlog rapidement.
    if (delayMs > 0 && i < posts.length - 1) {
      await new Promise(r => setTimeout(r, delayMs));
    }
  }

  console.log(`🏁 [Facebook] Batch terminé — Succès: ${success}, Erreurs: ${errors}, Bruit: ${noise}`);
  return { success, errors, noise, total: posts.length };
}

/**
 * Importe un tableau de posts Apify JSON dans la table facebook_posts
 * Retourne le nombre de posts insérés / ignorés (doublons)
 *
 * @param {Array}  posts - Tableau de posts du JSON Apify
 * @param {object} db    - Pool PostgreSQL
 * Le nom du groupe est auto-généré depuis le group_id du postId.
 */
async function importFacebookPosts(posts, db, explicitGroupId = null) {
  if (!Array.isArray(posts) || posts.length === 0) {
    throw new Error('Le fichier JSON ne contient aucun post valide');
  }

  let inserted = 0, duplicates = 0, noMediaNoise = 0;

  // Le curseur de scraping est mis à jour uniquement par le rapport de passage
  // reçu après l'import complet, jamais par un upload partiel.

  for (const post of posts) {
    // Validation minimale
    if (!post.postId) continue;

    const groupId = explicitGroupId || extractGroupId(post);
    const groupUrl = groupId ? `https://www.facebook.com/groups/${groupId}/` : null;
    // Nom auto-généré depuis l'ID — si le groupe existe déjà, on ne modifie pas son nom
    const autoGroupName = groupId ? `Groupe Facebook ${groupId}` : 'Groupe Facebook Inconnu';

    // Créer le groupe si inexistant. Si déjà présent, on ne touche pas au nom existant.
    if (groupId) {
      await db.query(`
        INSERT INTO facebook_groups (group_id, group_url, group_name, last_scraped_at, most_recent_post_at)
        VALUES ($1, $2, $3, NULL, NULL)
        ON CONFLICT (group_id) DO UPDATE SET
          group_url = COALESCE(facebook_groups.group_url, EXCLUDED.group_url)
      `, [groupId, groupUrl, autoGroupName]);
    }

    const imageUrls = Array.isArray(post.imageUrls) ? post.imageUrls : [];
    const videoUrl = post.videoUrl || '';
    const estimatedPostAt = parseRelativeTimestamp(post.scrapedAt, post.timestamp);

    // Détection de mots-clés de recherche
    const managerPhone = extractPhone(post.text);
    const hasSearchKeywords = CLIENT_SEARCH_KEYWORDS.some(kw => normalizeText(post.text).includes(kw));

    // Première contrainte : plus de 24h par rapport à NOW
    const now = new Date();
    const isOlderThan24h = estimatedPostAt ? (now.getTime() - estimatedPostAt.getTime() > 24 * 60 * 60 * 1000) : false;

    // Pré-filtre immédiat : pas de média (sauf si c'est une recherche) ou plus de 24h → noise dès l'import
    const forbiddenKw = containsForbiddenKeyword(post.text);
    let isNoiseOnImport = false;
    let noiseError = null;

    if (forbiddenKw) {
      isNoiseOnImport = true;
      noiseError = `Mot interdit: "${forbiddenKw}"`;
    } else if (isDailyRentalBeforeAI(post.text)) {
      isNoiseOnImport = true;
      noiseError = 'Location journalière (DAILY) non acceptée';
    } else if (isNoiseBeforeAI(post.text)) {
      isNoiseOnImport = true;
      noiseError = 'Classé comme bruit avant IA (Vocabulaire manquant)';
    } else if (hasSearchKeywords && !managerPhone) {
      isNoiseOnImport = true;
      noiseError = 'Recherche sans numéro de téléphone';

    } else if (isOlderThan24h) {
      isNoiseOnImport = true;
      noiseError = 'Bien de plus de 24h';
    }

    try {
      const result = await db.query(`
        INSERT INTO facebook_posts (
          post_id, group_id, author, text, image_urls, video_url,
          post_url, scraped_at, estimated_post_at,
          is_noise, analysis_error, is_client_demand, is_processed, phone_extracted
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
        ON CONFLICT (post_id) DO UPDATE SET
          scraped_at = EXCLUDED.scraped_at,
          estimated_post_at = EXCLUDED.estimated_post_at,
          updated_at = NOW()
        RETURNING post_id, is_processed, real_property_id, created_at
      `, [
        post.postId,
        groupId,
        post.author || null,
        post.text || null,
        JSON.stringify(imageUrls),
        videoUrl || null,
        post.postUrl || null,
        post.scrapedAt ? new Date(post.scrapedAt) : new Date(),
        estimatedPostAt,
        isNoiseOnImport,
        noiseError,
        false,
        false,
        null,
      ]);

      if (result.rowCount > 0) {
        const row = result.rows[0];
        const isUpdate = (new Date() - new Date(row.created_at)) > 2000;

        if (isUpdate) {
          duplicates++;
          if (row.is_processed && row.real_property_id) {
            triggerNestPropertyBump(row.real_property_id).catch(err => {
              console.error(`⚠️ [Facebook Bump] Échec du bump pour le bien #${row.real_property_id}:`, err.message);
            });
          }
        } else {
          inserted++;
          if (isNoiseOnImport) noMediaNoise++;
        }
      }
    } catch (err) {
      console.error(`⚠️ [Facebook] Erreur insertion post ${post.postId}:`, err.message);
    }
  }

  return { inserted, duplicates, noMediaNoise };
}

/**
 * Notifie NestJS d'un Bump pour un bien existant (Option B)
 */
async function triggerNestPropertyBump(realPropertyId) {
  const nestUrl = process.env.NESTJS_FACEBOOK_URL
    || process.env.NESTJS_API_URL?.replace('create-from-whatsapp', 'create-from-facebook')
    || 'http://nestjs_app:8000/properties/create-from-facebook';

  // Déduire l'URL de Bump à partir de l'URL NestJS Facebook
  const bumpUrl = nestUrl.replace('/create-from-facebook', `/${realPropertyId}/bump`);

  console.log(`📤 [Facebook Bump] Notification NestJS de Bump pour le bien #${realPropertyId} vers ${bumpUrl}`);

  try {
    const response = await axios.patch(bumpUrl, {}, {
      timeout: 10000,
    });
    console.log(`✅ [Facebook Bump] Bien #${realPropertyId} bumpé avec succès sur NestJS:`, response.data?.message || 'OK');
  } catch (err) {
    const errMsg = err.response ? (err.response.data?.message || `HTTP ${err.response.status}`) : err.message;
    throw new Error(errMsg);
  }
}

module.exports = {
  importFacebookPosts,
  processFacebookPost,
  processFacebookBatch,
  extractPhone,
  extractPhones,
  containsForbiddenKeyword,
  isNoiseBeforeAI,
  normalizeText,
  extractLocationHint,
  triggerNestPropertyBump,
  extractPropertyDataDeterministic,
  uploadToBunnyStream,
  deleteBunnyStreamVideo,
  resolveFacebookVideo, // Pour le backfill des vidéos
  fbcdnExpiresAt,
};
