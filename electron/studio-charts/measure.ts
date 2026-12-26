import { withInspectorWindow, type HiddenWindowOptions } from '../html-deck-inspector';
import { preparePage } from './render';
import { type ChartPage } from './model';

// Measure the real, sanitized template in the inspector partition without writing a live deck.
// The cover supplies a 1920x1080 section and the template head. No slide scripts are needed.
const MEASURE_CSP = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; font-src data:">`;

export async function renderChartPages(projectId: string, pages: ChartPage[], opts?: HiddenWindowOptions) {
  if (!pages.length) return [];
  return withInspectorWindow(projectId, async (win, signal) => {
    const results = [];
    const wc = win.webContents;
    // Establish a renderer before issuing emulation commands on a newly created window.
    await win.loadURL('about:blank');
    wc.debugger.attach('1.3');
    await wc.debugger.sendCommand('Emulation.setDeviceMetricsOverride', {
      width: 1920, height: 1080, deviceScaleFactor: 1, mobile: false,
    });
    await wc.debugger.sendCommand('Emulation.setEmulatedMedia', { media: 'print' });
    for (const page of pages) {
      signal.throwIfAborted();
      const prepared = preparePage(page);
      const doc = prepared.document.replace('<head>', '<head>' + MEASURE_CSP);
      await win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(doc));
      // CSS grid sizes the cards, tables and charts. ECharts owns all plot layout.
      const sizes = await wc.executeJavaScript(`(async () => {
        await document.fonts.ready;
        return Object.fromEntries(Array.from(document.querySelectorAll('[data-plot]'), el =>
          [el.dataset.plot, { width: el.clientWidth, height: el.clientHeight }]));
      })()`);
      signal.throwIfAborted();
      results.push(prepared.render(sizes));
    }
    return results;
  }, opts);
}
