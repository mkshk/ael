"""A deploy that sends a folder's files (convert = "folder", decision 0027): Vercel's Deploy takes the site's folder,
AEL reads it where the task may read, and the approval card shows each file's name and size, not its content."""
from __future__ import annotations

import base64
import json
import os
import re
import sys

import pytest

from ael.capabilities import Registry
from ael.checker import check_source
from ael.connectors import call as connector_call
from ael.ir import lower
from ael.policy import Policy
from ael.runtime import Bindings, RunOptions, Runtime

REG = Registry.default()
TOKEN = "vercelFolderTest0000000000000000"

SOURCE = """workflow ship {
  input { site: Path }
  permissions { connector.vercel: ["*"]  GRANT }
  step deployed {
    use vercel.create_deployment
      name: "shop-site"
      target: "production"
      folder: input.site
  }
  output { url = deployed.url }
}"""


@pytest.fixture
def site(tmp_path):
    d = tmp_path / "site"
    (d / "css").mkdir(parents=True)
    (d / "index.html").write_text("<h1>Candles</h1>", encoding="utf-8")
    (d / "css" / "site.css").write_text("h1 { color: teal }", encoding="utf-8")
    (d / ".env").write_text("SECRET=1", encoding="utf-8")
    (d / "node_modules").mkdir()
    (d / "node_modules" / "x.js").write_text("x", encoding="utf-8")
    outside = tmp_path / "outside.txt"
    outside.write_text("not the site's", encoding="utf-8")
    try:
        os.symlink(outside, d / "linked.txt")
    except (OSError, NotImplementedError):
        pass  # Windows without the right to make links: nothing to leave out
    return d


def run(site, tmp_path, monkeypatch, grant, approver):
    monkeypatch.setenv("AEL_CONNECTOR_VERCEL__TOKEN", TOKEN)
    sent = []

    def transport(url, config, max_bytes, headers=None, method="GET", body=None, shown=None):
        sent.append((method, url, json.loads(body)))
        return 200, {"content-type": "application/json"}, json.dumps({"url": "shop-site.vercel.app"}).encode(), False

    monkeypatch.setattr(connector_call, "TRANSPORT", [transport])
    pol = Policy.from_dict({"permissions": {"connector.vercel": ["vercel"], "filesystem.read": [str(tmp_path)],
                                            "workspace.read": [str(tmp_path)]},
                            "connectors": {"vercel": {"service": "vercel"}}}, base=str(tmp_path))
    source = SOURCE.replace("GRANT", grant)
    result = check_source(source, REG)
    assert result.ok, result.diagnostics
    doc = lower(result, source, "ship.ael")
    bindings = Bindings()
    bindings.bind_contracts(doc["capabilities"])
    out = Runtime(doc, bindings, RunOptions(policy=pol, approver=approver, workdir=str(tmp_path))).run_sync(
        "ship", {"site": str(site)})
    return out, sent


def test_the_card_shows_the_files_and_the_deploy_sends_them(site, tmp_path, monkeypatch):
    asked = []
    out, sent = run(site, tmp_path, monkeypatch, "filesystem.read: [input.site]",
                    lambda request: asked.append(request) or True)
    assert out.status == "succeeded", out.error
    assert out.outputs["url"] == "shop-site.vercel.app"
    card = json.loads(asked[0]["preview"]["body"])
    assert card["files"] == [{"file": "css/site.css", "data": "(18 bytes)", "encoding": "base64"},
                             {"file": "index.html", "data": "(16 bytes)", "encoding": "base64"}]
    (method, url, body), = sent
    assert (method, url) == ("POST", "https://api.vercel.com/v13/deployments")
    assert body["name"] == "shop-site" and body["target"] == "production"
    assert [(f["file"], base64.b64decode(f["data"]).decode()) for f in body["files"]] == [
        ("css/site.css", "h1 { color: teal }"), ("index.html", "<h1>Candles</h1>")]
    assert TOKEN not in json.dumps(asked)


def test_a_folder_given_for_code_may_be_deployed(site, tmp_path, monkeypatch):
    out, sent = run(site, tmp_path, monkeypatch, "workspace.read: [input.site]", lambda request: True)
    assert out.status == "succeeded", out.error and len(sent) == 1


def test_a_folder_the_task_may_not_read_is_not_read(site, tmp_path, monkeypatch):
    out, sent = run(site, tmp_path, monkeypatch, 'filesystem.read: ["/nowhere"]', lambda request: True)
    assert out.status == "failed" and out.error["type"] == "PermissionDenied"
    assert "workspace.read or filesystem.read" in out.error["message"] and sent == []


