"""Exercise the examples with an actual CLI, synthetic credentials and a loopback API."""
import json
import os
import re
import shlex
import subprocess
import sys
import tempfile
import threading
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from string import Template
from urllib.parse import parse_qs, urlsplit

PRODUCT = "flowus"
SKILL = Path(__file__).resolve().parents[1] / "skills" / (PRODUCT + "-cli")
FIXTURE = dict(PAGE_ID="page-1", BLOCK_ID="block-2", COMMENT_ID="comment-3",
              BATCH_KEY="report-1")
RECIPE = (SKILL / "references/collaboration.md").read_text()
PAIRS = [code.strip().splitlines() for code in re.findall(r"```bash\n(.*?)\n```", RECIPE, re.S)]


class API(BaseHTTPRequestHandler):
    def handle_api(self):
        url = urlsplit(self.path)
        length = int(self.headers.get("Content-Length", "0"))
        body = json.loads(self.rfile.read(length)) if length else None
        self.server.calls.append((self.command, url.path, parse_qs(url.query), body,
                                  self.headers.get("Idempotency-Key")))
        data = b'{"object":"list","results":[],"has_more":false}'
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    do_GET = do_POST = do_PATCH = do_DELETE = handle_api

    def log_message(self, *args):
        pass


def check(binary, work, server):
    values = FIXTURE.copy()
    url = "http://127.0.0.1:" + str(server.server_port)
    env = {"PATH": os.environ["PATH"], "HOME": str(work),
           PRODUCT.upper() + "_TOKEN": "loopback-only",
           PRODUCT.upper() + "_CONFIG_DIR": str(work)}

    def run(*args):
        return subprocess.run([str(binary), "--base-url", url, "--no-retry", *args],
                              cwd=work, env=env, capture_output=True, text=True, timeout=15)

    def supports(*args, flags=()):
        r = run(*args, "--help")
        return r.returncode == 0 and all(f in r.stdout for f in flags)

    def execute(line, expected, extra=()):
        words = shlex.split(Template(line).substitute(values))
        assert words[:2] == [PRODUCT, "--json"]
        assert not any(k.split("=")[0] in ("--base-url", "--token") for k in words)
        server.calls.clear()
        r = run(*words[1:], *extra)
        assert r.returncode == 0 and json.loads(r.stdout)["ok"], (line, r.stderr)
        assert server.calls == [expected], (line, server.calls, expected)

    example = json.loads(re.search(r"```json\n(.*?)\n```", RECIPE, re.S)[1])
    assert example["parent"] == {"block_id": "BLOCK_ID"} and example["rich_text"][0]["text"]["content"]
    example["parent"]["block_id"] = values["BLOCK_ID"]
    rich = example["rich_text"]
    docs = {"comment.json": example, "edit.json": {"rich_text": rich},
            "children.json": {"children": [{"object": "block", "type": "paragraph",
                                           "paragraph": {"rich_text": rich}}]},
            "lock.json": {"is_locked": True}}
    for name, body in docs.items():
        (work / name).write_text(json.dumps(body))

    assert len(PAIRS) == 7 and all(len(pair) == 2 for pair in PAIRS)
    # Explicit V2 identity is useful only on a verified API host.
    identity = re.search(r"`([a-z]+ --json api call GET /v2/users/me)`",
                         (SKILL / "SKILL.md").read_text())[1]
    execute(identity, ("GET", "/v2/users/me", {}, None, None))
    assert supports("api", "call", flags=("--param", "--body", "--header"))
    native = [supports("comment", "list", flags=("--include-all-blocks", "--include-resolved")),
              supports("comment", "get"), supports("comment", "create", flags=("--body",)),
              supports("comment", "update", flags=("--body",)),
              supports("block", "append", flags=("--idempotency-key",)),
              supports("page", "get", flags=("--include-lock",)),
              supports("page", "update", flags=("--body",))]
    endpoints = [("GET", "/v2/comments", None), ("GET", "/v2/comments/comment-3", None),
                 ("POST", "/v2/comments", "comment.json"), ("PATCH", "/v2/comments/comment-3", "edit.json"),
                 ("PATCH", "/v2/blocks/block-2/children", "children.json"),
                 ("GET", "/v2/pages/page-1", None), ("PATCH", "/v2/pages/page-1", "lock.json")]
    for i, (verb, path, name) in enumerate(endpoints):
        old = not native[i]
        query = {}
        if i == 0:
            query = dict(block_id=["page-1"], include_all_blocks=["true"], include_resolved=["true"])
            if old:
                query["include_replies"] = ["true"]
        if i == 5:
            query = {"include_lock": ["true"]}
        key = values["BATCH_KEY"] if i == 4 else None
        execute(PAIRS[i][old], (verb, path, query, docs.get(name), key))

    # Match an opaque cursor and thread filter without changing the page scope.
    query = dict(block_id=["page-1"], include_all_blocks=["true"], include_resolved=["true"],
                 discussion_id=["thread-1"], start_cursor=["a+b/=="])
    if native[0]:
        extra = ["--discussion-id", "thread-1", "--start-cursor", "a+b/=="]
    else:
        query["include_replies"] = ["true"]
        extra = ["--param", "discussion_id=thread-1", "--param", "start_cursor=a+b/=="]
    execute(PAIRS[0][not native[0]], ("GET", "/v2/comments", query, None, None), extra)

    # Reuse the same route with a reply, a resolution and a reopen.
    reply = dict(discussion_id="thread-1", rich_text=rich)
    (work / "comment.json").write_text(json.dumps(reply))
    execute(PAIRS[2][not native[2]], ("POST", "/v2/comments", {}, reply, None))
    for resolved in (True, False):
        body = {"resolved": resolved}
        (work / "edit.json").write_text(json.dumps(body))
        execute(PAIRS[3][not native[3]], ("PATCH", "/v2/comments/comment-3", {}, body, None))

    # Preserve a maximum-length key across two attempts, including a literal '='.
    values["BATCH_KEY"] = "x=" * 64
    children = {"children": docs["children.json"]["children"] * 155}
    (work / "children.json").write_text(json.dumps(children))
    for _ in range(2):
        execute(PAIRS[4][not native[4]], ("PATCH", "/v2/blocks/block-2/children",
                                       {}, children, values["BATCH_KEY"]))
    server.calls.clear()
    rejected = run("api", "call", "DELETE", "/v2/comments/comment-3")
    assert rejected.returncode != 0 and "DELETE" in rejected.stderr + rejected.stdout
    assert not server.calls
    if supports("comment", "delete"):
        line = re.search(r"`([a-z]+ --json comment delete [^`]+)`", RECIPE)[1]
        execute(line, ("DELETE", "/v2/comments/comment-3", {}, None, None))
    print(PRODUCT, run("version").stdout.strip(), "passed", sum(native), "native,",
          len(native) - sum(native), "fallback")


if __name__ == "__main__":
    if len(sys.argv) < 2:
        raise SystemExit("Provide one or more CLI binary paths.")
    with HTTPServer(("127.0.0.1", 0), API) as api:
        api.calls = []
        t = threading.Thread(target=api.serve_forever, daemon=True)
        t.start()
        try:
            for path in sys.argv[1:]:
                with tempfile.TemporaryDirectory() as tmp:
                    check(Path(path).resolve(strict=True), Path(tmp), api)
        finally:
            api.shutdown()
            t.join()
