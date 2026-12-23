import { useEffect, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Alert, Button, Card, Checkbox, Flex, Form, Grid, Input, InputNumber, List, Popconfirm, Segmented, Slider, Space, Tag, Tooltip, Typography } from 'antd';
import { PlayCircleOutlined, ReloadOutlined, SaveOutlined } from '@ant-design/icons';
import { api } from '../api';
import { ENGINE_LABELS, DEFAULT_TTS_SETTINGS, TTS_MOODS, currentTtsPreview, ttsDraftError, ttsDraftKey, ttsInstruction, type TtsSettings, type TtsTemplate } from '../ttsContracts';
import { ValueSelect, errorText } from '../components/ui';
import { TtsPlayer } from '../components/TtsPlayer';
import type { RouteState } from '../navigation';
import { scriptTimelineStarts, type ScriptVoiceSave } from '../scriptWorkbench';
import { skillApi } from '../skillApi';
import { skillQueryKeys } from '../skillContracts';
import { useSkillWorkspace } from '../skillWorkspace';
import { isVersionConflict, protectedQueryRetry, runDetailKey, versionConflictMessage } from '../skillView';
import { ProtectedError } from '../components/HumanSessionControl';

const SAMPLE_TEXT = '欢迎来到声音调控台。调整音色、语速和语气，找到适合你的表达方式。';
const stateLabels = { queued: '等待生成', running: '正在合成', succeeded: '试听已生成', failed: '生成失败', cancelled: '已取消' };

function Fader({ label, value, min, max, step, reset, suffix, disabled, onChange, vertical }: {
  label: string; value: number; min: number; max: number; step: number; reset: number; suffix: string;
  disabled?: boolean; onChange: (value: number) => void; vertical: boolean;
}) {
  return <div className="tts-fader">
    <Typography.Text>{label}</Typography.Text>
    <div className={vertical ? 'tts-fader-track vertical' : 'tts-fader-track'}>
      <Slider aria-label={label} ariaLabelForHandle={label} vertical={vertical} min={min} max={max} step={step} value={value} disabled={disabled} onChange={onChange} />
    </div>
    <InputNumber aria-label={`${label}数值`} min={min} max={max} step={step} value={value} disabled={disabled} onChange={v => onChange(v ?? reset)} />
    <Typography.Text type="secondary">{suffix}</Typography.Text>
    <Button size="small" type="text" disabled={disabled} onClick={() => onChange(reset)} aria-label={`重置${label}`}>重置</Button>
  </div>;
}

