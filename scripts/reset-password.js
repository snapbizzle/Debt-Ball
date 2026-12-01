// Forgot your password? Run this on the server, then restart the app and create the account again.
// Your debts and budget (state.json) are kept. Docker:  docker compose exec debt-ball node scripts/reset-password.js
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const file = path.join(path.resolve(process.env.DATA_DIR || path.join(root, 'data')), 'auth.json');
if (fs.existsSync(file)) {
  fs.unlinkSync(file);
  console.log(`Removed ${file}. Restart the app; a new setup code will be printed in the log.`);
} else {
  console.log(`No account file at ${file}. Nothing to reset.`);
}
