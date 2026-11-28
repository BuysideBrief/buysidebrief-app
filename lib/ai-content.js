/**
 * AI Content Generator
 * 
 * Uses the Anthropic API to generate:
 * 1. Market context — a 2-3 sentence editorial paragraph about today's market + signals
 * 2. "Why it matters" blurbs — unique, conversational context for each top pick
 * 3. Weekly deep dive — pattern analysis for the Saturday digest
 * 4. Social snippets — tweet-length summaries for social media
 * 
 * Falls back gracefully to template-based content if the API is unavailable.
 */

const {
  CLAUDE_MODEL,
  CLAUDE_OUTPUT_CONFIG,
  THINKING_HEADROOM_TOKENS,
  firstText,
} = require('./claude-model');

const ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY || '';
const FETCH_TIMEOUT_MS = 25000;

/**
 * Call the Anthropic API.
 */
async function callClaude(prompt, maxTokens = 300) {
  if (!ANTHROPIC_API_KEY) return null;

  try {
    const res = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': ANTHROPIC_API_KEY,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model: CLAUDE_MODEL,
        max_tokens: maxTokens + THINKING_HEADROOM_TOKENS,
        output_config: CLAUDE_OUTPUT_CONFIG,
        messages: [{ role: 'user', content: prompt }],
      }),
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });

    if (!res.ok) {
      console.error(`Anthropic API error: ${res.status}`);
      return null;
    }

    const data = await res.json();
    if (data.stop_reason === 'refusal') {
      console.error('Anthropic API declined the request');
      return null;
    }
    return firstText(data)?.trim() || null;
  } catch (e) {
    console.error('Anthropic API call failed:', e.message);
    return null;
  }
}

/**
 * Generate an AI-written market context paragraph.
 * Replaces the hardcoded "Markets sold off." one-liner.
 * 
 * @param {object} marketOverview - { indices: [...], summary: "..." }
 * @param {array} topSignals - top scored filings for today
 * @returns {string} 2-3 sentence market context
 */
async function generateMarketContext(marketOverview, topSignals) {
  if (!marketOverview?.indices?.length) return null;

  const indexData = marketOverview.indices
    .map(i => `${i.label}: ${i.isPositive ? '+' : ''}${i.changePercent?.toFixed(2)}%`)
    .join(', ');

  const signalSummary = topSignals
    .filter(f => f.tier === 'top_pick' || f.tier === 'feature')
    .slice(0, 3)
    .map(f => {
      const action = f.summary.buyCount > 0 ? 'bought' : 'sold';
      const value = f.summary.buyCount > 0 ? f.summary.totalBuyValue : f.summary.totalSellValue;
      const valueStr = value >= 1_000_000 ? `$${(value / 1_000_000).toFixed(1)}M` : `$${(value / 1_000).toFixed(0)}K`;
      return `${f.officerTitle || (f.isDirector ? 'Director' : 'Insider')} at $${f.ticker} ${action} ${valueStr}`;
    })
    .join('; ');

  const prompt = `You are the editorial voice of Buyside Brief, a daily SEC insider trading newsletter. Write 2-3 sentences of market context for today's email.

Today's market data: ${indexData}

Today's top insider signals: ${signalSummary || 'Quiet day — no major signals'}

Rules:
- Write like a smart friend explaining markets over coffee, not a Bloomberg terminal
- Connect the market move to today's insider signals when relevant (e.g. "insiders buying into the dip" or "buying despite the rally")
- If there's no connection, just set the scene briefly
- Never give investment advice or predictions
- No bullet points, no headers — just flowing prose
- Keep it under 50 words
- Do not use the word "amidst"`;

  const result = await callClaude(prompt, 150);
  return result;
}

/**
 * Generate an AI-written "Why it matters" blurb for a filing.
 * Replaces the template-based blurbs in context-enricher.js.
 * 
 * @param {object} filing - scored + enriched filing
 * @returns {string} conversational paragraph
 */
