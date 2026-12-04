import type { ExternalOpenRuntime, ExternalOpenRuntimeOptions } from './import/external-open-runtime.js';

export type StartupMode = 'desktop' | 'headless' | 'drag-probe';

interface StartupIntakeDependencies {
  readonly createExternalOpenRuntime: (options: ExternalOpenRuntimeOptions) => ExternalOpenRuntime;
  readonly createHeadlessExternalOpenRuntime: () => ExternalOpenRuntime;
  readonly registerSingleInstance: () => void;
  readonly registerEarlyRuntime: () => void;
}

export function startIntake(
  mode: StartupMode,
  userDataOverride: string | undefined,
  dependencies: StartupIntakeDependencies,
): ExternalOpenRuntime {
  if (mode === 'headless') return dependencies.createHeadlessExternalOpenRuntime();
  if (mode === 'drag-probe') {
    dependencies.registerEarlyRuntime();
    return dependencies.createHeadlessExternalOpenRuntime();
  }
  const intake = dependencies.createExternalOpenRuntime({
    isolatedHarnessProfile: userDataOverride !== undefined && userDataOverride !== '',
  });
  dependencies.registerSingleInstance();
  dependencies.registerEarlyRuntime();
  return intake;
}
