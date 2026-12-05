# Barangay Pinya Portal

Website, resident services and admin console for Barangay Pinya, Labo, Camarines Norte.

## Two separate websites

| Address | For | What it has |
|---|---|---|
| `http://localhost:3000/` | Residents and the public | Tabs: Home, About, Officials, Services, Announcements, Contact, Resident Portal. Register, log in, request documents, reserve facilities. |
| `http://localhost:3000/admin` | Barangay officials | Sign-in screen first, then the full console: dashboard, resident profiles, certificates and printing, facilities, registration verification, officials and signatories, admin password. |

The resident website has no admin code and no admin link. Residents and admins sign in separately, and a resident session can never read admin data.

## Run it

Double-click `start.bat` (Windows) or run `./start.sh` (Mac/Linux). It installs what is needed and asks for an admin password on first run.

By hand:

```bash
npm install
ADMIN_PASSWORD=choose-a-password npm start   # or omit it: a random one is printed on first run
```

Open the addresses above through the running server. Opening the HTML files directly will not work.

## How residents join

1. A person registers on the website and receives a **Validation No.** (like `VR-2026-AB12C`).
2. In **Admin > Admin Portal > Resident Registrations** the admin finds the person (search by Validation No.) and verifies them:
   - **Walk in:** the person shows one valid ID at the Barangay Hall; the admin records the ID type (the number is never stored).
   - **By phone or email:** the admin contacts them using the details they registered with. Email and SMS are not sent automatically; staff make the call or send the message.
3. Verifying creates the resident record and Barangay ID. The person can then log in and request documents.

Residents added earlier at the hall log in with their Barangay ID and birthdate (`YYYY-MM-DD`) until they set their own password under Account.

## Certificates and non-residents

When a name is typed on a certificate (or a certificate is printed), the server checks it against the verified resident list. If it is not there, a warning pop-up offers: use a similar resident, cancel, or issue anyway with a written reason. Overrides are saved in the certificate history.

## Data

Everything is stored by the server in `data/database.json` (created automatically, not tracked by git). Starter records are in `lib/seed.js` and used only on first run. Passwords are stored hashed.

## Not included

The About tab does not contain a mission, vision or history because none was provided. Add the text to `public/index.html` (tab-about).
