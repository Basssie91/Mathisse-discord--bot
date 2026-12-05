// Contentmeldingen (zoals Pingcord): nieuwe YouTube- en TikTok-video's en livestreams op YouTube, Twitch, Kick en TikTok.
// /content opent een formulier (link; de rol 📡 Content wordt altijd getagd)  •  /content-lijst: overzicht en verwijderen
// Werkt zonder API-sleutels (YouTube-live is betrouwbaarder met YOUTUBE_API_KEY):
//  - YouTube: openbare RSS-feed van het kanaal; live via de YouTube Data API als er een sleutel is
//  - Twitch: decapi.me (uptime / titel / game)
//  - Kick:   openbare kanaal-API van kick.com (kan soms geblokkeerd worden)
//  - TikTok: openbare live-API en profiel-/embedpagina van tiktok.com (kan soms geblokkeerd worden)
const {
  Events, SlashCommandBuilder, EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle,
  StringSelectMenuBuilder, MessageFlags, ModalBuilder, LabelBuilder, TextInputBuilder, TextInputStyle,
} = require('discord.js');
const cfg = require('./config');
const { load, save, newId } = require('./store');

const FILE = 'content.json';
const CHECK_EVERY = 3 * 60 * 1000; // elke 3 minuten controleren
const UA = { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124 Safari/537.36', 'Accept-Language': 'nl-NL,nl;q=0.9,en;q=0.8', Cookie: 'SOCS=CAI; CONSENT=YES+1' };
const PLATFORM = {
  youtube: { label: 'YouTube', emoji: '📺', color: '#FF0000' },
  twitch: { label: 'Twitch', emoji: '🟣', color: '#9146FF' },
  kick: { label: 'Kick', emoji: '🟢', color: '#53FC18' },
  tiktok: { label: 'TikTok', emoji: '🎵', color: '#FE2C55' },
};
const RECENT = 2 * 86400e3; // video's ouder dan 2 dagen niet meer melden

const list = () => load(FILE, []);
const store = (l) => save(FILE, l);
const isAdmin = (user) => cfg.adminIds.includes(user.id);
const decode = (s) => String(s ?? '').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'");

// Fout met een duidelijke Nederlandse uitleg (wordt zo aan de beheerder getoond)
class ContentError extends Error {}
const fail = (msg) => { throw new ContentError(msg); };

async function get(url, type = 'text') {
  let res;
  try {
    res = await fetch(url, { headers: UA, redirect: 'follow', signal: AbortSignal.timeout(20000) });
  } catch (e) {
    const host = new URL(url).hostname.replace(/^www\./, '');
    if (e.name === 'TimeoutError') fail(`${host} reageert niet (na 20 seconden). Probeer het later opnieuw.`);
    fail(`${host} is niet bereikbaar (${e.cause?.code ?? e.message}).`);
  }
  if (!res.ok) {
    const err = new Error(`HTTP ${res.status}`);
    err.status = res.status;
    throw err;
  }
  if (type === 'json') {
    try { return await res.json(); } catch { fail(`${new URL(url).hostname} gaf een onverwacht antwoord (geen JSON). Mogelijk een blokkade.`); }
  }
  return res.text();
}

// Technische fout omzetten naar een uitleg die iedereen snapt
function explain(e, platform) {
  if (e instanceof ContentError) return e.message;
  const label = PLATFORM[platform]?.label ?? 'De site';
  if (e.status === 404) return `Dit ${label}-account bestaat niet (meer). Controleer de link.`;
  if (e.status === 403 || e.status === 429) return `${label} blokkeert de bot even (HTTP ${e.status}). Meestal gaat het na een tijdje vanzelf weer goed.`;
  if (e.status >= 500) return `${label} heeft zelf storing (HTTP ${e.status}). Probeer het later opnieuw.`;
  return `${label}: ${e.message}`;
}

// ---------- Link herkennen ----------
// Geeft { platform, ... } terug, of { error: 'uitleg' } als de link niet klopt
const TWITCH_RESERVED = ['directory', 'videos', 'settings', 'search', 'downloads', 'p', 'subscriptions', 'inventory', 'wallet', 'drops'];
function parseLink(input) {
  const raw = String(input ?? '').trim();
  if (!raw) return { error: 'Je hebt geen link ingevuld.' };
  if (/^@?[\w.]+$/.test(raw) && !raw.includes('.')) {
    return { error: `\`${raw}\` is geen link. Plak de hele link, bijv. \`youtube.com/@${raw.replace('@', '')}\` of \`tiktok.com/@${raw.replace('@', '')}\`.` };
  }
  let url;
  try { url = new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`); } catch { return { error: 'Dat is geen geldige link. Kopieer de link van het kanaal en plak hem hier.' }; }
  const host = url.hostname.toLowerCase().replace(/^(www|m)\./, '');
  const parts = url.pathname.split('/').filter(Boolean);

  if (['youtube.com', 'youtu.be', 'music.youtube.com'].includes(host)) {
    if (host === 'youtu.be') {
      return parts[0] ? { platform: 'youtube', url: `https://www.youtube.com/watch?v=${parts[0]}` } : { error: 'Deze YouTube-link is niet compleet.' };
    }
    const ok = parts[0]?.startsWith('@') || ['channel', 'c', 'user', 'shorts', 'live'].includes(parts[0]) && parts[1]
      || (parts[0] === 'watch' && url.searchParams.get('v'));
    if (!ok) return { error: 'Dit is wel een YouTube-link, maar niet van een kanaal. Gebruik bijv. `youtube.com/@naam` (of een link naar een video van dat kanaal).' };
    return { platform: 'youtube', url: url.href };
  }
  if (host === 'twitch.tv') {
    const h = parts[0]?.toLowerCase();
    if (!h || TWITCH_RESERVED.includes(h)) return { error: 'Dit is wel een Twitch-link, maar niet van een kanaal. Gebruik `twitch.tv/naam`.' };
    if (!/^[a-z0-9_]{3,25}$/.test(h)) return { error: `\`${parts[0]}\` is geen geldige Twitch-naam (alleen letters, cijfers en _, 3 tot 25 tekens).` };
    return { platform: 'twitch', handle: h };
  }
  if (host === 'kick.com') {
    const h = parts[0]?.toLowerCase();
    if (!h || ['categories', 'browse', 'following', 'search'].includes(h)) return { error: 'Dit is wel een Kick-link, maar niet van een kanaal. Gebruik `kick.com/naam`.' };
    if (!/^[\w-]{2,30}$/.test(h)) return { error: `\`${parts[0]}\` is geen geldige Kick-naam.` };
    return { platform: 'kick', handle: h };
  }
  if (host === 'tiktok.com') {
    const h = parts[0]?.startsWith('@') ? parts[0].slice(1).toLowerCase() : null;
    if (!h) return { error: 'Dit is wel een TikTok-link, maar niet van een account. Gebruik `tiktok.com/@naam`.' };
    if (!/^[\w.]{1,24}$/.test(h)) return { error: `\`@${h}\` is geen geldige TikTok-naam.` };
    return { platform: 'tiktok', handle: h };
  }
  if (['vm.tiktok.com', 'vt.tiktok.com'].includes(host)) return { platform: 'tiktok', shortUrl: url.href };
  return { error: 'Dat is geen YouTube-, Twitch-, Kick- of TikTok-link.' };
}

