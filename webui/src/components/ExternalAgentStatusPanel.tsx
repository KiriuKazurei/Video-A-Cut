import { Alert, Badge, Button, Divider, Flex, List, Space, Tag, Typography } from 'antd';
import { useExternalAgentStatus } from '../useExternalAgentStatus';
import { EXTERNAL_AGENT_LABELS, externalAgentSummary, internalWorkerSummary, partitionObservedAgents, type ExternalAgentPresence } from '../externalAgentStatus';

function ObservedPresenceItem({ agent }: { agent: ExternalAgentPresence }) {
  return <List.Item>
    <Flex vertical gap={4}>
      <Space wrap><Typography.Text strong>{agent.name}</Typography.Text><Tag>{EXTERNAL_AGENT_LABELS[agent.state] ?? '状态待确认'}</Tag><Typography.Text type="secondary">{agent.version}</Typography.Text></Space>
      <Typography.Text type="secondary">最近活动 {new Date(agent.last_seen_at).toLocaleString()}{agent.last_tool ? ` · 最近工具 ${agent.last_tool}` : ''}{agent.active_calls ? ` · ${agent.active_calls} 个调用处理中` : ''}</Typography.Text>
    </Flex>
  </List.Item>;
}

export function ExternalAgentStatusPanel({ active = true }: { active?: boolean }) {
  const status = useExternalAgentStatus(active);
  const summary = externalAgentSummary(status.data, status.isError);
  const workerSummary = internalWorkerSummary(status.data, status.isError);
  const { external, workers } = partitionObservedAgents(status.data?.agents);
  return <section aria-label="外部 Agent 状态" className="external-agent-status">
    <Flex vertical gap={8}>
      <Space wrap><Typography.Text strong>外部 Agent</Typography.Text><Badge status={summary.tone} text={summary.label} /><Button size="small" loading={status.isFetching} onClick={() => void status.refetch()}>刷新 Agent 状态</Button></Space>
      {status.isError ? <Alert role="alert" showIcon type="warning" message="无法读取最新 Agent 状态，暂不能确认连接；请检查后台后重试。" /> : status.data && <>
        <List size="small" dataSource={external} locale={{ emptyText: '请在客户端连接 VAC MCP，再读取当前工程。' }} renderItem={agent => <ObservedPresenceItem agent={agent} />} />
        <Divider style={{ margin: '4px 0' }} />
        <section aria-label="内部 Worker 状态">
          <Flex vertical gap={6}>
            <Space wrap><Typography.Text type="secondary">内部 Worker</Typography.Text><Badge status={workerSummary.tone} text={workerSummary.label} /><Tag>VAC 后台组件 · 不计入外部 Agent</Tag></Space>
            {workers.length > 0 && <List size="small" dataSource={workers} renderItem={worker => <ObservedPresenceItem agent={worker} />} />}
          </Flex>
        </section>
      </>}
      <Typography.Text type="secondary">每 3 分钟自动刷新，也可手动刷新。外部 Agent 与 VAC 内部 Worker 分开统计；状态来自 VAC 实际收到的 MCP 请求，外部客户端名称为自报信息；快照中超过 90 秒无活动标为“连接待确认”，静默不代表已退出。</Typography.Text>
    </Flex>
  </section>;
}
