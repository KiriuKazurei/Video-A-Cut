import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, deliveryFileURL, deliveryZipURL, ApiError } from '../api';
import { invalidateDeliveryFiles } from '../queryRefresh';
import type { Asset, DeliveryFile } from '../types';
import { Alert, App, Button, Card, Empty, Flex, Form, Input, List, Popconfirm, Skeleton, Space, Tag, Typography } from 'antd';
import { AudioOutlined, DownloadOutlined, FileImageOutlined, FileOutlined, VideoCameraOutlined } from '@ant-design/icons';
import { ValueSelect } from './ui';

function errorText(value: unknown): string {
  if (value instanceof ApiError) return `${value.message}（${value.code}）`;
  return value instanceof Error ? value.message : '发生未知错误';
}

const sizeText = (bytes: number) => bytes >= 1048576 ? `${(bytes / 1048576).toFixed(1)} MiB` : `${(bytes / 1024).toFixed(1)} KiB`;

/** 资产交付文件查询：导出页与导入页监视器共用同一缓存键，不重复请求（API-44）。 */
export function useDeliveryFiles(asset: Asset | undefined) {
  return useQuery({
    queryKey: ['deliveryFiles', asset?.asset_id],
    queryFn: () => api.listDeliveryFiles(asset!.asset_id),
    enabled: Boolean(asset?.asset_id)
  });
}

/** 把一个可播放交付文件转换为监视器输入；地址只用文件键（API-45）。 */
export function filePreview(assetID: string, file: DeliveryFile) {
  const kind = file.mime.startsWith('video/') ? 'video' : file.mime.startsWith('audio/') ? 'audio' : file.mime.startsWith('image/') ? 'image' : null;
  return kind ? { kind, src: deliveryFileURL(assetID, file.key), title: file.name, meta: `${file.mime} · ${sizeText(file.size)}` } as const : null;
}

/** 导入页：从 delivery_root 内相对目录导入 CLI 交付包（API-42），不是文件上传。 */
export function DeliveryImport({ onImported }: { onImported: (assetId: string) => void }) {
  const queryClient = useQueryClient();
  const { message } = App.useApp();
  const [assetID, setAssetID] = useState('');
  const [packageDir, setPackageDir] = useState('');
  const imported = useMutation({
    mutationFn: () => api.importDelivery(assetID.trim(), packageDir.trim()),
    onSuccess(created) {
      setAssetID('');
      setPackageDir('');
      void queryClient.invalidateQueries({ queryKey: ['assets'] });
      void queryClient.invalidateQueries({ queryKey: ['audit'] });
      void invalidateDeliveryFiles(queryClient, created.asset_id);
      void message.success(`已导入交付包：${created.asset_id}`);
      onImported(created.asset_id);
    }
  });
  return (
    <Card size="small" className="delivery-import" aria-labelledby="delivery-import-title" title={<span id="delivery-import-title">导入交付包</span>}>
      <Typography.Paragraph type="secondary" style={{ lineHeight: 1.65 }}>如果你已有导出好的成片包，可在此登记为新素材。填写相对目录即可，系统会自动校验。</Typography.Paragraph>
      <Form layout="vertical" className="delivery-import-form" onFinish={() => { if (assetID.trim() && packageDir.trim()) imported.mutate(); }}>
        <Form.Item label="新资产 ID" htmlFor="delivery-asset-id">
          <Input id="delivery-asset-id" required value={assetID} onChange={(event) => setAssetID(event.target.value)} placeholder="例如：clip_001" />
        </Form.Item>
        <Form.Item label="交付包相对目录" htmlFor="delivery-package-dir">
          <Input id="delivery-package-dir" required value={packageDir} onChange={(event) => setPackageDir(event.target.value)} placeholder="例如：delivery-final" />
        </Form.Item>
        <Button type="primary" htmlType="submit" loading={imported.isPending}>{imported.isPending ? '正在校验并导入…' : '导入交付包'}</Button>
      </Form>
      {imported.isError && <Alert style={{ marginTop: 12 }} type="error" showIcon role="alert" message={`导入失败：${errorText(imported.error)}`} />}
    </Card>
  );
}

