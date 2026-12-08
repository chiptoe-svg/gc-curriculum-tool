import { describe, it, expect, vi, afterEach } from 'vitest';
import { transcribeWithGranite } from '@/lib/courses/material-extractor';

afterEach(() => vi.restoreAllMocks());

function mockFetchOnce(json: unknown, ok = true) {
  return vi.spyOn(globalThis, 'fetch').mockResolvedValue({
    ok, status: ok ? 200 : 500,
    json: async () => json,
    text: async () => JSON.stringify(json),
  } as unknown as Response);
}

describe('transcribeWithGranite', () => {
  it('POSTs the VLM pipeline with a remote-Spark custom config and parses md', async () => {
    const spy = mockFetchOnce({ status: 'success', document: { md_content: '## Heading\n\ntext one\n\ntext two' } });
    const out = await transcribeWithGranite({ fileBytes: Buffer.from('x'), mimeType: 'application/pdf', fileName: 'a.pdf' });
    expect(out.text).toContain('## Heading');
    const form = spy.mock.calls[0]![1]!.body as FormData;
    expect(form.get('pipeline')).toBe('vlm');
    expect(form.get('to_formats')).toBe('md');
    expect(form.get('image_export_mode')).toBe('placeholder');
    // custom config drives Granite on the Spark; the deprecated enum field is NOT sent
    expect(form.get('vlm_pipeline_model')).toBeNull();
    const cfg = JSON.parse(form.get('vlm_pipeline_custom_config') as string);
    expect(cfg.engine_options.engine_type).toBe('api');
    expect(cfg.engine_options.url).toContain('/v1/chat/completions');
    expect(cfg.engine_options.params.skip_special_tokens).toBe(false); // mandatory: keeps DocTags loc tokens
    expect(cfg.model_spec.prompt).toBe('Convert this page to docling.');
    expect(cfg.model_spec.response_format).toBe('doctags');
    expect(String(spy.mock.calls[0]![0])).toContain('/v1/convert/file');
  });

  it('honors GRANITE_VLM_URL / GRANITE_VLM_MODEL env overrides', async () => {
    process.env.GRANITE_VLM_URL = 'http://spark.example/v1/chat/completions';
    process.env.GRANITE_VLM_MODEL = 'granite-x';
    const spy = mockFetchOnce({ status: 'success', document: { md_content: '## H' } });
    await transcribeWithGranite({ fileBytes: Buffer.from('x'), mimeType: 'application/pdf', fileName: 'a.pdf' });
    const form = spy.mock.calls[0]![1]!.body as FormData;
    const cfg = JSON.parse(form.get('vlm_pipeline_custom_config') as string);
    expect(cfg.engine_options.url).toBe('http://spark.example/v1/chat/completions');
    expect(cfg.engine_options.params.model).toBe('granite-x');
    delete process.env.GRANITE_VLM_URL;
    delete process.env.GRANITE_VLM_MODEL;
  });
  it('GRANITE_DOCLING_FORMAT=doclang sends the Granite-Docling-V2 DocLang settings', async () => {
    process.env.GRANITE_DOCLING_FORMAT = 'doclang';
    const spy = mockFetchOnce({ status: 'success', document: { md_content: '## H' } });
    await transcribeWithGranite({ fileBytes: Buffer.from('x'), mimeType: 'application/pdf', fileName: 'a.pdf' });
    delete process.env.GRANITE_DOCLING_FORMAT;
    const cfg = JSON.parse((spy.mock.calls[0]![1]!.body as FormData).get('vlm_pipeline_custom_config') as string);
    expect(cfg.model_spec.name).toBe('Granite-Docling-V2-500M');
    expect(cfg.model_spec.default_repo_id).toBe('ibm-granite/granite-docling-v2-500m');
    expect(cfg.model_spec.prompt).toBe('<doclang>');
    expect(cfg.model_spec.response_format).toBe('doclang');
    // vLLM strips a matched stop string, and docling drops a page without its closing </doclang>
    expect(cfg.model_spec.stop_strings).toEqual([]);
    expect(cfg.model_spec.max_new_tokens).toBe(16384);
    expect(cfg.engine_options.params).toEqual({
      model: 'granite-docling', skip_special_tokens: false, max_tokens: 16384, temperature: 0,
    });
    expect(cfg.engine_options.concurrency).toBe(4);
    expect(cfg.engine_options.timeout).toBe(400);
  });

  it('GRANITE_DOCLING_FORMAT unset keeps the 258M DocTags settings', async () => {
    delete process.env.GRANITE_DOCLING_FORMAT;
    const spy = mockFetchOnce({ status: 'success', document: { md_content: '## H' } });
    await transcribeWithGranite({ fileBytes: Buffer.from('x'), mimeType: 'application/pdf', fileName: 'a.pdf' });
    const cfg = JSON.parse((spy.mock.calls[0]![1]!.body as FormData).get('vlm_pipeline_custom_config') as string);
    expect(cfg.model_spec.name).toBe('Granite-Docling-258M');
    expect(cfg.model_spec.stop_strings).toEqual(['</doctag>', '<|end_of_text|>']);
    expect(cfg.engine_options.params.max_tokens).toBe(4096);
    expect(cfg.engine_options.params.temperature).toBeUndefined();
  });

  it('throws on a non-ok docling-serve response (so the caller can fall back)', async () => {
    mockFetchOnce({ detail: 'boom' }, false);
    await expect(transcribeWithGranite({ fileBytes: Buffer.from('x'), mimeType: 'application/pdf', fileName: 'a.pdf' }))
      .rejects.toThrow();
  });
});
