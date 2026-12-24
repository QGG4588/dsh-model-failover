# Changelog

## 1.3.0
- **Fix failover on DSH >= 0.2.2** (`agent/request proposed "X" after step preparation fixed "Y"; use agent.model.select() before step preparation`): `agent-loop.prepareRequest` now rejects any `agent/request` rewrite of provider/model. The plugin no longer rewrites the request; instead:
  - captures the step's fixed `modelSelection` object from `agent/pre-step` (same object `prepareRequest` uses);
  - on a retryable failure, rewrites that object to the next healthy pool candidate and calls `agent.model.select(candidate)` so later steps/turns keep the new model, then returns `retry` (in-step retry now passes the guard);
  - if the step selection snapshot is missing or frozen it returns the original error instead of returning `retry` (never trips the guard / never turns a provider error into a harness error).
- **sticky=false semantics on the new selection chain**: on `agent/turn-stopping`, if the original model has left circuit cooldown, the session selection is switched back; while the original is still cooling (or sticky=true) the fallback model stays selected. Manual user switches are not overridden.
- Removed the preemptive rewrite in `agent/request` (it could not pass the guard); `pickHealthyRoute` still prefers non-circuit candidates when failing over. Unknown failed route no longer guesses candidates.
- Tests: 33/33 (new guard-emulating loop harness, revert/restore, frozen/missing selection, candidate skipping of open circuits).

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