// ---------- YouTube ----------
async function youtubeFeed(channelId) {
  const xml = await get(`https://www.youtube.com/feeds/videos.xml?channel_id=${channelId}`);
  const name = decode(xml.match(/<author>\s*<name>([^<]*)<\/name>/)?.[1]);
  const entries = [...xml.matchAll(/<entry>([\s\S]*?)<\/entry>/g)].map(([, e]) => ({
    id: e.match(/<yt:videoId>([^<]+)</)?.[1],
    title: decode(e.match(/<title>([^<]*)<\/title>/)?.[1]),
    published: Date.parse(e.match(/<published>([^<]+)</)?.[1] ?? 0),
  })).filter((e) => e.id);
  return { name, entries };
}

// Staat er op een YouTube-pagina een stream die NU live is? (meerdere kenmerken, YouTube wisselt vaak van opmaak)
function pageIsLive(html) {
  if (/"isLiveNow"\s*:\s*true|\\"isLiveNow\\"\s*:\s*true/.test(html)) return true;
  // Schema.org-gegevens: een uitzending die begonnen is maar nog geen einddatum heeft
  const broadcast = /itemprop="isLiveBroadcast"\s+content="True"/i.test(html);
  const ended = /itemprop="endDate"/i.test(html);
  if (broadcast && !ended) return true;
  return /"isLive"\s*:\s*true/.test(html) && !ended;
}
const videoIdOf = (html) => html.match(/<link rel="canonical" href="https:\/\/www\.youtube\.com\/watch\?v=([\w-]{11})"/)?.[1];
const titleOf = (html) => decode(html.match(/<meta name="title" content="([^"]*)"/)?.[1]
  ?? html.match(/<title>([^<]*)<\/title>/)?.[1]?.replace(/ - YouTube$/, ''));

// ---------- YouTube Data API (officieel, betrouwbaar) ----------
// Alleen als YOUTUBE_API_KEY is ingesteld. Kost per kanaal per controle 2 "units"
// (playlistItems 1 + videos 1). Gratis limiet: 10.000 units per dag.
const ytKey = () => process.env.YOUTUBE_API_KEY?.trim() || null;
async function ytApi(path, params) {
  const url = new URL(`https://www.googleapis.com/youtube/v3/${path}`);
  for (const [k, v] of Object.entries({ ...params, key: ytKey() })) url.searchParams.set(k, v);
  let res;
  try {
    res = await fetch(url, { signal: AbortSignal.timeout(20000) });
  } catch (e) {
    fail(e.name === 'TimeoutError' ? 'De YouTube-API reageert niet (na 20 seconden).' : `De YouTube-API is niet bereikbaar (${e.cause?.code ?? e.name}).`);
  }
  const body = await res.json().catch(() => ({}));
  if (res.ok) return body;
  const reason = body.error?.errors?.[0]?.reason ?? body.error?.details?.[0]?.reason ?? '';
  if (/quota/i.test(reason)) fail('De YouTube-API-limiet voor vandaag is op (reset om 09:00 Nederlandse tijd).');
  if (/keyInvalid|API_KEY_INVALID/i.test(reason) || /API key not valid/i.test(body.error?.message ?? '')) fail('YOUTUBE_API_KEY klopt niet. Controleer de sleutel bij Bot-Hosting.');
  if (/accessNotConfigured|SERVICE_DISABLED/i.test(reason)) fail('De "YouTube Data API v3" staat nog niet aan in Google Cloud voor deze sleutel.');
  if (/playlistNotFound/i.test(reason)) return { items: [] }; // kanaal zonder video's
  fail(`De YouTube-API gaf een fout (HTTP ${res.status}${reason ? `, ${reason}` : ''}).`);
}

