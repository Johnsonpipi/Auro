// One data source drives the chart, the endpoints and the derived metric.
module.exports = function quarterlyRevenue(styleId = 'cobalt-white') {
  return {
    styleId, slideIndex: 0, totalSlides: 1,
    title: '季度收入回顾，第四季度为 180 万元',
    chapter: '经营回顾', projectName: '年度业务回顾', brandName: '经营分析',
    conclusion: '第一季度收入 120 万元，第四季度收入 180 万元，差额 60 万元。',
    spec: {
      version: 1, layout: 'split-4-8',
      captions: {
        title: '季度收入回顾，第四季度为 {to} 万元',
        conclusion: '第一季度收入 {from} 万元，第四季度收入 {to} 万元，差额 {delta} 万元。',
      },
      datasets: [{
        id: 't1',
        columns: [{ id: 'period', type: 'text', label: '季度' }, { id: 'revenue', type: 'number', label: '收入', unit: '万元' }],
        rows: ['120', '150', '165', '180'].map((value, i) => ({
          id: 'q' + (i + 1), cells: {
            period: { kind: 'text', value: 'Q' + (i + 1) },
            revenue: { kind: 'number', value, original: value },
          },
        })),
      }],
      blocks: [
        { id: 'growth', kind: 'insight', slot: 'left', headline: '季度收入变化',
          metric: { op: 'growth', dataset: 't1', column: 'revenue', from: 'q1', to: 'q4' } },
        { id: 'income', kind: 'column', slot: 'right', title: '季度收入', dataset: 't1',
          category: 'period', series: ['revenue'], highlight: { mode: 'max', column: 'revenue' } },
      ],
    },
  };
};
