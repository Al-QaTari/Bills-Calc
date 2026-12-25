"""كتابة الموقع لازم تزوّد رقم نسخة السنابشوت في نفس المعاملة (049).

الـ API بيحفظ سنابشوت الحساب في Redis مفتاحه رقم النسخة في جدول
snapshot_generation. أي كتابة بتعدّل بيانات الحساب لازم تحرّك الرقم ده،
وإلا الكاش القديم يفضل يخدم بيانات قديمة. كتابات الـ API بتعمل كده من
api/src/snapshot-generation.ts؛ كتابات الموقع (ledger.py) كانت مابتصلش
الجدول خالص، فالتعديل من الموقع كان بيبان متأخر أو مايبانش.

الاختبارات دي بتشغّل نفس دالة الكتابة بمحرك وهمي بيسجّل كل جملة، فتقدر
تشوف هل الزيادة اتنفذت، على نفس الاتصال، وجوه نفس المعاملة، والا لأ.
"""

import types
from contextlib import contextmanager

import pytest

import ledger

ACCOUNT = "99999999-9999-9999-9999-999999999999"


class _PgError(Exception):
    def __init__(self, pgcode):
        super().__init__(pgcode)
        self.pgcode = pgcode


class _Mappings:
    def __init__(self, row):
        self._row = row

    def first(self):
        return self._row


class _FakeResult:
    inserted_primary_key = [1]

    def __init__(self, rowcount=1, row=None):
        self.rowcount = rowcount
        self._row = row

    def scalar(self):
        return 0

    def first(self):
        return self._row

    def mappings(self):
        return _Mappings(self._row)


class _FakeConn:
    def __init__(self, engine):
        self.engine = engine

    def execute(self, stmt, params=None):
        sql = stmt if isinstance(stmt, str) else str(stmt)
        self.engine.calls.append(
            {
                "kind": "execute",
                "sql": sql,
                "params": params,
                "in_tx": self.engine.in_tx,
            }
        )
        if "snapshot_generation_bump" in sql and self.engine.bump_error is not None:
            raise self.engine.bump_error
        return _FakeResult(rowcount=self.engine.rowcount)

    @contextmanager
    def begin_nested(self):
        self.engine.calls.append({"kind": "savepoint", "in_tx": self.engine.in_tx})
        try:
            yield
        except Exception:
            self.engine.calls.append({"kind": "rollback_to_savepoint"})
            raise
        else:
            self.engine.calls.append({"kind": "release_savepoint"})


class _FakeEngine:
    """محرك وهمي: بيسجّل الجمل وبيتحكم في أخطاء زيادة الرقم."""

    def __init__(self, dialect="postgresql", bump_error=None, rowcount=1):
        self.dialect = types.SimpleNamespace(name=dialect)
        self.bump_error = bump_error
        self.rowcount = rowcount
        self.calls = []
        self.in_tx = False

    @contextmanager
    def begin(self):
        self.in_tx = True
        try:
            yield _FakeConn(self)
        finally:
            self.in_tx = False


def _ledger(engine):
    obj = ledger.LedgerStore.__new__(ledger.LedgerStore)
    obj.engine = engine
    obj.account_id = ACCOUNT
    return obj


def _bump_calls(engine):
    return [
        c for c in engine.calls if "snapshot_generation_bump" in (c.get("sql") or "")
    ]


def test_a_ledger_write_bumps_the_snapshot_generation_in_the_same_transaction():
    engine = _FakeEngine()
    _ledger(engine).update_row(1, {"face_value": 5000})

    bumps = _bump_calls(engine)
    assert len(bumps) == 1, "الكتابة لازم تحرّك رقم نسخة السنابشوت مرة واحدة"
    assert bumps[0]["params"] == {"id": ACCOUNT}
    assert bumps[0]["in_tx"] is True, "الزيادة لازم تكون جوه نفس معاملة الكتابة"


def test_an_insert_and_a_soft_delete_also_bump():
    engine = _FakeEngine()
    _ledger(engine).add({"face_value": 1000})
    assert len(_bump_calls(engine)) == 1

    engine = _FakeEngine()
    _ledger(engine).delete_row(1)
    assert len(_bump_calls(engine)) == 1


def test_a_write_that_fails_does_not_bump():
    engine = _FakeEngine(rowcount=0)
    # update_row على صف مش موجود بيرفع RowNotFound قبل أي commit
    with pytest.raises(ledger.RowNotFound):
        _ledger(engine).update_row(1, {"face_value": 1}, expected_version=3)
    assert _bump_calls(engine) == []


def test_a_database_without_049_still_saves_the_write():
    engine = _FakeEngine(bump_error=_PgError("42883"))
    _ledger(engine).update_row(1, {"face_value": 5000})

    kinds = [c["kind"] for c in engine.calls]
    assert "rollback_to_savepoint" in kinds, "التخطي لازم يرجّع الـ savepoint"
    assert "release_savepoint" not in kinds
    assert any("UPDATE" in (c.get("sql") or "").upper() for c in engine.calls)


def test_a_real_bump_error_rolls_the_write_back():
    engine = _FakeEngine(bump_error=_PgError("42501"))
    with pytest.raises(_PgError):
        _ledger(engine).update_row(1, {"face_value": 5000})


def test_the_local_sqlite_copy_does_not_try_to_bump():
    engine = _FakeEngine(dialect="sqlite")
    _ledger(engine).update_row(1, {"face_value": 5000})
    assert _bump_calls(engine) == []
