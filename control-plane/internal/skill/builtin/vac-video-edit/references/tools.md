# VAC 工具表

目录：公开MCP入口 → 受控工具封装 → 媒体/成片 → 时间线/绘制 → 版本与失败。

这是 VAC 0.6.2 的操作速查；精确 schema 和当前执行包合同在调用前实时读取。`?` 表示可选，不是字段名的一部分；表内对象是结构说明。工具前缀可能由宿主添加，按发现结果调用。

## 公开 MCP 入口

| 工具 | 参数 | 用途/返回 |
|---|---|---|
| `skills.list` | `{}` | 执行包列表，检查启用状态、flow、mode、工具权限 |
| `skills.get` | `{id}` | 当前包正文、版本、`content_sha256`、资源索引 |
| `skills.read_resource` | `{id,content_sha256,resource}` | 读取该摘要的包资源；工具合同资源名为 `vac/tool-contracts.md` |
| `projects.list` | `{}` | 单个当前打开且可访问的工程元数据（不含任务列表；排队任务改用 `skill_runs.list`） |
| `projects.visible_set.get` | `{id:project_id}` | 当前可用媒体与指纹；已导入工程素材不需再建逐项可见审批 |
| `resources.list` | `{project_id}` | 视频/音频/图片/字幕/文档/脚本目录，无磁盘路径 |
| `resources.read` | `{project_id,resource_id}` | 脚本工作台正文与修订、文档/字幕文字或原生图片；视频/音频改用运行内媒体工具 |
| `scripts.save` | `{project_id,resource_id,expected_version,visible_set_sha,body,title?,sequence_id?,references?,segments?,tts_enabled?,subtitles_enabled?}` | 将修订后的脚本草稿写回当前工程已有脚本资源（CAS `expected_version` 取自 `resources.read`；不接受磁盘路径） |
| `sequences.list` | `{project_id}` | 序列列表、工程 `session` 与 `project_revision` |
| `sequences.create` | `{project_id,session,expected_revision,idempotency_key,name?}` | 在当前工程新建序列；`expected_revision` 为 `project_revision` |
| `sequences.get` | `{project_id,sequence_id}` | `sequence`（含 `revision`）、`session`、`project_revision`、`content_version` |
| `references.list` | `{project_id,sequence_id?}` | 素材与标记候选；保留具体类型和稳定ID |
| `references.resolve` | `{project_id,references:[...]}` | 解析显式引用到源时间/帧；失效不会按同名替换 |
| `tts.capabilities` | `{}` | 查询支持的引擎（`sapi`/`stepfun`/`openai`/`http-get`）、可用音色与就绪状态，不泄露密钥 |
| `tts.templates` | `{}` | 查询已保存的配音模板（`template_id`、`revision`、`settings`），供 `scripts.voice` 使用 |
| `fonts.list` | `{}` | 查询系统可用字幕字体列表，供字幕片段与样式设置参考 |
| `skill_runs.list` | `{project_id?,state?}` | 列出当前工程中本人拥有或可领取的 `external_mcp` 任务（如界面排队的任务或租约已过期任务） |
| `skill_runs.create` | 见下例 | 建立当前工程/目标序列的任务，返回 Run |
| `skill_runs.claim` | `{run_id,expected_version}` | 领取外部任务，身份/角色/租约仍需匹配 |
| `skill_runs.get` | `{run_id}` | 本任务最新 Run、冻结 Skill/media、允许工具及编辑上下文 |
| `skill_runs.progress` | `{run_id,expected_version,phase,output_chars?}` | 长模型调用时30–60秒报告实际状态，续两分钟租约；返回新版本，不消耗工具步数 |
| `skill_runs.edit` | `{run_id,expected_version,action,arguments}` | `plan`、`voice`、`target`；只改本任务，详见流程参考 |
| `skill_runs.update` | `{run_id,expected_version,action}` | `finalize` 确认旧待定计划，`resume` 修复依赖后恢复；预算不重置 |
| `skill_runs.cancel` | `{run_id,expected_version}` | 取消任务及所属进程，终态 |
| `skill_runs.tool` | `{run_id,request:{name,arguments,expected_version,idempotency_key}}` | 统一执行下列包内受控工具 |

