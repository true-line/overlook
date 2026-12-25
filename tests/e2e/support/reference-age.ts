import { execFileSync } from 'node:child_process';
import path from 'node:path';

export function referenceAge(age: string, directory: string, password: string, args: readonly string[]): void {
  execFileSync('python3', [path.join(import.meta.dirname, 'age-recovery.py'), age, ...args], {
    input: password + '\n',
    stdio: 'pipe',
    cwd: directory,
    env: { PATH: '/usr/bin:/bin', HOME: directory, LC_ALL: 'C.UTF-8' },
    timeout: 40_000,
  });
}
