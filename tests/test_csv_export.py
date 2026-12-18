"""CSV الموقع: القيمة اللي بتبدأ بمسافات بعدين = كانت بتعدي حارس الصيغ.

البند A-18 في ملف المشاكل النهائي (2026-12-17) اتقرا بطريقتين: تنسيق خلايا، أو حقن
صيغ. تصدير الخادم اتحسم عند وكيل الـAPI (مفيش خلل). الموقع ليه تصدير CSV خاص بيه
(`ledger.rows_to_csv` و`report_to_csv`)، والفحص على السطور الفعلية لقى خللًا واحدًا:
`_csv_safe` كان بيفحص أول حرف بس، فقيمة زي «  =cmd|...» بتوصل من غير `'`، وبعض
برامج الاستيراد بتقص المسافات قبل ما تقرا المعادلة.

الاختبارات دي بتثبت الحارس على الشكلين: النص المباشر، والنص المسبوق بمسافات.
"""

from __future__ import annotations

import csv
import io

import ledger


def _row(**extra):
    row = {column: None for column in ledger._LEDGER_COLS}
    row.update(
        id=1,
        created_on="2026-01-01",
        face_value=100000.0,
        tenor_days=91,
        confirmed_fields="",
        version=1,
    )
    row.update(extra)
    return row


def _cell(value):
    text = ledger.rows_to_csv([_row(note=value)])
    rows = list(csv.reader(io.StringIO(text)))
    note_index = ledger._LEDGER_COLS.index("note")
    return rows[1][note_index]


def test_a_formula_is_guarded():
    assert _cell("=1+1") == "'=1+1"


def test_a_formula_behind_spaces_is_guarded_too():
    assert _cell("  =cmd|' /C calc'!A0") == "'  =cmd|' /C calc'!A0"


def test_a_plain_note_is_untouched():
    assert _cell("ملاحظة عادية") == "ملاحظة عادية"
    assert _cell("  مسافات في الأول") == "  مسافات في الأول"


def test_numbers_are_never_quoted():
    assert _cell(None) == ""
    assert ledger._csv_safe(100000.0) == 100000.0
    assert ledger._csv_safe(-5) == -5


def test_the_annual_report_csv_has_no_free_text_column():
    """تقرير السنة أرقام وعناوين ثابتة بس، مفيش خانة نص حر تدخل منها صيغة."""
    report = ledger.AnnualReport(
        year=2026,
        half=None,
        realized_rows=[],
        count=0,
        entered=[],
        gross=0.0,
        tax=0.0,
        fees=0.0,
        net=0.0,
        open_from_year=0,
        open_expected_net=0.0,
        realized_missing_numbers=0,
    )
    rows = list(csv.reader(io.StringIO(ledger.report_to_csv(report))))
    assert rows[0] == [
        "no",
        "tenor_days",
        "face_value",
        "credit_date",
        "gross",
        "tax",
        "fees",
        "net",
    ]
    assert rows[-1][0].startswith("total ")
