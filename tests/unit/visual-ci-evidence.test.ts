import { readFileSync } from 'node:fs';
import type { Page } from 'playwright-core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { reportSnapshotFailure } from '../visual/lib/sidebar-diagnostics.js';
import { parse as parseYaml } from 'yaml';

interface Step { name?: string; if?: string; uses?: string; run?: string; env?: Record<string, string>; with?: Record<string, string | number> }

describe('visual CI failure evidence', () => {
  it('limits the checked Fontconfig profile to the strict visual step', () => {
    const source = readFileSync('.github/workflows/ci.yml', 'utf8');
    const ci = parseYaml(source) as { jobs: Record<string, { steps: Step[] }> };
    const steps = ci.jobs['visual-pixels']!.steps;
    const gate = steps.find(step => step.name === 'Run strict pixel diff and 390px viewport assertions');
    expect(gate?.env?.FONTCONFIG_FILE).toBe('${{ github.workspace }}/tests/visual/ci-fonts.conf');
    expect(source.match(/^\s*FONTCONFIG_FILE:/gm)).toHaveLength(1);
    const run = gate!.run!;
    const command = 'npx vitest run tests/visual/spa-visual.test.ts --reporter=verbose';
    expect(run.trim().endsWith(command)).toBe(true);
    expect(run).toContain('test -s "$FONTCONFIG_FILE"');
    expect(run).toContain('fc-match');
    expect(run).toContain('exit 1');
    expect(run).toContain("'sans-serif:pixelsize=13' 'DejaVu Sans'");
    expect(run).toContain("'monospace:weight=bold:pixelsize=13' 'DejaVu Sans Mono'");

    const profile = readFileSync('tests/visual/ci-fonts.conf', 'utf8');
    expect(profile).toContain('<include>/etc/fonts/fonts.conf</include>');
    expect(profile.match(/<match /g)).toHaveLength(1);
    expect(profile).toContain('<string>sans-serif</string>');
    expect(profile).toContain('<string>DejaVu Sans</string>');
  });

  it('retains only visual diagnostic PNGs when the strict pixel gate fails', () => {
    const workflow = parseYaml(readFileSync('.github/workflows/ci.yml', 'utf8')) as { jobs: { 'visual-pixels': { steps: Step[] } } };
    const steps = workflow.jobs['visual-pixels'].steps;
    const gate = steps.findIndex(step => step.name === 'Run strict pixel diff and 390px viewport assertions');
    expect(gate).toBeGreaterThanOrEqual(0);
    expect(steps[gate].run).toContain('tests/visual/spa-visual.test.ts');
    const capture = steps.slice(gate + 1).find(step => step.run?.includes('python3 -I .github/scripts/ci-evidence.py visual'));
    expect(capture).toBeDefined();
    expect(capture?.if).toBe('failure()');
    expect(capture?.env?.PRODUCER_RAN).toContain('steps.receipt_visual.outcome');
    const directory = "${{ runner.temp }}/folderforge-visual-${{ github.run_id }}-${{ github.run_attempt }}";
    expect(steps[gate].env?.FF_VISUAL_FAILURE_DIR).toBe(directory);
    expect(steps[gate].env?.FF_VISUAL_FONT_DIAGNOSTICS).toBe('1');
    expect(readFileSync('.github/workflows/ci.yml', 'utf8').match(/FF_VISUAL_FONT_DIAGNOSTICS/g)).toHaveLength(1);
    expect(capture?.env?.FF_CI_EVIDENCE_DIR).toBe('${{ vars.FF_CI_EVIDENCE_DIR }}');
    const writer = readFileSync('tests/visual/spa-visual.test.ts', 'utf8');
    expect(writer).toContain('process.env.FF_VISUAL_FAILURE_DIR');
    expect(writer).not.toContain('/tmp/ff-visual-');
    expect(steps.slice(0, gate).find(step => step.name === 'Verify Ubuntu 24.04 visual baseline host')?.run)
      .toContain('test "$VERSION_ID" = 24.04');
    const collector = readFileSync('.github/scripts/ci-evidence.py', 'utf8');
    expect(collector).toContain('folderforge-visual-{run}-{attempt}');
    expect(collector).toContain('require(images)');
    expect(collector).toContain('14 * 86400');
  });
});

