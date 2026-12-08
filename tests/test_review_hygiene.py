"""نظافة صغيرة من المراجعة: روابط بتفتح تاب جديد، وجسم POST لتيليجرام."""

import os

ROOT = os.path.join(os.path.dirname(__file__), "..")


def _src(*parts):
    with open(os.path.join(ROOT, *parts), encoding="utf-8") as f:
        return f.read()


def test_every_blank_link_rel_noopener():
    src = _src("ui", "help_page.py")
    assert 'target="_blank"' in src
    # كل رابط بيفتح تاب جديد لازم يقطع وصوله للصفحة الأصلية
    assert src.count('target="_blank"') == src.count('rel="noopener noreferrer"')
    assert 'target="_blank">' not in src


def test_telegram_health_body_is_urlencoded():
    import sys

    sys.path.insert(0, os.path.join(ROOT, "scripts"))
    import telegram_health as th

    seen = {}

    class _Resp:
        def __enter__(self):
            return self

        def __exit__(self, *a):
            return False

        def read(self):
            return b'{"ok": true}'

    def opener(request, timeout=None):
        seen["data"] = request.data
        return _Resp()

    th._call("sendMessage", "T", {"chat_id": "12&34", "text": "a b"}, opener=opener)
    assert seen["data"] == b"chat_id=12%2634&text=a+b"
