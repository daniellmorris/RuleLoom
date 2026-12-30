#!/usr/bin/env python3
"""Configure and verify a private connection to a RuleLoom orchestrator."""

import argparse
import getpass
from http.cookies import SimpleCookie
import json
import os
from pathlib import Path
import ssl
import subprocess
import sys
import tempfile
from urllib.error import HTTPError, URLError
from urllib.parse import urlsplit
from urllib.request import HTTPRedirectHandler, HTTPSHandler, Request, build_opener


class RefuseRedirects(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def connection_path():
    config_home = Path(os.environ.get("XDG_CONFIG_HOME") or Path.home() / ".config")
    return config_home / "ruleloom" / "connection.json"


def server_url(value):
    url = urlsplit(value.strip())
    if (
        url.scheme not in {"http", "https"}
        or not url.hostname
        or url.username is not None
        or url.password is not None
        or url.query
        or url.fragment
    ):
        raise ValueError("Enter the orchestrator's base URL, without credentials, query, or fragment.")
    if url.scheme == "http" and url.hostname not in {"127.0.0.1", "::1", "localhost"}:
        raise ValueError("Use HTTPS for a server outside loopback.")
    return url.geturl().rstrip("/")


def request(connection, path, data=None):
    url = server_url(connection["url"])
    session = connection.get("session", "")
    headers = {"Accept": "application/json"}
    if session:
        headers["Authorization"] = f"Bearer {session}"
    if connection.get("cloudflare_session"):
        headers["CF-Access-Token"] = connection["cloudflare_session"]
    context = ssl.create_default_context()
    if connection.get("ca_file"):
        context.load_verify_locations(cafile=connection["ca_file"])
    opener = build_opener(RefuseRedirects(), HTTPSHandler(context=context))

    body = None if data is None else json.dumps(data).encode()
    if body is not None:
        headers["Content-Type"] = "application/json"
    request = Request(url + path, headers=headers, data=body)
    with opener.open(request, timeout=20) as response:
        return json.load(response), response.headers


def api_request(connection, path, data=None):
    return request(connection, path, data)[0]


def sign_in(connection, username, password):
    _, headers = request(connection, "/api/auth/login", {
        "username": username,
        "password": password,
    })
    cookies = SimpleCookie()
    for header in headers.get_all("Set-Cookie", []):
        cookies.load(header)
    session = cookies.get("__Host-ruleloom-session")
    if not session or not session.value:
        raise ValueError("RuleLoom did not issue an admin session.")
    connection["session"] = session.value


def cloudflare_sign_in(url):
    if urlsplit(url).scheme != "https":
        raise ValueError("Cloudflare Access requires an HTTPS URL.")
    try:
        subprocess.run(
            ["cloudflared", "access", "login", "--quiet", url],
            timeout=300, check=True,
        )
        result = subprocess.run(
            ["cloudflared", "access", "token", f"--app={url}"],
            stdout=subprocess.PIPE, text=True, timeout=20, check=True,
        )
    except FileNotFoundError as error:
        raise ValueError("Install cloudflared to sign in through Cloudflare Access.") from error
    except (subprocess.CalledProcessError, subprocess.TimeoutExpired) as error:
        raise ValueError("Cloudflare Access sign-in did not complete.") from error
    token = result.stdout.strip()
    parts = token.split(".")
    if len(parts) != 3 or any(not part or not all(c.isascii() and (c.isalnum() or c in "-_") for c in part) for part in parts):
        raise ValueError("Cloudflare Access did not issue a session.")
    return token



def connection_status(connection):
    metadata = api_request(connection, "/api/meta")
    if not isinstance(metadata, dict) or metadata.get("name") != "rule-loom-orchestrator":
        raise ValueError("This URL did not identify itself as a RuleLoom orchestrator.")
    runners = api_request(connection, "/api/runners")
    if not isinstance(runners, list):
        raise ValueError("RuleLoom did not return a runner list.")
    return {
        "connected": True,
        "url": server_url(connection["url"]),
        "runners": [runner["id"] for runner in runners],
    }


def load_connection():
    path = connection_path()
    if not path.is_file():
        raise ValueError("No saved RuleLoom connection. Run the installed ruleloom-connect skill to configure it.")
    if path.stat().st_mode & 0o077:
        raise ValueError("The saved connection must have owner-only permissions.")
    connection = json.loads(path.read_text(encoding="utf-8"))
    if "token" in connection:
        raise ValueError("This connection uses retired token authentication. Run configure to sign in again.")
    return connection


TOOLS = [
    {
        "name": "connection_status",
        "description": "Verify the saved RuleLoom connection and list runner names.",
        "inputSchema": {"type": "object", "properties": {}, "additionalProperties": False},
        "annotations": {"readOnlyHint": True},
    },
    {
        "name": "validate_runner_yaml",
        "description": "Send a supplied runner YAML document to the configured RuleLoom server for validation before upload or deployment.",
        "inputSchema": {
            "type": "object",
            "properties": {"yaml": {"type": "string", "description": "Complete runner YAML document."}},
            "required": ["yaml"],
            "additionalProperties": False,
        },
        "annotations": {"readOnlyHint": True},
    },
]


def dispatch(method, params):
    if method == "initialize":
        version = params.get("protocolVersion")
        return {
            "protocolVersion": version if isinstance(version, str) and version in {"2024-11-05", "2025-03-26", "2025-06-18", "2025-11-25"} else "2025-11-25",
            "capabilities": {"tools": {}},
            "serverInfo": {"name": "ruleloom", "version": "0.2.0"},
        }
    if method == "ping":
        return {}
    if method == "tools/list":
        return {"tools": TOOLS}
    name = params.get("name")
    arguments = params.get("arguments", {})
    if not isinstance(arguments, dict):
        raise ValueError("Tool arguments must be an object.")
    try:
        if name == "connection_status" and not arguments:
            result = connection_status(load_connection())
        elif name == "validate_runner_yaml" and set(arguments) == {"yaml"} and isinstance(arguments["yaml"], str) and arguments["yaml"].strip():
            result = api_request(load_connection(), "/api/runners/validate", {"configContent": arguments["yaml"]})
        else:
            raise ValueError("Unknown tool or invalid arguments.")
        return {"content": [{"type": "text", "text": json.dumps(result, indent=2)}]}
    except (URLError, OSError, ValueError, KeyError, TypeError) as error:
        message = http_error_message(error) if isinstance(error, HTTPError) else str(error)
        return {"isError": True, "content": [{"type": "text", "text": message}]}


def serve():
    while raw := sys.stdin.buffer.readline(4 * 1024 * 1024 + 1):
        if len(raw) > 4 * 1024 * 1024:
            return 1
        response = {"jsonrpc": "2.0", "id": None}
        try:
            message = json.loads(raw)
        except (ValueError, UnicodeError):
            response["error"] = {"code": -32700, "message": "Invalid JSON"}
        else:
            if not isinstance(message, dict) or message.get("jsonrpc") != "2.0" or not isinstance(message.get("method"), str):
                response["error"] = {"code": -32600, "message": "Invalid request"}
            elif "id" not in message:
                continue
            else:
                response["id"] = message["id"]
                method = message["method"]
                params = message.get("params", {})
                if method not in {"initialize", "ping", "tools/list", "tools/call"}:
                    response["error"] = {"code": -32601, "message": "Unknown method"}
                elif not isinstance(params, dict):
                    response["error"] = {"code": -32602, "message": "Invalid params"}
                else:
                    response["result"] = dispatch(method, params)
        print(json.dumps(response), flush=True)
    return 0


def save(path, connection):
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    fd, name = tempfile.mkstemp(dir=path.parent, prefix=".connection-")
    temporary = Path(name)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as stream:
            json.dump(connection, stream, indent=2)
            stream.write("\n")
        temporary.replace(path)
    finally:
        temporary.unlink(missing_ok=True)


def http_error_message(error):
    if 300 <= error.code < 400:
        return "The request was redirected. Check the server URL and whether an access gateway requires separate sign-in."
    if error.code == 401:
        return "RuleLoom sign-in failed or the saved session expired. Run configure to sign in again."
    return f"RuleLoom returned HTTP {error.code}. Check the server URL and access gateway."


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    configure = commands.add_parser("configure", help="Prompt for and verify a connection")
    configure.add_argument("--ca-file", type=Path, help="Trusted private CA in PEM format")
    configure.add_argument("--cloudflare-access", action="store_true", help="Sign in to the Cloudflare Access gateway with cloudflared")
    commands.add_parser("check", help="Verify the saved connection and list runner names")
    commands.add_parser("serve", help="Serve RuleLoom tools over stdio MCP")
    args = parser.parse_args()
    if args.command == "serve":
        return serve()
    path = connection_path()
    try:
        if args.command == "configure":
            if not sys.stdin.isatty():
                raise ValueError("Run configure in your own interactive terminal.")
            connection = {"url": server_url(input("RuleLoom orchestrator URL: "))}
            if args.ca_file:
                connection["ca_file"] = str(args.ca_file.expanduser().resolve(strict=True))
            if args.cloudflare_access:
                connection["cloudflare_session"] = cloudflare_sign_in(connection["url"])
            auth = api_request(connection, "/api/auth/session")
            if not isinstance(auth, dict) or not isinstance(auth.get("admin"), bool):
                raise ValueError("This server does not support RuleLoom admin login.")
            if auth["admin"]:
                username = input("RuleLoom admin username: ")
                password = getpass.getpass("RuleLoom admin password: ")
                sign_in(connection, username, password)
            print(json.dumps(connection_status(connection), indent=2))
            save(path, connection)
            print(f"Connection saved to {path}")
        else:
            print(json.dumps(connection_status(load_connection()), indent=2))
    except HTTPError as error:
        print(http_error_message(error), file=sys.stderr)
        return 1
    except (URLError, OSError, ValueError, KeyError, TypeError, TimeoutError, EOFError) as error:
        message = "The server returned invalid JSON." if isinstance(error, json.JSONDecodeError) else str(error)
        print(f"Connection failed. {message}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
