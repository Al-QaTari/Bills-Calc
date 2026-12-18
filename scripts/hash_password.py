#!/usr/bin/env python
"""يطبع هاش argon2id لكلمة مرور، لتحفظه في LEDGER_PASSWORD_HASH.

    python scripts/hash_password.py            # بيسأل من غير ما يطبع الكلمة
    python scripts/hash_password.py --stdin    # بيقرا الكلمة من stdin (للأتمتة)

الكلمة نفسها مش بتتخزن في المستودع ولا في الأسرار: السر بقى الهاش، ومقارنة الدخول
بقت على الهاش (site_auth). الهاش آمن إنه يتحفظ في Streamlit Secrets.
"""

from __future__ import annotations

import argparse
import getpass
import sys

PROJECT_DIR = __import__("pathlib").Path(__file__).resolve().parents[1]
if str(PROJECT_DIR) not in sys.path:
    sys.path.insert(0, str(PROJECT_DIR))

import site_auth  # noqa: E402


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description="هاش argon2id لكلمة مرور الموقع.")
    parser.add_argument(
        "--stdin", action="store_true", help="اقرا الكلمة من stdin بدل السؤال"
    )
    args = parser.parse_args(argv)

    password = (
        sys.stdin.readline().rstrip("\n")
        if args.stdin
        else getpass.getpass("كلمة المرور: ")
    )
    if not password:
        print("كلمة المرور فاضية: مفيش هاش.", file=sys.stderr)
        return 2
    print(site_auth.hash_password(password))
    return 0


if __name__ == "__main__":
    sys.exit(main())
