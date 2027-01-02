import { tr, uiLocale } from '../../../electron/i18n';
import type { HookAPI as ModalHookAPI } from 'antd/es/modal/useModal';
import type { DisplayTopologyItem } from '../../../electron/types';

const t = (zh: string, en: string) => (uiLocale() === 'en' ? en : zh);

export function displayFriendlyName(display: DisplayTopologyItem, indexOneBased: number): string {
  const raw = typeof display.label === 'string' ? display.label.trim() : '';
  if (raw) return raw;
  return display.internal ? tr('内置屏幕') : tr('屏幕 {0}', indexOneBased);
}

export function findDisplayById(
  displays: readonly DisplayTopologyItem[] | undefined,
  displayId: number | null | undefined,
): { display: DisplayTopologyItem; index: number; name: string } | null {
  if (displayId == null || !displays?.length) return null;
  const idx = displays.findIndex((d) => d.id === displayId);
  if (idx < 0) return null;
  const display = displays[idx];
  return { display, index: idx + 1, name: displayFriendlyName(display, idx + 1) };
}

export function confirmMirrorOverrideModal(
  modal: ModalHookAPI,
  targetLabel: string | null,
  onConfirm: () => Promise<void> | void,
): void {
  modal.confirm({
    title: targetLabel
      ? t(`确认在「${targetLabel}」临时显示提词？`, `Allow prompter on "${targetLabel}"?`)
      : t('确认在镜像屏临时显示提词？', 'Allow prompter on mirrored display?'),
    content: t(
      '该屏幕当前处于系统镜像状态，观众投影可能会看到提词内容。此临时放行仅在当前会话有效，插拔显示器后会自动撤销。',
      'This display is currently mirrored, so your audience on the projector may see your prompter. This override applies only to the current session and is automatically revoked when displays change.',
    ),
    okText: t('我已确认安全，临时显示', 'Allow for this session'),
    okButtonProps: { danger: true },
    cancelText: tr('取消'),
    centered: true,
    zIndex: 1200,
    className: 'settings-portal-scope',
    onOk: async () => {
      await onConfirm();
    },
  });
}
