#!/usr/bin/env python3
"""Configure and verify a private connection to a RuleLoom orchestrator."""

import argparse
import getpass
import json
import os
from pathlib import Path
import ssl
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


def api_request(connection, path, data=None):
    url = server_url(connection["url"])
    token = connection.get("token", "")
    headers = {"Accept": "application/json"}
    if token:
        headers["Authorization"] = f"Bearer {token}"
    context = ssl.create_default_context()
    if connection.get("ca_file"):
        context.load_verify_locations(cafile=connection["ca_file"])
    opener = build_opener(RefuseRedirects(), HTTPSHandler(context=context))

    body = None if data is None else json.dumps(data).encode()
    if body is not None:
        headers["Content-Type"] = "application/json"
    request = Request(url + path, headers=headers, data=body)
    with opener.open(request, timeout=20) as response:
        return json.load(response)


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
    return json.loads(path.read_text(encoding="utf-8"))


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
            "serverInfo": {"name": "ruleloom", "version": "0.1.1"},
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
        message = f"RuleLoom returned HTTP {error.code}. Check the URL and access token." if isinstance(error, HTTPError) else str(error)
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


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    configure = commands.add_parser("configure", help="Prompt for and verify a connection")
    configure.add_argument("--ca-file", type=Path, help="Trusted private CA in PEM format")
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
            connection = {
                "url": server_url(input("RuleLoom orchestrator URL: ")),
                "token": getpass.getpass("Server access token (blank for unauthenticated local development): ").strip(),
            }
            if args.ca_file:
                connection["ca_file"] = str(args.ca_file.expanduser().resolve(strict=True))
            print(json.dumps(connection_status(connection), indent=2))
            save(path, connection)
            print(f"Connection saved to {path}")
        else:
            print(json.dumps(connection_status(load_connection()), indent=2))
    except HTTPError as error:
        message = "Check the orchestrator URL and server access token."
        if 300 <= error.code < 400:
            message = "Use the final orchestrator URL. Redirects are disabled."
        print(f"Connection failed (HTTP {error.code}). {message}", file=sys.stderr)
        return 1
    except (URLError, OSError, ValueError, KeyError, TypeError, TimeoutError, EOFError) as error:
        message = "The server returned invalid JSON." if isinstance(error, json.JSONDecodeError) else str(error)
        print(f"Connection failed. {message}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
