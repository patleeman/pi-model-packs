import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export interface SearchResult {
  title: string;
  url: string;
  snippet: string;
}

const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_FETCH_CHARS = 12_000;
const USER_AGENT =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

function decodeHtmlEntities(input: string): string {
  return input
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&nbsp;/g, " ")
    .replace(/&#(\d+);/g, (_, dec) => String.fromCharCode(Number(dec)))
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
}

/** Convert raw HTML into compact, LLM-friendly plain text / Markdown. */
export function htmlToReadableText(html: string, maxChars = DEFAULT_MAX_FETCH_CHARS): string {
  let text = html
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ")
    .replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript>/gi, " ")
    .replace(/<svg\b[^>]*>[\s\S]*?<\/svg>/gi, " ")
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<(h[1-6])\b[^>]*>([\s\S]*?)<\/\1>/gi, "\n\n## $2\n\n")
    .replace(/<(li)\b[^>]*>/gi, "\n- ")
    .replace(/<(p|div|section|article|br|tr|blockquote)\b[^>]*>/gi, "\n")
    .replace(/<[^>]+>/g, " ");

  text = decodeHtmlEntities(text)
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n[ \t]+/g, "\n")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  if (text.length > maxChars) {
    return `${text.slice(0, maxChars)}\n\n[... truncated at ${maxChars} chars]`;
  }
  return text;
}

function withTimeout(signal: AbortSignal | undefined, ms = DEFAULT_TIMEOUT_MS): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(ms);
  if (!signal) return timeoutSignal;
  return AbortSignal.any([signal, timeoutSignal]);
}

async function searchSearxng(
  query: string,
  limit: number,
  baseUrl: string,
  signal?: AbortSignal,
): Promise<SearchResult[]> {
  const url = new URL("/search", baseUrl);
  url.searchParams.set("q", query);
  url.searchParams.set("format", "json");
  const res = await fetch(url, { signal: withTimeout(signal) });
  if (!res.ok) throw new Error(`SearXNG HTTP ${res.status}`);
  const data = (await res.json()) as { results?: Array<{ title?: string; url?: string; content?: string }> };
  return (data.results ?? []).slice(0, limit).map((r) => ({
    title: r.title ?? "(untitled)",
    url: r.url ?? "",
    snippet: (r.content ?? "").trim(),
  }));
}

async function searchExa(
  query: string,
  limit: number,
  apiKey: string,
  signal?: AbortSignal,
): Promise<SearchResult[]> {
  const res = await fetch("https://api.exa.ai/search", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-api-key": apiKey,
    },
    body: JSON.stringify({
      query,
      numResults: limit,
      contents: { highlights: { numSentences: 3 } },
    }),
    signal: withTimeout(signal),
  });
  if (!res.ok) throw new Error(`Exa HTTP ${res.status}`);
  const data = (await res.json()) as {
    results?: Array<{ title?: string; url?: string; highlights?: string[]; text?: string }>;
  };
  return (data.results ?? []).slice(0, limit).map((r) => ({
    title: r.title ?? "(untitled)",
    url: r.url ?? "",
    snippet: (r.highlights?.join(" ") ?? r.text ?? "").slice(0, 400).trim(),
  }));
}

async function searchBrave(
  query: string,
  limit: number,
  apiKey: string,
  signal?: AbortSignal,
): Promise<SearchResult[]> {
  const url = new URL("https://api.search.brave.com/res/v1/web/search");
  url.searchParams.set("q", query);
  url.searchParams.set("count", String(limit));
  const res = await fetch(url, {
    headers: {
      accept: "application/json",
      "x-subscription-token": apiKey,
    },
    signal: withTimeout(signal),
  });
  if (!res.ok) throw new Error(`Brave HTTP ${res.status}`);
  const data = (await res.json()) as {
    web?: { results?: Array<{ title?: string; url?: string; description?: string }> };
  };
  return (data.web?.results ?? []).slice(0, limit).map((r) => ({
    title: r.title ?? "(untitled)",
    url: r.url ?? "",
    snippet: (r.description ?? "").trim(),
  }));
}

