import { tr, uiLocale, type Message } from '../../../electron/i18n';
import type { BuiltinPlaybookId, DeckPlaybookCatalogItem, DeckPlaybookId } from '../../../electron/types';
import type { SlashCommandItem } from './SlashCommandMenu';

export interface PlaybookCommand extends SlashCommandItem {
  playbookId: DeckPlaybookId | null;
}

const builtins: Record<BuiltinPlaybookId, Omit<SlashCommandItem, 'id'> & { command: Message }> = {
  'solution-pitch': {
    command: '/解决方案', aliases: ['/方案', '/solution', '/pitch'], get description() { return tr('售前汇报、投标与立项答辩'); },
  },
  'product-showcase': {
    command: '/产品介绍', aliases: ['/产品', '/发布会', '/product', '/showcase'], get description() { return tr('产品亮点、功能演示与发布'); },
  },
  'user-manual': {
    command: '/操作手册', aliases: ['/手册', '/培训', '/manual', '/sop'], get description() { return tr('截图智能裁切、局部放大与自动标注'); },
  },
  'business-plan': {
    command: '/商业计划书', aliases: ['/融资', '/路演', '/bp'], get description() { return tr('商业模式与融资路演'); },
  },
  'work-review': {
    command: '/工作汇报',
    aliases: ['/汇报', '/复盘', '/季报', '/月报', '/周报', '/年终', '/总结', '/经营复盘', '/工作总结', '/qbr', '/review', '/okr'],
    get description() { return tr('周月季报、OKR 复盘与年终总结'); },
  },
  'industry-research': {
    command: '/行业研究',
    aliases: ['/研报', '/调研', '/行研', '/市场调研', '/竞品', '/竞品分析', '/行业报告', '/research', '/report'],
    get description() { return tr('行业研报、市场调研与竞品分析'); },
  },
  'keynote-speech': {
    command: '/主题演讲',
    aliases: ['/演讲', '/大会', '/峰会', '/keynote', '/speech', '/talk'],
    get description() { return tr('峰会主旨演讲与极简大屏表达'); },
  },
  'tech-review': {
    command: '/技术方案',
    aliases: ['/技术评审', '/架构评审', '/故障复盘', '/技术分享', '/rfc', '/postmortem', '/tech'],
    get description() { return tr('架构评审、RFC 与故障复盘'); },
  },
};

export function playbookCommands(catalog: DeckPlaybookCatalogItem[], includeAuto: boolean): PlaybookCommand[] {
  const commands: PlaybookCommand[] = [];
  const reserved = new Set(['/new', '/新建', '/新对话', '/新会话', '/clear', '/template', '/模板', '/tpl', '/auto', '/自动']);
  for (const [id, item] of Object.entries(builtins)) {
    for (const token of [item.command, ...(item.aliases ?? []), '/' + id]) reserved.add(token.toLowerCase());
  }
  for (const pb of catalog) {
    if (pb.source === 'builtin' && pb.id in builtins) {
      const builtinName = '/' + pb.name.trim().replace(/\s+/g, '');
      if (builtinName.length > 1) reserved.add(builtinName.toLowerCase());
    }
  }
  for (const pb of catalog) {
    const builtin = pb.source === 'builtin' ? builtins[pb.id as BuiltinPlaybookId] : undefined;
    // Keep a stable shortcut for duplicate names, renamed packages and reserved actions.
    const trimmedName = pb.name.trim();
    const name = '/' + trimmedName.replace(/\s+/g, '');
    const key = (uiLocale() === 'en' ? '/playbook-' : '/体裁-') + pb.id;
    const byName =
      name.length > 1 &&
      !reserved.has(name.toLowerCase()) &&
      !name.startsWith('/体裁-') && !name.toLowerCase().startsWith('/playbook-') &&
      !name.slice(1).includes('/');
    const command = builtin
      ? tr(builtin.command)
      : (byName ? name : key);
    reserved.add(command.toLowerCase());
    commands.push({
      id: 'playbook:' + pb.id,
      icon: 'ppt',
      playbookId: pb.id,
      command,
      aliases: builtin
        ? [...new Set([builtin.command, ...(builtin.aliases ?? []), name, '/' + pb.id])]
            .filter(alias => alias.length > 1 && alias.toLowerCase() !== command.toLowerCase())
        : ['/体裁-' + pb.id, '/playbook-' + pb.id].filter(alias => alias !== command),
      description: builtin?.description ?? (byName ? (tr('自定义 ·') + ' ') + pb.summary : trimmedName || pb.id),
    });
  }
  if (includeAuto) commands.push({
    id: 'auto', playbookId: null, command: tr('/自动'), aliases: [uiLocale() === 'en' ? '/自动' : '/auto'], description: tr('取消指定，按需求判断体裁'),
  });
  return commands;
}

// Allow choosing the genre after a draft too, without treating URLs or paths as commands.
export function playbookQuery(text: string) {
  const match = /(?:^|\s)(\/[^\s/]*)$/.exec(text);
  return match ? { token: match[1], body: text.slice(0, match.index).trimEnd() } : null;
}

export function readPlaybookCommand(text: string, commands: PlaybookCommand[]) {
  const match = /^\s*(\/\S+)\s+([\s\S]*)$/.exec(text);
  if (!match) return null;
  const token = match[1].toLowerCase();
  const hits = commands.filter(c => [c.command, ...(c.aliases ?? [])].some(a => a.toLowerCase() === token));
  const command = hits.find(c => c.command.toLowerCase() === token) ?? (hits.length === 1 ? hits[0] : null);
  return command ? { playbookId: command.playbookId, text: match[2] } : null;
}
