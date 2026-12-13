package providers

import (
	"context"
	"fmt"
)

// StreamStep executes one provider streaming inference step. The returned
// transcript is normalized independent of the wire protocol; onDelta receives
// incremental text/reasoning fragments as they arrive and is optional.
func (m *Manager) StreamStep(ctx context.Context, req StepRequest, onDelta func(StreamDelta)) (*StepResult, error) {
	if req.ProviderID == "" {
		return nil, fmt.Errorf("bad_params: providerId is required")
	}
	provider, ok := m.Provider(req.ProviderID)
	if !ok {
		return nil, fmt.Errorf("bad_params: unknown provider %q", req.ProviderID)
	}
	if !provider.Enabled {
		return nil, fmt.Errorf("bad_params: provider %q is disabled", req.ProviderID)
	}
	if req.Model == "" {
		req.Model = provider.DefaultModel
	}
	if req.Model == "" && len(provider.Models) > 0 {
		req.Model = provider.Models[0].ID
	}
	if req.Model == "" {
		return nil, fmt.Errorf("bad_params: provider %q has no model configured", req.ProviderID)
	}
	switch provider.Protocol {
	case ProtocolAnthropic:
		return m.streamAnthropic(ctx, provider, req, onDelta)
	case ProtocolOpenAI, "":
		return m.streamOpenAI(ctx, provider, req, onDelta)
	default:
		return nil, fmt.Errorf("bad_params: unsupported provider protocol %q", provider.Protocol)
	}
}
