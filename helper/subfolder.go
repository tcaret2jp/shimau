package main

import (
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"unicode/utf8"
)

// 保存先のすぐ下のフォルダへの振り分け（要件 F9）。
// 認めるのは「登録済みの保存先」と「そのすぐ下にある本物のフォルダ」だけ。リンクはたどらない。

const maxFolders = 1000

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

// listFolders は保存先のすぐ下のフォルダの名前を返す（隠しフォルダとリンクは除く）。
// src があれば、振り分けてよいファイルかも先に確かめる（選んでもらったあとで断らないため）
func (a *app) listFolders(destDir, src string) (map[string]any, error) {
	c, err := a.loadConfig()
	if err != nil {
		return nil, err
	}
	if src != "" {
		if _, _, err := a.checkSource(src, c); err != nil {
			return nil, err
		}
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
		if e.IsDir() && isFolderName(e.Name()) && utf8.ValidString(e.Name()) {
			names = append(names, e.Name())
		}
	}
	more := len(names) > maxFolders
	if more {
		names = names[:maxFolders]
	}
	return map[string]any{"folders": names, "more": more}, nil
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
	if !isFolderName(name) || strings.ContainsAny(name, `\/:*?"<>|`) || strings.HasSuffix(name, ".") ||
		strings.ContainsFunc(name, func(r rune) bool { return r < 0x20 }) || len(name) > 200 {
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
func (a *app) relocate(path, destDir, sub string) (string, error) {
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