创建示例（所有ID、摘要和目标按当前返回值替换）：

```json
{"project_id":"PROJECT_ID","sequence_id":"SEQUENCE_ID","flow":"lightweight","skill_id":"video-use","execution_mode":"external_mcp","strategy":"edit","visible_set_sha":"CURRENT_MEDIA_SHA","goal":"保留原素材声音，剪出展示关键步骤的短片","idempotency_key":"create-edit-01"}
```

`visual_heavy` 通常使用当前 `vac-visual-summary`；绘制可用 `flow:custom`、`strategy:draw`、`skill_id:vac-draw-pipeline`。以实际包支持的组合为准。可选 `profile_id/profile_revision`、`budget`、`accept_transcription/accept_external` 仅按实际配置和授权填写，不为消除报错盲目设 true。

## 受控工具封装

以下名字填入 `request.name`，不是各自独立的顶层MCP工具。所有操作先确保列在 `skill_runs.get.tools` 中。

```json
{"run_id":"RUN_ID","request":{"name":"media.list","arguments":{},"expected_version":1,"idempotency_key":"read-media-01"}}
```

`1` 仅演示字段类型；调用时使用最新 `run.version`。成功读 `structuredContent.run/result`，以返回版本继续。`isError:true` 或RPC错误不算成功；有返回诊断/版本也要处理失败。

## 素材、计划、配音和成片

