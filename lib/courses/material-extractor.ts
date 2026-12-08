/**
 * Material text extractor abstraction.
 *
 * Replaces the earlier PDF-only `pdf-extractor.ts` (renamed 2026-05-25
 * during Phase 2 format expansion). Three backends, picked per upload
 * by MIME type and the PDF_PARSER env var:
 *
 *   - **DoclingExtractor** — HTTP call to a local docling-serve. Handles
 *     PDF, DOCX, PPTX, XLSX, CSV, HTML, and images (with OCR). The
 *     only backend for the non-PDF/non-DOCX formats. Requires
 *     PDF_PARSER=docling and DOCLING_URL set + a docling-serve
 *     process reachable.
 *   - **UnpdfExtractor** — in-process pdfjs-dist-based fallback for
 *     PDF when Docling isn't configured (i.e., the Vercel deploy).
 *   - **MammothExtractor** — in-process DOCX fallback for the same
 *     Vercel-deploy reason.
 *
 * Legacy Office formats (.doc / .ppt / .xls) are intentionally
 * unsupported — Docling can't parse them, and the few legacy-format
 * uploaders should re-save as .docx / .pptx / .xlsx.
 *
 * Vision fallback for image-based PDFs (charsPerPage < threshold →
 * route to a vision model) lives in extract-text.ts, not here. This
 * abstraction is purely "give me text from these bytes."
 */

import { extractText as unpdfExtractText } from 'unpdf';
import mammoth from 'mammoth';
import { compactSpreadsheetMarkdown } from '@/lib/capture/spreadsheet-compact';
import { visionModel } from '@/lib/ai/vision-models';
import { withDoclingSlot } from '@/lib/courses/docling-gate';
import { detectScan } from '@/lib/courses/scan-detect';

// Source-format MIME types the system can handle. Anything outside this
// list is rejected at the upload-route allowlist level — by the time a
// MaterialExtractor is invoked, we expect a known type.
export { SUPPORTED_MIME_TYPES, type SupportedMimeType } from '@/lib/courses/upload-types';
import { SUPPORTED_MIME_TYPES, type SupportedMimeType } from '@/lib/courses/upload-types';

// Legacy Office formats — recognized so we can give a helpful error
// instead of a generic "unsupported MIME type" rejection.
export const LEGACY_OFFICE_MIME_TYPES = new Set([
  'application/msword',                       // .doc
  'application/vnd.ms-powerpoint',            // .ppt
  'application/vnd.ms-excel',                 // .xls
]);

export function isSupportedMimeType(mime: string): mime is SupportedMimeType {
  return (SUPPORTED_MIME_TYPES as readonly string[]).includes(mime);
}

export interface MaterialExtractorResult {
  text: string;
  /**
   * Pages for PDFs, slides for PPTX, sheets for XLSX, etc. Null when
   * the concept doesn't apply (CSV, HTML, single-image input).
   */
  pageCount: number | null;
}

export interface ExtractArgs {
  fileBytes: Buffer;
  mimeType: string;
  fileName: string;
  /** Skip Docling's picture-description VLM pass — redundant for middle-tier slide
   *  decks (describeSlides already runs vision per slide) and ~5-7s/page. Only
   *  DoclingExtractor honors it; base64 stripping is unaffected (always placeholder). */
  skipPictureDescription?: boolean;
}

export interface MaterialExtractor {
  readonly name: 'unpdf' | 'docling' | 'mammoth';
  supports(mimeType: string): boolean;
  extract(args: ExtractArgs): Promise<MaterialExtractorResult>;
}

// ─── Backends ──────────────────────────────────────────────────────────────

class UnpdfExtractor implements MaterialExtractor {
  readonly name = 'unpdf' as const;
  supports(mimeType: string): boolean { return mimeType === 'application/pdf'; }
  async extract(args: ExtractArgs): Promise<MaterialExtractorResult> {
    const parsed = await unpdfExtractText(new Uint8Array(args.fileBytes), { mergePages: true });
    return { text: (parsed.text ?? '').trim(), pageCount: parsed.totalPages };
  }
}

class MammothExtractor implements MaterialExtractor {
  readonly name = 'mammoth' as const;
  supports(mimeType: string): boolean {
    return mimeType === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
  }
  async extract(args: ExtractArgs): Promise<MaterialExtractorResult> {
    const result = await mammoth.extractRawText({ buffer: args.fileBytes });
    return { text: (result.value ?? '').trim(), pageCount: null };
  }
}

