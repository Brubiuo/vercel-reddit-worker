// --- CRITICAL: Hybrid User-Agent (Kept the fix) ---
const SUBREDDIT = 'asx_bets'; 
const REDDIT_BASE = `https://www.reddit.com/r/${SUBREDDIT}`;

// This is the hybrid User-Agent that fixes the 403 error:
const REDDIT_USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36 CFWorker-ASX-Bot-by-/u/Brubiu'; 

// --- Core Helper: Robust Fetch (No Changes) ---
async function safeRedditFetch(endpoint, { timeoutMs = 8000, retries = 3, backoff = 1500, method = 'GET' } = {}) {
    for (let i = 0; i <= retries; i++) {
        // NOTE: AbortController is supported in Vercel Edge Functions
        const ctl = new AbortController();
        const timeout = timeoutMs + i * 300; 
        const to = setTimeout(() => ctl.abort(), timeout);

        try {
            const response = await fetch(endpoint, {
                method: method,
                headers: { 
                    'User-Agent': REDDIT_USER_AGENT, 
                    'Accept': 'application/json' 
                },
                // Vercel Edge does not use the standard Cache API, so 'cache: no-store' is fine
                cache: 'no-store', 
                signal: ctl.signal,
            });
            clearTimeout(to);

            if (response.ok) {
                return response;
            }
            
            if (response.status === 404 || response.status === 400 || response.status === 429) {
                // Do not retry on these fatal client/rate-limit errors
                throw new Error(`Reddit Fetch Failed: HTTP ${response.status}`);
            }

            console.warn(`Error ${response.status} hit. Retrying in ${backoff * (i + 1) / 1000}s...`);

        } catch (e) {
            clearTimeout(to);
            const isTimeout = e.name === 'AbortError' || e.message === 'The user aborted a request.';

            if (i === retries) {
                const finalMsg = isTimeout ? 'Request Timeout' : e.message || 'Network Error';
                throw new Error(`Reddit Fetch Failed: ${finalMsg}`);
            }
        }
        
        await new Promise(resolve => setTimeout(resolve, backoff * (i + 1)));
    }
    
    throw new Error('All fetch attempts failed.');
}

// --- CORS & JSON Helpers (Simplified - No Global Cache) ---
// Note: We are removing the Cloudflare-specific global 'caches' object. 
// Vercel Edge has its own Cache API if needed, but we'll simplify here.

const CORS_HEADERS = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, X-Requested-With',
    'Content-Type': 'application/json',
};

function jsonResponse(data, status = 200, extraHeaders = {}) {
    return new Response(JSON.stringify(data), {
        status: status,
        headers: { ...CORS_HEADERS, ...extraHeaders },
    });
}

// --- Ticker Detection Helper (No changes) ---
const TICKER_RE = /\b(\$?[A-Z]{3,5}(?:[.-][A-Z]{1,2})?|\$[A-Z]{1,2})\b/g;

function extractUniqueTickers(text){ 
    if(!text) return []; 
    const set=new Set(); 
    const allowed = new Set(["BHP", "CBA", "WBC", "ANZ", "NAB", "CSL", "RIO", "FMG", "APT", "XRO", "WES", "WOW", "TLS"]); 

    for(const m of (text.match(TICKER_RE)||[])){ 
        const hadDollar = m.startsWith('$');
        const sym = m.replace(/^\$/, '').toUpperCase();

        if (hadDollar || sym.length >= 3 || allowed.has(sym)) {
            set.add(sym);
        }
    } 
    return [...set]; 
}

// Helper to map Reddit comment/post data (No changes)
function mapComment(c, postTitle = '', postPermalink = '') {
    return {
        id: c.id,
        name: c.name,
        author: c.author,
        body: c.body,
        body_html: c.body_html,
        created_utc: c.created_utc,
        score: c.score,
        permalink: `https://www.reddit.com${c.permalink}`,
        link_id: c.link_id?.replace('t3_', ''),
        parent_id: c.parent_id?.replace('t1_', '')?.replace('t3_', ''),
        postTitle: postTitle || c.link_title || '',
        postPermalink: postPermalink || (c.link_permalink ? `https://www.reddit.com${c.link_permalink}` : undefined)
    };
}
function mapPost(p) {
    return { 
        id: p.id, 
        title: p.title, 
        author: p.author, 
        permalink: `https://www.reddit.com${p.permalink}`, 
        created_utc: p.created_utc, 
        score: p.score, 
        comments: p.num_comments, 
        selftext_html: p.selftext_html, 
    };
}

// --- NEW CORE HYDRATION HELPER (No changes) ---
async function getFullCommentsBodyBatch(ids) {
    if (!ids || ids.length === 0) return [];
    
    const names = ids.map(id => `t1_${id}`).join(',');
    const endpoint = `https://www.reddit.com/api/info.json?id=${names}`;
    
    try {
        const redditResponse = await safeRedditFetch(endpoint, { timeoutMs: 12000 });
        const data = await redditResponse.json();
        const children = data?.data?.children || [];
        
        return children.map(child => mapComment(child.data));
    } catch (error) {
        console.error(`Failed to fetch full comment bodies in batch:`, error.message);
    }
    return []; 
}


// --- API Implementation Functions (Modified Cache Handling) ---

async function getRecentPosts() {
    const endpoint = `${REDDIT_BASE}/hot.json?limit=10`;
    try {
        const redditResponse = await safeRedditFetch(endpoint);
        const data = await redditResponse.json();
        if (!data?.data?.children) throw new Error('Invalid Reddit JSON structure.');
        
        const posts = data.data.children.map(child => mapPost(child.data));
        
        const cacheHeaders = { 'Cache-Control': 'public, max-age=120, s-maxage=120' };
        return jsonResponse({ posts }, 200, cacheHeaders);
    } catch (error) {
        return jsonResponse({ error: 'Failed to fetch posts from Reddit', details: error.message }, 500);
    }
}

