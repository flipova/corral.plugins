"""The sign-in of Google for Colab, in two steps, with the client of Google's own Colab CLI (google-colab-cli).

  python connect_colab.py url            -> {"url", "state"}: the page to open; the state holds what the second step needs
  python connect_colab.py code < json    -> the connection, for `colab --auth adc` (stdin: {"state", "code"})

Asked for: who you are (e-mail) and Colab. Not Drive, nor Google Cloud, which the CLI asks for when it signs in itself.
"""
import json
import sys
from importlib import resources

SCOPES = ["openid", "https://www.googleapis.com/auth/userinfo.email", "https://www.googleapis.com/auth/colaboratory"]


def flow(verifier=None):
    from google_auth_oauthlib.flow import InstalledAppFlow

    # the files of the package only: its programs do not run on Windows, this does
    package = resources.files("colab_cli")
    config = json.loads(package.joinpath("oauth_config.json").read_text(encoding="utf-8"))
    f = InstalledAppFlow.from_client_config(config, SCOPES, code_verifier=verifier, autogenerate_code_verifier=verifier is None)
    f.redirect_uri = "https://sdk.cloud.google.com/applicationdefaultauthcode.html"
    return f


def main():
    if sys.argv[1] == "url":
        f = flow()
        url, _ = f.authorization_url(prompt="consent", access_type="offline", token_usage="remote")
        print(json.dumps({"url": url, "state": f.code_verifier}))
        return
    given = json.load(sys.stdin)
    f = flow(given["state"])
    f.oauth2session.scope = None  # what was granted may be less than what was asked: read below
    token = f.fetch_token(code=given["code"].strip())
    granted = token.get("scope") or []
    if SCOPES[2] not in (granted.split() if isinstance(granted, str) else granted):
        sys.exit("Colab was not ticked on the page of Google: do it again and allow it")
    c = f.credentials
    if not c.refresh_token:
        sys.exit("Google gave a connection that does not last: do it again")
    print(json.dumps({"type": "authorized_user", "client_id": c.client_id, "client_secret": c.client_secret, "refresh_token": c.refresh_token}))


if __name__ == "__main__":
    main()
