import { tr, subscribeUiLocale } from '../../electron/i18n';
import { Component, type ErrorInfo, type ReactNode } from 'react';

interface ErrorBoundaryProps {
  children: ReactNode;
  /** Compact variant for HUD / mini floating panels. */
  compact?: boolean;
  /** Label shown in the fallback card (e.g. "PPT 创作坊"). */
  label?: string;
  /** Changing this key automatically clears the error state when navigating away. */
  resetKey?: string | number | null;
  onError?(error: Error): void;
}

interface ErrorBoundaryState {
  error: Error | null;
}

export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  state: ErrorBoundaryState = { error: null };
  private unsubLocale?: () => void;

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { error };
  }

  componentDidMount(): void {
    this.unsubLocale = subscribeUiLocale(() => this.forceUpdate());
  }

  componentWillUnmount(): void {
    this.unsubLocale?.();
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error(`[ErrorBoundary:${this.props.label ?? 'app'}]`, error, info.componentStack);
    this.props.onError?.(error);
  }

  componentDidUpdate(prevProps: ErrorBoundaryProps): void {
    if (this.state.error && prevProps.resetKey !== this.props.resetKey) {
      this.setState({ error: null });
    }
  }

  private handleRetry = (): void => {
    this.setState({ error: null });
  };

  private handleReload = (): void => {
    window.location.reload();
  };

  render(): ReactNode {
    const { error } = this.state;
    if (!error) return this.props.children;

    const { compact, label } = this.props;
    if (compact) {
      return (
        <div
          role="alert"
          style={{
            padding: '10px 12px',
            borderRadius: 10,
            background: 'rgba(24, 24, 27, 0.92)',
            color: '#fafafa',
            fontSize: 12,
            lineHeight: 1.5,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 10,
            border: '1px solid rgba(255,255,255,0.14)',
          }}
        >
          <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
            {label ? tr('{0}遇到异常', label) : tr('界面渲染异常')}
          </span>
          <button
            type="button"
            onClick={this.handleRetry}
            style={{
              flexShrink: 0,
              padding: '3px 10px',
              borderRadius: 6,
              border: '1px solid rgba(255,255,255,0.22)',
              background: 'rgba(255,255,255,0.12)',
              color: '#fff',
              cursor: 'pointer',
              fontSize: 12,
            }}
          >
            {tr('恢复')}
          </button>
        </div>
      );
    }

    return (
      <div
        role="alert"
        style={{
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'center',
          justifyContent: 'center',
          height: '100%',
          minHeight: 240,
          padding: 32,
          textAlign: 'center',
          color: 'var(--foreground, #18181b)',
          background: 'var(--background, transparent)',
        }}
      >
        <div
          style={{
            maxWidth: 420,
            padding: '20px 24px',
            borderRadius: 12,
            border: '1px solid var(--border, rgba(128,128,128,0.24))',
            background: 'var(--card, rgba(255,255,255,0.9))',
            boxShadow: '0 8px 28px rgba(0,0,0,0.08)',
          }}
        >
          <div style={{ fontSize: 15, fontWeight: 600, marginBottom: 8 }}>
            {label ? tr('「{0}」渲染遇到异常', label) : tr('页面渲染遇到异常')}
          </div>
          <div
            style={{
              fontSize: 12,
              opacity: 0.72,
              marginBottom: 16,
              wordBreak: 'break-word',
              lineHeight: 1.5,
            }}
          >
            {error.message || tr('未知错误')}
          </div>
          <div style={{ display: 'flex', justifyContent: 'center', gap: 8 }}>
            <button
              type="button"
              onClick={this.handleRetry}
              style={{
                padding: '6px 14px',
                borderRadius: 7,
                border: '1px solid var(--border, rgba(128,128,128,0.3))',
                background: 'var(--foreground, #18181b)',
                color: 'var(--background, #ffffff)',
                cursor: 'pointer',
                fontSize: 13,
                fontWeight: 500,
              }}
            >
              {tr('重试当前视图')}
            </button>
            <button
              type="button"
              onClick={this.handleReload}
              style={{
                padding: '6px 14px',
                borderRadius: 7,
                border: '1px solid var(--border, rgba(128,128,128,0.3))',
                background: 'transparent',
                color: 'inherit',
                cursor: 'pointer',
                fontSize: 13,
              }}
            >
              {tr('刷新窗口')}
            </button>
          </div>
        </div>
      </div>
    );
  }
}
