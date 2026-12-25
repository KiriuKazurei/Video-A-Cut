import { useEffect, useMemo, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Alert, Button, ConfigProvider, Drawer, Grid, Layout, Menu, Typography, theme } from 'antd';
import {
  AppstoreOutlined, ExportOutlined, FileTextOutlined, FolderOpenOutlined, MenuFoldOutlined, MenuUnfoldOutlined,
  HighlightOutlined, PlaySquareOutlined, SettingOutlined, SoundOutlined
} from '@ant-design/icons';
import { api, ingestApi } from './api';
import type { CreateTask, WorkflowRun } from './types';
import { useEvents } from './useEvents';
import { refreshSnapshot } from './queryRefresh';
import { ResourceBin } from './components/ResourceBin';
import { ResourceInspector } from './components/ResourceInspector';
import { EditorRightDock } from './components/EditorRightDock';
import { SequenceEditorProvider } from './sequenceEditor';
import { ProjectMenuBar } from './components/ProjectMenuBar';
import { DesktopServiceStatus } from './components/DesktopRuntime';
import { ProjectHome } from './components/ProjectHome';
import { useProjectWorkspace } from './projectWorkspace';
import { WorkspacePage } from './components/WorkspacePage';
import { useWorkflowData, type RunSelection } from './components/WorkflowPanel';
import { TOP_NAV, WORKSPACES, useWorkspaceRoute, type WorkspaceId } from './navigation';
import { siderTheme } from './theme';
import { useResizable } from './hooks/useResizable';
import { useKeyboardShortcuts } from './hooks/useKeyboardShortcuts';
import { ContextBar } from './components/ContextBar';
import { PipelineContext } from './components/PipelineContext';
import { derivePipeline, type StageTarget } from './pipeline';
import { KeyboardShortcutsModal } from './components/KeyboardShortcutsModal';
import { AppTour } from './components/AppTour';
import { markTourSeen } from './tour';
import { ResourcesWorkspace } from './workspaces/ResourcesWorkspace';
import { EditingWorkspace } from './workspaces/EditingWorkspace';
import { ExportWorkspace } from './workspaces/ExportWorkspace';
import { SettingsWorkspace } from './workspaces/SettingsWorkspace';
import { TtsWorkspace } from './workspaces/TtsWorkspace';
import { ShotcraftWorkspace } from './workspaces/ShotcraftWorkspace';
import { DrawWorkspace } from './workspaces/DrawWorkspace';
import { SkillWorkspaceProvider } from './skillWorkspace';
import { protectedQueryRetry } from './skillView';

const WORKSPACE_ICONS: Record<WorkspaceId, React.ReactNode> = {
  resources: <FolderOpenOutlined />,
  editing: <PlaySquareOutlined />,
  script: <FileTextOutlined />,
  draw: <HighlightOutlined />,
  templates: <AppstoreOutlined />,
  export: <ExportOutlined />,
  settings: <SettingOutlined />,
  tts: <SoundOutlined />
};

/**
 * 工作区外壳：顶部导航切换主工作区，左右侧栏响应式折叠。
 * 顶栏是资源、编辑、绘制、模板库、导出、TTS。脚本在编辑右坞，设置从菜单进入。
 */
