import asyncio
import base64
import os
import re

import pytest
from fastapi.testclient import TestClient

from betterchat.main import create_app
from betterchat.stats import Stats


@pytest.fixture
def site(tmp_path, monkeypatch):
    site = tmp_path / "site"
    site.mkdir()
    (site / "index.html").write_text("<title>BetterChat</title>")
    (site / "app.js").write_text("// js")
    monkeypatch.setenv("SITE_DIR", str(site))
    return site


@pytest.fixture
def client(monkeypatch, tmp_path, site):
    monkeypatch.setenv("ADMIN_USER", "me")
    monkeypatch.setenv("ADMIN_PASSWORD", "s3cret")
    app = create_app(Stats(path=str(tmp_path / "stats.json")), sample_loop=False)
    with TestClient(app) as c:
        yield c


def auth(user="me", password="s3cret"):
    token = base64.b64encode(f"{user}:{password}".encode()).decode()
    return {"Authorization": f"Basic {token}"}


def test_beat_is_accepted_as_text_plain_and_counted(client):
    body = '{"tab":"tab-aaaaaaaa","channel":"XQC","event":"join","messages":0}'
    r = client.post("/api/beat", content=body, headers={"content-type": "text/plain"})
    assert r.status_code == 204
    r = client.post(
        "/api/beat",
        content='{"tab":"tab-aaaaaaaa","channel":"xqc","event":"beat","messages":12}',
        headers={"content-type": "text/plain"},
    )
    assert r.status_code == 204
    snap = client.get("/admin/api/stats", headers=auth()).json()
    assert snap["current"]["viewers"] == 1
    assert snap["channels"][0]["slug"] == "xqc"
    assert snap["channels"][0]["messages"] == 12


def test_beat_rejects_garbage(client):
    assert client.post("/api/beat", content="not json").status_code == 400
    assert client.post("/api/beat", content='{"tab":"x","channel":"xqc","event":"join"}').status_code == 400
    assert client.post("/api/beat", content='{"tab":"tab-aaaaaaaa","channel":"../etc","event":"join"}').status_code == 400
    assert client.post("/api/beat", content='{"tab":"tab-aaaaaaaa","channel":"xqc","event":"nope"}').status_code == 400
    assert (
        client.post(
            "/api/beat",
            content='{"tab":"tab-aaaaaaaa","channel":"xqc","event":"join","source":"nope"}',
        ).status_code
        == 400
    )
    assert client.post("/api/beat", content="x" * 2000).status_code == 413


def test_beat_stops_reading_an_oversized_body():
    app = create_app(Stats(path=None), sample_loop=False)
    reads = 0

    async def receive():
        nonlocal reads
        reads += 1
        return {"type": "http.request", "body": b"x" * 1000, "more_body": reads < 100}

    sent = []

    async def send(message):
        sent.append(message)

    scope = {"type": "http", "method": "POST", "path": "/api/beat", "query_string": b"", "headers": []}
    asyncio.run(app(scope, receive, send))
    assert sent[0]["status"] == 413
    assert reads == 2


def test_admin_requires_credentials(client):
    assert client.get("/admin").status_code == 401
    assert client.get("/admin", headers=auth(password="nope")).status_code == 401
    r = client.get("/admin", headers=auth())
    assert r.status_code == 200
    assert "BetterChat admin" in r.text
    assert "/admin/api/stats" in r.text  # absolute: /admin has no trailing slash
    assert client.get("/admin/api/stats", headers=auth()).status_code == 200


def test_shutdown_persists_stats(monkeypatch, tmp_path, site):
    path = tmp_path / "stats.json"
    app = create_app(Stats(path=str(path)), sample_loop=False)
    with TestClient(app) as c:
        c.post("/api/beat", content='{"tab":"tab-aaaaaaaa","channel":"xqc","event":"join"}')
        assert not path.exists()
    # Leaving the context runs the lifespan shutdown, which saves.
    assert path.exists()
    assert '"xqc"' in path.read_text()


def test_admin_is_404_when_not_configured(monkeypatch, tmp_path, site):
    monkeypatch.delenv("ADMIN_USER", raising=False)
    monkeypatch.delenv("ADMIN_PASSWORD", raising=False)
    app = create_app(Stats(path=None), sample_loop=False)
    with TestClient(app) as c:
        assert c.get("/admin").status_code == 404
        assert c.get("/admin/api/stats", headers=auth()).status_code == 404
        assert c.get("/health").json()["status"] == "ok"


