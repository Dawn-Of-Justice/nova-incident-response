# Giving Nova read and write access to TinkerCart's repository

Nova gets access to [Dawn-Of-Justice/tinkercart](https://github.com/Dawn-Of-Justice/tinkercart)
through a **GitHub App**, not a personal token: it acts as its own identity (`<app>[bot]`), its
access is limited to that one repository, every action is in the repository's audit log, and the
short-lived tokens it uses expire after an hour. Nova uses it for change requests: drafting an
issue or a pull request with the incident's evidence, a rollback plan and a link back to the
incident, for a person to review and merge. Nova never merges or deploys.

Registering the app and its private key is done by a person (the key is a credential). It takes
about five minutes.

## 1. Register the app

On GitHub: **Settings → Developer settings → GitHub Apps → New GitHub App** (on the account that
owns the repository, `Dawn-Of-Justice`).

| Field | Value |
|---|---|
| GitHub App name | `tinkerbotics-nova` (names are global; "Nova" alone is taken) |
| Homepage URL | `https://github.com/Dawn-Of-Justice/earshot-incident-response` |
| Webhook → Active | **untick** (Nova only calls GitHub; GitHub never calls Nova, which has no public address) |
| Repository permissions | **Contents: Read and write**, **Issues: Read and write**, **Pull requests: Read and write**, Metadata: Read-only (automatic). Nothing else. |
| Organization / account permissions | none |
| Where can this app be installed? | Only on this account |

Create it, then note the **App ID** at the top of its page.

## 2. Install it on the TinkerCart repository only

On the app's page: **Install App → Dawn-Of-Justice → Only select repositories →
`tinkercart` → Install**. The address you land on ends in `/installations/<number>`: that number
is the **Installation ID**.

## 3. Generate the private key and put it in Secret Manager

On the app's page: **Private keys → Generate a private key**. A `.pem` file downloads. Store it,
let Nova's service account read it, and delete the file:

```powershell
gcloud secrets create earshot-github-app-key --replication-policy automatic --data-file "$HOME\Downloads\tinkerbotics-nova.*.private-key.pem" --project hackathon-510415
```

```powershell
gcloud secrets add-iam-policy-binding earshot-github-app-key --member "serviceAccount:earshot-server@hackathon-510415.iam.gserviceaccount.com" --role roles/secretmanager.secretAccessor --project hackathon-510415
```

```powershell
Remove-Item "$HOME\Downloads\tinkerbotics-nova.*.private-key.pem"
```

(The secret keeps the `earshot-` prefix like Nova's other cloud resources; see the README.)

## 4. Tell Nova the ids

The App ID and Installation ID are not secrets. Send them to whoever deploys Nova, or add them to
`nova/backend/deploy/production.env`:

```
GITHUB_APP_ID=<app id>
GITHUB_APP_INSTALLATION_ID=<installation id>
GITHUB_APP_PRIVATE_KEY=sm://earshot-github-app-key
GITHUB_REPOSITORY=Dawn-Of-Justice/tinkercart
```

Done on 2026-12-06: App ID 6084872, installation 189690332, key in `earshot-github-app-key`
(checked: an installation token gets contents, issues and pull requests write on tinkercart only).
Nova's change-request feature reads these. Until it is deployed, the app simply has access and
does nothing.

## Revoking

Uninstall the app from the repository (immediate), or delete the private key on the app's page.