class DoclingExtractor implements MaterialExtractor {
  readonly name = 'docling' as const;
  // Docling's supported `from_formats` (per its OpenAPI spec) covers
  // every modern type in our allowlist plus a handful (md, latex, audio)
  // we don't accept at the upload layer yet.
  private static readonly SUPPORTED = new Set<string>([
    'application/pdf',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    'text/csv',
    'text/html',
    'image/png',
    'image/jpeg',
  ]);
  constructor(private readonly baseUrl: string) {}
  supports(mimeType: string): boolean { return DoclingExtractor.SUPPORTED.has(mimeType); }

  /**
   * Size threshold above which Docling has historically timed out or
   * silently failed on PDFs (notably 13 MB image-heavy lab manuals).
   * For PDFs over this size, we split into pages via poppler's
   * `pdfseparate`, extract each page individually, and concatenate —
   * Docling's working set stays small, a single bad page no longer
   * poisons the whole document, and every page gets a `--- page N ---`
   * citation marker. 2 MB threshold captures most multi-page lab
   * manuals + assignment briefs while letting short syllabus PDFs
   * (typically <1 MB) take the faster single-call path.
   */
  private static readonly LARGE_PDF_THRESHOLD_BYTES = 2 * 1024 * 1024;

  async extract({ fileBytes, mimeType, fileName, skipPictureDescription }: ExtractArgs): Promise<MaterialExtractorResult> {
    // Scanned-PDF detection (spec: docs/HANDOFF-curriculum-search-endpoint.md is
    // unrelated; this is the Rag Core session's option (a), 2026-10-05): docling-serve
    // 1.36 trusts a scanned PDF's own OCR text layer by default and interleaves
    // multi-column scans. force_ocr=true fixes it but corrupts a born-digital PDF's
    // perfect text layer, so the choice is made per document via detectScan. Decided
    // ONCE here, on the whole document's bytes — never per split page below (an n=1
    // sample on a single page is a different, weaker verdict than sampling the first
    // 5 pages of the real document, and would run the ~150s async job once per page
    // instead of once per document). Never throws — an unreadable/non-PDF verdict
    // ('unknown') just leaves force_ocr off.
    const scanVerdict = mimeType === 'application/pdf' ? await detectScan(fileBytes) : undefined;
    const forceOcr = scanVerdict?.kind === 'scanned';
    // Large-PDF path: split into pages first, extract each, concatenate.
    // Page-citable output: each page's text is prefaced with `--- page N ---`
    // so downstream chunking + the agent's citation tooling can reference
    // specific pages. Per-page failures are isolated rather than fatal.
    //
    // A scanned document skips the split entirely, regardless of size: splitting
    // exists only to dodge the sync endpoint's 120s timeout, but a forced-OCR job
    // already runs through the (timeout-free) async API as ONE whole-document job.
    // Splitting it would turn that into N sequential ~150s async jobs. Born-digital
    // large PDFs keep the existing split path, unchanged.
    if (!forceOcr && mimeType === 'application/pdf' && fileBytes.length > DoclingExtractor.LARGE_PDF_THRESHOLD_BYTES) {
      return this.extractByPageSplit(fileBytes, fileName, skipPictureDescription);
    }
    return this.extractWhole({ fileBytes, mimeType, fileName, skipPictureDescription }, { forceOcr });
  }

