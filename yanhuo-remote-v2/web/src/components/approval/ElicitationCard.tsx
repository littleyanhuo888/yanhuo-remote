import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { ApprovalFormField, ApprovalItem } from '../../lib/viewModels';
import './approval.css';
import './elicitation.css';

/**
 * chat-v3 elicitation 表单卡。
 *
 * elicitation 不是独立 item kind:host 投影为 approval_request + form。
 * 本卡只负责表单 UX 与 decision 组装,绝不直接 import transport;
 * 上层把 onRespond 接到 chat-v3 respondToApproval:
 *   接受 → {type:'form', values}
 *   拒绝 → {type:'decline'}
 *   取消 → {type:'cancel'}
 * 布尔值按 host 契约编码为 'true'/'false';number/integer 保持字符串,
 * host 会按 schema fieldTypes 转成数字。必填与整数/数字先在本地校验,
 * 避免 host 发 notice 后表单仍卡在 pending 的困惑体验。
 */

export type ElicitationFormValues = Record<string, string | string[]>;

export type ElicitationDecision =
  | { type: 'form'; values: ElicitationFormValues }
  | { type: 'decline' }
  | { type: 'cancel' };

export interface ElicitationApprovalItem extends ApprovalItem {
  /** chat-v3 CloudApproval.decision;view-model 若透传,answered 态可显示真实结果。 */
  decision?: {
    type: string;
    values?: ElicitationFormValues;
  };
}

export interface ElicitationCardProps {
  item: ElicitationApprovalItem;
  onRespond: (item: ElicitationApprovalItem, decision: ElicitationDecision) => void | Promise<void>;
  /** 上层 transport busy/会话不可写时置 true;所有输入与按钮同步禁用。 */
  disabled?: boolean;
  /** 当前会话待决审批总数(含本卡);>1 时显示「还有 N 个待决」,与 ApprovalCard 相同。 */
  queueCount?: number;
  /** 深链命中时触发一次 ap-flash 高亮驻留;再次触发需先回落 false,与 ApprovalCard 相同。 */
  highlighted?: boolean;
}

type SubmitAction = 'form' | 'decline' | 'cancel';

const SYNC_RESPONSE_RELEASE_MS = 350;
/** 与 ApprovalCard 一致:高亮类驻留 1.5s;600ms 闪烁播完后 reduced-motion 静态高亮也同期撤除。 */
const FLASH_DWELL_MS = 1500;
const ENTER_REMOVE_MS = 240;
const FRESH_REMOVE_MS = 1200;
const COLLAPSE_CLEANUP_MS = 240;

function errorText(error: unknown): string {
  return error instanceof Error && error.message ? error.message : '提交失败,请稍后重试。';
}

function isEmptyValue(value: string | string[] | undefined): boolean {
  return value === undefined || (Array.isArray(value) ? value.length === 0 : value.trim() === '');
}

function asString(value: string | string[] | undefined): string {
  return typeof value === 'string' ? value : '';
}

function asArray(value: string | string[] | undefined): string[] {
  return Array.isArray(value) ? value : [];
}

function fieldLabel(field: ApprovalFormField): string {
  return field.title || field.id;
}

function validateField(field: ApprovalFormField, value: string | string[] | undefined): string | null {
  if (isEmptyValue(value)) {
    return field.required ? '此项必填' : null;
  }
  if (field.input !== 'number' && field.input !== 'integer') {
    return null;
  }
  if (typeof value !== 'string') {
    return field.input === 'integer' ? '请输入整数' : '请输入数字';
  }
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) {
    return field.input === 'integer' ? '请输入整数' : '请输入数字';
  }
  if (field.input === 'integer' && !Number.isInteger(parsed)) {
    return '请输入整数';
  }
  return null;
}

function decisionChip(item: ElicitationApprovalItem): { kind: 'allow' | 'deny' | 'other'; text: string } {
  const type = item.decision?.type;
  if (type === 'form') {
    return { kind: 'allow', text: '已提交' };
  }
  if (type === 'decline') {
    return { kind: 'deny', text: '已拒绝' };
  }
  if (type === 'cancel') {
    return { kind: 'other', text: '已取消' };
  }
  return { kind: 'other', text: '已处理' };
}

