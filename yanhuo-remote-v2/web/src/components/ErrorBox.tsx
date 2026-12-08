interface ErrorBoxProps {
  message?: string;
  title?: string;
}

export function ErrorBox({ message, title = '操作失败' }: ErrorBoxProps) {
  if (!message) {
    return null;
  }
  return (
    <div className="error-box" role="alert">
      <strong>{title}</strong>
      <span>{message}</span>
    </div>
  );
}
