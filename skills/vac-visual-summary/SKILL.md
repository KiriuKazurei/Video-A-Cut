# VAC visual summary
For run.edit_request, apply the human prompt only to its listed timeline/source
windows; preserve body, global subtitles, segment count and unselected segments.
Propose the edited plan and continue with its confirmed version in the open desktop project. Operation logs/checkpoints
and undo/redo are human-only and are never available through MCP.
External MCP Agents invoke the named tools through skill_runs.tool with run_id
and a versioned, idempotent request. The open desktop project confirms plans as the task Agent; use skill_runs.update for pending plans or recovery.
No ASR dependency. List visible media; extract frames with media.get_frames.
Default continuous high-change sampling keeps one in three candidates; include
start/end and low-change coverage. Budget overflow is a human decision, never
silent truncation. Use actual frames to write a structured content summary with
timeline [{media_id,start,end,description,confidence,frame_ids}], narrative,
beats and model identity. Submit through summaries.submit. Do not infer unseen
actions from a still image. Read summary plus the user's script to create a
plan via scripts.propose when delivering a flattened plan. Keep explicit
script syntax and fixed source windows. Render that exact plan with
renders.create, then inspect and finish.
For a mixed edit, use the summary as evidence and assemble the sequence
directly. Read selected Shotcraft cards with draw.shot, inspect engines/frames
with draw.capabilities and draw.preview, import editable sources into code tracks
with draw.import source_mode=snapshot, and finish the current sequence revision
and content version. Use vac-draw-pipeline for a primarily programmatic film or
Motion Canvas scenes. Use skill_runs.list for claimable runs, skill_runs.progress
during long thinking, skill_runs.edit (plan/voice/target) for autonomous edits,
tts.capabilities/tts.templates/fonts.list for voice and font discovery,
sequences.create for new sequences, and scripts.save for project script drafts.
