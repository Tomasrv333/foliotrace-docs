"""Run from the repository root against the local H0 services."""
import json
import subprocess
import urllib.request
from pathlib import Path
from uuid import uuid4
from xml.etree import ElementTree

from jsonschema import validate, FormatChecker, ValidationError


def contract(name):
    return json.loads(Path(f"contracts/{name}.json").read_text())


core = Path("apps/api/Core")
project = ElementTree.parse(core / "Core.csproj")
for tag in ("ProjectReference", "PackageReference", "FrameworkReference"):
    assert not project.findall(".//" + tag), tag
for path in core.rglob("*.cs"):
    if "obj" not in path.parts:
        assert not any(dep in path.read_text() for dep in ("AspNetCore", "Npgsql", "HttpClient", "System.IO"))

with urllib.request.urlopen("http://127.0.0.1:5080/health", timeout=10) as response:
    schema = contract("openapi")["paths"]["/health"]["get"]["responses"]["200"]
    validate(json.load(response), schema["content"]["application/json"]["schema"],
             format_checker=FormatChecker())

job = {key: str(uuid4()) for key in ("job", "workspace", "document", "version")}
validate(job, contract("ingestion"), format_checker=FormatChecker())
try:
    validate(dict(job, credentials="forbidden"), contract("ingestion"))
except ValidationError:
    pass
else:
    raise AssertionError("Unexpected fields accepted")

tracked = subprocess.check_output(["git", "ls-files"], text=True).splitlines()
for name in tracked:
    assert Path(name).name != ".env"
    if name.endswith(".pdf"):
        continue
    raw = Path(name).read_bytes()
    for marker in ("-----BEGIN " + "PRIVATE KEY", "gh" + "p_", "AK" + "IA", "sk-" + "proj-"):
        assert marker.encode() not in raw, name
print("OK: Core, API, job, basic secret scan")