async function searchTavily(
  query: string,
  limit: number,
  apiKey: string,
  signal?: AbortSignal,
): Promise<SearchResult[]> {
  const res = await fetch("https://api.tavily.com/search", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ api_key: apiKey, query, max_results: limit }),
    signal: withTimeout(signal),
  });
  if (!res.ok) throw new Error(`Tavily HTTP ${res.status}`);
  const data = (await res.json()) as {
    results?: Array<{ title?: string; url?: string; content?: string }>;
  };
  return (data.results ?? []).slice(0, limit).map((r) => ({
    title: r.title ?? "(untitled)",
    url: r.url ?? "",
    snippet: (r.content ?? "").slice(0, 400).trim(),
  }));
}

/** Parse DuckDuckGo HTML search results (zero-key fallback). */
export function parseDuckDuckGoHtml(html: string, limit: number): SearchResult[] {
  const results: SearchResult[] = [];
  const linkRe = /<a[^>]*class="[^"]*result__a[^"]*"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;
  const snippetRe = /<(?:a|div)[^>]*class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/(?:a|div)>/i;

  const matches: Array<{ index: number; end: number; href: string; title: string }> = [];
  let m: RegExpExecArray | null;
  while ((m = linkRe.exec(html)) !== null && matches.length < limit) {
    matches.push({
      index: m.index,
      end: linkRe.lastIndex,
      href: m[1] ?? "",
      title: m[2] ?? "",
    });
  }

  for (let i = 0; i < matches.length; i++) {
    const cur = matches[i];
    const nextStart = i + 1 < matches.length ? matches[i + 1].index : Math.min(html.length, cur.end + 2500);
    const slice = html.slice(cur.end, nextStart);
    const sm = snippetRe.exec(slice);

    let href = decodeHtmlEntities(cur.href);
    const uddg = /[?&]uddg=([^&]+)/.exec(href);
    if (uddg) {
      try {
        href = decodeURIComponent(uddg[1]);
      } catch {
        // keep original href
      }
    }
    const title = decodeHtmlEntities(cur.title.replace(/<[^>]+>/g, "")).trim();
    const snippet = decodeHtmlEntities((sm?.[1] ?? "").replace(/<[^>]+>/g, "")).trim();
    if (title && href) {
      results.push({ title, url: href, snippet });
    }
  }
  return results;
}

async function searchDuckDuckGo(
  query: string,
  limit: number,
  signal?: AbortSignal,
): Promise<SearchResult[]> {
  const url = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`;
  const res = await fetch(url, {
    headers: { "user-agent": USER_AGENT },
    signal: withTimeout(signal),
  });
  if (!res.ok) throw new Error(`DuckDuckGo HTTP ${res.status}`);
  const html = await res.text();
  return parseDuckDuckGoHtml(html, limit);
}

function readFallbackEnvKey(key: string): string | undefined {
  if (process.env[key]) return process.env[key];
  const envPath = join(homedir(), ".config", "agent-keys", ".env");
  if (!existsSync(envPath)) return undefined;
  try {
    const lines = readFileSync(envPath, "utf8").split(/\r?\n/);
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const match = /^(?:export\s+)?([A-Z0-9_]+)\s*=\s*(.*)$/.exec(trimmed);
      if (match && match[1] === key) {
        return match[2].trim().replace(/^['"]|['"]$/g, "");
      }
    }
  } catch {
    // ignore unreadable env file
  }
  return undefined;
}

export async function runWebSearch(
  query: string,
  limit = 6,
  signal?: AbortSignal,
): Promise<{ provider: string; results: SearchResult[] }> {
  const capped = Math.max(1, Math.min(limit, 10));

  const searxngUrl = readFallbackEnvKey("SEARXNG_URL");
  if (searxngUrl) {
    return { provider: "searxng", results: await searchSearxng(query, capped, searxngUrl, signal) };
  }
  const exaKey = readFallbackEnvKey("EXA_API_KEY");
  if (exaKey) {
    return { provider: "exa", results: await searchExa(query, capped, exaKey, signal) };
  }
  const braveKey = readFallbackEnvKey("BRAVE_API_KEY");
  if (braveKey) {
    return { provider: "brave", results: await searchBrave(query, capped, braveKey, signal) };
  }
  const tavilyKey = readFallbackEnvKey("TAVILY_API_KEY");
  if (tavilyKey) {
    return { provider: "tavily", results: await searchTavily(query, capped, tavilyKey, signal) };
  }
  return { provider: "duckduckgo", results: await searchDuckDuckGo(query, capped, signal) };
}

export async function runWebFetch(
  url: string,
  maxChars = DEFAULT_MAX_FETCH_CHARS,
  signal?: AbortSignal,
): Promise<{ url: string; contentType: string; text: string }> {
  const parsed = new URL(url);
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("Only http:// and https:// URLs are supported.");
  }

  const res = await fetch(parsed, {
    headers: { "user-agent": USER_AGENT, accept: "text/html,application/json,text/plain,*/*" },
    redirect: "follow",
    signal: withTimeout(signal),
  });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} ${res.statusText}`);
  }

  const contentType = res.headers.get("content-type") ?? "text/plain";
  const raw = await res.text();
  const cappedMax = Math.max(500, Math.min(maxChars, 40_000));
  const text = contentType.includes("html")
    ? htmlToReadableText(raw, cappedMax)
    : raw.length > cappedMax
      ? `${raw.slice(0, cappedMax)}\n\n[... truncated at ${cappedMax} chars]`
      : raw;

  return { url: res.url || url, contentType, text };
}

