"""
Test Argon2 password hashing security
اختبار أمان تشفير كلمات المرور باستخدام Argon2
"""

import pytest
from argon2 import PasswordHasher
from argon2.exceptions import VerifyMismatchError
from secret_admin_panel import SecretAdminPanel
from unittest.mock import (
    MagicMock,
)  # --- التعديل هنا: استيراد الأداة اللازمة للاختبار ---


@pytest.fixture(autouse=True)
def _admin_password(monkeypatch):
    """كلمة مرور الإدارة مطلوبة الآن ولا يوجد افتراضي"""
    monkeypatch.setenv("ADMIN_PANEL_PASSWORD", "unit-test-admin-password")


class TestAdminPasswordRequired:
    """Admin panel must never fall back to a public default password"""

    def test_missing_password_raises(self, monkeypatch):
        from secret_admin_panel import AuthSystem

        monkeypatch.delenv("ADMIN_PANEL_PASSWORD", raising=False)
        with pytest.raises(ValueError):
            AuthSystem()

    def test_empty_password_raises(self, monkeypatch):
        from secret_admin_panel import AuthSystem

        monkeypatch.setenv("ADMIN_PANEL_PASSWORD", "")
        with pytest.raises(ValueError):
            AuthSystem()

    def test_configured_password_verifies(self):
        from secret_admin_panel import AuthSystem

        auth = AuthSystem()
        assert auth.verify("unit-test-admin-password") is True
        assert auth.verify("default-password-for-testing") is False

    def test_render_is_hidden_without_password(self, monkeypatch):
        import secret_admin_panel as sap

        monkeypatch.delenv("ADMIN_PANEL_PASSWORD", raising=False)
        monkeypatch.setenv("ENABLE_ADMIN_PANEL", "true")
        created = []
        monkeypatch.setattr(sap, "SecretAdminPanel", lambda *a, **k: created.append(1))
        sap.render_secret_admin_panel(MagicMock())
        assert created == []


class TestArgon2Security:
    """Test Argon2 password hashing security"""

    def test_argon2_password_hashing(self):
        """Test that Argon2 properly hashes passwords"""
        ph = PasswordHasher()
        password = "test_password_123"

        # Hash the password
        hashed = ph.hash(password)

        # Verify the hash is different from original
        assert hashed != password
        assert len(hashed) > len(password)

        # Verify the password can be verified
        assert ph.verify(hashed, password) is True

        # Verify wrong password fails
        with pytest.raises(VerifyMismatchError):
            ph.verify(hashed, "wrong_password")

    def test_secret_admin_panel_password_hashing(self):
        """Test SecretAdminPanel password hashing with Argon2"""
        # --- التعديل هنا: إنشاء كائن وهمي وتمريره لحل خطأ TypeError ---
        mock_data_store = MagicMock()
        panel = SecretAdminPanel(data_store=mock_data_store)

        # --- التعديل هنا: تصحيح منطق الاختبار ---
        test_password = "admin_secret_123"

        # 1. نقوم بتشفير كلمة مرور جديدة
        hashed = panel.auth.ph.hash(test_password)

        # 2. نقوم بتعيين كلمة المرور المشفرة الجديدة للكائن الذي نختبره
        panel.auth.encrypted_pass = hashed

        # 3. الآن نتأكد من أن عملية التحقق تعمل على الـ hash الصحيح
        assert panel.auth.verify(test_password) is True
        assert panel.auth.verify("wrong_password") is False

    def test_argon2_salt_uniqueness(self):
        """Test that Argon2 generates unique salts for each password"""
        ph = PasswordHasher()
        password = "same_password"

        # Hash the same password multiple times
        hash1 = ph.hash(password)
        hash2 = ph.hash(password)
        hash3 = ph.hash(password)

        # All hashes should be different due to unique salts
        assert hash1 != hash2
        assert hash1 != hash3
        assert hash2 != hash3

        # But all should verify correctly
        assert ph.verify(hash1, password) is True
        assert ph.verify(hash2, password) is True
        assert ph.verify(hash3, password) is True

    def test_argon2_parameters_resist_brute_force(self):
        """
        مقاومة التخمين بتتحدد بمعاملات الـ hasher مش بوقت التنفيذ (الوقت بيختلف من جهاز
        لجهاز وبيخلي الاختبار يفشل عشوائي). بنتأكد إن التطبيق بيستخدم argon2id
        بمعاملات مش أقل من الحد الأدنى الموصى به من OWASP (ذاكرة 19 MiB، مرور مرتين).
        """
        panel = SecretAdminPanel(data_store=MagicMock())
        ph = panel.auth.ph
        assert ph.type.name == "ID"
        assert ph.memory_cost >= 19456
        assert ph.time_cost >= 2
        assert ph.parallelism >= 1
        assert ph.salt_len >= 16

        hashed = ph.hash("weak_password")
        assert hashed.startswith("$argon2id$")
        assert not ph.check_needs_rehash(hashed)

    def test_invalid_hash_handling(self):
        """Test handling of invalid or corrupted hashes"""
        # --- التعديل هنا: إنشاء كائن وهمي وتمريره لحل خطأ TypeError ---
        mock_data_store = MagicMock()
        panel = SecretAdminPanel(data_store=mock_data_store)

        # --- التعديل هنا: تصحيح منطق الاختبار ---
        # نتأكد من أن دالة verify تعيد False بأمان عند التعامل مع hash تالف

        # Test with invalid hash
        panel.auth.encrypted_pass = "invalid_hash"
        assert panel.auth.verify("any_password") is False

        # Test with empty hash
        panel.auth.encrypted_pass = ""
        assert panel.auth.verify("any_password") is False

        # Test with None hash
        panel.auth.encrypted_pass = None
        assert panel.auth.verify("any_password") is False
