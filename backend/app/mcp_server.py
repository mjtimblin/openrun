"""OpenRun as an MCP server (stdio): use the coach tools from Claude Desktop (any Claude plan,
no API cost), Gemini CLI (free with a Google account) or any MCP client.

    backend/.venv/bin/python -m app.mcp_server
    OPENRUN_URL=https://run.example.com OPENRUN_API_TOKEN=... backend/.venv/bin/python -m app.mcp_server   # remote

The same tools and evidence-based rules as the in-app coach; the client's model does the talking.
"""

from __future__ import annotations

import asyncio
import datetime as dt
import json
import os

from mcp import types
from mcp.server.lowlevel import Server
from mcp.server.stdio import stdio_server
from sqlmodel import Session

from . import i18n
from .ai import coach
from .db import engine, init_db
from .tenancy import as_user


def _instructions(language: str | None = None) -> str:
    if language is None:
        language = i18n.language_name()
    return coach.SYSTEM.format(today=dt.date.today().strftime("%A %d/%m/%Y"), language=language) + " Read unit_system from get_athlete_profile before coaching. Use that preference in prose; all tool argument and numeric response measurements remain metric (m, km, kg, s/km). Convert imperial user inputs before tool calls. Never resnap measured/custom/official race distances."


async def list_tools(ctx, params) -> types.ListToolsResult:
    return types.ListToolsResult(tools=[
        types.Tool(name=t["name"], description=t["description"], input_schema=t["input_schema"]) for t in coach.TOOLS
    ])


REMOTE_URL = os.getenv("OPENRUN_URL", "").rstrip("/")  # e.g. https://run.example.com (OpenRun on a server)
REMOTE_TOKEN = os.getenv("OPENRUN_API_TOKEN", "")


def tool_result(result) -> types.CallToolResult:
    return types.CallToolResult(content=[types.TextContent(text=json.dumps(result, default=str, ensure_ascii=False)[:60000])])


def tool_error(message: str) -> types.CallToolResult:
    return types.CallToolResult(content=[types.TextContent(text=f"Error: {message}")], is_error=True)


def run_local_tool(s: Session, name: str, args: dict) -> types.CallToolResult:
    try:
        return tool_result(coach.run_tool(s, name, args or {}))
    except Exception as e:  # noqa: BLE001 - report tool errors to the model
        return tool_error(str(e))


def call_remote(name: str, args: dict) -> types.CallToolResult:
    import httpx

    try:
        r = httpx.post(f"{REMOTE_URL}/api/tools/{name}", json={"args": args}, timeout=120,
                       headers={"Authorization": f"Bearer {REMOTE_TOKEN}"})
        r.raise_for_status()
        out = r.json()
    except Exception as e:  # noqa: BLE001
        return types.CallToolResult(content=[types.TextContent(text=f"Error connecting to OpenRun: {e}")], is_error=True)
    if not out.get("ok"):
        return tool_error(str(out.get("error")))
    return tool_result(out["result"])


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
