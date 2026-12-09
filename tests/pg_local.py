"""بوابة قاعدة الاختبار: محلية بس.

الاختبارات اللي بتكتب أو بتمسح جداول (test_postgre_integration، واختبار VACUUM في
test_storage_safeguards) كانت بتتخطى لمجرد إن POSTGRES_URI مضبوط، من غير ما تسأل
هو فين. وpostgres_manager.py بينادي load_dotenv() وقت الاستيراد، فأي ملف .env فيه
رابط الإنتاج كان بيعدّي البوابة حتى لو المتغير مش موجود في الشل أصلًا (مراجعة 2026-12-09).

دلوقتي الشرط الوحيد هو إن الرابط نفسه محلي. أي رابط تاني (Neon أو أي مضيف بعيد)
بيتخطى ببرسالة بتقول السبب، فالاختبار مستحيل يمسح بيانات حقيقية.
"""

from __future__ import annotations

import os
import re

# المضيف المحلي بس. [::1] لعنوان IPv6، و::1 من غير أقواس.
_LOCAL_HOST = re.compile(r"@(?:localhost|127\.0\.0\.1|\[::1\]|::1)[:/]", re.IGNORECASE)


def is_local_uri(uri) -> bool:
    """True لو الرابط بيشاور على قاعدة محلية (localhost أو 127.0.0.1 أو ::1)."""
    return bool(uri) and _LOCAL_HOST.search(str(uri)) is not None


def local_pg_uri(env=None):
    """POSTGRES_URI لو كان محلي، وإلا None."""
    source = os.environ if env is None else env
    uri = (source.get("POSTGRES_URI") or "").strip()
    return uri if is_local_uri(uri) else None
