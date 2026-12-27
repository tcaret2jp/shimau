package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"strconv"
	"strings"
	"testing"
	"time"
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
	got, err := a.moveTo(src, dest, "物理学", nil)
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
		if _, err := a.moveTo(src, dest, sub, nil); code(err) != want {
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
	got, err := a.relocate(p, dest, "線形代数", nil)
	if err != nil || got != filepath.Join(dest, "線形代数", "a.pdf") {
		t.Fatalf("got %s, %v", got, err)
	}
	if got, err = a.relocate(got, dest, "", nil); err != nil || got != filepath.Join(dest, "a.pdf") {
		t.Fatalf("直下へ: %s, %v", got, err)
	}
	// 保存先の外・2 階層下のファイルは動かさない
	for _, bad := range []string{filepath.Join(dl, "b.pdf"), filepath.Join(dest, "物理学", "第1回", "c.pdf")} {
		write(t, bad, "x")
		if _, err := a.relocate(bad, dest, "線形代数", nil); code(err) != "SRC_NOT_ALLOWED" {
			t.Errorf("%s: %v", bad, err)
		}
	}
}

func TestRefusesReplacedFile(t *testing.T) {
	a, dl, dest := setup(t)
	mkdir(t, filepath.Join(dest, "物理学"))
	src := filepath.Join(dl, "a.pdf")
	write(t, src, "first")
	r, err := a.listFolders(dest, src)
	if err != nil {
		t.Fatal(err)
	}
	want := r["file"].(*fileInfo)
	write(t, src, "another file")
	if _, err := a.moveTo(src, dest, "物理学", want); code(err) != "SRC_CHANGED" {
		t.Fatalf("別のファイルを動かした: %v", err)
	}
	p, err := a.moveTo(src, dest, "物理学", statFile(src))
	if err != nil {
		t.Fatal(err)
	}
	// 同じ大きさでも、更新時刻が違えば別のファイル
	want = statFile(p)
	old := time.Now().Add(-time.Hour)
	os.Chtimes(p, old, old)
	if _, err := a.relocate(p, dest, "", want); code(err) != "SRC_CHANGED" {
		t.Fatalf("別のファイルを動かした: %v", err)
	}
	if _, err := a.relocate(p, dest, "", statFile(p)); err != nil {
		t.Fatal(err)
	}
}

func TestReservedName(t *testing.T) {
	for _, n := range []string{"CON", "nul", "Com1", "AUX.txt", "lpt9.a.b", "con "} {
		if !isReservedName(n) {
			t.Errorf("%q は予約名", n)
		}
	}
	for _, n := range []string{"CONTROL", "COM", "COM10", "コンピュータ", "auxiliary", "物理学"} {
		if isReservedName(n) {
			t.Errorf("%q は使える名前", n)
		}
	}
}

// 大きさも更新時刻も同じ別のファイルに入れ替わっても、動かさない
func TestRefusesLookalikeFile(t *testing.T) {
	a, dl, dest := setup(t)
	src := filepath.Join(dl, "a.pdf")
	write(t, src, "first")
	want := statFile(src)
	if want.ID == "" {
		t.Skip("実体の番号を使わないドライブ")
	}
	other := filepath.Join(dl, "other")
	write(t, other, "FIRST")
	at := time.UnixMilli(want.MTime)
	os.Chtimes(other, at, at)
	if err := os.Rename(other, src); err != nil {
		t.Fatal(err)
	}
	if _, err := a.moveTo(src, dest, "", want); code(err) != "SRC_CHANGED" {
		t.Fatalf("別のファイルを動かした: %v", err)
	}
}

func TestListFoldersFitsInMessage(t *testing.T) {
	a, _, dest := setup(t)
	for i := 0; i < 4000; i++ {
		mkdir(t, filepath.Join(dest, strings.Repeat("教", 75)+strconv.Itoa(i)))
	}
	r, err := a.listFolders(dest, "")
	if err != nil {
		t.Fatal(err)
	}
	b, _ := json.Marshal(r)
	if len(b) > 1<<20 || r["more"] != true || len(r["folders"].([]string)) < 2000 {
		t.Fatalf("%d バイト、more=%v、%d 件", len(b), r["more"], len(r["folders"].([]string)))
	}
}

func TestFindMoved(t *testing.T) {
	a, dl, dest := setup(t)
	mkdir(t, filepath.Join(dest, "物理学"))
	write(t, filepath.Join(dest, "物理学", "a.pdf"), "xxxxx") // 大きさも時刻も近い、前からあるファイル
	src := filepath.Join(dl, "a.pdf")
	write(t, src, "first")
	want := statFile(src)
	if p, _ := a.findMoved(filepath.Join(dl, "none.pdf"), dest, "物理学", want); p != "" {
		t.Fatalf("ないはずのファイル: %s", p)
	}
	moved, err := a.moveTo(src, dest, "物理学", want)
	if err != nil {
		t.Fatal(err)
	}
	for _, id := range []string{want.ID, "別のドライブ"} {
		p, err := a.findMoved(src, dest, "物理学", &fileInfo{Size: want.Size, MTime: want.MTime, ID: id})
		if err != nil || p != moved || filepath.Base(p) != "a (1).pdf" {
			t.Fatalf("%q %v（%s のはず）", p, err, moved)
		}
	}
}

func TestCreateFolderUsesExistingLongName(t *testing.T) {
	a, _, dest := setup(t)
	name := strings.Repeat("教", 80)
	if _, err := a.createFolder(dest, name); code(err) != "SUB_NOT_ALLOWED" {
		t.Fatalf("長すぎる名前を作った: %v", err)
	}
	mkdir(t, filepath.Join(dest, name))
	if got, err := a.createFolder(dest, name); err != nil || got != name {
		t.Fatalf("%q %v", got, err)
	}
}
