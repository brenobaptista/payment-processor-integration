import { execSync } from 'child_process';

/**
 * Makes `npm run test:e2e` fully self-contained: ensures the throwaway test
 * database schema exists before the suite runs. The e2e spec also points
 * `DATABASE_URL` at `test.db`, so no separate setup step is required from the
 * reviewer.
 */
export default async function globalSetup(): Promise<void> {
  process.env.DATABASE_URL = 'file:./test.db';
  execSync('npx prisma db push --skip-generate', { stdio: 'pipe' });
}