| 名称 | arguments | 结果/限制 |
|---|---|---|
| `media.list` | `{}` | 冻结素材 `{id,asset_id,name,in,out,sha256}`；源窗口单位秒 |
| `media.get_frames` | `{media_id?,every?,interval_seconds?,threshold?,coverage_seconds?}` | `{frames,strategy}`；每帧有ID、源pts、SHA。every 1–30，间隔.25–30秒，阈值.001–1，覆盖1–120秒；按预算定向抽取 |
| `sequence.frames` | `{frames:[int],sequence_id?,sequence_revision?,content_version?}` | 当前任务序列上已合成的节目帧。1–48 个不重复的非负整数帧，计入同一帧预算，超预算暂停且不截断。再用 `artifacts.get` 看 PNG。策略为 `sequence:<content_version>` |
| `assets.import` | `{path}` 或 `{root_id,relative_path}` 或 `{library_id,library_version?}` | 三选一。只有本任务开始时冻结的导入根，或工程中已有文件，会导入或按 SHA-256 去重，并把该视频/音频补进冻结可见集。之后新增的根目录和其他路径都返回 `approve_asset_import` 并暂停，不复制文件。`library_id` 留给以后的内置库条目，当前条目尚未发布 |
| `media.transcribe` | `{media_id}` | 词级 transcript 与 artifact；需配置提供方/本地依赖，缺失不静默换云 |
| `summaries.get` | `{}` | 已存 summary 或 null |
| `summaries.submit` | `{model,narrative,beats:[string],timeline:[{media_id,start,end,description,confidence,frame_ids}]}` | 视觉证据摘要；confidence 为 low/medium/high，每项帧必须来自对应素材及窗口 |
| `scripts.propose` | `{body,segments:[{media_id,start,end,narration,subtitles_enabled?}],subtitles,references?}` | 按段提出计划，由任务Agent确认并继续；1–20段，每段.1–120源秒；正文空行分段与segments对应 |
| `scripts.voice` | `{segment_index,enabled,settings,offset_seconds?,accept_external?}` | 扁平计划的段配音设置；也可用公开 `skill_runs.edit action:voice`。`scripts.propose` 会清掉提案里的配音字段。先调用 `tts.capabilities` / `tts.templates` 获取可用音色与模板，不猜提供方和音色名 |
| `voice.synthesize` | `{text,settings,name?}` | 结构化时间线旁白。用当前已配置的 `sapi` / `stepfun` / `openai` / `http-get` 引擎在打开的工程里生成一条音频资源，返回 `{asset_id,resource_id,duration,name,segments?}`（`segments` 为按实测总时长与标点权重估算的分句起止秒，便于对齐镜头与字幕）。该资源不标为人工批准，也不写入工程已确认可见集；只加入本任务冻结快照。再用 `timeline.edit` 的 `clip.insert` 放到音轨。快照以外的素材会被拒绝。不写扁平计划的 voice 字段，不接受文件路径 |
| `renders.create` | `{}` | 该确定计划版本的MP4和Premiere包，不能含待处理 edit_request |
| `renders.inspect` | `{}` | 当前计划检查与首/尾/切点帧ID；质量状态 passed/failed/not_checked，黑屏/静音为提示 |
| `artifacts.list` | `{}` | 已登记产物ID/名称/类型/大小/SHA/plan_version |
| `artifacts.get` | `{id}` 或 `{ids:[...]}` | 单项可读帧（≤16 MiB，原生 MCP 图片）或转录（≤256 KiB，base64 JSON）。批量仅接受 1–8 个非空且不重复的帧 ID，合计 ≤16 MiB。MCP 按请求顺序返回 `items` 元数据和多张原生图片，全部成功后统一记为已复核读取，失败不标记。必须实际看图，不能用于任意文件下载 |
| `renders.review` | `{plan_version,frame_ids,verdict,issues}` | 先读取inspect的每张图；原顺序完整frame_ids。verdict passed/needs_changes，passed的issues必须为空；最多20条问题 |
| `run.steps` | `{}` | 本任务工具结果与失败诊断；不提供人工历史 |
| `run.finish` | 依路线为 `{}` 或 `{sequence_revision,content_version,export?,review?,save_delivery_copy?}` | 普通计划要求同版成片与检查/review；结构化路线导出并验证指定序列，默认在工作区模式下附带只读可编辑工程副本（`delivery-project.avp`，不覆盖用户原 AVP 也不改变 `dirty` 状态）并返回结构化 `delivery_summary`（含 `advisory_issues` 确定性剪辑质量诊断）。`review:true` 时必须已用 `sequence.frames` 抽取该 `content_version` 并通过 `artifacts.get` 实际读取（超过 2 秒序列至少读取 2 个不同时间点），否则仍为 queued；省略 `review` 时直接交付。`export` 省略或 `preset_id:program-native` 时复制当前节目预览，可选 `mp4-720p-v1`、`1080p-landscape`、`1080x1920-vertical`、`2160p-4k`、`custom`，以及 codec `h264`/`hevc`、`crf` 或 `video_bitrate`、`subtitles` `burn`/`sidecar`、`loudness` `-14`/`-16`、`threads`。生成外挂 SRT 时，`subtitle_sidecar` 仅返回脱敏产物 ID，元数据见 `subtitle_artifact` 和 `delivery_summary.subtitle_artifact`。无 SRT 时省略这些字段。局部代码任务以目标写入为准 |

## 时间线与绘制

