import Parser from 'rss-parser';
import { GoogleGenAI } from '@google/genai';

const parser = new Parser();

const MODEL_FALLBACK_CHAIN = [
  'gemini-3.5-flash-lite',
  'gemini-3.1-flash-lite',
  'gemini-3.5-flash'
];

async function generateContentWithFallback(ai, prompt, {
  models = MODEL_FALLBACK_CHAIN,
  maxRetriesPerModel = 2,
  baseDelayMs = 1500
} = {}) {
  let lastError;

  for (const model of models) {
    for (let attempt = 0; attempt <= maxRetriesPerModel; attempt++) {
      try {
        const response = await ai.models.generateContent({
          model,
          contents: prompt,
          config: { responseMimeType: 'application/json' }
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

// Context-feeds (lopende dossiers van de afgelopen dagen)
const CONTEXT_FEEDS = [
  { name: 'Reuters Business', url: 'https://feeds.reuters.com/reuters/businessNews' },
  { name: 'CNBC World', url: 'https://search.cnbc.com/rs/search/combinedcms/view.xml?partnerId=wrss01&id=100727362' },
  { name: 'BBC Business', url: 'https://feeds.bbci.co.uk/news/business/rss.xml' },
  { name: 'FT Markets', url: 'https://www.ft.com/markets?format=rss' }
];

// Optioneel: aparte RSS/kalender-feeds voor komende week (earnings, previews, macro)
const LOOKAHEAD_FEEDS = [
  // { name: 'Earnings Preview', url: '...' }
];

async function fetchItemsFromFeeds(feeds, { daysBack = null, maxPerFeed = 40, idOffset = 0 } = {}) {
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
          snippet: (item.contentSnippet || '').slice(0, 200).replace(/\n/g, ' '),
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

// Stap 1: Kies de 5 belangrijkste thema's/triggers voor de komende week
async function selectTop5WatchTopics(ai, contextItems, lookaheadItems) {
  const compactContext = contextItems
    .map(a => `[${a.id}] (${a.source}, ${a.date}) ${a.title} — ${a.snippet}`)
    .join('\n');

  const compactLookahead = lookaheadItems.length
    ? lookaheadItems.map(a => `[${a.id}] (${a.source}, ${a.date}) ${a.title} — ${a.snippet}`).join('\n')
    : '(Geen aparte vooruitblik-feeds ingesteld.)';

  const prompt = `
Je bent een financiële hoofdredacteur voor een maandagochtend-vooruitblik ("5 Things to Watch This Week").
Kies de 5 BELANGRIJKSTE thema's, aankomende events of lopende dossiers om deze week te volgen.

Geef UITSLUITEND geldig JSON terug in exact dit formaat:
[
  {
    "topic": "Korte, krachtige kop (max 5 woorden)",
    "articleIds": [1, 4, 12]
  }
]

Vooruitblik / kalender-items:
${compactLookahead}

Recente context (lopende dossiers):
${compactContext}
`;

  const response = await generateContentWithFallback(ai, prompt);
  return JSON.parse(response.text);
}

// Stap 2: Schrijf de Bloomberg Terminal-vooruitblik
async function generateOutlook(ai, topics, allItems) {
  const selectedContext = topics.map((t, index) => {
    const matched = t.articleIds
      .map(id => allItems.find(a => a.id === id))
      .filter(Boolean);

    const details = matched
      .map(m => `- [${m.id}] (${m.source}, ${m.date}) ${m.title}: ${m.snippet}`)
      .join('\n');

    return `### ${index + 1}. ${t.topic}\n${details}`;
  }).join('\n\n');

  const prompt = `
Je bent een redacteur in de stijl van een Bloomberg Terminal ("5 Things to Watch This Week").
Maak een strakke vooruitblik voor de komende week op basis van de geselecteerde items.

Regels per thema:
- Gebruik exact 3 korte, feitelijke bulletpoints: (1) verwachte trigger/event/datum indien bekend, (2) markt- of sectorfocus, (3) belangrijkste risico of scenario.
- Verzin GEEN uitkomsten, cijfers of exacte data die niet in de bronnen staan.
- Eindig elke bullet met de bron(nen) in een aparte array met het exacte [articleId].

Geef UITSLUITEND geldig JSON terug in dit formaat:
[
  {
    "number": 1,
    "title": "Fed & CPI: Rate Path Test",
    "bullets": [
      {
        "text": "Korte vooruitblik-zin.",
        "sources": [ { "name": "CNBC World", "articleId": 4 } ]
      }
    ]
  }
]

Bronnen:
${selectedContext}
`;

  const response = await generateContentWithFallback(ai, prompt);
  return JSON.parse(response.text);
}

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function renderHtml(items, itemsById) {
  const renderBadge = (source) => {
    const name = typeof source === 'string' ? source : source?.name;
    const articleId = typeof source === 'object' ? source?.articleId : undefined;
    const article = articleId != null ? itemsById.get(articleId) : undefined;

    if (!name) return '';

    if (article?.link) {
      return `<a class="badge" href="${escapeHtml(article.link)}" target="_blank" rel="noopener noreferrer">${escapeHtml(name)}</a>`;
    }
    return `<span class="badge">${escapeHtml(name)}</span>`;
  };

  const sections = items.map(item => `
    <div class="item">
      <h2>${item.number}. ${item.title}</h2>
      <ul>
        ${item.bullets.map(b => `
          <li>
            ${b.text}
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
  <title>5 Things to Watch This Week</title>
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
    a.badge {
      cursor: pointer;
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

    const lookaheadItems = await fetchItemsFromFeeds(LOOKAHEAD_FEEDS, { maxPerFeed: 30, idOffset: 0 });
    const contextItems = await fetchItemsFromFeeds(CONTEXT_FEEDS, {
      daysBack: 5,
      maxPerFeed: 25,
      idOffset: lookaheadItems.length
    });

    const allItems = [...lookaheadItems, ...contextItems];
    if (allItems.length === 0) {
      res.status(200).send('<p style="font-family: monospace;">Geen items gevonden voor de vooruitblik.</p>');
      return;
    }

    const top5 = await selectTop5WatchTopics(ai, contextItems, lookaheadItems);
    const outlook = await generateOutlook(ai, top5, allItems);
    const itemsById = new Map(allItems.map(a => [a.id, a]));
    const html = renderHtml(outlook, itemsById);

    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.status(200).send(html);
  } catch (err) {
    console.error(err);
    res.status(500).send(`Er ging iets mis: ${err.message}`);
  }
}
