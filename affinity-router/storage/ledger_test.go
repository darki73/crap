package storage

import (
	"fmt"
	"sync"
	"testing"
	"time"
)

// Compare the read models to source rows, including old unlinked data in the
// test database. Delivery order, retry count and races must not affect totals.
func TestIncrementalLedger(t *testing.T) {
	p := testPool(t)
	ctx := t.Context()
	if err := Migrate(ctx, p); err != nil {
		t.Fatal(err)
	}
	check := func() {
		t.Helper()
		cutoff := time.Now().Add(-30 * time.Second)
		want, err := Reconcile(ctx, p, cutoff)
		if err != nil {
			t.Fatal(err)
		}
		var got Coverage
		var balanced bool
		err = p.QueryRow(ctx, `SELECT matched,unlinked_journal,unlinked_usage,
     (SELECT count(*) FROM affinity_router.ledger_missing WHERE completed_at<$1),
     (admitted,completed)=(SELECT count(*),count(completed_at) FROM affinity_router.request_journal)
     FROM affinity_router.ledger_health`, cutoff).Scan(&got.MatchedTraces, &got.UnlinkedJournal, &got.UnlinkedUsage, &got.CompletedWithoutUsage, &balanced)
		if err != nil || got != want || !balanced {
			t.Fatalf("journal mismatch got=%+v want=%+v balanced=%v err=%v", got, want, balanced, err)
		}
		err = p.QueryRow(ctx, `SELECT
    (five_minute,one_hour,unknown_tokens,unknown_requests) IS NOT DISTINCT FROM
      (SELECT row(sum(cache_write_5m),sum(cache_write_1h),coalesce(sum(cache_write) FILTER(WHERE cache_write>0 AND cache_write_5m IS NULL),0),
         count(*) FILTER(WHERE cache_write>0 AND cache_write_5m IS NULL))
       FROM affinity_router.usage_with_cache WHERE provider='claude')
    AND NOT EXISTS(SELECT provider,model,account_id,service_tier,count(*),count(reported_total),sum(reported_total),count(*) FILTER(WHERE quality='complete'),
     count(*) FILTER(WHERE outcome='failed'),sum(input_uncached),sum(output_non_reasoning),sum(output_reasoning),sum(cache_read),sum(cache_write)
     FROM affinity_router.usage_events GROUP BY provider,model,account_id,service_tier EXCEPT TABLE affinity_router.ledger_groups)
    AND NOT EXISTS(SELECT kind,pricing_basis,count(*),sum(usd) FROM affinity_router.cost_estimates GROUP BY kind,pricing_basis EXCEPT TABLE affinity_router.ledger_costs)
    AND NOT EXISTS(SELECT 'client',client_id,count(*),count(reported_total),sum(reported_total) FROM affinity_router.usage_events GROUP BY client_id
     UNION ALL SELECT 'session',session_id,count(*),count(reported_total),sum(reported_total) FROM affinity_router.usage_events WHERE session_id IS NOT NULL GROUP BY session_id
     EXCEPT TABLE affinity_router.ledger_parties)
    FROM affinity_router.ledger_cache`).Scan(&balanced)
		if err != nil || !balanced {
			t.Fatalf("usage, cache or price totals out of sync: %v", err)
		}
	}
	for i := range 8 {
		e := eventFixture()
		trace := e.EventID
		ref := "v1:" + trace
		e.ResponseRef = &ref
		e.TraceRef = &trace
		e.SessionID = &trace
		e.Quality = "unclassified"
		n := int64(5)
		e.CacheWrite = &n
		obs := CacheObservation{ResponseRef: ref, CacheWrite: 5, CacheWrite5m: 2, CacheWrite1h: 3}
		if i == 1 {
			obs.CacheWrite = 6
			obs.CacheWrite1h = 4
		}
		j := JournalEvent{ID: trace, ReplicaID: e.ReplicaID, Model: e.Model, StartedAt: e.StartedAt}
		if err := AppendJournal(ctx, p, j); err != nil {
			t.Fatal(err)
		}
		j.CompletedAt = e.FinishedAt
		j.Outcome = "succeeded"
		j.TraceRef = &trace
		writes := []func() error{
			func() error { return AppendJournal(ctx, p, j) },
			func() error { _, err := AppendUsage(ctx, p, e); return err },
			func() error { return AppendCacheObservation(ctx, p, obs) },
		}
		if i < 3 {
			for k := range 3 {
				if err := writes[(i+k)%3](); err != nil {
					t.Fatal(err)
				}
				check()
			}
		}
		var g sync.WaitGroup
		for _, write := range writes {
			g.Go(func() {
				if err := write(); err != nil {
					t.Error(err)
				}
			})
		}
		g.Wait()
		e.EventID = eventFixture().EventID
		if _, err := AppendUsage(ctx, p, e); err != nil {
			t.Fatal(err)
		}
		j.ID = fmt.Sprintf("extra-%s", trace)
		if err := AppendJournal(ctx, p, j); err != nil {
			t.Fatal(err)
		}
		check()
	}
}
