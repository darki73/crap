package gateway

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestGrantTransfer(t *testing.T) {
	g := Grant{Model: "fixture", Body: bytes.Repeat([]byte("body"), 1<<16)}
	for _, accept := range []string{"", GrantMediaType} {
		w := httptest.NewRecorder()
		if err := writeGrant(w, accept, g); err != nil {
			t.Fatal(err)
		}
		var got Grant
		data := w.Body.Bytes()
		if accept == "" {
			if err := json.Unmarshal(data, &got); err != nil {
				t.Fatal(err)
			}
		} else {
			if err := ReadGrant(bytes.NewReader(data), &got); err != nil {
				t.Fatal(err)
			}
			if len(data) > len(g.Body)+1024 {
				t.Fatal("unexpected grant expansion")
			}
			for _, bad := range [][]byte{data[:7], data[:len(data)-1], bytes.Repeat([]byte{255}, 8), append(data, 1)} {
				if ReadGrant(bytes.NewReader(bad), &Grant{}) == nil {
					t.Fatal("invalid frame accepted")
				}
			}
		}
		if got.Model != g.Model || !bytes.Equal(got.Body, g.Body) {
			t.Fatal("grant changed")
		}
	}
}

type discardResponse struct {
	io.Writer
	headers http.Header
}

func (d discardResponse) Header() http.Header { return d.headers }
func (d discardResponse) WriteHeader(int)     {}
func BenchmarkGrantWrite(b *testing.B) {
	g := Grant{Model: "fixture", Body: bytes.Repeat([]byte("x"), 1<<20)}
	w := discardResponse{io.Discard, make(http.Header)}
	for _, accept := range []string{"json", GrantMediaType} {
		b.Run(accept, func(b *testing.B) {
			b.ReportAllocs()
			for b.Loop() {
				if err := writeGrant(w, accept, g); err != nil {
					b.Fatal(err)
				}
			}
		})
	}
}