// Live-status via de API. ids = video's uit de feed (gratis), aangevuld met de uploads-lijst.
async function youtubeApiStatus(channelId, feedIds, debug) {
  const uploads = await ytApi('playlistItems', { part: 'contentDetails', playlistId: `UU${channelId.slice(2)}`, maxResults: 5 });
  const ids = [...new Set([...uploads.items.map((i) => i.contentDetails?.videoId), ...feedIds])].filter(Boolean).slice(0, 50);
  if (!ids.length) { debug.push('API: geen video\'s'); return { live: null, streams: new Set() }; }
  const { items } = await ytApi('videos', { part: 'snippet,liveStreamingDetails', id: ids.join(',') });
  // Een stream (bezig, gepland of afgelopen) heeft altijd liveStreamingDetails
  const streams = new Set(items.filter((v) => v.liveStreamingDetails || v.snippet?.liveBroadcastContent !== 'none').map((v) => v.id));
  const now = items.find((v) => v.snippet?.liveBroadcastContent === 'live'
    || (v.liveStreamingDetails?.actualStartTime && !v.liveStreamingDetails.actualEndTime));
  debug.push(`API: ${ids.length} video's bekeken, ${now ? `LIVE ${now.id}` : 'geen live'}`);
  return { live: now ? { id: now.id, title: decode(now.snippet?.title) } : null, streams };
}

// Oude manier (zonder sleutel): pagina's van YouTube lezen. Werkt, maar breekt als YouTube iets verandert.
async function youtubeScrapeLive(channelId, feed, debug) {
  const html = await get(`https://www.youtube.com/channel/${channelId}/live`);
  if (/consent\.youtube\.com|confirm you.re not a bot|bevestig dat je geen bot bent/i.test(html)) {
    throw new Error('YouTube blokkeert de live-check (toestemmings- of botcontrolepagina)');
  }
  const liveId = videoIdOf(html);
  debug.push(liveId ? `/live → video ${liveId}` : '/live → kanaalpagina (geen stream)');
  if (liveId && pageIsLive(html)) return { id: liveId, title: titleOf(html) };

  const recent = (feed?.entries ?? []).filter((e) => Date.now() - e.published < 2 * 86400e3).slice(0, 3);
  for (const e of recent) {
    const page = await get(`https://www.youtube.com/watch?v=${e.id}`).catch(() => '');
    const live = pageIsLive(page);
    debug.push(`feed ${e.id}: ${live ? 'LIVE' : 'geen live'}`);
    if (live) return { id: e.id, title: e.title || titleOf(page) };
  }
  if (!recent.length) debug.push('feed: geen video\'s van de laatste 2 dagen');
  return null;
}

// Is het kanaal nu live op YouTube? Met sleutel via de officiële API, anders de oude manier.
// Geeft { live, streams }: streams = ids die een livestream zijn (alleen met API, anders null).
async function youtubeStatus(channelId, debug = [], feed) {
  feed ??= await youtubeFeed(channelId).catch(() => ({ entries: [] }));
  if (ytKey()) {
    try {
      return await youtubeApiStatus(channelId, feed.entries.slice(0, 10).map((e) => e.id), debug);
    } catch (e) {
      // API kapot of limiet op: niet stilvallen, dan maar de oude manier
      debug.push(`⚠️ API: ${explain(e, 'youtube')} → oude check gebruikt`);
      console.warn(`[content] YouTube-API: ${explain(e, 'youtube')}`);
    }
  } else {
    debug.push('geen YOUTUBE_API_KEY, oude check');
  }
  return { live: await youtubeScrapeLive(channelId, feed, debug), streams: null };
}
const youtubeLive = async (channelId, debug = []) => (await youtubeStatus(channelId, debug)).live;

async function resolveYoutube(link) {
  let channelId = link.url.match(/\/channel\/(UC[\w-]{22})/)?.[1];
  if (!channelId) {
    const html = await get(link.url).catch((e) => fail(e.status === 404
      ? 'Dit YouTube-kanaal (of deze video) bestaat niet. Controleer de link, bijv. `youtube.com/@naam`.'
      : explain(e, 'youtube')));
    if (/consent\.youtube\.com|confirm you.re not a bot|bevestig dat je geen bot bent/i.test(html)) {
      fail('YouTube toont een toestemmings- of botcontrolepagina aan de bot. Probeer het later opnieuw, of gebruik de link `youtube.com/channel/UC...`.');
    }
    channelId = html.match(/"externalId":"(UC[\w-]{22})"/)?.[1]
      ?? html.match(/<link rel="canonical" href="https:\/\/www\.youtube\.com\/channel\/(UC[\w-]{22})"/)?.[1]
      ?? html.match(/"channelId":"(UC[\w-]{22})"/)?.[1];
  }
  if (!channelId) fail('Ik kan dit YouTube-kanaal niet vinden op die pagina. Gebruik de link van het kanaal, bijv. `youtube.com/@naam`.');
  const feed = await youtubeFeed(channelId).catch((e) => fail(e.status === 404
    ? `Het kanaal (${channelId}) bestaat niet of is verwijderd.`
    : `Kanaal gevonden, maar de videolijst van YouTube lukt niet: ${explain(e, 'youtube')}`));
  return {
    platform: 'youtube', channelId, name: feed.name || channelId,
    url: `https://www.youtube.com/channel/${channelId}`,
    seen: feed.entries.map((e) => e.id).slice(0, 30), // bestaande video's niet melden
  };
}