def test_serves_the_site_with_spa_fallback(client):
    assert client.get("/app.js").text == "// js"
    assert "<title>BetterChat</title>" in client.get("/xqc").text
    assert "<title>BetterChat</title>" in client.get("/").text
    assert client.get("/xqc").headers["cache-control"] == "no-cache"
    # Path traversal never escapes the site directory.
    assert "<title>BetterChat</title>" in client.get("/../pyproject.toml").text


def test_dotenv_sets_missing_variables_only(monkeypatch, tmp_path):
    from betterchat.main import load_dotenv

    env = tmp_path / ".env"
    env.write_text('# comment\nADMIN_USER=fromfile\nADMIN_PASSWORD="quoted value"\nexport PORT=9999\n\nbroken line\n')
    monkeypatch.delenv("ADMIN_USER", raising=False)
    monkeypatch.delenv("ADMIN_PASSWORD", raising=False)
    monkeypatch.setenv("PORT", "1234")
    assert load_dotenv(env) == 2
    assert os.environ["ADMIN_USER"] == "fromfile"
    assert os.environ["ADMIN_PASSWORD"] == "quoted value"
    assert os.environ["PORT"] == "1234"  # real environment wins
    assert load_dotenv(tmp_path / "missing.env") == 0


def test_refuses_to_start_without_a_site(monkeypatch, tmp_path):
    monkeypatch.setenv("SITE_DIR", str(tmp_path / "nowhere"))
    with pytest.raises(RuntimeError):
        create_app(Stats(path=None), sample_loop=False)


def test_default_site_dir_is_the_repo_site(monkeypatch):
    monkeypatch.delenv("SITE_DIR", raising=False)
    app = create_app(Stats(path=None), sample_loop=False)
    with TestClient(app) as c:
        assert "<title>BetterChat</title>" in c.get("/xqc").text
        assert c.get("/kick.js").status_code == 200


def test_embedded_beat_is_counted_separately(client):
    """The chat page in an iframe on kick.com reports source=embed."""
    client.post("/api/beat", content='{"tab":"tab-aaaaaaaa","channel":"xqc","event":"join"}')
    client.post(
        "/api/beat",
        content='{"tab":"tab-bbbbbbbb","channel":"xqc","event":"join","source":"embed"}',
    )
    snap = client.get("/admin/api/stats", headers=auth()).json()
    assert snap["current"]["viewers"] == 2
    assert snap["current"]["by_source"] == {"site": 1, "embed": 1}
    assert snap["channels"][0]["embedded"] == 1


def test_frame_ancestors_header_is_opt_in(monkeypatch, tmp_path, site):
    # Not just unset in this process - a developer's own .env is loaded at import.
    monkeypatch.delenv("FRAME_ANCESTORS", raising=False)
    app = create_app(Stats(path=None), sample_loop=False)
    with TestClient(app) as c:
        assert "content-security-policy" not in c.get("/xqc").headers

    monkeypatch.setenv("FRAME_ANCESTORS", "'self' https://kick.com")
    app = create_app(Stats(path=None), sample_loop=False)
    with TestClient(app) as c:
        for path in ("/xqc", "/app.js"):
            h = c.get(path).headers
            assert h["content-security-policy"] == "frame-ancestors 'self' https://kick.com"
            assert h["cross-origin-resource-policy"] == "cross-origin"
            assert h["cross-origin-embedder-policy"] == "credentialless"


def test_service_worker_is_served_at_the_root_scope(monkeypatch):
    """A worker must come back as JS, not as the SPA fallback HTML.

    Its scope is capped by its own path, so it has to sit at / and be a real
    file - if the catch-all ever swallowed it, registration would fail with a
    bad MIME type and the offline shell would quietly stop working.
    """
    monkeypatch.delenv("SITE_DIR", raising=False)
    app = create_app(Stats(path=None), sample_loop=False)
    with TestClient(app) as c:
        res = c.get("/sw.js")
        assert res.status_code == 200
        assert "javascript" in res.headers["content-type"]
        assert "betterchat-" in res.text


def test_privacy_policy_is_served_and_not_the_chat_shell(monkeypatch):
    """/privacy must beat the catch-all.

    Every unknown path is the chat page, which reads its channel from the URL,
    so if this route were ever registered after the catch-all the policy would
    render as a viewer hunting for a Kick channel called "privacy".
    """
    monkeypatch.delenv("SITE_DIR", raising=False)
    app = create_app(Stats(path=None), sample_loop=False)
    with TestClient(app) as c:
        res = c.get("/privacy")
        assert res.status_code == 200
        assert "Privacy Policy" in res.text
        assert "<title>BetterChat</title>" not in res.text


