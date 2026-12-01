"""Build receipt only. The packaged verifier also reads the frozen environment."""
import importlib.metadata
import json
import platform
import ssl
import sys
import hashlib
from pathlib import Path
import re
distributions = list(importlib.metadata.distributions())
notices = []
if len(sys.argv) > 1:
    destination = Path(sys.argv[1])
    for dist in distributions:
        name = dist.metadata["Name"]
        for index, file in enumerate(dist.files or []):
            if not re.search(r"(^|/)(LICENSE[^/]*|COPYING[^/]*|NOTICE[^/]*|COPYRIGHT[^/]*)$", str(file), re.I):
                continue
            source = dist.locate_file(file)
            if not source.is_file():
                continue
            data = source.read_bytes()
            relative = re.sub(r"[^a-zA-Z0-9_.-]", "_", name + "-" + dist.version) + "/" + str(index) + "-" + source.name
            target = destination / relative
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(data)
            notices.append({"path": relative, "sha256": hashlib.sha256(data).hexdigest()})
print(json.dumps({
    "python": platform.python_version(),
    "pythonBuild": sys.version,
    "openssl": ssl.OPENSSL_VERSION,
    "packages": {dist.metadata["Name"]: dist.version for dist in distributions},
    "installedPackageNotices": notices,
}))
