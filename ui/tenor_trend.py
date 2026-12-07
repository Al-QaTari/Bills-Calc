"""
سطر التغيّر في بطاقات الآجال: مقارنة عائد الأجل بالعطاء السابق لنفس الأجل.

المستثمر في أذون الخزانة بيكسب من العائد، فالعائد الأعلى أحسن ليه:
الزيادة أخضر، النقصان أحمر، بدون تغيير رمادي، ومفيش عطاء سابق رمادي كذلك.

الدوال هنا صافية (مفيش Streamlit ولا قاعدة بيانات) عشان تتختبر لوحدها.
"""

from typing import Dict, Optional, Tuple

import pandas as pd

import constants as C

# نفس ألوان الشريط المعتمدة (أخضر/أحمر) والرمادي المستخدم في الشريط كذلك
CHANGE_BASE_CLASS = "tenor-card-change"
CHANGE_UP_CLASS = "tenor-card-change--up"
CHANGE_DOWN_CLASS = "tenor-card-change--down"
CHANGE_FLAT_CLASS = "tenor-card-change--flat"
CHANGE_NONE_CLASS = "tenor-card-change--none"

FLAT_TEXT = "= بدون تغيير"
NO_PREVIOUS_TEXT = "— لا يوجد عطاء سابق"
COMPARED_TO = "عن العطاء السابق"

# أقل من نص نقطة مئوية يعتبر "بدون تغيير" (تجنّب فروق التقريب)
_EPSILON = 0.0005


def _session_dates(series: pd.Series) -> pd.Series:
    """تواريخ الجلسات نص يوم/شهر/سنة، فبتتقري بتنسيق صريح مش باستنتاج pandas."""
    return pd.to_datetime(series, format="%d/%m/%Y", errors="coerce")


def change_vs_previous(
    current_df: pd.DataFrame, hist_df: Optional[pd.DataFrame]
) -> Dict[int, Optional[float]]:
    """
    فرق العائد عن العطاء السابق لكل أجل.

    Args:
        current_df: صفوف العطاء المعروض (أجل، عائد، تاريخ جلسة).
        hist_df: كل تاريخ العطاءات (نفس الأعمدة) أو None/فاضي.

    Returns:
        {tenor: delta} والدلتا None لو مفيش عطاء سابق لنفس الأجل،
        أو لو تاريخ الجلسة الحالية مش معروف.
    """
    if current_df is None or current_df.empty:
        return {}
    needed = (C.TENOR_COLUMN_NAME, C.YIELD_COLUMN_NAME, C.SESSION_DATE_COLUMN_NAME)
    if any(col not in current_df.columns for col in needed):
        return {}

    hist = hist_df if hist_df is not None else pd.DataFrame()
    if not hist.empty and any(col not in hist.columns for col in needed):
        hist = pd.DataFrame()
    if not hist.empty:
        hist = hist.copy()
        hist["_dt"] = _session_dates(hist[C.SESSION_DATE_COLUMN_NAME])
        hist[C.YIELD_COLUMN_NAME] = pd.to_numeric(
            hist[C.YIELD_COLUMN_NAME], errors="coerce"
        )
        hist = hist.dropna(subset=["_dt", C.YIELD_COLUMN_NAME])

    changes: Dict[int, Optional[float]] = {}
    for _, row in current_df.iterrows():
        try:
            tenor = int(row[C.TENOR_COLUMN_NAME])
            current_yield = float(row[C.YIELD_COLUMN_NAME])
        except (TypeError, ValueError, KeyError):
            continue

        current_dt = _session_dates(pd.Series([row[C.SESSION_DATE_COLUMN_NAME]])).iloc[
            0
        ]
        previous: Optional[float] = None
        if not hist.empty and pd.notna(current_dt):
            same_tenor = hist[
                (hist[C.TENOR_COLUMN_NAME] == tenor) & (hist["_dt"] < current_dt)
            ]
            if not same_tenor.empty:
                previous = float(
                    same_tenor.loc[same_tenor["_dt"].idxmax(), C.YIELD_COLUMN_NAME]
                )

        changes[tenor] = (
            None if previous is None else round(current_yield - previous, 3)
        )
    return changes


def change_badge(delta: Optional[float]) -> Tuple[str, str]:
    """
    نص سطر التغيّر وكلاس اللون.

    الزيادة = أخضر (عائد أعلى أحسن للمستثمر)، النقصان = أحمر،
    بدون تغيير أو مفيش عطاء سابق = رمادي.
    """
    if delta is None:
        return NO_PREVIOUS_TEXT, CHANGE_NONE_CLASS
    value = float(delta)
    if value > _EPSILON:
        number = "\u2066+{:.3f}%\u2069".format(value)
        return "▲ {} {}".format(number, COMPARED_TO), CHANGE_UP_CLASS
    if value < -_EPSILON:
        number = "\u2066{:.3f}%\u2069".format(value)
        return "▼ {} {}".format(number, COMPARED_TO), CHANGE_DOWN_CLASS
    return FLAT_TEXT, CHANGE_FLAT_CLASS


def change_line_html(delta: Optional[float]) -> str:
    """سطر التغيّر جاهز للتركيب جوه بطاقة الأجل."""
    text, css_class = change_badge(delta)
    return "<div class='{} {}'>{}</div>".format(CHANGE_BASE_CLASS, css_class, text)
