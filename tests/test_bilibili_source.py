import sys
import unittest
import tempfile
from unittest import mock
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
from bilibili_source import parse_locator, normalize_metadata, normalize_subtitles, stream_formats, platform_error
from video_common import PipelineError


class BilibiliSourceTests(unittest.TestCase):
    def test_part_identity_is_stable_and_different_parts_are_isolated(self):
        first = parse_locator("https://www.bilibili.com/video/BV17YHY6LEPN/?spm_id_from=abc")
        second = parse_locator("https://www.bilibili.com/video/BV17YHY6LEPN/?p=2")
        self.assertEqual(first.asset_id, "BV17YHY6LEPN_p1")
        self.assertNotEqual(first.asset_id, second.asset_id)
        for bad in ["http://www.bilibili.com/video/BV123/", "https://bilibili.com.evil/video/BV123/", "https://www.bilibili.com/video/BV123/?p=0"]:
            with self.assertRaises(PipelineError): parse_locator(bad)

    def test_metadata_uses_selected_cid_and_part_duration_not_total(self):
        info = {"bvid": "BV17YHY6LEPN", "title": "课程", "duration": 300, "pic": "http://i0.hdslb.com/cover.jpg", "owner": {"name": "UP"}, "pages": [
            {"cid": 11, "duration": 100, "part": "第一节"}, {"cid": 22, "duration": 200, "part": "第二节"}]}
        meta = normalize_metadata(info, parse_locator("https://www.bilibili.com/video/BV17YHY6LEPN/?p=2"))
        self.assertEqual(meta["cid"], 22)
        self.assertEqual(meta["duration"], 200)
        self.assertIn("第二节", meta["title"])
        self.assertTrue(meta["thumbnail"].startswith("https://"))
        with self.assertRaises(PipelineError): normalize_metadata(info, parse_locator("https://www.bilibili.com/video/BV17YHY6LEPN/?p=3"))

    def test_subtitles_are_timed_text_not_danmaku(self):
        entries = normalize_subtitles({"body": [{"from": 0, "to": 4, "content": "你好"}, {"from": 0, "to": 4, "content": "你好"}]}, 100)
        self.assertEqual(entries, [{"start": 0.0, "end": 4.0, "text": "你好"}])
        for body in [{"body": [{"from": -1, "to": 4, "content": "坏时间"}]}, {"body": [{"from": 1, "to": 400, "content": "越界"}]}]:
            with self.assertRaises(PipelineError): normalize_subtitles(body, 100)

    def test_streams_enforce_720p_and_reject_non_cdn_urls(self):
        payload = {"dash": {"video": [{"baseUrl": "https://cn.bilivideo.com/720.m4s", "height": 720, "codecs": "avc1"}, {"baseUrl": "https://cn.bilivideo.com/1080.m4s", "height": 1080}], "audio": [{"baseUrl": "https://cn.bilivideo.com/audio.m4s"}]}}
        formats = stream_formats(payload)
        self.assertEqual(len(formats), 1)
        self.assertEqual(formats[0]["height"], 720)
        payload["dash"]["video"][0]["baseUrl"] = "https://127.0.0.1/private"
        with self.assertRaises(PipelineError): stream_formats(payload)

    def test_login_and_rate_limit_do_not_turn_into_no_subtitles(self):
        self.assertEqual(platform_error(-101).code, "BILIBILI_LOGIN_REQUIRED")
        self.assertEqual(platform_error(-352).code, "BILIBILI_RATE_LIMITED")
        self.assertEqual(platform_error(403).code, "BILIBILI_ACCESS_DENIED")

    def test_untrusted_primary_uses_valid_backup_not_private_network(self):
        formats = stream_formats({"dash": {"video": [{"baseUrl": "https://127.0.0.1/private", "backupUrl": ["https://backup.bilivideo.com/frame.m4s"], "height": 480}]}})
        self.assertIn("backup.bilivideo.com", formats[0]["url"])

    def test_material_pipeline_writes_srt_and_cover_without_ytdlp_for_bilibili(self):
        from extract_transcript import main, YtDlp
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            metadata = {"id": "BV17YHY6LEPN_p2", "title": "分P测试", "duration": 100, "channel": "测试", "webpage_url": "https://www.bilibili.com/video/BV17YHY6LEPN/?p=2"}
            rows = [{"start": 0, "end": 3, "text": "开头"}, {"start": 95, "end": 100, "text": "结尾"}]
            cover = root / "cover.jpg"
            cover.write_bytes(b"cover")
            with mock.patch("bilibili_source.load_source", return_value=(metadata, rows, "zh-CN")), mock.patch.object(YtDlp, "run", side_effect=AssertionError("must not use yt-dlp")), mock.patch("extract_transcript.save_visual_assets", return_value=(cover, [], [])):
                self.assertEqual(main([metadata["webpage_url"], "分P测试.md", "--vault", directory, "--no-cookies"]), 0)
            text = (root / "YouTube video/分P测试.md").read_text(encoding="utf-8")
            self.assertIn("subtitle:bilibili", text)
            self.assertIn("?p=2", text)
            self.assertTrue((root / "YouTube video/transcripts/分P测试.srt").exists())

    def test_bilibili_frame_resolution_uses_native_api(self):
        from extract_frames import resolve_metadata
        from video_common import Deadline
        runner = mock.Mock()
        runner.run.side_effect = AssertionError("must not use yt-dlp")
        with mock.patch("bilibili_source.load_source", return_value=({"id": "BV17YHY6LEPN_p2"}, [], "und")) as native:
            metadata = resolve_metadata(runner, "https://www.bilibili.com/video/BV17YHY6LEPN/?p=2", None, Deadline(60))
        self.assertEqual(metadata["id"], "BV17YHY6LEPN_p2")
        self.assertTrue(native.call_args.kwargs["streams"])


if __name__ == "__main__": unittest.main()
