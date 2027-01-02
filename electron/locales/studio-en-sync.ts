import { layouts, playbooks, styles } from './studio-en';

export interface StudioEnglishBundle {
  readonly styles: typeof styles;
  readonly layouts: typeof layouts;
  readonly playbooks: typeof playbooks;
}

export function loadSyncStudioEnglish(): StudioEnglishBundle | null {
  return { styles, layouts, playbooks };
}
