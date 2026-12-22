import { trace, metrics } from '@opentelemetry/api';
import type { Tracer, Meter } from '@opentelemetry/api';

/**
 * OpenTelemetry bootstrap (ARCHITECTURE §8). No exporter is registered by default,
 * so the global providers return no-op tracers/meters — a real SDK/exporter is wired
 * per environment in a later phase. This keeps the dependency surface tiny for phase 0.
 */
let initialized = false;

export function initTelemetry(): void {
  // Intentionally a no-op today: registering no provider means the API returns
  // no-op implementations, which is the desired default.
  initialized = true;
}

export function isTelemetryInitialized(): boolean {
  return initialized;
}

export function getTracer(name: string, version?: string): Tracer {
  return trace.getTracer(name, version);
}

export function getMeter(name: string, version?: string): Meter {
  return metrics.getMeter(name, version);
}
