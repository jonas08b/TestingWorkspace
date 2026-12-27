import Parser from 'rss-parser';
import { GoogleGenAI } from '@google/genai';

const parser = new Parser();

const MODEL_FALLBACK_CHAIN = [
  'gemini-3.5-flash-lite',
  'gemini-3.1-flash-lite',
  'gemini-3.5-flash'
];

// Helper: parseert JSON ook als een model met Google Search toch ```json fences toevoegt.
function parseJsonLoose(text) {
  if (!text) throw new Error('Lege respons van model.');
  const cleaned = text
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();

  try {
    return JSON.parse(cleaned);
  } catch {
    const match = cleaned.match(/\[[\s\S]*\]|\{[\s\S]*\}/);
    if (!match) throw new Error(`Kon geen geldige JSON parsen uit respons: ${cleaned.slice(0, 200)}`);
    return JSON.parse(match[0]);
  }
}

async function generateContentWithFallback(ai, prompt, {
  models = MODEL_FALLBACK_CHAIN,
  maxRetriesPerModel = 2,
  baseDelayMs = 1500,
  useSearch = false
} = {}) {
  let lastError;

  const config = useSearch
    ? { tools: [{ googleSearch: {} }] }
    : { responseMimeType: 'application/json' };

  for (const model of models) {
    for (let attempt = 0; attempt <= maxRetriesPerModel; attempt++) {
      try {
        const response = await ai.models.generateContent({
          model,
          contents: prompt,
          config
        });
        if (attempt > 0 || model !== models[0]) {
          console.log(`Gelukt met model "${model}" na fallback/retry.`);
        }
        return response;
      } catch (err) {
        lastError = err;
        const status = err?.status ?? err?.code;
        const message = String(err?.message || '');
        const isOverloaded = status === 503 || /UNAVAILABLE/i.test(message) || /high demand/i.test(message);

        if (!isOverloaded) {
          throw err;
        }

        if (attempt < maxRetriesPerModel) {
          const delay = baseDelayMs * 2 ** attempt;
          console.warn(`Model "${model}" overbelast (poging ${attempt + 1}/${maxRetriesPerModel + 1}), ${delay}ms wachten...`);
          await new Promise(resolve => setTimeout(resolve, delay));
        } else {
          console.warn(`Model "${model}" blijft overbelast, probeer volgend fallback-model...`);
        }
      }
    }
  }

  throw lastError;
}

// Optioneel: aparte RSS/agenda-feeds voor aankomende events / previews.
// Laat bij voorkeur CONTEXT_FEEDS niet de hoofdselectie bepalen.
const LOOKAHEAD_FEEDS = [
  // { name: 'Week Ahead', url: '...' }
];

// Alleen lichte achtergrondcontext (optioneel, max 2 dagen oud).
const CONTEXT_FEEDS = [
  { name: 'Reuters Business', url: '[https://feeds.reuters.com/reuters/businessNews](https://feeds.reuters.com/reuters/businessNews)' },
  { name: 'CNBC World', url: '[https://search.cnbc.com/rs/search/combinedcms/view.xml?partnerId=wrss01&id=100727362](https://search.cnbc.com/rs/search/combinedcms/view.xml?partnerId=wrss01&id=100727362)' },
  { name: 'BBC Business', url: '[https://feeds.bbci.co.uk/news/business/rss.xml](https://feeds.bbci.co.uk/news/business/rss.xml)' },
  { name: 'FT Markets', url: '[https://www.ft.com/markets?format=rss](https://www.ft.com/markets?format=rss)' }
];

async function fetchItemsFromFeeds(feeds, { daysBack = null, maxPerFeed = 20, idOffset = 0 } = {}) {
  const cutoff = daysBack != null
    ? new Date(Date.now() - daysBack * 24 * 60 * 60 * 1000)
    : null;

  const seenTitles = new Set();
  const items = [];

  for (const feedInfo of feeds) {
    try {
      const feed = await parser.parseURL(feedInfo.url);
      let count = 0;

      for (const item of feed.items) {
        if (count >= maxPerFeed) break;

        const pubDate = item.pubDate ? new Date(item.pubDate) : new Date();
        if (cutoff && pubDate < cutoff) continue;

        const cleanTitle = (item.title || '').trim();
        if (!cleanTitle || seenTitles.has(cleanTitle.toLowerCase())) continue;

        seenTitles.add(cleanTitle.toLowerCase());
        items.push({
          id: idOffset + items.length + 1,
          source: feedInfo.name,
          title: cleanTitle,
          snippet: (item.contentSnippet || '').slice(0, 180).replace(/\n/g, ' '),
          date: pubDate.toISOString().split('T')[0],
          link: item.link
        });
        count++;
      }
    } catch (err) {
      console.warn(`Kon feed niet ophalen (${feedInfo.name}):`, err.message);
    }
  }

  return items;
}

