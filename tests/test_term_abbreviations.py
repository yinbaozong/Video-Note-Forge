import sys
import unittest
from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
from validate_note import terminology_errors

class AbbreviationTests(unittest.TestCase):
    def table(self, abbreviation="VLA", full="Vision-Language-Action"):
        return f"| 中文术语 | 缩写 | English Full Name | 中文解释 |\n|---|---|---|---|\n| 视觉语言动作模型 | {abbreviation} | {full} | 将视觉语言与动作相结合的模型。 |"
    def test_full_name_and_abbreviation_are_both_preserved(self):
        self.assertEqual(terminology_errors(self.table(), require_abbreviations=True), [])
    def test_known_abbreviation_cannot_be_omitted(self):
        self.assertIn("TERM_ABBREVIATION_MISSING", {e["code"] for e in terminology_errors(self.table("—"), require_abbreviations=True)})
    def test_abbreviation_does_not_replace_full_name(self):
        self.assertIn("TERM_ENGLISH_FULL_NAME_MISSING", {e["code"] for e in terminology_errors(self.table(full="VLA"), require_abbreviations=True)})
    def test_unabbreviated_terms_do_not_require_invented_acronyms(self):
        self.assertEqual(terminology_errors(self.table("—", "Encoder"), require_abbreviations=True), [])
    def test_old_three_column_notes_remain_compatible(self):
        old="| 中文术语 | 英文全称 | 中文解释 |\n|---|---|---|\n| 编码器 | Encoder | 读取位置的传感器。 |"
        self.assertEqual(terminology_errors(old), [])
        self.assertIn("TERM_ABBREVIATION_COLUMN_MISSING", {e["code"] for e in terminology_errors(old, require_abbreviations=True)})
