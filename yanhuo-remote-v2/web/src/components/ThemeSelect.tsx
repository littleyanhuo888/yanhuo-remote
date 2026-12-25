import { type Theme, useTheme } from '../lib/theme';

export function ThemeSelect({
  variant = 'field',
  className,
}: {
  variant?: 'field' | 'compact';
  className?: string;
}) {
  const [theme, updateTheme] = useTheme();
  const select = (
    <select
      className={variant === 'compact' ? 'hosts-theme-select' : 'ctx-input'}
      aria-label="外观主题"
      value={theme}
      onChange={(event) => updateTheme(event.target.value as Theme)}
    >
      <option value="dark">深色</option>
      <option value="light">浅色</option>
      <option value="system">跟随系统</option>
    </select>
  );

  if (variant === 'compact') {
    return select;
  }

  return (
    <label className={`app-field${className ? ` ${className}` : ''}`}>
      <span className="app-field-label">外观</span>
      {select}
    </label>
  );
}
