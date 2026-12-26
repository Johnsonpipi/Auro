// Synthetic data for offline measurement and the isolated desktop generation test.
module.exports = function businessFixture(id = 'test-business', styleId = 'cobalt-white') {
  const slides = [
    ['budget', '季度预算与实际收入', '预算和实际收入用双系列簇状柱状图，保持季度顺序',
      '季度,预算（万元）,实际收入（万元）\nQ1,100,96\nQ2,120,123\nQ3,140,135\nQ4,156,172',
      '第四季度实际收入超过预算'],
    ['mix', '业务线净贡献', '正负堆叠柱状图，区分直营、合作与调整',
      '季度,直营（万元）,合作（万元）,调整（万元）\nQ1,72,32,-8\nQ2,82,45,-4\nQ3,81,60,-6\nQ4,110,72,-10',
      '合作渠道在下半年贡献增加'],
    ['share', '渠道订单结构', '百分比堆叠柱状图，展示每季度各渠道订单占比',
      '季度,直营（单）,合作（单）,线上（单）\nQ1,120,120,120\nQ2,180,140,90\nQ3,220,160,100\nQ4,240,170,130',
      '直营渠道的订单占比较年初提升'],
    ['trend', '线索与签约趋势', '双系列折线图，缺少的三月线索数据留空断线',
      '月份,有效线索（个）,签约（个）\n一月,120,35\n二月,132,46\n三月,—,51\n四月,164,64\n五月,164,76\n六月,184,81',
      '三月线索未上报，签约数逐月增长'],
    ['rank', '区域净增客户排名', '横向排名条形图，保持同值地区的原顺序',
      '区域,净增客户（家）\n华中,36\n华东,82\n华南,60\n华北,60\n西南,-12',
      '华东领先，华南与华北并列'],
    ['dashboard', '季度经营看板', '顶部 KPI 指标卡展示最新季度，下方商业表格，收入列加数据条，状态用胶囊',
      '|季度|收入（万元）|利润（万元）|续费率（%）|状态|\n|---|---|---|---|---|\n|Q1|96|-5|70%|跟进|\n|Q2|123|12|74%|达标|\n|Q3|135|18|75%|达标|\n|Q4|172|26|81.5%|超额|',
      '第四季度收入达到 172 万元'],
    ['metrics', '客户经营指标', '四张 KPI 指标卡，两行两列',
      '周期,活跃客户（家）,新增客户（家）,续费率（%）,满意度（分）\n上月,360,35,76%,92\n本月,425,65,81%,95',
      '活跃客户和续费率同步提升'],
  ].map(([id, title, visualBrief, pointsMarkdown, conclusion]) => ({
    id, title, visualBrief, pointsMarkdown, conclusion, chapter: '年度复盘', budgetSec: 60, speakerIntent: '', layoutId: 'auto',
  }));
  const stamp = new Date().toISOString();
  return {
    id, title: '商业数据页验收', kind: 'deck', phase: 'outline', messages: [], revisions: {}, deckVersion: 0, slides: [],
    createdAt: stamp, updatedAt: stamp, brief: { files: [], notes: '', background: '本演示使用虚构数据，仅用于本地验收。' },
    outline: { projectName: '年度经营复盘', styleId, brandName: '市场团队', talkSec: 420, qaSec: 0,
      positioning: '', coreBase: '', boundaries: [], audience: '管理层', slides },
  };
};