  private async extractWhole(
    { fileBytes, mimeType, fileName, skipPictureDescription }: ExtractArgs,
    { forceOcr }: { forceOcr: boolean },
  ): Promise<MaterialExtractorResult> {
    // docling-serve auto-detects from_format based on the upload's
    // content-type + filename, so we don't pass from_formats explicitly.
    // We do ask for markdown specifically — Docling's main quality
    // win is rendering tables as proper markdown tables.
    // XLSX images (embedded charts, logos, screenshots) are almost never
    // audit-relevant — the agent cares about cell content, not the graphics.
    const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
    // Built fresh per attempt so the primary→fallback retry below has an unconsumed body.
    const describePictures = !skipPictureDescription && !!process.env.DOCLING_VLM_ENABLED && process.env.DOCLING_VLM_ENABLED !== 'false';
    const buildForm = (base: string): FormData => {
      const form = new FormData();
      const blob = new Blob([new Uint8Array(fileBytes)], { type: mimeType });
      form.append('files', blob, fileName);
      form.append('to_formats', 'md');
      // json only to count blank picture descriptions (countBlankDescriptions);
      // its images are placeholders too, so it adds text, not base64.
      if (describePictures) form.append('to_formats', 'json');
      // OCR is kept ON (Docling default): it extracts real content from chart/table/
      // diagram IMAGES — axis values, labels, numbers — that the text layer lacks and
      // describeSlides summarizes but doesn't transcribe (do_ocr=false dropped
      // final_salary 13k→2k chars). Always strip base64 bytes to placeholders
      // (inline base64 inflates tokens 20-30x); decoupled from the VLM block so
      // skipping captioning never reintroduces that bloat.
      form.append('image_export_mode', 'placeholder');
      if (mimeType === XLSX_MIME) form.append('include_images', 'false');
      if (forceOcr) form.append('force_ocr', 'true');

      // Optional VLM picture-description pass (DOCLING_VLM_ENABLED + docling-serve
      // remote-services/custom-picture-config flags). Skipped for middle-tier slide
      // decks (skipPictureDescription) — describeSlides already runs vision per slide,
      // so captioning every embedded image is a redundant ~5-7s/page second pass.
      if (describePictures) {
        form.append('do_picture_description', 'true');
        // The docling-serve container calls this URL itself, so it must be reachable
        // from wherever that docling runs. The primary (Spark) gets
        // DOCLING_PRIMARY_VLM_URL: the Spark's own description service (RCD qwen,
        // then the Spark's qwen), which holds its key, so no Authorization is sent.
        // The local docling keeps DOCLING_VLM_URL (the in-app vision proxy).
        const sparkVlmUrl = base === this.baseUrl ? process.env.DOCLING_PRIMARY_VLM_URL?.trim() : undefined;
        const vlmConfig = {
          model_spec: {
            name: visionModel('docPicture').model,
            default_repo_id: visionModel('docPicture').model, // unused with engine_type 'api'; required by the schema
            prompt: process.env.DOCLING_VLM_PROMPT
              ?? 'Describe this image in 1-2 sentences. Focus on content and concepts (chart type, axes, key values, diagram structure, etc.). Reply with only the description — no preamble.',
            response_format: 'plaintext',
            max_new_tokens: 200,
          },
          engine_options: {
            engine_type: 'api',
            url: sparkVlmUrl || (process.env.DOCLING_VLM_URL ?? 'http://localhost:8000/v1/chat/completions'),
            headers: sparkVlmUrl
              ? { 'X-Client': 'curriculum-vision' }
              : process.env.DOCLING_VLM_API_KEY
                ? { Authorization: `Bearer ${process.env.DOCLING_VLM_API_KEY}` }
                : {},
            params: { model: visionModel('docPicture').model },
            timeout: 120,
          },
        };
        form.append('picture_description_custom_config', JSON.stringify(vlmConfig));
      }
      return form;
    };

    // Primary docling-serve with an optional local fallback (DOCLING_FALLBACK_URL):
    // when the primary is a remote (Spark) instance, a Spark outage / unreachable
    // (same-subnet Local-Network gate) never blocks ingestion — we retry the local one.
    const fallbackUrl = process.env.DOCLING_FALLBACK_URL?.trim();
    const post = async (base: string): Promise<DoclingResponse> => {
      const url = base.replace(/\/$/, '');
      // Forced-OCR scans measured ~150s on the Spark (2026-10-05) — past the sync
      // endpoint's DOCLING_SERVE_MAX_SYNC_WAIT (120s, which 504s). Route those
      // through the async submit/poll/result API instead; born-digital PDFs (the
      // overwhelming majority) stay on the fast sync path, unchanged.
      if (forceOcr) return convertAsync(url, buildForm(base));
      const res = await withDoclingSlot(() =>
        fetch(`${url}/v1/convert/file`, { method: 'POST', body: buildForm(base) }),
      );
      if (!res.ok) {
        const body = await res.text().catch(() => '');
        throw new Error(`docling-serve ${res.status}: ${body.slice(0, 200)}`);
      }
      return (await res.json()) as DoclingResponse;
    };
    const hasFallback = !!fallbackUrl && fallbackUrl !== this.baseUrl;
    // A blank picture description is a failure: retry on the fallback when there is
    // one; on the last docling keep the text (descriptions are extra) and warn.
    const checkDescriptions = (data: DoclingResponse, base: string, last: boolean): DoclingResponse => {
      if (!describePictures) return data;
      const { blank, total } = countBlankDescriptions(data);
      if (blank === 0) return data;
      const msg = `${blank} of ${total} picture description(s) blank from ${base} for ${fileName}`;
      if (!last) throw new Error(msg);
      console.warn(`[docling] ${msg}; keeping the text without them`);
      return data;
    };
    let data: DoclingResponse;
    try {
      data = checkDescriptions(await post(this.baseUrl), this.baseUrl, !hasFallback);
    } catch (err) {
      if (!hasFallback) throw err;
      console.warn(`[docling] primary ${this.baseUrl} failed (${err instanceof Error ? err.message : err}); falling back to ${fallbackUrl}`);
      data = checkDescriptions(await post(fallbackUrl!), fallbackUrl!, true);
    }
    // 'partial_success' (the async path's ConversionStatus can return it — e.g. a
    // forced-OCR job that completed with some pages degraded) is accepted here too:
    // best-effort content beats throwing away a result that mostly worked.
    if (data.status && data.status !== 'success' && data.status !== 'partial_success') {
      const reason = data.errors?.[0]?.error_message ?? 'unknown failure';
      throw new Error(`docling-serve conversion failed: ${reason}`);
    }
    const doc = data.document ?? {};
    const rawText = (doc.md_content ?? doc.text_content ?? '').trim();
    // XLSX → markdown output is dominated by sparse-cell syntax noise
    // (Docling preserves every cell of every sheet). Compact it before
    // returning so the digest + indexing pipeline sees content-shaped
    // markdown rather than 100× syntax overhead.
    const text = mimeType === XLSX_MIME ? compactSpreadsheetMarkdown(rawText) : rawText;
    // Best-effort page/slide/sheet count from --- separators in the markdown.
    // Docling's ExportDocumentResponse doesn't surface a count field when
    // only md is requested.
    const pageCount = text ? Math.max(1, (text.match(/^---$/gm) ?? []).length + 1) : 0;
    return { text, pageCount };
  }

