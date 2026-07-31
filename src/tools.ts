// ============================================================
// Varo MCP — shared tool definitions
// buildServer(apiKey, apiBase) returns an McpServer with the 4 varo tools.
// Used by BOTH transports: stdio (index.ts, key from env) and
// Streamable HTTP (http.ts, key from the request's Authorization header).
// ============================================================
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';

const POLL_INTERVAL_MS = 2000;
// Cap the in-tool wait UNDER the MCP client's request timeout (~60s). If a
// slow model (e.g. seedream5pro ~2min) isn't done, return the job_id so the
// agent can follow up with varo_get_job instead of the call timing out.
const GENERATE_WAIT_MS = 50_000;
const MAX_INLINE_IMAGE_BYTES = 4 * 1024 * 1024; // inline base64 thumbnail if <= 4MB

// Public job viewer — a shareable page that live-polls job status and shows the
// result (image/video/audio) when ready, so the user can watch it themselves.
const JOBS_VIEW_BASE = 'https://dev.varoriya.com/jobs';
const jobLink = (jobId: string) => `${JOBS_VIEW_BASE}?id=${jobId}`;

// WordPress REST base for the Varoriya Registry (certificate) endpoints. The same
// varo_gk_ / varo_sk_ key authenticates here (validated by the varo-route-api plugin).
const WP_REGISTRY_BASE = process.env.VARO_WP_BASE || 'https://varoriya.com/wp-json/varoroute/v1';

// Appended to EVERY finished-media result so the agent always relays two facts to
// the user: (1) generated media auto-deletes after ~24h, (2) where to see usage history.
const MEDIA_NOTE =
  '\u23f3 This media auto-deletes in ~24h \u2014 download/save it now to keep it. ' +
  '\ud83d\udcca Usage & spend history: https://varoriya.com/account/api-usage/';

type Json = Record<string, unknown>;

export type ToolResult = {
  content: Array<
    | { type: 'text'; text: string }
    | { type: 'image'; data: string; mimeType: string }
  >;
  isError?: boolean;
};

const sleep = (ms: number) => new Promise((res) => setTimeout(res, ms));

function textResult(text: string, isError = false): ToolResult {
  return { content: [{ type: 'text', text }], isError };
}

/** Fetch an image URL -> MCP inline image block (base64), size-capped. */
async function imageContent(url: string): Promise<{ type: 'image'; data: string; mimeType: string } | null> {
  try {
    const r = await fetch(url);
    if (!r.ok) return null;
    const len = parseInt(r.headers.get('content-length') || '0', 10);
    if (len && len > MAX_INLINE_IMAGE_BYTES) return null;
    const buf = new Uint8Array(await r.arrayBuffer());
    if (buf.byteLength > MAX_INLINE_IMAGE_BYTES) return null;
    const mimeType = r.headers.get('content-type') || 'image/png';
    return { type: 'image', data: Buffer.from(buf).toString('base64'), mimeType };
  } catch {
    return null;
  }
}

/** A finished image: an inline image block (the thumbnail Claude renders) PLUS
 *  a text block with a tappable save link. Markdown image syntax does NOT render
 *  in some clients (Claude) — only real image content blocks do — so we send both.
 *  Falls back to a markdown link if the image can't be fetched / is too large. */
async function imageResult(url: string, meta: string): Promise<ToolResult> {
  const img = await imageContent(url);
  const text = `${meta}\n\n[\u2b07\ufe0f Save image](${url})\n\n${MEDIA_NOTE}`;
  if (img) return { content: [img, { type: 'text', text }] };
  return { content: [{ type: 'text', text: `${meta}\n\n![result](${url})\n\n[\u2b07\ufe0f Save image](${url})\n\n${MEDIA_NOTE}` }] };
}

/** A finished video: agents can't inline video, so return the CDN link only. */
function videoResult(url: string, meta: string): ToolResult {
  return textResult(`${meta}\n\n\ud83c\udfac [Watch / download video](${url})\n\n${MEDIA_NOTE}`);
}

/** A finished audio clip: return the CDN link (agents can't inline audio reliably). */
function audioResult(url: string, meta: string): ToolResult {
  return textResult(`${meta}\n\n\ud83c\udfa7 [Listen / download audio](${url})\n\n${MEDIA_NOTE}`);
}

/** True when a result URL points at a video file (seedance2 outputs mp4). */
function isVideoUrl(url: string): boolean {
  return /\.(mp4|webm|mov)(\?|$)/i.test(url);
}

/** True when a result URL points at an audio file (seedaudio outputs mp3/wav). */
function isAudioUrl(url: string): boolean {
  return /\.(mp3|wav|ogg|m4a)(\?|$)/i.test(url);
}

