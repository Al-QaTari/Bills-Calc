"""F6: فشل اتصال واحد مش المفروض يثبّت العملية على SQLite لآخر عمرها."""

import os


def test_one_pg_failure_does_not_pin_sqlite(monkeypatch):
    import db_manager

    monkeypatch.setenv("POSTGRES_URI", "postgresql://postgres@127.0.0.1:5432/postgres")
    calls = {"pg": 0}

    class _FakePG:
        def __init__(self):
            calls["pg"] += 1
            if calls["pg"] == 1:
                raise RuntimeError("Neon كان صاحي مش لسه")

    class _FakeSQLite:
        def __init__(self, filename):
            self.filename = filename

    monkeypatch.setattr(db_manager, "PostgresDBManager", _FakePG)
    monkeypatch.setattr(db_manager, "SQLiteDBManager", _FakeSQLite)
    db_manager.get_db_manager.clear()

    first, name1 = db_manager.get_db_manager("fb.db")
    assert name1 == "SQLite" and isinstance(first, _FakeSQLite)

    second, name2 = db_manager.get_db_manager("fb.db")
    assert name2 == "PostgreSQL"  # المحاولة التانية نجحت، مفيش تثبيت على البديل
    assert isinstance(second, _FakePG)
    assert calls["pg"] == 2


def test_success_is_cached_so_a_rerun_does_not_reconnect(monkeypatch):
    import db_manager

    monkeypatch.setenv("POSTGRES_URI", "postgresql://postgres@127.0.0.1:5432/postgres")
    calls = {"pg": 0}

    class _FakePG:
        def __init__(self):
            calls["pg"] += 1

    monkeypatch.setattr(db_manager, "PostgresDBManager", _FakePG)
    monkeypatch.setattr(db_manager, "SQLiteDBManager", lambda f: object())
    db_manager.get_db_manager.clear()

    assert db_manager.get_db_manager("fb.db")[1] == "PostgreSQL"
    assert db_manager.get_db_manager("fb.db")[1] == "PostgreSQL"
    assert calls["pg"] == 1  # النجاح اتخزن


def test_no_uri_means_sqlite_without_trying_postgres(monkeypatch):
    import db_manager

    monkeypatch.delenv("POSTGRES_URI", raising=False)
    tried = {"pg": 0}

    class _FakePG:
        def __init__(self):
            tried["pg"] += 1

    monkeypatch.setattr(db_manager, "PostgresDBManager", _FakePG)
    monkeypatch.setattr(db_manager, "SQLiteDBManager", lambda f: object())
    db_manager.get_db_manager.clear()

    assert db_manager.get_db_manager("fb.db")[1] == "SQLite"
    assert tried["pg"] == 0
    assert os.environ.get("POSTGRES_URI") is None