export function TtsWorkspace({ active, route, navigate, onReturnToScript }: { active: boolean; route?: RouteState; navigate?: (route: Partial<RouteState>) => void; onReturnToScript?: (assetId: string, scriptId: string) => void }) {
  const client = useQueryClient(), screens = Grid.useBreakpoint();
  const [settings, setSettings] = useState<TtsSettings>({ ...DEFAULT_TTS_SETTINGS });
  const [text, setText] = useState(SAMPLE_TEXT), [name, setName] = useState('我的声音模板');
  const [loaded, setLoaded] = useState<TtsTemplate>(), [dirty, setDirty] = useState(false);
  const [mood, setMood] = useState(0), [custom, setCustom] = useState('');
  const [jobID, setJobID] = useState(''), [historyRevision, setHistoryRevision] = useState(1);
  const [capabilityEnv, setCapabilityEnv] = useState('VAC_TTS_TOKEN');
  const [notice, setNotice] = useState(''), [error, setError] = useState('');
  const skillWorkspace = useSkillWorkspace();
  const skillRunId = skillWorkspace.runId;
  const skillProjectId = skillWorkspace.projectId;
  const skillRun = useQuery({
    queryKey: skillProjectId && skillRunId ? skillQueryKeys.run(skillProjectId, skillRunId) : ['vu-run', 'tts-idle'],
    queryFn: ({ signal }) => skillApi.run(skillRunId, signal),
    enabled: active && Boolean(skillProjectId && skillRunId),
    retry: protectedQueryRetry
  });
  const scriptId = route?.scriptId;
  const segmentIndex = route?.scriptSegment ?? 0;
  const script = useQuery({ queryKey: ['script-workbench', scriptId], queryFn: () => api.scriptWorkbench(scriptId!), enabled: active && Boolean(scriptId), retry: false });
  const target = script.data?.segments[segmentIndex];
  const voiceKey = scriptId ? `${scriptId}:${segmentIndex}` : '';
  const [loadedVoiceKey, setLoadedVoiceKey] = useState('');
  const [voiceVersion, setVoiceVersion] = useState(-1);
  const [voiceOffset, setVoiceOffset] = useState(0);
  const [voiceEnabled, setVoiceEnabled] = useState(true);
  const [voiceConsent, setVoiceConsent] = useState(false);
  const [loadedVoiceForm, setLoadedVoiceForm] = useState('');
  const [skillSegment, setSkillSegment] = useState(0);
  const [skillOffset, setSkillOffset] = useState(0);
  const [skillEnabled, setSkillEnabled] = useState(true);
  const [skillConsent, setSkillConsent] = useState(false);
  const [skillLoadedVersion, setSkillLoadedVersion] = useState(-1);
  const [skillLoadedKey, setSkillLoadedKey] = useState('');
  const skillVoiceKey = JSON.stringify([skillProjectId, skillRunId, skillSegment]);
  const currentSkillVoice = skillLoadedKey === skillVoiceKey && skillLoadedVersion === skillRun.data?.version;
  const voiceFormKey = JSON.stringify([ttsDraftKey(text, settings), voiceOffset, voiceEnabled, voiceConsent]);
  const voiceDirty = Boolean(scriptId && loadedVoiceKey && voiceFormKey !== loadedVoiceForm);
  const staleVoice = Boolean(script.data && (voiceVersion !== script.data.version || loadedVoiceKey !== voiceKey));
  const audio = useRef<HTMLAudioElement>(null), autoplayJob = useRef('');
  const templates = useQuery({ queryKey: ['tts-templates'], queryFn: api.ttsTemplates, enabled: active });
  useEffect(() => { const timer = setTimeout(() => setCapabilityEnv(settings.token_env || 'VAC_TTS_TOKEN'), 400); return () => clearTimeout(timer); }, [settings.token_env]);
  const capability = useQuery({ queryKey: ['tts-capabilities', capabilityEnv],
    queryFn: () => api.ttsCapabilities(capabilityEnv), enabled: active });
  const previews = useQuery({ queryKey: ['tts-previews'], queryFn: api.ttsPreviews, enabled: active });
  const preview = useQuery({ queryKey: ['tts-preview', jobID], queryFn: () => api.ttsPreview(jobID), enabled: active && !!jobID,
    refetchInterval: q => q.state.data && ['queued', 'running'].includes(q.state.data.status) ? 1500 : false });
  const result = preview.data;
  const running = !!result && ['queued', 'running'].includes(result.status);
  const current = currentTtsPreview(result, text, settings);
  const audioURL = result?.status === 'succeeded' && !result.expired ? api.ttsAudioURL(result.job_id) : undefined;
  const draftError = ttsDraftError(text, settings), saveError = ttsDraftError(text, settings, false);
  const save = useMutation({ mutationFn: (snapshot: { copy: boolean; source?: TtsTemplate; name: string; settings: TtsSettings; text: string }) => api.saveTtsTemplate({
    template_id: !snapshot.copy && snapshot.source ? snapshot.source.template_id : `voice_${crypto.randomUUID().replaceAll('-', '')}`,
    name: snapshot.name, settings: snapshot.settings, reference_text: snapshot.text
  }, !snapshot.copy && snapshot.source ? snapshot.source.revision : 0), onSuccess: t => {
    const changed = ttsDraftKey(t.reference_text, t.settings) !== ttsDraftKey(text, settings) || t.name !== name;
    setLoaded(t); setHistoryRevision(t.revision); setDirty(changed); setNotice(`已保存 ${t.name} · v${t.revision}${changed ? '；当前草稿还有新修改' : ''}`); setError('');
    void client.invalidateQueries({ queryKey: ['tts-templates'] });
  }, onError: e => setError(errorText(e)) });
  const generate = useMutation({ mutationFn: () => {
    if (scriptId && (!target || staleVoice)) throw new Error('请先载入当前脚本段落，再生成试听');
    return api.startTtsPreview(text, settings);
  }, onSuccess: p => {
    setJobID(p.job_id); client.setQueryData(['tts-preview', p.job_id], p); autoplayJob.current = p.job_id;
    setError(''); setNotice('已提交试听；音色和参数已固定为本次配置。');
    void client.invalidateQueries({ queryKey: ['tts-previews'] });
  }, onError: e => setError(errorText(e)) });
  const action = useMutation({ mutationFn: (fn: () => Promise<unknown>) => fn(), onSuccess: () => {
    setError(''); void client.invalidateQueries({ queryKey: ['tts-templates'] });
    void client.invalidateQueries({ queryKey: ['tts-preview'] }); void client.invalidateQueries({ queryKey: ['tts-previews'] });
  }, onError: e => setError(errorText(e)) });
  const edit = (patch: Partial<TtsSettings>) => { setSettings(s => ({ ...s, ...patch })); setDirty(true); setNotice(''); setVoiceConsent(false); setSkillConsent(false); };
  const load = (t: TtsTemplate) => {
    audio.current?.pause(); autoplayJob.current = ''; setSettings({ ...t.settings }); setLoaded(t); setName(t.name);
    setText(t.reference_text || SAMPLE_TEXT); setMood(0); setCustom(t.settings.instruction); setHistoryRevision(t.revision);
    setDirty(false); setNotice(`已加载 ${t.name} · v${t.revision}`); setError('');
    setVoiceConsent(false);
    setSkillConsent(false);
  };
  const loadVoiceTarget = () => {
    const w = script.data, segment = w?.segments[segmentIndex];
    if (!w || !segment) return;
    audio.current?.pause(); setJobID(''); autoplayJob.current = '';
    const nextSettings: TtsSettings = segment.voice?.settings ?? { engine: 'sapi', voice: capability.data?.sapi_voices[0] ?? '', language: 'zh', speed: 1, volume: 1, pitch_semitones: 0, sapi_rate: 0, instruction: '' };
    const offset = segment.voice?.offset_seconds ?? 0, enabled = segment.tts_enabled ?? w.tts_enabled, consent = segment.voice?.accept_external ?? false;
    setSettings({ ...nextSettings }); setText(segment.narration); setVoiceOffset(offset);
    setVoiceEnabled(enabled); setVoiceConsent(consent);
    setLoadedVoiceForm(JSON.stringify([ttsDraftKey(segment.narration, nextSettings), offset, enabled, consent]));
    setVoiceVersion(w.version); setLoadedVoiceKey(voiceKey); setDirty(false); setMood(0); setCustom(segment.voice?.settings.instruction ?? '');
    setLoaded(undefined); setNotice(`已定位脚本修订 ${w.version} 第 ${segmentIndex + 1} 段`); setError('');
    navigate?.({ scriptVersion: w.version });
  };
  useEffect(() => {
    if (!active || !script.data || !target || loadedVoiceKey === voiceKey || dirty || voiceDirty) return;
    if (route?.scriptVersion !== undefined && route.scriptVersion !== script.data.version) return;
    loadVoiceTarget();
  }, [active, script.data, voiceKey, loadedVoiceKey, dirty, voiceDirty]);
  const skillPlan = skillRun.data?.plan;
  const skillTarget = skillPlan?.segments[skillSegment];
  useEffect(() => {
    setSkillConsent(false);
    setSkillLoadedVersion(-1);
    setSkillLoadedKey('');
  }, [skillVoiceKey, skillWorkspace.epoch]);
  const loadSkillSegment = () => {
    if (!skillRun.data || !skillTarget) return;
    audio.current?.pause();
    const nextSettings: TtsSettings = skillTarget.voice ?? { engine: 'sapi', voice: capability.data?.sapi_voices[0] ?? '', language: 'zh', speed: 1, volume: 1, pitch_semitones: 0, sapi_rate: 0, instruction: '' };
    setSettings({ ...nextSettings });
    setText(skillTarget.narration);
    setSkillOffset(skillTarget.voice_offset ?? 0);
    setSkillEnabled(skillTarget.tts_enabled);
    setSkillConsent(false);
    setSkillLoadedVersion(skillRun.data.version);
    setSkillLoadedKey(skillVoiceKey);
    setDirty(false);
    setNotice(`已载入 Skill 运行 v${skillRun.data.version} 第 ${skillSegment + 1} 段。这不会写入旧脚本。`);
    setError('');
  };
  const skillVoiceSave = useMutation({
    mutationFn: async () => {
      if (!currentSkillVoice) throw new Error('请先重新载入当前运行的目标段落');
      const key = skillLoadedKey;
      const updated = await skillApi.saveVoice(skillRunId, {
        expected_version: skillLoadedVersion,
        segment_index: skillSegment,
        enabled: skillEnabled,
        settings: { ...settings },
        offset_seconds: skillOffset,
        accept_external: skillConsent
      });
      return { updated, key };
    },
    onSuccess: ({ updated, key }) => {
      client.setQueryData<typeof updated>(skillQueryKeys.run(updated.project_id, updated.id), (current) =>
        current && current.version > updated.version ? current : updated);
      if (key === skillVoiceKey) {
        setSkillLoadedVersion(updated.version);
        setSkillConsent(false);
        setNotice(`已回写 Skill 运行 v${updated.version}。Agent 可按新声音继续编辑和出片。`);
        setError('');
      }
      void client.invalidateQueries({ queryKey: runDetailKey(updated.project_id, updated.id, 'workbench') });
    },
    onError: (reason) => setError(isVersionConflict(reason) ? versionConflictMessage() : errorText(reason))
  });
  const voiceSave = useMutation({
    mutationFn: (snapshot: { id: string; key: string; form: string; body: ScriptVoiceSave }) => api.saveScriptVoice(snapshot.id, snapshot.body),
    onSuccess: (w, snapshot) => {
      client.setQueryData(['script-workbench', w.script.script_id], w);
      if (snapshot.key === voiceKey) {
        setLoadedVoiceKey(snapshot.key); setLoadedVoiceForm(snapshot.form); setVoiceVersion(w.version); setDirty(snapshot.form !== voiceFormKey);
        navigate?.({ scriptVersion: w.version });
      }
      setNotice(`已回写脚本修订 ${w.version}，旧预览和交付已失效；后续生成会采用当前修订。`); setError('');
      void Promise.all(['scripts', 'script-revisions', 'script-delivery', 'auto', 'workflow', 'audit', 'deliveryFiles'].map(k => client.invalidateQueries({ queryKey: [k] })));
    }, onError: e => setError(errorText(e))
  });
  useEffect(() => {
    if (settings.engine === 'sapi' && !settings.voice && capability.data?.sapi_voices.length)
      setSettings(s => s.engine === 'sapi' && !s.voice ? { ...s, voice: capability.data!.sapi_voices[0] } : s);
  }, [settings.engine, settings.voice, capability.data]);
  useEffect(() => {
    if (!result || ['queued', 'running'].includes(result.status)) return;
    void client.invalidateQueries({ queryKey: ['tts-previews'] });
    if (autoplayJob.current !== result.job_id) return;
    autoplayJob.current = '';
    if (active && current && result.status === 'succeeded') void audio.current?.play().catch(() => setNotice('试听已生成，请点击播放。'));
  }, [result?.status, result?.job_id, active, current, client]);
  useEffect(() => { if (!active) { audio.current?.pause(); autoplayJob.current = ''; } }, [active]);
  const cap = capability.data;
  const voices = settings.engine === 'stepfun' ? (cap?.stepfun_voices ?? [{ id: 'vibrant-youth', name: '元气男声' }]).map(v => ({ value: v.id, label: v.name }))
    : (cap?.sapi_voices ?? []).map(v => ({ value: v, label: v }));
  if (settings.voice && !voices.some(v => v.value === settings.voice)) voices.unshift({ value: settings.voice, label: `${settings.voice}（当前未列出）` });
  const pending = save.isPending || action.isPending;
  const saveSnapshot = (copy: boolean) => save.mutate({ copy, source: loaded, name, text, settings: { ...settings } });

  return <div className="page-body tts-workspace">
    {skillRunId && <Card size="small" title="Skill 运行配音">
      <Flex vertical gap={8}>
        <Typography.Text type="secondary">这条声音写回当前 Skill 运行的计划段落，不会改旧脚本。回写后 Agent 可继续使用新声音生成。</Typography.Text>
        {skillRun.error ? <ProtectedError error={skillRun.error} onRetry={() => void skillRun.refetch()} /> : null}
        {skillRun.data && <Typography.Text>运行 {skillRun.data.id} · v{skillRun.data.version} · 计划 v{skillPlan?.version ?? '—'}</Typography.Text>}
        {skillRun.data && !skillPlan && <Alert type="warning" showIcon message="这次运行还没有计划，暂时不能回写段落声音。" />}
        {skillPlan && <>
          <ValueSelect<number> aria-label="Skill 声音段落" value={skillSegment} options={skillPlan.segments.map((segment, index) => ({ value: index, label: `第 ${index + 1} 段 · ${segment.narration.slice(0, 30)}` }))} onChange={setSkillSegment} />
          {skillLoadedVersion !== skillRun.data?.version && <Alert type="warning" showIcon message="运行版本已变化。请载入当前段后再回写，避免覆盖新版本。" />}
          <Space wrap>
            <Checkbox checked={skillEnabled} onChange={(event) => setSkillEnabled(event.target.checked)}>启用本段配音</Checkbox>
            <span>段内偏移（秒）</span>
            <InputNumber aria-label="Skill 段内偏移" min={0} step={0.05} value={skillOffset} onChange={(value) => setSkillOffset(value ?? 0)} />
          </Space>
          <Space wrap>
            <Button onClick={loadSkillSegment}>载入当前段</Button>
            <Tooltip title={!currentSkillVoice ? '请先点击「载入当前段」后再回写' : (skillEnabled && draftError) ? draftError : undefined}><span><Button type="primary" loading={skillVoiceSave.isPending} disabled={!currentSkillVoice || (skillEnabled && Boolean(draftError))} onClick={() => skillVoiceSave.mutate()}>回写到 Skill 运行</Button></span></Tooltip>
            <Button onClick={() => navigate?.({ workspace: 'editing', scriptId: '' })}>回到 Skill 运行定稿</Button>
          </Space>
        </>}
      </Flex>
    </Card>}
    {scriptId && <Card size="small" title="脚本段落配音">
      <Flex vertical gap={8}>
        {script.error && <Alert type="error" message={errorText(script.error)} />}
        {script.data && <Typography.Text>{script.data.script.title || scriptId} · 当前修订 {script.data.version} · 第 {segmentIndex + 1} 段 · 时间线 {(scriptTimelineStarts(script.data)[segmentIndex] ?? 0).toFixed(3)} 秒</Typography.Text>}
        {script.data && !target && <Alert type="warning" message="这段已被删除或重排，请返回脚本重新选择段落。" />}
        {target && <>
          <ValueSelect<number> aria-label="TTS 脚本段落" value={segmentIndex} disabled={voiceDirty || voiceSave.isPending} options={script.data!.segments.map((s, i) => ({ value: i, label: `第 ${i + 1} 段 · ${s.narration.slice(0, 30)}` }))} onChange={scriptSegment => navigate?.({ scriptSegment, scriptVersion: script.data!.version })} />
          {staleVoice && <Alert type="warning" message="脚本修订或段落已变化，请核对后载入当前修订；不会自动覆盖你的声音草稿。" />}
          <Space wrap>
            <Checkbox checked={voiceEnabled} onChange={e => { setVoiceEnabled(e.target.checked); setDirty(true); }}>启用本段配音</Checkbox>
            <span>段内配音起点（秒）</span><InputNumber aria-label="段内配音起点" value={voiceOffset} min={0} max={Math.max(0, target.end - target.start)} step={0.05} onChange={v => { setVoiceOffset(v ?? 0); setDirty(true); }} />
            <Typography.Text type="secondary">成片起点 {((scriptTimelineStarts(script.data!)[segmentIndex] ?? 0) + voiceOffset).toFixed(3)} 秒</Typography.Text>
          </Space>
          <Space wrap>
            <Tooltip title={staleVoice ? '脚本修订或段落已变化，请先点击「载入当前段」' : saveError ? saveError : (voiceEnabled && draftError) ? draftError : undefined}><span><Button type="primary" loading={voiceSave.isPending} disabled={staleVoice || Boolean(saveError) || (voiceEnabled && Boolean(draftError))} onClick={() => voiceSave.mutate({ id: scriptId, key: voiceKey, form: voiceFormKey, body: { expected_version: voiceVersion, visible_set_sha: script.data!.script.visible_set_sha, segment_index: segmentIndex, narration: text, settings: { ...settings }, offset_seconds: voiceOffset, enabled: voiceEnabled, accept_external: voiceConsent } })}>回写到脚本新修订</Button></span></Tooltip>
            <Popconfirm title="载入当前段会替换本页尚未回写的设置，继续？" disabled={!dirty && !voiceDirty} onConfirm={loadVoiceTarget}><Button disabled={voiceSave.isPending} onClick={() => { if (!dirty && !voiceDirty) loadVoiceTarget(); }}>载入当前段</Button></Popconfirm>
            {voiceDirty && <Typography.Text type="warning">有尚未回写的段落配音修改</Typography.Text>}
            <Button disabled={voiceSave.isPending} onClick={() => onReturnToScript?.(script.data!.script.asset_id, scriptId)}>回到脚本定稿</Button>
          </Space>
        </>}
      </Flex>
    </Card>}
    <div className="tts-console-grid">
      <Card title="声音模板" size="small" className="tts-template-library">
        <Space direction="vertical" style={{ width: '100%' }}>
          <Button block disabled={pending} onClick={() => { setLoaded(undefined); setName('新声音模板'); setDirty(true); setNotice('当前声音配置将另存为新模板。'); }}>新建模板</Button>
          {templates.error && <Alert type="error" message="模板读取失败" showIcon />}
          <List size="small" loading={templates.isFetching} dataSource={templates.data ?? []} locale={{ emptyText: '还没有声音模板' }}
            renderItem={t => <List.Item className={loaded?.template_id === t.template_id ? 'tts-template-selected' : ''}>
              <div style={{ width: '100%' }}>
                <Popconfirm title="加载模板将替换未保存草稿" disabled={!dirty && !voiceDirty} onConfirm={() => load(t)}>
                  <Button type="text" block disabled={pending} onClick={() => { if (!dirty && !voiceDirty) load(t); }} className="tts-template-button">{t.name}</Button>
                </Popconfirm>
                <Typography.Text type="secondary">v{t.revision} · {ENGINE_LABELS[t.settings.engine]}</Typography.Text>
              </div>
            </List.Item>} />
          {loaded && <>
            <Form.Item label="历史版本" style={{ marginBottom: 0 }}><InputNumber min={1} precision={0} aria-label="TTS 模板历史版本" value={historyRevision} onChange={v => setHistoryRevision(v ?? 1)} /></Form.Item>
            <Popconfirm title="加载历史版本将替换当前草稿" disabled={!dirty && !voiceDirty} onConfirm={() => action.mutate(async () => load(await api.ttsTemplate(loaded.template_id, historyRevision)))}>
              <Button block disabled={pending} onClick={() => { if (!dirty && !voiceDirty) action.mutate(async () => load(await api.ttsTemplate(loaded.template_id, historyRevision))); }}>加载历史版本</Button>
            </Popconfirm>
            <Popconfirm title="归档后从模板库隐藏，已绑定版本仍可使用" onConfirm={() => action.mutate(async () => { await api.archiveTtsTemplate(loaded.template_id, loaded.revision); setLoaded(undefined); setDirty(true); })}>
              <Button block danger disabled={pending}>归档模板</Button>
            </Popconfirm>
          </>}
        </Space>
      </Card>

      <div className="tts-text-column">
        <Card title="文本与试听" size="small" extra={<Tag>{ENGINE_LABELS[settings.engine]}</Tag>}>
          <Form layout="vertical">
            <Form.Item label="朗读文本" help={`${Array.from(text).length} / 1,000 字符`} validateStatus={Array.from(text).length > 1000 ? 'error' : undefined}>
              <Input.TextArea aria-label="TTS 朗读文本" value={text} rows={7} onChange={e => { setText(e.target.value); setDirty(true); setVoiceConsent(false); }} />
            </Form.Item>
            {settings.engine === 'stepfun' && <Typography.Paragraph type="secondary">圆括号内的文字作为表达指令，不会被朗读。{scriptId ? '确认本段授权后，生成试听或重新定稿后生成成片时会将文字发送到当前服务。' : '仅在点击“生成试听”后发送文本到当前云端服务。'}</Typography.Paragraph>}
            {(error || preview.error || capability.error) && <Alert showIcon type="error" role="alert" message={error || errorText(preview.error || capability.error)} />}
            {notice && <Alert showIcon type="info" role="status" message={notice} />}
            {draftError && <Typography.Paragraph type="danger" role="alert">{draftError}</Typography.Paragraph>}
            {(() => {
              const previewBlockReason = draftError
                || (running ? '正在生成试听，请稍候或先取消' : '')
                || (!cap?.runtime_ready ? 'TTS 运行环境尚未就绪' : '')
                || (!cap?.media_ready ? '音频处理环境（FFmpeg）未就绪' : '')
                || (settings.engine !== 'sapi' && !!settings.token_env && !cap?.credentials_ready ? `缺少环境变量凭证 ${settings.token_env}` : '')
                || (!!settings.pitch_semitones && !cap?.pitch_available ? '当前环境不支持移调，请将移调归零' : '');
              return <Flex gap={8} wrap className="tts-generate-actions">
                <Tooltip title={previewBlockReason || undefined}><span><Button type="primary" icon={<PlayCircleOutlined />} loading={generate.isPending} disabled={Boolean(previewBlockReason)} onClick={() => generate.mutate()}>生成试听</Button></span></Tooltip>
                <Button disabled={!running || pending} onClick={() => action.mutate(() => api.cancelTtsPreview(jobID))}>取消生成</Button>
                <Button icon={<ReloadOutlined />} onClick={() => { void capability.refetch(); void templates.refetch(); void previews.refetch(); }}>刷新运行条件</Button>
              </Flex>;
            })()}
          </Form>
          <div className="tts-player-panel">
            {result && <Flex gap={8} wrap><Tag color={result.status === 'failed' ? 'error' : result.status === 'succeeded' ? 'success' : 'processing'}>{stateLabels[result.status]}</Tag>
              {result.status === 'succeeded' && <Tag color={result.expired ? 'default' : current ? 'blue' : 'warning'}>{result.expired ? '缓存已过期' : current ? '当前配置' : '旧配置试听'}</Tag>}
              {!!result.duration_seconds && <Typography.Text type="secondary">{result.duration_seconds.toFixed(2)} 秒 · 48 kHz · 双声道</Typography.Text>}</Flex>}
            {result?.message && <Alert role="status" showIcon type={result.status === 'failed' ? 'error' : 'info'} message={result.message} />}
            {result?.expired && result.status === 'succeeded' && <Alert showIcon type="warning" message="缓存已过期，请重新生成试听后再播放。" />}
            <TtsPlayer
              url={audioURL}
              settings={settings}
              configCurrent={!!current}
              downloadHref={audioURL ? api.ttsAudioURL(result!.job_id, true) : undefined}
              audioRefExternal={audio}
              onPlayBlocked={msg => setNotice(msg)}
            />
          </div>
          <Form layout="vertical" className="tts-save-form">
            <Form.Item label="模板名称"><Input aria-label="TTS 模板名称" value={name} maxLength={100} onChange={e => { setName(e.target.value); setDirty(true); }} /></Form.Item>
            <Space wrap><Button className="vac-cta" icon={<SaveOutlined />} loading={save.isPending} disabled={!!saveError || !name.trim()} onClick={() => saveSnapshot(false)}>{loaded ? '保存新版本' : '保存模板'}</Button>
              <Button disabled={!!saveError || !name.trim() || save.isPending} onClick={() => saveSnapshot(true)}>另存为</Button>
              {loaded && <Typography.Text type="secondary">{loaded.name} · v{loaded.revision}{dirty ? ' · 有未保存修改' : ''}</Typography.Text>}</Space>
          </Form>
        </Card>
        <Card title="最近试听" size="small"><List size="small" dataSource={previews.data ?? []} locale={{ emptyText: '生成试听后可在这里重新加载' }}
          renderItem={p => <List.Item extra={<Button size="small" onClick={() => { audio.current?.pause(); autoplayJob.current = ''; setJobID(p.job_id); }}>查看</Button>}>
            <List.Item.Meta title={`${new Date(p.created_at).toLocaleTimeString('zh-CN')} · ${stateLabels[p.status]}${p.expired && p.status === 'succeeded' ? ' · 已过期' : ''}`} description={p.message || p.text.slice(0, 48)} />
          </List.Item>} /></Card>
      </div>

      <Card title="声音控制台" size="small" className="tts-controls">
        <Form layout="vertical">
          <Form.Item label="TTS 引擎"><Segmented className="tts-engine-segmented" aria-label="TTS 引擎" value={settings.engine} options={Object.entries(ENGINE_LABELS).map(([value, label]) => ({ value, label }))}
            onChange={v => { const next: TtsSettings = v === 'stepfun' ? { ...DEFAULT_TTS_SETTINGS } : v === 'openai'
              ? { ...DEFAULT_TTS_SETTINGS, engine: 'openai', endpoint: '', model: '', voice: '', token_env: '' }
              : v === 'http-get'
              ? { ...DEFAULT_TTS_SETTINGS, engine: 'http-get', endpoint: 'https://api.milorapart.top/apis/mbAIsc', model: '', voice: 'default', token_env: '' }
              : { engine: 'sapi', voice: cap?.sapi_voices[0] ?? '', language: 'zh', speed: 1, volume: 1, pitch_semitones: 0, sapi_rate: 0, instruction: '' };
              setSettings(next); setMood(0); setCustom(''); setDirty(true); setVoiceConsent(false); }} /></Form.Item>
          <Form.Item label="音色">{settings.engine === 'openai' ? <Input aria-label="音色 ID" value={settings.voice} onChange={e => edit({ voice: e.target.value })} /> : settings.engine === 'http-get' ? <Input readOnly value="服务默认音色" /> : <ValueSelect<string> aria-label="TTS 音色" style={{ width: '100%' }} value={settings.voice || undefined} options={voices} onChange={voice => edit({ voice })} />}</Form.Item>
          {cap?.message && <Alert showIcon type="warning" message={cap.message} />}
          {settings.engine !== 'sapi' && <>
            {settings.engine === 'openai' && <Form.Item label="模型 ID"><Input value={settings.model} onChange={e => edit({ model: e.target.value })} /></Form.Item>}
            {settings.engine === 'http-get' && <Typography.Text type="secondary">预填曼波服务。接口接收 text、format=wav，返回 WAV 或同源音频链接。</Typography.Text>}
            <Form.Item label="API 地址"><Input aria-label="TTS API 地址" value={settings.endpoint} onChange={e => edit({ endpoint: e.target.value })} /></Form.Item>
            <Form.Item label="凭证环境变量" help={settings.engine !== 'stepfun' && !settings.token_env ? '无需鉴权可留空' : cap?.credentials_ready ? '已配置凭证' : '启动环境尚未配置此变量；仍可保存模板。'}>
              <Input aria-label="TTS 凭证变量" value={settings.token_env} onChange={e => edit({ token_env: e.target.value })} /></Form.Item>
            {settings.engine === 'stepfun' && <Form.Item label="语言"><ValueSelect<TtsSettings['language']> aria-label="TTS 语言" style={{ width: '100%' }} value={settings.language} onChange={language => edit({ language })} options={[{ value: 'zh', label: '中文' }, { value: 'en', label: '英语' }, { value: 'ja', label: '日语（预览）' }, { value: 'ko', label: '韩语（预览）' }, { value: 'fr', label: '法语（预览）' }, { value: 'es', label: '西班牙语（预览）' }]} /></Form.Item>}
          </>}
          <div className="tts-fader-bank">
            <Fader label="语速" vertical={!!screens.lg} value={settings.engine === 'sapi' ? settings.sapi_rate : settings.speed} min={settings.engine === 'sapi' ? -10 : .5} max={settings.engine === 'sapi' ? 10 : 2} step={settings.engine === 'sapi' ? 1 : .05} reset={settings.engine === 'sapi' ? 0 : 1} suffix={settings.engine === 'sapi' ? 'SAPI 等级' : '倍速'} onChange={v => edit(settings.engine === 'sapi' ? { sapi_rate: v } : { speed: v })} />
            <Fader label="音量" vertical={!!screens.lg} value={settings.volume} min={.1} max={settings.engine === 'sapi' ? 1 : 2} step={.05} reset={1} suffix="倍增益" onChange={volume => edit({ volume })} />
            <Fader label="音调" vertical={!!screens.lg} value={settings.pitch_semitones} min={-12} max={12} step={1} reset={0} suffix="半音 · 仅生成" disabled={!cap?.pitch_available} onChange={pitch_semitones => edit({ pitch_semitones })} />
          </div>
          <Typography.Paragraph type="secondary" style={{ marginTop: -8 }}>
            语速与音量推子会即时改变当前试听播放（不重新生成）。音调无法实时移调，仅在下次「生成试听」时烘焙。
          </Typography.Paragraph>
          {!cap?.pitch_available && <Typography.Paragraph type="secondary">当前移调能力不可用；需要 FFmpeg rubberband 滤镜。</Typography.Paragraph>}
          <Form.Item label="频谱均衡（下次合成生效）">
            <Flex vertical gap={8}>{([{ key: 'low_gain_db', label: '低频 120Hz' }, { key: 'mid_gain_db', label: '中频 1kHz' }, { key: 'high_gain_db', label: '高频 4kHz' }] as const).map(band => <div key={band.key}>
              <Typography.Text>{band.label} · {settings[band.key] ?? 0} dB</Typography.Text>
              <Slider aria-label={band.label} ariaLabelForHandle={band.label} min={-12} max={12} step={1} value={settings[band.key] ?? 0} onChange={value => edit({ [band.key]: value })} />
            </div>)}</Flex>
          </Form.Item>
          <Form.Item label="语气预设"><ValueSelect<number> aria-label="TTS 语气" disabled={settings.engine === 'sapi' || settings.engine === 'http-get'} value={mood} style={{ width: '100%' }} options={TTS_MOODS.map((m, i) => ({ value: i, label: m.label }))} onChange={v => { setMood(v); edit({ instruction: ttsInstruction(v, custom) }); }} /></Form.Item>
          <Form.Item label="自定义表达指令" help={settings.engine === 'sapi' || settings.engine === 'http-get' ? '此协议不支持表达指令' : '语气由模型理解，效果以试听为准。'}>
            <Input.TextArea aria-label="TTS 自定义表达指令" rows={3} disabled={settings.engine === 'sapi' || settings.engine === 'http-get'} value={custom} onChange={e => { setCustom(e.target.value); edit({ instruction: ttsInstruction(mood, e.target.value) }); }} /></Form.Item>
          {settings.engine === 'stepfun' && <><Typography.Text type="secondary">实际发送的 instruction · {Array.from(settings.instruction).length}/200</Typography.Text>
            <pre className="tts-instruction-preview">{settings.instruction || '中性朗读（无额外指令）'}</pre></>}
        </Form>
      </Card>
    </div>
  </div>;
}
