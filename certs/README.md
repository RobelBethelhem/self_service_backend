# CA certificates trusted by the backend

Every `.pem`, `.crt` or `.cer` file in this folder is trusted when the backend calls
internal HTTPS services (today: Zemen AI, `routes/rms/ZemenAi.js`). Both formats that
Windows and browsers export work: **Base-64** and **DER**.

Put the bank's own CA certificate here, the one that issues internal server
certificates. Zemen AI's certificate is issued by **`zemenbank-MBDCP04-CA`**, the bank's
Active Directory CA. Bank PCs trust it because domain policy installs it. Node does not
use that list unless the server is joined to the domain, so it is kept here instead.

How to get it (on any bank PC where https://zemenai.zemenbank.com opens without a warning):

1. Open https://zemenai.zemenbank.com in Chrome or Edge.
2. Click the icon left of the address, then **Connection is secure** → **Certificate is valid**.
3. Open the **Details** tab and select `zemenbank-MBDCP04-CA` in the certificate hierarchy at the top.
4. Click **Export…** and save it here as `zemenbank-MBDCP04-CA.crt`.

Saving a file here restarts the backend by itself (see `watchedFiles` in `web.config`).
Admins can confirm it in Ask AI → **Connection check**, which lists the files read from
this folder.

CA certificates are public; they are safe to commit. **Never put a private key here.**