  /**
   * Large-PDF path. Splits the PDF into per-page files via poppler's
   * `pdfseparate`, extracts each page through Docling, and concatenates
   * the results with `--- page N ---` separator headers so the downstream
   * chunker + agent citation surface can reference specific pages.
   *
   * Per-page failures are recorded as "extraction failed" placeholders
   * but do not abort the whole document — a single bad scan page no
   * longer takes down a 10-page lab manual.
   *
   * Requires poppler-utils (`pdfseparate`) on PATH. Local Mac has it via
   * `brew install poppler`; the Vercel deploy doesn't use this extractor
   * because PDF_PARSER=unpdf there.
   */
  private async extractByPageSplit(fileBytes: Buffer, fileName: string, skipPictureDescription?: boolean): Promise<MaterialExtractorResult> {
    const fsp = await import('node:fs/promises');
    const os = await import('node:os');
    const pathMod = await import('node:path');
    const { execFile } = await import('node:child_process');
    const { promisify } = await import('node:util');
    // Promisified execFile (NOT exec — no shell involved; args pass through
    // as a literal array, so paths with spaces / shell-meta-chars are safe).
    const execFileAsync = promisify(execFile);

    const tmpDir = await fsp.mkdtemp(pathMod.join(os.tmpdir(), 'pdf-split-'));
    try {
      const srcPath = pathMod.join(tmpDir, 'src.pdf');
      await fsp.writeFile(srcPath, fileBytes);

      // pdfseparate writes one file per page using %d substitution.
      const pagePattern = pathMod.join(tmpDir, 'page-%d.pdf');
      await execFileAsync('pdfseparate', [srcPath, pagePattern]);

      const entries = await fsp.readdir(tmpDir);
      const pageFiles = entries
        .filter(f => /^page-\d+\.pdf$/.test(f))
        .sort((a, b) => {
          const na = parseInt(a.match(/page-(\d+)\.pdf/)?.[1] ?? '0', 10);
          const nb = parseInt(b.match(/page-(\d+)\.pdf/)?.[1] ?? '0', 10);
          return na - nb;
        });

      if (pageFiles.length === 0) {
        throw new Error('pdfseparate produced zero pages — input may be malformed');
      }

      const sections: string[] = [];
      let successful = 0;
      for (const f of pageFiles) {
        const pageNum = parseInt(f.match(/page-(\d+)\.pdf/)?.[1] ?? '0', 10);
        const pageBytes = await fsp.readFile(pathMod.join(tmpDir, f));
        try {
          // forceOcr is always false here: extract() already decided the whole
          // document's verdict before routing into the split path (see above) —
          // this path is only reached for a non-scanned document, so no per-page
          // re-detection (and no per-page async OCR job) happens.
          const r = await this.extractWhole({
            fileBytes: pageBytes,
            mimeType: 'application/pdf',
            fileName: `${fileName}#page-${pageNum}`,
            skipPictureDescription,
          }, { forceOcr: false });
          if (r.text && r.text.trim().length > 0) {
            sections.push(`--- page ${pageNum} ---\n\n${r.text}`);
            successful++;
          } else {
            sections.push(`--- page ${pageNum} (no text extracted) ---`);
          }
        } catch (err) {
          console.error(`pdf-split: page ${pageNum} extraction failed`,
            err instanceof Error ? err.message : err);
          sections.push(`--- page ${pageNum} (extraction failed) ---`);
        }
      }

      if (successful === 0) {
        // Whole document yielded zero usable text — propagate as a failure
        // so the caller marks extractionStatus=failed rather than persisting
        // a document of separator placeholders.
        throw new Error(`pdf-split: all ${pageFiles.length} pages failed to extract`);
      }

      return {
        text: sections.join('\n\n'),
        pageCount: pageFiles.length,
      };
    } finally {
      await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => { /* ignore */ });
    }
  }
}

