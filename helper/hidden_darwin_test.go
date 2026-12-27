package main

import (
	"path/filepath"
	"reflect"
	"syscall"
	"testing"
)

func TestListFoldersSkipsHidden(t *testing.T) {
	a, _, dest := setup(t)
	mkdir(t, filepath.Join(dest, "物理学"))
	mkdir(t, filepath.Join(dest, "隠し"))
	if err := syscall.Chflags(filepath.Join(dest, "隠し"), ufHidden); err != nil {
		t.Fatal(err)
	}
	r, err := a.listFolders(dest, "")
	if err != nil {
		t.Fatal(err)
	}
	if got := r["folders"]; !reflect.DeepEqual(got, []string{"物理学"}) {
		t.Fatalf("隠しフォルダが候補に入っている: %v", got)
	}
}
