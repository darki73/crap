package gateway

import (
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"sync/atomic"
	"testing"
)

func TestSharedChecks(t *testing.T) {
	var catalogs, probes atomic.Int32
	block := make(chan struct{})
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/v8/management/plugins" {
			probes.Add(1)
			http.Error(w, "disabled", 503)
			return
		}
		catalogs.Add(1)
		<-block
		_, _ = io.WriteString(w, `{"models":[{"id":"test"}]}`)
	}))
	defer server.Close()
	u, _ := url.Parse(server.URL)
	s := &StrictGate{Gateway: &Gateway{Proxy: u, Client: server.Client()}, grants: map[string]*Grant{}}
	a := credential{Name: "fixture", Provider: "claude", Kind: "oauth"}
	ctx := t.Context()
	first := s.lookup(ctx, a)
	second := s.lookup(ctx, a)
	close(block)
	if (<-first).Err != nil || (<-second).Err != nil || catalogs.Load() != 1 {
		t.Fatal("overlapping catalogs were not shared")
	}
	ok, err := s.supports(ctx, []credential{a, {Disabled: true, Provider: "claude", Kind: "oauth"}}, "test")
	if err != nil || !ok[0] || ok[1] || catalogs.Load() != 2 {
		t.Fatal("stale or ineligible catalog", err)
	}
	s.checkActive(ctx)
	for _, id := range []string{"a", "b"} {
		_, cancel := context.WithCancel(ctx)
		s.grants[id] = &Grant{cancel: cancel}
		s.watched++
	}
	s.stopWatch = func() {}
	s.checkActive(ctx)
	if probes.Load() != 1 || len(s.grants) != 0 || s.watched != 0 {
		t.Fatal("plugin loss must revoke all active grants with one probe")
	}
}
