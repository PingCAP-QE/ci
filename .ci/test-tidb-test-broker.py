"""Test auth routing without contacting the broker or GitHub."""
from pathlib import Path
import runpy
import sys
from unittest.mock import Mock, mock_open, patch

path = Path(__file__).resolve().parents[1] / "scripts/pingcap/tidb/auto-handle-tidb-test-pr.py"
client = Mock()
with patch.dict(sys.modules, {"requests": client}):
    job = runpy.run_path(str(path))
headers = job["headers"]
with patch("builtins.open", mock_open(read_data="identity")):
    for target, level in [(job["tidb_repo"], "read"), (job["tidb_test_repo"], "write")]:
        response = client.post.return_value
        response.status_code = 200
        response.json.return_value = {"token": level, "expires_at": "2027-01-01T00:00:00Z"}
        assert headers(target)["Authorization"] == "Bearer " + level
        params = client.post.call_args.kwargs
        assert params["json"] == {"repo": target, "permissions": {"contents": level, "pull_requests": level}}
        assert params["allow_redirects"] is False
    assert headers(job["tidb_repo"])["Authorization"] == "Bearer read"
    headers.cache_clear()
    response.status_code = 403
    try:
        headers(job["tidb_repo"])
    except RuntimeError:
        pass
    else:
        raise AssertionError("accepted a denied response")
    assert client.post.call_count == 3
