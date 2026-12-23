// Helpers real-time untuk .tanya: Open-Meteo (cuaca) dan Tavily/Bing (web search).
const WIB_TZ = 'Asia/Jakarta';
const REQUEST_TIMEOUT_MS = 15000;
const MAX_RETRIES = 1;

function sanitizeError(error) {
  return String(error?.message || error || 'unknown error')
    .replace(/AIza[0-9A-Za-z_\-]+/g, '[REDACTED_KEY]')
    .replace(/Bearer\s+[^\s"']+/gi, 'Bearer [REDACTED]')
    .slice(0, 500);
}

function nowWib() {
  return new Intl.DateTimeFormat('id-ID', {
    timeZone: WIB_TZ, weekday: 'long', year: 'numeric', month: 'long', day: 'numeric',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).format(new Date()) + ' WIB';
}

async function requestJson(toolName, url, options = {}) {
  let lastError;
  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    try {
      const response = await fetch(url, {
        ...options,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      const text = await response.text();
      let data;
      try { data = text ? JSON.parse(text) : null; } catch { data = null; }
      if (!response.ok) {
        const error = new Error(data?.error?.message || data?.message || `HTTP ${response.status}`);
        error.status = response.status;
        error.body = text.slice(0, 400);
        throw error;
      }
      return data;
    } catch (error) {
      lastError = error;
      console.error(`[Tool][${toolName}] status=${error?.status || (error?.name === 'TimeoutError' ? 'TIMEOUT' : 'NETWORK')} message=${sanitizeError(error)} attempt=${attempt + 1}/${MAX_RETRIES + 1}`);
      if (attempt < MAX_RETRIES) await new Promise((resolve) => setTimeout(resolve, 500 * (attempt + 1)));
    }
  }
  throw lastError;
}

async function requestText(toolName, url, options = {}) {
  let lastError;
  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    try {
      const response = await fetch(url, { ...options, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
      const text = await response.text();
      if (!response.ok) {
        const error = new Error(`HTTP ${response.status}: ${text.slice(0, 200)}`);
        error.status = response.status;
        throw error;
      }
      return text;
    } catch (error) {
      lastError = error;
      console.error(`[Tool][${toolName}] status=${error?.status || (error?.name === 'TimeoutError' ? 'TIMEOUT' : 'NETWORK')} message=${sanitizeError(error)} attempt=${attempt + 1}/${MAX_RETRIES + 1}`);
      if (attempt < MAX_RETRIES) await new Promise((resolve) => setTimeout(resolve, 500 * (attempt + 1)));
    }
  }
  throw lastError;
}

function extractLocation(question) {
  const defaultLocation = String(process.env.GEMINI_DEFAULT_LOCATION || process.env.DEFAULT_LOCATION || 'Cilacap, Jawa Tengah').trim();
  const text = String(question || '');
  const patterns = [
    /\b(?:di|untuk|kota)\s+(.+?)(?=\s+(?:hari\s+ini|besok|sekarang|jam|pukul|mulai|dari|ke\s+depan|sampai|hingga|gimana|bagaimana|berapa|dong|ya)\b|[?,.!]|$)/i,
    /\bdi([A-Z][\p{L}.-]{2,}(?:\s+[\p{L}.-]+){0,3})/u,
  ];
  for (const pattern of patterns) {
    const match = text.match(pattern);
    const value = match?.[1]?.trim().replace(/\s+/g, ' ');
    if (value && value.length < 60) return value;
  }
  return defaultLocation;
}

function requestedStartHour(question, currentHour) {
  const match = String(question || '').match(/\b(?:jam|pukul)\s*(\d{1,2})(?:[.:](\d{2}))?/i);
  if (!match) return currentHour;
  const hour = Number(match[1]);
  return hour >= 0 && hour <= 23 ? hour : currentHour;
}

function weatherText(code) {
  const descriptions = {
    0: 'cerah', 1: 'umumnya cerah', 2: 'cerah berawan', 3: 'berawan',
    45: 'berkabut', 48: 'kabut tebal', 51: 'gerimis ringan', 53: 'gerimis', 55: 'gerimis lebat',
    56: 'gerimis beku ringan', 57: 'gerimis beku lebat', 61: 'hujan ringan', 63: 'hujan', 65: 'hujan lebat',
    66: 'hujan beku ringan', 67: 'hujan beku lebat', 71: 'salju ringan', 73: 'salju', 75: 'salju lebat',
    77: 'butiran salju', 80: 'hujan lokal ringan', 81: 'hujan lokal', 82: 'hujan lokal lebat',
    85: 'hujan salju ringan', 86: 'hujan salju lebat', izzle: 'gerimis',
    95: 'badai petir', 96: 'badai petir dengan hujan es ringan', 99: 'badai petir dengan hujan es lebat',
  };
  return descriptions[Number(code)] || `kode cuaca ${code}`;
}

async function getWeather(question) {
  const location = extractLocation(question);
  const geoUrl = new URL('https://geocoding-api.open-meteo.com/v1/search');
  geoUrl.search = new URLSearchParams({ name: location, count: '1', language: 'id', format: 'json' }).toString();
  const geocoded = await requestJson('open-meteo-geocoding', geoUrl.toString());
  const place = geocoded?.results?.[0];
  if (!place) throw new Error(`lokasi tidak ditemukan: ${location}`);

  const forecastUrl = new URL('https://api.open-meteo.com/v1/forecast');
  forecastUrl.search = new URLSearchParams({
    latitude: String(place.latitude), longitude: String(place.longitude),
    hourly: 'temperature_2m,precipitation_probability,precipitation,weather_code,wind_speed_10m',
    forecast_days: '2', timezone: WIB_TZ,
  }).toString();
  const forecast = await requestJson('open-meteo-forecast', forecastUrl.toString());
  const times = forecast?.hourly?.time || [];
  const temperature = forecast?.hourly?.temperature_2m || [];
  const rainProbability = forecast?.hourly?.precipitation_probability || [];
  const precipitation = forecast?.hourly?.precipitation || [];
  const codes = forecast?.hourly?.weather_code || [];
  const wind = forecast?.hourly?.wind_speed_10m || [];
  const now = new Date();
  const localParts = new Intl.DateTimeFormat('en-GB', { timeZone: WIB_TZ, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(now);
  const localHour = Number(localParts.find((p) => p.type === 'hour')?.value || 0);
  const localMinute = Number(localParts.find((p) => p.type === 'minute')?.value || 0);
  const nextAvailableHour = localHour + (localMinute > 0 ? 1 : 0);
  const localDate = new Intl.DateTimeFormat('en-CA', { timeZone: WIB_TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
  const startHour = requestedStartHour(question, nextAvailableHour);
  const todayOnly = /\bhari\s+ini\b/i.test(question);
  const selected = [];
  for (let i = 0; i < times.length && selected.length < 10; i++) {
    const stamp = String(times[i] || '');
    const datePart = stamp.slice(0, 10);
    const hour = Number(stamp.slice(11, 13));
    if (todayOnly && datePart !== localDate) continue;
    const effectiveStartHour = datePart === localDate ? Math.max(startHour, nextAvailableHour) : startHour;
    if (hour < effectiveStartHour) continue;
    selected.push({
      time: stamp.replace('T', ' ') + ' WIB',
      condition: weatherText(codes[i]),
      temperatureC: temperature[i] ?? null,
      precipitationProbabilityPercent: rainProbability[i] ?? null,
      precipitationMm: precipitation[i] ?? null,
      windKmh: wind[i] ?? null,
    });
  }
  if (!selected.length) throw new Error('data per jam untuk rentang yang diminta tidak tersedia');
  return {
    source: 'Open-Meteo (prakiraan cuaca; geocoding Open-Meteo)',
    retrievedAt: nowWib(),
    location: `${place.name}${place.admin1 ? `, ${place.admin1}` : ''}${place.country ? `, ${place.country}` : ''}`,
    requestedStart: `${String(startHour).padStart(2, '0')}:00 WIB`,
    hourly: selected,
  };
}

async function searchTavily(query) {
  const apiKey = process.env.TAVILY_API_KEY;
  if (!apiKey) return null;
  const data = await requestJson('tavily-search', 'https://api.tavily.com/search', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ api_key: apiKey, query, search_depth: 'basic', max_results: 5, include_answer: false, include_raw_content: false }),
  });
  return (data?.results || []).slice(0, 5).map((item) => ({
    title: item.title || '', summary: item.content || item.description || '', url: item.url || '', date: item.published_date || item.publishedDate || '',
  })).filter((item) => item.title || item.summary || item.url);
}

async function searchBing(query) {
  const url = `https://www.bing.com/search?format=rss&q=${encodeURIComponent(query)}&setlang=id&cc=ID&count=10`;
  const xml = await requestText('bing-web-search', url, { headers: { 'User-Agent': 'Mozilla/5.0 wa-bot', 'Accept-Language': 'id-ID,id;q=0.9' } });
  const items = xml.match(/<item>[\s\S]*?<\/item>/g) || [];
  const pick = (item, tag) => {
    const match = item.match(new RegExp(`<${tag}>([\\s\\S]*?)<\\/${tag}>`));
    if (!match) return '';
    return match[1].replace(/^<!\[CDATA\[([\s\S]*?)\]\]>$/, '$1').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').trim();
  };
  return items.slice(0, 5).map((item) => ({ title: pick(item, 'title'), summary: pick(item, 'description'), url: pick(item, 'link'), date: pick(item, 'pubDate') }));
}

function yahooSymbolForQuestion(question) {
  const q = String(question || '').toLowerCase();
  if (/\b(ihsg|indeks harga saham gabungan)\b/i.test(q)) return { symbol: '^JKSE', label: 'IHSG' };
  if (/\b(bitcoin|\bbtc\b)/i.test(q)) return { symbol: 'BTC-USD', label: 'Bitcoin' };
  if (/\b(ethereum|\beth\b)/i.test(q)) return { symbol: 'ETH-USD', label: 'Ethereum' };
  if (/\b(usd|dolar|kurs).{0,30}(rupiah|idr)|\b(rupiah|idr).{0,30}(usd|dolar|kurs)/i.test(q)) return { symbol: 'IDR=X', label: 'USD/IDR' };
  if (/\b(emas|gold)\b/i.test(q) && !/antam|pegadaian/i.test(q)) return { symbol: 'GC=F', label: 'Emas berjangka (GC=F)' };
  const stocks = { bbca: 'BBCA.JK', bbri: 'BBRI.JK', bmri: 'BMRI.JK', tlkm: 'TLKM.JK', asii: 'ASII.JK', goto: 'GOTO.JK', unvr: 'UNVR.JK', antm: 'ANTM.JK', bbni: 'BBNI.JK', bris: 'BRIS.JK' };
  for (const [ticker, symbol] of Object.entries(stocks)) {
    if (new RegExp(`\\b${ticker}\\b`, 'i').test(q)) return { symbol, label: ticker.toUpperCase() };
  }
  return null;
}

async function getYahooFinance(question) {
  const instrument = yahooSymbolForQuestion(question);
  if (!instrument) return null;
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(instrument.symbol)}?range=1d&interval=5m`;
  const data = await requestJson('yahoo-finance', url, { headers: { 'User-Agent': 'Mozilla/5.0 wa-bot' } });
  const result = data?.chart?.result?.[0];
  if (!result) throw new Error(data?.chart?.error?.description || `data Yahoo Finance kosong untuk ${instrument.symbol}`);
  const quote = result.indicators?.quote?.[0] || {};
  const closes = (quote.close || []).filter((n) => Number.isFinite(n));
  const price = closes.at(-1) ?? result.meta?.regularMarketPrice;
  if (!Number.isFinite(price)) throw new Error(`harga terakhir tidak tersedia untuk ${instrument.symbol}`);
  const previous = result.meta?.chartPreviousClose ?? result.meta?.previousClose;
  const change = Number.isFinite(previous) ? price - previous : null;
  const changePercent = Number.isFinite(previous) && previous !== 0 ? (change / previous) * 100 : null;
  const epoch = result.timestamp?.at(-1) || result.meta?.regularMarketTime;
  const dataAt = epoch ? new Intl.DateTimeFormat('id-ID', { timeZone: WIB_TZ, dateStyle: 'medium', timeStyle: 'short', hourCycle: 'h23' }).format(new Date(epoch * 1000)) + ' WIB' : 'tidak tersedia';
  return {
    source: 'Yahoo Finance', retrievedAt: nowWib(), instrument: instrument.label, symbol: instrument.symbol,
    price, currency: result.meta?.currency || '', change, changePercent: changePercent === null ? null : Number(changePercent.toFixed(2)), dataAt,
    note: 'Harga/quote dapat tertunda dan bergantung pada data yang dipublikasikan Yahoo Finance.',
  };
}

function filterRelevantResults(results, question) {
  const stop = new Set(['yang', 'dan', 'untuk', 'dengan', 'berapa', 'bagaimana', 'gimana', 'hari', 'ini', 'terbaru', 'terkini', 'harga', 'saham', 'berita', 'tolong', 'sekarang', 'apa', 'kapan', 'apakah']);
  const terms = (String(question || '').toLowerCase().match(/[\p{L}\d]{3,}/gu) || []).filter((term) => !stop.has(term));
  if (!terms.length) return results;
  return results.filter((item) => {
    const haystack = `${item.title || ''} ${item.summary || ''} ${item.url || ''}`.toLowerCase();
    return terms.some((term) => haystack.includes(term));
  });
}

async function getWebResults(question, kind) {
  const suffix = kind === 'finance' ? ' data terbaru harga sumber resmi' : kind === 'weather' ? ' prakiraan cuaca BMKG terbaru' : ' berita terbaru sumber resmi';
  const query = `${String(question || '').slice(0, 700)}${suffix}`;
  let tavilyError = null;
  if (process.env.TAVILY_API_KEY) {
    try {
      const results = filterRelevantResults(await searchTavily(query), question);
      if (!results.length) throw new Error('Tavily tidak memberikan hasil yang relevan');
      return { source: 'Tavily Search', retrievedAt: nowWib(), query, results: results.slice(0, 5) };
    } catch (error) {
      tavilyError = sanitizeError(error);
      console.error(`[Tool][Tavily Search] fallback ke Bing; status=${error?.status || (error?.name === 'TimeoutError' ? 'TIMEOUT' : 'ERROR')} message=${tavilyError}`);
    }
  }

  const results = filterRelevantResults(await searchBing(query), question);
  if (!results.length) throw new Error('pencarian web tidak memberikan hasil yang relevan');
  return {
    source: 'Bing News RSS', retrievedAt: nowWib(), query, results: results.slice(0, 5),
    ...(tavilyError ? { fallbackNote: `Tavily gagal: ${tavilyError}` } : {}),
  };
}

export async function fetchQuestionTools(question) {
  const q = String(question || '');
  const tools = [];
  const failures = [];
  const wantsWeather = /\b(cuaca|prakiraan|hujan|suhu|angin|bmkg)\b/i.test(q);
  const wantsFinance = /\b(saham|ihsg|kripto|bitcoin|btc|ethereum|eth|kurs|rupiah|dolar|usd|emas|harga)\b/i.test(q);
  const wantsNews = /\b(berita|politik|peristiwa|kabar|kejadian)\b/i.test(q) || (/\b(terbaru|terkini|hari ini|sekarang|update)\b/i.test(q) && !wantsWeather && !wantsFinance);

  if (wantsWeather) {
    try { tools.push(await getWeather(q)); }
    catch (error) {
      failures.push({ tool: 'Open-Meteo weather/geocoding', error: sanitizeError(error) });
      try { tools.push(await getWebResults(q, 'weather')); }
      catch (searchError) { failures.push({ tool: process.env.TAVILY_API_KEY ? 'Tavily/Bing Search weather fallback' : 'Bing web search weather fallback', error: sanitizeError(searchError) }); }
    }
  }
  if (wantsFinance) {
    try {
      const yahoo = await getYahooFinance(q);
      if (yahoo) tools.push(yahoo);
      else tools.push(await getWebResults(q, 'finance'));
    } catch (error) {
      failures.push({ tool: 'Yahoo Finance', error: sanitizeError(error) });
      try { tools.push(await getWebResults(q, 'finance')); }
      catch (searchError) { failures.push({ tool: process.env.TAVILY_API_KEY ? 'Tavily/Bing Search' : 'Bing web search', error: sanitizeError(searchError) }); }
    }
  } else if (wantsNews) {
    try { tools.push(await getWebResults(q, 'news')); }
    catch (error) { failures.push({ tool: process.env.TAVILY_API_KEY ? 'Tavily/Bing Search' : 'Bing web search', error: sanitizeError(error) }); }
  }
  if (failures.length) {
    for (const failure of failures) console.error(`[Tool][${failure.tool}] failed: ${failure.error}`);
  }
  return { tools, failures, retrievedAt: nowWib() };
}

export function formatToolContext(result) {
  const tools = result?.tools || [];
  const failures = result?.failures || [];
  return JSON.stringify({ retrievedAt: result?.retrievedAt || nowWib(), tools, failures }, null, 2);
}

export function getRealtimeQuestionSummary(result) {
  const tools = result?.tools || [];
  const failures = result?.failures || [];
  if (!tools.length && !failures.length) return '';
  return `\n\n[HASIL TOOLS - gunakan sebagai sumber fakta real-time]\n${formatToolContext(result)}`;
}

export function validateEmailListLocally(question) {
  const text = String(question || '');
  if (!/(validasi|validasikan|kuvalidasi|cek|periksa|check)/i.test(text) || !/\b(email|e-mail|gmail)\b/i.test(text)) return null;
  const tokens = text.match(/[^\s,;<>()[\]{}"']+@[^\s,;<>()[\]{}"']+/g) || [];
  if (!tokens.length) return null;
  const typoDomains = {
    'gmail.con': 'gmail.com', 'gmail.co': 'gmail.com', 'gmial.com': 'gmail.com', 'gmai.com': 'gmail.com',
    'gmal.com': 'gmail.com', 'gamil.com': 'gmail.com', 'hotmial.com': 'hotmail.com', 'outlok.com': 'outlook.com',
    'yaho.com': 'yahoo.com', 'yahoo.con': 'yahoo.com',
  };
  const seen = new Set();
  const lines = [];
  for (const raw of tokens) {
    const email = raw.replace(/^[.,:]+|[.,:!?]+$/g, '');
    const normalized = email.toLowerCase();
    const domain = normalized.split('@').at(-1) || '';
    const valid = /^[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}$/i.test(email);
    let status;
    if (email.includes('***')) status = 'disensor, tidak bisa divalidasi penuh';
    else if (seen.has(normalized)) status = 'duplikat';
    else if (!valid) status = 'format tidak valid';
    else if (typoDomains[domain]) status = `kemungkinan typo domain (${typoDomains[domain]})`;
    else status = 'format valid (tidak memeriksa apakah inbox aktif)';
    seen.add(normalized);
    lines.push(`${lines.length + 1}. ${email} — ${status}`);
  }
  return `📧 *Hasil validasi lokal* (${lines.length} alamat)\n${lines.join('\n')}\n\nPemeriksaan ini hanya memeriksa format, typo umum, duplikat, dan sensor; tidak mengirim email atau memastikan inbox aktif.`;
}
