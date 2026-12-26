-- All source tables except the journal are append-only. Capture only committed
-- inserts (including bulk pricing and out-of-order spool deliveries). Hold writes
-- through the initial backfill so no event is counted twice or missed.
LOCK TABLE affinity_router.usage_events, affinity_router.request_journal,
 affinity_router.cache_observations, affinity_router.cost_estimates IN SHARE ROW EXCLUSIVE MODE;
CREATE INDEX usage_latest ON affinity_router.usage_events (started_at DESC, event_id DESC);

CREATE TABLE affinity_router.ledger_groups AS
 SELECT provider,model,account_id,service_tier,count(*) attempts,count(reported_total) known_totals,
 sum(reported_total) tokens, count(*) FILTER (WHERE quality='complete') complete,
 count(*) FILTER (WHERE outcome='failed') failed, sum(input_uncached) input_uncached,
 sum(output_non_reasoning) output, sum(output_reasoning) reasoning,
 sum(cache_read) cache_read, sum(cache_write) cache_write
 FROM affinity_router.usage_events GROUP BY provider,model,account_id,service_tier;
ALTER TABLE affinity_router.ledger_groups ADD PRIMARY KEY(provider,model,account_id,service_tier);

CREATE TABLE affinity_router.ledger_parties AS
 SELECT 'client'::text kind,client_id id,count(*) attempts,count(reported_total) known_totals,sum(reported_total) tokens
 FROM affinity_router.usage_events GROUP BY client_id
 UNION ALL
 SELECT 'session',session_id,count(*),count(reported_total),sum(reported_total)
 FROM affinity_router.usage_events WHERE session_id IS NOT NULL GROUP BY session_id;
ALTER TABLE affinity_router.ledger_parties ADD PRIMARY KEY(kind,id);
CREATE INDEX ledger_party_rank ON affinity_router.ledger_parties(kind,attempts DESC,id);

CREATE TABLE affinity_router.ledger_costs AS
 SELECT kind,pricing_basis,count(*) attempts,sum(usd) usd FROM affinity_router.cost_estimates GROUP BY kind,pricing_basis;
ALTER TABLE affinity_router.ledger_costs ADD PRIMARY KEY(kind,pricing_basis);

-- Keep only successful requests awaiting usage. The grace period is applied
-- at read time so a request can age past it even when all traffic stops.
CREATE TABLE affinity_router.ledger_missing AS
 SELECT id,trace_ref,completed_at FROM affinity_router.request_journal j
 WHERE trace_ref IS NOT NULL AND outcome='succeeded' AND completed_at IS NOT NULL
 AND NOT EXISTS (SELECT FROM affinity_router.usage_events u WHERE u.trace_ref=j.trace_ref);
ALTER TABLE affinity_router.ledger_missing ADD PRIMARY KEY(id);
CREATE INDEX ledger_missing_trace ON affinity_router.ledger_missing(trace_ref);

CREATE TABLE affinity_router.ledger_health AS
 SELECT true singleton, count(*) admitted,count(completed_at) completed,
 count(*) FILTER (WHERE trace_ref IS NULL) unlinked_journal,
 (SELECT count(*) FROM affinity_router.usage_events WHERE trace_ref IS NULL) unlinked_usage,
 (SELECT count(DISTINCT j.trace_ref) FROM affinity_router.request_journal j WHERE j.trace_ref IS NOT NULL
  AND EXISTS(SELECT FROM affinity_router.usage_events u WHERE u.trace_ref=j.trace_ref)) matched
 FROM affinity_router.request_journal;
ALTER TABLE affinity_router.ledger_health ADD PRIMARY KEY(singleton);

CREATE TABLE affinity_router.ledger_cache AS
 SELECT true singleton,sum(cache_write_5m) five_minute,sum(cache_write_1h) one_hour,
 coalesce(sum(cache_write) FILTER(WHERE cache_write>0 AND cache_write_5m IS NULL),0) unknown_tokens,
 count(*) FILTER(WHERE cache_write>0 AND cache_write_5m IS NULL) unknown_requests
 FROM affinity_router.usage_with_cache WHERE provider='claude';
ALTER TABLE affinity_router.ledger_cache ADD PRIMARY KEY(singleton);

-- Preserve NULL until a token measurement is actually available.
CREATE FUNCTION affinity_router.add_tokens(a numeric,b numeric) RETURNS numeric
 LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$ SELECT coalesce(a+b,a,b) $$;

