import os
import time
from functools import lru_cache
import requests
import re
import json


GITHUB_API = "https://api.github.com"
NOTIFY_URL = os.environ.get("WEBHOOK_URL")

base_sha = os.environ.get('PULL_BASE_SHA')
base_ref = os.environ.get("PULL_BASE_REF")
tidb_repo = "pingcap/tidb"
tidb_test_repo = "PingCAP-QE/tidb-test"


@lru_cache(maxsize=2)
def headers(repo):
    access = {tidb_repo: "read", tidb_test_repo: "write"}[repo]
    for delay in (0, 2, 4):
        if delay:
            time.sleep(delay)
        with open("/var/run/prow-broker/token") as identity:
            bearer = identity.read().strip()
        try:
            response = requests.post(
                "https://github-token-broker-gcp.pingcap.net/v1/token",
                headers={"Authorization": "Bearer " + bearer},
                json={"repo": repo, "permissions": {
                    "contents": access, "pull_requests": access}},
                timeout=30, allow_redirects=False)
        except (requests.Timeout, requests.ConnectionError):
            continue
        if response.status_code in (408, 429, 500, 502, 503, 504):
            continue
        data = response.json()
        if response.status_code == 403 and data.get("message") == (
                "repository-scoped App authorization is unavailable"):
            continue
        token = data.get("token")
        if (response.status_code != 200 or not data.get("expires_at") or
                not isinstance(token, str) or not re.fullmatch(r"[A-Za-z0-9_.-]+", token)):
            raise RuntimeError("Broker authorization failed")
        return {"Accept": "application/vnd.github.v3+json",
                "Authorization": "Bearer " + token}
    raise RuntimeError("Broker unavailable")


def get_commit_msg(repo, sha):
    url = f'{GITHUB_API}/repos/{repo}/commits/{sha}'
    response = requests.get(url, headers=headers(repo), timeout=30)
    commit_info = response.json()
    return commit_info['commit']['message']


def parse_pr_num_from_commit_message(commit_message):
    pattern = re.compile(r'\(#(\d+)\)')

    match = pattern.findall(commit_message)
    pr_number = ""
    if match:
        pr_number = match[-1]  # 提取最后一个匹配的PR number
    return pr_number


def extract_dependent_pr_number(pr_title):
    match = re.search(r'\|\s*tidb-test=pr/(\d+)', pr_title)
    pr_number = -1
    if match:
        pr_number = match.group(1)
        print("tidb-test pr {}".format(pr_number))
        print("tidb origin commit message: {}".format(pr_title))
    else:
        # no tidb-test PR specified, exit
        print("no tidb-test PR specified")
    return pr_number


def get_pr_info(repo, pr_number):
    url = f'{GITHUB_API}/repos/{repo}/pulls/{pr_number}'
    response = requests.get(url, headers=headers(repo), timeout=30)
    pr_info = response.json()

    return pr_info


def comment_pr(repo, pr_number, msg):
    data = {'body': msg}
    url = f'{GITHUB_API}/repos/{repo}/issues/{pr_number}/comments'
    response = requests.post(url, headers=headers(repo), timeout=30, json=data)
    return response.status_code == 201


def merge_pr(repo, pr_number):
    data = {'merge_method': 'squash'}
    url = f'{GITHUB_API}/repos/{repo}/pulls/{pr_number}/merge'
    response = requests.put(url, headers=headers(repo), timeout=30, json=data)
    return response.status_code == 200


def send_alert(message):
    print(message)
    card_content = {
      "config": {
        "wide_screen_mode": True
      },
      "elements": [
        {
          "tag": "div",
          "text": {
            "content": message,
            "tag": "lark_md"
          }
        }
      ],
      "header": {
        "template": "yellow",
        "title": {
          "content": "tidb-test PR 合并通知",
          "tag": "plain_text"
        }
      }
    }

    data = {
        "msg_type": "interactive",
        "card": json.dumps(card_content)
    }

    response = requests.post(
        NOTIFY_URL,
        headers={'Content-Type': 'application/json'},
        data=json.dumps(data))

    print(response.content)


def send_success_notify(message):
    print(message)
    card_content = {
      "config": {
        "wide_screen_mode": True
      },
      "elements": [
        {
          "tag": "div",
          "text": {
            "content": message,
            "tag": "lark_md"
          }
        }
      ],
      "header": {
        "template": "turquoise",
        "title": {
          "content": "tidb-test PR 合并通知",
          "tag": "plain_text"
        }
      }
    }

    data = {
        "msg_type": "interactive",
        "card": json.dumps(card_content)
    }

    response = requests.post(
        NOTIFY_URL,
        headers={'Content-Type': 'application/json'},
        data=json.dumps(data))

    print(response.content)


def main():
    commit_msg = get_commit_msg(tidb_repo, base_sha)
    tidb_pr_number = parse_pr_num_from_commit_message(commit_msg)
    tidb_pr_info = get_pr_info(tidb_repo, tidb_pr_number)

    tidb_test_pr_number = extract_dependent_pr_number(tidb_pr_info["title"])
    if tidb_test_pr_number == -1:
        print("no tidb-test PR specified")
        exit(0)

    tidb_test_pr_info = get_pr_info(tidb_test_repo, tidb_test_pr_number)
    if tidb_test_pr_info['base']['ref'] != base_ref:
        # require tidb pr and tidb-test pr owns the same base branch
        send_alert(f"base branch of tidb-test PR [#{tidb_test_pr_number}](https://github.com/{tidb_test_repo}/pull/{tidb_test_pr_number}) is **{tidb_test_pr_info['base']['ref']}**, but expected **{base_ref}**\n\n"
                   f"tidb PR: ** {tidb_pr_info['title']} **[#{tidb_pr_number}](https://github.com/{tidb_repo}/pull/{tidb_pr_number})\n")
        exit(1)

    if tidb_test_pr_info['state'] != 'open':
        send_alert(f"tidb-test PR [#{tidb_test_pr_number}](https://github.com/{tidb_test_repo}/pull/{tidb_test_pr_number}) is not open, current state is {tidb_test_pr_info['state']}\n\n"
                   f"tidb PR: ** {tidb_pr_info['title']} **[#{tidb_pr_number}](https://github.com/{tidb_repo}/pull/{tidb_pr_number})\n"
                   f"target branch: **{base_ref}**")
        exit(1)

    comment = f'The dependent TiDB PR https://github.com/{tidb_repo}/pull/{tidb_pr_number} has been merged. The bot is merging this PR.'
    if comment_pr(tidb_test_repo, tidb_test_pr_number, comment) and merge_pr(tidb_test_repo, tidb_test_pr_number):
        success_message = (f"tidb-test PR 自动合并成功\n\n\ntidb-test PR [#{tidb_test_pr_number}](https://github.com/{tidb_test_repo}/pull/{tidb_test_pr_number})\n"
                           f"tidb PR: ** {tidb_pr_info['title']} **[#{tidb_pr_number}](https://github.com/{tidb_repo}/pull/{tidb_pr_number})\n"
                           f"target branch: **{base_ref}**")
        send_success_notify(success_message)
    else:
        send_alert(f"Failed to comment and merge tidb PR [#{tidb_test_pr_number}](https://github.com/{tidb_test_repo}/pull/{tidb_test_pr_number})")


if __name__ == '__main__':
    main()
