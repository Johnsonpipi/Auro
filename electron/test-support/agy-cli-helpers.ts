import assert from 'node:assert/strict';
import type { DeckInspectionResult } from '../html-deck-inspector';
import type { StudioAgentHost } from '../studio-agent';
import { saveStudioProject, writeDeckHtmlFromProject } from '../studio-store';
import type { DeckCheckReport, StudioProject, StudioSlide } from '../types';

export function createMockAgyAgentHost(project: StudioProject): StudioAgentHost {
  const defaultReport: DeckCheckReport = {
    checkedAt: new Date().toISOString(),
    total: project.slides.length,
    ok: true,
    problems: [],
    residue: [],
    warnings: [],
  };
  return {
    project,
    async saveProject() {
      await saveStudioProject(project);
    },
    async writeDeckAndSyncCanvas() {
      if (project.outline && project.slides.length > 0) {
        await writeDeckHtmlFromProject(project);
      }
    },
    pushRevision(_slide: StudioSlide, _reason: string) {},
    focusSlide() {},
    setProgress() {},
    async emitStateChanged() {},
    async inspectDeck(): Promise<DeckInspectionResult> {
      return {
        report: { ...defaultReport, total: project.slides.filter((s) => !s.skip).length },
        slotSizes: {},
      };
    },
    async captureSlideScreenshot() {
      return {
        slideLabel: '01 测试',
        mimeType: 'image/jpeg',
        base64Jpeg: Buffer.from('fake-jpeg').toString('base64'),
        width: 1280,
        height: 720,
      };
    },
    async generateSlotImages() {
      return { generated: 0, skippedUser: 0 };
    },
    async generateSingleSlideFromSpec() {
      throw new Error('not expected in agy outline test');
    },
  };
}

export async function studioMcpRequest(url: string, method: string, name?: string) {
  const response = await fetch(url, {
    method: 'POST',
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params: name ? { name, arguments: {} } : {} }),
  });
  assert.ok(response.ok);
  return response.json();
}
