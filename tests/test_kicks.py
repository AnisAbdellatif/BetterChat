import asyncio

import httpx
import pytest
from fastapi.testclient import TestClient

from betterchat import kicks as kicks_module
from betterchat.kicks import KicksBoards
from betterchat.main import create_app
from betterchat.stats import Stats

BOARD = {"kicks_gifts_week": [{"user_id": 1, "username": "bijan", "quantity": 50}]}


@pytest.fixture
def asked():
    return []


@pytest.fixture
def client(asked):
    def kick(request):
        asked.append(str(request.url))
        if "/668/" in str(request.url):
            return httpx.Response(200, json={"data": BOARD, "message": "Success"})
        return httpx.Response(403, text="blocked")

    app = create_app(Stats(path=None), sample_loop=False, kicks=KicksBoards(httpx.MockTransport(kick)))
    with TestClient(app) as c:
        yield c


def test_board_is_passed_on_and_kick_asked_once(client, asked):
    for _ in range(3):
        r = client.get("/api/kicks/668")
        assert (r.status_code, r.json()) == (200, BOARD)
    assert asked == ["https://web.kick.com/api/v1/kicks/668/leaderboard"]


def test_an_old_answer_is_asked_for_again(client, asked, monkeypatch):
    monkeypatch.setattr(kicks_module, "CACHE_SEC", 0)
    client.get("/api/kicks/668")
    client.get("/api/kicks/668")
    assert len(asked) == 2


def test_a_refusal_from_kick_is_a_502_and_is_remembered(client, asked):
    assert client.get("/api/kicks/1").status_code == 502
    assert client.get("/api/kicks/1").status_code == 502
    assert len(asked) == 1


def test_only_a_channel_id_is_accepted(client, asked):
    for bad in ("0", "-1", "xqc", str(2**53)):
        assert client.get(f"/api/kicks/{bad}").status_code == 422
    assert asked == []


def test_the_cache_is_bounded(monkeypatch):
    monkeypatch.setattr(kicks_module, "MAX_CHANNELS", 2)
    boards = KicksBoards(httpx.MockTransport(lambda _r: httpx.Response(200, json={"data": BOARD})))

    async def fill():
        for channel_id in (1, 2, 3):
            await boards.get(channel_id)
        await boards.aclose()

    asyncio.run(fill())
    assert list(boards.cache) == [2, 3]
