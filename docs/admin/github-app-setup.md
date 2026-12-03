# Admin guide: set up the GitHub App

For an organisation (or account) owner who is connecting Cross-Repo AI Review to GitHub. It takes about 10 minutes and is done once. Each organisation creates its own App: the private key must never be shared between organisations.

## Why an App

The hub reads code from your repos and writes back a comment and a check on each pull request. A GitHub App is the recommended way to allow that:

- It is not tied to a person, so nothing breaks when someone leaves.
- It gets read-only access to code and write access only to PR comments and checks.
- Its tokens expire after an hour and the hub never stores them.
- Only an App can post the check run that a merge gate uses.
- GitHub signs the webhooks the hub receives from it.

## Before you start

- You are an owner of the GitHub organisation (or the personal account).
- The hub is running and `SECRETS_ENCRYPTION_KEY` is set in its environment (the key that encrypts the secrets below in MongoDB).
- You know whether the hub has a public HTTPS address that github.com can reach. If it does not yet, you can still create the App and turn the webhook on later.

## A. Create the App

1. Open GitHub → your organisation → **Settings** → **Developer settings** → **GitHub Apps** → **New GitHub App**. For a personal account use your own profile **Settings** instead.
2. **GitHub App name:** `cross-repo-ai-review` (any unique name works). **Homepage URL:** any URL, for example this project's repo.
3. **Webhook:**
   - Hub reachable from the internet: tick **Active**, set **Webhook URL** to `https://<hub>/webhooks/github`, and **Content type** to `application/json`. Run `openssl rand -hex 32`, paste the result into **Secret**, and keep a copy in a file for step D.
   - Hub not reachable yet: untick **Active**. The hub then finds changes by polling.
4. **Repository permissions.** Set exactly these four and leave everything else on **No access**:

   | Permission | Level |
   | --- | --- |
   | Contents | Read-only |
   | Metadata | Read-only (GitHub selects it for you) |
   | Pull requests | Read and write |
   | Checks | Read and write |

5. **Subscribe to events** (shown only when the webhook is Active): tick **Push** and **Pull request**. The override label (blocking mode) arrives as a Pull request event, so nothing else is needed for it.
6. **Where can this GitHub App be installed?** Choose **Only on this account**.
7. Click **Create GitHub App**. Note the **App ID** at the top of the next page.

## B. Generate the private key

1. On the App's page, scroll to **Private keys** and click **Generate a private key**.
2. A `.pem` file downloads. Treat it like a password: do not commit it, email it or paste it into a chat.

## C. Install the App on your repos

1. In the App's left menu click **Install App**, then **Install** next to your organisation.
2. Choose **Only select repositories** and pick the repos the hub should review. Avoid **All repositories** unless you mean it: the App can then comment on every repo, including ones added later.
3. Click **Install**.

## D. Give the credentials to the hub

Sign in as an admin and use the Setup screen: enter the App ID, paste the contents of the `.pem` file and, if the webhook is Active, the webhook secret, then use **Test connection**. The same is available as `PUT /api/v1/settings/github-app` and `POST /api/v1/settings/github-app/test` (the test shows who the App signed in as and where it is installed; add `gitUrl` to check one repo). The key and the secret are saved encrypted and are never shown again; the hub shows only the App ID and a fingerprint of the key.

Or, on the hub machine, with its environment loaded:

```
pnpm secrets github-app set --app-id <APP_ID> --key-file /path/to/key.pem
pnpm secrets github-webhook set --secret-file /path/to/webhook-secret.txt
pnpm secrets github-app status
```

- Run the second command only if the webhook is Active. The secret must be exactly the one from step A3 (at least 32 characters).
- `status` shows the App id and a fingerprint of the key, never the key.
- Then **delete the `.pem` file** and the secret file. The hub keeps them encrypted in MongoDB and they cannot be read back.

## E. Check that it works

1. Open a pull request on one of the installed repos.
2. Within a few minutes the hub should post a summary comment and a check named `cross-repo-ai-review`.
3. If nothing appears, check in this order:
   1. The App is installed on that repo: App settings → **Install App** → gear icon → **Repository access**.
   2. The permissions are exactly those in step A4. If you changed them later, an owner must accept the change on the installation.
   3. `pnpm secrets github-app status` shows an App id and a key.
   4. Webhook deliveries are green: App settings → **Advanced** → **Recent Deliveries**. A `ping` should come back `200`.

## Day-to-day

- **Add a repo:** installation settings → **Repository access** → add it, then register it in the hub.
- **Rotate the key:** generate a new key in the App settings, run `github-app set` with it, then delete the old key on GitHub.
- **Change permissions:** edit them in the App settings; the owner accepts the change on each installation.
- **Remove access:** uninstall the App, or remove a repo from the installation.

## Other options

A fine-grained token or a CI step per repo also work, but they cannot post the check run as an App and the token is tied to a person. See [Merge gate, comments and notices](../architecture/merge-gate-comments-and-notices.md).
