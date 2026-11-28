"""Unit tests for the DeepSeek cloud ASR fallback."""

from __future__ import annotations

import io
import json
import sys
import tempfile
import unittest
import urllib.error
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))

import cloud_asr  # noqa: E402
from video_common import PipelineError  # noqa: E402


class EndpointTests(unittest.TestCase):
    def test_deepseek_base_builds_tool_url(self) -> None:
        with mock.patch.dict("os.environ", {"DEEPSEEK_ASR_URL": ""}):
            self.assertEqual(
                cloud_asr.asr_endpoint("https://api.deepseek.com"),
                "https://api.deepseek.com/v1/tools/asr",
            )
            self.assertEqual(
                cloud_asr.asr_endpoint("https://api.deepseek.com/v1"),
                "https://api.deepseek.com/v1/tools/asr",
            )

    def test_non_deepseek_base_is_rejected(self) -> None:
        with mock.patch.dict("os.environ", {"DEEPSEEK_ASR_URL": ""}):
            with self.assertRaises(PipelineError) as caught:
                cloud_asr.asr_endpoint("https://api.openai.com/v1")
            self.assertEqual(caught.exception.code, "ASR_CLOUD_UNSUPPORTED_BASE")

    def test_explicit_url_override(self) -> None:
        with mock.patch.dict("os.environ", {"DEEPSEEK_ASR_URL": "http://127.0.0.1:9999/asr"}):
            self.assertEqual(cloud_asr.asr_endpoint(None), "http://127.0.0.1:9999/asr")

    def test_missing_key_has_actionable_code(self) -> None:
        with mock.patch.dict("os.environ", {"DEEPSEEK_API_KEY": ""}):
            with self.assertRaises(PipelineError) as caught:
                cloud_asr.read_api_key()
            self.assertEqual(caught.exception.code, "ASR_CLOUD_KEY_MISSING")


class SlicePlanningTests(unittest.TestCase):
    def test_silences_are_preferred_and_cover_full_duration(self) -> None:
        ranges = cloud_asr.plan_slices(300.0, [108.2, 214.7, 290.0])
        self.assertEqual(ranges[0][0], 0.0)
        self.assertEqual(ranges[-1][1], 300.0)
        for start, end in ranges:
            self.assertLess(end - start, 111.0)
            self.assertGreater(end, start)
        for earlier, later in zip(ranges, ranges[1:]):
            self.assertEqual(earlier[1], later[0])
        self.assertIn((0.0, 108.2), ranges)

    def test_hard_cut_when_no_silence(self) -> None:
        ranges = cloud_asr.plan_slices(305.0, [])
        self.assertEqual([(round(s, 1), round(e, 1)) for s, e in ranges], [(0.0, 110.0), (110.0, 220.0), (220.0, 305.0)])

    def test_short_audio_is_one_slice(self) -> None:
        self.assertEqual(cloud_asr.plan_slices(12.5, [6.0]), [(0.0, 12.5)])

    def test_zero_duration_makes_no_slices(self) -> None:
        self.assertEqual(cloud_asr.plan_slices(0, []), [])


class TimelineTests(unittest.TestCase):
    def test_sentence_split_handles_chinese_and_english(self) -> None:
        parts = cloud_asr.split_sentences("第一句话讲定位。第二句话讲三维重建。A short one. Next part.")
        self.assertEqual(len(parts), 4)
        self.assertTrue(parts[0].endswith("。"))

    def test_decimal_point_is_not_a_sentence_boundary(self) -> None:
        parts = cloud_asr.split_sentences("The value is 3.14 and it matters.")
        self.assertEqual(len(parts), 1)

    def test_aligned_segments_are_monotonic_and_inside_slice(self) -> None:
        slice_ = cloud_asr.AudioSlice(1, 10.0, 120.0, Path("unused.opus"))
        segments = cloud_asr.align_sentences(slice_, "先讲背景。然后讲方法。最后总结结果。")
        self.assertEqual(len(segments), 3)
        self.assertAlmostEqual(segments[0].start, 10.0)
        self.assertGreaterEqual(segments[-1].end, 120.0)
        for earlier, later in zip(segments, segments[1:]):
            self.assertLessEqual(earlier.end, later.start + 0.001)
        for segment in segments:
            self.assertGreater(segment.end, segment.start)

    def test_empty_text_returns_no_segments(self) -> None:
        slice_ = cloud_asr.AudioSlice(1, 0.0, 30.0, Path("unused.opus"))
        self.assertEqual(cloud_asr.align_sentences(slice_, "   "), [])


