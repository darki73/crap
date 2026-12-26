package control

import (
	"encoding/json"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5/pgxpool"
)

func testReports(t *testing.T, pool *pgxpool.Pool) {
	ctx := t.Context()
	tx, err := pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer func() {
		if err := tx.Rollback(ctx); err != nil {
			t.Error(err)
		}
	}()
	// Identical timestamps force pagination to use the UUID tie-breaker.
	_, err = tx.Exec(ctx, `
 SET LOCAL work_mem='4MB';
 INSERT INTO affinity_router.usage_events(event_id,request_id,replica_id,account_id,client_id,provider,model,
    started_at,finished_at,outcome,quality,cache_write,response_ref,trace_ref)
 SELECT gen_random_uuid(),'request','replica','account','client','claude','report-fixture',
    '2099-01-01','2099-01-01','succeeded','unclassified',5,'v1:report-'||i,'report-'||i
 FROM generate_series(1,30000) i;
 INSERT INTO affinity_router.cache_observations SELECT 'v1:report-'||i,5,3,2 FROM generate_series(1,30000) i;
 ANALYZE affinity_router.usage_events;
 ANALYZE affinity_router.cache_observations;`)
	if err != nil {
		t.Fatal(err)
	}
	read := func(path string, arg any) map[string]json.RawMessage {
		t.Helper()
		var report map[string]json.RawMessage
		if err := tx.QueryRow(ctx, reports[path], arg).Scan(&report); err != nil {
			t.Fatal(err)
		}
		return report
	}
	if r := read("/status", true); r["summary"] != nil || r["recent"] != nil || r["policy"] == nil {
		t.Fatal("wrong status sections")
	}
	if r := read("/routing", true); r["decisions"] == nil || r["recent"] != nil || r["coverage"] != nil {
		t.Fatal("wrong routing sections")
	}
	ledger := read("/ledger", true)
	if ledger["decisions"] != nil || ledger["quotas"] != nil || ledger["coverage"] == nil {
		t.Fatal("wrong ledger sections")
	}
	var cursor string
	if err := json.Unmarshal(ledger["nextCursor"], &cursor); err != nil || !cursorPattern.MatchString(cursor) {
		t.Fatal("missing cursor")
	}
	older := read("/requests", cursor)
	type row struct {
		ID   string `json:"event_id"`
		Five string `json:"cache_write_5m"`
	}
	parse := func(data map[string]json.RawMessage, want int) []row {
		t.Helper()
		var rows []row
		if err := json.Unmarshal(data["recent"], &rows); err != nil || len(rows) != want {
			t.Fatalf("history: %d rows, %v", len(rows), err)
		}
		return rows
	}
	full := parse(read("/state", true), 50)
	for i, r := range append(parse(ledger, 10), parse(older, 10)...) {
		if r != full[i] || r.Five != "3" || i > 0 && full[i-1].ID <= r.ID {
			t.Fatalf("pagination or cache mismatch at %d", i)
		}
	}
	for _, path := range []string{"/ledger", "/state", "/requests", "/routing", "/status"} {
		var arg any = true
		if path == "/requests" {
			arg = cursor
		}
		rows, err := tx.Query(ctx, "EXPLAIN (ANALYZE, BUFFERS, TIMING OFF) "+reports[path], arg)
		if err != nil {
			t.Fatal(err)
		}
		for rows.Next() {
			var line string
			if err := rows.Scan(&line); err != nil {
				rows.Close()
				t.Fatal(err)
			}
			for _, bad := range []string{"Seq Scan on usage_events", "Seq Scan on cache_observations", "Scan on request_journal", "Scan on cost_estimates", "temp read=", "temp written="} {
				if strings.Contains(line, bad) {
					t.Errorf("%s reads raw history or spills: %s", path, line)
				}
			}
		}
		if err := rows.Err(); err != nil {
			t.Fatal(err)
		}
	}
}