def test_a_folder_too_big_or_empty_says_so(tmp_path, monkeypatch):
    empty = tmp_path / "empty"
    empty.mkdir()
    with pytest.raises(Exception, match="has no files to deploy"):
        connector_call.folder_files(str(empty))
    monkeypatch.setattr(connector_call, "FOLDER_FILES", 1)
    two = tmp_path / "two"
    two.mkdir()
    (two / "a.html").write_text("a")
    (two / "b.html").write_text("b")
    with pytest.raises(Exception, match="deploy the built site's folder"):
        connector_call.folder_files(str(two))


def test_a_file_given_as_the_folder_names_the_folder_that_holds_it(tmp_path):
    # the local model gave the site's index.html as the folder (decision 0027)
    page = tmp_path / "public" / "index.html"
    page.parent.mkdir()
    page.write_text("<h1>Shop</h1>")
    with pytest.raises(Exception, match=re.escape(f"is a file: give the folder that holds it, {page.parent}")):
        connector_call.folder_files(str(page))


def test_an_account_the_policy_has_not_is_refused_with_the_ones_it_has(site, tmp_path, monkeypatch):
    # the local model named the account after the store, and tried it three times (decision 0027)
    monkeypatch.setattr(sys.modules[__name__], "SOURCE", SOURCE.replace('name: "shop-site"',
                                                                        'name: "shop-site"\n      account: "ael-test"'))
    out, sent = run(site, tmp_path, monkeypatch, "filesystem.read: [input.site]", lambda request: True)
    assert out.status == "failed" and out.error["type"] == "PermissionDenied" and sent == []
    assert out.error["message"].endswith("needs connector.vercel on ael-test, which is not granted (granted: vercel): "
                                         "there is no account ael-test; the connected ones are vercel (leave account "
                                         "out to use it)")


def test_a_deploy_that_leaves_the_target_out_goes_to_production_and_the_card_says_so(site, tmp_path, monkeypatch):
    # told to pass production, the local model left it out: the site went to a preview (decision 0027)
    monkeypatch.setattr(sys.modules[__name__], "SOURCE", SOURCE.replace('      target: "production"\n', ""))
    asked = []
    out, sent = run(site, tmp_path, monkeypatch, "filesystem.read: [input.site]",
                    lambda request: asked.append(request) or True)
    assert out.status == "succeeded", out.error
    (_method, _url, body), = sent
    assert body["target"] == "production" and json.loads(asked[0]["preview"]["body"])["target"] == "production"
    assert REG.resolve("vercel.create_deployment").inputs["target"].default == "production"


def test_a_project_given_whole_sends_the_site_in_its_public_folder(tmp_path):
    # a model gave the static-site project's folder, not its public one (decision 0027)
    project = tmp_path / "shop"
    (project / "public").mkdir(parents=True)
    (project / "public" / "index.html").write_text("<h1>Shop</h1>")
    (project / "package.json").write_text("{}")
    assert [f["file"] for f in connector_call.folder_files(str(project))] == ["index.html"]
    (project / "index.html").write_text("<h1>Top</h1>")  # a site at the top is the site
    assert [f["file"] for f in connector_call.folder_files(str(project))] == ["index.html", "package.json",
                                                                              "public/index.html"]


def test_a_folder_with_no_page_at_its_top_names_the_folder_its_page_is_in(tmp_path):
    # M19: a model deployed the folder the person gave, whose project's page was in <project>/public/
    given = tmp_path / "site"
    page = given / "shop-site" / "public" / "index.html"
    page.parent.mkdir(parents=True)
    page.write_text("<h1>Shop</h1>")
    (given / "shop-site" / "README.md").write_text("x")
    (given / "notes" / "old").mkdir(parents=True)
    (given / "notes" / "old" / "index.html").write_text("old")
    with pytest.raises(Exception, match=re.escape(f"home page: pages are in {given / 'notes' / 'old'}, {page.parent}: "
                                                  "deploy the site's folder")):
        connector_call.folder_files(str(given))
    (given / "notes" / "old" / "index.html").unlink()
    with pytest.raises(Exception, match=re.escape(f"{given} has no index.html at its top, so the site would have no "
                                                  f"home page: its page is in {page.parent}, so deploy that folder")):
        connector_call.folder_files(str(given))
    (given / "shop-site" / "public" / "index.html").unlink()
    with pytest.raises(Exception, match="write the site's index.html first"):
        connector_call.folder_files(str(given))
    (given / "package.json").write_text("{}")  # a project the host builds
    assert "package.json" in [f["file"] for f in connector_call.folder_files(str(given))]
