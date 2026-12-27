package main

import (
	"os"
	"path/filepath"
	"reflect"
	"testing"
)

func mkdir(t *testing.T, p string) {
	t.Helper()
	if err := os.MkdirAll(p, 0o755); err != nil {
		t.Fatal(err)
	}
}

func TestListFolders(t *testing.T) {
	a, dl, dest := setup(t)
	mkdir(t, filepath.Join(dest, "物理学", "第1回"))
	mkdir(t, filepath.Join(dest, "線形代数"))
	mkdir(t, filepath.Join(dest, ".hidden"))
	write(t, filepath.Join(dest, "メモ.txt"), "x")
	os.Symlink(dl, filepath.Join(dest, "リンク"))
	src := filepath.Join(dl, "a.pdf")
	write(t, src, "x")
	r, err := a.listFolders(dest, src)
	if err != nil {
		t.Fatal(err)
	}
	if got := r["folders"]; !reflect.DeepEqual(got, []string{"物理学", "線形代数"}) {
		t.Fatalf("folders = %v", got)
	}
	// ダウンロードフォルダの外に保存されたファイルは、選んでもらう前に断る
	out := filepath.Join(filepath.Dir(dl), "out.pdf")
	write(t, out, "x")
	if _, err := a.listFolders(dest, out); code(err) != "SRC_NOT_ALLOWED" {
		t.Fatalf("外のファイル: %v", err)
	}
	if _, err := a.listFolders(dl, ""); code(err) != "DEST_NOT_ALLOWED" {
		t.Fatalf("未登録: %v", err)
	}
	os.RemoveAll(dest)
	if _, err := a.listFolders(dest, src); code(err) != "DEST_NOT_FOUND" {
		t.Fatalf("未接続: %v", err)
	}
}

func TestMoveToSubfolder(t *testing.T) {
	a, dl, dest := setup(t)
	mkdir(t, filepath.Join(dest, "物理学"))
	write(t, filepath.Join(dest, "物理学", "a.pdf"), "old")
	src := filepath.Join(dl, "a.pdf")
	write(t, src, "new")
	got, err := a.moveTo(src, dest, "物理学")
	if err != nil || got != filepath.Join(dest, "物理学", "a (1).pdf") {
		t.Fatalf("got %s, %v", got, err)
	}
}

func TestMoveToSubfolderRejects(t *testing.T) {
	a, dl, dest := setup(t)
	mkdir(t, filepath.Join(dest, "物理学", "第1回"))
	outside := filepath.Join(filepath.Dir(dl), "Other")
	mkdir(t, outside)
	os.Symlink(outside, filepath.Join(dest, "リンク"))
	src := filepath.Join(dl, "a.pdf")
	write(t, src, "x")
	for sub, want := range map[string]string{
		"..": "SUB_NOT_ALLOWED", ".": "SUB_NOT_ALLOWED", "../../Other": "SUB_NOT_ALLOWED",
		"物理学/第1回": "SUB_NOT_ALLOWED", "/": "SUB_NOT_ALLOWED", "リンク": "SUB_NOT_ALLOWED", "ない": "SUB_NOT_FOUND",
	} {
		if _, err := a.moveTo(src, dest, sub); code(err) != want {
			t.Errorf("%q: %v（%s のはず）", sub, err, want)
		}
	}
	if _, err := os.Stat(src); err != nil {
		t.Fatal("拒否したのにファイルが消えた")
	}
}

func TestCreateFolder(t *testing.T) {
	a, dl, dest := setup(t)
	for range 2 { // 2 回目は、あるフォルダをそのまま使う
		if n, err := a.createFolder(dest, " 微分積分 "); err != nil || n != "微分積分" {
			t.Fatalf("%q, %v", n, err)
		}
	}
	write(t, filepath.Join(dest, "ファイル"), "x")
	for _, bad := range []string{"", "..", ".x", "a/b", `a\b`, "a:b", "a?", "a.", "ファイル"} {
		if _, err := a.createFolder(dest, bad); code(err) != "SUB_NOT_ALLOWED" {
			t.Errorf("%q: %v", bad, err)
		}
	}
	if _, err := a.createFolder(dl, "x"); code(err) != "DEST_NOT_ALLOWED" {
		t.Fatalf("未登録: %v", err)
	}
}

func TestRelocate(t *testing.T) {
	a, dl, dest := setup(t)
	mkdir(t, filepath.Join(dest, "物理学", "第1回"))
	mkdir(t, filepath.Join(dest, "線形代数"))
	p := filepath.Join(dest, "物理学", "a.pdf")
	write(t, p, "x")
	got, err := a.relocate(p, dest, "線形代数")
	if err != nil || got != filepath.Join(dest, "線形代数", "a.pdf") {
		t.Fatalf("got %s, %v", got, err)
	}
	if got, err = a.relocate(got, dest, ""); err != nil || got != filepath.Join(dest, "a.pdf") {
		t.Fatalf("直下へ: %s, %v", got, err)
	}
	// 保存先の外・2 階層下のファイルは動かさない
	for _, bad := range []string{filepath.Join(dl, "b.pdf"), filepath.Join(dest, "物理学", "第1回", "c.pdf")} {
		write(t, bad, "x")
		if _, err := a.relocate(bad, dest, "線形代数"); code(err) != "SRC_NOT_ALLOWED" {
			t.Errorf("%s: %v", bad, err)
		}
	}
}
