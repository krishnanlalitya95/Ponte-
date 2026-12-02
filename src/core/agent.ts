import { LruCache, hashKey } from "./cache.js";
import { MemoryStore, type StoredTranslation, type TranslationStore } from "./store.js";
import { getLanguage, isUntranslatable, normalizeLanguageCode, scriptCandidates, type Language } from "./languages.js";
import type { ModelClient, StructuredCall } from "./model.js";
import {
  ANALYZE_SYSTEM,
  BRIEF_SCHEMA,
  MARKER_RE,
  TRANSLATION_SCHEMA,
  analyzeUser,
  translateSystem,
  translateUser,
} from "./prompts.js";
import type {
  ContentBrief,
  Segment,
  SegmentResult,
  TranslateRequest,
  TranslateResponse,
} from "./types.js";
import { CONTENT_TYPES } from "./types.js";

export class PonteError extends Error {
  constructor(
    message: string,
    readonly status = 400,
  ) {
    super(message);
  }
}

export interface PonteOptions {
  model: ModelClient;
  /** Max source characters per translation call. Indic scripts expand in tokens, so keep this modest. */
  chunkChars?: number;
  /** Max characters the reading step sees. Long pages are sampled from the top. */
  analysisChars?: number;
  /** Parallel translation calls per request. */
  concurrency?: number;
  /** Max tokens for a translation call. */
  maxOutputTokens?: number;
  /** Where translations are saved and reused. Defaults to memory (nothing persisted). */
  store?: TranslationStore;
}

export interface RawResult {
  id: string;
  sourceLanguage: string;
  action: "translated" | "unchanged";
  translation: string;
}

export interface Usage {
  inputTokens: number;
  outputTokens: number;
  storedSegments: number;
  modelCalls: number;
}

/**
 * The Ponte agent: detect → contextualize → meaning-first translate → structured replacements.
 */
export class Ponte {
  private readonly model: ModelClient;
  private readonly chunkChars: number;
  private readonly analysisChars: number;
  private readonly concurrency: number;
  private readonly maxOutputTokens: number;
  readonly store: TranslationStore;
  private readonly briefCache = new LruCache<ContentBrief>(500);

  constructor(opts: PonteOptions) {
    this.model = opts.model;
    this.chunkChars = opts.chunkChars ?? 4000;
    this.analysisChars = opts.analysisChars ?? 16000;
    this.concurrency = opts.concurrency ?? 3;
    this.maxOutputTokens = opts.maxOutputTokens ?? 16000;
    this.store = opts.store ?? new MemoryStore();
  }

  async translate(req: TranslateRequest): Promise<TranslateResponse> {
    const plan = await this.prepare(req);
    if (plan.unique.length) {
      const brief = await this.getBrief(req, plan.usage);
      const work = this.buildChunks(req, plan, brief);
      const done = await mapLimit(work, this.concurrency, async (w) => {
        const res = await this.callChunk(w.call, plan.usage);
        return this.settleChunk(req, plan, brief, w, res, plan.usage);
      });
      await this.finish(req, plan, brief, done.flat());
      return this.response(req, plan, brief);
    }
    return this.response(req, plan, null);
  }

  /** Step 1 — detect: skip what needs no model, reuse saved translations, de-duplicate. */
  async prepare(req: TranslateRequest): Promise<Plan> {
    const target = getLanguage(req.targetLanguage);
    if (!target) throw new PonteError(`Unsupported target language: ${req.targetLanguage}`);
    if (req.contentType && !CONTENT_TYPES.includes(req.contentType)) {
      throw new PonteError(`Unknown contentType: ${req.contentType}`);
    }
    validateSegments(req.segments);

    const usage: Usage = { inputTokens: 0, outputTokens: 0, storedSegments: 0, modelCalls: 0 };
    const results = new Map<string, SegmentResult>();
    const pending: Segment[] = [];
    for (const seg of req.segments) {
      if (isUntranslatable(seg.text)) {
        results.set(seg.id, { id: seg.id, text: seg.text, sourceLanguage: "und", status: "skipped", reason: "no translatable text" });
        continue;
      }
      const cands = scriptCandidates(seg.text);
      // The page is mostly in the target language (e.g. English page, English picked): only text
      // in another script — like Hindi poems on an English page — needs translating.
      if (req.sourceLanguage && normalizeLanguageCode(req.sourceLanguage) === target.code && (cands.length === 0 || cands.includes(target.code))) {
        results.set(seg.id, { id: seg.id, text: seg.text, sourceLanguage: target.code, status: "unchanged", reason: "already in target language" });
        continue;
      }
      if (cands.length === 1 && cands[0] === target.code) {
        results.set(seg.id, { id: seg.id, text: seg.text, sourceLanguage: target.code, status: "unchanged", reason: "already in target language" });
        continue;
      }
      const saved = await this.store.get(target.code, seg.text);
      // Reuse a saved translation unless it was made with different settings (and isn't locked),
      // or it was wrongly left in another language (e.g. a Hindi poem line "kept" for English).
      const stale =
        saved &&
        !saved.locked &&
        (saved.settings !== settingsKey(req, target.code, seg.text) ||
          (saved.status === "unchanged" && intoPageLanguage(req, target.code) && leftInOtherScript(seg.text, target.code)));
      if (saved && !stale) {
        results.set(seg.id, { id: seg.id, text: saved.text, sourceLanguage: saved.sourceLanguage, status: saved.status, saved: true });
        usage.storedSegments++;
        continue;
      }
      pending.push(seg);
    }

    // De-duplicate identical text (nav items, repeated CTAs) so each is translated once.
    const firstIdByText = new Map<string, string>();
    const duplicates = new Map<string, string>(); // dup id -> canonical id
    const unique: Segment[] = [];
    for (const seg of pending) {
      const canonical = firstIdByText.get(seg.text);
      if (canonical) duplicates.set(seg.id, canonical);
      else {
        firstIdByText.set(seg.text, seg.id);
        unique.push(seg);
      }
    }
    return { target, results, unique, duplicates, usage };
  }

