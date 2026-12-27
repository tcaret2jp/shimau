package main

import (
	"encoding/json"
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"unicode/utf8"
)

// 保存先のすぐ下のフォルダへの振り分け（要件 F9）。
// 認めるのは「登録済みの保存先」と「そのすぐ下にある本物のフォルダ」だけ。リンクはたどらない。

const maxFolders = 5000

// ブラウザが受け取れる返事は 1MB まで。フォルダ名の合計（JSON にしたときの大きさ）をこれ以下にする
const maxFolderBytes = 700 << 10

// destRoot は登録済みの保存先かを確かめて、そのパスを返す
func destRoot(c config, destDir string) (string, error) {
	dest := expandHome(destDir)
	if !filepath.IsAbs(dest) {
		return "", errc("DEST_NOT_ALLOWED", "絶対パスではありません: %s", destDir)
	}
	if !containsExact(c.Destinations, dest) {
		return "", errc("DEST_NOT_ALLOWED", "登録されていない保存先です: %s", dest)
	}
	if di, err := os.Stat(dest); err != nil || !di.IsDir() {
		if e := accessErr(err, dest); e != nil {
			return "", e // 見つからないのではなく、開けない（接続待ちにしない）
		}
		return "", errc("DEST_NOT_FOUND", "保存先が見つかりません: %s", dest)
	}
	return dest, nil
}

// destFolder は移動先のフォルダ（保存先の直下か、すぐ下のフォルダ sub）を返す
func destFolder(c config, destDir, sub string) (string, error) {
	dest, err := destRoot(c, destDir)
	if err != nil || sub == "" {
		return dest, err
	}
	if !isFolderName(sub) {
		return "", errc("SUB_NOT_ALLOWED", "使えないフォルダ名です: %s", sub)
	}
	p := filepath.Join(dest, sub)
	fi, err := os.Lstat(p) // リンクはたどらない（保存先の外に出ないように）
	if err != nil {
		if e := accessErr(err, p); e != nil {
			return "", e
		}
		return "", errc("SUB_NOT_FOUND", "フォルダが見つかりません: %s", p)
	}
	if !fi.IsDir() {
		return "", errc("SUB_NOT_ALLOWED", "フォルダではありません: %s", p)
	}
	return p, nil
}

// isFolderName は、1 階層のフォルダ名か（パスの区切りや .. を含まない）
func isFolderName(n string) bool {
	return n != "" && !strings.HasPrefix(n, ".") && !strings.ContainsAny(n, "/\x00") &&
		!strings.ContainsRune(n, filepath.Separator) && filepath.VolumeName(n) == "" && filepath.Base(n) == n
}

// isReservedName は、Windows でフォルダ名に使えない予約名か（CON、NUL、COM1、AUX.txt など）
func isReservedName(n string) bool {
	stem, _, _ := strings.Cut(strings.ToUpper(n), ".")
	stem = strings.TrimRight(stem, " ")
	switch stem {
	case "CON", "PRN", "AUX", "NUL", "CONIN$", "CONOUT$":
		return true
	}
	for _, p := range []string{"COM", "LPT"} {
		if d, ok := strings.CutPrefix(stem, p); ok && utf8.RuneCountInString(d) == 1 && strings.Contains("0123456789¹²³", d) {
			return true
		}
	}
	return false
}

func infoOf(path string, fi fs.FileInfo) *fileInfo {
	return &fileInfo{Size: fi.Size(), MTime: fi.ModTime().UnixMilli(), ID: fileID(path, fi)}
}

// statFile は動かしたあとのファイルの大きさと更新時刻（「変更する」で同じファイルかを確かめるため）
func statFile(p string) *fileInfo {
	if p == "" {
		return nil
	}
	fi, err := os.Lstat(p)
	if err != nil {
		return nil
	}
	return infoOf(p, fi)
}

// checkSame は、選んでもらう前と同じファイルかを確かめる。
// 更新時刻は、保存先によって細かさが違う（FAT は 2 秒）ので少し余裕を見る
func checkSame(path string, fi fs.FileInfo, want *fileInfo) error {
	if want == nil {
		return nil
	}
	d := fi.ModTime().UnixMilli() - want.MTime
	if fi.Size() != want.Size || d > 2000 || d < -2000 {
		return errc("SRC_CHANGED", "別のファイルに変わっています: %s", fi.Name())
	}
	if want.ID != "" {
		if id := fileID(path, fi); id != "" && id != want.ID {
			return errc("SRC_CHANGED", "別のファイルに変わっています: %s", fi.Name())
		}
	}
	return nil
}

