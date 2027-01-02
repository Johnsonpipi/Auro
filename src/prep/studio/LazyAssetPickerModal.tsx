import { lazy, Suspense } from 'react';
import { tr } from '../../../electron/i18n';
import { ErrorBoundary } from '../../shared/ErrorBoundary';
import type { AssetPickerModalProps } from '../assets/AssetPickerModal';

const AssetPickerModalImpl = lazy(() =>
  import('../assets/AssetPickerModal').then((m) => ({ default: m.AssetPickerModal })),
);

// Defers loading AssetPickerModal + AssetBrowser + assets.css (~80 KB) until the user opens the picker.
export function LazyAssetPickerModal(props: AssetPickerModalProps) {
  if (!props.open) return null;
  return (
    <ErrorBoundary
      compact
      label={tr('资源库')}
      onError={() => {
        props.onClose();
      }}
    >
      <Suspense fallback={null}>
        <AssetPickerModalImpl {...props} />
      </Suspense>
    </ErrorBoundary>
  );
}
