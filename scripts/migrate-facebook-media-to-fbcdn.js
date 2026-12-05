'use strict';

// Migration ponctuelle : les biens Facebook créés avant le passage aux liens directs ont leurs
// médias sur Bunny. Pour les posts récents (liens fbcdn encore valides), on remplace ces médias
// par les liens Facebook directs, puis on supprime les copies Bunny.
//
// À lancer DANS le conteneur whatsapp-bot (Node, pg, yt-dlp et DATABASE_URL du bot y sont) :
//
//   docker compose exec -T \
//     -e LOCAPAY_DATABASE_URL="$(docker exec nestjs_app printenv DATABASE_URL)" \
//     -e BUNNY_STORAGE_ZONE_NAME="$(docker exec nestjs_app printenv BUNNY_STORAGE_ZONE_NAME)" \
//     -e BUNNY_STORAGE_ACCESS_KEY="$(docker exec nestjs_app printenv BUNNY_STORAGE_ACCESS_KEY)" \
//     -e BUNNY_STORAGE_REGION="$(docker exec nestjs_app printenv BUNNY_STORAGE_REGION)" \
//     whatsapp-bot node - [--apply] [--delete-bunny] [--since=all|2026-12-05T00:00:00+01:00] [--limit=N] \
//     < scripts/migrate-facebook-media-to-fbcdn.js
//
// Options :
//   --apply         modifie la base (sinon simulation, rien n'est modifié)
//   --delete-bunny  supprime aussi les copies Bunny. JAMAIS sur une base de dev copiée de la prod :
//                   ses galeries pointent vers les mêmes fichiers Bunny que la prod.
//   --tarification=MONTHLY  seulement les biens de cette tarification (MONTHLY, DAILY…)
//   --since=all     tous les biens actifs (défaut : posts créés depuis minuit, heure du Bénin)
//   LOCAPAY_NEST_URL  base de l'API à qui demander de vider le cache
//                   (défaut http://nestjs_app:8000/properties ; dev : http://nestjs_app_dev:3000/properties)
//
// Sécurité : un bien n'est modifié que si sa description_original correspond au texte du post
// (les real_property_id du bot sont des ids de prod, qui peuvent désigner un autre bien en dev).

const { Pool } = require('pg');
const axios = require('axios');
const { resolveFacebookVideo, fbcdnExpiresAt } = require('./facebook-processor');

const args = Object.fromEntries(process.argv.slice(2).map(arg => {
  const [key, value] = arg.replace(/^--/, '').split('=');
  return [key, value === undefined ? true : value];
}));
const APPLY = Boolean(args.apply);
const DELETE_BUNNY = Boolean(args['delete-bunny']);
const TARIFICATION = typeof args.tarification === 'string' ? args.tarification.toUpperCase() : null;
const LIMIT = args.limit ? Number(args.limit) : Infinity;
const MARGIN_MS = 6 * 60 * 60 * 1000; // un lien qui expire dans moins de 6 h n'est pas utilisé

function beninMidnight() {
  const now = new Date(Date.now() + 60 * 60 * 1000); // UTC+1
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()) - 60 * 60 * 1000);
}
const SINCE = args.since === 'all' ? null : args.since ? new Date(args.since) : beninMidnight();
const sameText = (a, b) => String(a || '').replace(/\s+/g, ' ').trim() === String(b || '').replace(/\s+/g, ' ').trim();

const isFbcdn = url => {
  try { return new URL(url).hostname.endsWith('.fbcdn.net'); } catch { return false; }
};
const usable = url => {
  const expires = fbcdnExpiresAt(url);
  return isFbcdn(url) && expires && expires.getTime() > Date.now() + MARGIN_MS;
};
const GUID = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i;
const isBunnyVideo = url => Boolean(url) && GUID.test(url)
  && /video\.bunnycdn\.com|vz-|play_|\/play\/|mediadelivery\.net|playlist\.m3u8/i.test(url);