/** 导出页：资产产物列表、节目监视器预览、单文件下载、资产 ZIP 与重开（API-43~46）。 */
export function DeliveryPanel({ asset, files, selectedFile, onSelectFile }: {
  asset: Asset | undefined;
  files: ReturnType<typeof useDeliveryFiles>;
  selectedFile: DeliveryFile | undefined;
  onSelectFile: (key: string) => void;
}) {
  const queryClient = useQueryClient();
  const { message } = App.useApp();

  const reopened = useMutation({
    mutationFn: (id: string) => api.reopenAsset(id),
    onSuccess(updated) {
      queryClient.setQueryData<Asset[]>(['assets'], (previous) =>
        previous?.map((item) => item.asset_id === updated.asset_id ? updated : item));
      void invalidateDeliveryFiles(queryClient, updated.asset_id);
      void queryClient.invalidateQueries({ queryKey: ['audit'] });
      void message.success('资产已重开为新一轮素材（已入库）');
    }
  });

  const playable = (files.data ?? []).filter((file) => file.playable);

  const icon = (mime: string) => mime.startsWith('video/') ? <VideoCameraOutlined /> : mime.startsWith('audio/') ? <AudioOutlined /> : mime.startsWith('image/') ? <FileImageOutlined /> : <FileOutlined />;
  return (
    <Card size="small" className="delivery-panel" aria-labelledby="delivery-title" title={<span id="delivery-title">交付文件</span>}
      extra={files.data && <Tag>{files.data.length} 个文件</Tag>}>
      {!asset && <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="选择资产后可查看已登记的媒体和交付文件。" />}
      {asset && <Flex vertical gap={12} className="delivery-files">
        {files.isPending && !files.data && <Skeleton active paragraph={{ rows: 3 }} />}
        {files.isError && <Alert type="error" showIcon role="alert" message={`产物读取失败：${errorText(files.error)}`}
          action={<Button size="small" onClick={() => void files.refetch()}>重试</Button>} />}
        {files.isSuccess && files.data.length === 0 && <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="此资产尚无已登记产物。完成内容流程或在「导入」页导入交付包后会出现在这里。" />}
        {files.data && files.data.length > 0 && <>
          <Alert type="success" showIcon className="delivery-readiness"
            message={playable.length ? '成片文件已就绪' : '已有登记文件'}
            description={playable.length
              ? '可在上方预览可播放文件，或下载 ZIP 整包。成片效果可直接在编辑页面查看。'
              : '可下载单文件或 ZIP。可播放预览生成后会出现在列表中。'} />
          <Space wrap className="delivery-actions">
            <Button type="primary" icon={<DownloadOutlined />} href={deliveryZipURL(asset.asset_id)}>下载资产交付 ZIP</Button>
            {asset.status === 'exported' && <Popconfirm title="确认重开为新一轮素材？" description="资产状态将改回「已入库」，治理设置保持不变。" okText="确认重开" cancelText="取消" onConfirm={() => reopened.mutate(asset.asset_id)}>
              <Button disabled={reopened.isPending} loading={reopened.isPending} aria-describedby="reopen-hint">
                {reopened.isPending ? '正在重开…' : '重开为新一轮素材'}
              </Button>
            </Popconfirm>}
          </Space>
          {asset.status === 'exported' && <Typography.Text type="secondary" id="reopen-hint">
            重开会以当前导出包作为新的源素材，把资产状态改回“已入库”，治理设置保持不变；资产上有进行中的任务时服务端会拒绝。</Typography.Text>}
          {reopened.isError && <Alert type="error" showIcon role="alert" message={`重开失败：${errorText(reopened.error)}`} />}
          {playable.length > 0 && <Form.Item label="节目监视器中的文件" layout="vertical" style={{ marginBottom: 0 }}>
            <ValueSelect<string> id="delivery-preview-file" className="select-delivery-preview" value={selectedFile?.key} onChange={onSelectFile}
              options={playable.map((file) => ({ value: file.key, label: file.name }))} />
          </Form.Item>}
          <List size="small" bordered className="delivery-file-list" dataSource={files.data} renderItem={(file) => <List.Item key={file.key}
            className={selectedFile?.key === file.key ? 'is-selected' : undefined}
            actions={[
              ...(file.playable ? [<Button key="preview" size="small" type={selectedFile?.key === file.key ? 'primary' : 'default'} onClick={() => onSelectFile(file.key)}>预览</Button>] : []),
              <Typography.Link key="download" href={deliveryFileURL(asset.asset_id, file.key, true)} download>下载</Typography.Link>]}>
            <List.Item.Meta avatar={icon(file.mime)} title={file.name}
              description={<span>{file.mime} · {sizeText(file.size)}{file.playable ? ' · 可预览' : ''}</span>} />
          </List.Item>} />
          <Typography.Text type="secondary">ZIP 保留原目录结构。若解压到新位置后 Premiere 提示媒体离线，请用“链接媒体”定位解压目录中的文件；包内附有操作说明。</Typography.Text>
        </>}
      </Flex>}
    </Card>
  );
}
