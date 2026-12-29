package dataplane

// Status is the JSON payload served at GET /impila/status.
type Status struct {
	SchemaVersion int           `json:"schema_version"`
	Version       string        `json:"version"`
	NodeID        string        `json:"node_id"`
	Ready         bool          `json:"ready"`
	Peers         []PeerStatus  `json:"peers"`
	Routes        []RouteStatus `json:"routes"`
	ActiveStreams int           `json:"active_streams"`
}

// PeerStatus is the status of one configured peer.
type PeerStatus struct {
	NodeID        string  `json:"node_id"`
	Mode          *string `json:"mode"`
	State         string  `json:"state"`
	ActiveStreams int     `json:"active_streams"`
	LastError     *string `json:"last_error"`
}

// RouteStatus is the status of one configured local route.
type RouteStatus struct {
	ID            string `json:"id"`
	ActiveStreams int    `json:"active_streams"`
}

// emptyStatus returns the status of an unconfigured manager.
func emptyStatus() *Status {
	return &Status{
		SchemaVersion: SchemaVersion,
		Version:       Version,
		Peers:         []PeerStatus{},
		Routes:        []RouteStatus{},
	}
}

// Status returns a snapshot of the data plane state.
func (m *Manager) Status() *Status {
	rt := m.currentRT()
	m.mu.RLock()
	ready := m.ready && !m.closed
	if rt == nil {
		m.mu.RUnlock()
		return emptyStatus()
	}
	peers := make([]*peer, 0, len(m.peerOrder))
	for _, id := range m.peerOrder {
		if p := m.peers[id]; p != nil {
			peers = append(peers, p)
		}
	}
	m.mu.RUnlock()

	st := &Status{
		SchemaVersion: SchemaVersion,
		Version:       Version,
		NodeID:        rt.nodeID,
		Ready:         ready,
		Peers:         make([]PeerStatus, 0, len(peers)),
		Routes:        make([]RouteStatus, 0, len(rt.routeOrder)),
	}
	for _, p := range peers {
		ps := p.status()
		st.Peers = append(st.Peers, ps)
		st.ActiveStreams += ps.ActiveStreams
	}
	m.streamMu.Lock()
	for _, id := range rt.routeOrder {
		st.Routes = append(st.Routes, RouteStatus{ID: id, ActiveStreams: m.routeStreams[id]})
	}
	m.streamMu.Unlock()
	return st
}
