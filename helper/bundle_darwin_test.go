//go:build darwin

package main

import (
	"errors"
	"os"
	"path/filepath"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestStampOnceRunsOnceConcurrently(t *testing.T) {
	stamp := filepath.Join(t.TempDir(), ".access-requested")
	var runs int32
	var wg sync.WaitGroup
	for i := 0; i < 20; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			stampOnce(stamp, time.Minute, func() error { atomic.AddInt32(&runs, 1); return nil })
		}()
	}
	wg.Wait()
	if runs != 1 {
		t.Fatalf("同時に呼んでも 1 回だけのはず: %d", runs)
	}
	if ok, _ := stampOnce(stamp, time.Minute, func() error { return nil }); ok {
		t.Fatal("間隔の中では実行しないはず")
	}
}

func TestStampOnceRestoresOnFailure(t *testing.T) {
	stamp := filepath.Join(t.TempDir(), ".access-requested")
	if ok, err := stampOnce(stamp, time.Minute, func() error { return errors.New("open に失敗") }); ok || err == nil {
		t.Fatal("失敗は false とエラーのはず")
	}
	if b, _ := os.ReadFile(stamp); len(b) != 0 {
		t.Fatalf("失敗したら記録を戻すはず: %q", b)
	}
	if ok, _ := stampOnce(stamp, time.Minute, func() error { return nil }); !ok {
		t.Fatal("失敗のあとは、すぐにやり直せるはず")
	}
}
