import { portableCredentialProblem, type PortableCredentialProblem } from '../../../shared/ipc/portable-channels.js';

export class PortableCredentialError extends Error {
  constructor(readonly problem: PortableCredentialProblem) {
    super(problem);
  }
}

export class RememberedKeyUnusableError extends PortableCredentialError {
  constructor(readonly keyId: string) {
    super('remembered-key-unusable');
  }
}

export function portableProblemCode(problem: unknown): PortableCredentialProblem | undefined {
  const parsed = portableCredentialProblem.safeParse(problem);
  return parsed.success ? parsed.data : undefined;
}
