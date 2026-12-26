package gateway

import (
	"encoding/binary"
	"encoding/json"
	"errors"
	"io"
	"net/http"
)

// GrantMediaType is negotiated only on the private claim route. Older peers
// keep using JSON. Send the original bytes separately from the small JSON
// metadata so neither side needs a second, base64-encoded conversation.
const GrantMediaType = "application/vnd.crap.grant.v1"
const maxMeta = 8 << 20
const maxBody = 32 << 20

func writeGrant(w http.ResponseWriter, accept string, g Grant) error {
	if accept != GrantMediaType {
		return json.NewEncoder(w).Encode(g)
	}
	body := g.Body
	g.Body = nil
	meta, err := json.Marshal(g)
	if err != nil || len(meta) > maxMeta || len(body) > maxBody {
		http.Error(w, "Invalid grant", http.StatusInternalServerError)
		return errors.New("invalid grant")
	}
	var size [8]byte
	binary.BigEndian.PutUint32(size[:4], uint32(len(meta)))
	binary.BigEndian.PutUint32(size[4:], uint32(len(body)))
	w.Header().Set("Content-Type", GrantMediaType)
	if _, err = w.Write(size[:]); err != nil {
		return err
	}
	if _, err = w.Write(meta); err != nil {
		return err
	}
	_, err = w.Write(body)
	return err
}

func ReadGrant(src io.Reader, g *Grant) error {
	var size [8]byte
	if _, err := io.ReadFull(src, size[:]); err != nil {
		return err
	}
	m, n := binary.BigEndian.Uint32(size[:4]), binary.BigEndian.Uint32(size[4:])
	if m > maxMeta || n > maxBody {
		return errors.New("oversized grant")
	}
	meta := make([]byte, m)
	if _, err := io.ReadFull(src, meta); err != nil {
		return err
	}
	var result Grant
	if json.Unmarshal(meta, &result) != nil || result.Body != nil || result.Count != (n == 0) {
		return errors.New("invalid grant metadata")
	}
	result.Body = make([]byte, n)
	if _, err := io.ReadFull(src, result.Body); err != nil {
		return err
	}
	if _, err := io.ReadFull(src, size[:1]); err != io.EOF {
		return errors.New("unexpected trailing grant data")
	}
	*g = result
	return nil
}
