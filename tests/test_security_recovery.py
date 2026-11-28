import pytest
from unittest.mock import patch
import pandas as pd
from db_manager import SQLiteDBManager
from sqlalchemy.exc import OperationalError  # استيراد الخطأ الصحيح من SQLAlchemy

# اختبارات الأمان واسترجاع البيانات


def test_sql_injection_protection():
    """
    اختبار الحماية من حقن SQL: نخزّن نص حقن كقيمة عادية، والجدول لازم يفضل سليم
    والنص يرجع زي ما هو بالظبط (يعني اتعامل معاه كبيانات مش كأمر).
    """
    import constants as C
    from sqlalchemy import text

    payload = "x'); DROP TABLE " + C.TABLE_NAME + "; --"
    db_manager = SQLiteDBManager(":memory:")
    df = pd.DataFrame(
        {
            C.DATE_COLUMN_NAME: [pd.to_datetime("2025-01-05")],
            C.TENOR_COLUMN_NAME: [91],
            C.YIELD_COLUMN_NAME: [25.0],
            C.SESSION_DATE_COLUMN_NAME: [payload],
        }
    )
    db_manager.save_data(df)

    with db_manager.engine.connect() as conn:
        count = conn.execute(text(f'SELECT COUNT(*) FROM "{C.TABLE_NAME}"')).scalar()
    assert count == 1  # الجدول لسه موجود وفيه الصف

    stored = db_manager.load_all_historical_data()
    assert stored[C.SESSION_DATE_COLUMN_NAME].tolist() == [payload]


def test_input_validation():
    """
    اختبار التحقق من صحة المدخلات قبل معالجتها.
    """
    # هذا الاختبار لا يعتمد على قاعدة البيانات ويعمل كما هو
    from factories import InputModelFactory
    from pydantic import ValidationError

    # حالة 1: قيمة سالبة للقيمة الاسمية
    with pytest.raises(ValidationError):
        InputModelFactory.create_primary_yield_input(
            {"face_value": -1000, "yield_rate": 20.0, "tenor": 364, "tax_rate": 15.0}
        )

    # حالة 2: عائد سالب
    with pytest.raises(ValidationError):
        InputModelFactory.create_primary_yield_input(
            {"face_value": 100000, "yield_rate": -5.0, "tenor": 364, "tax_rate": 15.0}
        )

    # حالة 3: أجل غير صالح
    with pytest.raises(ValidationError):
        InputModelFactory.create_primary_yield_input(
            {"face_value": 100000, "yield_rate": 20.0, "tenor": 0, "tax_rate": 15.0}
        )


def test_database_connection_error_recovery():
    """
    اختبار قدرة النظام على التعافي من أخطاء الاتصال بقاعدة البيانات.
    """
    # إنشاء مدير قاعدة بيانات يعمل بشكل طبيعي في الذاكرة
    db_manager = SQLiteDBManager(":memory:")

    # محاكاة فشل الاتصال من خلال محرك SQLAlchemy
    # نجعل محاولة الاتصال تطلق خطأً
    with patch.object(
        db_manager.engine,
        "connect",
        side_effect=OperationalError("unable to open database file", {}, None),
    ):
        # استدعاء الدالة التي يجب أن تتعافى من الخطأ
        result = db_manager.load_all_historical_data()

        # التحقق من أن الدالة تعافت وأعادت إطار بيانات فارغًا بدلاً من الانهيار
        assert isinstance(result, pd.DataFrame)
        assert result.empty
