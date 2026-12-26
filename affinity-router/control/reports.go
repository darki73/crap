package control

import (
	"context"
	"encoding/json"
	"regexp"
	"strings"
)

// Build one statement per view so every section reads the same snapshot.
// These fragments are constants. The only browser input is a bound UUID.
const statusFields = `
 'strictRouting',$1::boolean,
 'policy',(SELECT json_build_object('version',version,'mode',mode,
    'minimumRemaining',minimum_remaining,'freshnessSeconds',freshness_seconds,
    'affinitySeconds',affinity_seconds) FROM affinity_router.routing_policy WHERE singleton),
 'plugins',(SELECT COALESCE(json_agg(t),'[]') FROM (SELECT * FROM affinity_router.plugin_heartbeat ORDER BY replica_id) t)`

const totalsFields = `
 'summary',(SELECT json_build_object('events',coalesce(sum(attempts),0),
    'reportedTokens',sum(tokens)::text,'knownTotals',coalesce(sum(known_totals),0),
    'complete',coalesce(sum(complete),0),'failed',coalesce(sum(failed),0),
    'inputUncached',sum(input_uncached)::text,'output',sum(output)::text,
    'reasoning',sum(reasoning)::text,'cacheRead',sum(cache_read)::text,
    'cacheWrite',sum(cache_write)::text) FROM affinity_router.ledger_groups),
 'journal',(SELECT json_build_object('admitted',admitted,'unresolved',admitted-completed,
    'completed',completed) FROM affinity_router.ledger_health)`

const routingFields = `
 'quotas',(SELECT COALESCE(json_agg(t),'[]') FROM (SELECT * FROM affinity_router.quota_snapshots ORDER BY provider,account_id) t),
 'decisions',(SELECT COALESCE(json_agg(t),'[]') FROM (SELECT * FROM affinity_router.routing_decisions ORDER BY id DESC LIMIT 50) t)`

const ledgerFields = `
 'coverage',(SELECT json_build_object('matchedTraces',matched,'unlinkedJournal',unlinked_journal,
    'unlinkedUsage',unlinked_usage,'completedWithoutUsage',
    (SELECT count(*) FROM affinity_router.ledger_missing WHERE completed_at<now()-interval '30 seconds'))
    FROM affinity_router.ledger_health),
 'clients',(SELECT coalesce(json_agg(t),'[]') FROM (SELECT id,attempts,tokens::text,known_totals
    FROM affinity_router.ledger_parties WHERE kind='client' ORDER BY attempts DESC,id LIMIT 100) t),
 'sessions',(SELECT coalesce(json_agg(t),'[]') FROM (SELECT id,attempts,tokens::text,known_totals
    FROM affinity_router.ledger_parties WHERE kind='session' ORDER BY attempts DESC,id LIMIT 100) t),
 'costs',(SELECT coalesce(json_agg(t),'[]') FROM (SELECT kind,pricing_basis,attempts,usd::text
    FROM affinity_router.ledger_costs ORDER BY kind,pricing_basis) t),
 'prices',(SELECT COALESCE(json_agg(t),'[]') FROM (SELECT id,provider,model,service_tier,effective_from,input_rate::text,cache_read_rate::text,cache_write_rate::text,cache_write_5m_rate::text,cache_write_1h_rate::text,output_rate::text,reasoning_rate::text,note FROM affinity_router.price_versions ORDER BY id DESC LIMIT 100) t),
 'cache',(SELECT json_build_object('fiveMinute',five_minute::text,'oneHour',one_hour::text,
    'unknownTokens',nullif(unknown_tokens,0)::text,'unknownRequests',unknown_requests)
    FROM affinity_router.ledger_cache),
 'groups',(SELECT coalesce(json_agg(t),'[]') FROM (SELECT provider,model,account_id,service_tier,
    attempts,tokens::text,known_totals FROM affinity_router.ledger_groups
    ORDER BY attempts DESC,provider,model,account_id,service_tier LIMIT 100) t)`

// Fetch one extra key to distinguish a full last page from one with a successor.
// UUID breaks timestamp ties; PostgreSQL retains the original timestamp precision.
const latest = `WITH page AS MATERIALIZED (
 SELECT event_id,provider,model,account_id,started_at,outcome,quality,reported_total,
        cache_read,cache_write,response_ref FROM affinity_router.usage_events `
const beforeCursor = ` WHERE (started_at,event_id) < (
 SELECT started_at,event_id FROM affinity_router.usage_events WHERE event_id=$1::uuid) `
const pageOrder = ` ORDER BY started_at DESC,event_id DESC LIMIT `
const recentFields = `
 'recent',(SELECT coalesce(json_agg(t),'[]') FROM (
 SELECT e.event_id,e.provider,e.model,e.account_id,e.started_at,e.outcome,e.quality,
        e.reported_total::text,e.cache_read::text,e.cache_write::text,
        o.cache_write_5m::text,o.cache_write_1h::text
 FROM page e LEFT JOIN LATERAL (
   SELECT cache_write_5m,cache_write_1h FROM affinity_router.cache_observations
   WHERE e.provider='claude' AND response_ref=e.response_ref AND cache_write=e.cache_write LIMIT 1
 ) o ON true ORDER BY e.started_at DESC,e.event_id DESC LIMIT `
const pageFields = recentFields + `10) t),
 'nextCursor',CASE WHEN (SELECT count(*) FROM page)>10 THEN
 (SELECT event_id FROM page ORDER BY started_at DESC,event_id DESC OFFSET 9 LIMIT 1) END`

func reportSQL(prefix string, fields ...string) string {
	return prefix + " SELECT json_build_object(" + strings.Join(fields, ",") + ")"
}

var (
	cursorPattern = regexp.MustCompile("^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$")
	reports       = map[string]string{
		"/status":   reportSQL("", statusFields),
		"/routing":  reportSQL("", statusFields, totalsFields, routingFields),
		"/ledger":   reportSQL(latest+pageOrder+"11)", statusFields, totalsFields, ledgerFields, pageFields),
		"/requests": reportSQL(latest+beforeCursor+pageOrder+"11)", pageFields),
		// Compatibility for existing panels, health checks and backup tooling.
		"/state": reportSQL(latest+pageOrder+"50)", statusFields, totalsFields, routingFields, ledgerFields, recentFields+"50) t)"),
	}
)

func (s *Server) report(ctx context.Context, path, cursor string) (json.RawMessage, error) {
	var arg any = s.Strict
	if path == "/requests" {
		arg = cursor
	}
	var raw []byte
	err := s.Pool.QueryRow(ctx, reports[path], arg).Scan(&raw)
	return raw, err
}
