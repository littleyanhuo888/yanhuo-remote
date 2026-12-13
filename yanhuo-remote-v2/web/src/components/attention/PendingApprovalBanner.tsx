import './attention.css';

export interface PendingApprovalBannerProps {
  /** 当前待决审批数量;<1 时组件不渲染。 */
  count: number;
  /** 点击横幅:用于滚动定位到最近一条待决审批卡。 */
  onClick: () => void;
  /** 显隐开关(缺省 true);false 时不渲染,便于父级保留挂载或按场景隐藏。 */
  visible?: boolean;
  className?: string;
}

/**
 * 待决审批横幅(补丁 04 编辑 4/5 #hdr-approval-bar 的交互化形态):
 * 固定在聊天顶栏下缘的暗色轨道横幅 —— amber 呼吸点 + 「N 个审批待决」+「点击定位」,
 * 底部 2px amber 不定进度条(300ms 循环);reduced-motion 退化为静态暗轨道。
 * 全宽 ≥44px 命中区,:active 背景加深反馈。组件本身不决定定位,
 * 父级把它放在聊天头与消息流之间(替换/增强原 .chat-approval-bar 挂载点)。
 */
export function PendingApprovalBanner({ count, onClick, visible = true, className }: PendingApprovalBannerProps) {
  if (!visible || count < 1) {
    return null;
  }
  const text = `${count} 个审批待决`;
  const classes = ['pab-banner', className ?? ''].filter(Boolean).join(' ');

  return (
    <button type="button" className={classes} onClick={onClick} aria-label={`${text},点击滚动定位到待决审批`}>
      <span className="pab-dot" aria-hidden="true" />
      <span className="pab-text" aria-hidden="true">
        {text}
      </span>
      <span className="pab-hint" aria-hidden="true">
        点击定位
      </span>
      <span className="pab-track" aria-hidden="true" />
    </button>
  );
}

export default PendingApprovalBanner;
