import type { ChartPage } from '../studio-charts/model';
import { preparePage } from '../studio-charts/render';

// The full shell matrix is covered separately. Exercise both series palettes on data pages.
export const chartPalettes: Array<ChartPage['themeOverrides']> = [
  undefined,
  { '--bg': '#0F172A', '--ink': '#F8FAFC', '--muted': '#CBD5E1', '--line': '#475569' },
];

// Use the ID of the actual plot, which differs between generated pages and saved fixtures.
export function renderColumn(page: ChartPage) {
  const column = page.spec.blocks.find(block => block.kind === 'column')!;
  return preparePage(page).render({ [column.id]: { width: 1120, height: 640 } });
}
