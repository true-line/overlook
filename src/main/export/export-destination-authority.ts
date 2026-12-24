import { randomUUID } from 'node:crypto';
import type { DriveDestination } from './google-drive/authority.js';
import type { PortableDirectory } from './portable/staging.js';

const DEFAULT_LIFETIME_MS = 5 * 60 * 1000;

interface ScopedDriveDestination extends DriveDestination {
  readonly assertCurrent: () => void;
}

interface DestinationGrant {
  readonly authorization: string;
  readonly destination: string;
  readonly expiresAt: number;
  readonly request: string;
  readonly portable: PortableDirectory | undefined;
  readonly drive: ScopedDriveDestination | undefined;
}

interface ConsumedDestination extends Pick<DestinationGrant, 'destination' | 'portable' | 'drive'> {
  readonly signal?: AbortSignal;
  readonly release?: () => void;
}

function requestFingerprint(request: unknown): string {
  // Disclosure consent is obtained at Export, after the native folder picker.
  // Its independent authority binds the disclosure request and selection.
  return JSON.stringify(request, (key: string, value: unknown) => (key === 'consent' ? undefined : value));
}

/** One-use proof that a renderer chose a destination through main's native picker. */
export class ExportDestinationAuthority {
  readonly #bySender = new Map<number, DestinationGrant>();
  readonly #active = new Map<string, { senderId: number; controller: AbortController }>();

  constructor(private readonly lifetimeMs = DEFAULT_LIFETIME_MS) {}

  issue(
    senderId: number,
    request: unknown,
    destination: string,
    now = Date.now(),
    portable?: PortableDirectory,
    drive?: ScopedDriveDestination,
  ): string {
    this.#prune(now);
    drive?.assertCurrent();
    const authorization = randomUUID();
    this.#bySender.set(senderId, {
      authorization,
      destination,
      expiresAt: now + this.lifetimeMs,
      request: requestFingerprint(request),
      portable,
      drive,
    });
    return authorization;
  }

  consume(senderId: number, request: unknown, authorization: string, now = Date.now()): string {
    const grant = this.consumeGrant(senderId, request, authorization, now);
    grant.release?.();
    return grant.destination;
  }

  consumeGrant(senderId: number, request: unknown, authorization: string, now = Date.now()): ConsumedDestination {
    this.#prune(now);
    const grant = this.#bySender.get(senderId);
    if (grant?.authorization !== authorization || grant.request !== requestFingerprint(request)) {
      throw new Error('export destination authorization is invalid or expired');
    }
    this.#bySender.delete(senderId);
    grant.drive?.assertCurrent();
    if (grant.portable === undefined && grant.drive === undefined) return grant;
    const controller = new AbortController();
    this.#active.set(authorization, { senderId, controller });
    return {
      destination: grant.destination,
      portable: grant.portable,
      drive: grant.drive,
      signal: controller.signal,
      release: () => {
        this.#active.delete(authorization);
      },
    };
  }

  revoke(senderId: number, authorization: string, now = Date.now()): boolean {
    this.#prune(now);
    const active = this.#active.get(authorization);
    if (active?.senderId === senderId) {
      active.controller.abort();
      this.#active.delete(authorization);
      return true;
    }
    const grant = this.#bySender.get(senderId);
    if (grant?.authorization !== authorization) return false;
    this.#bySender.delete(senderId);
    return true;
  }

  #prune(now: number): void {
    for (const [senderId, grant] of this.#bySender) {
      if (grant.expiresAt <= now) this.#bySender.delete(senderId);
    }
  }
}