// ---------- Twitch ----------
async function twitchStatus(handle) {
  const uptime = (await get(`https://decapi.me/twitch/uptime/${handle}`)).trim();
  if (/offline/i.test(uptime)) return { live: false };
  if (/not found|does not exist|invalid/i.test(uptime)) fail(`Twitch-kanaal \`${handle}\` bestaat niet. Controleer de naam in de link.`);
  if (/error|rate limit/i.test(uptime)) fail(`Twitch-controle (via decapi.me) gaf een fout: ${uptime.slice(0, 150)}`);
  const [title, game] = await Promise.all([
    get(`https://decapi.me/twitch/title/${handle}`).catch(() => ''),
    get(`https://decapi.me/twitch/game/${handle}`).catch(() => ''),
  ]);
  return { live: true, title: title.trim(), game: game.trim() };
}

async function resolveTwitch(link) {
  await twitchStatus(link.handle).catch((e) => fail(explain(e, 'twitch'))); // gooit een fout als het kanaal niet bestaat
  // live: false, zodat een stream die nu al bezig is bij de eerstvolgende controle alsnog gemeld wordt
  return { platform: 'twitch', handle: link.handle, name: link.handle, url: `https://www.twitch.tv/${link.handle}`, live: false };
}

// ---------- Kick ----------
async function kickStatus(handle) {
  const data = await get(`https://kick.com/api/v2/channels/${handle}`, 'json').catch((e) => fail(e.status === 404
    ? `Kick-kanaal \`${handle}\` bestaat niet. Controleer de naam in de link.`
    : explain(e, 'kick')));
  if (!data || typeof data !== 'object' || (!data.user && !data.slug)) fail(`Kick gaf geen gegevens voor \`${handle}\`. Bestaat het kanaal wel?`);
  const ls = data.livestream;
  return {
    name: data.user?.username ?? handle,
    live: Boolean(ls?.is_live ?? ls),
    title: ls?.session_title ?? '',
    game: ls?.categories?.[0]?.name ?? '',
    thumb: ls?.thumbnail?.url ?? ls?.thumbnail?.src ?? null,
    avatar: data.user?.profile_pic ?? null,
  };
}

async function resolveKick(link) {
  const s = await kickStatus(link.handle);
  return { platform: 'kick', handle: link.handle, name: s.name, url: `https://kick.com/${link.handle}`, live: false };
}

// ---------- TikTok ----------
// TikTok-video-id's bevatten de tijd van plaatsen (eerste 32 bits = seconden sinds 1970)
const tiktokTime = (id) => { try { return Number(BigInt(id) >> 32n) * 1000; } catch { return 0; } };
const tiktokVideoUrl = (handle, id) => `https://www.tiktok.com/@${handle}/video/${id}`;

// JSON uit een <script id="...">-blok van een TikTok-pagina halen
function scriptJson(html, id) {
  const m = html.match(new RegExp(`<script[^>]*id="${id}"[^>]*>([\\s\\S]*?)</script>`));
  try { return m ? JSON.parse(m[1]) : null; } catch { return null; }
}
// Alle video-id's uit lijsten met video's in de JSON zoeken (TikTok verandert de opbouw vaak)
function collectVideoIds(node, out = new Set(), depth = 0) {
  if (!node || typeof node !== 'object' || depth > 12) return out;
  for (const [k, v] of Object.entries(node)) {
    if (Array.isArray(v) && /^(videoList|itemList|items|videos)$/i.test(k)) {
      for (const it of v) {
        const id = String(typeof it === 'object' ? it?.id ?? it?.video?.id ?? '' : it);
        if (/^\d{15,21}$/.test(id)) out.add(id);
      }
    }
    if (v && typeof v === 'object') collectVideoIds(v, out, depth + 1);
  }
  return out;
}
const videoIdsFromHtml = (html, handle) => {
  const ids = new Set();
  for (const id of collectVideoIds(scriptJson(html, '__UNIVERSAL_DATA_FOR_REHYDRATION__'))) ids.add(id);
  for (const id of collectVideoIds(scriptJson(html, '__FRONTITY_CONNECT_STATE__'))) ids.add(id);
  for (const id of collectVideoIds(scriptJson(html, 'SIGI_STATE'))) ids.add(id);
  for (const [, id] of html.matchAll(new RegExp(`@${handle.replace(/\./g, '\\.')}/video/(\\d{15,21})`, 'gi'))) ids.add(id);
  return [...ids];
};