interface DoclingResponse {
  status?: 'success' | 'failure' | string;
  errors?: Array<{ error_message?: string; module_name?: string }>;
  document?: {
    md_content?: string | null;
    text_content?: string | null;
    /** Requested only when describing pictures, to count blank descriptions. */
    json_content?: {
      pages?: Record<string, { size?: { width?: number; height?: number } }>;
      pictures?: Array<{
        meta?: { description?: { text?: string | null } | null } | null;
        prov?: Array<{ page_no?: number; bbox?: { l: number; t: number; r: number; b: number } }>;
      }>;
    } | null;
  };
}

/**
 * Pictures docling left without a description. docling-serve reports a failed
 * description call as text "" while the conversion still says success with no
 * errors (seen 2026-10-28: the Spark's docling could not reach localhost:3000).
 */
function countBlankDescriptions(data: DoclingResponse): { blank: number; total: number } {
  const json = data.document?.json_content;
  // docling describes only pictures covering at least picture_area_threshold (default 0.05) of their page; a smaller
  // one (an icon in a screenshot) has no description by design, so it is not a failure (2026-11-20). A picture whose
  // size can't be worked out still counts.
  const pictures = (json?.pictures ?? []).filter(p => {
    const prov = p.prov?.[0];
    const size = prov?.page_no != null ? json?.pages?.[String(prov.page_no)]?.size : undefined;
    if (!prov?.bbox || !size?.width || !size?.height) return true;
    const area = Math.abs((prov.bbox.r - prov.bbox.l) * (prov.bbox.t - prov.bbox.b)) / (size.width * size.height);
    return area >= DOCLING_PICTURE_AREA_THRESHOLD;
  });
  return { blank: pictures.filter(p => !p.meta?.description?.text?.trim()).length, total: pictures.length };
}

/** docling's PictureDescriptionBaseOptions.picture_area_threshold default; we don't override it. */
const DOCLING_PICTURE_AREA_THRESHOLD = 0.05;

interface TaskStatusResponse {
  task_id: string;
  task_status: 'pending' | 'started' | 'failure' | 'success' | 'partial_success' | 'skipped' | string;
  error_message?: string | null;
}

