CREATE INDEX decisions_live_session ON affinity_router.routing_decisions(session_id,decided_at DESC,id DESC) WHERE mode='live' AND account_id<>'';
CREATE INDEX strict_session_family ON affinity_router.strict_sessions(family_id);
