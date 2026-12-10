import { useState } from 'react';
import { Alert, Button, Card, Collapse, Flex, Input, Modal, Space, Typography } from 'antd';
import { desktopCommand, isDesktop } from '../desktop';
import type { RouteState } from '../navigation';
import { ExternalAgentStatusPanel } from './ExternalAgentStatusPanel';

export function ScriptAgentHandoff({ task, prepareTask, navigate, active = true, hint }: { task: string; prepareTask?:()=>Promise<string>; navigate?: (route: Partial<RouteState>) => void; active?: boolean; hint?: string }) {
  const [open, setOpen] = useState(false), [feedback, setFeedback] = useState<{ type: 'success' | 'error'; text: string } | null>(null), [busy, setBusy] = useState(false), [latestTask, setLatestTask] = useState<string | null>(null);
  const copy = async () => {
    setBusy(true); setFeedback(null);
    try {
      const text=prepareTask ? await prepareTask() : task;
      setLatestTask(text);
      if (isDesktop()) await desktopCommand('clipboard_write_text', { text });
      else await navigator.clipboard.writeText(text);
      setFeedback({ type: 'success', text: '已复制任务，请粘贴给已连接 VAC MCP 的 Agent。' });
    } catch (error) { setFeedback({ type: 'error', text: `保存或复制失败：${error instanceof Error?error.message:'请重试'}` }); }
    finally { setBusy(false); }
  };
  return <Card size="small" title="交给外部 Agent">
    <Flex vertical gap={8}>
      <Typography.Text type="secondary">{hint ?? '复制前先保存脚本。将任务粘贴给已连接 VAC MCP 的 Agent，由它按创作要求和素材选择剪辑、绘制或混合路线。'}</Typography.Text>
      <Space wrap>
        {navigate && <Button onClick={() => navigate({ workspace: 'settings', settingsCategory: 'skills' })}>配置外部 Agent</Button>}
        <Button type="primary" disabled={!task.trim()} loading={busy} onClick={() => void copy()}>复制 Agent 任务</Button>
        <Button onClick={() => setOpen(true)}>查看任务文本</Button>
      </Space>
      <Collapse size="small" items={[{key:'connection',label:'Agent 连接状态',children:<ExternalAgentStatusPanel active={active}/>}]} />
      {feedback && <Alert role="status" showIcon type={feedback.type} message={feedback.text} closable onClose={() => setFeedback(null)} />}
    </Flex>
    <Modal title="外部 Agent 任务" open={open} onCancel={() => setOpen(false)} footer={<Button type="primary" loading={busy} onClick={() => void copy()}>复制 Agent 任务</Button>}>
      <Flex vertical gap={8}>
        {feedback && <Alert role="status" showIcon type={feedback.type} message={feedback.text} closable onClose={() => setFeedback(null)} />}
        <Input.TextArea aria-label="Agent 任务文本" readOnly value={latestTask ?? task} rows={12} />
      </Flex>
    </Modal>
  </Card>;
}