-- These small updates run on asynchronous delivery, outside inference. Lock
-- the summary row before reading the opposite side of a late-arriving pair.
-- Each subsequent statement in these volatile triggers sees newly committed rows.
CREATE FUNCTION affinity_router.record_usage() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE matches bigint;
BEGIN
 IF NOT EXISTS(SELECT FROM events) THEN RETURN NULL; END IF;
 PERFORM FROM affinity_router.ledger_health FOR UPDATE;
 -- A trace becomes matched only on the first batch on its second side.
 -- Probe both existing trace indexes instead of storing another copy of every key.
 SELECT count(*) INTO matches FROM (
   SELECT trace_ref,count(*) n FROM events WHERE trace_ref IS NOT NULL GROUP BY trace_ref
 ) batch WHERE (SELECT 1 FROM affinity_router.request_journal j WHERE j.trace_ref=batch.trace_ref LIMIT 1)=1
 AND (SELECT count(*) FROM affinity_router.usage_events u WHERE u.trace_ref=batch.trace_ref)=batch.n;
 IF matches>0 THEN
   DELETE FROM affinity_router.ledger_missing m USING events e WHERE m.trace_ref=e.trace_ref;
 END IF;
 UPDATE affinity_router.ledger_health SET matched=matched+matches,
   unlinked_usage=unlinked_usage+(SELECT count(*) FROM events WHERE trace_ref IS NULL);

 INSERT INTO affinity_router.ledger_groups AS g
 SELECT provider,model,account_id,service_tier,count(*),count(reported_total),sum(reported_total),
   count(*) FILTER(WHERE quality='complete'),count(*) FILTER(WHERE outcome='failed'),
   sum(input_uncached),sum(output_non_reasoning),sum(output_reasoning),sum(cache_read),sum(cache_write)
 FROM events GROUP BY provider,model,account_id,service_tier
 ON CONFLICT(provider,model,account_id,service_tier) DO UPDATE SET
   attempts=g.attempts+excluded.attempts,known_totals=g.known_totals+excluded.known_totals,
   complete=g.complete+excluded.complete,failed=g.failed+excluded.failed,
   tokens=affinity_router.add_tokens(g.tokens,excluded.tokens),
   input_uncached=affinity_router.add_tokens(g.input_uncached,excluded.input_uncached),
   output=affinity_router.add_tokens(g.output,excluded.output),
   reasoning=affinity_router.add_tokens(g.reasoning,excluded.reasoning),
   cache_read=affinity_router.add_tokens(g.cache_read,excluded.cache_read),
   cache_write=affinity_router.add_tokens(g.cache_write,excluded.cache_write);
 INSERT INTO affinity_router.ledger_parties AS p
 SELECT kind,id,count(*),count(reported_total),sum(reported_total)
 FROM events CROSS JOIN LATERAL (VALUES ('client',client_id),('session',session_id)) parties(kind,id)
 WHERE id IS NOT NULL GROUP BY kind,id
 ON CONFLICT(kind,id) DO UPDATE SET attempts=p.attempts+excluded.attempts,known_totals=p.known_totals+excluded.known_totals,
   tokens=affinity_router.add_tokens(p.tokens,excluded.tokens);

 PERFORM FROM affinity_router.ledger_cache FOR UPDATE;
 UPDATE affinity_router.ledger_cache SET
   five_minute=affinity_router.add_tokens(five_minute,t.five),
   one_hour=affinity_router.add_tokens(one_hour,t.hourly),
   unknown_tokens=unknown_tokens+coalesce(t.unknown,0),unknown_requests=unknown_requests+t.requests
 FROM (SELECT sum(o.cache_write_5m) five,sum(o.cache_write_1h) hourly,
   sum(e.cache_write) FILTER(WHERE e.cache_write>0 AND o.cache_write_5m IS NULL) unknown,
   count(*) FILTER(WHERE e.cache_write>0 AND o.cache_write_5m IS NULL) requests
   FROM events e LEFT JOIN LATERAL (
     SELECT cache_write_5m,cache_write_1h FROM affinity_router.cache_observations
     WHERE response_ref=e.response_ref AND cache_write=e.cache_write LIMIT 1
   ) o ON true WHERE e.provider='claude') t;
 RETURN NULL;
END $$;
CREATE TRIGGER record_usage AFTER INSERT ON affinity_router.usage_events
 REFERENCING NEW TABLE AS events FOR EACH STATEMENT EXECUTE FUNCTION affinity_router.record_usage();

