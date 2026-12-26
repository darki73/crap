package storage

import (
	"strings"
	"testing"
)

func TestEstimateResponsePlan(t *testing.T) {
	pool := testPool(t)
	ctx := t.Context()
	if err := Migrate(ctx, pool); err != nil {
		t.Fatal(err)
	}
	tx, err := pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer func() {
		if err := tx.Rollback(ctx); err != nil {
			t.Error(err)
		}
	}()
	// Exercise the actual INSERT on a nearly fully priced ledger. Leave only
	// the last event unpriced and give it a matching cache observation.
	_, err = tx.Exec(ctx, `
        SET LOCAL work_mem = '4MB';
        INSERT INTO affinity_router.price_versions
            (provider,model,effective_from,input_rate,cache_read_rate,cache_write_5m_rate,cache_write_1h_rate,output_rate,reasoning_rate,note)
            VALUES ('claude','plan-fixture',now(),4,0.2,5,8,20,20,'Synthetic rate');
        INSERT INTO affinity_router.usage_events
            (event_id,request_id,replica_id,account_id,client_id,provider,model,started_at,finished_at,
             outcome,quality,input_uncached,cache_read,cache_write,output_non_reasoning,output_reasoning,reported_total,response_ref)
            SELECT gen_random_uuid(),i::text,'replica','account','client','claude','plan-fixture',now(),now(),
                   'succeeded','complete',10,20,5,7,0,42,'v1:plan-' || i FROM generate_series(1,30000) i;
        INSERT INTO affinity_router.cost_estimates(event_id,price_id,kind,usd)
            SELECT e.event_id,p.id,'api_equivalent',0 FROM affinity_router.usage_events e
            JOIN affinity_router.price_versions p ON e.model=p.model
            WHERE e.model='plan-fixture' AND e.response_ref <> 'v1:plan-30000';
        INSERT INTO affinity_router.cache_observations SELECT 'v1:plan-' || i,5,3,2 FROM generate_series(1,30000) i;
        ANALYZE affinity_router.usage_events;
        ANALYZE affinity_router.cache_observations;
        ANALYZE affinity_router.cost_estimates;`)
	if err != nil {
		t.Fatal(err)
	}
	var remaining int
	if err := tx.QueryRow(ctx, "SELECT count(*) FROM affinity_router.pending_estimates q JOIN affinity_router.usage_events e USING(event_id) WHERE model='plan-fixture'").Scan(&remaining); err != nil || remaining != 1 {
		t.Fatal("pending set", remaining, err)
	}
	if _, err = tx.Exec(ctx, "SAVEPOINT before_price"); err != nil {
		t.Fatal(err)
	}
	for _, q := range []struct {
		sql string
		arg any
	}{{estimateResponseSQL, "v1:plan-30000"}, {pendingBatch + nextBatch, nil}} {
		rows, err := tx.Query(ctx, "EXPLAIN (ANALYZE, BUFFERS) "+q.sql, q.arg)
		if err != nil {
			t.Fatal(err)
		}
		defer rows.Close()
		inserted := false
		for rows.Next() {
			var line string
			if err := rows.Scan(&line); err != nil {
				t.Fatal(err)
			}
			t.Log(line)
			if strings.TrimSpace(line) == "Tuples Inserted: 1" {
				inserted = true
			}
			if strings.Contains(line, "Seq Scan on usage_events") || strings.Contains(line, "Seq Scan on cost_estimates") ||
				strings.Contains(line, "temp read=") || strings.Contains(line, "temp written=") {
				t.Errorf("unexpected scan or spill: %s", line)
			}
		}
		if err := rows.Err(); err != nil {
			t.Fatal(err)
		}
		if !inserted {
			t.Fatal("expected exactly one inserted price")
		}
		if err := tx.QueryRow(ctx, "SELECT count(*) FROM affinity_router.pending_estimates q JOIN affinity_router.usage_events e USING(event_id) WHERE model='plan-fixture'").Scan(&remaining); err != nil || remaining != 0 {
			t.Fatal("priced key remained queued", remaining, err)
		}
		if _, err = tx.Exec(ctx, "ROLLBACK TO before_price"); err != nil {
			t.Fatal(err)
		}
	}
	// Force a generic prepared plan and put a whole page of unpriceable
	// keys before a known price. The next page must still make progress.
	if _, err = tx.Exec(ctx, `
 SET LOCAL plan_cache_mode=force_generic_plan;
 INSERT INTO affinity_router.usage_events
 (event_id,request_id,replica_id,account_id,client_id,provider,model,started_at,finished_at,
 outcome,quality,input_uncached,cache_read,cache_write,output_non_reasoning,output_reasoning,reported_total)
 SELECT ('00000000-0000-0000-0000-'||lpad(i::text,12,'0'))::uuid,'batch-'||i,'replica','account','client','claude',
 CASE WHEN i=256 THEN 'plan-fixture' ELSE 'rate-missing' END,now(),now(),'succeeded','complete',1,0,0,0,0,1
 FROM generate_series(0,256) i;`); err != nil {
		t.Fatal(err)
	}
	if err = pricePending(ctx, tx, pendingBatch+nextBatch); err != nil {
		t.Fatal(err)
	}
	if err = tx.QueryRow(ctx, `SELECT count(*) FROM affinity_router.pending_estimates q
JOIN affinity_router.usage_events e USING(event_id) WHERE e.request_id LIKE 'batch-%' AND e.model='rate-missing'`).Scan(&remaining); err != nil || remaining != 256 {
		t.Fatal("missing rates dropped", remaining, err)
	}
	if err = tx.QueryRow(ctx, `SELECT count(*) FROM affinity_router.cost_estimates WHERE event_id='00000000-0000-0000-0000-000000000256'`).Scan(&remaining); err != nil || remaining != 1 {
		t.Fatal("did not reach second batch", remaining, err)
	}
}