// Profiel: bestaat het account, naam, en de nieuwste video's (nieuwste eerst)
async function tiktokProfile(handle) {
  const html = await get(`https://www.tiktok.com/@${handle}`).catch((e) => fail(e.status === 404
    ? `TikTok-account \`@${handle}\` bestaat niet. Controleer de naam in de link.`
    : explain(e, 'tiktok')));
  const detail = scriptJson(html, '__UNIVERSAL_DATA_FOR_REHYDRATION__')?.__DEFAULT_SCOPE__?.['webapp.user-detail'];
  if ([10202, 10221, 10222].includes(detail?.statusCode) || /"statusCode":10221|couldn.t find this account/i.test(html)) {
    fail(`TikTok-account \`@${handle}\` bestaat niet (of is verbannen). Controleer de naam in de link.`);
  }
  const user = detail?.userInfo?.user;
  let ids = videoIdsFromHtml(html, handle);
  if (!ids.length) {
    // De profielpagina laadt video's vaak pas met JavaScript; de embed-pagina toont ze wel direct
    const embed = await get(`https://www.tiktok.com/embed/@${handle}`).catch(() => '');
    ids = videoIdsFromHtml(embed, handle);
  }
  ids.sort((a, b) => tiktokTime(b) - tiktokTime(a));
  return {
    found: Boolean(user),
    name: user?.nickname || user?.uniqueId || handle,
    avatar: user?.avatarThumb ?? null,
    private: Boolean(user?.privateAccount),
    videos: ids,
  };
}

