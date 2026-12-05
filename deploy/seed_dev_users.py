#!/usr/bin/env python3
"""Seed dev accounts into the local Docker Postgres (deploy/compose.dev.yml).

Creates admin / mod / james accounts (all @<project-domain>.com) with a shared
dev password. Uses the SAME PBKDF2-SHA256 / 210k-iteration hash format as
Brucecord.Application/Auth/Pbkdf2PasswordHasher.cs:

    pbkdf2$<iterations>$<saltB64>$<hashB64>

Usage:
    python deploy/seed_dev_users.py            # insert missing users
    python deploy/seed_dev_users.py --reset    # re-hash and update existing rows too

Idempotent: ON CONFLICT DO NOTHING (or UPDATE with --reset). Requires the
bruisecord-postgres container to be running and `docker` on PATH.
"""
import argparse
import base64
import hashlib
import secrets
import subprocess
import sys

CONTAINER = "bruisecord-postgres"
DB_USER = "bruisecord"
DB_NAME = "bruisecord"
ITERATIONS = 210_000

# Project password standard: >=10 chars, >=1 capital, >=1 digit, >=1 symbol.
PASSWORD = "Password1!"

USERS = [
    # (username, display name, email)
    ("admin", "Admin", "admin@bruisecord.com"),
    ("mod", "Mod", "mod@bruisecord.com"),
    ("james", "James", "james@bruisecord.com"),
]


def assert_password_standard(pw: str) -> None:
    checks = {
        "min length 10": len(pw) >= 10,
        "capital letter": any(c.isupper() for c in pw),
        "digit": any(c.isdigit() for c in pw),
        "symbol": any(not c.isalnum() for c in pw),
    }
    failed = [k for k, ok in checks.items() if not ok]
    if failed:
        sys.exit(f"Seed password violates the project standard ({', '.join(failed)}).")


def pbkdf2_hash(password: str) -> str:
    salt = secrets.token_bytes(16)
    key = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), salt, ITERATIONS, 32)
    return f"pbkdf2${ITERATIONS}${base64.b64encode(salt).decode()}${base64.b64encode(key).decode()}"


def psql(sql: str) -> None:
    proc = subprocess.run(
        ["docker", "exec", "-i", CONTAINER, "psql", "-U", DB_USER, "-d", DB_NAME, "-v", "ON_ERROR_STOP=1"],
        input=sql.encode("utf-8"),
        capture_output=True,
    )
    if proc.returncode != 0:
        sys.exit(proc.stderr.decode("utf-8", "replace"))
    print(proc.stdout.decode("utf-8", "replace"), end="")


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--reset", action="store_true", help="re-hash and update existing rows")
    args = parser.parse_args()
    assert_password_standard(PASSWORD)

    for username, display, email in USERS:
        hashed = pbkdf2_hash(PASSWORD)
        if args.reset:
            conflict_clause = (
                "DO UPDATE SET\n"
                "  \"DisplayName\" = EXCLUDED.\"DisplayName\",\n"
                "  \"Email\" = EXCLUDED.\"Email\",\n"
                "  \"PasswordHash\" = EXCLUDED.\"PasswordHash\",\n"
                "  \"UpdatedAt\" = now()"
            )
        else:
            conflict_clause = "DO NOTHING"
        # gen_random_uuid() = server-side UUIDv4; CreatedAt/UpdatedAt = now.
        sql = f"""
INSERT INTO \"Users\" (\"Id\", \"Username\", \"DisplayName\", \"Email\", \"PasswordHash\", \"Status\", \"CreatedAt\", \"UpdatedAt\")
VALUES (gen_random_uuid(), '{username}', '{display}', '{email}', '{hashed}', 0, now(), now())
ON CONFLICT (\"Username\") {conflict_clause};
"""
        psql(sql)

    print(f"Seeded {len(USERS)} accounts (password meets the project standard).")
    print("Login with: email or username + the shared dev password.")


if __name__ == "__main__":
    main()