def test_privacy_is_404_when_the_site_has_no_policy(client):
    # The test site fixture has no privacy.html: a missing file is a 404, not
    # a 500 from FileResponse at request time.
    assert client.get("/privacy").status_code == 404


def test_dev_beat_is_counted_on_the_same_board(client):
    """dev.betterchat.tech posts here rather than keeping a board of its own."""
    client.post("/api/beat", content='{"tab":"tab-aaaaaaaa","channel":"xqc","event":"join"}')
    client.post(
        "/api/beat",
        content='{"tab":"tab-bbbbbbbb","channel":"xqc","event":"join","build":"dev"}',
    )
    snap = client.get("/admin/api/stats", headers=auth()).json()
    assert snap["current"]["viewers"] == 2
    assert snap["current"]["by_build"] == {"stable": 1, "dev": 1}


def test_unknown_build_is_refused(client):
    res = client.post(
        "/api/beat",
        content='{"tab":"tab-aaaaaaaa","channel":"xqc","event":"join","build":"staging"}',
    )
    assert res.status_code == 400
    snap = client.get("/admin/api/stats", headers=auth()).json()
    assert snap["current"]["viewers"] == 0


def test_service_worker_gets_the_site_build_written_in(site):
    """The worker's cache is named after a hash of the site: change a file and
    every viewer's old cache is retired, with nothing to bump by hand."""
    (site / "sw.js").write_text("const BUILD = '__BETTERCHAT_BUILD__';\n")
    app = create_app(Stats(path=None), sample_loop=False)
    with TestClient(app) as c:
        first = c.get("/sw.js")
        assert first.status_code == 200
        assert "javascript" in first.headers["content-type"]
        assert first.headers["cache-control"] == "no-cache"
        assert re.search(r"const BUILD = '[0-9a-f]{16}';", first.text)
        assert c.get("/sw.js").text == first.text, "nothing changed, same build"

        # A different length, so the change shows whatever the clock's resolution.
        (site / "app.js").write_text("// js, edited")
        assert c.get("/sw.js").text != first.text, "an edited file is a new build"

        (site / "defaults.json").write_text("{}")
        assert c.get("/sw.js").text != first.text, "and so is a new one"


def test_page_names_its_scripts_by_build(site):
    """Cloudflare lets browsers keep a script for hours, so a new page has to
    ask for it under a new address."""
    (site / "index.html").write_text(
        '<script src="/app.js"></script><script src="https://x.test/y.js"></script>'
    )
    app = create_app(Stats(path=None), sample_loop=False)
    with TestClient(app) as c:
        build = c.get("/api/build").json()["build"]
        page = f'<script src="/app.js?v={build}"></script><script src="https://x.test/y.js"></script>'
        for path in ("/", "/xqc", "/index.html"):
            assert c.get(path).text == page
        assert c.get(f"/app.js?v={build}").text == "// js"

        (site / "app.js").write_text("// js, edited")
        moved = c.get("/api/build").json()["build"]
        assert moved != build
        assert f'/app.js?v={moved}"' in c.get("/xqc").text


def test_service_worker_is_404_without_one(client):
    assert client.get("/sw.js").status_code == 404


def test_build_endpoint_matches_the_worker_and_moves_with_the_site(site):
    """The About tab shows this, and the worker names its cache after it: the
    two have to be the same string or the tab reports the wrong build."""
    (site / "sw.js").write_text("const BUILD = '__BETTERCHAT_BUILD__';\n")
    app = create_app(Stats(path=None), sample_loop=False)
    with TestClient(app) as c:
        r = c.get("/api/build")
        assert r.status_code == 200
        build = r.json()["build"]
        assert re.fullmatch(r"[0-9a-f]{16}", build)
        # Never cached: cached, it would report the build it was cached under
        # forever, which is the one thing it must not do.
        assert r.headers["cache-control"] == "no-store"
        assert f"const BUILD = '{build}';" in c.get("/sw.js").text

        (site / "app.js").write_text("// js, edited")
        moved = c.get("/api/build").json()["build"]
        assert moved != build
        assert f"const BUILD = '{moved}';" in c.get("/sw.js").text