async function generateWhyItMattersAI(filing) {
  const title = filing.officerTitle || (filing.isDirector ? 'Director' : 'Insider');
  const name = filing.ownerName || 'An insider';
  const ticker = filing.ticker || 'the company';
  const buyValue = filing.summary?.totalBuyValue || 0;
  const valueStr = buyValue >= 1_000_000 ? `$${(buyValue / 1_000_000).toFixed(1)}M` : `$${(buyValue / 1_000).toFixed(0)}K`;

  let priceContext = '';
  if (filing.priceContext) {
    const pc = filing.priceContext;
    if (pc.nearLow) priceContext = `The stock is trading ${pc.pctFromLow.toFixed(0)}% above its 52-week low of $${pc.low52w}. The 52-week high is $${pc.high52w}.`;
    else if (pc.nearHigh) priceContext = `The stock is near its 52-week high of $${pc.high52w}.`;
    else if (pc.pctFromHigh < -25) priceContext = `The stock is down ${Math.abs(pc.pctFromHigh).toFixed(0)}% from its 52-week high of $${pc.high52w}.`;
  }

  let historyContext = '';
  if (filing.insiderHistory) {
    const h = filing.insiderHistory;
    if (h.isFirstFiling) historyContext = 'This is their first purchase at this company.';
    else if (h.daysSinceLastBuy) historyContext = `Last filed ${h.daysSinceLastBuy} days ago. ${h.filingCount} total filings at this company.`;
  }

  const signals = (filing.signals || []).join('. ');

  const prompt = `You are the editorial voice of Buyside Brief, a daily SEC insider trading newsletter. Write a "Why it matters" paragraph for this insider trade.

Filing data:
- ${title} "${name}" bought ${valueStr} of $${ticker} (${filing.issuerName || ticker})
- Score: ${filing.score}/100
- Signals: ${signals}
- Discretionary (not pre-scheduled): ${!filing.has10b51Plan}
- Is 10%+ owner: ${filing.isTenPercentOwner || false}
${priceContext ? `- Price context: ${priceContext}` : ''}
${historyContext ? `- History: ${historyContext}` : ''}

Rules:
- Write 2-3 sentences max
- Sound like a smart friend explaining over coffee — conversational, not robotic
- Highlight what makes THIS specific trade interesting
- Never give investment advice or say "you should buy/sell"
- Don't start with "When a CEO..." or other generic openers — be specific to this trade
- No bullet points, no headers — just flowing prose
- Do NOT include "Why it matters:" or any prefix — just write the paragraph directly
- Do NOT use markdown formatting like ** or ## — plain text only`;

  let result = await callClaude(prompt, 200);
  // Strip any markdown formatting that slipped through
  if (result) {
    result = result
      .replace(/\*\*Why it matters:\*\*\s*/gi, '')
      .replace(/\*\*/g, '')
      .replace(/^#+\s*/gm, '')
      .trim();
  }
  return result;
}

/**
 * Generate a weekly deep dive analysis.
 * 
 * @param {array} weekPicks - this week's picks
 * @param {object} scorecard - current scorecard data
 * @returns {string} 2-3 paragraph analysis
 */
/**
 * Largest single buy of the week across featured picks and notable buys.
 * Computed in code so the intro never has to guess at "the week's largest".
 */
function findLargestBuy(weekPicks, notable) {
  const all = [...(weekPicks || []), ...(notable || [])];
  let best = null;
  for (const b of all) {
    if ((b?.buyValue || 0) > (best?.buyValue || 0)) best = b;
  }
  return best;
}

function formatUsd(num) {
  const n = num || 0;
  if (n >= 1_000_000) return `$${(n / 1_000_000).toFixed(1)}M`;
  return `$${(n / 1_000).toFixed(0)}K`;
}

function buildWeeklyDeepDivePrompt(weekPicks, scorecard, notable = []) {
  const pickSummary = [...(weekPicks || [])]
    .sort((a, b) => (b.score || 0) - (a.score || 0))
    .slice(0, 8)
    .map(p => `$${p.ticker} (${p.ownerName}, ${p.officerTitle || 'Insider'}, bought ${formatUsd(p.buyValue)}, score ${p.score})`)
    .join('\n');

  const notableList = (notable || []).slice(0, 8);
  const notableSummary = notableList
    .map(n => `$${n.ticker} (${n.ownerName}, ${n.officerTitle || (n.isDirector ? 'Director' : 'Insider')}, bought ${formatUsd(n.buyValue)})`)
    .join('\n');

  const largest = findLargestBuy(weekPicks, notableList);
  const largestLine = largest
    ? `Largest single insider buy this week by dollar size: $${largest.ticker} (${largest.ownerName}, ${formatUsd(largest.buyValue)}).`
    : '';

  return `You are the editorial voice of Buyside Brief, a weekly SEC insider trading newsletter. Write a 2-3 paragraph "Week in Review" analysis.

This week's insider signals:
${pickSummary}
${notableSummary ? `
Also notable this week (large-cap buys that did not score as picks):
${notableSummary}
` : ''}
${largestLine}

Scorecard: ${scorecard?.winRate || 'N/A'}% win rate across ${scorecard?.totalPicks || 0} all-time picks, avg return ${scorecard?.avgReturn || 'N/A'}%

Rules:
- Look for patterns: are insiders clustering in a sector? Buying the dip? Adding to winners?
- Be conversational — "Here's what caught our eye this week"
- Mention specific tickers and names — the data makes it credible
- If you call any buy the week's largest or biggest, it must be the one named above as the largest
- Close with a forward-looking observation (not advice) like "worth watching next week"
- Never give investment advice
- Keep it under 150 words
- No bullet points or headers — flowing editorial prose`;
}

async function generateWeeklyDeepDive(weekPicks, scorecard, notable = []) {
  if (!weekPicks || weekPicks.length === 0) return null;
  const prompt = buildWeeklyDeepDivePrompt(weekPicks, scorecard, notable);
  const result = await callClaude(prompt, 400);
  return result;
}

/**
 * Generate a social media snippet from today's top signal.
 * 
 * @param {object} topSignal - the highest-scored filing
 * @returns {string} tweet-length summary
 */
async function generateSocialSnippet(topSignal) {
  if (!topSignal) return null;

  const title = topSignal.officerTitle || (topSignal.isDirector ? 'Director' : 'Insider');
  const buyValue = topSignal.summary?.totalBuyValue || 0;
  const valueStr = buyValue >= 1_000_000 ? `$${(buyValue / 1_000_000).toFixed(1)}M` : `$${(buyValue / 1_000).toFixed(0)}K`;

  const prompt = `Write a tweet (under 280 characters) about this SEC insider trade for the Buyside Brief newsletter account.

${title} at $${topSignal.ticker} just bought ${valueStr} of stock. Score: ${topSignal.score}/100. ${(topSignal.signals || []).slice(0, 2).join('. ')}.

Rules:
- Lead with the most interesting fact
- Include the ticker with $
- End with "Free daily signals → buysidebrief.com"
- No hashtags
- Punchy and conversational, not salesy
- Under 280 characters total`;

  const result = await callClaude(prompt, 100);
  return result;
}

module.exports = {
  callClaude,
  generateMarketContext,
  generateWhyItMattersAI,
  generateWeeklyDeepDive,
  buildWeeklyDeepDivePrompt,
  findLargestBuy,
  generateSocialSnippet,
};