-- Journal upserts can fill a missing trace or completion but never replace
-- either. PostgreSQL supplies separate transition tables for inserts and updates.
CREATE FUNCTION affinity_router.record_journal() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE old_completed bigint:=0; old_unlinked bigint:=0; added bigint:=0;
        known text[]:='{}'; matches bigint;
BEGIN
 IF NOT EXISTS(SELECT FROM entries) THEN RETURN NULL; END IF;
 PERFORM FROM affinity_router.ledger_health FOR UPDATE;
 IF TG_OP='UPDATE' THEN
   SELECT count(completed_at),count(*) FILTER(WHERE trace_ref IS NULL),
     coalesce(array_agg(trace_ref) FILTER(WHERE trace_ref IS NOT NULL),'{}')
   INTO old_completed,old_unlinked,known FROM previous;
 ELSE
   SELECT count(*) INTO added FROM entries;
 END IF;

 SELECT count(*) INTO matches FROM (
   SELECT trace_ref,count(*) n FROM entries WHERE trace_ref IS NOT NULL AND trace_ref<>ALL(known) GROUP BY trace_ref
 ) batch WHERE (SELECT 1 FROM affinity_router.usage_events u WHERE u.trace_ref=batch.trace_ref LIMIT 1)=1
 AND (SELECT count(*) FROM affinity_router.request_journal j WHERE j.trace_ref=batch.trace_ref)=batch.n;
 UPDATE affinity_router.ledger_health SET admitted=admitted+added,matched=matched+matches,
   completed=completed-old_completed+(SELECT count(completed_at) FROM entries),
   unlinked_journal=unlinked_journal-old_unlinked+(SELECT count(*) FROM entries WHERE trace_ref IS NULL);

 INSERT INTO affinity_router.ledger_missing
 SELECT id,trace_ref,completed_at FROM entries e
 WHERE trace_ref IS NOT NULL AND outcome='succeeded' AND completed_at IS NOT NULL
 AND (SELECT 1 FROM affinity_router.usage_events u WHERE u.trace_ref=e.trace_ref LIMIT 1) IS NULL
 ON CONFLICT DO NOTHING;
 RETURN NULL;
END $$;
CREATE TRIGGER record_journal AFTER INSERT ON affinity_router.request_journal
 REFERENCING NEW TABLE AS entries FOR EACH STATEMENT EXECUTE FUNCTION affinity_router.record_journal();
CREATE TRIGGER complete_journal AFTER UPDATE ON affinity_router.request_journal
 REFERENCING OLD TABLE AS previous NEW TABLE AS entries FOR EACH STATEMENT EXECUTE FUNCTION affinity_router.record_journal();

CREATE FUNCTION affinity_router.record_cache() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF NOT EXISTS(SELECT FROM observations) THEN RETURN NULL; END IF;
 PERFORM FROM affinity_router.ledger_cache FOR UPDATE;
 UPDATE affinity_router.ledger_cache SET
   five_minute=affinity_router.add_tokens(five_minute,t.five),
   one_hour=affinity_router.add_tokens(one_hour,t.hourly),
   unknown_tokens=unknown_tokens-t.tokens,unknown_requests=unknown_requests-t.requests
 FROM (SELECT sum(n::numeric*cache_write_5m) five,sum(n::numeric*cache_write_1h) hourly,
     sum(n::numeric*cache_write) tokens,coalesce(sum(n) FILTER(WHERE cache_write>0),0) requests
   FROM observations o CROSS JOIN LATERAL (
     SELECT count(*) n FROM affinity_router.usage_events
     WHERE provider='claude' AND response_ref=o.response_ref AND cache_write=o.cache_write
   ) e WHERE n>0) t WHERE t.tokens IS NOT NULL;
 RETURN NULL;
END $$;
CREATE TRIGGER record_cache AFTER INSERT ON affinity_router.cache_observations
 REFERENCING NEW TABLE AS observations FOR EACH STATEMENT EXECUTE FUNCTION affinity_router.record_cache();

CREATE FUNCTION affinity_router.record_costs() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 INSERT INTO affinity_router.ledger_costs AS c
 SELECT kind,pricing_basis,count(*),sum(usd) FROM estimates GROUP BY kind,pricing_basis ORDER BY kind,pricing_basis
 ON CONFLICT(kind,pricing_basis) DO UPDATE SET attempts=c.attempts+excluded.attempts,usd=c.usd+excluded.usd;
 RETURN NULL;
END $$;
CREATE TRIGGER record_costs AFTER INSERT ON affinity_router.cost_estimates
 REFERENCING NEW TABLE AS estimates FOR EACH STATEMENT EXECUTE FUNCTION affinity_router.record_costs();
