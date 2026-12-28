# UMS Dashboard

A modular dashboard application for UMS student grades.

## Setup Instructions

1. Clone the repository
2. Install dependencies:
   npm install

3. Start the application:
   npm start

4. Open your browser and navigate to:
   http://localhost:3000

## Publish an Android web update

After testing, committing and pushing your changes to `main`, run `npm run publish:web` for pilot or `npm run publish:web -- --production` for production. Both upload directly to the update service.
Use `npm run publish:web -- --dry-run` for a preview. See [setup, release checks and recovery](updates/README.md).

## Notes
- Ensure you have Node.js installed.
- The application uses a local SQLite database for caching which is automatically created on first run.
- During a UMS outage, enter your credentials as usual to open Schedule and Settings. A new timetable needs an internet connection to the separate Schedule API. Grades, search and account details require a verified UMS login.
- The desktop server holds the temporary password encrypted in memory for up to 30 minutes. Keep the app open to retry automatically. Refreshing the page keeps the pending session; restarting the server or letting the session expire requires re-entry. Logging out discards the temporary password.
- Startup removes the legacy plaintext `users` table. Do not distribute the database or backups.
- Android build 23 uses Android Keystore for saved passwords. See [credential protection](docs/android-updates.md#credentials-and-trust-boundaries) and [publishing a signed pilot update](updates/README.md).
- With the account-specific cache update, Android keeps marks, GPA, academic years and current courses separately for each verified account. Grades remain unencrypted in app-local storage. On an unlocked device, selecting a saved account can restore its grades offline. On a shared device, remove the saved account after signing out to delete its cached grades. Signing out still clears profile details and downloaded timetables.
