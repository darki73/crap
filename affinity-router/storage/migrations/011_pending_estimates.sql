-- Usage and prices are append-only. Record missing work in the same transaction
-- as ingestion so a crash before inline pricing never loses the retry.
LOCK TABLE affinity_router.usage_events, affinity_router.cost_estimates IN SHARE ROW EXCLUSIVE MODE;
CREATE TABLE affinity_router.pending_estimates (
 event_id uuid PRIMARY KEY REFERENCES affinity_router.usage_events(event_id) ON DELETE CASCADE
);
INSERT INTO affinity_router.pending_estimates(event_id)
 SELECT e.event_id FROM affinity_router.usage_events e WHERE e.quality='complete'
 AND NOT EXISTS(SELECT FROM affinity_router.cost_estimates c WHERE c.event_id=e.event_id);

CREATE FUNCTION affinity_router.queue_estimates() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 INSERT INTO affinity_router.pending_estimates SELECT event_id FROM events WHERE quality='complete';
 RETURN NULL;
END $$;
CREATE TRIGGER queue_estimates AFTER INSERT ON affinity_router.usage_events
 REFERENCING NEW TABLE AS events FOR EACH STATEMENT EXECUTE FUNCTION affinity_router.queue_estimates();

CREATE FUNCTION affinity_router.dequeue_estimates() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 DELETE FROM affinity_router.pending_estimates q USING estimates e WHERE q.event_id=e.event_id;
 RETURN NULL;
END $$;
CREATE TRIGGER dequeue_estimates AFTER INSERT ON affinity_router.cost_estimates
 REFERENCING NEW TABLE AS estimates FOR EACH STATEMENT EXECUTE FUNCTION affinity_router.dequeue_estimates();
