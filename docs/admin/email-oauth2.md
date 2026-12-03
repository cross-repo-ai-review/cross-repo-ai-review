# Email sign-in with OAuth2 (Microsoft 365 and Google)

> **Read this first: this has not been tested against a real Microsoft 365 tenant, and it may or may not work.**
> The hub's code is tested against fake token and mail servers only. The Microsoft 365 steps below follow
> Microsoft's documentation, but nobody has run them end to end. If it does not work for you, the
> fallbacks are an SMTP relay or an app password (Email Settings, **Password** sign-in), and please report
> what you saw. The Google **refresh token** method was set up and a test email was sent and received on 22 November
> 2026, and the Google **service account** method has not been tried at all.

Use this when your mail provider no longer accepts a password for SMTP. Open **Settings, Email** and pick the
sign-in method. The hub then sends as a mailbox with a token instead of a password. The mail server is fixed
for each provider (`smtp.office365.com` or `smtp.gmail.com`, port 587, STARTTLS) and cannot be changed.

Secrets (the client secret, the refresh token, the service account key) are saved encrypted, are never shown
again and need `SECRETS_ENCRYPTION_KEY` on the hub. Replacing one means entering it again. Leaving it empty
keeps the one saved.

## Microsoft 365

The hub gets a token for an application of yours with the client credentials grant and signs in as one mailbox.
You need to be an administrator of the Microsoft 365 tenant. The steps follow
[Microsoft's guide](https://learn.microsoft.com/en-us/exchange/client-developer/legacy-protocols/how-to-authenticate-an-imap-pop-smtp-application-by-using-oauth).

1. In the Microsoft Entra admin center, **App registrations**, make a new registration. Note the
   **Application (client) ID** and the **Directory (tenant) ID**.
2. **Certificates and secrets**, make a **client secret**. Copy its **Value** now (not the Secret ID). It is
   shown once and it expires, so note the date.
3. **API permissions**, add a permission, **APIs my organization uses**, **Office 365 Exchange Online**,
   **Application permissions**, **SMTP.SendAsApp**. Then **Grant admin consent**.
4. In Exchange Online PowerShell, register the application's service principal. Use the **Object ID of the
   Enterprise application** (Entra, Enterprise applications), not the Object ID of the App registration, or
   the login fails:

   ```powershell
   Install-Module -Name ExchangeOnlineManagement
   Connect-ExchangeOnline -Organization <tenant id>
   New-ServicePrincipal -AppId <application id> -ObjectId <enterprise application object id>
   Get-ServicePrincipal | fl
   ```

5. Give that service principal access to the mailbox the hub sends as:

   ```powershell
   Add-MailboxPermission -Identity "hub@contoso.com" -User <service principal id> -AccessRights FullAccess
   ```

   If the hub sends *as another address*, the mailbox also needs `Add-RecipientPermission` for it.
6. Make sure SMTP AUTH is allowed for that mailbox in Exchange.
7. In the hub: **Microsoft 365**, enter the tenant id, the client id, the mailbox and the client secret, save, and
   press **Send a test email**.

A `535 5.7.3` answer almost always means step 4 or 5 is missing or used the wrong id.

## Google

Two ways. Both sign in as one mailbox to `smtp.gmail.com`.

### Refresh token (any Google account, including a personal one)

You make an OAuth client and a refresh token once, outside the hub, and enter them. The hub never shows a
consent screen.

1. In the [Google Cloud console](https://console.cloud.google.com/), make a project. **APIs and services,
   OAuth consent screen**: choose **External**, add your own address as a **test user** and add the scope
   `https://mail.google.com/`.
2. **Credentials, create credentials, OAuth client ID**, type **Web application**, with the authorised
   redirect URI `https://developers.google.com/oauthplayground`. Note the client id and the client secret.
3. Open the [OAuth 2.0 Playground](https://developers.google.com/oauthplayground), the gear icon, tick
   **Use your own OAuth credentials** and enter the client id and secret. Authorise the scope
   `https://mail.google.com/` with the mailbox's account, then **Exchange authorization code for tokens**.
   Copy the **refresh token**.
4. In the hub: **Google, refresh token**, enter the mailbox, the client id, the client secret and the refresh
   token, save, and press **Send a test email**.

A refresh token from an app that is still in **Testing** stops working after 7 days. Publishing the app (an
unverified app is limited to 100 users and shows a warning when you consent) removes that limit. Check
Google's current rules, they change.

### Service account (Google Workspace only)

For a Workspace mailbox without a person present. It does not work for `@gmail.com` accounts.

1. Make a service account in a Cloud project and download its **JSON key**.
2. In the Workspace admin console, **Security, API controls, Domain-wide delegation**, add the service
   account's client id with the scope `https://mail.google.com/`.
3. In the hub: **Google, service account**, enter the mailbox (a real user of your domain) and paste the JSON
   key. Only its email and private key are read, and the private key is saved encrypted.

## Failures and what they mean

The test mail and the error toast name the problem in words. The hub never shows the provider's raw error text.

| Message | Usually |
| --- | --- |
| The client secret is wrong | The secret's Secret ID was copied instead of its Value |
| The client secret has expired | Make a new secret and save it |
| The application (client) id is not found in that tenant | Wrong client id or tenant id |
| The tenant admin has not given consent | Step 3 above, **Grant admin consent** |
| The refresh token is no longer valid | Make a new one (see the 7 day rule) |
| The service account is not allowed to act as that mailbox | Domain-wide delegation is missing or has the wrong scope |
| Microsoft 365 refused the login | Step 4 or 5 above, or SMTP AUTH is off |