class RequestTests(unittest.TestCase):
    def _slice(self, tmp: Path) -> cloud_asr.AudioSlice:
        path = tmp / "seg.opus"
        path.write_bytes(b"OggS-fake-audio")
        return cloud_asr.AudioSlice(1, 0.0, 30.0, path)

    def test_multipart_body_contains_file_part(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            body, boundary = cloud_asr._multipart_body(self._slice(Path(tmp)).path)
        self.assertIn(b'name="file"', body)
        self.assertIn(b"audio/ogg", body)
        self.assertIn(b"OggS-fake-audio", body)
        self.assertIn(boundary.encode(), body)

    def test_successful_response_returns_text(self) -> None:
        payload = json.dumps({"request_id": "r1", "text": "  识别结果  ", "duration_ms": 3000}).encode()
        response = mock.MagicMock()
        response.read.return_value = payload
        response.__enter__.return_value = response
        with tempfile.TemporaryDirectory() as tmp, mock.patch.object(cloud_asr.urllib.request, "urlopen", return_value=response) as opened:
            text = cloud_asr.request_transcription("https://api.deepseek.com/v1/tools/asr", "key", self._slice(Path(tmp)), 30)
            request = opened.call_args.args[0]
        self.assertEqual(text, "识别结果")
        self.assertEqual(request.get_header("Authorization"), "Bearer key")
        self.assertTrue(request.get_header("Content-type").startswith("multipart/form-data"))

    def test_rejected_key_is_not_retried(self) -> None:
        error = urllib.error.HTTPError("url", 401, "Unauthorized", {}, io.BytesIO(b"bad key"))
        with tempfile.TemporaryDirectory() as tmp, mock.patch.object(cloud_asr.urllib.request, "urlopen", side_effect=error):
            with self.assertRaises(PipelineError) as caught:
                cloud_asr.request_transcription("https://api.deepseek.com/v1/tools/asr", "key", self._slice(Path(tmp)), 30)
        self.assertEqual(caught.exception.code, "ASR_CLOUD_KEY_REJECTED")

    def test_service_busy_is_transient(self) -> None:
        error = urllib.error.HTTPError("url", 503, "Busy", {}, io.BytesIO(b"busy"))
        with tempfile.TemporaryDirectory() as tmp, mock.patch.object(cloud_asr.urllib.request, "urlopen", side_effect=error):
            with self.assertRaises(cloud_asr.TransientASRError):
                cloud_asr.request_transcription("https://api.deepseek.com/v1/tools/asr", "key", self._slice(Path(tmp)), 30)


class CloudPipelineTests(unittest.TestCase):
    def test_transcribe_cloud_assembles_timeline_and_cleans_slices(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            work = Path(tmp)
            audio = work / "audio.webm"
            audio.write_bytes(b"fake")
            slices = [cloud_asr.AudioSlice(i, (i - 1) * 100.0, min(i * 100.0, 250.0), work / f"s{i}.opus") for i in (1, 2, 3)]
            for item in slices:
                item.path.write_bytes(b"audio")
            replies = {1: "第一段讲背景。第二段讲方法。", 2: "第三段讲实验。", 3: "最后总结。"}
            progress: list[tuple[str, int, int]] = []
            with mock.patch.dict("os.environ", {"DEEPSEEK_API_KEY": "test-key", "DEEPSEEK_API_BASE": "https://api.deepseek.com"}), \
                 mock.patch.object(cloud_asr, "analyze_audio", return_value=([], 250.0)), \
                 mock.patch.object(cloud_asr, "export_slices", return_value=slices), \
                 mock.patch.object(cloud_asr, "request_transcription", side_effect=lambda endpoint, key, slice_, timeout: replies[slice_.index]):
                segments, source = cloud_asr.transcribe_cloud(
                    audio, ffmpeg="ffmpeg", work_dir=work, duration=250.0,
                    deadline=None, concurrency=2,
                    progress=lambda message, current, total: progress.append((message, current, total)),
                )
            self.assertEqual(source, "asr:deepseek-cloud:auto")
            self.assertTrue(segments)
            self.assertAlmostEqual(segments[0].start, 0.0)
            self.assertGreaterEqual(segments[-1].end, 250.0)
            for earlier, later in zip(segments, segments[1:]):
                self.assertLessEqual(earlier.start, later.start)
            for item in slices:
                self.assertFalse(item.path.exists())
            self.assertTrue(any("3/3" in message for message, _, _ in progress))

    def test_long_video_skips_silence_detection(self) -> None:
        with tempfile.TemporaryDirectory() as tmp, mock.patch.dict("os.environ", {"DEEPSEEK_API_KEY": "test-key"}), \
             mock.patch.object(cloud_asr, "analyze_audio", return_value=([], 0.0)) as analyze, \
             mock.patch.object(cloud_asr, "export_slices", return_value=[]) as export, \
             mock.patch.object(cloud_asr, "plan_slices", return_value=[]):
            with self.assertRaises(PipelineError) as caught:
                cloud_asr.transcribe_cloud(Path(tmp) / "a.m4a", ffmpeg="ffmpeg", work_dir=Path(tmp), duration=5606.0)
            analyze.assert_not_called()
            export.assert_called_once()
        self.assertEqual(caught.exception.code, "ASR_CLOUD_EMPTY")

    def test_unknown_duration_stops_early(self) -> None:
        with tempfile.TemporaryDirectory() as tmp, mock.patch.dict("os.environ", {"DEEPSEEK_API_KEY": "test-key"}), \
             mock.patch.object(cloud_asr, "analyze_audio", return_value=([], 0.0)):
            with self.assertRaises(PipelineError) as caught:
                cloud_asr.transcribe_cloud(Path(tmp) / "a.webm", ffmpeg="ffmpeg", work_dir=Path(tmp))
        self.assertEqual(caught.exception.code, "ASR_AUDIO_DURATION_UNKNOWN")


if __name__ == "__main__":
    unittest.main()