/**
 * docling-serve async conversion: submit -> poll -> fetch result. Used only for
 * forced-OCR scans (see `forceOcr` in extractWhole above) — those measured
 * ~150s on the Spark, past the sync endpoint's 120s DOCLING_SERVE_MAX_SYNC_WAIT
 * (which otherwise 504s; see next.log, 2026-10-05). Confirmed live against the
 * Spark's docling-serve 1.36 (openapi.json + a real submit/poll/result round
 * trip): same request fields as `/v1/convert/file`, and `/v1/result/{task_id}`
 * returns the identical `ConvertDocumentResponse` shape the sync endpoint
 * returns directly, so the same `DoclingResponse` parsing applies to both.
 *
 * Polls client-side on a fixed interval rather than relying solely on the
 * poll endpoint's `wait` query param (sent as a hint) — live testing showed
 * the Spark can return from a `wait=N` call well before N seconds elapse
 * while the task is merely 'started', so a bare wait-param loop would hammer
 * the server. `partial_success` and `skipped` are treated as terminal
 * alongside `success`/`failure` (docling-serve's own documented sample loop
 * only checks success/failure, which would hang on the other two).
 */
const ASYNC_POLL_INTERVAL_MS = 3000;
const ASYNC_POLL_WAIT_SECONDS = 5; // hint to the server's long-poll; see comment above
// Worst case per attempt is the poll wait PLUS the client-side sleep (the server
// can hold the connection for up to ASYNC_POLL_WAIT_SECONDS before responding, even
// when it isn't honoring `wait` as a hint — see comment above), so the real ceiling
// is attempts x (poll wait + sleep) = 100 x (5 + 3)s = 800s, comfortably above the
// observed ~150s.
const ASYNC_MAX_POLL_ATTEMPTS = 100;

async function convertAsync(base: string, form: FormData): Promise<DoclingResponse> {
  return withDoclingSlot(async () => {
    const submitRes = await fetch(`${base}/v1/convert/file/async`, { method: 'POST', body: form });
    if (!submitRes.ok) {
      const body = await submitRes.text().catch(() => '');
      throw new Error(`docling-serve ${submitRes.status}: ${body.slice(0, 200)}`);
    }
    const { task_id } = (await submitRes.json()) as TaskStatusResponse;

    let last: TaskStatusResponse = { task_id, task_status: 'pending' };
    for (let attempt = 0; attempt < ASYNC_MAX_POLL_ATTEMPTS; attempt++) {
      const pollRes = await fetch(`${base}/v1/status/poll/${task_id}?wait=${ASYNC_POLL_WAIT_SECONDS}`);
      if (!pollRes.ok) {
        const body = await pollRes.text().catch(() => '');
        throw new Error(`docling-serve ${pollRes.status}: ${body.slice(0, 200)}`);
      }
      last = (await pollRes.json()) as TaskStatusResponse;
      if (['success', 'partial_success', 'failure', 'skipped'].includes(last.task_status)) break;
      await new Promise(resolve => setTimeout(resolve, ASYNC_POLL_INTERVAL_MS));
    }
    if (last.task_status === 'failure' || last.task_status === 'skipped') {
      throw new Error(`docling-serve async task ${task_id} ${last.task_status}: ${last.error_message ?? 'no error message'}`);
    }
    if (last.task_status !== 'success' && last.task_status !== 'partial_success') {
      throw new Error(`docling-serve async task ${task_id} timed out polling (last status: ${last.task_status})`);
    }

    const resultRes = await fetch(`${base}/v1/result/${task_id}`);
    if (!resultRes.ok) {
      const body = await resultRes.text().catch(() => '');
      throw new Error(`docling-serve ${resultRes.status}: ${body.slice(0, 200)}`);
    }
    return (await resultRes.json()) as DoclingResponse;
  });
}

/**
 * Granite-Docling-258M model spec (docling `VLM_CONVERT_GRANITE_DOCLING.model_spec`),
 * embedded so we can drive the VLM pipeline at a REMOTE endpoint. Docling's HTTP
 * `vlm_pipeline_model` field is a fixed enum (can't name a remote model), so we send
 * a per-request `vlm_pipeline_custom_config` instead — which requires this spec inline.
 * Pinned to the installed docling version; if docling is upgraded, re-derive from
 * `docling.datamodel.stage_model_specs.VLM_CONVERT_GRANITE_DOCLING.model_spec`.
 */