// Haalt grounding-bronnen uit de Gemini-respons zodat badges ook naar zoekresultaten kunnen linken.
function extractSearchSources(response, startId = 1000) {
  const chunks = response?.candidates?.[0]?.groundingMetadata?.groundingChunks || [];
  const sources = [];
  const seenUrls = new Set();

  for (const chunk of chunks) {
    const uri = chunk?.web?.uri;
    if (!uri || seenUrls.has(uri)) continue;
    seenUrls.add(uri);

    let host = uri;
    try {
      host = new URL(uri).hostname.replace(/^www\./, '');
    } catch {}

    sources.push({
      id: startId + sources.length,
      source: chunk?.web?.title || host,
      title: chunk?.web?.title || host,
      link: uri
    });
  }

  return sources;
}

function getWeekWindow(date = new Date()) {
  const start = new Date(date);
  const end = new Date(date);
  end.setDate(end.getDate() + 7);
  return {
    todayIso: start.toISOString().split('T')[0],
    endIso: end.toISOString().split('T')[0]
  };
}

// Stap 1: Zoek live naar de 5 belangrijkste aankomende gebeurtenissen/triggers voor de komende 7 dagen
async function selectTop5WatchTopics(ai, contextItems, lookaheadItems, weekWindow) {
  const compactLookahead = lookaheadItems.length
    ? lookaheadItems.map(a => `[${a.id}] (${a.source}, ${a.date}) ${a.title} — ${a.snippet}`).join('\n')
    : '(Geen aparte vooruitblik-feeds ingesteld.)';

  const compactContext = contextItems.length
    ? contextItems.slice(0, 30).map(a => `[${a.id}] (${a.source}, ${a.date}) ${a.title}`).join('\n')
    : '(Geen achtergrondcontext.)';

  const prompt = `
Je bent een financiële redacteur voor "5 Things to Watch This Week".
Vandaag is ${weekWindow.todayIso}. Zoek via Google Search naar de 5 BELANGRIJKSTE aankomende gebeurtenissen, publicaties, deadlines, rentebesluiten of markttriggers tussen ${weekWindow.todayIso} en ${weekWindow.endIso}.

Anti-herhaling regels:
- Kies GEEN onderwerpen die puur een terugblik zijn op wat al is gebeurd.
- Gebruik de recente context ALLEEN als achtergrond voor een concreet nieuw moment deze week; anders negeren.
- Geef UITSLUITEND geldig JSON terug (zonder extra tekst eromheen):
[
  {
    "topic": "Korte, krachtige kop (max 5 woorden)",
    "focus": "Wat er tussen ${weekWindow.todayIso} en ${weekWindow.endIso} op de agenda staat",
    "feedArticleIds": []
  }
]

Optionele kalender/vooruitblik-feeds:
${compactLookahead}

Optionele achtergrond (alleen ter referentie, niet als hoofdonderwerp):
${compactContext}
`;

  const response = await generateContentWithFallback(ai, prompt, { useSearch: true });
  const topics = parseJsonLoose(response.text);
  const searchSources = extractSearchSources(response, 1000);
  return { topics, searchSources };
}