| 名称 | arguments | 结果/限制 |
|---|---|---|
| `timeline.read` | `{sequence_id?,include_quality_hints?,include_audio_mix_hints?}` | 目标序列当前 TimelineView，无人工历史；可选附带确定性 `advisory_issues`（字幕过短/过长/过快/重叠/单行超宽/超两行、闪切/静态长镜头节奏与未避让 BGM 预警）和可直接喂给 `timeline.edit` 的 `audio_mix_hints`（标准 `gain_keyframes` 音乐避让建议） |
| `references.resolve` | `{references:[...]}` | 运行内引用解析；不同于公开入口，不带project_id |
| `timeline.edit` | `{sequence_id,command:{session,expected_revision,idempotency_key,label,operations:[...]}}` | 原子事务；`expected_revision` 是序列revision，操作判别字段 `type` |
| `draw.capabilities` | `{}` | 实际文档schema、引擎/版本、节点与未支持能力 |
| `draw.shot` | `{action:"list",query?,offset?}` 或 `{action:"read",id}` | 按 ID 或画面描述找卡，读取模板源码、原生帧长和图片别名。以运行当前声明的工具为准 |
| `draw.list` | `{}` | 当前工程保存的构图 |
| `draw.save` | `{session,expected_revision,idempotency_key,composition,shot_card?}` | 此处expected_revision是 **project_revision**；composition另带自身revision。带卡号原样实例化时传构图身份和图片绑定，由服务端填源码和规格 |
| `draw.check` | `{session,composition_id,content_version}` | 检查源码、模块与时基，错误不能略过 |
| `draw.preview` | `{session,composition_id,content_version,frame,request_id?}` | 源码真实RGBA帧与artifact，不要求先渲MP4；消耗帧预算 |
| `draw.render` | `{session,composition_id,content_version,format?}` | 验证后的render/artifact；format为mp4、webm-alpha、prores4444 |
| `draw.get_frame` | `{session,composition_id,content_version,frame}` | 普通构图读已渲帧；统一文档可读源码帧；零基整数帧 |
| `draw.import` | `{session,composition_id,content_version,sequence_id,expected_revision,idempotency_key,source_mode?,target_track_id?,at?}` | 此处expected_revision为 **sequence.revision**；rendered需先渲染，snapshot/follow可直接入代码轨；at为序列帧 |

操作包括 `track.add/update/remove`、`clip.insert/move/trim/split/update/link/unlink/delete/paste`、`marker.add/update/remove`、`gap.insert/close`、`sequence.rename`、`scope.set`，以及局部 `code.script/replace/job`。只有列出名称不等于知道字段，复杂操作读取实时合同；禁止把 `op` 当 `type`。

## 四种版本和错误恢复

| 值 | 来源与用途 |
|---|---|
| `run.version` | Run；所有运行写调用/受控工具的外层expected_version |
| `sequence.revision` | TimelineView；timeline.edit和draw.import |
| `project_revision` | sequences.get；draw.save（工具日志也会推进它，保存前重读） |
| `composition.revision/content_version` | 构图保存结果；更新构图自身CAS/检查/帧/渲染/导入 |

计划 `plan.version` 另用于review/局部请求；`content_sha256` 是执行包摘要，不是成片SHA或序列content_version。

网络超时：以同名、同参数、原幂等键重放确定是否已执行。参数错误：读取诊断、修正后使用新键。内容冲突：刷新全部相关版本并重新判断操作，不能仅替换版本号覆盖人工更改。依赖/Worker/超时失败：定位后修复可修复项，再resume；同一未修复失败不重复调用。取消/撤销授权不可恢复。默认预算按路线：轻量剪辑 48 步/1200 秒/36 帧，画面或混合（`visual_heavy`/`custom` 且非 draw）96/2400/64，绘制 128/3600/96。上限 192/7200/128。`media.get_frames`、`draw.preview` 与 `sequence.frames` 共用帧预算；名称以 list、get、read、get_frames、get_frame、capabilities、steps、resolve 结尾的工具不计步；时间和帧预算仍计，其余工具失败也计 1 步。`skill_runs.get` 与工具响应里的 `run.budget_remaining` 是剩余步数、秒和帧。以实际 Run 为准；成片 `renders.inspect` 另有 48 帧上限。长思考期间无工具在途才发progress，phase为working/generating/checking/rendering，不上传模型文本。

## 仅桌面 UI 人工操作边界

工程新建/打开/保存/关闭、Shotcraft 模板管理、ASS 样式可视化编辑、模型供应商与处理档位配置、系统诊断和人工 Undo/Redo 仅在 VAC 桌面端操作，不暴露 MCP 工具（受控白名单目录内的素材可通过 `assets.import` 导入，白名单外仍需用户在桌面端授权或导入）；遇到前置缺失时明确提示用户在桌面端完成。
