// Spec §6 — server-side only. Timeouts, bounded retries, error mapping, usage logging.
const Anthropic = require('@anthropic-ai/sdk');
const {
  RateLimitedError,
  UpstreamTimeoutError,
  UpstreamUnavailableError,
  InternalError,
  AppError,
} = require('./errors');

const client = new Anthropic({
  timeout: 120_000, // ≥ 120 s for non-streaming calls; proxies in front must allow at least as long
  maxRetries: 3, // SDK retries 429/5xx/529/timeouts with backoff and honors retry-after
});

function isBillingError(err) {
  return err.status === 402 || /credit balance|billing/i.test(err.message || '');
}

function mapClaudeError(err, { alert }) {
  if (err instanceof AppError) return err;
  if (err instanceof Anthropic.APIConnectionTimeoutError || err.name === 'AbortError') {
    return new UpstreamTimeoutError({ cause: err });
  }
  if (isBillingError(err)) {
    alert('claude_billing_error', { message: err.message });
    return new UpstreamUnavailableError({ cause: err });
  }
  if (err.status === 429) return new RateLimitedError(Number(err.headers?.['retry-after']) || undefined, { cause: err });
  if (err.status === 500 || err.status === 529 || err.status === 503) return new UpstreamUnavailableError({ cause: err });
  if (err instanceof Anthropic.APIConnectionError) return new UpstreamUnavailableError({ cause: err });
  // 400 / 401 / 403 — our bug or key problem: not retryable, log full error
  return new InternalError({ cause: err });
}

/**
 * Non-streaming call. Use streamMessage / a background job for anything that can
 * exceed ~1,000 output tokens or the platform's request limit.
 */
async function createMessage(params, { log, alert }) {
  const started = Date.now();
  try {
    const { data, response } = await client.messages.create(params).withResponse();
    log.info({
      model: data.model,
      inputTokens: data.usage.input_tokens,
      outputTokens: data.usage.output_tokens,
      latencyMs: Date.now() - started,
      stopReason: data.stop_reason,
      anthropicRequestId: response.headers.get('request-id'),
    }, 'claude call');
    if (data.stop_reason === 'max_tokens') {
      // Incomplete — callers must not save this as a final result.
      return { ...data, incomplete: true };
    }
    return data;
  } catch (err) {
    log.error({ err, latencyMs: Date.now() - started, anthropicRequestId: err.headers?.['request-id'] }, 'claude call failed');
    throw mapClaudeError(err, { alert });
  }
}

module.exports = { client, createMessage, mapClaudeError };
