import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
from extract_transcript import create_markdown
from validate_note import diagram_errors


class WritingV2Tests(unittest.TestCase):
    def test_lists_are_not_diagrams(self):
        self.assertEqual(len(diagram_errors('## 可视化总结\n- 扫描\n## 学习图谱\n- 测量')), 2)

    def test_both_connected_diagrams_pass(self):
        diagram = '\n```mermaid\nflowchart TD\n A["扫描"] --> B["测量"]\n```\n'
        self.assertEqual(diagram_errors('## 可视化总结' + diagram + '## 学习图谱' + diagram), [])
        self.assertEqual(diagram_errors('## 可视化总结：处理流程' + diagram + '## 学习图谱：概念关系' + diagram), [])

    def test_disconnected_diagrams_fail(self):
        diagram = '\n```mermaid\nflowchart TD\n A["扫描"]\n```\n'
        self.assertEqual(len(diagram_errors('## 可视化总结' + diagram + '## 学习图谱' + diagram)), 2)

    def test_material_note_retains_downloaded_cover(self):
        vault = Path("/tmp/test-vault")
        result = create_markdown(
            {"title": "test", "webpage_url": "https://www.youtube.com/watch?v=demo"}, [],
            transcript_source="subtitle:browser", transcript_language="en",
            output_file=vault / "YouTube video/test.md", vault_root=vault,
            cover_path=vault / "YouTube video/assets/demo/cover.jpg", frame_paths=[],
            transcript_path=vault / "YouTube video/transcripts/test.srt", warnings=[],
        )
        self.assertIn('cover: "YouTube video/assets/demo/cover.jpg"', result)


if __name__ == "__main__":
    unittest.main()
