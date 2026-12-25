import unittest
import tempfile
from pathlib import Path
from unittest import mock
import http.server
import shutil
import threading
import json
import types
import sys
from decimal import Decimal
from vac_worker.stages import StageContext, Tools, narrate, tts, subtitle
from vac_worker.skill_runtime import agent, select_frames, extract, ToolFailure, run, transcribe, probe_transcription


class LocalTranscriptionTests(unittest.TestCase):
    def execute(self, *, missing=None, words=None, model_error=False):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            model = root/'model'; model.mkdir()
            for name in ('config.json', 'model.bin', 'tokenizer.json'):
                if name != missing:
                    (model/name).write_bytes(b'fixture')
            source = root/'source.mp4'; source.write_bytes(b'media')
            output = root/'transcript.json'
            word = types.SimpleNamespace(word=' hello', start=Decimal('.25'), end=Decimal('.8'), probability=Decimal('.9'))
            engine = mock.Mock()
            engine.transcribe.return_value = (iter([types.SimpleNamespace(text=' hello', words=[word] if words is None else words)]), types.SimpleNamespace(language='en', language_probability=.98))
            constructor = mock.Mock(return_value=engine)
            if model_error:
                constructor.side_effect = RuntimeError('local failure')
            module = types.SimpleNamespace(WhisperModel=constructor, __version__='fixture')
            request = {'provider': {'api_format': 'faster_whisper', 'model_path': str(model), 'device': 'cpu', 'compute_type': 'int8'},
                       'path': str(source), 'start': 5., 'end': 7., 'output': str(output), 'model_fingerprint': 'frozen-model'}
            def extract_audio(args, *_):
                Path(args[-1]).write_bytes(b'audio')
                return b''
            with mock.patch.dict(sys.modules, {'faster_whisper': module}), mock.patch('vac_worker.skill_runtime.run', side_effect=extract_audio), mock.patch('vac_worker.skill_runtime.local_pcm_samples', return_value=object()), mock.patch('urllib.request.build_opener', side_effect=AssertionError('local ASR attempted HTTP')):
                if missing or model_error or words == []:
                    with self.assertRaises(ToolFailure) as caught:
                        transcribe(request)
                    self.assertEqual(caught.exception.code, 'local_asr_model_missing' if missing else 'local_asr_runtime_failed' if model_error else 'no_speech_detected')
                    self.assertFalse(output.exists())
                else:
                    result = transcribe(request)
                    self.assertEqual(result['words'][0]['start'], 5.25)
                    self.assertEqual(result['words'][0]['end'], 5.8)
                    self.assertEqual(result['provider'], 'faster-whisper')
                    self.assertEqual(result, json.loads(output.read_text(encoding='utf-8')))
                    self.assertTrue(constructor.call_args.kwargs['local_files_only'])
                    self.assertTrue(engine.transcribe.call_args.kwargs['word_timestamps'])
                    self.assertEqual(probe_transcription(request)['dependency_version'], 'fixture')
                self.assertFalse(output.with_suffix('.wav').exists())
                self.assertEqual(list(root.glob('*.tmp-*')), [])

    def test_local_word_times_are_offset_and_never_uploaded(self):
        self.execute()

    def test_missing_tokenizer_never_loads_or_downloads(self):
        self.execute(missing='tokenizer.json')

    def test_model_failure_does_not_fallback_or_publish(self):
        self.execute(model_error=True)

    def test_silence_does_not_fabricate_words(self):
        self.execute(words=[])

    def test_missing_dependency_is_actionable(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            for name in ('config.json', 'model.bin', 'tokenizer.json'):
                (root/name).write_bytes(b'model')
            with mock.patch.dict(sys.modules, {'faster_whisper': None}):
                with self.assertRaises(ToolFailure) as caught:
                    probe_transcription({'provider': {'api_format': 'faster_whisper', 'model_path': str(root)}})
            self.assertEqual(caught.exception.code, 'local_asr_dependency_missing')


class SkillSamplingTests(unittest.TestCase):
    def test_draw_agent_allows_long_high_reasoning_generation_with_streaming(self):
        request={'history':[],'run':{'goal':'draw','strategy':'draw','budget':{'max_seconds':900},'elapsed_milliseconds':0},
                 'skill':{'content':'draw','resources':{}},'media':[],'tools':['draw.list'],
                 'provider':{'endpoint':'fixture','model':'step-5-preview','api_format':'openai','reasoning_effort':'high'}}
        with mock.patch('vac_worker.skill_runtime.call_model',return_value={'tool':'draw.list','arguments':{}}) as model:
            agent(request)
        self.assertGreaterEqual(model.call_args.kwargs['max_tokens'],24000)
        self.assertGreater(model.call_args.kwargs['timeout'],240)
        self.assertTrue(model.call_args.kwargs['stream'])

    def test_motion_design_guide_only_for_drawing_or_code_targets(self):
        guide = '独立的动效指南样本'
        heading = '\nMotion design and animation craft guide:\n'
        for run, expected in [({'strategy': 'draw'}, True),
                              ({'strategy': 'edit', 'code_targets': [{'clip_id': 'clip'}]}, True),
                              ({'strategy': 'edit'}, False),
                              ({'strategy': 'edit', 'code_targets': []}, False)]:
            request = {'history': [], 'run': {'goal': 'edit', **run}, 'media': [], 'tools': ['timeline.read'],
                       'skill': {'content': 'adapter', 'resources': {'vac/motion-design.md': guide}},
                       'provider': {'endpoint': 'local-fixture'}}
            with self.subTest(run=run), mock.patch('vac_worker.skill_runtime.call_model') as model:
                agent(request)
                prompt = model.call_args.args[1]
                self.assertEqual(prompt.count(heading + guide), int(expected))
                self.assertEqual(prompt.count(guide), int(expected))
                self.assertEqual(prompt.count(heading), int(expected))

    def test_builtin_agent_receives_typed_frame_context_and_current_tool_contract(self):
        reference = {'kind': 'source_marker', 'target_id': 'point', 'clip_id': 'instance',
                     'resource_id': 'media', 'name': '重名', 'source_time': {'value': 441, 'scale': 44100}}
        request = {'history': [], 'run': {'goal': '编辑标记帧', 'sequence_id': 'seq'},
                   'skill': {'content': 'VAC adapter', 'resources': {'vac/tool-contracts.md': 'current typed contract'}},
                   'media': [], 'sequence': {'session': 'session', 'sequence': {'id': 'seq', 'fps': {'num': 30000, 'den': 1001}}},
                   'code_sources': {'instance': {'engine': 'motion_canvas', 'source': 'native scene source'}},
                   'references': [reference], 'tools': ['timeline.read', 'timeline.edit', 'references.resolve'],
                   'provider': {'endpoint': 'local-fixture'}}
        with mock.patch('vac_worker.skill_runtime.call_model', return_value={'tool': 'timeline.read', 'arguments': {}}) as model:
            result = agent(request)
        prompt = model.call_args.args[1]
        payload = json.loads(prompt.rsplit('\n', 1)[1])
        self.assertEqual(payload['references'], [reference])
        self.assertEqual(payload['sequence'], request['sequence'])
        self.assertEqual(payload['code_sources'], request['code_sources'])
        self.assertIn('current typed contract', prompt)
        self.assertIn('artifacts.get {id} or {ids:[]}', prompt)
        self.assertIn('run.finish {sequence_revision,content_version}', prompt)
        self.assertEqual(result['tool'], 'timeline.read')

    def test_builtin_agent_extracts_batch_artifact_frames_and_enforces_image_budget(self):
        vision_provider = {'endpoint': 'vision-fixture'}
        text_provider = {'endpoint': 'text-fixture'}
        base_request = {
            'run': {'goal': 'inspect frames'},
            'skill': {'content': 'VAC adapter', 'resources': {}},
            'media': [],
            'tools': ['artifacts.get'],
            'provider': text_provider,
            'vision_provider': vision_provider,
        }
        batch_row = {
            'tool': 'artifacts.get',
            'result': {
                'items': [
                    {'artifact': {'id': 'f1', 'kind': 'frame'}, 'base64': 'AAAA'},
                    {'artifact': {'id': 'f2', 'kind': 'frame'}, 'base64': 'BBBB'},
                ],
            },
        }
        with mock.patch('vac_worker.skill_runtime.call_model', return_value={'tool': 'run.finish', 'arguments': {}}) as model:
            agent({**base_request, 'history': [batch_row]})
        self.assertEqual(model.call_args.args[0], vision_provider)
        self.assertEqual(model.call_args.args[2], ['AAAA', 'BBBB'])
        prompt = model.call_args.args[1]
        self.assertNotIn('AAAA', prompt)
        self.assertNotIn('BBBB', prompt)
        payload = json.loads(prompt.rsplit('\n', 1)[1])
        self.assertEqual(payload['history'][0]['result'], {
            'items': [
                {'artifact': {'id': 'f1', 'kind': 'frame'}, 'image_index': 0},
                {'artifact': {'id': 'f2', 'kind': 'frame'}, 'image_index': 1},
            ],
        })

        over_budget_row = {
            'tool': 'artifacts.get',
            'result': {
                'items': [
                    {'artifact': {'id': 'f1', 'kind': 'frame'}, 'base64': 'A' * (2 * 1024 * 1024)},
                    {'artifact': {'id': 'f2', 'kind': 'frame'}, 'base64': 'B' * (2 * 1024 * 1024)},
                ],
            },
        }
        with self.assertRaises(ToolFailure) as caught:
            agent({**base_request, 'history': [over_budget_row]})
        self.assertEqual(caught.exception.code, 'model_image_budget')

    def test_media_playlist_cannot_make_hidden_network_requests(self):
        if not shutil.which('ffprobe'):
            self.skipTest('ffprobe not installed')
        requests = []
        class Handler(http.server.BaseHTTPRequestHandler):
            def do_GET(self):
                requests.append(self.path)
                self.send_response(404)
                self.end_headers()
            def log_message(self, *_):
                pass
        server = http.server.ThreadingHTTPServer(('127.0.0.1', 0), Handler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            with tempfile.TemporaryDirectory() as tmp:
                path = Path(tmp)/'untrusted.mp4'
                path.write_text('#EXTM3U\n#EXT-X-TARGETDURATION:1\n#EXTINF:1,\n'
                    f'http://127.0.0.1:{server.server_port}/hidden.ts\n#EXT-X-ENDLIST\n')
                with self.assertRaises(ToolFailure):
                    run(['ffprobe', '-v', 'error', '-show_format', str(path)], 10)
            self.assertEqual(requests, [])
        finally:
            server.shutdown()
            server.server_close()
            thread.join(2)

    def test_continuous_changes_thin_one_in_three(self):
        samples = [bytes([0])*576, bytes([255])*576, bytes([0])*576,
                   bytes([255])*576, bytes([0])*576, bytes([255])*576]
        rows = select_frames(samples, 0., 6., coverage=120.)
        self.assertEqual([r['pts'] for r in rows if r['strategy'].startswith('change')], [1., 4.])

    def test_static_scene_keeps_edges_and_coverage(self):
        rows = select_frames([bytes([10])*576]*40, 0., 40., coverage=15.)
        self.assertEqual([r['pts'] for r in rows], [0., 15., 30., 39.95])

    def test_bad_strategy_fails_before_decode(self):
        with self.assertRaises(ToolFailure) as error:
            extract({'every': -1, 'max_frames': 10, 'sources': [], 'output': ''})
        self.assertEqual(error.exception.code, 'invalid_strategy')

    def test_fixed_script_does_not_regenerate_and_subtitles_work_without_tts(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root/'source.mp4').write_bytes(b'fixture')
            out = root/'out'
            out.mkdir()
            source = {'timeline': {'fps': 30, 'sample_rate': 48000}, 'video': [],
                      'game_audio': [], 'voice': [], 'subtitle': [], 'music': []}
            snapshot = {'script_id': 'scr_1', 'version': 4, 'visible_set_sha': 'sha',
                'sources': {'m': 'source.mp4'}, 'workbench': {'tts_enabled': False,
                'subtitles_enabled': True, 'document': {'paragraphs': [{}]},
                'segments': [{'media_id': 'm', 'start': 1., 'end': 2., 'narration': '人工定稿原文'}]}}
            ctx = StageContext(source, root, out, Tools(), script_snapshot=snapshot, delivery_root=root)
            with mock.patch('vac_worker.stages.package') as publish:
                narrate(ctx)
                ctx.edl = publish.call_args.args[1]
                self.assertEqual(ctx.edl['narration'][0]['text'], '人工定稿原文')
                self.assertEqual(ctx.edl['video'][0]['timeline_in'], 0.)
                tts(ctx)
                ctx.edl = publish.call_args.args[1]
                self.assertEqual(ctx.edl['voice'], [])
                subtitle(ctx)
                self.assertEqual(publish.call_args.args[1]['subtitle'][0]['text'], '人工定稿原文')

    def test_fixed_script_deduplicates_source_video_copies(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root/'a.mp4').write_bytes(b'video-a')
            (root/'b.mp4').write_bytes(b'video-b')
            out = root/'out'
            out.mkdir()
            source = {'timeline': {'fps': 30, 'sample_rate': 48000}, 'video': [],
                      'game_audio': [], 'voice': [], 'subtitle': [], 'music': []}
            segments = [
                {'media_id': 'a', 'start': float(i), 'end': float(i+1), 'narration': f'段{i}'}
                for i in range(4)
            ] + [{'media_id': 'b', 'start': 0., 'end': 1., 'narration': '段B'}]
            snapshot = {'script_id': 'scr_2', 'version': 1, 'visible_set_sha': 'sha',
                        'sources': {'a': 'a.mp4', 'b': 'b.mp4'},
                        'workbench': {'tts_enabled': False, 'subtitles_enabled': False,
                                      'document': {'paragraphs': [{} for _ in segments]},
                                      'segments': segments}}
            ctx = StageContext(source, root, out, Tools(), script_snapshot=snapshot, delivery_root=root)
            with mock.patch('vac_worker.stages.package') as publish:
                narrate(ctx)
                edl, generated = publish.call_args.args[1], publish.call_args.args[2]
                self.assertEqual(len(generated), 2)
                self.assertEqual(len(list((out/'script-sources').iterdir())), 2)
                self.assertEqual(len({clip['src'] for clip in edl['video'][:4]}), 1)
                self.assertNotEqual(edl['video'][0]['src'], edl['video'][4]['src'])

    def test_tts_reuses_synthesized_48k_stereo_wav_without_second_ffmpeg(self):
        import wave as wave_mod
        def write_wav(path, rate, frames):
            with wave_mod.open(str(path), 'wb') as w:
                w.setnchannels(2)
                w.setsampwidth(2)
                w.setframerate(rate)
                w.writeframes(b'\x00\x00\x00\x00' * frames)
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            out = root/'out'
            out.mkdir()
            edl = {'timeline': {'fps': 30, 'sample_rate': 48000},
                   'video': [{'src': 'a.mp4', 'in': 0., 'out': 5., 'timeline_in': 0.}],
                   'game_audio': [], 'voice': [], 'subtitle': [], 'music': [],
                   'narration': [{'id': 'nar_1', 'text': '你好世界', 'start': 0., 'end': 5., 'source_scene': 's'}]}
            tools = mock.MagicMock(spec=Tools)
            tools.allow_test_tone = False
            tools.ffmpeg = 'ffmpeg'
            ctx = StageContext(edl, root, out, tools, tts_auto_approve=True)
            def fake_synth(text, raw_path, settings, t, *, legacy=False):
                write_wav(raw_path, 48000, 48000)
                return {'duration_seconds': 1.0, 'size_bytes': raw_path.stat().st_size}
            with mock.patch('vac_worker.stages.synthesize', side_effect=fake_synth), \
                 mock.patch('vac_worker.stages.package') as publish:
                result = tts(ctx)
                self.assertEqual(result['clips'], 1)
                tools.duration.assert_not_called()
                tools.run.assert_not_called()
                final = publish.call_args.args[2]['__gen_voice_0']
                self.assertTrue(final.is_file())
                self.assertEqual(publish.call_args.args[1]['voice'][0]['end'], 1.0)

    def test_extract_bounded_concurrency_preserves_order(self):
        import threading, time
        from vac_worker.skill_runtime import _run_bounded
        active, peak, lock = 0, 0, threading.Lock()
        def worker(i):
            nonlocal active, peak
            with lock:
                active += 1
                peak = max(peak, active)
            time.sleep(0.03 if i == 0 else 0.005)
            with lock:
                active -= 1
            return f'item-{i}'
        out = _run_bounded(list(range(8)), worker, max_workers=4)
        self.assertEqual(out, [f'item-{i}' for i in range(8)])
        self.assertLessEqual(peak, 4)
        self.assertGreaterEqual(peak, 2)

    def test_run_bounded_propagates_first_failure_and_skips_queued_work(self):
        import threading, time
        from vac_worker.skill_runtime import _run_bounded
        ran, lock = [], threading.Lock()
        def worker(i):
            with lock:
                ran.append(i)
            if i == 1:
                raise ToolFailure('boom')
            time.sleep(0.03)
            return i
        with self.assertRaises(ToolFailure) as error:
            _run_bounded(list(range(12)), worker, max_workers=2)
        self.assertEqual(error.exception.code, 'boom')
        self.assertLess(len(ran), 12)

    def test_tts_falls_back_on_mismatched_rate_frames_or_invalid_duration(self):
        import wave as wave_mod
        def write_wav(path, rate, frames):
            with wave_mod.open(str(path), 'wb') as w:
                w.setnchannels(2)
                w.setsampwidth(2)
                w.setframerate(rate)
                w.writeframes(b'\x00\x00\x00\x00' * frames)
        for case_rate, wav_rate, wav_frames, synth_ret in (
            (44100, 48000, 48000, {'duration_seconds': 1.0}),
            (48000, 48000, 47999, {'duration_seconds': 1.0}),
            (48000, 48000, 48000, {'duration_seconds': True}),
        ):
            with tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp)
                out = root/'out'
                out.mkdir()
                edl = {'timeline': {'fps': 30, 'sample_rate': case_rate},
                       'video': [{'src': 'a.mp4', 'in': 0., 'out': 5., 'timeline_in': 0.}],
                       'game_audio': [], 'voice': [], 'subtitle': [], 'music': [],
                       'narration': [{'id': 'nar_1', 'text': '你好世界', 'start': 0., 'end': 5., 'source_scene': 's'}]}
                tools = mock.MagicMock(spec=Tools)
                tools.allow_test_tone = False
                tools.ffmpeg = 'ffmpeg'
                tools.duration.return_value = 1.0
                ctx = StageContext(edl, root, out, tools, tts_auto_approve=True)
                def fake_synth(text, raw_path, settings, t, *, legacy=False, _r=wav_rate, _f=wav_frames, _ret=synth_ret):
                    write_wav(raw_path, _r, _f)
                    return _ret
                with mock.patch('vac_worker.stages.synthesize', side_effect=fake_synth), \
                     mock.patch('vac_worker.stages.package'):
                    tts(ctx)
                    if synth_ret['duration_seconds'] is True:
                        tools.duration.assert_called_once()
                    else:
                        tools.duration.assert_not_called()
                    if case_rate != wav_rate or wav_frames != round(1.0 * case_rate):
                        tools.run.assert_called_once()
                    else:
                        tools.run.assert_not_called()

    def test_fixed_script_dedup_aliases_and_real_package_manifest(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root/'shared.mp4').write_bytes(b'shared-bytes')
            out = root/'out'
            out.mkdir()
            source = {'timeline': {'fps': 30, 'sample_rate': 48000}, 'video': [],
                      'game_audio': [], 'voice': [], 'subtitle': [], 'music': []}
            segments = [
                {'media_id': 'm1', 'start': 0., 'end': 1., 'narration': '第一段'},
                {'media_id': 'm2', 'start': 1., 'end': 2., 'narration': '第二段'},
            ]
            snapshot = {'script_id': 'scr_3', 'version': 2, 'visible_set_sha': 'sha',
                        'sources': {'m1': 'shared.mp4', 'm2': './shared.mp4'},
                        'workbench': {'tts_enabled': False, 'subtitles_enabled': False,
                                      'document': {'paragraphs': [{}, {}]},
                                      'segments': segments}}
            ctx = StageContext(source, root, out, Tools(), script_snapshot=snapshot, delivery_root=root)
            narrate(ctx)
            packaged_edl = json.loads((out/'edl.json').read_text(encoding='utf-8'))
            manifest = json.loads((out/'delivery-manifest.json').read_text(encoding='utf-8'))
            self.assertEqual([c['src'] for c in packaged_edl['video']], ['script-sources/0.mp4', 'script-sources/0.mp4'])
            self.assertEqual([c['src'] for c in packaged_edl['game_audio']], ['script-sources/0.mp4', 'script-sources/0.mp4'])
            video_artifacts = [a for a in manifest['artifacts'] if a['path'] == 'script-sources/0.mp4']
            self.assertEqual(len(video_artifacts), 1)
            self.assertEqual(len(list((out/'script-sources').iterdir())), 1)

    def test_transcribe_cleans_partial_wav_on_ffmpeg_failure(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            src = root / 'clip.mp4'
            src.write_bytes(b'not-a-real-mp4')
            out = root / 'transcript.json'
            audio_path = out.with_suffix('.wav')
            def failing_run(args, *a, **kw):
                audio_path.write_bytes(b'partial-wav')
                raise ToolFailure('ffmpeg_failed')
            req = {
                'path': str(src),
                'output': str(out),
                'start': 0.0,
                'end': 2.0,
                'provider': {'adapter': 'faster_whisper', 'model_dir': str(root), 'device': 'cpu', 'compute_type': 'int8'},
            }
            with mock.patch('vac_worker.skill_runtime.run', side_effect=failing_run):
                with self.assertRaises(ToolFailure):
                    transcribe(req)
            self.assertFalse(audio_path.exists(), 'partial wav must be removed when ffmpeg fails')