const GRANITE_MODEL_SPEC = {
  name: 'Granite-Docling-258M',
  default_repo_id: 'ibm-granite/granite-docling-258M',
  revision: 'main',
  prompt: 'Convert this page to docling.',
  response_format: 'doctags',
  supported_engines: null,
  engine_overrides: {
    transformers: {
      repo_id: null,
      revision: null,
      torch_dtype: null,
      extra_config: {
        transformers_model_type: 'automodel-imagetexttotext',
        extra_generation_config: { skip_special_tokens: false },
      },
    },
  },
  api_overrides: {},
  trust_remote_code: false,
  stop_strings: ['</doctag>', '<|end_of_text|>'],
  max_new_tokens: 8192,
} as const;

/**
 * Granite-Docling-V2-500M (DocLang output), selected with GRANITE_DOCLING_FORMAT=doclang.
 * The Spark serves it under the same model id `granite-docling`, so the model and these
 * settings must switch together: the old spec on the new model (or the reverse) fails.
 * Values from the GC Spark session's tests, 2026-12-08:
 *  - prompt exactly `<doclang>` (a longer style prompt returned an empty `<doclang/>`
 *    on a single handwritten line);
 *  - stop_strings EMPTY: vLLM strips a matched stop string from the output, and docling
 *    (vlm_pipeline `_extract_doclang_fragment`) drops the page unless `</doclang>` is present;
 *  - 16384 tokens: a page cut off before `</doclang>` is dropped whole (context is 32768).
 */
const GRANITE_V2_MODEL_SPEC = {
  ...GRANITE_MODEL_SPEC,
  name: 'Granite-Docling-V2-500M',
  default_repo_id: 'ibm-granite/granite-docling-v2-500m',
  prompt: '<doclang>',
  response_format: 'doclang',
  stop_strings: [],
  max_new_tokens: 16384,
} as const;

/**
 * Transcribe an image-based document via docling-serve's Granite-Docling VLM
 * pipeline, offloading the VLM inference to Granite on the DGX Spark (docling-serve
 * renders pages + parses DocTags→markdown locally; only inference is remote).
 * Structured, local-network, free. Throws on any docling-serve error so the caller
 * (extractText) can fall back to the OpenAI vision path. Base URL = DOCLING_URL (:5001).
 *
 * Requires the docling-serve deployment to set `allow_custom_vlm_config=true`
 * (via `DOCLING_SERVE_CONFIG_FILE`) + `enable_remote_services=true`, and the Spark to
 * serve `granite-docling` (`--revision untied`). `skip_special_tokens:false` is
 * mandatory (keeps DocTags location tokens).
 */
export async function transcribeWithGranite(
  { fileBytes, mimeType, fileName }: { fileBytes: Buffer; mimeType: string; fileName: string },
): Promise<{ text: string; pageCount: number }> {
  const baseUrl = (process.env.DOCLING_URL?.trim() || 'http://localhost:5001').replace(/\/$/, '');
  const sparkUrl = process.env.GRANITE_VLM_URL?.trim() || 'http://130.127.162.68:8080/v1/chat/completions';
  const sparkModel = process.env.GRANITE_VLM_MODEL?.trim() || 'granite-docling';
  const v2 = process.env.GRANITE_DOCLING_FORMAT?.trim() === 'doclang';
  const params = v2
    ? { model: sparkModel, skip_special_tokens: false, max_tokens: 16384, temperature: 0 }
    : { model: sparkModel, skip_special_tokens: false, max_tokens: 4096 };
  // Per-request custom VLM config: docling-serve renders + parses locally, but runs
  // Granite inference on the Spark (engine_type 'api'). engine_options carries the
  // endpoint + params; model_spec is embedded above (the HTTP enum can't name a remote model).
  const vlmCustomConfig = {
    engine_options: {
      engine_type: 'api',
      url: sparkUrl,
      // Service-identity label for the Spark gateway's access log — docling-serve
      // relays these headers on its Granite inference calls.
      headers: { 'X-Client': 'curriculum-granite' },
      params,
      timeout: 400.0,
      concurrency: 4,
    },
    model_spec: v2 ? GRANITE_V2_MODEL_SPEC : GRANITE_MODEL_SPEC,
    scale: 2.0,
    // max_size = docling's native render-side downsample (the required ApiVlmOptions
    // field) — left `null` before, so docling rasterized slides to 3840×2160 and fed
    // that monster to the layout/OCR models, which on the Spark's GB10 (sm_121)
    // immature kernels crash with `CUDA error: unknown error` instead of resizing.
    // Value DERIVED from a legibility target, not a magic number: capture text down
    // to ~10 pt (slide caption/footnote). cap-height ≈ 0.7×pt; a VLM needs ~16 px
    // cap-height to read reliably ⇒ DPI ≈ 16 ÷ (0.7·10/72) ≈ 165. Longest edge of the
    // widest slide (16:9 = 13.33") × 165 DPI ≈ 2200 px. So 2200 both (a) keeps 10 pt
    // legible and (b) clamps the render well under the GB10 crash point. (The 1120
    // soft-token budget in vision-models.ts is a *Gemma*-specific knob, kept separate.
    // rag-core will make min-point-size a first-class per-corpus ingestion contract.)
    max_size: 2200,
    batch_size: 1,
    force_backend_text: false,
  };
  const form = new FormData();
  form.append('files', new Blob([new Uint8Array(fileBytes)], { type: mimeType }), fileName);
  form.append('to_formats', 'md');
  form.append('pipeline', 'vlm');
  // 'placeholder' — don't extract/write picture images (avoids docling's "cannot write
  // empty image" on image regions); we only want the text/structure.
  form.append('image_export_mode', 'placeholder');
  form.append('vlm_pipeline_custom_config', JSON.stringify(vlmCustomConfig));

  const res = await withDoclingSlot(() =>
    fetch(`${baseUrl}/v1/convert/file`, { method: 'POST', body: form }),
  );
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`granite docling-serve ${res.status}: ${body.slice(0, 200)}`);
  }
  const data = (await res.json()) as DoclingResponse;
  if (data.status && data.status !== 'success') {
    throw new Error(`granite conversion failed: ${data.errors?.[0]?.error_message ?? 'unknown'}`);
  }
  const doc = data.document ?? {};
  const text = (doc.md_content ?? doc.text_content ?? '').trim();
  const pageCount = text ? Math.max(1, (text.match(/^---$/gm) ?? []).length + 1) : 0;
  return { text, pageCount };
}

