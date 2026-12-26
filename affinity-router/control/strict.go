package control

import (
	"context"

	"errors"
	"time"

	"cliproxy-affinity-router/policy"
	"github.com/jackc/pgx/v5"
)

type StrictPick struct {
	SessionID      string             `json:"sessionId"`
	ParentID       string             `json:"parentId"`
	Model          string             `json:"model"`
	Candidates     []policy.Candidate `json:"candidates"`
	LegacySessions []string           `json:"legacySessions,omitempty"`
}

const legacyLookup = `SELECT d.account_id FROM unnest($1::text[]) AS keys(id)
 CROSS JOIN LATERAL (SELECT account_id,decided_at,id FROM affinity_router.routing_decisions
 WHERE mode='live' AND session_id=keys.id AND account_id<>''
 ORDER BY decided_at DESC,id DESC LIMIT 1) d
 ORDER BY d.decided_at DESC,d.id DESC LIMIT 1`

func eligibleCandidates(ctx context.Context, tx pgx.Tx, p StrictPick) ([]policy.Candidate, error) {
	ids, revisions := make([]string, len(p.Candidates)), make([]string, len(p.Candidates))
	for i, c := range p.Candidates {
		ids[i], revisions[i] = c.ID, c.Revision
	}
	rows, err := tx.Query(ctx, `SELECT c.id,q.windows
 FROM unnest($1::text[],$2::text[]) WITH ORDINALITY c(id,revision,ord)
 LEFT JOIN affinity_router.quota_snapshots q ON q.account_id=c.id
 WHERE NOT EXISTS(SELECT FROM affinity_router.strict_account_blocks b
 WHERE b.account_id=c.id AND b.model IN ('',$3) AND b.revision=c.revision
 AND (b.until_at IS NULL OR b.until_at>now())) ORDER BY c.ord`, ids, revisions, p.Model)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var candidates []policy.Candidate
	for rows.Next() {
		c := policy.Candidate{Provider: "claude"}
		if err := rows.Scan(&c.ID, &c.Windows); err != nil {
			return nil, err
		}
		candidates = append(candidates, c)
	}
	return candidates, rows.Err()
}

func (s *Server) strictPick(ctx context.Context, p StrictPick) (policy.Decision, error) {
	if p.SessionID == "" || p.Model == "" || len(p.Candidates) > 1000 || len(p.LegacySessions) > 12 {
		return policy.Decision{}, errors.New("invalid strict selection")
	}
	// A retained family does not need to serialize with other retained families.
	// Drop the shared lock before rechecking under the exclusive lock on a move.
	for _, shared := range []bool{true, false} {
		d, retry, err := s.pickTransaction(ctx, p, shared)
		if !retry {
			return d, err
		}
	}
	return policy.Decision{}, errors.New("unresolved selection")
}

