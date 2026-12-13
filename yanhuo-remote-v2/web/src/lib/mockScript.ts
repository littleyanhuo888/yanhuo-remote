/**
 * Mock 剧本 — M1-a 后端未就绪时的开发事件源(镜像 demo 演示控制台的剧本节奏)。
 * 每一步产出 journal 线格式条目;payload 即 NormalizedEvent 的 JSON 形状,
 * 字段语义与 internal/drivers/acp/events.go 一致。
 */

export interface ScriptedStep {
  delayMs: number;
  eventType: string;
  payload: Record<string, unknown>;
}

const APPROVAL_OPTIONS = [
  { optionId: 'allow_once', name: '本次允许', kind: 'allow_once' },
  { optionId: 'allow_always', name: '总是允许', kind: 'allow_always' },
  { optionId: 'reject_once', name: '本次拒绝', kind: 'reject_once' },
];

/** 打开会话:恢复事件 + 中性问候 + 会话态(usage/mode/config/commands)。
 * P1-1:不再发送 session_info_update —— 剧本硬编码标题会顶掉所有会话的真实标题;
 * 开场问候改为中性文案,新建会话与恢复会话都适用。 */
export function openingScript(): ScriptedStep[] {
  return [
    { delayMs: 250, eventType: 'session_resumed', payload: { kind: 'session_resumed' } },
    {
      delayMs: 350,
      eventType: 'agent_message',
      payload: { kind: 'agent_message', messageId: 'm-open', text: '已就绪。发送消息开始对话。' },
    },
    { delayMs: 300, eventType: 'current_mode_update', payload: { kind: 'current_mode_update', modeId: 'default' } },
    {
      delayMs: 300,
      eventType: 'config_option_update',
      payload: {
        kind: 'config_option_update',
        raw: {
          optionId: 'model',
          label: '模型',
          values: [
            { id: 'glm-4.7', label: 'GLM-4.7' },
            { id: 'claude-sonnet', label: 'Claude Sonnet' },
          ],
          current: 'glm-4.7',
        },
      },
    },
    {
      delayMs: 300,
      eventType: 'available_commands_update',
      payload: { kind: 'available_commands_update', raw: { commands: ['/compact', '/clear', '/review'] } },
    },
    { delayMs: 400, eventType: 'usage_update', payload: { kind: 'usage_update', usage: { used: 12_400, size: 200_000, cost: 0.0121 } } },
  ];
}