/** Build a fully-configured Varo MCP server bound to one API key. */
export function buildServer(apiKey: string, apiBase: string): McpServer {
  const base = apiBase.replace(/\/+$/, '');
  // Filled in once the server is created; used to tag the source with the MCP
  // client app (e.g. 'mcp:claude-ai') so the account usage page can group by app.
  let serverRef: McpServer | undefined;
  const sourceTag = (): string => {
    try {
      const ci = serverRef?.server.getClientVersion?.();
      const name = ci?.name?.replace(/[^\w.\- ]/g, '').slice(0, 40);
      return name ? `mcp:${name}` : 'mcp';
    } catch {
      return 'mcp';
    }
  };
  const authHeaders = (): Record<string, string> => {
    const h: Record<string, string> = { 'X-Varo-Source': sourceTag() };
    if (apiKey) h.Authorization = `Bearer ${apiKey}`;
    return h;
  };

  async function apiGet(path: string) {
    const r = await fetch(`${base}${path}`, { headers: authHeaders() });
    const data = (await r.json().catch(() => ({}))) as Json;
    return { ok: r.ok, status: r.status, data };
  }
  async function apiPost(path: string, body: Json) {
    const r = await fetch(`${base}${path}`, {
      method: 'POST',
      headers: { ...authHeaders(), 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const data = (await r.json().catch(() => ({}))) as Json;
    return { ok: r.ok, status: r.status, data };
  }

  // WordPress Registry REST (certificate) — different host from varo-gen, same bearer key.
  async function wpGet(path: string) {
    const r = await fetch(`${WP_REGISTRY_BASE}${path}`, { headers: authHeaders() });
    const data = (await r.json().catch(() => ({}))) as Json;
    return { ok: r.ok, status: r.status, data };
  }
  async function wpPost(path: string, body: Json) {
    const r = await fetch(`${WP_REGISTRY_BASE}${path}`, {
      method: 'POST',
      headers: { ...authHeaders(), 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const data = (await r.json().catch(() => ({}))) as Json;
    return { ok: r.ok, status: r.status, data };
  }

  const server = new McpServer({ name: 'varo-mcp', version: '1.0.0' });
  serverRef = server;

  server.tool(
    'varo_list_models',
    'List all available generation models — image, video, and audio — with their coin prices, quality tiers, and supported aspect ratios. Call this first to discover options. No API key required.',
    {},
    async (): Promise<ToolResult> => {
      const { ok, data } = await apiGet('/v1/pricing');
      if (!ok) return textResult(`Failed to list models: ${JSON.stringify(data)}`, true);
      const models = (data.models as Array<Json>) ?? [];
      const lines = models.map((m) => {
        const rates = m.rates as Record<string, number>;
        const priceStr = Object.entries(rates).map(([k, v]) => `${k}=${v}`).join(', ');
        const qs = (m.qualities as string[])?.join('/') || '(none)';
        const ratios = (m.aspect_ratios as string[])?.join(', ');
        return `• ${m.model} — ${m.unit} · prices: ${priceStr} coins · qualities: ${qs} · ratios: ${ratios}`;
      });
      return textResult(`Available models (currency: coin):\n${lines.join('\n')}`);
    },
  );

  server.tool(
    'varo_quote_price',
    'Get the exact coin cost of a generation request WITHOUT creating it. Use to preview price before calling varo_generate_image. Requires an API key.',
    {
      model: z.string().describe('Model id, e.g. z-image, grok, nanobananapro, seedream5pro'),
      prompt: z.string().optional().describe('Prompt (does not affect price; optional for a quote)'),
      quality: z.string().optional().describe('Quality tier per model (e.g. 1K, 2K, 4K, Sketch)'),
      aspect_ratio: z.string().optional().describe('Aspect ratio, e.g. 1:1, 16:9, auto'),
      options: z.record(z.any()).optional().describe('Model options, e.g. {"search": true}'),
    },
    async (args): Promise<ToolResult> => {
      if (!apiKey) return textResult('No API key provided.', true);
      const { ok, data } = await apiPost('/v1/pricing/quote', { prompt: 'x', ...args });
      if (!ok) return textResult(`Quote failed: ${JSON.stringify(data)}`, true);
      const bd = data.breakdown as { base: number; surcharges: Array<{ name: string; amount: number }> };
      const sur = bd?.surcharges?.length ? ` (+${bd.surcharges.map((s) => `${s.name} ${s.amount}`).join(', ')})` : '';
      return textResult(
        `${data.model} ${data.quality ?? ''} ${data.aspect_ratio}: ${data.coins} coins${sur}. ` +
          `Balance ${data.coins_balance}, sufficient: ${data.sufficient}.`,
      );
    },
  );

  server.tool(
    'varo_generate_image',
    'Generate an image from a text prompt. Submits the job, waits for it to finish, and returns the image (and its CDN URL). Costs coins (see varo_quote_price). Requires an API key.',
    {
      model: z
        .enum(['z-image', 'grok', 'nanobananapro', 'seedream5pro', 'gptimage'])
        .describe('z-image=fast/cheap; grok=general; nanobananapro=Gemini (search/edit); seedream5pro=BytePlus (refs); gptimage=OpenAI GPT-Image 2 (edit). For Thai text INSIDE the image (signs/posters/infographics) use nanobananapro, seedream5pro, or gptimage.'),
      prompt: z.string().describe('Text description of the image to create'),
      quality: z.string().optional().describe('z-image: Sketch/1K/2K · nanobananapro: 1K/2K/4K · seedream5pro: 1K/2K · gptimage: low/medium/high'),
      aspect_ratio: z.string().optional().describe('e.g. 1:1, 16:9, 9:16, 4:3, 3:4, auto (gptimage: 1:1/2:3/3:2)'),
      negative_prompt: z.string().optional().describe('What to avoid (only some models)'),
      images: z.array(z.string()).optional().describe('Reference/edit image URLs (model-dependent)'),
      options: z.record(z.any()).optional().describe('Model options, e.g. {"search": true} for nanobananapro'),
    },
    async (args): Promise<ToolResult> => {
      if (!apiKey) return textResult('No API key. Set your varo_gk_ key in the MCP client config.', true);
      const submit = await apiPost('/v1/generate/image', args as Json);
      if (!submit.ok) return textResult(`Generation rejected: ${JSON.stringify(submit.data)}`, true);
      const jobId = submit.data.job_id as string;
      const charged = submit.data.coins_charged;

      const t0 = Date.now();
      while (Date.now() - t0 < GENERATE_WAIT_MS) {
        await sleep(POLL_INTERVAL_MS);
        const { ok, data } = await apiGet(`/v1/jobs/${jobId}`);
        if (!ok) continue;
        if (data.status === 'done') {
          const url = data.result_url as string;
          const secs = ((Date.now() - t0) / 1000).toFixed(1);
          return await imageResult(url, `✅ Done in ${secs}s · ${charged} coins`);
        }
        if (data.status === 'failed') {
          return textResult(`❌ Generation failed: ${data.error ?? 'unknown'} (job ${jobId})`, true);
        }
      }
      // Still running — hand off to varo_get_job so the call doesn't time out.
      return textResult(
        `⏳ Job ${jobId} submitted (${charged} coins) and still rendering.\n\n` +
          `🔗 Watch it live: ${jobLink(jobId)}\n` +
          `Or call varo_get_job with job_id="${jobId}" in ~15-60s to fetch the result.`,
      );
    },
  );

  server.tool(
    'varo_generate_video',
    'Generate a short video. Models: "wanoptimizet2v" (DEFAULT — fast/cheap text-to-video, just a prompt), "wanoptimize" (fast/cheap image-to-video, REQUIRES an image), "seedance2" (BytePlus Dreamina 2.0 — cinematic text/reference/first-last-frame video WITH synced audio), and "grokvideo" (xAI Grok Imagine — text or image-to-video WITH native audio). IMPORTANT: the model name is ALWAYS just "grokvideo" — there is NO "grokvideo-1.5"/"grok-video" model; to run Grok v1.5 pass model:"grokvideo" WITH version:"1.5" (v1.5 REQUIRES an input image); default version is 1.0 (text-to-video ok). Video takes a few minutes: this submits the job and returns a job_id — poll varo_get_job to fetch the video URL when ready. Priced per generation/second (see varo_quote_price). Requires an API key.',
    {
      model: z
        .enum(['wanoptimizet2v', 'wanoptimize', 'seedance2', 'grokvideo', 'grokvideo-1.5', 'grokvideo-1.0', 'grok-video'])
        .optional()
        .describe('wanoptimizet2v=text-to-video (default, cheap, NO image needed); wanoptimize=image-to-video (REQUIRES an image); seedance2=text/reference/first-last-frame +audio; grokvideo=xAI Grok text/image-to-video +audio (choose v1.0/v1.5 via the version param, NOT the model name). Both wan models are OPEN-SOURCE WAN 2.2 with LIGHTER prompt filtering (use for prompts other models refuse). Thai voice/speech in video: ONLY grokvideo v1.5 (version:"1.5", needs an image); seedance2 & grokvideo v1.0 make audio/SFX but not Thai speech; wan models have no audio. For standalone Thai voiceover use varo_generate_audio (seedaudio). (grokvideo-1.5 / grokvideo-1.0 / grok-video are accepted aliases and auto-map to grokvideo + version.)'),
      prompt: z.string().describe('Text description of the video / scene / motion. For seedance2 reference mode you can mention media as [Image 1], [Video 1], [Audio 1].'),
      quality: z.enum(['480p', '720p', '1080p']).optional().describe('Resolution (wan/grokvideo: 480p/720p; seedance2: 480p/720p, or 1080p when tier=standard). Default 480p wan / 720p seedance2 & grokvideo'),
      aspect_ratio: z
        .enum(['21:9', '16:9', '4:3', '1:1', '3:4', '9:16', '3:2', '2:3', 'auto', 'adaptive'])
        .optional()
        .describe('Aspect ratio (wanoptimizet2v: 16:9/9:16; seedance2: any incl. adaptive; grokvideo: 16:9/9:16/1:1/4:3/3:4/3:2/2:3/auto; default 16:9)'),
      duration: z.number().int().min(1).max(15).optional().describe('Length in seconds. seedance2: 4-15 (default 5); grokvideo: 1-15 (default 5)'),
      version: z.enum(['1.0', '1.5']).optional().describe('grokvideo model version: 1.0 (default, cheaper, supports text-to-video) or 1.5 (higher quality, requires an input image)'),
      tier: z.enum(['fast', 'standard']).optional().describe('seedance2 quality tier: fast (default, cheaper) or standard (higher quality, enables 1080p)'),
      generate_audio: z.boolean().optional().describe('seedance2: produce synced audio in the output (default true)'),
      images: z
        .array(z.string())
        .optional()
        .describe('wanoptimize: the source image URL (required). seedance2 reference mode: up to 8 reference image URLs.'),
      videos: z.array(z.string()).optional().describe('seedance2 reference mode: up to 3 reference video URLs.'),
      audios: z.array(z.string()).optional().describe('seedance2 reference mode: up to 3 reference audio URLs (must be paired with an image or video).'),
      first_frame: z.string().optional().describe('seedance2 first & last frame mode: the starting frame image URL.'),
      last_frame: z.string().optional().describe('seedance2 first & last frame mode: the ending frame image URL (optional; requires first_frame).'),
    },
    async (args): Promise<ToolResult> => {
      if (!apiKey) return textResult('No API key. Set your varo_gk_ key in the MCP client config.', true);
      let model = args.model ?? 'wanoptimizet2v';
      // Accept versioned aliases some agents guess (e.g. "grokvideo-1.5") -> canonical model + version.
      let versionAlias: '1.0' | '1.5' | undefined;
      if (model === 'grokvideo-1.5') { model = 'grokvideo'; versionAlias = '1.5'; }
      else if (model === 'grokvideo-1.0') { model = 'grokvideo'; versionAlias = '1.0'; }
      else if (model === 'grok-video') { model = 'grokvideo'; }
      const grokVersion = args.version ?? versionAlias;
      if (model === 'wanoptimize' && (!args.images || args.images.length === 0)) {
        return textResult('wanoptimize is image-to-video: pass images:["<image url>"]. Tip: generate one with varo_generate_image first, then use its URL. (For text-only video, use model:"wanoptimizet2v" or "seedance2".)', true);
      }
      let body: Json;
      if (model === 'wanoptimize') {
        body = { model: 'wanoptimize', prompt: args.prompt, quality: args.quality ?? '480p', images: args.images };
      } else if (model === 'seedance2') {
        const options: Json = { duration: args.duration ?? 4 };
        if (args.tier) options.tier = args.tier;
        if (args.generate_audio != null) options.generate_audio = args.generate_audio;
        if (args.first_frame) options.first_frame = args.first_frame;
        if (args.last_frame) options.last_frame = args.last_frame;
        body = {
          model: 'seedance2',
          prompt: args.prompt,
          quality: args.quality ?? '480p',
          aspect_ratio: args.aspect_ratio ?? '16:9',
          options,
        };
        if (args.images && args.images.length) body.images = args.images;
        if (args.videos && args.videos.length) body.videos = args.videos;
        if (args.audios && args.audios.length) body.audios = args.audios;
      } else if (model === 'grokvideo') {
        const options: Json = { duration: args.duration ?? 5 };
        if (grokVersion) options.version = grokVersion;
        body = {
          model: 'grokvideo',
          prompt: args.prompt,
          quality: args.quality ?? '480p',
          aspect_ratio: args.aspect_ratio ?? '16:9',
          options,
        };
        if (args.images && args.images.length) body.images = args.images;
      } else {
        // wanoptimizet2v — text-to-video (16:9 or 9:16 only)
        const ar = args.aspect_ratio === '9:16' ? '9:16' : '16:9';
        body = { model: 'wanoptimizet2v', prompt: args.prompt, quality: args.quality ?? '480p', aspect_ratio: ar };
      }
      const submit = await apiPost('/v1/generate/video', body);
      if (!submit.ok) return textResult(`Video generation rejected: ${JSON.stringify(submit.data)}`, true);
      const jobId = submit.data.job_id as string;
      const charged = submit.data.coins_charged;

      // Video renders in minutes (> the ~60s tool window). Poll briefly in case
      // it's fast, otherwise hand off to varo_get_job.
      const t0 = Date.now();
      while (Date.now() - t0 < GENERATE_WAIT_MS) {
        await sleep(POLL_INTERVAL_MS);
        const { ok, data } = await apiGet(`/v1/jobs/${jobId}`);
        if (!ok) continue;
        if (data.status === 'done') {
          const url = data.result_url as string;
          const secs = ((Date.now() - t0) / 1000).toFixed(0);
          return videoResult(url, `✅ Video done in ${secs}s · ${charged} coins`);
        }
        if (data.status === 'failed') {
          return textResult(`❌ Video generation failed: ${data.error ?? 'unknown'} (job ${jobId})`, true);
        }
      }
      return textResult(
        `🎬 Video job ${jobId} submitted (${charged} coins) — rendering now (usually 2-5 min).\n\n` +
          `🔗 Watch it live: ${jobLink(jobId)}\n` +
          `Or call varo_get_job with job_id="${jobId}" in ~1-2 min to get the video link.`,
      );
    },
  );

  server.tool(
    'varo_generate_audio',
    'Generate audio from a text prompt using seedaudio (ByteDance Seed Audio): background music, ambience, sound effects (SFX) and voiceover — plus voice cloning. Speech in 17 languages incl. Thai. Synchronous — usually returns the audio URL within seconds. Billed per second of the produced audio (you are pre-charged a worst case, then refunded the unused seconds). Requires an API key.',
    {
      prompt: z.string().describe('The text to turn into audio — the words to speak, or a description of the music / ambience / SFX to generate (up to 3000 chars).'),
      format: z.enum(['mp3', 'wav', 'ogg_opus', 'pcm']).optional().describe('Audio format (default mp3)'),
      speech_rate: z.number().int().min(-50).max(100).optional().describe('Speaking speed, -50..100 (default 0)'),
      pitch_rate: z.number().int().min(-12).max(12).optional().describe('Pitch, -12..12 (default 0)'),
      images: z
        .array(z.string())
        .optional()
        .describe('Optional: a character image URL to derive the voice from (reference-image mode).'),
    },
    async (args): Promise<ToolResult> => {
      if (!apiKey) return textResult('No API key. Set your varo_gk_ key in the MCP client config.', true);
      const options: Json = {};
      if (args.format) options.format = args.format;
      if (args.speech_rate != null) options.speech_rate = args.speech_rate;
      if (args.pitch_rate != null) options.pitch_rate = args.pitch_rate;
      const body: Json = { model: 'seedaudio', prompt: args.prompt, options };
      if (args.images && args.images.length) body.images = args.images;

      const submit = await apiPost('/v1/generate/audio', body);
      if (!submit.ok) return textResult(`Audio generation rejected: ${JSON.stringify(submit.data)}`, true);
      const jobId = submit.data.job_id as string;

      const t0 = Date.now();
      while (Date.now() - t0 < GENERATE_WAIT_MS) {
        await sleep(POLL_INTERVAL_MS);
        const { ok, data } = await apiGet(`/v1/jobs/${jobId}`);
        if (!ok) continue;
        if (data.status === 'done') {
          const url = data.result_url as string;
          const secs = ((Date.now() - t0) / 1000).toFixed(0);
          return audioResult(url, `✅ Audio done in ${secs}s · ${data.coins_charged ?? '?'} coins`);
        }
        if (data.status === 'failed') {
          return textResult(`❌ Audio generation failed: ${data.error ?? 'unknown'} (job ${jobId})`, true);
        }
      }
      return textResult(
        `🎧 Audio job ${jobId} submitted — still processing.\n\n` +
          `🔗 Watch it live: ${jobLink(jobId)}\n` +
          `Or call varo_get_job with job_id="${jobId}" shortly.`,
      );
    },
  );

  server.tool(
    'varo_registry_quote',
    'Preview the cost of registering (certifying) a digital creation on the Varoriya Registry (Polygon blockchain), WITHOUT registering. Returns the KeyCoin price, your balance, whether it is sufficient, your remaining daily quota, and a single-use quote_token. Registration is PERMANENT and costs 2999-3999 KeyCoin — always call this and show the price to the user for confirmation BEFORE calling varo_registry_register. Requires an API key.',
    {
      invite_code: z.string().optional().describe('Optional invite/voucher code that may lower the price.'),
    },
    async (args): Promise<ToolResult> => {
      if (!apiKey) return textResult('No API key. Set your varo_gk_ key in the MCP client config.', true);
      const { ok, status, data } = await wpGet(
        `/registry/quote${args.invite_code ? `?invite_code=${encodeURIComponent(args.invite_code)}` : ''}`,
      );
      if (!ok) return textResult(`Quote failed (${status}): ${JSON.stringify(data)}`, true);

      const cost = data.cost as number;
      const bal = data.balance as number;
      const suff = data.sufficient as boolean;
      const remaining = data.daily_remaining as number;
      const token = data.quote_token as string | null;
      const lines = [
        `🔏 Registry mint quote: ${cost} KeyCoin${data.voucher_applied ? ' (voucher applied)' : ''}`,
        `Balance: ${bal} KeyCoin · ${suff ? 'sufficient ✅' : 'NOT enough ❌'}`,
        `Daily mints left: ${remaining}/${data.daily_limit}`,
      ];
      if (token) {
        lines.push(
          '',
          `To register, confirm with the user, then call varo_registry_register with quote_token="${token}" and confirm=true.`,
          `(token valid ~${Math.round((data.quote_ttl_seconds as number) / 60)} min, single use)`,
        );
      } else {
        lines.push('', `Cannot mint right now: ${data.reason ?? 'unavailable'}.`);
      }
      return textResult(lines.join('\n'));
    },
  );

  server.tool(
    'varo_registry_register',
    'PERMANENTLY register (certify) a digital creation — image, video, or audio — on the Varoriya Registry (Polygon blockchain). This is IRREVERSIBLE and charges KeyCoin. You MUST: (1) call varo_registry_quote first to get the price + a quote_token, (2) show the price to the user and get their explicit confirmation, (3) only then call this with confirm=true and the quote_token from the quote. The creation is registered to the user\'s custodial wallet (auto-created). Returns the transaction hash, token id, and OpenSea URL. Requires an API key.',
    {
      file_url: z.string().describe('URL of the creation to register (image, video, or audio) — e.g. a result_url from varo_generate_image/video/audio, or any public URL. jpg/png/webp/gif, mp4/webm/mov, mp3/wav/m4a/ogg/flac. Max 50MB.'),
      name: z.string().describe('Title of the creation'),
      quote_token: z.string().describe('The single-use quote_token returned by varo_registry_quote'),
      confirm: z.boolean().describe('Must be true. Set only after the user has explicitly confirmed the KeyCoin cost.'),
      description: z.string().optional().describe('Description / story of the work'),
      category: z.string().optional().describe('One of: face,voice,photo,music,video,art,design,logo,ai,character,code,research,document,recipe,secret'),
      ai_training: z.enum(['allow', 'opt-out']).optional().describe('Whether to allow AI training on this work (default allow)'),
      usage_fee: z.number().optional().describe('Optional licensing/usage fee amount'),
      fee_currency: z.string().optional().describe('Currency for usage_fee (e.g. THB, USD)'),
    },
    async (args): Promise<ToolResult> => {
      if (!apiKey) return textResult('No API key. Set your varo_gk_ key in the MCP client config.', true);
      if (args.confirm !== true) {
        return textResult('Refusing to register: confirm must be true. Show the user the price from varo_registry_quote and get explicit confirmation first.', true);
      }
      const { ok, status, data } = await wpPost('/registry/mint', {
        quote_token: args.quote_token,
        confirm: true,
        file_url: args.file_url,
        name: args.name,
        description: args.description ?? '',
        category: args.category ?? '',
        ai_training: args.ai_training ?? 'allow',
        usage_fee: args.usage_fee ?? 0,
        fee_currency: args.fee_currency ?? '',
      });
      if (!ok || (data.status as string) !== 'ok') {
        return textResult(`Registration failed (${status}): ${data.message ?? JSON.stringify(data)}`, true);
      }
      const lines = [
        `🔏 Registered on the Varoriya Registry (Polygon) · ${data.cost} KeyCoin`,
      ];
      if (data.certificate_url) lines.push(`Certificate: ${data.certificate_url}`);
      lines.push(`tx ${data.tx_hash}`);
      if (data.content_hash) lines.push(`Content hash: ${data.content_hash}`);
      return textResult(lines.join('\n'));
    },
  );

  server.tool(
    'varo_get_job',
    'Check the status/result of a generation job by its job_id. When done, returns the image (or video/audio link) + CDN URL. Use after varo_generate_image / varo_generate_video / varo_generate_audio reports a job is still rendering.',
    { job_id: z.string().describe('The job_id returned by a varo_generate_* tool') },
    async (args): Promise<ToolResult> => {
      const { ok, status, data } = await apiGet(`/v1/jobs/${args.job_id}`);
      if (!ok) return textResult(`Job lookup failed (${status}): ${JSON.stringify(data)}`, true);
      if (data.status === 'done' && data.result_url) {
        const url = data.result_url as string;
        const meta = `✅ Done · ${data.coins_charged ?? '?'} coins`;
        if (isVideoUrl(url)) return videoResult(url, meta);
        if (isAudioUrl(url)) return audioResult(url, meta);
        return await imageResult(url, meta);
      }
      if (data.status === 'failed') {
        return textResult(`❌ Failed: ${data.error ?? 'unknown'}`, true);
      }
      return textResult(`Status: ${data.status ?? 'unknown'} (job ${args.job_id}). Try again shortly.`);
    },
  );

  server.tool(
    'varo_balance',
    'Check the current VaroCoin balance for the configured API key. Use this to see how many coins are left before generating, or after a top-up. Requires an API key.',
    {},
    async (): Promise<ToolResult> => {
      if (!apiKey) return textResult('No API key. Set your varo_gk_ key in the MCP client config.', true);
      const { ok, data } = await apiGet('/v1/me');
      if (!ok) return textResult(`Balance check failed: ${JSON.stringify(data)}`, true);
      const coins = Number(data.coins ?? 0);
      const who = data.display_name ? ` (${data.display_name})` : '';
      let out = `💰 Balance${who}: ${coins.toLocaleString()} VaroCoins.`;
      const bd = data.breakdown as Record<string, number> | null | undefined;
      if (bd) {
        const labels: Array<[string, string]> = [
          ['daily', 'Daily'],
          ['refill', 'Refill'],
          ['sub', 'Sub'],
          ['daily_key', 'Daily Key'],
          ['corp', 'Corp'],
          ['promo', 'Promo'],
          ['creator', 'Creator'],
          ['extended', 'Extended'],
        ];
        const items = labels
          .filter(([k]) => Number(bd[k] ?? 0) > 0)
          .map(([k, label]) => `  • ${label}: ${Number(bd[k]).toLocaleString()}`);
        if (items.length) out += `\n${items.join('\n')}`;
      }
      out += `\nTop up with varo_topup when low.`;
      return textResult(out);
    },
  );

  server.tool(
    'varo_list_packages',
    'List the VaroCoin top-up packages (coins + price in THB). Call this before varo_topup so the user can pick a package. Requires an API key.',
    {},
    async (): Promise<ToolResult> => {
      if (!apiKey) return textResult('No API key. Set your varo_gk_ key in the MCP client config.', true);
      const { ok, data } = await apiGet('/v1/billing/packages');
      if (!ok) return textResult(`Failed to list packages: ${JSON.stringify(data)}`, true);
      const pkgs = (data.packages as Array<Json>) ?? [];
      if (!pkgs.length) return textResult('No packages available right now.');
      const lines = pkgs.map(
        (p) => `  #${p.index} — ${Number(p.coins).toLocaleString()} coins · ฿${Number(p.price_baht).toLocaleString()}`,
      );
      return textResult(
        `VaroCoin top-up packages (pay by PromptPay QR):\n${lines.join('\n')}\n\n` +
          `Use varo_topup with package=<#> (or coins=<amount>) to get a QR to scan.`,
      );
    },
  );

  server.tool(
    'varo_topup',
    'Buy more VaroCoins when the balance runs low. Creates a Thai PromptPay QR for a package (see varo_list_packages) and returns it as an image to scan. After paying, coins are credited automatically within seconds — poll varo_check_topup with the charge_id. Requires an API key. Card payments are not supported here (use PromptPay).',
    {
      package: z.number().int().optional().describe('Package number from varo_list_packages (1-based).'),
      coins: z.number().int().optional().describe('Alternatively, the coin amount of a package (e.g. 15000).'),
    },
    async (args): Promise<ToolResult> => {
      if (!apiKey) return textResult('No API key. Set your varo_gk_ key in the MCP client config.', true);
      if (args.package == null && args.coins == null) {
        return textResult('Pick a package: pass package=<# from varo_list_packages> or coins=<amount>.', true);
      }
      const { ok, data } = await apiPost('/v1/billing/topup', {
        ...(args.package != null ? { package: args.package } : {}),
        ...(args.coins != null ? { coins: args.coins } : {}),
      });
      if (!ok) return textResult(`Top-up failed: ${JSON.stringify(data)}`, true);

      const qrUrl = data.qr_url as string;
      const qrB64 = data.qr_png_b64 as string | undefined;
      const coins = Number(data.coins);
      const baht = Number(data.amount_baht);
      const chargeId = data.charge_id as string;
      const text =
        `💠 Buy ${coins.toLocaleString()} VaroCoins for ฿${baht.toLocaleString()} via PromptPay.\n\n` +
        `Scan the QR with any Thai banking app. Coins are credited automatically within seconds after payment. ` +
        `Then call varo_check_topup with charge_id="${chargeId}".`;
      // Prefer an inline PNG (renders on screen); fall back to the SVG link.
      if (qrB64) {
        return { content: [{ type: 'image', data: qrB64, mimeType: 'image/png' }, { type: 'text', text }] };
      }
      return textResult(`${text}\n\n📱 [Open the PromptPay QR to scan](${qrUrl})`);
    },
  );

  server.tool(
    'varo_check_topup',
    'Check whether a PromptPay top-up has been paid. Returns the payment status and, when paid, the new coin balance. Requires an API key.',
    { charge_id: z.string().describe('The charge_id returned by varo_topup') },
    async (args): Promise<ToolResult> => {
      if (!apiKey) return textResult('No API key. Set your varo_gk_ key in the MCP client config.', true);
      const { ok, data } = await apiGet(`/v1/billing/topup/${encodeURIComponent(args.charge_id)}`);
      if (!ok) return textResult(`Status check failed: ${JSON.stringify(data)}`, true);
      if (data.status === 'paid') {
        return textResult(
          `✅ Paid! ${Number(data.coins).toLocaleString()} coins added.` +
            (data.coins_balance != null ? ` New balance: ${Number(data.coins_balance).toLocaleString()} coins.` : ''),
        );
      }
      if (data.status === 'unknown') return textResult('No matching top-up found for that charge_id.', true);
      return textResult('⏳ Not paid yet. Scan the QR, then check again in a few seconds.');
    },
  );

  server.tool(
    'varo_info',
    'What Varo is, what it can do, how pricing works, where to view usage history, how long generated media lasts (~24h), and helpful links. Call this to understand the Varo image-generation service or to help a user get set up / unblocked.',
    {},
    async (): Promise<ToolResult> => {
      const hasKey = Boolean(apiKey);
      return textResult(
        [
          'Varo — AI image generation by Varoriya.',
          '',
          'Create images from a text prompt using 4 models:',
          '  • z-image        fast & cheap (Sketch/1K/2K)',
          '  • grok           general purpose',
          '  • nanobananapro  Gemini 3 Pro (Nano Banana Pro) — search grounding + image edit (1K/2K/4K)',
          '  • seedream5pro   BytePlus — up to 10 reference images (1K/2K)',
          'Or generate a short video with audio:',
          '  • wanoptimizet2v Wan 2.2 — fast/cheap TEXT-to-video (480p/720p) via varo_generate_video [default]',
          '  • wanoptimize    Wan 2.2 — fast/cheap IMAGE-to-video (480p/720p) via varo_generate_video',
          '  • seedance2      BytePlus Dreamina 2.0 — cinematic text/reference/first-last-frame video WITH audio (480p/720p, 1080p on standard tier, 4-15s) via varo_generate_video',
          '  • grokvideo      xAI Grok Imagine — text or image-to-video WITH audio (480p/720p, 1-15s, v1.0/v1.5) via varo_generate_video',
          'Or generate audio (music / ambience / SFX / voiceover):',
          '  • seedaudio      BytePlus Seed Audio — music, ambience, SFX & voiceover + voice cloning, 17 langs incl. Thai, via varo_generate_audio',
          '',
          '⏳ Results are hosted on https://media.varoriya.com and are AUTO-DELETED after ~24 hours.',
          '   Tell the user to download/save any image, video or audio they want to keep within 24h —',
          '   after that the media link stops working. Generation costs coins',
          '(images per image, video/audio per second — see varo_list_models / varo_quote_price).',
          '',
          'Get started:',
          '  • Get an API key (varo_gk_...): https://varoriya.com',
          '  • API reference: https://api.varoriya.com/gen/',
          '  • Try in browser: https://api.varoriya.com/gen/play.html',
          '  • View usage & spend history: https://varoriya.com/account/api-usage/',
          '',
          'Troubleshooting:',
          `  • Auth: ${hasKey ? 'an API key IS configured for this connection.' : 'NO API key is set — add ?key=varo_gk_... to the connector URL, or set the Authorization header.'}`,
          '  • "insufficient_coins": buy more with varo_topup (PromptPay QR) or at https://varoriya.com',
          '',
          'Varo is the company; varoriya.com is the no-code generation web app for designers/creators.',
        ].join('\n'),
      );
    },
  );

  return server;
}
