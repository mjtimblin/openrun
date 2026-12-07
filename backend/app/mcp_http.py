"""Stateless Streamable HTTP adapter for the OpenRun coach."""

from urllib.parse import urlsplit

from mcp import types
from mcp.server.streamable_http_manager import StreamableHTTPSessionManager
from mcp.server.transport_security import TransportSecurityMiddleware, TransportSecuritySettings
from sqlmodel import Session
from starlette.concurrency import run_in_threadpool
from starlette.requests import Request
from starlette.responses import Response
from starlette.types import Receive, Scope, Send

from . import i18n, mcp_server, tenancy
from .ai import coach
from .db import engine
from .i18n import _

PATH = "/api/mcp"
DEFAULT_PORTS = {"http": 80, "https": 443}


def transport_settings(public_url: str) -> TransportSecuritySettings:
    # A hosted deployment only trusts its configured public authority. With no public
    # URL, direct MCP is available on loopback and is not advertised in Settings.
    if not public_url:
        hosts = ["localhost", "127.0.0.1", "[::1]"]
        return TransportSecuritySettings(allowed_hosts=hosts + [f"{host}:*" for host in hosts])
    config_error = "OPENRUN_PUBLIC_URL must be an absolute http:// or https:// base URL with a valid host and no credentials, query or fragment"
    try:
        url = urlsplit(public_url)
        port = url.port
    except ValueError:
        raise RuntimeError(config_error) from None
    host = url.hostname
    if (url.scheme not in DEFAULT_PORTS or not host or "@" in url.netloc
            or any(char.isspace() or ord(char) < 32 for char in public_url)
            or any(char in public_url for char in "\\?#")
            or url.netloc.endswith(":") or port == 0):
        raise RuntimeError(config_error)

    if url.netloc.startswith("["):
        # urlsplit parses the hostname inside brackets even if junk follows them.
        suffix = url.netloc.partition("]")[2]
        if suffix and not suffix.startswith(":"):
            raise RuntimeError(config_error)
        host = f"[{host}]"
    # Clients and proxies can spell the default authority with or without its port.
    default_port = DEFAULT_PORTS[url.scheme]
    authorities = [host, f"{host}:{default_port}"] if port in (None, default_port) else [f"{host}:{port}"]
    return TransportSecuritySettings(allowed_hosts=authorities, allowed_origins=[f"{url.scheme}://{authority}" for authority in authorities])


def _call(uid: int, lang: str | None, name: str, args: dict) -> types.CallToolResult:
    ltok = i18n.set_request_lang(lang)
    try:
        with tenancy.as_user(uid):
            if name not in {tool["name"] for tool in coach.TOOLS}:
                return mcp_server.tool_error(_("api.unknownTool"))
            with Session(engine) as s:
                return mcp_server.run_local_tool(s, name, args)
    finally:
        i18n.reset_request_lang(ltok)


async def _call_tool(ctx, params: types.CallToolRequestParams) -> types.CallToolResult:
    state = getattr(ctx.request, "state", None)
    if state is None or (uid := getattr(state, "mcp_user_id", None)) is None:
        return mcp_server.tool_error(_("auth.signInRequired"))
    return await run_in_threadpool(_call, uid, state.mcp_lang, params.name, params.arguments or {})


def create_manager(security: TransportSecuritySettings) -> StreamableHTTPSessionManager:
    server = mcp_server.create_server(_call_tool, language="the athlete's preferred language")
    return StreamableHTTPSessionManager(server, stateless=True, json_response=True, security_settings=security)


class Endpoint:
    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        request = Request(scope)
        if request.method != "POST":
            # Even in JSON mode the legacy SDK can open an SSE stream on GET.
            security = TransportSecurityMiddleware(request.app.state.mcp_security)
            response = await security.validate_request(request)
            if response is None:
                response = Response(status_code=405, headers={"Allow": "POST"})
            await response(scope, receive, send)
            return
        await request.app.state.mcp_manager.handle_request(scope, receive, send)
