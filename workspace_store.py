"""Supabase Auth/PostgREST and a self-contained SQLite development store."""

from contextlib import contextmanager
from dataclasses import dataclass
import json
import os
from pathlib import Path
import sqlite3
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen
from uuid import uuid4

from werkzeug.security import check_password_hash, generate_password_hash


class StoreError(Exception):
    def __init__(self, message, status=400):
        super().__init__(message)
        self.status = status


@dataclass(frozen=True)
class Account:
    id: str
    email: str
    role: str
    name: str


class SupabaseStore:
    mode = "supabase"

    def __init__(self, url, key):
        self.url = url.rstrip("/")
        self.key = key

    def call(self, path, method="GET", data=None, token=None):
        headers = {"apikey": self.key, "Content-Type": "application/json"}
        if token:
            headers["Authorization"] = "Bearer " + token
        request = Request(self.url + path, None if data is None else json.dumps(data).encode(),
                          headers, method=method)
        try:
            with urlopen(request, timeout=8) as response:
                result = response.read()
                return json.loads(result) if result else None
        except HTTPError as error:
            if path.startswith("/auth/"):
                message = "Check your login details or confirm your email first."
                if method == "GET":
                    message = "Your session expired. Sign in again."
                raise StoreError(message, 401 if error.code in (400, 401, 403) else error.code) from error
            raise StoreError("The workspace database rejected the request. Check the schema and account permissions.", 502) from error
        except (URLError, OSError, ValueError) as error:
            raise StoreError("The workspace database is temporarily unavailable.", 503) from error

    def signup(self, email, password, name, role):
        response = self.call("/auth/v1/signup", "POST", {
            "email": email, "password": password, "data": {"display_name": name, "role": role},
        })
        return self.credentials(response) if response.get("access_token") else None

    def login(self, email, password):
        response = self.call("/auth/v1/token?grant_type=password", "POST", {
            "email": email, "password": password,
        })
        return self.credentials(response)

    @staticmethod
    def credentials(response):
        return {"access": response["access_token"], "refresh": response["refresh_token"]}

    def refresh(self, refresh_token):
        return self.credentials(self.call("/auth/v1/token?grant_type=refresh_token", "POST", {
            "refresh_token": refresh_token,
        }))

    def account(self, token):
        if not token:
            return None
        user = self.call("/auth/v1/user", token=token)
        profiles = self.call("/rest/v1/profiles?select=id,display_name,role", token=token)
        if len(profiles) != 1 or not user.get("email_confirmed_at"):
            raise StoreError("Confirm your email before opening a workspace.", 401)
        profile = profiles[0]
        return Account(profile["id"], user["email"].lower(), profile["role"], profile["display_name"])

    def load(self, account, token):
        rows = self.call("/rest/v1/workspaces?select=payload", token=token)
        assignments = self.call(
            "/rest/v1/assignments?select=id,payload,created_at&order=created_at.desc", token=token
        )
        return {"workspace": rows[0]["payload"] if rows else None, "assignments": assignments}

    def save(self, account, token, payload, assignments=None):
        self.call("/rest/v1/rpc/save_routeplan_workspace", "POST", {
            "workspace_payload": payload, "dispatched_routes": assignments,
        }, token)

    def logout(self, token):
        if token:
            self.call("/auth/v1/logout?scope=local", "POST", token=token)


class LocalStore:
    mode = "local"

    def __init__(self, path):
        self.path = Path(path)

    @contextmanager
    def connection(self):
        self.path.parent.mkdir(parents=True, exist_ok=True)
        db = sqlite3.connect(self.path)
        db.row_factory = sqlite3.Row
        try:
            db.executescript("""
                create table if not exists accounts(
                    id text primary key, email text unique not null, name text not null,
                    role text not null, password text not null);
                create table if not exists sessions(
                    token text primary key, account_id text not null, expires integer not null);
                create table if not exists workspaces(
                    owner text primary key, payload text not null);
                create table if not exists assignments(
                    owner text not null, driver_email text not null, payload text not null,
                    created_at text not null default current_timestamp);
                create index if not exists assignments_driver on assignments(driver_email);
            """)
            with db:
                yield db
        finally:
            db.close()

    def signup(self, email, password, name, role):
        with self.connection() as db:
            try:
                db.execute("insert into accounts values (?, ?, ?, ?, ?)",
                           (uuid4().hex, email, name, role, generate_password_hash(password)))
            except sqlite3.IntegrityError as error:
                raise StoreError("This account already exists. Sign in instead.", 409) from error
        return self.login(email, password)

    def login(self, email, password):
        with self.connection() as db:
            user = db.execute("select * from accounts where email=?", (email,)).fetchone()
            if not user or not check_password_hash(user["password"], password):
                raise StoreError("Incorrect email or password.", 401)
            token = uuid4().hex + uuid4().hex
            db.execute("delete from sessions where expires <= unixepoch()")
            db.execute("insert into sessions values (?, ?, unixepoch()+28800)", (token, user["id"]))
            return token

    def logout(self, token):
        with self.connection() as db:
            db.execute("delete from sessions where token=?", (token,))

    def account(self, token):
        if not token:
            return None
        with self.connection() as db:
            row = db.execute("""
                select a.id, a.email, a.role, a.name from accounts a join sessions s
                on s.account_id = a.id where s.token=? and s.expires > unixepoch()
            """, (token,)).fetchone()
        return Account(**dict(row)) if row else None

    def load(self, account, token):
        with self.connection() as db:
            row = db.execute("select payload from workspaces where owner=?", (account.id,)).fetchone()
            routes = db.execute("""
                select payload, created_at from assignments where driver_email=?
                order by created_at desc, rowid
            """, (account.email,)).fetchall() if account.role == "courier" else []
        return {"workspace": json.loads(row["payload"]) if row else None,
                "assignments": [{"payload": json.loads(route["payload"]), "created_at": route["created_at"]}
                                for route in routes]}

    def save(self, account, token, payload, assignments=None):
        with self.connection() as db:
            db.execute("""
                insert into workspaces values (?, ?)
                on conflict(owner) do update set payload=excluded.payload
            """, (account.id, json.dumps(payload)))
            if assignments is not None:
                db.execute("delete from assignments where owner=?", (account.id,))
                db.executemany("insert into assignments(owner, driver_email, payload) values (?, ?, ?)", [
                    (account.id, route["driver_email"], json.dumps(route)) for route in assignments
                ])


def make_store():
    url, key = os.environ.get("SUPABASE_URL"), os.environ.get("SUPABASE_PUBLISHABLE_KEY")
    if url and key:
        if not os.environ.get("ROUTEPLAN_SECRET_KEY"):
            raise StoreError("Set ROUTEPLAN_SECRET_KEY to a stable secret before enabling Supabase.", 503)
        return SupabaseStore(url, key)
    if url or key:
        raise StoreError("Configure both the Supabase URL and publishable key.", 503)
    if os.environ.get("VERCEL") and os.environ.get("ROUTEPLAN_LOCAL_DEMO") != "1":
        raise StoreError("Connect Supabase to enable accounts on this deployment.", 503)
    path = os.environ.get("ROUTEPLAN_SQLITE_PATH")
    return LocalStore(path or ("/tmp/routeplan-local.sqlite3" if os.environ.get("VERCEL")
                               else "instance/routeplan.sqlite3"))