describe('opt-in visual sidebar metrics', () => {
  const mismatch = new Error('Visual regression on overview.desktop: private path');
  const setup = () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const send = vi.fn(async (method: string) => {
      if (method === 'DOM.getDocument') return { root: { nodeId: 1 } };
      if (method === 'DOM.querySelector') return { nodeId: 2 };
      return { fonts: [
        { familyName: 'Ubuntu', glyphCount: 11, postScriptName: 'private' },
        ...Array(5).fill({ familyName: '/private/path', glyphCount: 99999 }),
      ] };
    });
    const detach = vi.fn(async () => undefined);
    const open = vi.fn(async () => ({ send, detach }));
    const page = {
      url: () => 'http://127.0.0.1:5555/app/',
      context: () => ({ newCDPSession: open }),
      viewportSize: () => ({ width: 1280, height: 900 }),
      evaluate: async () => ({ width: 72.426, height: 18, rects: 1, text: 'private' }),
    } as unknown as Page;
    return { page, open, log, send, detach };
  };
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.useRealTimers();
  });

  it('does not sample by default, on a missing baseline, or outside the local fixture', async () => {
    const { page, open } = setup();
    vi.stubEnv('FF_VISUAL_FONT_DIAGNOSTICS', undefined);
    await expect(reportSnapshotFailure(page, mismatch)).rejects.toBe(mismatch);
    vi.stubEnv('FF_VISUAL_FONT_DIAGNOSTICS', '1');
    const missing = new Error('Missing baseline');
    await expect(reportSnapshotFailure(page, missing)).rejects.toBe(missing);
    page.url = () => 'https://example.invalid/app/';
    await expect(reportSnapshotFailure(page, mismatch)).rejects.toBe(mismatch);
    expect(open).not.toHaveBeenCalled();
  });

  it('bounds fixed probes and family names without logging page data or replacing the error', async () => {
    vi.stubEnv('FF_VISUAL_FONT_DIAGNOSTICS', '1');
    const { page, log, send, detach } = setup();
    await expect(reportSnapshotFailure(page, mismatch)).rejects.toBe(mismatch);
    expect(send.mock.calls.filter(([method]) => method === 'CSS.getPlatformFontsForNode')).toHaveLength(3);
    expect(detach).toHaveBeenCalledOnce();
    expect(log).toHaveBeenCalledOnce();
    const line = String(log.mock.calls[0]![1]);
    expect(line).not.toMatch(/private|127\.0\.0\.1/);
    const report = JSON.parse(line);
    expect(report.samples).toHaveLength(3);
    expect(report.samples[0]).toMatchObject({ label: 'title', width: 72.43, height: 18, rects: 1 });
    expect(report.samples[0].fonts).toHaveLength(3);
    expect(report.samples[0].fonts[0]).toMatchObject({ family: 'Ubuntu', glyphs: 11 });
    expect(report.samples[0].fonts[1]).toMatchObject({ family: 'other', glyphs: null });
  });

  it.each(['timeout', 'unsupported'])('keeps dimension failures intact on %s', async mode => {
    vi.useFakeTimers();
    vi.stubEnv('FF_VISUAL_FONT_DIAGNOSTICS', '1');
    const { page, send, log, detach } = setup();
    if (mode === 'timeout') send.mockImplementationOnce(() => new Promise(() => {}));
    else send.mockRejectedValueOnce(new Error('private detail'));
    const failure = new Error('Dimension mismatch for overview.mobile');
    const result = expect(reportSnapshotFailure(page, failure)).rejects.toBe(failure);
    await vi.advanceTimersByTimeAsync(1500);
    await result;
    expect(detach).toHaveBeenCalledOnce();
    expect(JSON.stringify(log.mock.calls)).not.toContain('private');
    expect(vi.getTimerCount()).toBe(0);
  });
});