func (s *Server) pickTransaction(ctx context.Context, p StrictPick, shared bool) (policy.Decision, bool, error) {
	tx, err := s.Pool.Begin(ctx)
	if err != nil {
		return policy.Decision{}, false, err
	}
	defer func() { _ = tx.Rollback(context.WithoutCancel(ctx)) }()
	lock := "SELECT pg_advisory_xact_lock(702361880196)"
	if shared {
		lock = "SELECT pg_advisory_xact_lock_shared(702361880196)"
	}
	if _, err = tx.Exec(ctx, lock); err != nil {
		return policy.Decision{}, false, err
	}
	var family, bound, filling string
	if shared {
		err = tx.QueryRow(ctx, `SELECT f.id,f.account_id,p.account_id FROM affinity_router.strict_sessions s
 JOIN affinity_router.strict_families f ON s.family_id=f.id CROSS JOIN affinity_router.strict_pool p
 WHERE s.session_id=$1 AND f.account_id<>'' AND p.singleton AND p.account_id<>''
 AND ($2='' OR $2=$1 OR EXISTS(SELECT FROM affinity_router.strict_sessions parent
 WHERE parent.session_id=$2 AND parent.family_id=f.id))`, p.SessionID, p.ParentID).Scan(&family, &bound, &filling)
		if errors.Is(err, pgx.ErrNoRows) {
			return policy.Decision{}, true, nil
		}
		if err != nil {
			return policy.Decision{}, false, err
		}
	} else {
		family = p.SessionID
		var existing string
		err = tx.QueryRow(ctx, "SELECT family_id FROM affinity_router.strict_sessions WHERE session_id=$1", p.SessionID).Scan(&existing)
		if err == nil {
			family = existing
		} else if !errors.Is(err, pgx.ErrNoRows) {
			return policy.Decision{}, false, err
		}
		if p.ParentID != "" && p.ParentID != p.SessionID {
			parent := p.ParentID
			err = tx.QueryRow(ctx, "SELECT family_id FROM affinity_router.strict_sessions WHERE session_id=$1", p.ParentID).Scan(&parent)
			if err != nil && !errors.Is(err, pgx.ErrNoRows) {
				return policy.Decision{}, false, err
			}
			if parent == "" {
				parent = p.ParentID
			}
			if _, err = tx.Exec(ctx, `INSERT INTO affinity_router.strict_families(id) VALUES($1) ON CONFLICT DO NOTHING`, parent); err != nil {
				return policy.Decision{}, false, err
			}
			if _, err = tx.Exec(ctx, `INSERT INTO affinity_router.strict_sessions(session_id,family_id) VALUES($1,$2) ON CONFLICT DO NOTHING`, p.ParentID, parent); err != nil {
				return policy.Decision{}, false, err
			}
			if existing != "" && existing != parent {
				if _, err = tx.Exec(ctx, `UPDATE affinity_router.strict_sessions SET family_id=$1 WHERE family_id=$2`, parent, existing); err != nil {
					return policy.Decision{}, false, err
				}
			}
			family = parent
		}
		if _, err = tx.Exec(ctx, `INSERT INTO affinity_router.strict_families(id) VALUES($1) ON CONFLICT DO NOTHING`, family); err != nil {
			return policy.Decision{}, false, err
		}
		if _, err = tx.Exec(ctx, `INSERT INTO affinity_router.strict_sessions(session_id,family_id) VALUES($1,$2) ON CONFLICT(session_id) DO UPDATE SET family_id=$2 WHERE strict_sessions.family_id<>$2`, p.SessionID, family); err != nil {
			return policy.Decision{}, false, err
		}

		if err = tx.QueryRow(ctx, `SELECT account_id FROM affinity_router.strict_families WHERE id=$1`, family).Scan(&bound); err != nil {
			return policy.Decision{}, false, err
		}
		if bound == "" && len(p.LegacySessions) > 0 {
			// Keep historical bindings intact for rollback. Import only an exact live
			// session match; the latest actual assignment wins across model variants.
			err = tx.QueryRow(ctx, legacyLookup, p.LegacySessions).Scan(&bound)
			if err != nil && !errors.Is(err, pgx.ErrNoRows) {
				return policy.Decision{}, false, err
			}
		}
		if err = tx.QueryRow(ctx, `SELECT account_id FROM affinity_router.strict_pool WHERE singleton`).Scan(&filling); err != nil {
			return policy.Decision{}, false, err
		}
	}
	candidates, err := eligibleCandidates(ctx, tx, p)
	if err != nil {
		return policy.Decision{}, false, err
	}
	var version int64
	var minimumRemaining float64
	if err = tx.QueryRow(ctx, `SELECT version,minimum_remaining FROM affinity_router.routing_policy WHERE singleton FOR SHARE`).Scan(&version, &minimumRemaining); err != nil {
		return policy.Decision{}, false, err
	}
	d := policy.ChooseStrict(time.Now(), minimumRemaining, p.Model, bound, filling, candidates)
	if shared && d.AccountID != bound {
		return policy.Decision{}, true, nil
	}
	if !shared && d.AccountID != "" {
		if _, err = tx.Exec(ctx, `UPDATE affinity_router.strict_families SET account_id=$2,updated_at=now() WHERE id=$1 AND account_id<>$2`, family, d.AccountID); err != nil {
			return d, false, err
		}
		if (d.AccountID != bound || filling == "") && filling != d.AccountID {
			if _, err = tx.Exec(ctx, `UPDATE affinity_router.strict_pool SET account_id=$1 WHERE singleton`, d.AccountID); err != nil {
				return d, false, err
			}
		}
	}
	_, err = tx.Exec(ctx, `INSERT INTO affinity_router.routing_decisions(mode,policy_version,session_id,model,account_id,reason,candidate_count) VALUES('live',$6,$1,$2,$3,$4,$5)`, p.SessionID, p.Model, d.AccountID, d.Reason, len(candidates), version)
	if err != nil {
		return d, false, err
	}
	return d, false, tx.Commit(ctx)
}