  /** Step 3a — the translation calls for a prepared request (used live and for batches). */
  buildChunks(req: TranslateRequest, plan: Plan, brief: ContentBrief): ChunkWork[] {
    const chunks = chunkSegments(plan.unique, this.chunkChars);
    return chunks.map((chunk, i) => {
      const prev = chunks[i - 1];
      const precedingContext = prev ? prev.slice(-3).map((s) => s.text) : [];
      return { chunk, precedingContext, call: this.chunkCall(req, plan.target, brief, chunk, precedingContext) };
    });
  }

  private chunkCall(req: TranslateRequest, target: Language, brief: ContentBrief, chunk: Segment[], precedingContext: string[]): StructuredCall {
    return {
      system: translateSystem(target, req.voice),
      user: translateUser({ req, target, brief, segments: chunk, precedingContext }),
      toolName: "submit_translations",
      toolDescription: "Submit the translation for every segment.",
      schema: TRANSLATION_SCHEMA,
      maxTokens: this.maxOutputTokens,
    };
  }

  private async callChunk(call: StructuredCall, usage: Usage): Promise<ChunkOutcome> {
    try {
      const res = await this.model.structured<{ results: RawResult[] }>(call);
      usage.modelCalls++;
      usage.inputTokens += res.inputTokens;
      usage.outputTokens += res.outputTokens;
      return { raw: Array.isArray(res.data?.results) ? res.data.results : [] };
    } catch (e) {
      return { raw: [], error: e instanceof Error ? e.message : String(e) };
    }
  }

  /**
   * Step 4 — validate a chunk's output. Failures are retried once, live, in smaller pieces
   * (so one bad segment can't sink the rest); what still fails falls back to the original.
   */
  async settleChunk(
    req: TranslateRequest,
    plan: Plan,
    brief: ContentBrief,
    work: Pick<ChunkWork, "chunk" | "precedingContext">,
    outcome: ChunkOutcome,
    usage: Usage,
    attempt = 1,
  ): Promise<SegmentResult[]> {
    const byId = new Map(outcome.raw.map((r) => [String(r.id), r]));
    const good: SegmentResult[] = [];
    const retry: Segment[] = [];
    let error = outcome.error;
    for (const seg of work.chunk) {
      const r = byId.get(seg.id);
      // Other-language text must be translated when the target is the page's own language
      // (e.g. Hindi poems for English readers); for other targets the brief may keep it.
      const strict = intoPageLanguage(req, plan.target.code) ? plan.target.code : undefined;
      const problem = !r ? "missing from model output" : validateTranslation(seg.text, r, strict);
      if (!problem && r) {
        good.push({
          id: seg.id,
          text: r.action === "unchanged" ? seg.text : r.translation,
          sourceLanguage: normalizeLanguageCode(r.sourceLanguage || brief.dominantLanguage) || "und",
          status: r.action === "unchanged" ? "unchanged" : "translated",
        });
      } else {
        retry.push(seg);
        error ??= problem ?? undefined;
      }
    }
    if (retry.length && attempt < 2) {
      for (const piece of chunkSegments(retry, Math.max(500, Math.floor(this.chunkChars / 4)))) {
        const call = this.chunkCall(req, plan.target, brief, piece, work.precedingContext);
        const res = await this.callChunk(call, usage);
        good.push(...(await this.settleChunk(req, plan, brief, { chunk: piece, precedingContext: work.precedingContext }, res, usage, attempt + 1)));
      }
    } else {
      for (const seg of retry) {
        good.push({ id: seg.id, text: seg.text, sourceLanguage: "und", status: "fallback", reason: error ?? "translation failed" });
      }
    }
    return good;
  }

