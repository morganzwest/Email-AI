/**
 * OpenTelemetry, OTLP over HTTP (manifest section 1). Spans cover the ingest,
 * classify, commit chain; the correlation id threaded through payloads is what
 * ties a single message's journey together end to end.
 */
import { NodeSDK } from '@opentelemetry/sdk-node';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import { Resource } from '@opentelemetry/resources';
import { ATTR_SERVICE_NAME, ATTR_SERVICE_VERSION } from '@opentelemetry/semantic-conventions';
import { env } from '../env.ts';

let sdk: NodeSDK | null = null;

export function startTracing(): void {
  if (sdk !== null) return;
  sdk = new NodeSDK({
    resource: new Resource({
      [ATTR_SERVICE_NAME]: 'mailtriage-worker',
      [ATTR_SERVICE_VERSION]: '1.0.0',
    }),
    traceExporter: new OTLPTraceExporter(),
  });
  sdk.start();
}

export async function stopTracing(): Promise<void> {
  if (sdk === null) return;
  await sdk.shutdown();
  sdk = null;
}

export const TRACING_ENABLED = env.NODE_ENV === 'production';