// listFolders は保存先のすぐ下のフォルダの名前を返す（隠しフォルダとリンクは除く）。
// src があれば、振り分けてよいファイルかも先に確かめる（選んでもらったあとで断らないため）
func (a *app) listFolders(destDir, src string) (map[string]any, error) {
	c, err := a.loadConfig()
	if err != nil {
		return nil, err
	}
	var file *fileInfo
	if src != "" {
		p, fi, err := a.checkSource(src, c)
		if err != nil {
			return nil, err
		}
		file = infoOf(p, fi)
	}
	dest, err := destRoot(c, destDir)
	if err != nil {
		return nil, err
	}
	ents, err := os.ReadDir(dest)
	if err != nil {
		if e := accessErr(err, dest); e != nil {
			return nil, e
		}
		return nil, errc("DEST_NOT_FOUND", "%v", err)
	}
	names := []string{}
	for _, e := range ents {
		if !e.IsDir() || !isFolderName(e.Name()) || !utf8.ValidString(e.Name()) {
			continue
		}
		// 隠しフォルダは候補にしない（名前を AI に送らない）。調べられないものも除く
		if fi, err := e.Info(); err == nil && !isHidden(fi) {
			names = append(names, e.Name())
		}
	}
	more, total := false, 0
	for i, n := range names {
		b, _ := json.Marshal(n)
		if total += len(b) + 1; i >= maxFolders || total > maxFolderBytes {
			names, more = names[:i], true
			break
		}
	}
	return map[string]any{"folders": names, "more": more, "file": file}, nil
}

// findMoved は、src を destDir（の中の sub）に動かしたあとの場所を探す。動かした直後に拡張機能が止まり、
// 結果を受け取れなかったときのため（同名のファイルがあると、連番の付いた名前になっている）
func (a *app) findMoved(src, destDir, sub string, want *fileInfo) (string, error) {
	if want == nil {
		return "", nil
	}
	c, err := a.loadConfig()
	if err != nil {
		return "", err
	}
	dir, err := destFolder(c, destDir, sub)
	if err != nil {
		return "", err
	}
	found := ""
	for i := 0; i < maxNumber; i++ {
		p := filepath.Join(dir, numbered(filepath.Base(src), i))
		fi, err := os.Lstat(p)
		if err != nil {
			break
		}
		if !fi.Mode().IsRegular() {
			continue
		}
		if id := fileID(p, fi); id != "" && id == want.ID && fi.Size() == want.Size {
			return p, nil // 同じドライブの中の移動
		}
		// 別のドライブでは番号が変わる：大きさと更新時刻が同じもののうち、最後に付いた連番
		if checkSame(p, fi, &fileInfo{Size: want.Size, MTime: want.MTime}) == nil {
			found = p
		}
	}
	return found, nil
}

// createFolder は保存先のすぐ下にフォルダを作る。同じ名前のフォルダがあればそれを使う
func (a *app) createFolder(destDir, name string) (string, error) {
	c, err := a.loadConfig()
	if err != nil {
		return "", err
	}
	dest, err := destRoot(c, destDir)
	if err != nil {
		return "", err
	}
	name = strings.TrimSpace(name)
	// Mac と Windows のどちらでも開ける名前だけにする（クラウドの保存先は両方から使うため）
	// すでにあるフォルダなら、名前の制限にかけずにそのまま使う（一覧に出し切れなかったもの）
	if isFolderName(name) {
		if _, err := destFolder(c, destDir, name); err == nil {
			return name, nil
		}
	}
	if !isFolderName(name) || strings.ContainsAny(name, `\/:*?"<>|`) || strings.HasSuffix(name, ".") ||
		strings.ContainsFunc(name, func(r rune) bool { return r < 0x20 }) || len(name) > 200 || isReservedName(name) {
		return "", errc("SUB_NOT_ALLOWED", "使えないフォルダ名です: %s", name)
	}
	p := filepath.Join(dest, name)
	if err := os.Mkdir(p, 0o755); err != nil && !errors.Is(err, fs.ErrExist) {
		if e := accessErr(err, p); e != nil {
			return "", e
		}
		return "", errc("ERROR", "フォルダを作れませんでした: %v", err)
	}
	if _, err := destFolder(c, destDir, name); err != nil {
		return "", err // 同じ名前のファイルやリンクがある
	}
	return name, nil
}

// relocate は振り分けの変更：保存先の直下か、すぐ下のフォルダにあるファイルを、同じ保存先の中で移す
func (a *app) relocate(path, destDir, sub string, want *fileInfo) (string, error) {
	c, err := a.loadConfig()
	if err != nil {
		return "", err
	}
	root, err := destRoot(c, destDir)
	if err != nil {
		return "", err
	}
	dest, err := destFolder(c, destDir, sub)
	if err != nil {
		return "", err
	}
	path = expandHome(path)
	fi, err := os.Lstat(path)
	if err != nil {
		if e := accessErr(err, path); e != nil {
			return "", e
		}
		return "", errc("SRC_NOT_FOUND", "%v", err)
	}
	if !filepath.IsAbs(path) || !fi.Mode().IsRegular() {
		return "", errc("SRC_NOT_ALLOWED", "通常のファイルではありません: %s", path)
	}
	if err := checkSame(path, fi, want); err != nil {
		return "", err
	}
	real, err := filepath.EvalSymlinks(path)
	if err != nil {
		return "", errc("SRC_NOT_FOUND", "%v", err)
	}
	dir := filepath.Dir(real)
	if !sameDir(dir, root) && !sameDir(filepath.Dir(dir), root) {
		return "", errc("SRC_NOT_ALLOWED", "この保存先のファイルではありません: %s", path)
	}
	return place(real, dest, fi)
}