  /** Step 5 — save what worked and fill in duplicates. */
  async finish(req: TranslateRequest, plan: Plan, brief: ContentBrief, chunkResults: SegmentResult[]): Promise<void> {
    const toSave: StoredTranslation[] = [];
    const savedAt = new Date().toISOString();
    const textById = new Map(plan.unique.map((s) => [s.id, s.text]));
    for (const r of chunkResults) {
      plan.results.set(r.id, r);
      const source = textById.get(r.id);
      if (source !== undefined && (r.status === "translated" || r.status === "unchanged")) {
        toSave.push({
          source,
          text: r.text,
          status: r.status,
          sourceLanguage: r.sourceLanguage,
          contentType: brief.contentType,
          page: req.context?.url,
          model: this.model.model,
          savedAt,
          settings: settingsKey(req, plan.target.code, source),
        });
      }
    }
    await this.store.put(plan.target.code, toSave);
    for (const [dupId, canonicalId] of plan.duplicates) {
      const r = plan.results.get(canonicalId);
      if (r) plan.results.set(dupId, { ...r, id: dupId });
    }
  }

  response(req: TranslateRequest, plan: Plan, brief: ContentBrief | null): TranslateResponse {
    return {
      targetLanguage: plan.target.code,
      brief,
      results: req.segments.map(
        (s) => plan.results.get(s.id) ?? { id: s.id, text: s.text, sourceLanguage: "und", status: "fallback", reason: "no result" },
      ),
      usage: plan.usage,
      model: this.model.model,
    };
  }

  /**
   * Step 2 — read the page once and write a brief. The brief doesn't depend on the target
   * language, so one reading serves every language, and it's saved with the translations
   * so later runs (and the server) reuse it instead of paying for it again.
   */
  async getBrief(req: TranslateRequest, usage: Usage): Promise<ContentBrief> {
    const pageKey = req.context?.url
      ? hashKey("brief-v2", normalizePageUrl(req.context.url), req.contentType, JSON.stringify(req.author ?? {}), ...(req.voice ? [req.voice] : []))
      : hashKey("brief-v2", req.contentType, JSON.stringify(req.author ?? {}), ...(req.voice ? [req.voice] : []), req.segments.map((s) => s.text).join("\n").slice(0, this.analysisChars));
    const cached = this.briefCache.get(pageKey);
    if (cached) return cached;
    const saved = await this.store.get(BRIEFS, pageKey);
    if (saved) {
      try {
        const brief = sanitizeBrief(JSON.parse(saved.text) as ContentBrief, req);
        this.briefCache.set(pageKey, brief);
        return brief;
      } catch {
        /* unreadable: write a new one */
      }
    }

    const sample: Segment[] = [];
    let used = 0;
    for (const s of req.segments) {
      if (isUntranslatable(s.text)) continue;
      if (used + s.text.length > this.analysisChars) {
        if (!sample.length) sample.push({ ...s, text: s.text.slice(0, this.analysisChars) });
        break;
      }
      sample.push(s);
      used += s.text.length;
    }

    const res = await this.model.structured<ContentBrief>({
      system: ANALYZE_SYSTEM,
      user: analyzeUser(req, sample),
      toolName: "write_brief",
      toolDescription: "Record your reading of the page as a brief for the translator.",
      schema: BRIEF_SCHEMA,
      maxTokens: 8000,
    });
    usage.modelCalls++;
    usage.inputTokens += res.inputTokens;
    usage.outputTokens += res.outputTokens;

    const brief = sanitizeBrief(res.data, req);
    this.briefCache.set(pageKey, brief);
    await this.store.put(BRIEFS, [
      { source: pageKey, text: JSON.stringify(brief), status: "translated", sourceLanguage: "und", page: req.context?.url, model: this.model.model, savedAt: new Date().toISOString() },
    ]);
    return brief;
  }
}

/** Store "language" that holds page briefs (translations/_briefs.json). */
export const BRIEFS = "_briefs";

function normalizePageUrl(u: string): string {
  try {
    const url = new URL(u);
    return (url.origin + url.pathname).replace(/\/$/, "");
  } catch {
    return u;
  }
}

export interface Plan {
  target: Language;
  results: Map<string, SegmentResult>;
  unique: Segment[];
  duplicates: Map<string, string>;
  usage: Usage;
}

export interface ChunkWork {
  chunk: Segment[];
  precedingContext: string[];
  call: StructuredCall;
}

export interface ChunkOutcome {
  raw: RawResult[];
  error?: string;
}

/**
 * True when a "keep as is" answer can't be right: a sentence-length text (4+ words) written in
 * a script the target language doesn't use. Short titles and names may legitimately stay.
 */