export default function App() {
  const projectWorkspace = useProjectWorkspace();
  const queryClient = useQueryClient();
  const { token } = theme.useToken();
  const screens = Grid.useBreakpoint();
  
  // Phase 3: 可拖拽侧栏宽度 (200-420px / 220-450px)，双击还原默认并持久化
  const {
    size: leftSiderWidth,
    isDragging: isLeftDragging,
    startDrag: startLeftDrag,
    setSize: setLeftWidth,
    resetToDefault: resetLeftWidth
  } = useResizable({
    initial: screens.xxl ? 280 : 250,
    min: 200,
    max: 420,
    direction: 'horizontal',
    storageKey: 'vac_left_sider_width',
    defaultSize: 260
  });

  const {
    size: rightSiderWidth,
    isDragging: isRightDragging,
    startDrag: startRightDrag,
    setSize: setRightWidth,
    resetToDefault: resetRightWidth
  } = useResizable({
    initial: screens.xxl ? 360 : 320,
    min: 240,
    // Cap so monitors+timeline keep a usable center stage (Premiere-like coexistence).
    max: 720,
    direction: 'horizontal',
    reverse: true,
    storageKey: 'vac_right_sider_width',
    defaultSize: 360
  });

  const [leftCollapsed, setLeftCollapsed] = useState(false);
  const [rightCollapsed, setRightCollapsed] = useState(false);
  const [leftDrawerOpen, setLeftDrawerOpen] = useState(false);
  const [rightDrawerOpen, setRightDrawerOpen] = useState(false);
  const useSidebar = screens.xl;

  // 断点切换回桌面宽屏时自动关闭窄屏抽屉，避免与侧栏并存
  useEffect(() => {
    if (useSidebar) {
      setLeftDrawerOpen(false);
      setRightDrawerOpen(false);
    }
  }, [useSidebar]);

  // Keep the center stage usable when the property dock is wide.
  useEffect(() => {
    const onResize = () => {
      const left = leftCollapsed ? 0 : leftSiderWidth;
      const floor = 560;
      const allowed = Math.max(240, Math.min(720, window.innerWidth - left - floor));
      if (rightSiderWidth > allowed) setRightWidth(allowed);
    };
    onResize();
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, [leftCollapsed, leftSiderWidth, rightSiderWidth, setRightWidth]);
  
  const siderBorder = `1px solid ${token.colorBorderSecondary}`;
  const { route, navigate } = useWorkspaceRoute();
  const { workspace } = route;
  const workspaceState = projectWorkspace.session?.document?.workspace;
  const restoredSession = useRef('');
  useEffect(() => {
    const sid = projectWorkspace.session?.id;
    if (!sid || !projectWorkspace.session?.document || restoredSession.current === sid) return;
    restoredSession.current = sid;
    const next = workspaceState?.workspace;
    const hashWorkspace = window.location.hash.replace(/^#\/?/, '').split('?')[0]?.split('/')[0];
    // An explicit workspace link wins over the AVP's last active workspace.
    if (!hashWorkspace) {
      navigate({ workspace: typeof next === 'string' && WORKSPACES.some(item => item.id === next) ? next as WorkspaceId : 'resources' });
    }
    if (typeof workspaceState?.left_width === 'number') setLeftWidth(Math.min(420, Math.max(200, workspaceState.left_width)));
    if (typeof workspaceState?.right_width === 'number') setRightWidth(Math.min(720, Math.max(240, workspaceState.right_width)));
    setLeftCollapsed(workspaceState?.left_collapsed === true); setRightCollapsed(workspaceState?.right_collapsed === true);
  }, [projectWorkspace.session?.id, projectWorkspace.session?.document, workspaceState, navigate, setLeftWidth, setRightWidth]);
  useEffect(() => projectWorkspace.registerEditor('workspace-state', { dirty: false, flush: async () => {} }), []);
  useEffect(() => {
    if (!projectWorkspace.session?.document || restoredSession.current !== projectWorkspace.session.id) return;
    return projectWorkspace.registerEditor('workspace-state', { dirty: JSON.stringify([workspaceState?.workspace, workspaceState?.selected_resource ?? '', workspaceState?.left_width, workspaceState?.right_width, workspaceState?.left_collapsed ?? false, workspaceState?.right_collapsed ?? false]) !== JSON.stringify([workspace, projectWorkspace.selectedId, leftSiderWidth, rightSiderWidth, leftCollapsed, rightCollapsed]), flush: async () => { await projectWorkspace.setWorkspaceState({ workspace, selected_resource: projectWorkspace.selectedId, left_width: leftSiderWidth, right_width: rightSiderWidth, left_collapsed: leftCollapsed, right_collapsed: rightCollapsed }); } });
  }, [workspace, projectWorkspace.selectedId, leftSiderWidth, rightSiderWidth, leftCollapsed, rightCollapsed, workspaceState]);


  const showHeader = Boolean(projectWorkspace.session?.document) || workspace === 'settings' || workspace === 'templates';

  // 顶栏分段滑块：量出选中项（或选中的「…」）相对页签组的 left/width，写成 CSS 变量。
  // 滑块是 .app-nav.seg-nav::before。首次定位不动画，之后才打开位移动效。
  const navWrapRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!showHeader) return;
    const wrap = navWrapRef.current;
    const nav = wrap?.querySelector<HTMLElement>('.app-nav');
    if (!wrap || !nav) return;
    let last = '';
    const measure = () => {
      const target = [...nav.querySelectorAll<HTMLElement>(':scope > .ant-menu-item-selected, :scope > .ant-menu-submenu-selected')]
        .find((el) => el.style.position !== 'absolute' && el.offsetWidth > 0);
      if (!target) { nav.removeAttribute('data-thumb'); return; }
      const box = nav.getBoundingClientRect();
      const rect = target.getBoundingClientRect();
      const x = Math.round((rect.left - box.left - nav.clientLeft) * 100) / 100;
      const w = Math.round(rect.width * 100) / 100;
      const key = `${x}:${w}`;
      if (key === last) return;
      const first = last === '';
      last = key;
      nav.style.setProperty('--nav-thumb-x', `${x}px`);
      nav.style.setProperty('--nav-thumb-w', `${w}px`);
      if (first) {
        nav.setAttribute('data-thumb', 'on');
        // 首次定位不滑动，下一帧再开 #295 的位移动效
        requestAnimationFrame(() => requestAnimationFrame(() => nav.setAttribute('data-thumb-anim', '1')));
      }
    };
    measure();
    const resize = new ResizeObserver(measure);
    resize.observe(nav);
    const mutate = new MutationObserver(measure);
    mutate.observe(nav, { subtree: true, attributes: true, attributeFilter: ['class', 'style'], childList: true });
    void document.fonts?.ready.then(measure);
    return () => { resize.disconnect(); mutate.disconnect(); };
  }, [showHeader]);

  // Phase 4: 全局键盘快捷键与帮助面板
  const [isShortcutsHelpOpen, setIsShortcutsHelpOpen] = useState(false);
  // 新手引导：首次启动自动弹出一次（自动化浏览器/?tour=0 不弹），页头「新手引导」可随时重开
  const [tourOpen, setTourOpen] = useState(false);
  const closeTour = () => { markTourSeen(window.localStorage); setTourOpen(false); };
  const hasProject = Boolean(projectWorkspace.session?.document);
  useKeyboardShortcuts({
    route,
    navigate,
    onOpenHelp: () => setIsShortcutsHelpOpen((prev) => !prev),
    isHelpOpen: isShortcutsHelpOpen,
    canNavigateWorkspace: (id) => hasProject || id === 'templates' || id === 'settings'
  });
  
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [watchedTaskId, setWatchedTaskId] = useState<string | null>(null);
  const [runState, setRunState] = useState({ assetId: '', runId: '', offset: 0 });
  const { status: connection, ...events } = useEvents(queryClient, watchedTaskId);

  const assets = useQuery({ queryKey: ['assets'], queryFn: api.listAssets });
  const audit = useQuery({ queryKey: ['audit', 'recent', 100], queryFn: () => api.listAudit(100), retry: protectedQueryRetry });
  const task = useQuery({
    queryKey: ['task', watchedTaskId],
    queryFn: () => api.getTask(watchedTaskId!),
    enabled: Boolean(watchedTaskId),
    refetchInterval: 15_000
  });
  
  const createTask = useMutation({
    mutationFn: (input: CreateTask) => api.createTask(input),
    onSuccess(created) {
      setWatchedTaskId(created.task_id);
      queryClient.setQueryData(['task', created.task_id], created);
      void queryClient.invalidateQueries({ queryKey: ['audit'] });
    }
  });

  const selected = assets.data?.find((item) => item.asset_id === (projectWorkspace.resource?.asset_id ?? selectedId));
  const assetId = selected?.asset_id ?? '';

  // G4：切换资产时清空观察任务，避免串看上一资产的 task SSE/详情
  const watchedAssetRef = useRef(assetId);
  useEffect(() => {
    if (watchedAssetRef.current !== assetId) {
      watchedAssetRef.current = assetId;
      setWatchedTaskId(null);
    }
  }, [assetId]);
  useEffect(() => {
    if (task.data && assetId && task.data.asset_id !== assetId) {
      setWatchedTaskId(null);
    }
  }, [task.data, assetId]);
  
  // 编辑页与导出页共享同一资产下选中的内容流程
  const selection = useMemo<RunSelection>(() => {
    const same = runState.assetId === assetId;
    return {
      runId: same ? runState.runId : '',
      offset: same ? runState.offset : 0,
      setRunId: (runId) => setRunState((prev) => ({ assetId, runId, offset: prev.assetId === assetId ? prev.offset : 0 })),
      setOffset: (offset) => setRunState((prev) => ({ assetId, runId: prev.assetId === assetId ? prev.runId : '', offset }))
    };
  }, [runState, assetId]);
  
  const current = WORKSPACES.find((item) => item.id === workspace)!;

  // 统一流程模型：阶段条、位置条的「下一步」、二级菜单的阶段标记都来自同一份推导（pipeline.ts）。
  // 与页面使用相同的查询键，React Query 自动去重，不产生额外请求。
  const workflowData = useWorkflowData(assetId, selection);
  const rawAsset = Boolean(selected && (selected.input_kind === 'raw_recording' || selected.ingest_run_id));
  const ingestRuns = useQuery({ queryKey: ['ingest', 'runs', assetId], queryFn: () => ingestApi.runs(assetId), enabled: rawAsset });
  const visibleSet = useQuery({ queryKey: ['visible-set'], queryFn: api.visibleSet, enabled: hasProject });
  const pipeline = useMemo(() => derivePipeline({
    asset: selected,
    assetCount: assets.data?.length ?? 0,
    route,
    ingestRuns: rawAsset ? ingestRuns.data : undefined,
    // 未加载 = undefined；加载成功但没有流程 = null；查询失败走 workflowError（下一步可点「重新加载」）
    workflow: !selected ? null : workflowData.runs.isSuccess ? (workflowData.current ?? null) : workflowData.runs.isError ? null : undefined,
    workflowError: selected && workflowData.runs.isError ? (workflowData.runs.error?.message || '网络或服务异常') : undefined,
    visibleConfirmed: hasProject && visibleSet.isSuccess ? visibleSet.data.confirmed : undefined
  }), [selected, assets.data?.length, route, rawAsset, ingestRuns.data, workflowData.runs.isSuccess, workflowData.runs.isError, workflowData.runs.error, workflowData.current, hasProject, visibleSet.isSuccess, visibleSet.data?.confirmed]);

  // 跳转并把目标分区滚动到视野内、聚焦（保持当前资产不变；路由不变时也会聚焦）
  const [focusTick, setFocusTick] = useState(0);
  const pendingAnchor = useRef<string | undefined>(undefined);
  const goTo = (target: StageTarget) => {
    pendingAnchor.current = target.anchor;
    navigate(target.route);
    setFocusTick((n) => n + 1);
  };
  useEffect(() => {
    const anchor = pendingAnchor.current;
    if (!anchor) return;
    pendingAnchor.current = undefined;
    const reduce = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    let tries = 0;
    const attempt = () => {
      const el = [...document.querySelectorAll<HTMLElement>(`.page:not([hidden]) [data-nav-anchor="${anchor}"]`)].find((node) => node.offsetParent !== null);
      if (!el) { if (++tries < 12) frame = requestAnimationFrame(attempt); return; }
      el.scrollIntoView({ block: 'start', behavior: reduce ? 'auto' : 'smooth' });
      el.focus({ preventScroll: true });
    };
    let frame = requestAnimationFrame(attempt);
    return () => cancelAnimationFrame(frame);
  }, [focusTick]);
  
  // 准备页启动流程后：选中新流程并切到编辑时间线（节目监视查看效果；不再跳「审查」页）
  const onPreparedStarted = (run: WorkflowRun) => {
    setRunState({ assetId, runId: run.run_id, offset: 0 });
    navigate({ workspace: 'editing', editingSection: 'import' });
  };
  

  // 响应式策略：lg 及以下使用抽屉，xl 及以上使用侧栏
  const independentWorkspace = workspace === 'settings' || workspace === 'tts' || workspace === 'draw' || workspace === 'templates';
  const showLeftSider = useSidebar && !independentWorkspace;
  const showRightSider = useSidebar && !independentWorkspace && workspace !== 'editing' && workspace !== 'script';
  const showScriptSider = useSidebar && (workspace === 'editing' || workspace === 'script');

  // 侧栏内容
  const leftSiderContent = (
    <ConfigProvider theme={siderTheme}>
      <ResourceBin onOpenScript={(asset, script) => { setSelectedId(asset); navigate({ workspace: 'editing', editingSection: 'content', scriptId: script }); }} />
    </ConfigProvider>
  );
  
  const rightSiderContent = (
    <ConfigProvider theme={siderTheme}>
      {workspace==='editing'
        ? <EditorRightDock navigate={navigate} active={workspace==='editing'} route={route} assetId={selected?.asset_id} stripOnly={rightCollapsed} onExpand={()=>setRightCollapsed(false)} onCollapse={()=>setRightCollapsed(true)}/>
        : <ResourceInspector />}
    </ConfigProvider>
  );

  return (
    <SkillWorkspaceProvider key={projectWorkspace.session?.id} projectId={projectWorkspace.session?.document?.project.id}>
    <SequenceEditorProvider active={workspace==='editing'||workspace==='script'}>
    <PipelineContext.Provider value={{ stages: pipeline.stages, goTo }}>
    <Layout className="app-shell">
      <a className="skip-link" href="#main">跳至主要内容</a>
      <ProjectMenuBar navigate={value => navigate({ workspace: value })} toggleLeft={() => (useSidebar ? setLeftCollapsed(v => !v) : setLeftDrawerOpen(v => !v))} toggleRight={() => (useSidebar ? setRightCollapsed(v => !v) : setRightDrawerOpen(v => !v))} resetLayout={() => { resetLeftWidth(); resetRightWidth(); setLeftCollapsed(false); setRightCollapsed(false); }} refresh={() => { void projectWorkspace.refresh(); void refreshSnapshot(queryClient, watchedTaskId); }} shortcuts={() => setIsShortcutsHelpOpen(true)} tour={() => { navigate({ workspace: 'resources' }); setTourOpen(true); }} />
      {projectWorkspace.error && projectWorkspace.session?.document && <Alert type="error" showIcon message={projectWorkspace.error} />}
      {!projectWorkspace.session?.document && workspace !== 'settings' && workspace !== 'templates' ? <ProjectHome onOpenTemplates={() => navigate({ workspace: 'templates' })} /> : <>
      
      <Layout.Header className="app-header">
        {/* 工作区导航：资源、编辑、导出、TTS（顶栏标志已移除，菜单在 ProjectMenuBar） */}
        <div className="app-nav-wrap" ref={navWrapRef} data-tour="nav">
          <Menu 
            className="app-nav seg-nav" 
            mode="horizontal" 
            aria-label="工作区" 
            overflowedIndicatorPopupClassName="app-nav-popup"
            selectedKeys={[workspace === 'script' ? 'editing' : workspace]}
            onClick={({ key }) => navigate({ workspace: key as WorkspaceId })}
            items={TOP_NAV.map(id => {
              const item = WORKSPACES.find(entry => entry.id === id)!;
              const current = workspace === id || (id === 'editing' && workspace === 'script');
              return {
              key: item.id,
              icon: WORKSPACE_ICONS[item.id],
              title: item.description,
              disabled: !projectWorkspace.session?.document && item.id !== 'templates',
              label: <span data-workspace={item.id} aria-current={current ? 'page' : undefined}>{item.label}</span>
            }; })}
          />
        </div>

        <div className="app-header-right">
          {!useSidebar && !independentWorkspace && (
            <>
              <Button 
                size="small"
                icon={<MenuUnfoldOutlined />} 
                onClick={() => setLeftDrawerOpen(true)}
              >
                资源
              </Button>
              <Button 
                size="small"
                icon={<FileTextOutlined />} 
                onClick={() => setRightDrawerOpen(true)}
              >
                详情
              </Button>
            </>
          )}
          
          

        </div>
      </Layout.Header>

      <Layout hasSider={Boolean(showLeftSider || showRightSider || showScriptSider)} className={`workspace workspace-${workspace}`} style={{ '--vac-sider-border': siderBorder } as React.CSSProperties}>
        {/* 左侧栏：xl 及以上显示，lg 及以下折叠，Phase 3 支持宽度拖拽 */}
        {showLeftSider && (
          <Layout.Sider 
            theme="light" 
            width={leftSiderWidth}
            collapsedWidth={0}
            collapsed={leftCollapsed}
            collapsible
            trigger={null}
            className={`dock dock-left dock-resizable${isLeftDragging ? " is-dragging-resize" : ""}`} 
            aria-label="项目面板" 
            style={{ borderInlineEnd: siderBorder }}
          >
            {leftSiderContent}
            <div
              className={`sider-resizer sider-resizer-left ${isLeftDragging ? 'is-dragging' : ''}`}
              onMouseDown={startLeftDrag}
              onDoubleClick={resetLeftWidth}
              title="左右拖拽调整项目面板宽度，方向键微调，双击重置 (260px)"
              role="separator"
              aria-orientation="vertical"
              aria-label="左侧栏宽度调整手柄"
              aria-valuemin={200}
              aria-valuemax={420}
              aria-valuenow={leftSiderWidth}
              tabIndex={0}
              onKeyDown={event => {
                if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
                  event.preventDefault();
                  setLeftWidth(Math.max(200, Math.min(420, leftSiderWidth + (event.key === 'ArrowRight' ? 24 : -24))));
                }
              }}
            />
          </Layout.Sider>
        )}
        
        <Layout.Content id="main" tabIndex={-1} className="stage-main" aria-label={`${current.label}工作区`}>
          {(workspace === 'resources' || workspace === 'editing' || workspace === 'script' || workspace === 'draw' || workspace === 'templates') && (
            <h1 className="sr-only">{current.label}</h1>
          )}
          {workspace !== 'resources' && workspace!=='editing' && workspace !== 'script' && workspace !== 'draw' && workspace !== 'templates' && workspace !== 'settings' && <ContextBar
            route={route}
            assetId={workspace === 'tts' ? undefined : selected?.asset_id}
            next={pipeline.next}
            onGo={goTo}
            onRetryWorkflow={() => { void workflowData.runs.refetch(); }}
            onNavigate={navigate}
            extra={useSidebar && !independentWorkspace ? (
              <div className="sider-toggles">
                <Button type="text" size="small" icon={leftCollapsed ? <MenuUnfoldOutlined /> : <MenuFoldOutlined />}
                  onClick={() => setLeftCollapsed(!leftCollapsed)} title={leftCollapsed ? '展开项目面板' : '收起项目面板'} aria-label={leftCollapsed ? '展开项目面板' : '收起项目面板'} />
                <Button type="text" size="small" icon={rightCollapsed ? <MenuUnfoldOutlined /> : <MenuFoldOutlined />}
                  onClick={() => setRightCollapsed(!rightCollapsed)} title={rightCollapsed ? '展开属性面板' : '收起属性面板'} aria-label={rightCollapsed ? '展开属性面板' : '收起属性面板'} />
              </div>
            ) : undefined}
          />}

          <WorkspacePage pageId="templates" active={workspace === 'templates'}>
            <ShotcraftWorkspace active={workspace === 'templates'} />
          </WorkspacePage>
          <WorkspacePage pageId="draw" active={workspace === 'draw'}>
            <DrawWorkspace route={route} navigate={navigate} />
          </WorkspacePage>
          <WorkspacePage pageId="tts" active={workspace === 'tts'}>
            <TtsWorkspace active={workspace === 'tts'} route={route} navigate={navigate} onReturnToScript={(assetId, scriptId) => { setSelectedId(assetId); navigate({ workspace: 'editing', editingSection: 'content', scriptId }); }} />
          </WorkspacePage>
          <WorkspacePage pageId="resources" active={workspace === 'resources'}>
            <ResourcesWorkspace active={workspace === 'resources'} onOpenScript={(asset, script) => { setSelectedId(asset); navigate({ workspace: 'editing', editingSection: 'content', scriptId: script }); }} />
          </WorkspacePage>
          
          <WorkspacePage pageId="editing" active={workspace === 'editing' || workspace === 'script'}>
            <EditingWorkspace 
              route={route}
              navigate={navigate}
              asset={selected} 
              selection={selection}
              onSelect={setSelectedId}
              onPreparedStarted={onPreparedStarted}
            />
          </WorkspacePage>
          
          <WorkspacePage pageId="export" active={workspace === 'export'}>
            <ExportWorkspace 
              route={route}
              navigate={navigate}
              asset={selected} 
              selection={selection}
              audit={audit}
              task={task}
              watchedTaskId={watchedTaskId}
              onWatchTask={setWatchedTaskId}
              createTask={createTask}
            />
          </WorkspacePage>
          
          <WorkspacePage pageId="settings" active={workspace === 'settings'}>
            <SettingsWorkspace 
              route={route}
              navigate={navigate}
              asset={selected}
              onStarted={onPreparedStarted}
              audit={audit}
              connection={connection}
              events={events}
              controlPlane={assets}
            />
          </WorkspacePage>
        </Layout.Content>
        
        {useSidebar && (
          <Layout.Sider theme="light" width={rightSiderWidth} collapsed={rightCollapsed} collapsedWidth={36} trigger={null}
            className={`dock dock-right script-editor-sider${rightCollapsed ? ' is-strip-collapsed' : ''}${isRightDragging ? ' is-dragging-resize' : ''}`}
            style={{display: workspace === 'editing' || workspace === 'script' ? undefined : 'none', borderInlineStart:siderBorder}}
            aria-label="脚本工作台侧栏">
            {!rightCollapsed && (
              <div className="sider-resizer sider-resizer-right" onMouseDown={startRightDrag} onDoubleClick={resetRightWidth}
                role="separator" aria-orientation="vertical" aria-label="脚本侧栏宽度" aria-valuemin={240} aria-valuemax={720} aria-valuenow={rightSiderWidth}
                tabIndex={0} onKeyDown={event=>{if(event.key==='ArrowLeft'||event.key==='ArrowRight'){event.preventDefault();setRightWidth(Math.max(240,Math.min(720,rightSiderWidth+(event.key==='ArrowLeft'?24:-24))));}}}
                title="拖动调整宽度，方向键微调，双击重置" />
            )}
            <ConfigProvider theme={siderTheme}>
              <EditorRightDock navigate={navigate} active={workspace==='editing'||workspace==='script'} route={route} assetId={selected?.asset_id} stripOnly={rightCollapsed} onExpand={()=>setRightCollapsed(false)} onCollapse={()=>setRightCollapsed(true)}/>
            </ConfigProvider>
          </Layout.Sider>
        )}
        {/* 右侧栏：xl 及以上显示，lg 及以下折叠，Phase 3 支持宽度拖拽 */}
        {showRightSider && (
          <Layout.Sider 
            theme="light" 
            width={rightSiderWidth}
            collapsedWidth={0}
            collapsed={rightCollapsed}
            collapsible
            trigger={null}
            className={`dock dock-right dock-resizable${isRightDragging ? " is-dragging-resize" : ""}`}
            aria-label="属性面板" 
            style={{ borderInlineStart: siderBorder }}
          >
            <div
              className={`sider-resizer sider-resizer-right ${isRightDragging ? 'is-dragging' : ''}`}
              onMouseDown={startRightDrag}
              onDoubleClick={resetRightWidth}
              title="左右拖拽调整侧栏宽度（上限 720px，为时间线留空），方向键微调，双击重置 (360px)"
              role="separator"
              aria-orientation="vertical"
              aria-label="右侧栏宽度调整手柄"
              aria-valuemin={240}
              aria-valuemax={720}
              aria-valuenow={rightSiderWidth}
              tabIndex={0}
              onKeyDown={event => {
                if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
                  event.preventDefault();
                  setRightWidth(Math.max(240, Math.min(720, rightSiderWidth + (event.key === 'ArrowLeft' ? 24 : -24))));
                }
              }}
            />
            {rightSiderContent}
          </Layout.Sider>
        )}
      </Layout>

      {/* 移动端抽屉：仅在非侧栏断点渲染，避免与桌面 EditorRightDock 产生双实例 */}
      {!useSidebar && !independentWorkspace && (
        <>
          <Drawer
            title="项目面板"
            placement="left"
            open={leftDrawerOpen}
            onClose={() => setLeftDrawerOpen(false)}
            width={280}
          >
            {leftSiderContent}
          </Drawer>
          
          <Drawer
            title={workspace==='editing' || workspace==='script' ? '编辑器面板' : '属性面板'}
            placement="right"
            open={rightDrawerOpen}
            onClose={() => setRightDrawerOpen(false)}
            width={340}
          >
            {workspace==='editing' || workspace==='script'
              ? <ConfigProvider theme={siderTheme}><EditorRightDock navigate={navigate} active={rightDrawerOpen} route={route} assetId={selected?.asset_id} stripOnly={false} onCollapse={()=>setRightDrawerOpen(false)}/></ConfigProvider>
              : rightSiderContent}
          </Drawer>
        </>
      )}

      </>}

      <Layout.Footer className="app-footer">
        <Typography.Text type="secondary" className="app-footer-meta">
          {!projectWorkspace.session?.document
            ? '未打开工程'
            : `${projectWorkspace.session.document.project.name}${projectWorkspace.session.dirty || projectWorkspace.localDirty ? '（未保存）' : ''} · ${workspace === 'tts' ? '独立文本试听 · TTS' : `${selected ? `当前资产 ${selected.asset_id}` : '未选择资产'} · ${current.label}`}`}
        </Typography.Text>
        <DesktopServiceStatus />
      </Layout.Footer>

      <AppTour open={tourOpen} onClose={closeTour} />

      {/* Phase 4: 键盘快捷键速查模态框 */}
      <KeyboardShortcutsModal
        open={isShortcutsHelpOpen}
        onClose={() => setIsShortcutsHelpOpen(false)}
      />
    </Layout>
    </PipelineContext.Provider>
    </SequenceEditorProvider>
    </SkillWorkspaceProvider>
  );
}
