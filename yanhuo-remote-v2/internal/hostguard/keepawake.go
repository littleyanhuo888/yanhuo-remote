package hostguard

import (
	"log"
	"sync"
	"time"
)

const DefaultAwaitingApprovalMaxDuration = 2 * time.Hour

type keepAwakePolicy struct {
	maxAwaiting   time.Duration
	awaitingSince time.Time
}

func newKeepAwakePolicy(maxAwaiting time.Duration) *keepAwakePolicy {
	if maxAwaiting <= 0 {
		maxAwaiting = DefaultAwaitingApprovalMaxDuration
	}
	return &keepAwakePolicy{maxAwaiting: maxAwaiting}
}

func (p *keepAwakePolicy) shouldHold(running, awaiting int, now time.Time) bool {
	if running > 0 {
		p.awaitingSince = time.Time{}
		return true
	}
	if awaiting > 0 {
		if p.awaitingSince.IsZero() {
			p.awaitingSince = now
		}
		return now.Sub(p.awaitingSince) < p.maxAwaiting
	}
	p.awaitingSince = time.Time{}
	return false
}

// KeepAwake tracks aggregate session counts and holds an OS sleep inhibitor
// while any session is running or awaiting approval (capped at 2 hours for
// approval-only waits).
type KeepAwake struct {
	mu       sync.Mutex
	policy   *keepAwakePolicy
	active   bool
	disabled bool
	backend  keepAwakeBackend
	now      func() time.Time
}

type keepAwakeBackend interface {
	Set(hold bool) bool
	Close()
}

func NewKeepAwake(disabled bool) *KeepAwake {
	var backend keepAwakeBackend
	if !disabled {
		backend = newPlatformKeepAwakeBackend()
	}
	return &KeepAwake{
		policy:   newKeepAwakePolicy(DefaultAwaitingApprovalMaxDuration),
		disabled: disabled,
		backend:  backend,
		now:      time.Now,
	}
}

func (k *KeepAwake) Update(running, awaiting int) bool {
	k.mu.Lock()
	defer k.mu.Unlock()
	want := !k.disabled && k.policy.shouldHold(running, awaiting, k.now())
	if want == k.active {
		return k.active
	}
	if k.backend != nil {
		if !k.backend.Set(want) {
			log.Printf("[hostguard] keep-awake set(%v) failed", want)
			return k.active
		}
	}
	k.active = want
	log.Printf("[hostguard] keep-awake=%v (running=%d awaiting=%d)", want, running, awaiting)
	return k.active
}

func (k *KeepAwake) Active() bool {
	k.mu.Lock()
	defer k.mu.Unlock()
	return k.active
}

func (k *KeepAwake) Close() {
	k.mu.Lock()
	backend := k.backend
	k.backend = nil
	k.active = false
	k.mu.Unlock()
	if backend != nil {
		backend.Close()
	}
}
