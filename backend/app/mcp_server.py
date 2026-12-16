"""OpenRun as an MCP server (stdio): use the coach tools from Claude Desktop (any Claude plan,
no API cost), Gemini CLI (free with a Google account) or any MCP client.

    backend/.venv/bin/python -m app.mcp_server
    OPENRUN_URL=https://run.example.com OPENRUN_API_TOKEN=... backend/.venv/bin/python -m app.mcp_server   # remote

The same tools and evidence-based rules as the in-app coach; the client's model does the talking.
"""

from __future__ import annotations

import asyncio
import json
import os

from mcp import types
from mcp.server.lowlevel import Server
from mcp.server.stdio import stdio_server
from sqlmodel import Session

from . import i18n
from .ai import coach
from .ai.measurements import CONTRACT_VERSION
from .ai.measurements import tool_error as safe_error
from .db import engine, init_db
from .tenancy import as_user


def _instructions(language: str | None = None) -> str:
    if language is None:
        language = i18n.language_name()
    # MCP instructions can outlive midnight and may be served to multiple athletes.
    base = coach.SYSTEM.format(today="use get_readiness → readiness.as_of in the athlete's timezone", language=language)
    return f"{base}\n\nRead get_athlete_profile first for unit labels and the current contract revision before measurement writes.\n{coach.UNIT_INSTRUCTIONS}"


async def list_tools(ctx, params) -> types.ListToolsResult:
    return types.ListToolsResult(tools=[
        types.Tool(name=t["name"], description=t["description"], input_schema=t["input_schema"]) for t in coach.TOOLS
    ])


REMOTE_URL = os.getenv("OPENRUN_URL", "").rstrip("/")  # e.g. https://run.example.com (OpenRun on a server)
REMOTE_TOKEN = os.getenv("OPENRUN_API_TOKEN", "")


def tool_result(result) -> types.CallToolResult:
    return types.CallToolResult(content=[types.TextContent(text=json.dumps(result, default=str, ensure_ascii=False))])


def tool_error(message: str) -> types.CallToolResult:
    return types.CallToolResult(content=[types.TextContent(text=f"Error: {message}")], is_error=True)


def run_local_tool(s: Session, name: str, args: dict) -> types.CallToolResult:
    try:
        return tool_result(coach.run_tool(s, name, args or {}))
    except Exception as e:  # noqa: BLE001 - report tool errors to the model
        return tool_error(safe_error(e))


def call_remote(name: str, args: dict) -> types.CallToolResult:
    import httpx

    try:
        if name not in {tool["name"] for tool in coach.TOOLS}:
            return tool_error("Unknown tool.")
        r = httpx.post(f"{REMOTE_URL}/api/tools/v{CONTRACT_VERSION}/{name}", json={"args": args}, timeout=120,
                       headers={"Authorization": f"Bearer {REMOTE_TOKEN}"})
        r.raise_for_status()
        out = r.json()
    except (httpx.HTTPError, ValueError):
        return tool_error("OpenRun's tool endpoint is unavailable. Check the connection and update the bridge and server together.")
    if (not isinstance(out, dict) or type(out.get("contract_version")) is not int
            or out["contract_version"] != CONTRACT_VERSION):
        return tool_error("OpenRun tool contract mismatch. Update the bridge and server together.")
    if out.get("ok") is True and isinstance(out.get("result"), dict):
        return tool_result(out["result"])
    if out.get("ok") is False and isinstance(out.get("error"), str):
        return tool_error(out["error"])
    return tool_error("OpenRun returned an invalid tool response. Update the bridge and server together.")


def call(name: str, args: dict) -> types.CallToolResult:
    if REMOTE_URL:
        return call_remote(name, args)
    with as_user(int(os.getenv("OPENRUN_USER_ID", "1"))), Session(engine) as s:
        return run_local_tool(s, name, args)


async def call_tool(ctx, params: types.CallToolRequestParams) -> types.CallToolResult:
    return await asyncio.to_thread(call, params.name, params.arguments or {})


def create_server(on_call_tool, *, language: str | None = None) -> Server:
    return Server("openrun", version="0.2", title="OpenRun – running coach",
                  instructions=_instructions(language), on_list_tools=list_tools, on_call_tool=on_call_tool)


async def main() -> None:
    if not REMOTE_URL:
        init_db()
    server = create_server(call_tool)
    async with stdio_server() as (read, write):
        await server.run(read, write, server.create_initialization_options())


if __name__ == "__main__":
    asyncio.run(main())