// Stap 2: Schrijf de Bloomberg Terminal-vooruitblik met data/triggers en bronnen
async function generateOutlook(ai, topics, feedItems, searchSources, weekWindow) {
  const feedById = new Map(feedItems.map(item => [item.id, item]));
  const searchCatalog = searchSources
    .map(s => `[${s.id}] ${s.source} — ${s.link}`)
    .join('\n');

  const selectedBlocks = topics.map((t, idx) => {
    const matchedFeeds = (t.feedArticleIds || [])
      .map(id => feedById.get(id))
      .filter(Boolean)
      .map(m => `- [${m.id}] (${m.source}, ${m.date}) ${m.title}`)
      .join('\n');

    return `${idx + 1}. ${t.topic} | Focus: ${t.focus || ''}\n${matchedFeeds}`;
  }).join('\n\n');

  const prompt = `
Je bent een redacteur in de stijl van een Bloomberg Terminal ("5 Things to Watch This Week").
Periode: ${weekWindow.todayIso} t/m ${weekWindow.endIso}.

Gebruik Google Search om de concrete details voor deze 5 thema's te verifiëren.
Strikte regels:
- Noem ALLEEN gebeurtenissen, publicaties, deadlines of beslissingen die nog moeten plaatsvinden in de komende 7 dagen (met verwachte dag/datum indien bekend).
- Herhaal geen afgelopen nieuwsfeiten uit de afgelopen week tenzij er deze week een concreet vervolgmoment op de agenda staat.
- Gebruik exact 3 korte, feitelijke bullets per thema: (1) verwachte trigger/datum, (2) markt- of sectorimpact, (3) belangrijkste risico of scenario.
- Verzin GEEN uitkomsten of cijfers.
- Koppel elke bullet via "sources" met { "name": "...", "articleId": <id uit beschikbare bronnen> }.

Beschikbare zoekbronnen:
${searchCatalog || '(geen)'}

Thema's:
${selectedBlocks}

Geef UITSLUITEND geldig JSON terug:
[
  {
    "number": 1,
    "title": "Korte titel",
    "bullets": [
      {
        "text": "Korte vooruitblik-zin met verwachte dag/datum.",
        "sources": [ { "name": "Bron", "articleId": 1000 } ]
      }
    ]
  }
]
`;

  const response = await generateContentWithFallback(ai, prompt, { useSearch: true });
  const outlook = parseJsonLoose(response.text);
  const extraSources = extractSearchSources(response, 1000 + searchSources.length);
  return { outlook, extraSources };
}

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function renderHtml(items, itemsById, weekWindow) {
  const renderBadge = (source) => {
    const name = typeof source === 'string' ? source : source?.name;
    const articleId = typeof source === 'object' ? source?.articleId : undefined;
    const item = articleId != null ? itemsById.get(articleId) : undefined;

    if (!name) return '';
    if (item?.link) {
      return `<a class="badge" href="${escapeHtml(item.link)}" target="_blank" rel="noopener noreferrer">${escapeHtml(name)}</a>`;
    }
    return `<span class="badge">${escapeHtml(name)}</span>`;
  };

  const sections = items.map(item => `
    <div class="item">
      <h2>${item.number}. ${escapeHtml(item.title)}</h2>
      <ul>
        ${(item.bullets || []).map(b => `
          <li>
            ${escapeHtml(b.text)}
            ${(b.sources || []).map(renderBadge).join(' ')}
          </li>
        `).join('')}
      </ul>
    </div>
  `).join('');

  return `<!DOCTYPE html>
<html lang="nl">
<head>
  <meta charset="UTF-8" />
  <title>5 Things to Watch This Week (${weekWindow.todayIso} – ${weekWindow.endIso})</title>
  <style>
    body {
      background: #000;
      color: #e5e5e5;
      font-family: "Courier New", Consolas, monospace;
      padding: 24px;
      max-width: 780px;
      margin: 0 auto;
    }
    h1 {
      color: #ff9900;
      font-size: 18px;
      border-bottom: 1px solid #444;
      padding-bottom: 8px;
      margin-bottom: 4px;
    }
    .sub {
      color: #888;
      font-size: 12px;
      margin-bottom: 16px;
    }
    .item {
      border-bottom: 1px solid #333;
      padding: 12px 0;
    }
    h2 {
      color: #fff;
      font-size: 15px;
      margin: 0 0 8px 0;
    }
    ul {
      margin: 0;
      padding-left: 18px;
    }
    li {
      margin-bottom: 6px;
      line-height: 1.45;
      font-size: 13.5px;
    }
    .badge {
      display: inline-block;
      background: #2b2b2b;
      color: #aaa;
      font-size: 11px;
      padding: 1px 6px;
      border-radius: 2px;
      margin-left: 6px;
      vertical-align: middle;
      text-decoration: none;
    }
    a.badge:hover {
      background: #3a3a3a;
      color: #fff;
      text-decoration: underline;
    }
  </style>
</head>
<body>
  <h1>5 Things to Watch This Week</h1>
  <div class="sub">${escapeHtml(weekWindow.todayIso)} – ${escapeHtml(weekWindow.endIso)}</div>
  ${sections}
</body>
</html>`;
}

export default async function handler(req, res) {
  try {
    if (!process.env.GEMINI_API_KEY) {
      res.status(500).send('GEMINI_API_KEY ontbreekt. Zet deze in de Vercel projectinstellingen (Settings → Environment Variables) en redeploy.');
      return;
    }

    const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });
    const weekWindow = getWeekWindow(new Date());

    const lookaheadItems = await fetchItemsFromFeeds(LOOKAHEAD_FEEDS, { maxPerFeed: 20, idOffset: 0 });
    const contextItems = await fetchItemsFromFeeds(CONTEXT_FEEDS, {
      daysBack: 2,
      maxPerFeed: 15,
      idOffset: lookaheadItems.length
    });
    const feedItems = [...lookaheadItems, ...contextItems];

    const { topics, searchSources } = await selectTop5WatchTopics(ai, contextItems, lookaheadItems, weekWindow);
    const { outlook, extraSources } = await generateOutlook(ai, topics, feedItems, searchSources, weekWindow);

    const allSources = [...feedItems, ...searchSources, ...extraSources];
    const itemsById = new Map(allSources.map(item => [item.id, item]));
    const html = renderHtml(outlook, itemsById, weekWindow);

    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.status(200).send(html);
  } catch (err) {
    console.error(err);
    res.status(500).send(`Er ging iets mis: ${err.message}`);
  }
}