// Is het account nu live?
async function tiktokLive(handle) {
  const d = await get(`https://www.tiktok.com/api-live/user/room/?aid=1988&uniqueId=${encodeURIComponent(handle)}&sourceType=54`, 'json')
    .catch(() => null);
  if (d && d.statusCode === 19881007) fail(`TikTok-account \`@${handle}\` bestaat niet. Controleer de naam in de link.`);
  if (d?.data) {
    const room = d.data.liveRoom ?? {};
    const status = room.status ?? d.data.user?.status;
    return {
      live: status === 2,
      title: room.title ?? '',
      thumb: room.coverUrl ?? null,
      avatar: d.data.user?.avatarThumb ?? null,
      roomId: d.data.user?.roomId ?? null,
    };
  }
  // Reserve: de /live-pagina zelf bekijken
  const html = await get(`https://www.tiktok.com/@${handle}/live`).catch((e) => fail(`TikTok live-check lukt niet: ${explain(e, 'tiktok')}`));
  const status = html.match(/"liveRoom"\s*:\s*\{[\s\S]{0,4000}?"status"\s*:\s*(\d)/)?.[1]
    ?? html.match(/"roomId"\s*:\s*"\d+"[\s\S]{0,400}?"status"\s*:\s*(\d)/)?.[1];
  if (!status) fail('TikTok live-check lukt niet: TikTok gaf een pagina zonder live-gegevens (mogelijk een blokkade).');
  return { live: status === '2', title: decode(html.match(/"title"\s*:\s*"([^"]{1,200})"/)?.[1] ?? ''), thumb: null, avatar: null };
}

async function resolveTiktok(link) {
  if (link.shortUrl) {
    // Korte deellink (vm.tiktok.com/...) eerst omzetten naar de echte link
    const res = await fetch(link.shortUrl, { headers: UA, redirect: 'follow', signal: AbortSignal.timeout(20000) })
      .catch(() => fail('Deze korte TikTok-link werkt niet. Plak de link van het profiel, bijv. `tiktok.com/@naam`.'));
    const h = new URL(res.url).pathname.split('/').find((x) => x.startsWith('@'))?.slice(1).toLowerCase();
    if (!h) fail('Ik kan niet zien bij welk account deze korte TikTok-link hoort. Plak de link van het profiel, bijv. `tiktok.com/@naam`.');
    link = { platform: 'tiktok', handle: h };
  }
  const [profile, live] = await Promise.all([
    tiktokProfile(link.handle),
    tiktokLive(link.handle).catch((e) => ({ error: e })),
  ]);
  if (!profile.found && live.error) fail(explain(live.error, 'tiktok'));
  const warnings = [];
  if (profile.private) warnings.push('Dit account is privé: nieuwe video\'s kan de bot niet zien.');
  else if (!profile.videos.length) warnings.push('Ik kon nu geen video\'s zien (TikTok laat dat soms niet toe, of er zijn nog geen video\'s). Live-meldingen werken wel; video-meldingen proberen het elke controle opnieuw.');
  if (live.error) warnings.push(`Live-check lukt nu niet: ${explain(live.error, 'tiktok')}`);
  return {
    platform: 'tiktok', handle: link.handle, name: profile.name, url: `https://www.tiktok.com/@${link.handle}`,
    live: false, // een stream die nu al bezig is wordt bij de volgende controle gemeld
    seen: profile.videos.slice(0, 30), seeded: profile.videos.length > 0, // bestaande video's niet melden
    warnings,
  };
}

// ---------- Melding plaatsen ----------
async function announce(client, s, data) {
  console.log(`[content] Melding: ${s.name} (${s.platform}${data.live ? ', live' : ', video'})`);
  const channel = await client.channels.fetch(cfg.contentChannelId).catch(() => null);
  if (!channel) return console.warn('[content] Contentkanaal niet gevonden');
  const p = PLATFORM[s.platform];
  // Altijd de meldingsrol 📡 Content taggen (uit het rollenpaneel)
  const roleId = require('./selfRoles').roleId('content');
  const ping = roleId ? `<@&${roleId}> ` : '';
  const allowedMentions = { roles: roleId ? [roleId] : [] };

  if (s.platform === 'youtube') {
    const link = `https://www.youtube.com/watch?v=${data.id}`;
    await channel.send({
      content: data.live
        ? `${ping}🔴 **${s.name}** is nu live op YouTube! Kom kijken!\n${link}`
        : `${ping}📺 **${s.name}** heeft een nieuwe video geplaatst!\n${link}`,
      allowedMentions,
    });
    return;
  }

  if (s.platform === 'tiktok' && !data.live) {
    // Nieuwe TikTok-video: de link alleen is genoeg, Discord laat zelf een voorbeeld zien
    await channel.send({ content: `${ping}🎵 **${s.name}** heeft een nieuwe TikTok geplaatst!\n${tiktokVideoUrl(s.handle, data.id)}`, allowedMentions });
    return;
  }

  const embed = new EmbedBuilder()
    .setColor(p.color)
    .setAuthor({ name: `${s.name} is live op ${p.label}!`, url: s.url, iconURL: data.avatar ?? undefined })
    .setTitle(data.title || `${s.name} is live!`)
    .setURL(s.url)
    .setTimestamp();
  if (data.game) embed.addFields({ name: '🎮 Game', value: data.game, inline: true });
  const thumb = s.platform === 'twitch'
    ? `https://static-cdn.jtvnw.net/previews-ttv/live_user_${s.handle}-1280x720.jpg?t=${Date.now()}`
    : data.thumb;
  if (thumb) embed.setImage(thumb);
  await channel.send({
    content: `${ping}🔴 **${s.name}** is nu live op ${p.label}! Kom kijken!`,
    embeds: [embed],
    components: [new ActionRowBuilder().addComponents(
      new ButtonBuilder().setLabel('Kijk mee').setEmoji('📺').setStyle(ButtonStyle.Link).setURL(s.url),
    )],
    allowedMentions,
  });
}

// ---------- Controleren ----------
async function checkOne(client, s) {
  if (s.platform === 'youtube') {
    const feed = await youtubeFeed(s.channelId).catch((e) => e);
    // Eerst: is er nu een livestream? (één melding per stream)
    const st = await youtubeStatus(s.channelId, [], feed instanceof Error ? undefined : feed)
      .catch((e) => { console.warn(`[content] ${s.name} live-check: ${e.message}`); return { live: null, streams: null }; });
    const { live } = st;
    if (!checkedOnce.has(s.id)) { console.log(`[content] ${s.name} (YouTube): ${live ? `LIVE (${live.id})` : 'niet live'}`); checkedOnce.add(s.id); }
    if (live && s.liveId !== live.id) {
      await announce(client, s, { ...live, live: true });
      s.liveId = live.id;
      s.seen = [live.id, ...(s.seen ?? [])]; // niet nog eens als "nieuwe video" melden
    }
    if (feed instanceof Error) throw feed;
    if (feed.name) s.name = feed.name;
    // Nieuwe video's: nog niet gezien en niet ouder dan 2 dagen (oudste eerst)
    const fresh = feed.entries.filter((e) => !s.seen.includes(e.id) && Date.now() - e.published < 2 * 86400e3).reverse();
    for (const e of fresh) {
      // Livestreams (ook geplande) staan ook in de feed; die meldt de live-check hierboven al
      if (st.streams?.has(e.id)) continue;
      if (!st.streams) {
        const page = await get(`https://www.youtube.com/watch?v=${e.id}`).catch(() => '');
        if (/"isLiveContent":\s*true|"isUpcoming":\s*true/.test(page)) continue;
      }
      await announce(client, s, e);
    }
    s.seen = [...new Set([...feed.entries.map((e) => e.id), ...s.seen])].slice(0, 50);
    return;
  }
  if (s.platform === 'tiktok') return checkTiktok(client, s);
  const st = s.platform === 'twitch' ? await twitchStatus(s.handle) : await kickStatus(s.handle);
  if (!checkedOnce.has(s.id)) { console.log(`[content] ${s.name} (${PLATFORM[s.platform].label}): ${st.live ? 'LIVE' : 'niet live'}`); checkedOnce.add(s.id); }
  if (st.live && !s.live) await announce(client, s, st);
  s.live = st.live;
}

async function checkTiktok(client, s) {
  const problems = [];
  // Live
  const st = await tiktokLive(s.handle).catch((e) => { problems.push(`live: ${explain(e, 'tiktok')}`); return null; });
  if (st) {
    if (st.live && !s.live) await announce(client, s, { ...st, live: true });
    s.live = st.live;
  }
  // Nieuwe video's
  const prof = await tiktokProfile(s.handle).catch((e) => { problems.push(`video's: ${explain(e, 'tiktok')}`); return null; });
  if (prof) {
    if (prof.name) s.name = prof.name;
    s.seen ??= [];
    if (!s.seeded) {
      // Eerste keer dat we video's zien: alleen onthouden, niets melden (anders komt alles ineens)
      if (prof.videos.length) { s.seen = prof.videos.slice(0, 50); s.seeded = true; }
    } else {
      const fresh = prof.videos.filter((id) => !s.seen.includes(id) && Date.now() - tiktokTime(id) < RECENT).reverse();
      for (const id of fresh) await announce(client, s, { id });
      s.seen = [...new Set([...prof.videos, ...s.seen])].slice(0, 50);
    }
  }
  if (!checkedOnce.has(s.id)) { console.log(`[content] ${s.name} (TikTok): ${st ? (st.live ? 'LIVE' : 'niet live') : 'onbekend'}`); checkedOnce.add(s.id); }
  if (problems.length) throw new ContentError(problems.join(' • '));
}

let checking = false;
const checkedOnce = new Set(); // na een start één keer per kanaal de uitkomst loggen
async function checkAll(client) {
  if (checking) return;
  checking = true;
  try {
    const l = list();
    // Eenmalig: Twitch/Kick-streamers die toegevoegd werden terwijl ze live waren, stonden onterecht op "al gemeld"
    for (const s of l) if (s.platform !== 'youtube' && !s.fixedLive) { s.live = false; s.fixedLive = true; }
    for (const s of l) {
      try {
        await checkOne(client, s);
        if (s.error) console.log(`[content] ${s.name}: werkt weer`);
        delete s.error; s.fails = 0;
      } catch (e) {
        // Fout onthouden, zodat /content-lijst en /content-check het kunnen laten zien
        s.error = explain(e, s.platform);
        s.fails = (s.fails ?? 0) + 1;
        s.errorSince ??= Date.now();
        console.warn(`[content] ${s.name}: ${s.error}`);
      }
      if (!s.error) delete s.errorSince;
    }
    // Opslaan zonder tussendoor toegevoegde/verwijderde streamers te overschrijven
    const fresh = list();
    store(fresh.map((x) => l.find((y) => y.id === x.id) ?? x));
  } finally {
    checking = false;
  }
}

// ---------- /content (formulier) en /content-lijst ----------
const command = new SlashCommandBuilder()
  .setName('content')
  .setDescription('Een YouTuber, TikTokker of streamer toevoegen (je krijgt een formulier)')
  .setDMPermission(false)
  .toJSON();
const checkCommand = new SlashCommandBuilder()
  .setName('content-check')
  .setDescription('Nu meteen controleren wie er live is (met uitleg als het misgaat)')
  .setDMPermission(false)
  .toJSON();
const listCommand = new SlashCommandBuilder()
  .setName('content-lijst')
  .setDescription('Alle YouTubers, TikTokkers en streamers bekijken en verwijderen')
  .setDMPermission(false)
  .toJSON();

const line = (s) => `${PLATFORM[s.platform].emoji} **${s.name}** • [${PLATFORM[s.platform].label}](${s.url})${s.error && s.fails >= 2 ? `\n-# ⚠️ ${s.error.slice(0, 200)}` : ''}`;

function contentForm() {
  return new ModalBuilder()
    .setCustomId('content_form')
    .setTitle('📡 Content toevoegen')
    .addLabelComponents(
      new LabelBuilder().setLabel('Link naar het kanaal').setDescription('YouTube, TikTok, Twitch of Kick • de rol 📡 Content wordt automatisch getagd')
        .setTextInputComponent(new TextInputBuilder().setCustomId('link').setStyle(TextInputStyle.Short)
          .setPlaceholder('Bijv. youtube.com/@naam, tiktok.com/@naam of twitch.tv/naam').setMaxLength(200).setRequired(true)),
    );
}

function overview() {
  const l = list();
  if (!l.length) return { content: '📭 Er zijn nog geen YouTubers, TikTokkers of streamers. Voeg er een toe met `/content`.', embeds: [], components: [] };
  return {
    content: '',
    embeds: [new EmbedBuilder().setColor(cfg.color).setTitle(`📡  Contentmeldingen (${l.length})`)
      .setDescription(l.map(line).join('\n').slice(0, 4000))
      .setFooter({ text: 'Elke 3 minuten gecontroleerd • ⚠️ = controle lukt niet • Kies hieronder iemand om te verwijderen' })],
    components: [new ActionRowBuilder().addComponents(new StringSelectMenuBuilder()
      .setCustomId('content_remove').setPlaceholder('🗑️ Iemand verwijderen...')
      .addOptions(l.slice(0, 25).map((s) => ({ label: s.name.slice(0, 100), description: PLATFORM[s.platform].label, value: s.id, emoji: PLATFORM[s.platform].emoji }))))],
    allowedMentions: { parse: [] },
  };
}

async function onSubmit(interaction) {
  if (!isAdmin(interaction.user)) return interaction.reply({ content: '❌ Geen toestemming.', flags: MessageFlags.Ephemeral });
  const link = parseLink(interaction.fields.getTextInputValue('link'));
  if (link.error) return interaction.reply({ content: `❌ ${link.error}`, flags: MessageFlags.Ephemeral });

  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  let s;
  try {
    const resolve = { youtube: resolveYoutube, twitch: resolveTwitch, kick: resolveKick, tiktok: resolveTiktok }[link.platform];
    s = await resolve(link);
  } catch (e) {
    console.warn(`[content] Toevoegen mislukt (${link.platform}): ${e.message}`);
    return interaction.editReply(`❌ Kon het kanaal niet toevoegen.\n${explain(e, link.platform)}`);
  }
  const warnings = s.warnings ?? [];
  delete s.warnings;
  const l = list();
  if (l.some((x) => x.platform === s.platform && (x.channelId ?? x.handle) === (s.channelId ?? s.handle))) {
    return interaction.editReply(`ℹ️ **${s.name}** staat er al in.`);
  }
  s.id = newId();
  l.push(s);
  store(l);
  console.log(`[content] ${interaction.user.tag} voegde ${s.name} (${s.platform}) toe`);
  return interaction.editReply({
    content: `✅ ${line(s)} is toegevoegd!\n${{
      youtube: 'Bij een nieuwe video of livestream',
      tiktok: 'Bij een nieuwe TikTok of als diegene live gaat',
    }[s.platform] ?? 'Zodra de stream live gaat'} komt er een melding in <#${cfg.contentChannelId}>.${warnings.map((w) => `\n⚠️ ${w}`).join('')}`,
    allowedMentions: { parse: [] },
  });
}

// /content-check: per kanaal laten zien wat de bot ziet (zonder console)
async function onCheck(interaction) {
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  const l = list();
  if (!l.length) return interaction.editReply('📭 Er staat nog niemand in de lijst. Voeg iemand toe met `/content`.');
  const lines = [];
  for (const s of l) {
    const p = PLATFORM[s.platform];
    try {
      if (s.platform === 'youtube') {
        const debug = [];
        const live = await youtubeLive(s.channelId, debug);
        lines.push(`${p.emoji} **${s.name}**: ${live ? `🔴 LIVE • [${live.title || 'stream'}](https://www.youtube.com/watch?v=${live.id})` : '⚫ niet live'}`);
        lines.push(`-# ${debug.join(' • ')} • kanaal-id ${s.channelId}`);
      } else if (s.platform === 'tiktok') {
        const [st, prof] = await Promise.all([
          tiktokLive(s.handle).catch((e) => ({ error: explain(e, 'tiktok') })),
          tiktokProfile(s.handle).catch((e) => ({ error: explain(e, 'tiktok') })),
        ]);
        lines.push(`${p.emoji} **${s.name}**: ${st.error ? `⚠️ live-check: ${st.error}` : st.live ? `🔴 LIVE${st.title ? ` • ${st.title}` : ''}` : '⚫ niet live'}`);
        const newest = prof.videos?.[0];
        lines.push(`-# ${prof.error ? `⚠️ video's: ${prof.error}` : prof.private ? '⚠️ account is privé, video\'s niet zichtbaar'
          : newest ? `${prof.videos.length} video's gezien • nieuwste <t:${Math.floor(tiktokTime(newest) / 1000)}:R>` : '⚠️ geen video\'s zichtbaar (TikTok laat ze niet zien aan de bot)'}`);
      } else {
        const st = s.platform === 'twitch' ? await twitchStatus(s.handle) : await kickStatus(s.handle);
        lines.push(`${p.emoji} **${s.name}**: ${st.live ? `🔴 LIVE${st.title ? ` • ${st.title}` : ''}` : '⚫ niet live'}`);
      }
    } catch (e) {
      lines.push(`${p.emoji} **${s.name}**: ⚠️ ${explain(e, s.platform)}`);
    }
  }
  const ch = await interaction.client.channels.fetch(cfg.contentChannelId).catch(() => null);
  const perms = ch?.permissionsFor(interaction.guild.members.me);
  const canPost = perms?.has(['ViewChannel', 'SendMessages', 'EmbedLinks']);
  await interaction.editReply({
    embeds: [new EmbedBuilder().setColor(cfg.color).setTitle('📡  Content-check')
      .setDescription([
        ...lines,
        '',
        ch ? (canPost ? `✅ De bot kan berichten plaatsen in ${ch}.` : `❌ De bot mist rechten in ${ch} (bekijken, berichten sturen, links insluiten).`) : '❌ Het contentkanaal is niet gevonden.',
        '-# Iemand die nu 🔴 LIVE is maar nog geen melding kreeg, krijgt die bij de volgende controle (binnen 3 minuten).',
      ].join('\n').slice(0, 4000))],
  });
}

async function onRemove(interaction) {
  if (!isAdmin(interaction.user)) return interaction.reply({ content: '❌ Geen toestemming.', flags: MessageFlags.Ephemeral });
  const l = list();
  const s = l.find((x) => x.id === interaction.values[0]);
  store(l.filter((x) => x.id !== interaction.values[0]));
  const o = overview();
  return interaction.update({ ...o, content: `${s ? `🗑️ **${s.name}** is verwijderd.` : 'Al verwijderd.'}\n${o.content}`.trim() });
}

module.exports = (client) => {
  client.once(Events.ClientReady, () => {
    // Bij elke (her)start: iedereen die nu live is opnieuw melden
    const l = list();
    for (const x of l) { if (x.platform === 'youtube') x.liveId = null; else x.live = false; }
    store(l);
    setTimeout(() => checkAll(client), 15000);
    setInterval(() => checkAll(client), CHECK_EVERY).unref();
  });
  client.on(Events.InteractionCreate, async (interaction) => {
    try {
      if (interaction.isChatInputCommand() && ['content', 'content-lijst', 'content-check'].includes(interaction.commandName)) {
        if (!isAdmin(interaction.user)) {
          return interaction.reply({ content: '❌ Alleen de beheerders van de bot kunnen dit.', flags: MessageFlags.Ephemeral });
        }
        if (interaction.commandName === 'content') return interaction.showModal(contentForm());
        if (interaction.commandName === 'content-check') return onCheck(interaction);
        return interaction.reply({ ...overview(), flags: MessageFlags.Ephemeral });
      }
      if (interaction.isModalSubmit() && interaction.customId === 'content_form') return onSubmit(interaction);
      if (interaction.isStringSelectMenu() && interaction.customId === 'content_remove') return onRemove(interaction);
    } catch (e) {
      console.error('[content]', e);
      const m = { content: '❌ Er ging iets mis.', flags: MessageFlags.Ephemeral };
      if (interaction.deferred || interaction.replied) interaction.editReply(m).catch(() => {});
      else interaction.reply(m).catch(() => {});
    }
  });
};
module.exports.command = command;
module.exports.listCommand = listCommand;
module.exports.checkCommand = checkCommand;
module.exports._test = { parseLink, youtubeFeed, youtubeLive, checkOne, pageIsLive, youtubeStatus, tiktokTime, videoIdsFromHtml, explain };
