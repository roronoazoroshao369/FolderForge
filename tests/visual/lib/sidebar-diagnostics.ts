import type { CDPSession, Page } from 'playwright-core';

// Fixed anonymous fixture labels only. Never log DOM values, URLs, raw CDP or unknown family names.
const probes = {
  title: 'aside strong',
  nav: 'aside nav a:first-child',
  mono: 'aside > div:first-child > span:first-child',
};
const families = new Set([
  'Inter', 'Ubuntu', 'Ubuntu Sans', 'DejaVu Sans', 'Liberation Sans', 'Noto Sans', 'FreeSans', 'Arial',
  'JetBrains Mono', 'Ubuntu Mono', 'Ubuntu Sans Mono', 'DejaVu Sans Mono', 'Liberation Mono', 'Noto Sans Mono',
]);
const metric = (n: number) => Number.isFinite(n) && n >= 0 && n <= 8192 ? Math.round(n * 100) / 100 : null;

async function sidebar(page: Page, session: CDPSession) {
  await session.send('DOM.enable');
  await session.send('CSS.enable');
  const { root } = await session.send('DOM.getDocument', { depth: 1 });
  const samples = [];
  for (const [label, selector] of Object.entries(probes)) {
    const { nodeId } = await session.send('DOM.querySelector', { nodeId: root.nodeId, selector });
    if (!nodeId) continue;
    const { fonts } = await session.send('CSS.getPlatformFontsForNode', { nodeId });
    const rect = await page.evaluate((css) => {
      const element = document.querySelector(css);
      if (!element) return null;
      const range = document.createRange();
      range.selectNodeContents(element);
      const { width, height } = range.getBoundingClientRect();
      return { width, height, rects: range.getClientRects().length };
    }, selector);
    if (!rect) continue;
    samples.push({
      label, width: metric(rect.width), height: metric(rect.height), rects: metric(rect.rects),
      fonts: fonts.slice(0, 3).map(font => ({
        family: families.has(font.familyName) ? font.familyName : 'other',
        glyphs: metric(font.glyphCount), custom: font.isCustomFont === true,
      })),
    });
  }
  const size = page.viewportSize();
  return { width: metric(size?.width ?? -1), height: metric(size?.height ?? -1), samples };
}

export async function reportSnapshotFailure(page: Page, error: unknown): Promise<never> {
  if (process.env.FF_VISUAL_FONT_DIAGNOSTICS === '1' && error instanceof Error &&
    /^(Visual regression on |Dimension mismatch for )/.test(error.message)) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let connection: Promise<CDPSession> | undefined;
    try {
      if (/^http:\/\/127\.0\.0\.1:\d+\/app\//.test(page.url())) {
        connection = page.context().newCDPSession(page);
        const result = await Promise.race([
          connection.then(session => sidebar(page, session)),
          new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), 1500); }),
        ]);
        console.log('[visual] sidebar metrics', result ? JSON.stringify(result) : 'unavailable');
      }
    } catch {
      // Unsupported CDP or a closing page must never replace the original comparison error.
    } finally {
      clearTimeout(timer);
      void connection?.then(session => session.detach()).catch(() => undefined);
    }
  }
  throw error;
}