function formatAnswer(value: string | string[]): string {
  return Array.isArray(value) ? value.join('、') : value;
}

export function ElicitationCard({ item, onRespond, disabled = false, queueCount, highlighted }: ElicitationCardProps) {
  const pending = item.state === 'pending';
  const form = item.form;
  const [values, setValues] = useState<ElicitationFormValues>({});
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState<SubmitAction | null>(null);
  const [flashing, setFlashing] = useState(false);
  const [entering, setEntering] = useState(true);
  const [fresh, setFresh] = useState(true);
  const [collapsing, setCollapsing] = useState(false);
  const fieldElementsRef = useRef(new Map<string, HTMLElement>());
  const releaseTimerRef = useRef<number | undefined>(undefined);
  const flashTimerRef = useRef<number | undefined>(undefined);
  const collapseTimerRef = useRef<number | undefined>(undefined);
  const cardRef = useRef<HTMLDivElement | null>(null);
  const pendingHeightRef = useRef<number | null>(null);
  const prevStateRef = useRef(item.state);

  const controlsDisabled = disabled || submitting !== null;

  /* 入场/amber fresh 条与 ApprovalCard 同节奏。 */
  useEffect(() => {
    const enterTimer = window.setTimeout(() => setEntering(false), ENTER_REMOVE_MS);
    const freshTimer = window.setTimeout(() => setFresh(false), FRESH_REMOVE_MS);
    return () => {
      window.clearTimeout(enterTimer);
      window.clearTimeout(freshTimer);
    };
  }, []);

  /* pending 态每帧记录自然高度,作为 answered/stale 收拢动画起点(jsdom 高度为 0 时自然跳过)。 */
  useLayoutEffect(() => {
    if (item.state === 'pending' && cardRef.current) {
      pendingHeightRef.current = cardRef.current.offsetHeight;
    }
  });

  /* pending → answered/stale 的高度收拢,与 ApprovalCard 同一套 ap-collapsing CSS。 */
  useLayoutEffect(() => {
    const element = cardRef.current;
    const previous = prevStateRef.current;
    prevStateRef.current = item.state;
    if (!element || previous === item.state || previous !== 'pending' || item.state === 'pending') {
      return;
    }
    const startHeight = pendingHeightRef.current;
    if (startHeight === null || startHeight <= 0) {
      return;
    }
    const endHeight = element.offsetHeight;
    element.style.height = `${startHeight}px`;
    setCollapsing(true);
    void element.offsetHeight;
    requestAnimationFrame(() => {
      element.style.height = `${endHeight}px`;
    });
    window.clearTimeout(collapseTimerRef.current);
    collapseTimerRef.current = window.setTimeout(() => {
      element.style.height = '';
      setCollapsing(false);
    }, COLLAPSE_CLEANUP_MS);
  }, [item.state]);

  /* 同一组件实例被复用到另一张卡时,表单状态必须完全重置,避免串答案。 */
  useEffect(() => {
    window.clearTimeout(releaseTimerRef.current);
    window.clearTimeout(flashTimerRef.current);
    window.clearTimeout(collapseTimerRef.current);
    setValues({});
    setFieldErrors({});
    setFormError(null);
    setSubmitting(null);
    setFlashing(false);
    setCollapsing(false);
    pendingHeightRef.current = null;
    prevStateRef.current = item.state;
    if (cardRef.current) {
      cardRef.current.style.height = '';
    }
    fieldElementsRef.current.clear();
  }, [item.key]);

  /* 深链高亮采用锁存语义:highlighted 上升沿触发后即使提前回落也播完整驻留期。 */
  useEffect(() => {
    if (!highlighted) {
      return;
    }
    setFlashing(true);
    window.clearTimeout(flashTimerRef.current);
    flashTimerRef.current = window.setTimeout(() => setFlashing(false), FLASH_DWELL_MS);
  }, [highlighted]);

  /* host 已回填 answered/stale 后解除本地提交锁;失败仍 pending 时由 promise/sync
   * release 逻辑解锁,不依赖 status 轮询。 */
  useEffect(() => {
    if (item.state !== 'pending') {
      window.clearTimeout(releaseTimerRef.current);
      setSubmitting(null);
    }
  }, [item.state]);

  useEffect(
    () => () => {
      window.clearTimeout(releaseTimerRef.current);
      window.clearTimeout(flashTimerRef.current);
      window.clearTimeout(collapseTimerRef.current);
    },
    [],
  );

  function rememberField(fieldId: string, element: HTMLElement | null): void {
    if (element) {
      fieldElementsRef.current.set(fieldId, element);
    } else {
      fieldElementsRef.current.delete(fieldId);
    }
  }

  function clearFieldError(fieldId: string): void {
    setFieldErrors((current) => {
      if (!(fieldId in current)) {
        return current;
      }
      const next = { ...current };
      delete next[fieldId];
      return next;
    });
    setFormError(null);
  }

  function setScalarValue(field: ApprovalFormField, raw: string): void {
    setValues((current) => {
      const next = { ...current };
      if (raw === '') {
        delete next[field.id];
      } else {
        next[field.id] = raw;
      }
      return next;
    });
    clearFieldError(field.id);
  }

  function toggleSingleValue(field: ApprovalFormField, optionValue: string): void {
    setValues((current) => {
      const next = { ...current };
      if (next[field.id] === optionValue) {
        delete next[field.id];
      } else {
        next[field.id] = optionValue;
      }
      return next;
    });
    clearFieldError(field.id);
  }

  function toggleMultiValue(field: ApprovalFormField, optionValue: string, checked: boolean): void {
    setValues((current) => {
      const existing = asArray(current[field.id]);
      const selected = checked
        ? [...existing.filter((value) => value !== optionValue), optionValue]
        : existing.filter((value) => value !== optionValue);
      const next = { ...current };
      if (selected.length === 0) {
        delete next[field.id];
      } else {
        next[field.id] = selected;
      }
      return next;
    });
    clearFieldError(field.id);
  }

  function releaseSyncSubmission(): void {
    window.clearTimeout(releaseTimerRef.current);
    releaseTimerRef.current = window.setTimeout(() => setSubmitting(null), SYNC_RESPONSE_RELEASE_MS);
  }

  function emitDecision(action: SubmitAction, decision: ElicitationDecision): void {
    if (!pending || disabled || submitting !== null) {
      return;
    }
    setFormError(null);
    setSubmitting(action);
    try {
      const result = onRespond(item, decision);
      if (result && typeof (result as Promise<void>).then === 'function') {
        void (result as Promise<void>).catch((cause) => {
          setFormError(errorText(cause));
        }).finally(() => {
          setSubmitting((current) => (current === action ? null : current));
        });
      } else {
        releaseSyncSubmission();
      }
    } catch (cause) {
      setSubmitting(null);
      setFormError(errorText(cause));
    }
  }

  function handleSubmit(): void {
    if (!form || !pending || disabled || submitting !== null) {
      return;
    }
    const errors: Record<string, string> = {};
    for (const field of form.fields) {
      const error = validateField(field, values[field.id]);
      if (error) {
        errors[field.id] = error;
      }
    }
    if (Object.keys(errors).length > 0) {
      setFieldErrors(errors);
      setFormError('请先修正标红的表单字段。');
      const firstInvalid = form.fields.find((field) => errors[field.id]);
      if (firstInvalid) {
        fieldElementsRef.current.get(firstInvalid.id)?.focus();
      }
      return;
    }

    const payload: ElicitationFormValues = {};
    for (const field of form.fields) {
      const value = values[field.id];
      if (!isEmptyValue(value)) {
        payload[field.id] = value as string | string[];
      }
    }
    emitDecision('form', { type: 'form', values: payload });
  }

  function renderInput(field: ApprovalFormField) {
    const value = values[field.id];
    const error = fieldErrors[field.id];
    const describedBy = `${field.description ? `${item.key}-${field.id}-desc` : ''}${error ? ` ${item.key}-${field.id}-error` : ''}`.trim() || undefined;
    if (field.input === 'text') {
      return (
        <textarea
          id={`${item.key}-${field.id}`}
          ref={(element) => rememberField(field.id, element)}
          className="elc-textarea"
          value={asString(value)}
          rows={3}
          disabled={controlsDisabled}
          aria-invalid={error ? 'true' : undefined}
          aria-describedby={describedBy}
          onChange={(event) => setScalarValue(field, event.target.value)}
        />
      );
    }
    if (field.input === 'number' || field.input === 'integer') {
      return (
        <input
          id={`${item.key}-${field.id}`}
          ref={(element) => rememberField(field.id, element)}
          className="elc-text-input"
          type="text"
          inputMode={field.input === 'integer' ? 'numeric' : 'decimal'}
          value={asString(value)}
          disabled={controlsDisabled}
          aria-invalid={error ? 'true' : undefined}
          aria-describedby={describedBy}
          onChange={(event) => setScalarValue(field, event.target.value)}
        />
      );
    }
    return null;
  }

  function renderChoices(field: ApprovalFormField) {
    const selectedScalar = asString(values[field.id]);
    const selectedMulti = asArray(values[field.id]);
    const options = field.options ?? [];
    if (options.length === 0) {
      /* schema 理论上会给 single/multi options;旧 host/异常投影缺省时诚实退成文本,
       * 比渲染一个永远不可回答的空列表更安全。 */
      return (
        <>
          <input
            id={`${item.key}-${field.id}`}
            ref={(element) => rememberField(field.id, element)}
            className="elc-text-input"
            type="text"
            value={selectedScalar}
            disabled={controlsDisabled}
            aria-label={fieldLabel(field)}
            aria-invalid={fieldErrors[field.id] ? 'true' : undefined}
            onChange={(event) => setScalarValue(field, event.target.value)}
          />
          <p className="elc-field-desc">此字段未携带选项,已降级为文本输入。</p>
        </>
      );
    }

    return (
      <div className="elc-choice-list" role={field.input === 'single' ? 'radiogroup' : 'group'} aria-label={fieldLabel(field)}>
        {options.map((option, index) => {
          const checked = field.input === 'single' ? selectedScalar === option.value : selectedMulti.includes(option.value);
          const inputId = `${item.key}-${field.id}-${index}`;
          return (
            <label className="elc-choice" key={option.value} htmlFor={inputId}>
              <input
                id={inputId}
                ref={index === 0 ? (element) => rememberField(field.id, element) : undefined}
                type={field.input === 'single' ? 'radio' : 'checkbox'}
                name={`${item.key}-${field.id}`}
                checked={checked}
                disabled={controlsDisabled}
                onClick={(event) => {
                  if (field.input === 'single' && selectedScalar === option.value) {
                    event.preventDefault();
                    toggleSingleValue(field, option.value);
                  }
                }}
                onChange={(event) => {
                  if (field.input === 'single') {
                    if (event.target.checked) {
                      setValues((current) => ({ ...current, [field.id]: option.value }));
                      clearFieldError(field.id);
                    }
                  } else {
                    toggleMultiValue(field, option.value, event.target.checked);
                  }
                }}
              />
              <span className="elc-choice-main">
                <span className="elc-choice-label">{option.label || option.value}</span>
                {option.description ? <span className="elc-choice-desc">{option.description}</span> : null}
              </span>
            </label>
          );
        })}
      </div>
    );
  }

  function renderBoolean(field: ApprovalFormField) {
    const current = asString(values[field.id]);
    const choose = (next: 'true' | 'false') => {
      setValues((previous) => {
        const copy = { ...previous };
        if (copy[field.id] === next) {
          delete copy[field.id];
        } else {
          copy[field.id] = next;
        }
        return copy;
      });
      clearFieldError(field.id);
    };
    return (
      <div className="elc-boolean-row" role="group" aria-label={fieldLabel(field)}>
        {(['true', 'false'] as const).map((option, index) => (
          <button
            key={option}
            ref={index === 0 ? (element) => rememberField(field.id, element) : undefined}
            type="button"
            className="elc-boolean-option"
            aria-pressed={current === option}
            disabled={controlsDisabled}
            onClick={() => choose(option)}
          >
            {option === 'true' ? '是' : '否'}
          </button>
        ))}
      </div>
    );
  }

  const queueExtra = Math.max(0, Math.floor(queueCount ?? 0) - 1);
  const showQueueBadge = pending && queueExtra >= 1;
  const cardClass = [
    'ap-card',
    `ap-${item.state}`,
    pending && entering ? 'ap-enter' : '',
    pending && fresh ? 'ap-fresh' : '',
    collapsing ? 'ap-collapsing' : '',
    flashing ? 'ap-flash' : '',
  ]
    .filter(Boolean)
    .join(' ');

  if (!form) {
    return (
      <div className="ap-card ap-stale">
        <span className="ap-wline">此审批不包含 elicitation 表单</span>
      </div>
    );
  }

  if (item.state === 'answered') {
    const verdict = decisionChip(item);
    const answerEntries = item.decision?.type === 'form'
      ? Object.entries(item.decision.values ?? {}).filter(([, value]) => !isEmptyValue(value))
      : [];
    return (
      <div ref={cardRef} className={cardClass}>
        <div className="ap-done">
          <span className="ap-done-title">{item.title}</span>
          <span className={`ap-chip ap-chip-${verdict.kind}`}>{verdict.text}</span>
        </div>
        {answerEntries.length > 0 ? (
          <div className="elc-answered-values">
            {answerEntries.map(([fieldId, value]) => {
              const field = form.fields.find((candidate) => candidate.id === fieldId);
              return <div key={fieldId}>{field ? fieldLabel(field) : fieldId}: {formatAnswer(value)}</div>;
            })}
          </div>
        ) : null}
      </div>
    );
  }

  if (item.state === 'stale') {
    return (
      <div ref={cardRef} className={cardClass}>
        <span className="ap-wline">代理已撤回该请求</span>
      </div>
    );
  }

  return (
    <div ref={cardRef} className={cardClass}>
      <div className="ap-top">
        <span className="ap-title">{item.title}</span>
        {showQueueBadge ? <span className="ap-count">还有 {queueExtra} 个待决</span> : null}
      </div>
      {form.message && form.message !== item.title ? <p className="elc-message">{form.message}</p> : null}
      {item.description && item.description !== form.message ? <p className="elc-detail">{item.description}</p> : null}

      <form
        className="elc-form"
        onSubmit={(event) => {
          event.preventDefault();
          handleSubmit();
        }}
      >
        {form.fields.map((field) => {
          const error = fieldErrors[field.id];
          const inputId = `${item.key}-${field.id}`;
          return (
            <div className="elc-field" key={field.id}>
              {field.input === 'single' || field.input === 'multi' || field.input === 'boolean' ? (
                <div className="elc-field-head">
                  <span>{fieldLabel(field)}</span>
                  {field.required ? <span className="elc-required" aria-label="必填">*</span> : null}
                </div>
              ) : (
                <label className="elc-field-head" htmlFor={inputId}>
                  <span>{fieldLabel(field)}</span>
                  {field.required ? <span className="elc-required" aria-label="必填">*</span> : null}
                </label>
              )}
              {field.description ? <p className="elc-field-desc" id={`${inputId}-desc`}>{field.description}</p> : null}
              {field.input === 'single' || field.input === 'multi'
                ? renderChoices(field)
                : field.input === 'boolean'
                  ? renderBoolean(field)
                  : renderInput(field)}
              {error ? <p className="elc-error" id={`${inputId}-error`} role="alert">{error}</p> : null}
            </div>
          );
        })}

        {formError ? <div className="elc-error" role="alert">{formError}</div> : null}

        <div className="elc-actions">
          <button
            type="submit"
            className={submitting === 'form' ? 'ap-btn ap-btn-allow ap-dim' : 'ap-btn ap-btn-allow'}
            disabled={controlsDisabled}
          >
            {submitting === 'form' ? '正在提交…' : '提交回答'}
          </button>
          <div className="elc-secondary-actions">
            <button
              type="button"
              className="ap-btn ap-btn-deny elc-decline"
              disabled={controlsDisabled}
              onClick={() => emitDecision('decline', { type: 'decline' })}
            >
              {submitting === 'decline' ? '正在拒绝…' : '拒绝提供'}
            </button>
            <button
              type="button"
              className="ap-btn elc-cancel"
              disabled={controlsDisabled}
              onClick={() => emitDecision('cancel', { type: 'cancel' })}
            >
              {submitting === 'cancel' ? '正在取消…' : '取消'}
            </button>
          </div>
        </div>
      </form>
      {disabled ? <div className="ap-busybar" aria-hidden="true" /> : null}
    </div>
  );
}

export default ElicitationCard;