async function getRecentComments(request) {
    // 💥 REMOVED Cloudflare-specific 'caches.default' logic 💥
    // Vercel Cache is configured differently. We will rely on Vercel's Edge caching 
    // based on the response headers.

    const endpoint = `${REDDIT_BASE}/comments.json?limit=10`;
    
    try {
        const redditResponse = await safeRedditFetch(endpoint);
        const data = await redditResponse.json();
        
        const items = (data?.data?.children || [])
            .map(child => child.data)
            .filter(c => c.author.toLowerCase() !== 'automoderator' && c.author !== '[deleted]' && c.author !== '[removed]')
            .map(comment => ({
                comment: mapComment(comment),
                post: {
                    id: comment.link_id?.replace('t3_', ''),
                    title: comment.link_title || comment.link_id,
                    permalink: `https://www.reddit.com${comment.link_permalink}`,
                },
                parents: [],
            }));
        
        // Use max-age 30s for Vercel (was 5s)
        const cacheHeaders = { 'Cache-Control': 'public, max-age=30, s-maxage=30' }; 
        return jsonResponse({ items }, 200, cacheHeaders);

    } catch (error) {
        return jsonResponse({ error: 'Failed to fetch recent comment from Reddit', details: error.message }, 500);
    }
}


async function getSeedData(request) {
    const endpoint = `${REDDIT_BASE}/comments.json?limit=500`;
    try {
        const redditResponse = await safeRedditFetch(endpoint);
        const data = await redditResponse.json();
        
        const allComments = (data?.data?.children || [])
            .map(child => child.data)
            .filter(c => c.author.toLowerCase() !== 'automoderator' && c.author !== '[deleted]' && c.author !== '[removed]');

        const entries = [];
        
        for (const c of allComments) {
            const plainText = c.body || '';
            const tickers = extractUniqueTickers(plainText);
            
            for (const sym of tickers) {
                entries.push({
                    sym: sym,
                    t: c.created_utc * 1000,
                    commentId: c.id,
                    author: c.author,
                    score: c.score,
                    ...mapComment(c, c.link_title, c.link_permalink) 
                });
            }
        }

        const cacheHeaders = { 'Cache-Control': 'public, max-age=300, s-maxage=300' };
        return jsonResponse({ entries }, 200, cacheHeaders);
    } catch (error) {
        return jsonResponse({ error: 'Failed to fetch seed data from Reddit', details: error.message }, 500);
    }
}


async function getCommentsByTicker(request) {
    const url = new URL(request.url);
    const sym = url.searchParams.get('sym')?.toUpperCase();
    if (!sym) { return jsonResponse({ error: 'Missing ticker symbol (sym)' }, 400); }
    
    // ... logic remains the same ...
    const endpoint = `${REDDIT_BASE}/comments.json?limit=100`; 
    
    try {
        const redditResponse = await safeRedditFetch(endpoint);
        const data = await redditResponse.json();
        
        const items = (data?.data?.children || [])
            .map(child => child.data)
            .filter(c => c.author.toLowerCase() !== 'automoderator' && c.author !== '[deleted]' && c.author !== '[removed]');

        const commentsToHydrate = [];
        const commentIds = [];
        
        const symRegex = new RegExp(`(?:\\s|^|\\(|\\$)(${sym})\\b`, 'i'); 

        for (const c of items) {
            const text = c.body || '';
            if (symRegex.test(text)) {
                commentsToHydrate.push(mapComment(c));
                commentIds.push(c.id);
            }
        }
        
        const fullCommentList = await getFullCommentsBodyBatch(commentIds);
        const fullCommentMap = new Map(fullCommentList.map(c => [c.id, c]));
        
        const finalComments = commentsToHydrate.map(initialItem => {
            const fullData = fullCommentMap.get(initialItem.id);
            if (fullData && fullData.body_html) {
                return { ...initialItem, ...fullData };
            }
            return initialItem;
        });

        const cacheHeaders = { 'Cache-Control': 'public, max-age=300, s-maxage=300' };
        return jsonResponse(finalComments, 200, cacheHeaders);
    } catch (error) {
        return jsonResponse({ error: 'Failed to fetch comments by ticker', details: error.message }, 500);
    }
}


// --- VERCEL EDGE FUNCTION ENTRY POINT ---
/**
 * @param {Request} request
 * @returns {Response}
 */
export default async function handler(request) {
    const url = new URL(request.url);

    // Vercel routes all requests that hit /api/posts.js to this function.
    // We now use the URL search params to determine the internal route.
    
    // Check for OPTIONS requests (CORS preflight)
    if (request.method === 'OPTIONS') {
        return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    try {
        // Vercel's simplest routing uses query parameters to determine the sub-route.
        // If the URL is /api/posts?route=posts, it calls getRecentPosts().
        const route = url.searchParams.get('route'); 

        switch (route) {
            case 'health':
                return jsonResponse({ ok: true, timestamp: Date.now() });

            case 'posts':
                return getRecentPosts();

            case 'recent_comments':
                return getRecentComments(request);
                
            case 'seed': 
                return getSeedData(request);
                
            case 'by_ticker': 
                return getCommentsByTicker(request); 

            default:
                // If no 'route' parameter is provided, show a help message
                return jsonResponse({ 
                    error: 'Invalid route parameter. Append ?route=... to the URL.', 
                    available_routes: ['health', 'posts', 'recent_comments', 'seed', 'by_ticker'] 
                }, 400);
        }
    } catch (error) {
        console.error(`Request failed for ${url.pathname}:`, error);
        return jsonResponse({ error: 'Internal API error', message: error.message }, 500);
    }
}