import { Component, type ErrorInfo, type ReactNode } from 'react';

type ErrorBoundaryProps = {
  children: ReactNode;
  /**
   * fallback 渲染策略:
   *  - 不传:使用内置整页降级(重试按钮);
   *  - 函数:按错误自定义渲染,收到 reset 回调;
   *  - 其他 ReactNode:原样展示。
   */
  fallback?: ReactNode | ((error: Error, reset: () => void) => ReactNode);
  /** 任意值变化时自动清除错误态,例如切换会话后重新尝试渲染。 */
  resetKeys?: readonly unknown[];
  onError?: (error: Error, info: ErrorInfo) => void;
};

type ErrorBoundaryState = {
  error: Error | null;
};

/**
 * P0-2 防线:单条消息/单个面板/整个应用的渲染异常都不能再清空 #root。
 * 会话级与消息级分别嵌套,确保最差情况也只是单条内容降级为纯文本。
 */
export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  state: ErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    this.props.onError?.(error, info);
    // 保留 console 输出便于远程排障;不再让异常穿透到根节点。
    console.error('[yanhuo] render error captured by boundary:', error, info.componentStack);
  }

  componentDidUpdate(prevProps: ErrorBoundaryProps): void {
    if (this.state.error === null) {
      return;
    }
    const prev = prevProps.resetKeys ?? [];
    const next = this.props.resetKeys ?? [];
    if (prev.length !== next.length || next.some((value, index) => value !== prev[index])) {
      this.setState({ error: null });
    }
  }

  reset = (): void => {
    this.setState({ error: null });
  };

  render(): ReactNode {
    const { error } = this.state;
    if (error === null) {
      return this.props.children;
    }
    const { fallback } = this.props;
    if (typeof fallback === 'function') {
      return fallback(error, this.reset);
    }
    if (fallback !== undefined) {
      return fallback;
    }
    return (
      <div className="err-boundary" role="alert">
        <div className="err-boundary-title">页面渲染遇到问题</div>
        <div className="err-boundary-detail">{error.message || '未知错误'}</div>
        <div className="err-boundary-actions">
          <button type="button" className="sheet-primary err-boundary-btn" onClick={this.reset}>
            重试
          </button>
          <button
            type="button"
            className="sheet-secondary err-boundary-btn"
            onClick={() => window.location.reload()}
          >
            刷新页面
          </button>
        </div>
      </div>
    );
  }
}

/**
 * 消息级降级:渲染失败时退回纯文本 pre-wrap,绝不让一条坏消息拖垮会话。
 */
export function messagePlainTextFallback(text: string) {
  return (_error: Error, _reset: () => void): ReactNode => (
    <span className="msg-plain-fallback" style={{ whiteSpace: 'pre-wrap' }}>
      {text}
    </span>
  );
}
