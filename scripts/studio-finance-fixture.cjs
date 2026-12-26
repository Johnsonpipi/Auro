// Synthetic balances and counts for the offline renderer and the isolated desktop.
module.exports = function financeFixture(id = 'test-finance', styleId = 'cobalt-white') {
  const p = require('./studio-business-fixture.cjs')(id, styleId);
  p.title = '财务与占比验收';
  p.outline.projectName = '季度经营复盘';
  p.outline.slides = [
    ['balance', '期末现金余额', '瀑布图，展示期初到账面余额，标清小计与期末',
      '项目,类型,金额（万元）\n期初,start,100\n回款,delta,+30\n回款后,subtotal,130\n采购,delta,-15\n期末,total,115',
      '本季末现金余额为 115 万元'],
    ['orders', '各渠道订单构成', '环形占比图，图例保留原始单量和占比',
      '渠道,订单（单）\n直营,120\n合作,90\n线上,60\n零售,30\n海外,0',
      '直营订单占比为 40%'],
    ['growth', '季度收入走势', '簇状柱状图，标注收入从 Q1 到 Q4 的跨柱增长箭头',
      '季度,收入（万元）\nQ1,120\nQ2,135\nQ3,162\nQ4,180',
      '第四季度收入较一季度增长 50%'],
    ['turnaround', '经营利润扭亏', '瀑布图，展示负起点和跨零的变动',
      '项目,金额（万元）\n期初,-20.25\n新增订单,35.75\n交付成本,-5.5\n期末,10',
      '新增订单推动经营利润转正'],
    ['rate', '续费率变化', '双系列柱状图，续费率从 Q2 到 Q4 的跨柱增长标注',
      '季度,目标（%）,续费率（%）\nQ1,72,69\nQ2,75,72.5\nQ3,78,77\nQ4,81,80',
      '第四季度较第二季度提升 7.5 个百分点'],
  ].map(([id, title, visualBrief, pointsMarkdown, conclusion]) => ({
    id, title, visualBrief, pointsMarkdown, conclusion, chapter: '财务复盘', budgetSec: 60, speakerIntent: '', layoutId: 'auto',
  }));
  p.outline.talkSec = p.outline.slides.length * 60;
  return p;
};