export const webSearchToolDefinition = {
  name: "web_search",
  label: "Web Search",
  description:
    "Search the web and return compact titles, URLs, and snippets. Uses SEARXNG_URL, EXA_API_KEY, BRAVE_API_KEY, or TAVILY_API_KEY if configured, otherwise DuckDuckGo.",
  promptSnippet: "web_search(query, limit?): Search the web for current information and URLs.",
  executionMode: "parallel" as const,
  parameters: {
    type: "object",
    properties: {
      query: { type: "string", description: "Search query" },
      limit: {
        type: "integer",
        minimum: 1,
        maximum: 10,
        description: "Max number of results (default 6)",
      },
    },
    required: ["query"],
    additionalProperties: false,
  },
  async execute(
    _toolCallId: string,
    params: { query: string; limit?: number },
    signal: AbortSignal | undefined,
  ) {
    const { provider, results } = await runWebSearch(params.query, params.limit ?? 6, signal);
    if (results.length === 0) {
      return {
        content: [{ type: "text", text: `No web results found for "${params.query}" (via ${provider}).` }],
        details: { provider, count: 0 },
      };
    }
    const formatted = results
      .map((r, i) => `${i + 1}. **${r.title}**\n   ${r.url}${r.snippet ? `\n   ${r.snippet}` : ""}`)
      .join("\n\n");
    return {
      content: [{ type: "text", text: formatted }],
      details: { provider, count: results.length },
    };
  },
};

export const webFetchToolDefinition = {
  name: "web_fetch",
  label: "Web Fetch",
  description:
    "Fetch an HTTP/HTTPS URL and return compact readable text/Markdown (HTML boilerplate stripped, length-capped for local model contexts).",
  promptSnippet: "web_fetch(url, maxChars?): Fetch a web page and extract clean readable text.",
  executionMode: "parallel" as const,
  parameters: {
    type: "object",
    properties: {
      url: { type: "string", description: "The http:// or https:// URL to fetch" },
      maxChars: {
        type: "integer",
        minimum: 500,
        maximum: 40000,
        description: "Maximum characters to return (default 12000)",
      },
    },
    required: ["url"],
    additionalProperties: false,
  },
  async execute(
    _toolCallId: string,
    params: { url: string; maxChars?: number },
    signal: AbortSignal | undefined,
  ) {
    const { url, contentType, text } = await runWebFetch(params.url, params.maxChars, signal);
    return {
      content: [{ type: "text", text: `URL: ${url}\nContent-Type: ${contentType}\n\n${text}` }],
      details: { url, contentType, chars: text.length },
    };
  },
};