const isVideoUrl = url => isBunnyVideo(url) || /\.(mp4|mov|webm|m4v|m3u8)(?:[?#]|$)/i.test(url || '');

/** Chemin Bunny Storage d'une photo stockée (même règle que PropertyResource.getFileUrl). */
function storagePath(url) {
  let path = url;
  if (/^https?:\/\//.test(url)) {
    try { path = new URL(url).pathname; } catch { return null; }
  }
  path = path.replace(/^\/+/, '').replace(/^upload\//, '');
  // Garde-fou : on ne supprime que les fichiers de biens.
  return path.startsWith('properties/') ? path : null;
}

async function deleteStorageFile(path) {
  const zone = process.env.BUNNY_STORAGE_ZONE_NAME;
  const key = process.env.BUNNY_STORAGE_ACCESS_KEY;
  if (!zone || !key) throw new Error('BUNNY_STORAGE_ZONE_NAME / BUNNY_STORAGE_ACCESS_KEY manquants');
  const region = process.env.BUNNY_STORAGE_REGION || 'de';
  const host = region === 'de' ? 'storage.bunnycdn.com' : `${region}.storage.bunnycdn.com`;
  await axios.delete(`https://${host}/${zone}/${path}`, {
    headers: { AccessKey: key }, timeout: 30000, validateStatus: s => (s >= 200 && s < 300) || s === 404,
  });
}

async function deleteStreamVideo(guid) {
  const library = process.env.BUNNY_STREAM_LIBRARY_ID;
  const key = process.env.BUNNY_STREAM_API_KEY;
  if (!library || !key) throw new Error('BUNNY_STREAM_LIBRARY_ID / BUNNY_STREAM_API_KEY manquants');
  await axios.delete(`https://video.bunnycdn.com/library/${library}/videos/${guid}`, {
    headers: { AccessKey: key }, timeout: 30000, validateStatus: s => (s >= 200 && s < 300) || s === 404,
  });
}

async function main() {
  if (!process.env.DATABASE_URL || !process.env.LOCAPAY_DATABASE_URL) {
    throw new Error('DATABASE_URL (bot) et LOCAPAY_DATABASE_URL (NestJS) sont requis');
  }
  const bot = new Pool({ connectionString: process.env.DATABASE_URL });
  const nest = new Pool({ connectionString: process.env.LOCAPAY_DATABASE_URL });
  console.log(`${APPLY ? '⚠️  MODE APPLY' : '🔎 SIMULATION (ajoute --apply pour modifier)'} — `
    + `${SINCE ? `posts créés depuis ${SINCE.toISOString()}` : 'tous les biens actifs'} — `
    + `copies Bunny ${DELETE_BUNNY ? 'SUPPRIMÉES' : 'conservées'} — base ${new URL(process.env.LOCAPAY_DATABASE_URL).host}`);

  // Biens Facebook actifs côté NestJS : la liste est courte (les biens sont désactivés au 4e jour).
  const { rows: active } = await nest.query(
    'SELECT "id" FROM "property" WHERE "source_facebook" = TRUE AND "is_active" = TRUE'
      + ' AND ($1::text IS NULL OR "tarification"::text = $1)', [TARIFICATION]);
  const activeIds = active.map(row => row.id);
  console.log(`${activeIds.length} bien(s) Facebook actif(s)${TARIFICATION ? ` en ${TARIFICATION}` : ''} dans la base NestJS`);

  // Un bien peut venir de plusieurs posts (doublons) : on garde le plus récent.
  const { rows: posts } = await bot.query(`
    SELECT DISTINCT ON (real_property_id) real_property_id, post_id, text, image_urls, video_url
    FROM facebook_posts
    WHERE real_property_id = ANY($2::int[]) AND ($1::timestamptz IS NULL OR created_at >= $1)
    ORDER BY real_property_id, created_at DESC`, [SINCE, activeIds]);
  console.log(`${posts.length} bien(s) actif(s) avec un post Facebook connu du bot`);

  const totals = { migrated: 0, skipped: 0, textMismatch: 0, imagesKept: 0, failed: 0, imagesReplaced: 0, videosReplaced: 0, bunnyFiles: 0, bunnyVideos: 0 };
  let done = 0;
  // Raisons détaillées des biens ignorés (--verbose : liste aussi les ids).
  const skipReasons = {};
  const skip = (id, reason) => {
    totals.skipped++;
    skipReasons[reason] = (skipReasons[reason] || 0) + 1;
    if (args.verbose) console.log(`   ⏭️ #${id} ignoré : ${reason}`);
  };

  for (const post of posts) {
    if (done >= LIMIT) break;
    const propertyId = post.real_property_id;
    try {
      const { rows: [property] } = await nest.query(
        'SELECT "id", "video_url", "source_facebook", "is_active", "description_original" FROM "property" WHERE "id" = $1', [propertyId]);
      if (!property || !property.source_facebook || !property.is_active) {
        skip(propertyId, 'bien introuvable ou inactif'); continue;
      }
      if (!sameText(property.description_original, post.text)) {
        totals.textMismatch++; continue;
      }
      const { rows: galleries } = await nest.query(
        'SELECT "id", "url" FROM "gallery" WHERE "propertyId" = $1 AND "deletedAt" IS NULL ORDER BY "id"', [propertyId]);

      const oldImages = galleries.filter(g => !isFbcdn(g.url) && !isVideoUrl(g.url));
      const oldVideoRows = galleries.filter(g => !isFbcdn(g.url) && isVideoUrl(g.url));
      const oldVideo = property.video_url && !isFbcdn(property.video_url) ? property.video_url : null;

      const rawImages = Array.isArray(post.image_urls) ? post.image_urls : JSON.parse(post.image_urls || '[]');
      const newImages = oldImages.length ? [...new Set(rawImages)].filter(usable) : [];
      let newVideo = null;
      let videoIssue = null;
      if (oldVideo && post.video_url) {
        const resolved = await resolveFacebookVideo(post.video_url);
        if (resolved && usable(resolved.url)) newVideo = resolved.url;
        else videoIssue = resolved ? "vidéo : lien Facebook trop proche de l'expiration" : "vidéo : yt-dlp n'a pas trouvé de lien";
      } else if (oldVideo) {
        videoIssue = "vidéo : le post n'a pas de lien vidéo";
      }

      // On ne remplace une catégorie que si on a de quoi la remplacer.
      // Jamais moins de photos qu'avant (photos d'enrichissement absentes du post, liens trop proches de l'expiration).
      const replaceImages = newImages.length > 0 && newImages.length >= oldImages.length;
      if (newImages.length > 0 && !replaceImages) totals.imagesKept++;
      const replaceVideo = Boolean(newVideo);
      if (!replaceImages && !replaceVideo) {
        if (!oldImages.length && !oldVideo) {
          skip(propertyId, galleries.length || property.video_url
            ? 'aucun média Bunny (déjà sur fbcdn)' : 'aucun média du tout');
          continue;
        }
        const parts = [];
        if (oldImages.length) {
          const fbcdnInPost = rawImages.filter(isFbcdn).length;
          parts.push(!rawImages.length ? "photos : le post n'a pas de photo"
            : !fbcdnInPost ? 'photos : aucun lien fbcdn dans le post'
            : !newImages.length ? 'photos : liens fbcdn expirés (ou < 6 h)'
            : 'photos : moins de liens fbcdn que de photos Bunny');
        }
        if (videoIssue) parts.push(videoIssue);
        skip(propertyId, parts.join(' + '));
        continue;
      }

      const filesToDelete = DELETE_BUNNY && replaceImages ? oldImages.map(g => storagePath(g.url)).filter(Boolean) : [];
      const videoGuid = DELETE_BUNNY && replaceVideo && isBunnyVideo(oldVideo) ? oldVideo.match(GUID)[1] : null;
      console.log(`#${propertyId} : photos ${replaceImages ? `${oldImages.length} Bunny → ${newImages.length} fbcdn` : 'inchangées'}, `
        + `vidéo ${replaceVideo ? 'Bunny → fbcdn' : 'inchangée'}`
        + (DELETE_BUNNY ? `, à supprimer chez Bunny : ${filesToDelete.length} fichier(s)${videoGuid ? ' + 1 vidéo' : ''}` : ''));

      done++;
      totals.migrated++;
      if (replaceImages) totals.imagesReplaced += newImages.length;
      if (replaceVideo) totals.videosReplaced++;
      if (!APPLY) continue;

      const client = await nest.connect();
      try {
        await client.query('BEGIN');
        if (replaceImages) {
          await client.query('DELETE FROM "gallery" WHERE "id" = ANY($1)', [oldImages.map(g => g.id)]);
          for (const url of newImages) {
            await client.query('INSERT INTO "gallery" ("url", "propertyId") VALUES ($1, $2)', [url, propertyId]);
          }
        }
        if (replaceVideo) {
          if (oldVideoRows.length) {
            await client.query('DELETE FROM "gallery" WHERE "id" = ANY($1)', [oldVideoRows.map(g => g.id)]);
          }
          await client.query('INSERT INTO "gallery" ("url", "propertyId") VALUES ($1, $2)', [newVideo, propertyId]);
          await client.query('UPDATE "property" SET "video_url" = $1 WHERE "id" = $2', [newVideo, propertyId]);
        }
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }

      // Base à jour : on peut supprimer les copies Bunny (un échec ici n'annule pas la migration).
      for (const path of filesToDelete) {
        try { await deleteStorageFile(path); totals.bunnyFiles++; } catch (err) {
          console.warn(`   ⚠️ Fichier Bunny non supprimé (${path}) : ${err.message}`);
        }
      }
      if (videoGuid) {
        try { await deleteStreamVideo(videoGuid); totals.bunnyVideos++; } catch (err) {
          console.warn(`   ⚠️ Vidéo Bunny non supprimée (${videoGuid}) : ${err.message}`);
        }
      }
    } catch (err) {
      totals.failed++;
      console.error(`❌ #${propertyId} : ${err.message}`);
    }
  }

  if (APPLY && totals.migrated > 0) {
    const nestBase = (process.env.LOCAPAY_NEST_URL || 'http://nestjs_app:8000/properties').replace(/\/+$/, '');
    try {
      await axios.post(`${nestBase}/cache/clear-all`, {}, { timeout: 30000 });
      console.log('🧹 Cache des biens NestJS vidé');
    } catch (err) {
      console.warn(`⚠️ Cache NestJS non vidé (${err.message}) : appelle POST /properties/cache/clear-all`);
    }
  }

  console.log('\nRésumé :', totals);
  if (totals.skipped) {
    console.log('\nRaisons des biens ignorés :');
    for (const [reason, count] of Object.entries(skipReasons).sort((a, b) => b[1] - a[1])) {
      console.log(`  ${String(count).padStart(5)}  ${reason}`);
    }
  }
  await bot.end();
  await nest.end();
}

main().catch(err => {
  console.error('❌', err.message);
  process.exit(1);
});