// ─── Factory ───────────────────────────────────────────────────────────────

/**
 * Returns a MaterialExtractor that supports the given MIME type, picked
 * according to PDF_PARSER and the type's available backends.
 *
 * Resolution rules:
 *   1. PDF_PARSER=docling AND Docling supports the type → DoclingExtractor.
 *      Most-capable path; required for PPTX/XLSX/CSV/HTML/image.
 *   2. UnpdfExtractor handles PDF; MammothExtractor handles DOCX. These
 *      cover the Vercel-deploy fallback when Docling isn't configured.
 *   3. No backend supports the type → throw a clear error. Callers should
 *      handle by surfacing the message to the user.
 *
 * Legacy Office types (.doc/.ppt/.xls) throw a specific message about
 * re-saving as modern format.
 */
export function getExtractorFor(mimeType: string): MaterialExtractor {
  if (LEGACY_OFFICE_MIME_TYPES.has(mimeType)) {
    throw new Error(
      `Legacy Office format (${mimeType}) is not supported. ` +
      `Please re-save the file as .docx / .pptx / .xlsx and upload again.`,
    );
  }

  const parser = process.env.PDF_PARSER?.trim() || 'unpdf';
  if (parser === 'docling') {
    const baseUrl = process.env.DOCLING_URL?.trim() || 'http://localhost:5001';
    const docling = new DoclingExtractor(baseUrl);
    if (docling.supports(mimeType)) return docling;
    // PDF_PARSER=docling is set but Docling itself doesn't support this type
    // — fall through to local fallbacks (unpdf/mammoth). Unlikely in practice
    // since Docling covers every supported type, but defensive.
  } else if (parser !== 'unpdf') {
    throw new Error(`Unknown PDF_PARSER: ${parser}. Expected 'unpdf' or 'docling'.`);
  }

  const unpdf = new UnpdfExtractor();
  if (unpdf.supports(mimeType)) return unpdf;
  const mammothEx = new MammothExtractor();
  if (mammothEx.supports(mimeType)) return mammothEx;

  // Type isn't supported by any backend in the current configuration.
  throw new Error(
    `Cannot extract from MIME type '${mimeType}' in the current configuration. ` +
    `PPTX, XLSX, CSV, HTML, and image uploads require PDF_PARSER=docling ` +
    `with a running docling-serve.`,
  );
}

// Exported for tests.
export const __testing = { UnpdfExtractor, MammothExtractor, DoclingExtractor };