/** 普通问答:思考 → 工具 → 计划 → 流式回答 → usage → 完成。 */
export function promptScript(text: string): ScriptedStep[] {
  const messageId = `m-${Date.now()}`;
  const toolCallId = `tool-${Date.now()}`;
  return [
    { delayMs: 150, eventType: 'user_prompt', payload: { kind: 'user_prompt', text } },
    { delayMs: 280, eventType: 'agent_thought_chunk', payload: { kind: 'agent_thought_chunk', messageId: 'th-1', text: '用户想要了解 ' } },
    { delayMs: 240, eventType: 'agent_thought_chunk', payload: { kind: 'agent_thought_chunk', messageId: 'th-1', text: `${text.slice(0, 24)}…先检索再回答。` } },
    { delayMs: 320, eventType: 'agent_thought', payload: { kind: 'agent_thought', messageId: 'th-1', text: `用户想要了解 ${text.slice(0, 24)}…先检索再回答。` } },
    {
      delayMs: 340,
      eventType: 'tool_call',
      payload: {
        kind: 'tool_call',
        toolCall: { toolCallId, title: 'Grep: 检索相关定义', name: 'Grep', kind: 'read', status: 'in_progress', rawInput: { pattern: 'router', path: 'src/' } },
      },
    },
    {
      delayMs: 300,
      eventType: 'tool_call_content_chunk',
      payload: { kind: 'tool_call_content_chunk', toolCall: { toolCallId }, raw: { content: { type: 'text', text: 'src/App.tsx:42: const [view, setView] = useState\n' } } },
    },
    {
      delayMs: 300,
      eventType: 'tool_call_content_chunk',
      payload: { kind: 'tool_call_content_chunk', toolCall: { toolCallId }, raw: { content: { type: 'text', text: 'src/lib/api.ts:93: export async function callHostRpc\n' } } },
    },
    {
      delayMs: 320,
      eventType: 'tool_call_update',
      payload: { kind: 'tool_call_update', toolCall: { toolCallId, status: 'completed', rawOutput: '2 个匹配项' } },
    },
    {
      delayMs: 300,
      eventType: 'plan',
      payload: {
        kind: 'plan',
        raw: {
          plan: {
            id: 'plan-1',
            entries: [
              { id: 's1', content: '定位相关代码', status: 'completed' },
              { id: 's2', content: '整理回答', status: 'in_progress' },
              { id: 's3', content: '给出结论', status: 'pending' },
            ],
          },
        },
      },
    },
    { delayMs: 360, eventType: 'agent_message_chunk', payload: { kind: 'agent_message_chunk', messageId, text: '关于 ' } },
    { delayMs: 260, eventType: 'agent_message_chunk', payload: { kind: 'agent_message_chunk', messageId, text: `${text.slice(0, 16)}:` } },
    { delayMs: 300, eventType: 'agent_message_chunk', payload: { kind: 'agent_message_chunk', messageId, text: ' 我在代码里找到了两处相关定义,分别在 App.tsx 和 api.ts。' } },
    {
      delayMs: 320,
      eventType: 'agent_message',
      payload: {
        kind: 'agent_message',
        messageId,
        text: `关于 ${text.slice(0, 16)}: 我在代码里找到了两处相关定义,分别在 App.tsx 和 api.ts。`,
      },
    },
    {
      delayMs: 340,
      eventType: 'plan_update',
      payload: {
        kind: 'plan_update',
        raw: {
          plan: {
            id: 'plan-1',
            entries: [
              { id: 's2', content: '整理回答', status: 'completed' },
              { id: 's3', content: '给出结论', status: 'completed' },
            ],
          },
        },
      },
    },
    { delayMs: 380, eventType: 'usage_update', payload: { kind: 'usage_update', usage: { used: 18_930, size: 200_000, cost: 0.0244 } } },
    { delayMs: 260, eventType: 'turn_completed', payload: { kind: 'turn_completed', raw: { stopReason: 'end_turn' } } },
  ];
}

/** 审批分支:用户 prompt → 工具 pending → permission_request(等待响应)。
 * P2-3:toolCallId 必须由调用方(MockEventSource)生成并持有 —— 审批通过后的
 * approvalContinueScript 要用同一个 id 更新同一行工具卡;各写各的随机 id
 * 会让原工具行永远 pending 转圈、并凭空多出一行「工具调用」。 */
export function approvalScript(text: string, toolCallId: string): ScriptedStep[] {
  return [
    { delayMs: 150, eventType: 'user_prompt', payload: { kind: 'user_prompt', text } },
    { delayMs: 280, eventType: 'agent_thought_chunk', payload: { kind: 'agent_thought_chunk', messageId: 'th-2', text: '这个操作有风险,需要用户确认。' } },
    { delayMs: 260, eventType: 'agent_thought', payload: { kind: 'agent_thought', messageId: 'th-2', text: '这个操作有风险,需要用户确认。' } },
    {
      delayMs: 320,
      eventType: 'tool_call',
      payload: {
        kind: 'tool_call',
        toolCall: { toolCallId, title: 'Bash: rm -rf /tmp/build', name: 'Bash', kind: 'execute', status: 'pending', rawInput: { command: 'rm -rf /tmp/build' } },
      },
    },
    {
      delayMs: 420,
      eventType: 'permission_request',
      payload: {
        kind: 'permission_request',
        permission: {
          requestId: 'req-1',
          title: 'Bash: rm -rf /tmp/build',
          description: '代理请求执行删除命令,该操作不可撤销。',
          options: APPROVAL_OPTIONS,
        },
      },
    },
  ];
}

/** 审批通过后:工具完成 → 流式回答 → usage → turn 完成。
 * P2-3:toolCallId 沿用 approvalScript 的同一 id(由 MockEventSource 持有)。 */
