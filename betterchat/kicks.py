"""Kick's Kicks leaderboards, passed on to the chat page.

The endpoint behind the board on kick.com answers CORS for kick.com alone, so
the page cannot read it itself (the gifted-subs one it can, and does). One
request to Kick per channel per CACHE_SEC, however many viewers ask, and a
failure is remembered as long as an answer is.
"""

import asyncio
import logging
import time

import httpx

from .relay import USER_AGENT

log = logging.getLogger("betterchat.kicks")

BOARD_URL = "https://web.kick.com/api/v1/kicks/{}/leaderboard"
CACHE_SEC = 60
MAX_CHANNELS = 1000


class KicksBoards:
    def __init__(self, transport: httpx.AsyncBaseTransport | None = None) -> None:
        self.http = httpx.AsyncClient(
            timeout=10,
            headers={"user-agent": USER_AGENT, "accept": "application/json"},
            limits=httpx.Limits(max_connections=10),
            transport=transport,
        )
        # channel id -> (when it expires, the request, finished or not)
        self.cache: dict[int, tuple[float, asyncio.Task[dict | None]]] = {}

    async def get(self, channel_id: int) -> dict | None:
        """Kick's boards for a channel as they came, or None if it gave none."""
        now = time.monotonic()
        hit = self.cache.get(channel_id)
        if hit is None or hit[0] <= now:
            self.cache.pop(channel_id, None)
            hit = self.cache[channel_id] = (now + CACHE_SEC, asyncio.create_task(self._load(channel_id)))
            if len(self.cache) > MAX_CHANNELS:
                del self.cache[next(iter(self.cache))]
        # Shielded: a viewer leaving must not cancel it for the others.
        return await asyncio.shield(hit[1])

    async def _load(self, channel_id: int) -> dict | None:
        try:
            res = await self.http.get(BOARD_URL.format(channel_id))
            res.raise_for_status()
            data = res.json()["data"]
        except (httpx.HTTPError, ValueError, KeyError, TypeError) as e:
            log.warning("channel %s: no Kicks leaderboard: %s", channel_id, e or type(e).__name__)
            return None
        return data if isinstance(data, dict) else None

    async def aclose(self) -> None:
        await self.http.aclose()