export function intoPageLanguage(req: TranslateRequest, target: string): boolean {
  return !!req.sourceLanguage && normalizeLanguageCode(req.sourceLanguage) === target;
}

export function leftInOtherScript(source: string, target: string): boolean {
  const cands = scriptCandidates(source);
  if (!cands.length || cands.includes(target)) return false;
  return source.replace(/⟦\d+⟧/g, " ").trim().split(/\s+/).length >= 4;
}

/**
 * Fingerprint of everything that should change a saved translation if edited:
 * author, voice, glossary and keep-as-is terms for this language.
 */
export function settingsKey(req: TranslateRequest, lang: string, text: string): string {
  // Only terms that occur in this text matter, so adding a glossary entry re-translates just
  // the texts that contain it, not the whole language.
  const t = text.toLowerCase();
  const glossary = Object.entries(req.glossary ?? {})
    .filter(([k]) => t.includes(k.toLowerCase()))
    .sort(([a], [b]) => a.localeCompare(b));
  const dnt = (req.doNotTranslate ?? []).filter((d) => t.includes(d.toLowerCase())).sort();
  // Voice joins the fingerprint only when set, so sites that never set it keep their saved text.
  const voice = req.voice && req.voice !== "standard" ? [`voice:${req.voice}`] : [];
  return hashKey("settings-v2", lang, JSON.stringify(req.author ?? {}), JSON.stringify(glossary), JSON.stringify(dnt), ...voice).slice(0, 12);
}

function validateSegments(segments: unknown): asserts segments is Segment[] {
  if (!Array.isArray(segments) || segments.length === 0) throw new PonteError("segments must be a non-empty array");
  const seen = new Set<string>();
  for (const s of segments) {
    if (!s || typeof s !== "object") throw new PonteError("each segment must be an object");
    const { id, text } = s as Segment;
    if (typeof id !== "string" || !id) throw new PonteError("each segment needs a string id");
    if (typeof text !== "string") throw new PonteError(`segment ${id} needs string text`);
    if (seen.has(id)) throw new PonteError(`duplicate segment id: ${id}`);
    seen.add(id);
  }
}

/** True when ⟦n⟧ markers appear as ⟦0⟧, ⟦1⟧, ⟦2⟧… (or there are none). */
export function markersInOrder(text: string): boolean {
  const idx = [...text.matchAll(/⟦(\d+)⟧/g)].map((m) => Number(m[1]));
  return idx.every((n, i) => i === 0 || n > idx[i - 1]!);
}

/** Returns a problem description, or null when the translation is usable. */
export function validateTranslation(source: string, r: RawResult, target?: string): string | null {
  if (r.action !== "translated" && r.action !== "unchanged") return "invalid action";
  if (r.action === "unchanged") return target && leftInOtherScript(source, target) ? "left untranslated" : null;
  if (typeof r.translation !== "string" || !r.translation.trim()) return "empty translation";
  const want = (source.match(MARKER_RE) ?? []).sort().join("");
  const got = (r.translation.match(MARKER_RE) ?? []).sort().join("");
  if (want !== got) return "formatting markers not preserved";
  // Each marker's text is shown in that piece's place on the page, so reordering markers
  // scrambles the reading order. Words move between pieces instead.
  if (!markersInOrder(r.translation)) return "formatting markers out of order";
  // Guard against runaway output (commentary, duplicated text).
  if (source.length > 20 && r.translation.length > source.length * 6 + 200) return "translation suspiciously long";
  return null;
}

function sanitizeBrief(b: Partial<ContentBrief>, req: TranslateRequest): ContentBrief {
  const contentType = req.contentType ?? (CONTENT_TYPES.includes(b.contentType as never) ? b.contentType! : "mixed");
  return {
    contentType,
    tone: String(b.tone ?? ""),
    register: String(b.register ?? ""),
    audience: String(b.audience ?? ""),
    summary: String(b.summary ?? ""),
    glossary: Array.isArray(b.glossary)
      ? b.glossary.filter((g) => g && typeof g.term === "string" && ["keep", "transliterate", "translate"].includes(g.treatment))
      : [],
    translationNotes: String(b.translationNotes ?? ""),
    dominantLanguage: normalizeLanguageCode(String(b.dominantLanguage ?? "und")) || "und",
  };
}

export function chunkSegments(segments: Segment[], maxChars: number): Segment[][] {
  const chunks: Segment[][] = [];
  let current: Segment[] = [];
  let size = 0;
  for (const s of segments) {
    if (current.length && size + s.text.length > maxChars) {
      chunks.push(current);
      current = [];
      size = 0;
    }
    current.push(s);
    size += s.text.length;
  }
  if (current.length) chunks.push(current);
  return chunks;
}

async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T, i: number) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]!, i);
    }
  });
  await Promise.all(workers);
  return out;
}
