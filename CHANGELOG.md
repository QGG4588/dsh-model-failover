# Changelog

## 1.2.3
- **Fix auto-switch on auth failures**: `AUTH` (HTTP 401/403 from `dsh-llm-pi-ai` / `dsh-llm-deepseek`, e.g. an expired or revoked provider key) is now in the default retryable codes, so a dead provider key fails over to the next pool model instead of aborting the turn.
- **Fix Web UI panel crash**: `circuits` / `success` / `nowTs` / `pool` were read in the provider rows map before their `const` declarations (TDZ), throwing when a provider row was expanded. Declarations moved above the rows map.
- Tests: added `AUTH` retryable + end-to-end AUTH failover cases.

## 1.2.2
- **Critical fix**: the llm/stream waterfall listener must return an AsyncIterable synchronously. It was declared sync, so it returned a Promise; the upstream dsh-session-checkpoint-policy does yield* next(), which threw TypeError: yield* (intermediate value) is not async iterable and failed the whole turn before any chunk arrived. The listener is now synchronous and awaits downstream inside the generator. Added a regression test (26/26).
## 1.1.0
- Web UI seat beside the composer model picker (provider multi-select, save/clear/enable-disable, recent events)
- Host routes /api/model-failover/{status,set,clear,toggle}

## 1.0.0
- Provider-pool failover on the official agent/request-error recovery point

