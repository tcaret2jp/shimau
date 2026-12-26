//go:build darwin || linux

package main

import (
	"os"
	"path/filepath"
	"testing"

	"golang.org/x/sys/unix"
)

func TestCopyToTempKeepsXattrs(t *testing.T) {
	_, dl, dest := setup(t)
	src := filepath.Join(dl, "app.dmg")
	write(t, src, "d")
	if err := unix.Setxattr(src, "user.shimau-test", []byte("q;123"), 0); err != nil {
		t.Skipf("このファイルシステムは拡張属性に非対応: %v", err)
	}
	fi, _ := os.Stat(src)
	tmp, in, err := copyToTemp(src, dest, fi)
	if err != nil {
		t.Fatal(err)
	}
	in.Close()
	defer os.Remove(tmp)
	buf := make([]byte, 64)
	n, err := unix.Getxattr(tmp, "user.shimau-test", buf)
	if err != nil {
		t.Fatalf("拡張属性が写っていない: %v", err)
	}
	if string(buf[:n]) != "q;123" {
		t.Fatalf("拡張属性の値が違う: %q", buf[:n])
	}
}

func TestCopyToTempKeepsXattrsReadOnly(t *testing.T) {
	_, dl, dest := setup(t)
	src := filepath.Join(dl, "ro.dmg")
	write(t, src, "d")
	if err := unix.Setxattr(src, "user.shimau-test", []byte("x"), 0); err != nil {
		t.Skipf("このファイルシステムは拡張属性に非対応: %v", err)
	}
	os.Chmod(src, 0o444)
	fi, _ := os.Stat(src)
	tmp, in, err := copyToTemp(src, dest, fi)
	if err != nil {
		t.Fatal(err)
	}
	in.Close()
	defer os.Remove(tmp)
	buf := make([]byte, 8)
	if _, err := unix.Getxattr(tmp, "user.shimau-test", buf); err != nil {
		t.Fatalf("読み取り専用のファイルで拡張属性が写っていない: %v", err)
	}
}