export function approvalContinueScript(requestId: string, optionId: string, toolCallId: string): ScriptedStep[] {
  const messageId = `m-ap-${Date.now()}`;
  const allowed = optionId.startsWith('allow');
  return [
    { delayMs: 220, eventType: 'permission_resolved', payload: { kind: 'permission_resolved', raw: { requestId, optionId } } },
    ...(allowed
      ? ([
          {
            delayMs: 300,
            eventType: 'tool_call_update',
            payload: { kind: 'tool_call_update', toolCall: { toolCallId, status: 'in_progress' } },
          },
          {
            delayMs: 320,
            eventType: 'tool_call_content_chunk',
            payload: { kind: 'tool_call_content_chunk', toolCall: { toolCallId }, raw: { content: { type: 'text', text: 'removed 42 files\n' } } },
          },
          {
            delayMs: 300,
            eventType: 'tool_call_update',
            payload: { kind: 'tool_call_update', toolCall: { toolCallId, status: 'completed', rawOutput: '退出码 0' } },
          },
        ] as ScriptedStep[])
      : ([
          {
            delayMs: 300,
            eventType: 'tool_call_update',
            payload: { kind: 'tool_call_update', toolCall: { toolCallId, status: 'declined' } },
          },
        ] as ScriptedStep[])),
    {
      delayMs: 320,
      eventType: 'agent_message_chunk',
      payload: { kind: 'agent_message_chunk', messageId, text: allowed ? '已清理完成,' : '好的,已取消该操作,' },
    },
    {
      delayMs: 300,
      eventType: 'agent_message',
      payload: { kind: 'agent_message', messageId, text: allowed ? '已清理完成,/tmp/build 下 42 个文件已删除。' : '好的,已取消该操作。需要我做别的吗?' },
    },
    { delayMs: 360, eventType: 'usage_update', payload: { kind: 'usage_update', usage: { used: 21_500, size: 200_000, cost: 0.0312 } } },
    { delayMs: 260, eventType: 'turn_completed', payload: { kind: 'turn_completed', raw: { stopReason: 'end_turn' } } },
  ];
}

/** 失败分支:工具失败 → turn_failed → 中断横幅。 */
export function failureScript(text: string): ScriptedStep[] {
  const toolCallId = `tool-${Date.now()}`;
  return [
    { delayMs: 150, eventType: 'user_prompt', payload: { kind: 'user_prompt', text } },
    {
      delayMs: 300,
      eventType: 'tool_call',
      payload: {
        kind: 'tool_call',
        toolCall: { toolCallId, title: 'Read: 读取配置', name: 'Read', kind: 'read', status: 'in_progress', rawInput: { path: 'missing.json' } },
      },
    },
    {
      delayMs: 420,
      eventType: 'tool_call_update',
      payload: { kind: 'tool_call_update', toolCall: { toolCallId, status: 'failed', rawOutput: 'no such file or directory' } },
    },
    { delayMs: 300, eventType: 'turn_failed', payload: { kind: 'turn_failed', raw: { stopReason: 'error' } } },
  ];
}

/** 模式切换(设置 sheet / 快捷条)。 */
export function modeScript(modeId: string): ScriptedStep[] {
  return [{ delayMs: 140, eventType: 'current_mode_update', payload: { kind: 'current_mode_update', modeId } }];
}

/** 配置项切换(只带 current,聚合层合并进既有 option)。 */
export function configScript(optionId: string, valueId: string): ScriptedStep[] {
  return [
    {
      delayMs: 140,
      eventType: 'config_option_update',
      payload: { kind: 'config_option_update', raw: { optionId, current: valueId } },
    },
  ];
}

/** 停止当前 turn(长按发送键):pending 审批一并撤回。 */
export function cancelTurnScript(pendingRequestId: string | null): ScriptedStep[] {
  const steps: ScriptedStep[] = [];
  if (pendingRequestId) {
    steps.push({
      delayMs: 120,
      eventType: 'server_request_cancelled',
      payload: { kind: 'server_request_cancelled', cancelledRequestId: pendingRequestId },
    });
  }
  steps.push({ delayMs: 160, eventType: 'turn_cancelled', payload: { kind: 'turn_cancelled', raw: { stopReason: 'cancelled' } } });
  return steps;
}
